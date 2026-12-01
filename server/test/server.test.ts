import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MEDIA } from "@zotero-reader-bridge/shared";
import { baseURL, client, config } from "../src/client.js";
import { createServer } from "../src/mcp.js";

it.each(["http://localhost", "http://[::1]:1234", "http://127.0.0.1:65535"])("accepts %s", (url) =>
  expect(baseURL(url)).toBe(url),
);
it.each([
  "https://localhost",
  "http://localhost/",
  "http://user@localhost",
  "http://localhost:0",
  "http://localhost:65536",
  "http://localhost?x",
  "http://localhost#x",
  "http://localhost\n",
  "http://127.1",
  "http://2130706433",
  "http://[::ffff:127.0.0.1]",
  "http://localhost.evil",
  "http://localhost:",
  " http://localhost",
  "http://127.0.0.1:23119/../",
  "file:///tmp/test",
])("rejects %s", (url) => expect(() => baseURL(url)).toThrow());
let dir: string, tokenPath: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "reader-bridge-test-"));
  tokenPath = join(dir, "key");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const key = "f".repeat(64);
const valid = { capturedAt: "2026-01-01T00:00:00.000Z", selectedTabID: null, tabs: [] };
const settings = () => config({ ZOTERO_READER_BRIDGE_TOKEN_FILE: tokenPath });
it("uses a per-call token, exact content type, redirect refusal and a 20s abort signal", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const fetcher = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json(valid));
  const call = client(settings(), fetcher);
  expect(await call("list_tabs", {})).toMatchObject({ error: { code: "TOKEN_UNAVAILABLE" } });
  await writeFile(tokenPath, "bad");
  await call("list_tabs", {});
  expect(fetcher).not.toHaveBeenCalled();
  for (const token of [key, "1".repeat(64)]) {
    await writeFile(tokenPath, token + "\n");
    expect(await call("list_tabs", {})).toEqual(valid);
    expect(fetcher).toHaveBeenLastCalledWith("http://127.0.0.1:23119/reader-bridge/v1/list_tabs", {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": MEDIA },
      body: JSON.stringify({ auth: token, input: {} }),
      signal: expect.any(AbortSignal),
    });
  }
  expect(timeout).toHaveBeenCalledWith(20000);
  timeout.mockRestore();
});
it.each([
  [403, "FORBIDDEN", "AUTH_FAILED"],
  [409, "READER_CHANGED", "READER_CHANGED"],
  [404, null, "PLUGIN_NOT_AVAILABLE"],
  [400, null, "HTTP_400"],
  [501, null, "HTTP_501"],
  [200, null, "HTTP_200"],
] as const)("maps %i/%s to %s", async (status, code, expected) => {
  await writeFile(tokenPath, key);
  const data = code
    ? JSON.stringify({ error: { code, message: "stable", details: { a: 1 } } })
    : "host text";
  const out = await client(settings(), async () => new Response(data, { status }))("get_context", {});
  expect(out).toMatchObject({ error: { code: expected } });
  if (code === "READER_CHANGED") expect(out).toEqual(JSON.parse(data));
});
it("maps connection refused without an envelope", async () => {
  await writeFile(tokenPath, key);
  const fetcher = async () => {
    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  };
  expect(await client(settings(), fetcher)("list_tabs", {})).toMatchObject({
    error: { code: "ZOTERO_NOT_REACHABLE" },
  });
});
it("advertises six object-root tools and returns one JSON text item over MCP", async () => {
  const server = createServer(client(settings()));
  const agent = new Client({ name: "contract-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await agent.connect(a);
    expect(agent.getServerVersion()).toEqual({ name: "zotero-reader-bridge", version: "0.3.3" });
    const { tools } = await agent.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "reader_list_tabs",
      "reader_get_context",
      "reader_read",
      "reader_navigate",
      "reader_search",
      "reader_get_annotations",
    ]);
    const objectRoot = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
    };
    const idString = { type: "string", minLength: 1 };
    expect(tools.slice(0, 2).map((tool) => tool.inputSchema)).toEqual([
      { ...objectRoot, properties: {} },
      {
        ...objectRoot,
        properties: {
          target: {
            type: "object",
            additionalProperties: false,
            minProperties: 1,
            properties: {
              tabID: idString,
              readerInstanceID: idString,
              attachment: {
                type: "object",
                additionalProperties: false,
                required: ["libraryID", "key"],
                properties: {
                  libraryID: { type: "integer", exclusiveMinimum: 0, maximum: Number.MAX_SAFE_INTEGER },
                  key: idString,
                },
              },
            },
          },
        },
      },
    ]);
    const readSchema = tools[2]!.inputSchema,
      navigateSchema = tools[3]!.inputSchema;
    for (const s of [readSchema, navigateSchema]) expect(s).toMatchObject(objectRoot);
    expect(Object.keys(readSchema.properties!).sort()).toEqual([
      "after",
      "at",
      "before",
      "cursor",
      "from",
      "index",
      "maxChars",
      "mode",
      "target",
      "to",
    ]);
    expect(Object.keys(navigateSchema.properties!).sort()).toEqual(["focus", "target", "to"]);
    for (const [tool, keys] of [
      [tools[4]!, ["caseSensitive", "ignoreWhitespace", "maxResults", "query", "target"]],
      [tools[5]!, ["limit", "pageRange", "target", "types"]],
    ] as const) {
      expect(tool.inputSchema).toMatchObject(objectRoot);
      expect(Object.keys(tool.inputSchema.properties!).sort()).toEqual(keys);
    }
    expect(tools[4]!.inputSchema.required).toEqual(["query"]);
    for (const input of [
      { mode: "passage", at: "current" },
      { mode: "pages", from: 0, to: 0 },
      { mode: "section", index: 0 },
    ]) {
      const reply = await agent.callTool({ name: "reader_read", arguments: input });
      expect(reply.content).toEqual([
        {
          type: "text",
          text: JSON.stringify({ error: { code: "TOKEN_UNAVAILABLE", message: "TOKEN_UNAVAILABLE" } }),
        },
      ]);
    }
    for (const tool of tools) {
      expect(tool.description).toContain("saved locator");
      const args =
        tool.name === "reader_read"
          ? { mode: "pages", from: 0, to: 0 }
          : tool.name === "reader_navigate"
            ? { to: { kind: "page", pageIndex: 0, attachment: { libraryID: 1, key: "A" } } }
            : tool.name === "reader_search"
              ? { query: "hello" }
              : {};
      const res = await agent.callTool({ name: tool.name, arguments: args });
      expect(res).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ error: { code: "TOKEN_UNAVAILABLE", message: "TOKEN_UNAVAILABLE" } }),
          },
        ],
      });
    }
  } finally {
    await agent.close();
    await server.close();
  }
});

it("uses the 25-second transport timeout for navigate and preserves a dispatch refusal", async () => {
  await writeFile(tokenPath, key);
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    const envelope = {
      error: { code: "NOT_DISPATCHED", message: "NOT_DISPATCHED", details: { reason: "not-laid-out" } },
    };
    const call = client(settings(), async () => Response.json(envelope, { status: 409 }));
    expect(
      await call("navigate", {
        to: { kind: "page", attachment: { libraryID: 1, key: "A" }, pageIndex: 0 },
      }),
    ).toEqual(envelope);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(25000);
  } finally {
    timeout.mockRestore();
  }
});

it("round-trips all three read modes as successful JSON text over MCP and HTTP", async () => {
  await writeFile(tokenPath, key);
  const bodies: object[] = [];
  const server = createServer(
    client(settings(), async (url, init) => {
      expect(url).toBe("http://127.0.0.1:23119/reader-bridge/v1/read");
      const { auth, input } = JSON.parse(String(init?.body));
      expect(auth).toBe(key);
      bodies.push(input);
      const epub = input.mode === "section";
      const anchor = {
        format: "pdf",
        attachment: { libraryID: 1, key: "A" },
        pageIndex: 0,
        pageLabel: "1",
        precision: "page",
      };
      return Response.json({
        mode: input.mode,
        source: {
          tabID: "a",
          readerInstanceID: "one",
          attachment: { ...anchor.attachment, itemID: 1 },
          parentItem: null,
          format: epub ? "epub" : "pdf",
          title: "fixture",
          window: "main",
          pane: "primary",
          capturedAt: "2026-12-01T00:00:00.000Z",
        },
        anchorKind: input.mode === "passage" ? "current" : null,
        anchor: input.mode === "passage" ? anchor : null,
        blocks: [],
        truncated: false,
        textSource: epub ? "dom" : "pdf-pagedata",
      });
    }),
  );
  const agent = new Client({ name: "read-modes", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await agent.connect(a);
    const cases = [
      { mode: "passage", at: "current" },
      { mode: "pages", from: 0, to: 0 },
      { mode: "section", index: 0 },
    ];
    for (const input of cases) {
      const reply = await agent.callTool({ name: "reader_read", arguments: input });
      expect(reply.isError).toBe(false);
      expect(reply.content).toEqual([
        { type: "text", text: expect.stringContaining('"mode":"' + input.mode + '"') },
      ]);
    }
    expect(bodies).toEqual(cases);
  } finally {
    await agent.close();
    await server.close();
  }
});

it("returns partial search coverage over MCP with the search-specific transport deadline", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  await writeFile(tokenPath, key);
  const result = {
    source: {
      tabID: "a",
      readerInstanceID: "r",
      window: "main",
      attachment: { libraryID: 1, key: "K", itemID: 1 },
      parentItem: null,
      format: "pdf",
      title: "test",
      pane: "primary",
      capturedAt: valid.capturedAt,
    },
    results: [],
    complete: false,
    stopReason: "deadline",
    foundAtLeast: 0,
    scanned: { unit: "page", done: 1, total: 3 },
    textSource: "pdf-pagedata",
  };
  const server = createServer(
    client(settings(), async (url, init) => {
      expect(url).toBe("http://127.0.0.1:23119/reader-bridge/v1/search");
      expect(init?.headers).toEqual({ "Content-Type": MEDIA });
      expect(JSON.parse(String(init?.body))).toEqual({ auth: key, input: { query: "書" } });
      return Response.json(result);
    }),
  );
  const agent = new Client({ name: "search-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await agent.connect(a);
    const reply = await agent.callTool({ name: "reader_search", arguments: { query: "書" } });
    expect(reply.isError).toBe(false);
    expect(reply.content).toHaveLength(1);
    const chunk = reply.content as [{ type: string; text: string }];
    expect(JSON.parse(chunk[0].text)).toEqual(result);
    expect(timeout).toHaveBeenCalledWith(45000);
  } finally {
    timeout.mockRestore();
    await agent.close();
    await server.close();
  }
});
