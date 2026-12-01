import { afterEach, expect, it, vi } from "vitest";
import {
  MEDIA,
  PREFIX,
  navigation,
  type Locator,
  type NavigateInput,
} from "@zotero-reader-bridge/shared";
import { register, type Registry } from "../src/http.js";
import { navigate } from "../src/adapter/navigate.js";
import { attachment, pending } from "./readers.js";
import { fixtureP1, pageTo, glyph } from "./p1-fixture.js";
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const passage: Locator = {
  format: "pdf",
  attachment,
  precision: "passage",
  pageIndex: 0,
  pageLabel: "i",
  rects: [[2, 3, 4, 5]],
};
const label = { kind: "pageLabel", attachment, pageLabel: "i" } as const;
const anno = { kind: "annotation", attachment, annotationKey: "mark" } as const;
function annotationItem(s: ReturnType<typeof fixtureP1>) {
  const child = {
    ...s.att,
    key: "mark",
    id: 9,
    parentItemID: 1,
    deleted: false,
    annotationType: "highlight",
    annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[2, 3, 4, 5]] }),
    annotationText: "",
    isAnnotation: () => true,
  };
  s.items.set(9, child);
  s.att.getAnnotations = vi.fn(() => [9]);
  s.host.Items.loadDataTypes = vi.fn(async () => {});
  return child;
}
it.each([pageTo, label, passage, anno] as NavigateInput["to"][])(
  "enforces document equality for every to kind %#",
  async (to) => {
    const s = fixtureP1();
    s.add("b", 2);
    annotationItem(s);
    for (const target of [{ tabID: "b" }, { attachment: { libraryID: 2, key: "A" } }]) {
      await expect(s.nav(to, { target })).rejects.toMatchObject({ code: "LOCATOR_DOCUMENT_MISMATCH" });
    }
    expect(s.select).not.toHaveBeenCalled();
    expect(s.dispatch).not.toHaveBeenCalled();
  },
);
it("loads a single annotation and dispatches its stored position once", async () => {
  const s = fixtureP1();
  const child = annotationItem(s);
  const result = navigation.parse(await s.nav(anno));
  expect(result.verified).toBe("passage");
  expect(s.att.getAnnotations).toHaveBeenCalledWith(false, true);
  expect(s.host.Items.loadDataTypes).toHaveBeenNthCalledWith(1, [s.att], ["childItems"]);
  expect(s.host.Items.loadDataTypes).toHaveBeenNthCalledWith(
    2,
    [child],
    ["annotation", "annotationDeferred"],
  );
  expect(s.dispatch.mock.calls).toEqual([[{ position: { pageIndex: 0, rects: [[2, 3, 4, 5]] } }, {}]]);
  expect(s.clone.mock.calls).toEqual([
    [{ position: { pageIndex: 0, rects: [[2, 3, 4, 5]] } }, s.r._iframeWindow],
    [{}, s.r._iframeWindow],
    [[2, 3, 4, 5], s.view._iframeWindow],
  ]);
  expect(s.activate).toHaveBeenCalledWith(s.host.getMainWindow());
});
it.each(["parent", "trashed", "other-type"])(
  "refuses annotation %s mismatch before selecting",
  async (bad) => {
    const s = fixtureP1();
    const c = annotationItem(s);
    if (bad === "parent") c.parentItemID = 42;
    if (bad === "trashed") c.deleted = true;
    if (bad === "other-type") c.isAnnotation = () => false;
    await expect(s.nav(anno)).rejects.toMatchObject({ code: "TARGET_MISMATCH" });
    expect(s.select).not.toHaveBeenCalled();
    expect(s.dispatch).not.toHaveBeenCalled();
  },
);
it("awaits labels and validates labels, page bounds and Reading Mode before focus", async () => {
  const s = fixtureP1();
  s.tabs.selectedID = "zotero-pane";
  s.view._pageLabelsPromise = Promise.resolve().then(() => {
    s.view._pageLabels = [];
  });
  await expect(s.nav(label)).rejects.toMatchObject({ code: "PAGE_LABEL_NOT_FOUND" });
  s.view._pageLabels = ["i", "i"];
  await expect(s.nav(label)).rejects.toMatchObject({
    code: "AMBIGUOUS_PAGE_LABEL",
    details: { candidates: [0, 1] },
  });
  await expect(s.nav({ ...pageTo, pageIndex: 3 })).rejects.toMatchObject({
    status: 400,
    details: { pageCount: 3 },
  });
  s.r._internalReader!._state!.readingModeLoading = true;
  await expect(s.nav(pageTo)).rejects.toMatchObject({
    code: "CAPABILITY_UNAVAILABLE",
    details: { internal: "reading-mode" },
  });
  expect(s.select).not.toHaveBeenCalled();
  expect(s.activate).not.toHaveBeenCalled();
});
it("Stage A accepts a replacement in the chosen tab, focus:false cannot load it", async () => {
  const s = fixtureP1();
  s.tabs.selectedID = "library";
  s.tabs._tabs[0]!.type = "reader-unloaded";
  s.readers.length = 0;
  await expect(s.nav(pageTo, { focus: false })).rejects.toMatchObject({ code: "NOT_LOADED" });
  expect(s.select).not.toHaveBeenCalled();
  s.select.mockImplementation((id) => {
    s.tabs.selectedID = id;
    s.replace();
  });
  const result = await s.nav(pageTo);
  expect(result.source.readerInstanceID).toBe("reloaded");
  expect(result.verified).toBe("page");
  expect(s.select.mock.calls).toEqual([["a"]]);
  expect(s.dispatch).toHaveBeenCalledOnce();
});
it("a named initializing instance binds its late view and rejects replacement", async () => {
  const s = fixtureP1();
  const old = s.r._internalReader!;
  delete old._primaryView;
  const target = { readerInstanceID: s.r._instanceID };
  await expect(s.nav(pageTo, { target, focus: false })).rejects.toMatchObject({ code: "NOT_LOADED" });
  const call = s.nav(pageTo, { target });
  setTimeout(() => {
    old._primaryView = s.view;
  }, 5);
  expect((await call).source.readerInstanceID).toBe("instance-a");
  s.r._initPromise = pending();
  const changed = s.nav(pageTo, { target });
  setTimeout(() => s.replace(), 5);
  await expect(changed).rejects.toMatchObject({ code: "READER_CHANGED" });
});
it("password, readiness timeout, and a named disappearing reader end acquisition", async () => {
  const s = fixtureP1();
  s.r._initPromise = pending();
  const target = { readerInstanceID: s.r._instanceID };
  s.r._internalReader!._state!.passwordPopup = {};
  await expect(s.nav(pageTo, { target })).rejects.toMatchObject({
    code: "TEXT_UNAVAILABLE",
    details: { reason: "password" },
  });
  delete s.r._internalReader!._state!.passwordPopup;
  await expect(s.nav(pageTo, { target }, 65)).rejects.toMatchObject({ code: "READER_TIMEOUT" });
  const call = s.nav(pageTo, { target });
  setTimeout(() => s.readers.pop(), 5);
  await expect(call).rejects.toMatchObject({ code: "TARGET_GONE" });
});
it.each(["tab", "window", "wrong", "ambiguous"])("validates Reader.open outcome %s", async (outcome) => {
  const s = fixtureP1();
  s.readers.length = 0;
  s.tabs._tabs.length = 0;
  s.tabs.selectedID = "library";
  s.host.Reader.open = vi.fn(async () => {
    if (outcome === "ambiguous") {
      s.add("b");
      s.add("c");
      return undefined;
    }
    if (outcome === "wrong") return s.add("b", 2);
    if (outcome === "window") return s.add("w", 1, true);
    s.tabs._tabs.push({ id: "a", type: "reader", title: "a", data: { itemID: 1 } });
    s.readers.push(s.r);
    s.tabs.selectedID = "a";
    return s.r;
  });
  await expect(s.nav(pageTo, { focus: false })).rejects.toMatchObject({ code: "NOT_OPEN" });
  expect(s.host.Reader.open).not.toHaveBeenCalled();
  if (outcome === "tab") expect((await s.nav(pageTo)).verified).toBe("page");
  else
    await expect(s.nav(pageTo)).rejects.toMatchObject({
      code:
        outcome === "window"
          ? "CAPABILITY_UNAVAILABLE"
          : outcome === "wrong"
            ? "LOCATOR_DOCUMENT_MISMATCH"
            : "AMBIGUOUS_TARGET",
    });
  expect(s.host.Reader.open).toHaveBeenCalledExactlyOnceWith(1, undefined, {});
});
it("rect dispatch requires layout; page-only dispatch on a hidden tab does not", async () => {
  const s = fixtureP1();
  s.visible.mockReturnValue({ views: [] });
  s.tabs.selectedID = "library";
  await expect(s.nav(passage, { focus: false })).rejects.toMatchObject({
    code: "NOT_DISPATCHED",
    details: { reason: "not-laid-out" },
  });
  await expect(s.nav(passage, {}, 80)).rejects.toMatchObject({ code: "NOT_DISPATCHED" });
  expect(s.dispatch).not.toHaveBeenCalled();
  s.tabs.selectedID = "library";
  expect(await s.nav(pageTo, { focus: false })).toMatchObject({
    verified: null,
    verifyNote: "background",
  });
  expect(s.dispatch.mock.calls).toEqual([[{ pageIndex: 0 }, {}]]);
  s.visible.mockReturnValue({ views: [{ id: 1, visibleArea: null }] });
  expect((await s.nav(passage, { focus: false })).verified).toBeNull();
  expect(s.dispatch).toHaveBeenCalledTimes(2);
});
it("keeps a switched tab in front during label resolution and dispatches in background", async () => {
  const s = fixtureP1();
  s.tabs.selectedID = "a";
  let release!: () => void;
  s.view._pageLabelsPromise = new Promise<void>((r) => {
    release = r;
  });
  const call = s.nav(label);
  setTimeout(() => {
    s.tabs.selectedID = "other";
    release();
  }, 10);
  expect(await call).toMatchObject({ verified: null, verifyNote: "user-switched" });
  expect(s.select).not.toHaveBeenCalled();
  expect(s.activate).not.toHaveBeenCalled();
  expect(s.dispatch).toHaveBeenCalledOnce();
});
it("verifies visible focus:false with one-based IDs and normalized rects; caps stale and coarse results", async () => {
  const s = fixtureP1();
  s.visible.mockReturnValue({ views: [{ id: 1, visibleArea: { minX: 2, minY: 2, maxX: 3, maxY: 4 } }] });
  s.viewer.getPageView = vi.fn(() => ({ viewport: { convertToViewportRectangle: () => [4, 5, 2, 3] } }));
  expect((await s.nav(passage, { focus: false })).verified).toBe("passage");
  expect(s.viewer.getPageView).toHaveBeenCalledWith(0);
  expect((await s.nav({ ...passage, precision: "block" }, { focus: false })).verified).toBe("block");
  s.data.mockResolvedValue({ chars: [glyph("other", [2, 3, 4, 5])] });
  expect(await s.nav({ ...passage, quote: "saved" }, { focus: false })).toMatchObject({
    verified: "page",
    stale: true,
  });
  expect(s.select).not.toHaveBeenCalled();
  expect(s.activate).not.toHaveBeenCalled();
});
it("returns false after observable verification expires and discards a replaced view during dispatch", async () => {
  const s = fixtureP1();
  s.visible.mockReturnValue({ views: [{ id: 2, visibleArea: null }] });
  vi.useFakeTimers();
  const call = s.nav(pageTo, { focus: false });
  await vi.advanceTimersByTimeAsync(1600);
  expect((await call).verified).toBe(false);
  expect(s.dispatch).toHaveBeenCalledOnce();
  s.dispatch.mockImplementation(() => {
    s.r._internalReader!._primaryView = {};
  });
  const changed = expect(s.nav(pageTo)).rejects.toMatchObject({ code: "READER_CHANGED" });
  await vi.advanceTimersByTimeAsync(5);
  await changed;
});

it("reports a missing annotation capability separately from a missing key", async () => {
  const s = fixtureP1();
  annotationItem(s);
  delete s.host.Items.loadDataTypes;
  await expect(s.nav(anno)).rejects.toMatchObject({
    code: "CAPABILITY_UNAVAILABLE",
    details: { internal: "Items.loadDataTypes" },
  });
  await expect(s.nav({ ...anno, annotationKey: "absent" })).rejects.toMatchObject({
    status: 404,
    code: "NOT_FOUND",
  });
  expect(s.dispatch).not.toHaveBeenCalled();
});
it("a changed pinned view takes precedence over a rejected native dispatch", async () => {
  const s = fixtureP1();
  let dispatched!: () => void;
  const called = new Promise<void>((resolve) => {
    dispatched = resolve;
  });
  let rejectNative!: (error: Error) => void;
  s.dispatch.mockImplementation(
    () =>
      new Promise<void>((_, reject) => {
        rejectNative = reject;
        dispatched();
      }),
  );
  const call = s.nav(pageTo, { focus: false });
  await called;
  s.r._internalReader!._primaryView = {};
  rejectNative(new Error("stale native view"));
  await expect(call).rejects.toMatchObject({ status: 409, code: "READER_CHANGED" });
  expect(s.dispatch).toHaveBeenCalledOnce();
});

it("rejects an existing separate reader, and Stage A cannot follow the tab to another attachment", async () => {
  const s = fixtureP1();
  delete s.r.tabID;
  s.tabs._tabs.length = 0;
  await expect(s.nav(pageTo, { focus: false })).rejects.toMatchObject({
    code: "CAPABILITY_UNAVAILABLE",
    details: { internal: "separate-window" },
  });
  const loading = s.add("load");
  loading._initPromise = pending();
  s.tabs.selectedID = "load";
  s.add("other", 2);
  s.select.mockImplementation(() => {
    s.tabs._tabs[0]!.data = { itemID: 2 };
  });
  await expect(s.nav(pageTo, { target: { tabID: "load" } })).rejects.toMatchObject({
    code: "TARGET_GONE",
  });
  expect(s.dispatch).not.toHaveBeenCalled();
});
it("validates the page-only format before opening or selecting any reader", async () => {
  const s = fixtureP1();
  s.att.attachmentReaderType = "epub";
  for (const to of [pageTo, label])
    await expect(s.nav(to)).rejects.toMatchObject({
      status: 400,
      code: "INVALID_INPUT",
      details: { reason: "pdf-only" },
    });
  await expect(s.nav(passage)).rejects.toMatchObject({
    status: 400,
    code: "INVALID_INPUT",
    details: { reason: "format" },
  });
  expect(s.select).not.toHaveBeenCalled();
  expect(s.dispatch).not.toHaveBeenCalled();
});
it("waits for PDF layout before a single focused dispatch", async () => {
  const s = fixtureP1();
  s.visible.mockReturnValueOnce({ views: [] });
  expect((await s.nav(passage)).verified).toBe("passage");
  expect(s.dispatch).toHaveBeenCalledOnce();
});

it("reads native annotation fields only after the deferred load, independent of synced settings", async () => {
  const s = fixtureP1();
  const child = annotationItem(s);
  let loaded = false;
  s.host.Items.loadDataTypes = async (_items, types) => {
    if (types.includes("annotationDeferred")) loaded = true;
  };
  for (const [field, value] of Object.entries({
    annotationType: "underline",
    annotationPosition: child.annotationPosition,
    annotationText: "word",
  }))
    Object.defineProperty(child, field, {
      get() {
        expect(loaded).toBe(true);
        return value;
      },
    });
  const unused = vi.fn(() => {
    throw Error("cold settings");
  });
  Object.defineProperty(s.host, "SyncedSettings", { get: unused });
  Object.defineProperty(s.host, "Annotations", { get: unused });
  s.data.mockResolvedValue({ chars: [glyph("word", [2, 3, 4, 5])] });
  expect(await s.nav(anno)).toMatchObject({ arrivedAt: { quote: "word" }, verified: "passage" });
  expect(unused).not.toHaveBeenCalled();
  expect(s.dispatch).toHaveBeenCalledOnce();
});

it("distinguishes missing annotation methods from a malformed stored position", async () => {
  const s = fixtureP1();
  const child = annotationItem(s);
  child.annotationPosition = "{";
  await expect(s.nav(anno)).rejects.toMatchObject({ code: "LOCATOR_UNRESOLVED" });
  delete s.att.getAnnotations;
  await expect(s.nav(anno)).rejects.toMatchObject({
    code: "CAPABILITY_UNAVAILABLE",
    details: { internal: "getAnnotations" },
  });
  expect(s.dispatch).not.toHaveBeenCalled();
});

it.each([0, 1])("leaves stale unknown when quote extraction fails on page %i", async (failed) => {
  const s = fixtureP1();
  s.data.mockImplementation(async (req) =>
    (req as { pageIndex: number }).pageIndex === failed
      ? undefined
      : { chars: [glyph("other", [2, 3, 4, 5])] },
  );
  const result = await s.nav({ ...passage, quote: "saved", nextPageRects: [[2, 3, 4, 5]] });
  expect(result).not.toHaveProperty("stale");
  expect(result.verified).toBe("passage");
  expect(s.dispatch).toHaveBeenCalledOnce();
});

it("fails immediately when the user switches before case (b) can select the unloaded tab", async () => {
  const s = fixtureP1();
  vi.useFakeTimers();
  s.readers.length = 0;
  s.tabs._tabs[0]!.type = "reader-unloaded";
  s.tabs.selectedID = "library";
  s.host.Items.getByLibraryAndKeyAsync = async () => {
    s.tabs.selectedID = "user-choice";
    return s.att;
  };
  await expect(s.nav(pageTo, { target: { tabID: "a" } })).rejects.toMatchObject({
    status: 409,
    code: "NOT_LOADED",
    details: { verifyNote: "user-switched" },
  });
  expect(s.tabs.selectedID).toBe("user-choice");
  expect(s.select).not.toHaveBeenCalled();
  expect(s.activate).not.toHaveBeenCalled();
  expect(s.dispatch).not.toHaveBeenCalled();
});

it.each(["reader._iframeWindow", "Components.utils.cloneInto"])(
  "detects the missing dispatch capability %s",
  async (internal) => {
    const s = fixtureP1();
    if (internal === "reader._iframeWindow") delete s.r._iframeWindow;
    else vi.stubGlobal("Components", {});
    await expect(s.nav(pageTo, { focus: false })).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE",
      details: { internal },
    });
    expect(s.dispatch).not.toHaveBeenCalled();
  },
);

it.each(["poll", "native-pending", "clock-overrun", "late-delivery"] as const)(
  "returns one late dispatch over HTTP (%s)",
  async (scenario) => {
    vi.useFakeTimers();
    const s = fixtureP1(),
      start = Date.now();
    s.visible.mockReturnValue({ views: [] });
    s.view._pageLabelsPromise = new Promise<void>((resolve) => setTimeout(resolve, 19000));
    if (scenario === "clock-overrun") s.tabs.selectedID = "library";
    s.dispatch.mockImplementation(() => {
      expect(Date.now() - start).toBe(19000);
      if (scenario === "clock-overrun") vi.setSystemTime(start + 20001);
      if (scenario === "native-pending") return pending();
    });
    const registry: Registry = {},
      token = "a".repeat(64);
    register(registry, {
      port: () => 23119,
      token: () => token,
      decode: String,
      bundleURL: "bridge.js",
      log: vi.fn(),
      async run(...args) {
        if (args[0] !== "navigate") throw Error("unexpected operation");
        const result = await navigate(s.host, args[1], args[2], args[3]);
        if (scenario === "late-delivery") {
          // Let the HTTP timer fire before it receives the completed adapter result.
          await new Promise<void>((resolve) => setTimeout(resolve, 300));
        }
        return result;
      },
    });
    const body = JSON.stringify({ auth: token, input: { to: label, focus: false } });
    const endpoint = new registry[PREFIX + "navigate"]!();
    const call = endpoint.init({
      headers: { host: "localhost:23119", "content-type": MEDIA, "content-length": String(body.length) },
      data: body,
    });
    await vi.advanceTimersByTimeAsync(
      scenario === "late-delivery" ? 20050 : scenario === "clock-overrun" ? 19000 : 19750,
    );
    const [status, , json] = await call;
    expect(status).toBe(200);
    expect(JSON.parse(json)).toMatchObject({
      verified: scenario === "clock-overrun" ? null : false,
      verifyNote: "deadline",
    });
    expect(s.dispatch).toHaveBeenCalledOnce();
  },
);

it("keeps a successful verification when the final pin check crosses the cutoff", async () => {
  vi.useFakeTimers();
  const f = fixtureP1();
  f.visible.mockImplementation(() => {
    vi.setSystemTime(Date.now() + 3000);
    return { views: [{ id: 1, visibleArea: null }] };
  });
  const result = await f.nav(pageTo);
  expect(result.verified).toBe("page");
  expect(result).not.toHaveProperty("verifyNote");
});
it("maps a rejected native navigation on an unchanged view to native-error", async () => {
  const f = fixtureP1();
  f.dispatch.mockRejectedValue(new TypeError("private detail"));
  await expect(f.nav(pageTo)).rejects.toMatchObject({
    status: 409,
    code: "NOT_DISPATCHED",
    details: { reason: "native-error" },
  });
  expect(f.dispatch).toHaveBeenCalledOnce();
});
