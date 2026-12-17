import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { requestOncePinned } from "../../src/services/safe-fetch.service";

async function withLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  test: (url: URL) => Promise<void>,
) {
  const server = createServer(handler);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;
  const url = new URL(`http://example.test:${address.port}/`);

  try {
    await test(url);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

describe("requestOncePinned - real HTTP transport", () => {
  it("fetches a valid HTML response", async () => {
    await withLocalServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>ok</html>");
    }, async (url) => {
      const result = await requestOncePinned(url, "127.0.0.1", 1000, 1024);

      expect(result.statusCode).toBe(200);
      expect(result.body.toString()).toBe("<html>ok</html>");
      expect(result.headers["content-type"]).toContain("text/html");
    });
  });

  it("rejects unsupported content types", async () => {
    await withLocalServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    }, async (url) => {
      await expect(
        requestOncePinned(url, "127.0.0.1", 1000, 1024),
      ).rejects.toThrow("Unsupported content type: application/json");
    });
  });

  it("rejects responses exceeding maxBytes from Content-Length", async () => {
    await withLocalServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html",
        "content-length": "100",
      });
      res.end("small");
    }, async (url) => {
      await expect(
        requestOncePinned(url, "127.0.0.1", 1000, 10),
      ).rejects.toThrow("Response exceeds maximum allowed size");
    });
  });

  it("rejects streamed responses exceeding maxBytes", async () => {
    await withLocalServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.write("12345");
      res.end("67890");
    }, async (url) => {
      await expect(
        requestOncePinned(url, "127.0.0.1", 1000, 4),
      ).rejects.toThrow("Response exceeds maximum allowed size");
    });
  });

  it("times out a stalled real HTTP response", async () => {
    await withLocalServer((_req, _res) => {
      // Intentionally leave the response open.
    }, async (url) => {
      await expect(
        requestOncePinned(url, "127.0.0.1", 50, 1024),
      ).rejects.toThrow("Website request timed out");
    });
  });
});
