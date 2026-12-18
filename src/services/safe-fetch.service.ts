import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingHttpHeaders, RequestOptions } from "node:http";
import type { LookupFunction } from "node:net";

export interface SafeFetchOptions {
    timeoutMs?: number;
    dnsTimeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    allowedOrigin?: string;
    /** Like allowedOrigin, but any of several origins (e.g. the site with and without www). */
    allowedOrigins?: readonly string[];
    /** Response content types to accept (lower case, no parameters). Default: HTML only. */
    allowedContentTypes?: readonly string[];
    /** HTTP method (default GET). HEAD skips body/encoding rejection so compression headers can be probed safely. */
    method?: "GET" | "HEAD";
    /** Accept-Encoding header (default 'identity'). */
    acceptEncoding?: string;
    /** When true, reads headers only and aborts body immediately (safe for compression header probing). */
    headersOnly?: boolean;
}

export interface SafeFetchResult {
    url: string;
    statusCode: number;
    headers: IncomingHttpHeaders;
    body: Buffer;
    redirectCount?: number;
}

export interface SafeFetchDependencies {
    resolveIpv4?: (hostname: string) => Promise<string[]>;
    requestOnce?: (
        url: URL,
        pinnedIp: string,
        timeoutMs: number,
        maxBytes: number,
        allowedContentTypes?: readonly string[],
        method?: "GET" | "HEAD",
        acceptEncoding?: string,
        headersOnly?: boolean,
    ) => Promise<SafeFetchResult>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_DNS_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_BYTES = 1_000_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_CONTENT_TYPES: readonly string[] = ["text/html", "application/xhtml+xml"];

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

function ipv4ToNumber(ip: string): number {
    const parts = ip.split(".").map(Number);

    if (
        parts.length !== 4 ||
        parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    ) {
        throw new Error("Invalid IPv4 address");
    }

    return (
        (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) >>>
        0
    );
}

function inIpv4Range(ip: string, network: string, prefix: number): boolean {
    const value = ipv4ToNumber(ip);
    const base = ipv4ToNumber(network);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;

    return (value & mask) === (base & mask);
}

function isPublicIpv4(ip: string): boolean {
    if (isIP(ip) !== 4) return false;

    const blockedRanges: Array<[string, number]> = [
        ["0.0.0.0", 8],
        ["10.0.0.0", 8],
        ["100.64.0.0", 10],
        ["127.0.0.0", 8],
        ["169.254.0.0", 16],
        ["172.16.0.0", 12],
        ["192.0.0.0", 24],
        ["192.31.196.0", 24],
        ["192.175.48.0", 24],
        ["192.31.196.0", 24],
        ["192.175.48.0", 24],
        ["192.0.2.0", 24],
        ["192.88.99.0", 24],
        ["192.168.0.0", 16],
        ["198.18.0.0", 15],
        ["198.51.100.0", 24],
        ["203.0.113.0", 24],
        ["224.0.0.0", 4],
        ["240.0.0.0", 4],
    ];

    return !blockedRanges.some(([network, prefix]) =>
        inIpv4Range(ip, network, prefix),
    );
}

function validateUrl(input: string): URL {
    let url: URL;

    try {
        url = new URL(input);
    } catch {
        throw new Error("Invalid URL");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("Only HTTP and HTTPS URLs are allowed");
    }

    if (url.username || url.password) {
        throw new Error("URL credentials are not allowed");
    }

    const expectedPort = url.protocol === "https:" ? "443" : "80";

    if (url.port && url.port !== expectedPort) {
        throw new Error("Non-standard ports are not allowed");
    }

    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

    if (
        !hostname ||
        hostname === "localhost" ||
        hostname.endsWith(".localhost") ||
        hostname.endsWith(".local") ||
        hostname.endsWith(".internal") ||
        hostname.endsWith(".test") ||
        hostname.endsWith(".invalid") ||
        hostname.endsWith(".home.arpa") ||
        hostname.endsWith(".onion") ||
        hostname.endsWith(".arpa")
    ) {
        throw new Error("Local or reserved hostnames are not allowed");
    }

    if (isIP(hostname) === 6) {
        throw new Error("IPv6 addresses are not supported by this safe fetcher");
    }

    if (isIP(hostname) === 0 && !hostname.includes(".")) {
        throw new Error("Single-label hostnames are not allowed");
    }

    url.hash = "";
    return url;
}

async function defaultResolveIpv4(hostname: string): Promise<string[]> {
    const records = await lookup(hostname, {
        all: true,
        family: 4,
        verbatim: true,
    });

    return records.map((record) => record.address);
}

async function withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    message: string,
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(() => reject(new Error(message)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function remainingTime(deadline: number): number {
    const remaining = deadline - Date.now();

    if (remaining <= 0) {
        throw new Error("Safe fetch timed out");
    }

    return remaining;
}

async function resolvePublicIpv4(
    hostname: string,
    resolver: (hostname: string) => Promise<string[]>,
    dnsTimeoutMs: number,
    deadline: number,
): Promise<string> {
    const normalizedHost = hostname.replace(/^\[|\]$/g, "");

    if (isIP(normalizedHost) === 6) {
        throw new Error("IPv6 addresses are not supported by this safe fetcher");
    }

    if (isIP(normalizedHost) === 4) {
        if (!isPublicIpv4(normalizedHost)) {
            throw new Error("Private or reserved IP address is not allowed");
        }

        return normalizedHost;
    }

    const timeout = Math.min(dnsTimeoutMs, remainingTime(deadline));

    const records = await withTimeout(
        resolver(normalizedHost),
        timeout,
        "DNS lookup timed out",
    );

    if (records.length === 0) {
        throw new Error("Hostname did not resolve to an IPv4 address");
    }

    // Reject the entire hostname if any DNS answer is unsafe.
    for (const address of records) {
        if (!isPublicIpv4(address)) {
            throw new Error("Hostname resolves to a private or reserved IP");
        }
    }

    return records[0];
}

export function requestOncePinned(
    url: URL,
    pinnedIp: string,
    timeoutMs: number,
    maxBytes: number,
    allowedContentTypes: readonly string[] = DEFAULT_CONTENT_TYPES,
    method: "GET" | "HEAD" = "GET",
    acceptEncoding = "identity",
    headersOnly = false,
): Promise<SafeFetchResult> {
    return new Promise((resolve, reject) => {
        const hostname = url.hostname.replace(/^\[|\]$/g, "");
        const family = isIP(pinnedIp);
        const transport = url.protocol === "https:" ? httpsRequest : httpRequest;

        let settled = false;
        let receivedBytes = 0;
        const chunks: Buffer[] = [];

        const finish = (error?: Error, result?: SafeFetchResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);

            if (error) {
                reject(error);
            } else if (result) {
                resolve(result);
            } else {
                reject(new Error("Request failed without a result"));
            }
        };

        const lookupPinned: LookupFunction = (_host, options, callback) => {
            if (options.all) {
                callback(null, [{ address: pinnedIp, family }]);
                return;
            }

            callback(null, pinnedIp, family);
        };

        const requestOptions: RequestOptions = {
            protocol: url.protocol,
            hostname,
            port: url.port
                ? Number(url.port)
                : url.protocol === "https:"
                    ? 443
                    : 80,
            path: `${url.pathname}${url.search}`,
            method,
            agent: false,
            headers: {
                "User-Agent": "Rytsense-HVAC-Audit/1.0",
                Accept: "text/html,application/xhtml+xml",
                "Accept-Encoding": acceptEncoding,
                Connection: "close",
            },
            lookup: lookupPinned,
            ...(url.protocol === "https:" && isIP(hostname) === 0
                ? { servername: hostname }
                : {}),
        };

        const req = transport(url, requestOptions, (res) => {
            const statusCode = res.statusCode ?? 0;

            if (REDIRECT_CODES.has(statusCode)) {
                res.resume();
                finish(undefined, {
                    url: url.toString(),
                    statusCode,
                    headers: res.headers,
                    body: Buffer.alloc(0),
                });
                return;
            }

            if (statusCode < 200 || statusCode >= 300) {
                res.resume();
                finish(new Error(`Website returned HTTP ${statusCode}`));
                return;
            }

            if (method === "HEAD" || headersOnly) {
                res.destroy();
                finish(undefined, {
                    url: url.toString(),
                    statusCode,
                    headers: res.headers,
                    body: Buffer.alloc(0),
                });
                return;
            }

            const contentLengthHeader = res.headers["content-length"];

            if (contentLengthHeader !== undefined) {
                if (!/^\d+$/.test(contentLengthHeader)) {
                    res.destroy();
                    finish(new Error("Invalid Content-Length header"));
                    return;
                }

                const contentLength = Number(contentLengthHeader);

                if (!Number.isSafeInteger(contentLength) || contentLength > maxBytes) {
                    res.destroy();
                    finish(new Error("Response exceeds maximum allowed size"));
                    return;
                }
            }

            const contentEncoding = String(
                res.headers["content-encoding"] ?? "identity",
            ).toLowerCase();

            if (contentEncoding !== "identity") {
                res.destroy();
                finish(new Error("Compressed responses are not supported"));
                return;
            }

            const contentType = String(res.headers["content-type"] ?? "")
                .split(";")[0]
                .trim()
                .toLowerCase();

            if (!allowedContentTypes.includes(contentType)) {
                res.resume();
                finish(
                    new Error(`Unsupported content type: ${contentType || "missing"}`),
                );
                return;
            }

            res.on("data", (chunk: Buffer | string) => {
                if (settled) return;

                const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                receivedBytes += buffer.length;

                if (receivedBytes > maxBytes) {
                    const error = new Error("Response exceeds maximum allowed size");

                    finish(error);
                    res.destroy(error);
                    req.destroy(error);
                    return;
                }

                chunks.push(buffer);
            });

            res.on("end", () => {
                finish(undefined, {
                    url: url.toString(),
                    statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks),
                });
            });

            res.on("aborted", () => {
                finish(new Error("Response was aborted"));
            });

            res.on("error", (error) => finish(error));
        });

        const timeout = setTimeout(() => {
            req.destroy(new Error("Website request timed out"));
        }, timeoutMs);

        req.on("error", (error) => finish(error));
        req.end();
    });
}

/**
 * Fetches a public HTML page while validating every redirect destination.
 * The connection is pinned to the IPv4 address validated immediately before
 * the request to reduce DNS-rebinding/TOCTOU SSRF risk.
 */
export async function safeFetch(
    input: string,
    options: SafeFetchOptions = {},
    dependencies: SafeFetchDependencies = {},
): Promise<SafeFetchResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const dnsTimeoutMs = options.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

    if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        !Number.isSafeInteger(dnsTimeoutMs) ||
        dnsTimeoutMs < 1 ||
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 ||
        !Number.isSafeInteger(maxRedirects) ||
        maxRedirects < 0
    ) {
        throw new Error("Invalid safe fetch options");
    }

    const deadline = Date.now() + timeoutMs;
    const resolver = dependencies.resolveIpv4 ?? defaultResolveIpv4;
    const requester = dependencies.requestOnce ?? requestOncePinned;

    let currentUrl = validateUrl(input);

    const allowed = new Set<string>();
    if (options.allowedOrigin) allowed.add(validateUrl(options.allowedOrigin).origin);
    for (const o of options.allowedOrigins ?? []) allowed.add(validateUrl(o).origin);
    const originAllowed = (u: URL) => allowed.size === 0 || allowed.has(u.origin);

    if (!originAllowed(currentUrl)) {
        throw new Error("URL origin does not match allowed origin");
    }

    for (let redirectCount = 0; ; redirectCount += 1) {
        const hostname = currentUrl.hostname.replace(/^\[|\]$/g, "");

        const pinnedIp = await resolvePublicIpv4(
            hostname,
            resolver,
            dnsTimeoutMs,
            deadline,
        );

        const requestTimeout = remainingTime(deadline);

        const result = await withTimeout(
            requester(
                currentUrl,
                pinnedIp,
                requestTimeout,
                maxBytes,
                options.allowedContentTypes ?? DEFAULT_CONTENT_TYPES,
                options.method,
                options.acceptEncoding,
                options.headersOnly,
            ),
            requestTimeout,
            "Website request timed out",
        );

        if (result.body.length > maxBytes) {
            throw new Error("Response exceeds maximum allowed size");
        }

        if (!REDIRECT_CODES.has(result.statusCode)) {
            return { ...result, redirectCount };
        }

        if (redirectCount >= maxRedirects) {
            throw new Error("Maximum redirect count exceeded");
        }

        const location = result.headers.location;

        if (typeof location !== "string" || !location.trim()) {
            throw new Error("Redirect response is missing a valid Location header");
        }

        let nextUrl: URL;

        try {
            nextUrl = new URL(location, currentUrl);
        } catch {
            throw new Error("Invalid redirect destination");
        }

        if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
            throw new Error("HTTPS to HTTP redirect is not allowed");
        }

        // Every redirect is validated and DNS-resolved again before requesting it.
const validatedNextUrl = validateUrl(nextUrl.toString());

        if (!originAllowed(validatedNextUrl)) {
            throw new Error("Redirect origin does not match allowed origin");
        }

currentUrl = validatedNextUrl;
    }
}
