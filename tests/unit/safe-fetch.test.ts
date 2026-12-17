import { describe, expect, it } from "vitest";
import { safeFetch, type SafeFetchResult } from "../../src/services/safe-fetch.service";

describe("safeFetch - URL security validation", () => {
  it("rejects invalid URLs", async () => {
    await expect(safeFetch("not-a-url")).rejects.toThrow("Invalid URL");
  });

  it("rejects non-HTTP protocols", async () => {
    await expect(safeFetch("ftp://example.com")).rejects.toThrow(
      "Only HTTP and HTTPS URLs are allowed",
    );
  });

  it("rejects URL credentials", async () => {
    await expect(
      safeFetch("https://user:password@example.com"),
    ).rejects.toThrow("URL credentials are not allowed");
  });

  it("rejects non-standard ports", async () => {
    await expect(safeFetch("https://example.com:8443")).rejects.toThrow(
      "Non-standard ports are not allowed",
    );
  });

  it("rejects localhost", async () => {
    await expect(safeFetch("http://localhost")).rejects.toThrow(
      "Local or reserved hostnames are not allowed",
    );
  });

  it("rejects local hostname suffixes", async () => {
    await expect(safeFetch("http://service.local")).rejects.toThrow(
      "Local or reserved hostnames are not allowed",
    );
  });

  it("rejects private IPv4 addresses", async () => {
    await expect(safeFetch("http://127.0.0.1")).rejects.toThrow(
      "Private or reserved IP address is not allowed",
    );

    await expect(safeFetch("http://10.0.0.1")).rejects.toThrow(
      "Private or reserved IP address is not allowed",
    );

    await expect(safeFetch("http://192.168.1.1")).rejects.toThrow(
      "Private or reserved IP address is not allowed",
    );
  });

  it("rejects link-local IPv4 addresses", async () => {
    await expect(safeFetch("http://169.254.169.254")).rejects.toThrow(
      "Private or reserved IP address is not allowed",
    );
  });

  it("rejects special-use AS112 IPv4 addresses", async () => {
    await expect(safeFetch("http://192.31.196.1")).rejects.toThrow(
      "Private or reserved IP address is not allowed",
    );

    await expect(safeFetch("http://192.175.48.1")).rejects.toThrow(
      "Private or reserved IP address is not allowed",
    );
  });
  it("rejects IPv6 addresses in this implementation", async () => {
    await expect(safeFetch("http://[::1]")).rejects.toThrow(
      "IPv6 addresses are not supported",
    );
  });
});

describe("safeFetch - options validation", () => {
  it("rejects zero timeout", async () => {
    await expect(
      safeFetch("https://example.com", { timeoutMs: 0 }),
    ).rejects.toThrow("Invalid safe fetch options");
  });

  it("rejects negative response size", async () => {
    await expect(
      safeFetch("https://example.com", { maxBytes: -1 }),
    ).rejects.toThrow("Invalid safe fetch options");
  });

  it("rejects negative redirect limit", async () => {
    await expect(
      safeFetch("https://example.com", { maxRedirects: -1 }),
    ).rejects.toThrow("Invalid safe fetch options");
  });
});



describe("safeFetch - network security and transport", () => {
  const publicIp = "93.184.216.34";

  const successfulResponse = (url: URL): SafeFetchResult => ({
    url: url.toString(),
    statusCode: 200,
    headers: { "content-type": "text/html" },
    body: Buffer.from("<html>ok</html>"),
  });

  it("rejects DNS lookups that exceed the DNS timeout", async () => {
    await expect(
      safeFetch(
        "https://example.com",
        { timeoutMs: 500, dnsTimeoutMs: 10 },
        {
          resolveIpv4: () => new Promise<string[]>(() => {}),
          requestOnce: async (url) => successfulResponse(url),
        },
      ),
    ).rejects.toThrow("DNS lookup timed out");
  });

  it("rejects mixed public and private DNS answers", async () => {
    let requestCalled = false;

    await expect(
      safeFetch(
        "https://example.com",
        {},
        {
          resolveIpv4: async () => [publicIp, "10.0.0.1"],
          requestOnce: async (url) => {
            requestCalled = true;
            return successfulResponse(url);
          },
        },
      ),
    ).rejects.toThrow("Hostname resolves to a private or reserved IP");

    expect(requestCalled).toBe(false);
  });

  it("rejects redirects to private IP addresses before making another request", async () => {
    let requestCount = 0;

    await expect(
      safeFetch(
        "https://example.com",
        {},
        {
          resolveIpv4: async () => [publicIp],
          requestOnce: async (url) => {
            requestCount += 1;

            return {
              url: url.toString(),
              statusCode: 302,
              headers: { location: "https://127.0.0.1/" },
              body: Buffer.alloc(0),
            };
          },
        },
      ),
    ).rejects.toThrow("Private or reserved IP address is not allowed");

    expect(requestCount).toBe(1);
  });

  it("enforces the maximum redirect count", async () => {
    let requestCount = 0;

    await expect(
      safeFetch(
        "https://example.com",
        { maxRedirects: 0 },
        {
          resolveIpv4: async () => [publicIp],
          requestOnce: async (url) => {
            requestCount += 1;

            return {
              url: url.toString(),
              statusCode: 302,
              headers: { location: "https://other.example/" },
              body: Buffer.alloc(0),
            };
          },
        },
      ),
    ).rejects.toThrow("Maximum redirect count exceeded");

    expect(requestCount).toBe(1);
  });

  it("times out a stalled HTTP request", async () => {
    await expect(
      safeFetch(
        "https://example.com",
        { timeoutMs: 30, dnsTimeoutMs: 20 },
        {
          resolveIpv4: async () => [publicIp],
          requestOnce: () => new Promise<SafeFetchResult>(() => {}),
        },
      ),
    ).rejects.toThrow("Website request timed out");
  });

  it("rejects response bodies larger than maxBytes", async () => {
    await expect(
      safeFetch(
        "https://example.com",
        { maxBytes: 4 },
        {
          resolveIpv4: async () => [publicIp],
          requestOnce: async (url) => ({
            url: url.toString(),
            statusCode: 200,
            headers: { "content-type": "text/html" },
            body: Buffer.from("12345"),
          }),
        },
      ),
    ).rejects.toThrow("Response exceeds maximum allowed size");
  });

  it("rejects HTTP URLs using HTTPS default port", async () => {
    await expect(safeFetch("http://example.com:443")).rejects.toThrow(
      "Non-standard ports are not allowed",
    );
  });

  it("rejects HTTPS URLs using HTTP default port", async () => {
    await expect(safeFetch("https://example.com:80")).rejects.toThrow(
      "Non-standard ports are not allowed",
    );
  });
});
