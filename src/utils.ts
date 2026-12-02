import { CacheData, GetterSetter } from "./types";

export class FetchStatusError extends Error {
    readonly status: number;
    readonly url: string;

    constructor(status: number, url: string, message?: string) {
        super(message ?? `HTTP ${status} ${url}`);
        this.name = "FetchStatusError";
        this.status = status;
        this.url = url;
    }
}

/** 图片代理确认原图 404：报告到此结束 */
export class PageMissingError extends Error {
    constructor() {
        super("页面不存在");
        this.name = "PageMissingError";
    }
}

export const getSecureRandomInt = (min: number, max: number) => {
    const range = max - min + 1;
    const array = new Uint32Array(1);
    crypto.getRandomValues(array);
    const maxRange = Math.floor(0xffffffff / range) * range;
    let result;
    do {
        crypto.getRandomValues(array);
        result = array[0];
    } while (result >= maxRange);
    return min + (result % range);
};

export const inRange = (num: number, min: number, max: number) => {
    return num > min && num < max;
};

export const inRangeInclusive = (num: number, min: number, max: number) => {
    return num >= min && num <= max;
};

export const abortableSleep = (
    ms: number,
    signal?: AbortSignal,
): Promise<void> => {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        };
        const timer = setTimeout(() => {
            cleanup();
            resolve();
        }, ms);
        const onAbort = () => {
            cleanup();
            reject(new DOMException("Aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
};

/**
 * 合并「请求超时」与外部取消信号。
 * AbortSignal.any 需要 Chrome 116+，旧版本用监听器兜底。
 */
export const fetchSignal = (
    timeoutMs: number,
    signal?: AbortSignal,
): AbortSignal => {
    const timeout = AbortSignal.timeout(timeoutMs);
    if (!signal) return timeout;

    const anyFn = (AbortSignal as unknown as {
        any?: (signals: AbortSignal[]) => AbortSignal;
    }).any;
    if (typeof anyFn === "function") return anyFn([signal, timeout]);

    const controller = new AbortController();
    const forward = (s: AbortSignal) => {
        if (s.aborted) {
            controller.abort(s.reason);
        } else {
            s.addEventListener("abort", () => controller.abort(s.reason), {
                once: true,
            });
        }
    };
    forward(signal);
    forward(timeout);
    return controller.signal;
};

export const genFetch = async (url: string, signal: AbortSignal) => {
    const u = new URL(url);
    const response = await fetch(url, {
        headers: {
            accept: "application/json, text/plain, */*",
            "accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
            "content-type": "application/x-www-form-urlencoded",
            "origin": u.origin,
            "referer": `https://${u.host}/`,
        },
        // cache: "no-store",
        method: "GET",
        signal,
    });
    if (!response.ok) {
        throw new FetchStatusError(
            response.status,
            url,
            `fetchImageByProxy Error: status ${response.status} ${url}`,
        );
    }
    // 代理失败时可能返回 HTML/JSON 错误页，避免把它当作图片
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/html") || contentType.includes("json")) {
        throw new Error(
            `fetchImageByProxy Error: content-type ${contentType} ${url}`,
        );
    }
    const blob = await response.blob();
    const buffer = await blob.arrayBuffer();
    if (buffer.byteLength < 1024 * 10) {
        throw new Error("fetchImageByProxy Error:  too small " + url);
    }
    return buffer;
};

// 图片地址带签名参数（?e=...&s=...），作为代理的 query 参数时必须整体编码
const encodeProxyURL = (imgURL: string) => encodeURIComponent(imgURL);

// 直连（用户自己的 IP）优先；失败后才按顺序轮换代理。
// 顺序轮换而非并发抢答，避免同时打多个请求触发源站限流；每次轮换之间留出间隔。
const DIRECT_TIMEOUT_MS = 60_000; // 直连可能被限速，给足时间让它下完
const PROXY_TIMEOUT_MS = 45_000;
const ROTATE_INTERVAL_MS = 1_500; // 轮换间隔，避免密集请求

export const fetchImageByProxyBatch = async (
    imgURL: string,
    signal?: AbortSignal,
) => {
    const encoded = encodeProxyURL(imgURL);
    // 2026-12-02 实测可用节点；直连永远排第一（用户 IP），其余仅作失败后的轮换兜底。
    // trace.moe 兼做「页面是否真的 404」的判尾信号。
    const routes: Array<{ name: string; url: string; timeout: number }> = [
        { name: "direct", url: imgURL, timeout: DIRECT_TIMEOUT_MS },
        { name: "wsrv", url: `https://wsrv.nl/?url=` + encoded, timeout: PROXY_TIMEOUT_MS },
        { name: "weserv", url: `https://images.weserv.nl/?url=` + encoded, timeout: PROXY_TIMEOUT_MS },
        {
            name: "opendatahub",
            url: `https://images.opendatahub.com/api/Image/GetImageByUrl?imageurl=` + encoded,
            timeout: PROXY_TIMEOUT_MS,
        },
        { name: "trace", url: `https://trace.moe/image-proxy?url=` + encoded, timeout: PROXY_TIMEOUT_MS },
    ];

    let lastErr: unknown = null;
    for (let i = 0; i < routes.length; i++) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        // 非首次尝试前留出轮换间隔
        if (i > 0) await abortableSleep(ROTATE_INTERVAL_MS, signal);
        const route = routes[i];
        try {
            const buffer = await genFetch(
                route.url,
                fetchSignal(route.timeout, signal),
            );
            return new Uint8Array(buffer);
        } catch (e) {
            if (signal?.aborted) throw e;
            // trace 明确 404：源站页面不存在（报告到此结束）
            if (
                route.name === "trace" &&
                e instanceof FetchStatusError &&
                e.status === 404
            ) {
                throw new PageMissingError();
            }
            lastErr = e;
            // 继续轮换下一个节点
        }
    }
    throw lastErr ??
        new Error("fetchImageByProxy Error: all routes failed " + imgURL);
};

export const show = (
    tabId: number | null | undefined,
    title: string,
    message: string,
) => {
    let notiId = "ReportExportNotificationId";
    try {
        notiId && chrome.notifications.create(notiId.toString(), {
            type: "basic",
            iconUrl: "images/logo.png",
            title,
            message,
            silent: true,
        });
    } catch {}

    try {
        notiId && chrome.notifications.update(notiId.toString(), {
            type: "basic",
            iconUrl: "images/logo.png",
            title,
            message,
            silent: true,
        });
    } catch {}

    tabId && chrome.tabs.sendMessage(tabId, {
        title: "正在导出",
        message,
    });
};

export const sortByProperty = <T>(array: T[], key: keyof T): T[] => {
    return array.sort((a, b) => {
        const valueA = a[key];
        const valueB = b[key];
        if (valueA < valueB) return -1;
        if (valueA > valueB) return 1;
        return 0;
    });
};

// 本地缓存
export const setCachedData = async (
    key: string,
    data: any,
    ttl: number = 60 * 60 * 24 * 7,
) => {
    const now = Date.now();
    const cacheData = {
        data,
        expire: now + ttl * 1000, // ttl是秒
    } as CacheData;
    await chrome.storage.local.set({ [key]: cacheData });
};

// 获取本地缓存
export const getCachedData = async (key: string): Promise<CacheData | null> => {
    const result = await chrome.storage.local.get(key);
    const cacheData = result[key] as CacheData;
    if (cacheData) {
        return cacheData;
    } else {
        return null;
    }
};

// 清理过期缓存
const CACHE_KEY_PREFIXES = ["img_", "reportToken_"];

export const checkCache = async () => {
    // 不用 storage.local.getKeys（Chrome 130+），兼容更低版本；
    // 只清理缓存类 key，避免误删任务列表等业务数据
    const all = await chrome.storage.local.get() as Record<string, any>;
    const expired = Object.keys(all).filter((key) => {
        if (!CACHE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
            return false;
        }
        const cacheData = all[key] as CacheData | undefined;
        return !cacheData || cacheData.expire < Date.now();
    });
    if (expired.length > 0) {
        await chrome.storage.local.remove(expired);
    }
};

/**
 * 创建一个简单的 getter/setter 对
 * @template T - 数据类型，默认为 any
 * @returns [getter, setter] - 返回一个包含 getter 和 setter 函数的数组
 * - getter: () => T - 获取存储的值
 * - setter: (v: T) => T - 设置新值并返回设置的值
 *
 * @example
 * const [getValue, setValue] = getset<string>();
 * setValue("hello"); // 设置值
 * console.log(getValue()); // 获取值，输出 "hello"
 */
export const getset = <T = any>(initVal?: T): GetterSetter<T> => {
    let data: T;
    if (initVal != undefined) data = initVal;
    return [
        () => {
            return data;
        },
        (v: T) => {
            return data = v;
        },
    ];
};
