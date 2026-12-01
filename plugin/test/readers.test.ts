import { expect, it, vi } from "vitest";
import { context, listTabs } from "@zotero-reader-bridge/shared";
import { attachment, fixture, pdfView, pending } from "./readers.js";
it.each([
  ["zotero-pane", null],
  ["note-a", null],
  ["reader-b", "reader-b"],
] as const)("reports the selected reader ID when %s is selected", async (selectedID, expected) => {
  const f = fixture();
  // Zotero 10.0.9 tabs.js:73–85 defines the library tab and the reader and note tab types.
  f.tabs._tabs.push({ id: "zotero-pane", type: "library", title: "Library" });
  f.add("reader-a");
  f.tabs._tabs.push({ id: "note-a", type: "note", title: "Note" });
  f.add("reader-b", 2);
  f.tabs.selectedID = selectedID;
  const result = await f.list();
  expect(result.selectedTabID).toBe(expected);
  expect(result.tabs.map((row) => [row.tabID, row.selected])).toEqual([
    ["reader-a", false],
    ["reader-b", expected === "reader-b"],
  ]);
});
it("lists primary readiness, separate windows, loading and unloaded tabs without selecting", async () => {
  const f = fixture();
  const a = f.add("a");
  const b = f.add("b");
  f.add("c", 1, true);
  f.add("d");
  a._internalReader!._secondaryView = { initializedPromise: pending() };
  a._internalReader!._lastViewPrimary = false;
  b._initPromise = pending();
  f.tabs._tabs[1]!.type = "reader-loading";
  f.tabs._tabs[2]!.type = "reader-unloaded";
  f.readers.pop();
  f.tabs.selectedID = "a";
  const result = listTabs.parse(await f.list());
  expect(result.tabs.map((t) => [t.tabID, t.state, t.selected])).toEqual([
    ["a", "ready", true],
    ["b", "loading", false],
    ["d", "unloaded", false],
    [null, "ready", false],
  ]);
  expect(result.tabs.every((t) => t.lastSavedLocationScope === "attachment")).toBe(true);
  expect(result.tabs.at(-1)).toMatchObject({ window: "separate", title: "window c" });
  expect(context.parse(await f.context())).toMatchObject({
    state: "loading",
    location: null,
    lastSavedLocation: { kind: "pdf-pageIndex", pageIndex: 3 },
    selection: { status: "unavailable", reason: "not-ready" },
    view: { pane: null, splitView: null, readingMode: null },
  });
  expect((await f.context({ tabID: "d" })).state).toBe("unloaded");
});
it("omits a vanished tab, preserves a failed row and completes healthy rows", async () => {
  const f = fixture();
  f.add("a");
  f.add("b", 2);
  f.add("c", 3);
  f.items.get(2)!.getAttachmentLastPageIndex = () => {
    throw new Error("gone");
  };
  const result = f.list();
  f.tabs._tabs.shift();
  expect((await result).tabs.map((t) => [t.tabID, t.state])).toEqual([
    ["b", "unloaded"],
    ["c", "ready"],
  ]);
});
it("resolves compound identity, ignores window focus, and rejects conflicting libraries and instances", async () => {
  const f = fixture();
  f.add("a");
  f.add("b", 2);
  f.add("w", 1, true);
  expect(
    (await f.context({ tabID: "a", readerInstanceID: "instance-a", attachment })).source.tabID,
  ).toBe("a");
  expect((await f.context({ readerInstanceID: "instance-w" })).source.window).toBe("separate");
  await expect(f.context()).rejects.toMatchObject({ code: "NO_ACTIVE_READER", status: 400 });
  for (const target of [
    { tabID: "a", attachment: { ...attachment, libraryID: 2 } },
    { tabID: "a", readerInstanceID: "instance-b" },
    { readerInstanceID: "instance-b", attachment },
    { readerInstanceID: "missing", tabID: "b", attachment },
  ]) {
    await expect(f.context(target)).rejects.toMatchObject({
      code: "TARGET_MISMATCH",
      details: { fields: expect.any(Array) },
    });
  }
  for (const target of [
    { tabID: "missing" },
    { readerInstanceID: "missing" },
    { tabID: "a", readerInstanceID: "missing" },
  ]) {
    await expect(f.context(target)).rejects.toMatchObject({ code: "TARGET_GONE" });
  }
  await expect(f.context({ attachment: { ...attachment, libraryID: 3 } })).rejects.toMatchObject({
    code: "NOT_OPEN",
  });
});
it("prefers the selected candidate, single ready candidate, then single candidate; reports ambiguity", async () => {
  const f = fixture();
  const a = f.add("a");
  const b = f.add("b", 1, true);
  await expect(f.context({ attachment })).rejects.toMatchObject({
    code: "AMBIGUOUS_TARGET",
    details: {
      candidates: [
        { tabID: "a", readerInstanceID: "instance-a", state: "ready" },
        { tabID: null, readerInstanceID: "instance-b", state: "ready" },
      ],
    },
  });
  a._initPromise = pending();
  f.tabs.selectedID = "a";
  expect((await f.context({ attachment })).source.tabID).toBe("a");
  f.tabs.selectedID = "library";
  expect((await f.context({ attachment })).source.readerInstanceID).toBe("instance-b");
  b._initPromise = pending();
  await expect(f.context({ attachment })).rejects.toMatchObject({ code: "AMBIGUOUS_TARGET" });
  f.readers.pop();
  expect((await f.context({ attachment })).state).toBe("loading");
});
it.each(["view", "pane", "mode", "reader"])(
  "rejects Stage B %s replacement mid-await",
  async (change) => {
    const f = fixture();
    const r = f.add("a");
    const call = f.context({ tabID: "a" });
    if (change === "view") r._internalReader!._primaryView = pdfView();
    if (change === "pane") r._internalReader!._lastViewPrimary = false;
    if (change === "mode") r._internalReader!._state!.readingModeLoading = true;
    if (change === "reader") {
      f.readers.pop();
      f.add("a");
    }
    await expect(call).rejects.toMatchObject({ code: "READER_CHANGED", status: 409 });
  },
);
it("rechecks after async attachment metadata and maps dead-wrapper errors", async () => {
  const f = fixture();
  const r = f.add("a");
  vi.spyOn(f.host.Items, "getAsync").mockImplementationOnce(async () => {
    r._internalReader!._primaryView = pdfView();
    return f.items.get(1)!;
  });
  await expect(f.context({ tabID: "a" })).rejects.toMatchObject({ code: "READER_CHANGED" });
  Object.defineProperty(r._internalReader!._primaryView, "_selectionRanges", {
    get() {
      throw new TypeError("can't access dead object");
    },
  });
  await expect(f.context({ tabID: "a" })).rejects.toMatchObject({ code: "READER_CHANGED" });
});
it("uses selected pane stats in Reading Mode for all three signals", async () => {
  for (const signal of ["enabled", "sdt", "loading"]) {
    const f = fixture();
    const r = f.add("a");
    const ir = r._internalReader!;
    ir._lastViewPrimary = false;
    ir._secondaryView = pdfView();
    ir._state!.secondaryViewStats = { pageIndex: 5 };
    if (signal === "enabled") ir._state!.secondaryReadingModeEnabled = true;
    if (signal === "sdt") ir._secondarySDTView = {};
    if (signal === "loading") ir._state!.readingModeLoading = true;
    for (const kind of ["pdf", "epub", "snapshot"] as const) {
      f.items.get(1)!.attachmentReaderType = kind;
      const out = context.parse(await f.context({ tabID: "a" }));
      expect(out).toMatchObject({
        view: { pane: "secondary", readingMode: true, splitView: true },
        selection: { status: "unavailable", reason: "reading-mode" },
      });
      if (kind === "pdf")
        expect(out.location).toMatchObject({ pageIndex: 5, pageLabel: "6", precision: "page" });
      else expect(out).toMatchObject({ location: null, locationNote: "reading-mode" });
    }
  }
});
it("PDF current page uses viewer before stats; missing capability is typed", async () => {
  const f = fixture();
  const r = f.add("a");
  f.tabs.selectedID = "a";
  const view = r._internalReader!._primaryView!;
  const out = context.parse(await f.context());
  expect(out).toMatchObject({
    location: { pageIndex: 3, precision: "page", pageLabel: "iv" },
    pageCount: 680,
    selection: {
      status: "current",
      text: "字 字",
      textNormalized: "字字",
      partial: false,
      locator: { quote: "字 字", precision: "passage" },
    },
  });
  delete view._iframeWindow;
  expect((await f.context()).location).toMatchObject({ pageIndex: 1, pageLabel: "ii" });
  delete view._selectionRanges;
  await expect(f.context()).rejects.toMatchObject({
    code: "CAPABILITY_UNAVAILABLE",
    details: { internal: "_selectionRanges" },
  });
});
it("PDF collapses by raw[0], sorts, slices two, and tests adjacency without mutating the native ranges", async () => {
  const f = fixture();
  const r = f.add("a");
  f.tabs.selectedID = "a";
  const v = r._internalReader!._primaryView!;
  const range = (pageIndex: number) => ({
    pageIndex,
    text: "P" + pageIndex,
    collapsed: false,
    position: { rects: [[0, 1, 2, 3] as [number, number, number, number]] },
  });
  const raw = [range(4), range(2), range(3)];
  v._selectionRanges = raw;
  raw[0]!.collapsed = true;
  expect((await f.context()).selection).toEqual({ status: "none" });
  raw[0]!.collapsed = false;
  expect((await f.context()).selection).toMatchObject({
    text: "P2 P3",
    partial: true,
    locator: { pageIndex: 2, pageLabel: "iii", nextPageRects: [[0, 1, 2, 3]] },
  });
  expect(raw.map((r) => r.pageIndex)).toEqual([4, 2, 3]);
  raw.pop();
  const nonadjacent = (await f.context()).selection;
  expect(nonadjacent).toMatchObject({ text: "P2", partial: true, locator: { pageIndex: 2 } });
  if (nonadjacent.status === "current") expect(nonadjacent.locator).not.toHaveProperty("nextPageRects");
  raw.length = 0;
  expect((await f.context()).selection).toEqual({ status: "none" });
});
it.each([0, 1])(
  "PDF drops geometry if page %i exceeds 64 merged lines; text remains bounded",
  async (index) => {
    const f = fixture();
    const r = f.add("a");
    const v = r._internalReader!._primaryView!;
    const ranges = [0, 1].map((pageIndex) => ({
      pageIndex,
      text: "書".repeat(12000),
      position: { rects: [[0, 1, 2, 3] as [number, number, number, number]] },
    }));
    v._selectionRanges = ranges;
    ranges[index]!.position.rects = Array.from({ length: 65 }, (_, i) => [0, i, 2, i + 1]);
    const sel = (await f.context({ tabID: "a" })).selection;
    expect(sel).toMatchObject({ status: "current", partial: true, locator: { precision: "page" } });
    if (sel.status === "current") {
      expect(sel.text.length).toBe(20000);
      expect(sel.locator).not.toHaveProperty("rects");
    }
  },
);
it("keeps a live reader row if its attachment fetch rejects during enumeration", async () => {
  const f = fixture();
  f.add("a");
  f.add("b", 2);
  vi.spyOn(f.host.Items, "getAsync").mockRejectedValueOnce({ name: "UnloadedDataException" });
  expect((await f.list()).tabs.map((r) => [r.tabID, r.state, r.format])).toEqual([
    ["a", "unloaded", "pdf"],
    ["b", "ready", "pdf"],
  ]);
});
it("copies a complete adjacent two-page selection, including both geometry arrays", async () => {
  const f = fixture();
  const r = f.add("a");
  const ranges = r._internalReader!._primaryView!._selectionRanges!;
  ranges.push({ pageIndex: 4, text: "second", position: { rects: [[0, 0, 2, 4]] } });
  const out = await f.context({ tabID: "a" });
  ranges[0]!.position.rects.length = 0;
  ranges[1]!.position.rects[0]![0] = 1;
  expect(out.selection).toMatchObject({
    text: "字 字 second",
    partial: false,
    locator: {
      precision: "passage",
      pageIndex: 3,
      rects: [[40.5, 144.6, 188.8, 154.1]],
      nextPageRects: [[0, 0, 2, 4]],
    },
  });
});
it("omits a deleted attachment, preserves healthy captures, and reports a named missing tab as gone", async () => {
  const f = fixture();
  f.add("a");
  f.add("missing", 2);
  f.readers.pop();
  f.tabs._tabs[1]!.type = "reader-unloaded";
  f.items.delete(2);
  f.tabs.selectedID = "a";
  expect((await f.context()).source.tabID).toBe("a");
  expect((await f.context({ readerInstanceID: "instance-a" })).source.tabID).toBe("a");
  // The surviving unloaded tab has no format/key in its UI data (Host 1988–1995, Tabs 988–1000).
  expect((await f.list()).tabs.map((row) => [row.tabID, row.state])).toEqual([["a", "ready"]]);
  expect((await f.context({ attachment })).source.tabID).toBe("a");
  await expect(f.context({ tabID: "missing" })).rejects.toMatchObject({
    code: "TARGET_GONE",
    status: 409,
  });
});

it.each([
  { collapsed: true, rects: [], text: "" },
  { collapsed: true, rects: [[0, 1, 2, 3]], text: "ignored" },
  { collapsed: false, rects: [], text: "ignored" },
])("ignores a collapsed or empty next-page PDF head %#", async ({ collapsed, rects, text }) => {
  // Bundle 43305–43307,43343–43350: the head can be present at offset zero on the next page.
  const f = fixture();
  const r = f.add("a");
  r._internalReader!._primaryView!._selectionRanges!.push({
    pageIndex: 4,
    text,
    collapsed,
    position: { rects: rects as [number, number, number, number][] },
  });
  const selection = (await f.context({ tabID: "a" })).selection;
  expect(selection).toMatchObject({
    status: "current",
    text: "字 字",
    partial: false,
    locator: {
      precision: "passage",
      pageIndex: 3,
      quote: "字 字",
      rects: [[40.5, 144.6, 188.8, 154.1]],
    },
  });
  if (selection.status === "current") expect(selection.locator).not.toHaveProperty("nextPageRects");
});

it("retains an unloaded row whose cached format survives a metadata read failure", async () => {
  const f = fixture();
  f.add("a");
  f.add("b", 2);
  f.readers.pop();
  f.tabs._tabs[1]!.type = "reader-unloaded";
  f.host.Items.get = (id) => f.items.get(id) ?? false;
  const read = f.host.Items.getAsync;
  vi.spyOn(f.host.Items, "getAsync").mockImplementation(async (id) => {
    if (id === 2) throw { name: "UnloadedDataException" };
    return read(id);
  });
  expect((await f.list()).tabs.map((row) => [row.tabID, row.format, row.state])).toEqual([
    ["a", "pdf", "ready"],
    ["b", "pdf", "unloaded"],
  ]);
  // Without either a cached item or live reader the format is no longer known.
  delete f.host.Items.get;
  expect((await f.list()).tabs.map((row) => row.tabID)).toEqual(["a"]);
  await expect(f.context({ tabID: "b" })).rejects.toMatchObject({ code: "TARGET_GONE", status: 409 });
});

it("omits an unloaded row with a known key but unresolvable reader type", async () => {
  const f = fixture();
  f.add("a");
  f.add("b", 2);
  f.readers.pop();
  f.tabs._tabs[1]!.type = "reader-unloaded";
  Object.defineProperty(f.items.get(2)!, "attachmentReaderType", { get: () => undefined });
  expect((await f.list()).tabs.map((row) => row.tabID)).toEqual(["a"]);
  await expect(f.context({ tabID: "b" })).rejects.toMatchObject({ code: "TARGET_GONE", status: 409 });
  expect((await f.context({ attachment })).source.tabID).toBe("a");
});

it.each(["deleted item", "missing format"])(
  "clears the selected reader with a %s and reports the default target as gone",
  async (cause) => {
    const f = fixture();
    f.add("healthy");
    f.add("stale", 2);
    f.tabs.selectedID = "stale";
    f.readers.pop();
    f.tabs._tabs[1]!.type = "reader-unloaded";
    // DataObjects 360–363 returns false for a missing key. Item 3530 defines the format getter.
    if (cause === "deleted item") f.items.delete(2);
    else Object.defineProperty(f.items.get(2)!, "attachmentReaderType", { get: () => undefined });
    const result = await f.list();
    expect(result.selectedTabID).toBeNull();
    expect(result.tabs.map((row) => [row.tabID, row.selected])).toEqual([["healthy", false]]);
    await expect(f.context()).rejects.toMatchObject({ status: 409, code: "TARGET_GONE" });
    expect((await f.context({ attachment })).source.tabID).toBe("healthy");
  },
);

it("reports a missing identity lookup even when the reader has a cached item", async () => {
  const f = fixture();
  const reader = f.add("a");
  reader._item = f.items.get(1)!;
  Reflect.deleteProperty(f.host.Items, "getLibraryAndKeyFromID");
  const error = {
    status: 409,
    code: "CAPABILITY_UNAVAILABLE",
    details: { internal: "Items.getLibraryAndKeyFromID" },
  };
  await expect(f.list()).rejects.toMatchObject(error);
  await expect(f.context({ tabID: "a" })).rejects.toMatchObject(error);
});

it.each(["absent", "throws"])(
  "reports an unsupported attachmentReaderType getter (%s)",
  async (mode) => {
    const f = fixture();
    f.add("a");
    const item = f.items.get(1)!;
    if (mode === "absent") {
      Reflect.deleteProperty(item, "attachmentReaderType");
    } else {
      Object.defineProperty(item, "attachmentReaderType", {
        get() {
          throw new Error("unsupported getter");
        },
      });
    }
    const error = {
      status: 409,
      code: "CAPABILITY_UNAVAILABLE",
      details: { internal: "attachmentReaderType" },
    };
    await expect(f.list()).rejects.toMatchObject(error);
    await expect(f.context({ tabID: "a" })).rejects.toMatchObject(error);
  },
);

it("lists a reader as loading when its primary view appears during the metadata await", async () => {
  const f = fixture();
  const ir = f.add("a")._internalReader!;
  delete ir._primaryView;
  const capture = f.list();
  ir._primaryView = pdfView();
  expect((await capture).tabs).toMatchObject([{ tabID: "a", state: "loading" }]);
});

it("lists and captures a not-ready reader after host initialization rejects", async () => {
  const f = fixture();
  const r = f.add("a");
  r._initPromise = Promise.reject(new Error("initialization failed"));
  expect(await f.context({ tabID: "a" })).toMatchObject({
    state: "loading",
    location: null,
    selection: { status: "unavailable", reason: "not-ready" },
  });
  expect((await f.list()).tabs).toMatchObject([{ tabID: "a", state: "loading" }]);
});

it("backs the title cap off a UTF-16 unit at a split surrogate pair", async () => {
  const f = fixture();
  f.add("a");
  f.tabs.selectedID = "a";
  f.tabs._tabs[0]!.title = "x".repeat(999) + "𠀀";
  for (const fields of [(await f.list()).tabs[0], (await f.context()).source])
    expect(fields).toMatchObject({ title: "x".repeat(999), titleTruncated: true });
});
