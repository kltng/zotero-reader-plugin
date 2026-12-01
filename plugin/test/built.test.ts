import { createContext, runInContext } from "node:vm";
import { expect, it, vi } from "vitest";
import AdmZip from "adm-zip";
import { context, discovery, listTabs, MEDIA, PREFIX } from "@zotero-reader-bridge/shared";
import type { Registry } from "../src/http.js";
import { fixture } from "./readers.js";
import { tokenHost, path } from "./token-io.js";

// plugins.js 137–183, 248–261; HTTP 480 dispatches on the compiled method's arity.
function boot() {
  const zip = new AdmZip("plugin/build/zotero-reader-bridge.xpi");
  const h = tokenHost();
  const registry: Registry = {};
  const logError = vi.fn();
  const sandbox = createContext({
    Zotero: {
      version: "10.0.9",
      Server: {
        port: 23119,
        Endpoints: registry,
        networkStreamToString: (data: Uint8Array) => new TextDecoder().decode(data),
      },
      logError,
    },
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    IOUtils: h.io,
    PathUtils: { join: (...s: string[]) => s.join("/") },
    Components: {
      classes: {
        "@mozilla.org/security/random-generator;1": {
          getService: () => ({ generateRandomBytes: h.random }),
        },
        "@mozilla.org/file/local;1": {
          createInstance: () => {
            let filename = "";
            return {
              initWithPath(p: string) {
                filename = p;
              },
              isSymlink: () => h.io.isSymlink(filename),
            };
          },
        },
      },
      interfaces: {},
    },
    Services: {
      dirsvc: { get: () => ({ path: "/test" }) },
      scriptloader: { loadSubScript: (name: string) => runInContext(zip.readAsText(name), sandbox) },
    },
  });
  runInContext(zip.readAsText("bootstrap.js"), sandbox);
  return {
    registry,
    logError,
    sandbox,
    h,
    start: () => runInContext('startup({rootURI:"",version:"0.3.3"})', sandbox),
  };
}
it("packages the required Zotero 10.0.x manifest fields", () => {
  // 10.0.9 platform omni.ja modules/Extension.sys.mjs 1873–1883.
  const zip = new AdmZip("plugin/build/zotero-reader-bridge.xpi");
  expect(JSON.parse(zip.readAsText("manifest.json"))).toMatchObject({
    name: "Zotero Reader Bridge",
    version: "0.3.3",
    applications: {
      zotero: {
        id: "zotero-reader-bridge@local",
        strict_min_version: "10.0",
        strict_max_version: "10.0.*",
        update_url: "https://github.com/kltng/zotero-reader-plugin/releases/latest/download/updates.json",
      },
    },
  });
});
it("starts from the XPI and every installed init has arity one; discovery describes all three phases", async () => {
  const s = boot();
  await s.start();
  expect(Object.keys(s.registry)).toEqual(
    ["discovery", "list_tabs", "get_context", "read", "navigate", "search", "get_annotations"].map(
      (op) => PREFIX + op,
    ),
  );
  for (const ctor of Object.values(s.registry)) expect(ctor.prototype.init.length).toBe(1);
  const endpoint = new s.registry[PREFIX + "discovery"]!();
  const body = new TextEncoder().encode(
    JSON.stringify({ auth: s.h.files.get(path)?.content, input: {} }),
  );
  const result = await endpoint.init({
    headers: { host: "localhost:23119", "content-type": MEDIA, "content-length": String(body.length) },
    data: body,
  });
  expect(result[0]).toBe(200);
  const output = discovery.parse(JSON.parse(result[2]));
  expect(output.zotero.probedHostBuild).toBe("10.0.9");
  for (const caps of Object.values(output.formats))
    expect(caps).toEqual({
      selection: true,
      read: true,
      search: true,
      annotations: true,
      navigate: true,
    });
  const old = s.h.files.get(path)?.content;
  await runInContext("Zotero.ReaderBridge.rotateToken()", s.sandbox);
  expect(s.h.files.get(path)?.content).not.toBe(old);
  runInContext("shutdown()", s.sandbox);
  expect(Object.keys(s.registry)).toEqual([]);
});
it("logs a stable startup error and owns no routes if token provisioning fails", async () => {
  const s = boot();
  vi.spyOn(s.h.io, "write").mockRejectedValue(new Error("SECRET"));
  await expect(s.start()).rejects.toThrow("READER_BRIDGE_STARTUP_FAILED");
  expect(s.logError.mock.calls).toEqual([["READER_BRIDGE_STARTUP_FAILED"]]);
  expect(Object.keys(s.registry)).toEqual([]);
});
it("serves both content endpoints from the installed constructors using the probe-derived reader", async () => {
  const s = boot();
  const readers = fixture();
  readers.add("a");
  readers.tabs.selectedID = "a";
  Object.assign(s.sandbox.Zotero, readers.host);
  // Record even a caught eval probe during bundle loading, startup or request validation.
  const construct = vi.fn(() => {
    throw new Error("dynamic code disabled");
  });
  s.sandbox.Function = new Proxy(runInContext("Function", s.sandbox), { construct });
  await s.start();
  for (const op of ["list_tabs", "get_context"] as const) {
    const endpoint = new s.registry[PREFIX + op]!();
    const body = new TextEncoder().encode(
      JSON.stringify({ auth: s.h.files.get(path)?.content, input: {} }),
    );
    const result = await endpoint.init({
      headers: { host: "localhost:23119", "content-type": MEDIA, "content-length": String(body.length) },
      data: body,
    });
    expect(result[0]).toBe(200);
    const data = JSON.parse(result[2]);
    if (op === "list_tabs") expect(listTabs.parse(data).tabs).toHaveLength(1);
    else expect(context.parse(data).selection).toMatchObject({ text: "字 字", textNormalized: "字字" });
  }
  expect(construct).not.toHaveBeenCalled();
});
it("fails closed when a token entry becomes a symlink and rotation detects it", async () => {
  const s = boot();
  await s.start();
  s.h.files.get(path)!.type = "symlink";
  await expect(runInContext("Zotero.ReaderBridge.rotateToken()", s.sandbox)).rejects.toThrow(
    "TOKEN_ROTATION_FAILED",
  );
  expect(Object.keys(s.registry)).toEqual([]);
  expect(s.logError).toHaveBeenCalledWith("TOKEN_REPAIR_FAILED");
  expect(s.h.files.get(path)?.type).toBe("symlink");
});
it("rolls back endpoint installation when the public global already belongs to someone else", async () => {
  const s = boot();
  const foreign = {};
  s.sandbox.Zotero.ReaderBridge = foreign;
  await expect(s.start()).rejects.toThrow();
  expect(s.registry).toEqual({});
  expect(s.logError).toHaveBeenCalledWith("GLOBAL_CONFLICT");
  expect(s.sandbox.Zotero.ReaderBridge).toBe(foreign);
});

it("serves read, navigate, search and DB annotations through the installed bundle", async () => {
  const s = boot(),
    f = fixture();
  const reader = f.add("a"),
    view = reader._internalReader!._primaryView!;
  f.tabs.selectedID = "a";
  const item = f.items.get(1)!;
  item.id = 1;
  item.isFileAttachment = () => true;
  f.host.Items.getByLibraryAndKeyAsync = async () => item;
  const app = view._iframeWindow!.PDFViewerApplication!;
  // Worker 61227–61239; Bundle 76992–77016; Viewer 331–342.
  app.pdfDocument = {
    getPageData: async () => ({ chars: [{ c: "run", rect: [0, 0, 1, 1], inlineRect: [0, 0, 1, 1] }] }),
  };
  app.pdfViewer!._getVisiblePages = () => ({ views: [{ id: 1, visibleArea: null }] });
  view.navigate = vi.fn();
  Object.assign(s.sandbox.Zotero, f.host);
  s.sandbox.Components.utils = { cloneInto: (data: unknown) => structuredClone(data) };
  await s.start();
  async function call(op: string, input: object) {
    const body = new TextEncoder().encode(JSON.stringify({ auth: s.h.files.get(path)!.content, input }));
    const endpoint = new s.registry[PREFIX + op]!();
    const result = await endpoint.init({
      headers: { host: "localhost:23119", "content-type": MEDIA, "content-length": String(body.length) },
      data: body,
    });
    expect(result[0]).toBe(200);
    return JSON.parse(result[2]);
  }
  expect((await call("read", { mode: "pages", from: 0, to: 0 })).blocks).toMatchObject([
    { text: "run", locator: { format: "pdf", precision: "block" } },
  ]);
  expect(
    await call("navigate", {
      to: { kind: "page", pageIndex: 0, attachment: { libraryID: 1, key: "A" } },
      focus: false,
    }),
  ).toMatchObject({ verified: "page" });
  app.pdfViewer!.pagesCount = 1;
  expect(await call("search", { query: "run" })).toMatchObject({
    complete: true,
    foundAtLeast: 1,
    results: [{ locator: { precision: "passage" } }],
  });
  item.getAnnotations = () => [];
  f.host.Items.loadDataTypes = async () => {};
  expect(await call("get_annotations", {})).toMatchObject({
    source: { attachment: { itemID: 1 } },
    annotations: [],
    skipped: 0,
  });
  expect(view.navigate).toHaveBeenCalledExactlyOnceWith({ pageIndex: 0 }, {});
});
