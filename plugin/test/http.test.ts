import { expect, it, vi } from "vitest";
import { BridgeError, MEDIA, PREFIX } from "@zotero-reader-bridge/shared";
import { register, type Registry } from "../src/http.js";

// Mirrors HTTP 314–320, 436–462, 480–500; stream length is a byte count (145–148).
const key = "f".repeat(64);
const good = JSON.stringify({ auth: key, input: { target: { tabID: "書房" } } });
function setup(operation = "get_context") {
  const registry: Registry = {};
  const host = {
    bundleURL: "jar:file:///test/zotero-reader-bridge@local.xpi!/bridge.js",
    port: () => 23119,
    token: () => key,
    run: vi.fn(async () => ({ title: "書" })),
    decode: vi.fn((data: unknown, n: number) => {
      const bytes = (data as { bytes: Uint8Array }).bytes;
      if (bytes.length < n) throw new Error("short");
      return new TextDecoder().decode(bytes.slice(0, n));
    }),
    log: vi.fn(),
  };
  const undo = register(registry, host);
  const endpoint = new registry[PREFIX + operation]!();
  async function call(text = good, patch: Record<string, string | undefined> = {}, missing = false) {
    const bytes = new TextEncoder().encode(text);
    const result = await endpoint.init({
      headers: {
        host: "127.0.0.1:23119",
        "content-type": MEDIA,
        "content-length": String(bytes.length),
        ...patch,
      },
      data: missing ? null : { bytes },
    });
    expect(result).toHaveLength(4);
    expect(result[1]).toEqual({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    expect(result[3].logFilter()).toEqual(
      `[zotero-reader-bridge ${result[0]} ${Buffer.byteLength(result[2])} bytes]`,
    );
    return { status: result[0], data: JSON.parse(result[2]), body: result[2] };
  }
  return { host, registry, undo, call, endpoint };
}
it.each([
  [{ origin: "" }],
  [{ origin: "https://elsewhere" }],
  [{ "sec-fetch-site": "" }],
  [{ "sec-fetch-site": "same-origin" }],
  [{ host: "127.0.0.1:23120" }],
  [{ host: "127.0.0.1" }],
  [{ host: "local.invalid:23119" }],
  [{ host: undefined }],
])("rejects browser and host headers first %#", async (headers) => {
  const s = setup();
  const r = await s.call("invalid", { ...headers, "content-length": "0" }, true);
  expect(r.body).toBe('{"error":{"code":"FORBIDDEN","message":"Forbidden"}}');
  expect(r.status).toBe(403);
  expect(s.host.decode).not.toHaveBeenCalled();
});
it("checks missing media type before length", async () => {
  const s = setup();
  expect((await s.call("", { "content-type": undefined }, true)).data.error.code).toBe(
    "INVALID_CONTENT_TYPE",
  );
  expect(s.host.decode).not.toHaveBeenCalled();
  expect(s.endpoint.supportedMethods).toEqual(["POST"]);
  expect(s.endpoint.supportedDataTypes).toEqual([MEDIA]);
});
it.each([
  ["0", "INVALID_INPUT"],
  ["4.5", "INVALID_INPUT"],
  ["-1", "INVALID_INPUT"],
  ["", "INVALID_INPUT"],
  ["262145", "INPUT_TOO_LARGE"],
])("checks byte length %s before reading", async (length, code) => {
  const s = setup();
  expect((await s.call("bad", { "content-length": length })).data.error.code).toBe(code);
  expect(s.host.decode).not.toHaveBeenCalled();
});
it.each(["[", "null", "[]", "0", "{}", '{"auth":1}'])("rejects malformed body %s", async (text) => {
  expect((await setup().call(text)).data.error.code).toBe(
    text === "[" ? "INVALID_JSON" : "INVALID_INPUT",
  );
});
it("checks stream short read before JSON and authentication before input", async () => {
  const s = setup();
  expect((await s.call("[", { "content-length": "2" })).data.error.code).toBe("INVALID_INPUT");
  for (const auth of ["", key + "0", "bad", "0" + key.slice(1)]) {
    expect((await s.call(JSON.stringify({ auth, input: 12 }))).body).toBe(
      '{"error":{"code":"FORBIDDEN","message":"Forbidden"}}',
    );
  }
  const invalid = await s.call(
    JSON.stringify({ auth: key, input: { target: { tabID: 3 }, secret: "sensitive" } }),
  );
  expect(invalid.data.error.details.paths).toContainEqual(["target", "tabID"]);
  expect(invalid.body).not.toContain("sensitive");
  expect(invalid.body).not.toContain("secret");
  expect(invalid.body).not.toContain(key);
});
it.each(["127.0.0.1", "localhost", "[::1]"])(
  "decodes a CJK stream over %s and redacts both outcomes",
  async (hostname) => {
    const s = setup();
    expect(
      (await s.call(good, { host: hostname + ":23119", "sec-fetch-site": "none" })).data.title,
    ).toBe("書");
    expect(s.host.run).toHaveBeenCalledWith(
      "get_context",
      { target: { tabID: "書房" } },
      expect.any(Number),
    );
    s.host.run.mockRejectedValue(new Error("private text"));
    expect((await s.call()).body).toBe('{"error":{"code":"INTERNAL","message":"Internal error"}}');
    expect(s.host.log).toHaveBeenCalledWith("INTERNAL Error");
  },
);
it("caps the UTF-8 response", async () => {
  const s = setup();
  s.host.run.mockResolvedValue({ title: "漢".repeat(350000) });
  expect((await s.call()).status).toBe(500);
});
it("registers all or none and removes only owned constructors", () => {
  const s = setup();
  const path = PREFIX + "get_context";
  const foreign = class extends (s.registry[path]!) {};
  const conflicted = { [path]: foreign };
  expect(() => register(conflicted, s.host)).toThrow("ROUTE_CONFLICT");
  expect(Object.keys(conflicted)).toEqual([path]);
  s.registry[path] = foreign;
  s.undo();
  expect(s.registry).toEqual(conflicted);
});
it("ends an in-flight operation at the absolute deadline", async () => {
  vi.useFakeTimers();
  try {
    const s = setup();
    s.host.run.mockImplementation(() => new Promise(() => {}));
    const call = s.call();
    await vi.advanceTimersByTimeAsync(15000);
    expect((await call).data.error.code).toBe("DEADLINE_EXCEEDED");
  } finally {
    vi.useRealTimers();
  }
});

it("always completes with a redacted 500 if a structured error itself exceeds the response cap", async () => {
  const s = setup();
  s.host.run.mockRejectedValue(
    new BridgeError(409, "AMBIGUOUS_TARGET", { candidates: ["a".repeat(1024 * 1024)] }),
  );
  expect((await s.call()).body).toBe('{"error":{"code":"INTERNAL","message":"Internal error"}}');
  expect(s.host.log).toHaveBeenCalledWith("INTERNAL Error");
});

it.each([`${MEDIA}; charset=utf-8`, `  ${MEDIA.toUpperCase()} ; charset=UTF-8`])(
  "accepts a parameterized media type %s",
  async (value) => {
    expect((await setup().call(good, { "content-type": value })).status).toBe(200);
  },
);
it.each(["text/plain; charset=utf-8", `other/type; value=${MEDIA}`])(
  "rejects other parameterized types %s",
  async (value) => {
    const s = setup();
    expect((await s.call(good, { "content-type": value })).data.error.code).toBe("INVALID_CONTENT_TYPE");
    expect(s.host.decode).not.toHaveBeenCalled();
  },
);
it.each(["Firefox", "V8"])(
  "logs only the exception class and first owned bundle location (%s)",
  async (engine) => {
    const s = setup();
    const e = new TypeError("private title and token " + key);
    const uri = s.host.bundleURL;
    e.stack =
      engine === "Firefox"
        ? `other@file:///private/bridge.js:1:1\nprivateQuery@${uri}:27:9\nlater@${uri}:55:6`
        : `TypeError: ${e.message}\n    at other (file:///private/bridge.js:1:1)\n    at privateQuery (${uri}:27:9)\n    at later (${uri}:55:6)`;
    s.host.run.mockRejectedValue(e);
    expect((await s.call()).body).toBe('{"error":{"code":"INTERNAL","message":"Internal error"}}');
    expect(s.host.log.mock.calls).toEqual([["INTERNAL TypeError bridge.js:27:9"]]);
  },
);
it("redacts nonstandard exception names and stacks without bundle frames", async () => {
  const s = setup();
  s.host.run.mockRejectedValue({ name: key, message: "title", stack: "private" });
  expect((await s.call()).status).toBe(500);
  expect(s.host.log.mock.calls).toEqual([["INTERNAL UnknownError"]]);
});
it.each(["fn", "private reading title " + key])(
  "logs only bundle coordinates from a Firefox subscript-loader chain %#",
  async (fn) => {
    const s = setup();
    const uri = s.host.bundleURL;
    const bootstrap = uri.replace(/bridge\.js$/u, "bootstrap.js");
    const stack = `${fn}@chrome://zotero/content/xpcom/plugins.js -> ${bootstrap} -> ${uri}:27:9`;
    s.host.run.mockRejectedValue({ name: "TypeError", stack });
    expect((await s.call()).status).toBe(500);
    expect(s.host.log.mock.calls).toEqual([["INTERNAL TypeError bridge.js:27:9"]]);
  },
);
it.each(["DataCloneError", "NS_ERROR_NOT_AVAILABLE"])("logs the native error name %s", async (name) => {
  const s = setup();
  s.host.run.mockRejectedValue({ name, message: "private reading text" });
  expect((await s.call()).status).toBe(500);
  expect(s.host.log.mock.calls).toEqual([[`INTERNAL ${name}`]]);
});

it.each([
  ["readiness", "READER_TIMEOUT"],
  ["layout", "NOT_DISPATCHED"],
] as const)(
  "bounds an in-flight navigate %s wait at the absolute 20-second deadline",
  async (stage, code) => {
    vi.useFakeTimers();
    try {
      const s = setup(),
        registry: Registry = {};
      const start = Date.now();
      register(registry, {
        ...s.host,
        run(...[op, , deadline, wait]) {
          expect(op).toBe("navigate");
          expect(deadline).toBe(start + 20000);
          if (wait) wait.stage = stage;
          return new Promise(() => {});
        },
      });
      const endpoint = new registry[PREFIX + "navigate"]!();
      const body = new TextEncoder().encode(
        JSON.stringify({
          auth: key,
          input: { to: { kind: "page", attachment: { libraryID: 1, key: "A" }, pageIndex: 0 } },
        }),
      );
      const call = endpoint.init({
        headers: {
          host: "localhost:23119",
          "content-type": MEDIA,
          "content-length": String(body.length),
        },
        data: { bytes: body },
      });
      await vi.advanceTimersByTimeAsync(20000);
      const result = await call;
      expect(result[0]).toBe(409);
      expect(JSON.parse(result[2]).error).toMatchObject({
        code,
        ...(stage === "layout" && { details: { reason: "not-laid-out" } }),
      });
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([
  [{ mode: "pages" }, "pages-mode-requires-from-to"],
  [{ mode: "pages", from: 2, to: 0 }, "invalid-page-extent"],
  [{ mode: "section" }, "section-mode-requires-index"],
  [{ mode: "passage", at: "selection", from: 0 }, "range-fields-outside-range-mode"],
])("returns an actionable read combination reason %#", async (input, reason) => {
  const s = setup("read");
  const reply = await s.call(JSON.stringify({ auth: key, input }));
  expect(reply.status).toBe(400);
  expect(reply.data.error).toEqual({
    code: "INVALID_INPUT",
    message: "INVALID_INPUT",
    details: { reason },
  });
  expect(s.host.run).not.toHaveBeenCalled();
});
