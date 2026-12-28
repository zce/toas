import { describe, expect, test } from "bun:test";
import {
  MAX_TIMEOUT_SECONDS,
  MIN_TIMEOUT_SECONDS,
  createPluginTransport,
  timeoutSecondsFromMs,
} from "../src/transport.js";
import { AttemptSignal } from "../../core/signal.js";

function bodyText(value) {
  return new TextEncoder().encode(JSON.stringify(value));
}

describe("transport timeout mapping", () => {
  test("converts milliseconds to clamped API seconds", () => {
    expect(timeoutSecondsFromMs(30000)).toBe(30);
    expect(timeoutSecondsFromMs(15000)).toBe(15);
    expect(timeoutSecondsFromMs(1)).toBe(MIN_TIMEOUT_SECONDS);
    expect(timeoutSecondsFromMs(99999999)).toBe(MAX_TIMEOUT_SECONDS);
    expect(timeoutSecondsFromMs(undefined)).toBe(120);
  });
});

describe("Http.FetchAsync adapter", () => {
  test("maps request and response shapes with lowercase headers", async () => {
    const seen = [];
    const http = {
      FetchAsync: async (request) => {
        seen.push(request);
        return {
          ok: true,
          status: 200,
          headers: { "Content-Type": "application/json" },
          bytes: new Uint8Array([1, 2, 3]),
          text: "",
        };
      },
    };
    const transport = createPluginTransport({ http });
    const signal = new AttemptSignal();
    const response = await transport.send(
      {
        method: "POST",
        url: "https://example.test/v1",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
        body: new Uint8Array([9, 8, 7]),
      },
      signal,
      30000
    );
    expect(seen.length).toBe(1);
    expect(seen[0].url).toBe("https://example.test/v1");
    expect(seen[0].method).toBe("POST");
    expect(seen[0].headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer test",
    });
    expect(Array.from(seen[0].bytes)).toEqual([9, 8, 7]);
    expect(seen[0].responseType).toBe("bytes");
    expect(seen[0].timeout).toBe(30);
    expect(response.status).toBe(200);
    expect(response.headers).toEqual({ "content-type": "application/json" });
    expect(Array.from(response.body)).toEqual([1, 2, 3]);
  });

  test("accepts string request bodies and text response fallback", async () => {
    let seenRequest = null;
    const http = {
      FetchAsync: async (request) => {
        seenRequest = request;
        return {
          ok: true,
          status: 200,
          headers: {},
          text: "plain response",
        };
      },
    };
    const transport = createPluginTransport({ http });
    const response = await transport.send(
      {
        method: "POST",
        url: "https://example.test",
        headers: {},
        body: "plain request",
      },
      new AttemptSignal(),
      1000
    );
    expect(Array.from(seenRequest.bytes)).toEqual(
      Array.from(new TextEncoder().encode("plain request"))
    );
    expect(new TextDecoder().decode(response.body)).toBe("plain response");
  });

  test("passes HTTP error responses through for Core classification", async () => {
    const http = {
      FetchAsync: async () => ({
        ok: false,
        status: 401,
        headers: {},
        bytes: bodyText({ error: { message: "bad key" } }),
      }),
    };
    const transport = createPluginTransport({ http });
    const response = await transport.send(
      { method: "POST", url: "https://example.test", headers: {}, body: new Uint8Array([1]) },
      new AttemptSignal(),
      15000
    );
    expect(response.status).toBe(401);
    expect(new TextDecoder().decode(response.body)).toContain("bad key");
  });

  test("maps status-zero network and timeout failures", async () => {
    const network = createPluginTransport({
      http: {
        FetchAsync: async () => ({
          ok: false,
          status: 0,
          headers: {},
          text: "",
          error: "connection refused",
        }),
      },
    });
    await expect(
      network.send({ method: "GET", url: "https://example.test" }, new AttemptSignal(), 1000)
    ).rejects.toMatchObject({ category: "network" });

    const timeout = createPluginTransport({
      http: {
        FetchAsync: async () => ({
          ok: false,
          status: 0,
          headers: {},
          text: "",
          error: "operation timed out",
        }),
      },
    });
    await expect(
      timeout.send({ method: "POST", url: "https://example.test" }, new AttemptSignal(), 1000)
    ).rejects.toMatchObject({ category: "timeout" });
  });

  test("maps rejected promises and enforces the timeout timer", async () => {
    const rejected = createPluginTransport({
      http: {
        FetchAsync: async () => {
          throw new Error("network down");
        },
      },
    });
    await expect(
      rejected.send({ method: "POST", url: "https://example.test" }, new AttemptSignal(), 1000)
    ).rejects.toMatchObject({ category: "network" });

    const rejectedTimeout = createPluginTransport({
      http: {
        FetchAsync: async () => {
          throw new Error("request timeout");
        },
      },
    });
    await expect(
      rejectedTimeout.send(
        { method: "POST", url: "https://example.test" },
        new AttemptSignal(),
        1000
      )
    ).rejects.toMatchObject({ category: "timeout" });

    const never = createPluginTransport({
      http: {
        FetchAsync: () => new Promise(() => {}),
      },
    });
    await expect(
      never.send({ method: "POST", url: "https://example.test" }, new AttemptSignal(), 50)
    ).rejects.toMatchObject({ category: "timeout" });
  });

  test("maps cancellation before and during a request", async () => {
    let called = 0;
    const http = {
      FetchAsync: () => {
        called += 1;
        return new Promise(() => {});
      },
    };
    const transport = createPluginTransport({ http });

    const alreadyAborted = new AttemptSignal();
    alreadyAborted.abort();
    await expect(
      transport.send({ method: "GET", url: "https://example.test" }, alreadyAborted, 1000)
    ).rejects.toMatchObject({ category: "cancelled" });
    expect(called).toBe(0);

    const signal = new AttemptSignal();
    const pending = transport.send(
      { method: "POST", url: "https://example.test" },
      signal,
      5000
    );
    setTimeout(() => signal.abort(), 5);
    await expect(pending).rejects.toMatchObject({ category: "cancelled" });
    expect(called).toBe(1);
  });

  test("requires the Http service", () => {
    expect(() => createPluginTransport({})).toThrow();
  });
});