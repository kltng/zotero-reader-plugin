import { afterEach, expect, it, vi } from "vitest";
import { annotationsOutput, bytes, type AnnotationsInput } from "@zotero-reader-bridge/shared";
import { getAnnotations } from "../src/adapter/get-annotations.js";
import type { Item } from "../src/adapter/native.js";
import { fixtureP1 } from "./p1-fixture.js";
import { attachment } from "./readers.js";
afterEach(() => vi.unstubAllGlobals());
function setup() {
  const s = fixtureP1();
  s.tabs._tabs.length = 0;
  s.readers.length = 0;
  s.att.getTabTitle = vi.fn(async () => "Document");
  const ids: number[] = [];
  // Item 4667–4694 returns IDs. Objects 152–213 may return cached children first and omit a missing ID.
  s.att.getAnnotations = vi.fn(() => ids);
  s.host.Items.loadDataTypes = vi.fn(async () => {});
  s.host.Date = { sqlToISO8601: (date) => date.replace(" ", "T") + "Z" };
  function add(id: number, extra: Partial<Item> = {}) {
    const item: Item = {
      ...attachment,
      id,
      key: "K" + id,
      attachmentReaderType: "pdf",
      isAnnotation: () => true,
      parentItemID: 1,
      annotationType: "highlight",
      annotationText: "word",
      annotationComment: "",
      annotationColor: "#ffd400",
      annotationSortIndex: String(id).padStart(5, "0"),
      annotationPageLabel: "ii",
      annotationIsExternal: false,
      annotationAuthorName: null,
      annotationPosition: JSON.stringify({ pageIndex: 1, rects: [[0, 1, 2, 3]] }),
      getTags: () => [{ tag: "tag" }],
      dateModified: "2026-01-01 00:00:00",
      ...extra,
    };
    ids.push(id);
    s.items.set(id, item);
    return item;
  }
  const run = (extra: AnnotationsInput = {}) =>
    getAnnotations(s.host, { target: { attachment }, ...extra }, Date.now() + 15000);
  return { ...s, add, run, ids };
}
it("loads cold IDs, annotation fields, tags and title prerequisites in order without resolving a reader", async () => {
  const s = setup();
  const a = s.add(3),
    b = s.add(2);
  const events: string[] = [];
  let dataReady = false,
    titleReady = false,
    parentReady = false;
  s.att.parentItemID = 9;
  const parent = { ...s.att, id: 9, key: "parent" };
  s.items.set(9, parent);
  s.host.getMainWindow = () => {
    throw Error("no UI");
  };
  s.att.getAnnotations = vi.fn((includeTrashed, asIDs) => {
    expect([includeTrashed, asIDs]).toEqual([false, true]);
    expect(events).toEqual(["childItems"]);
    events.push("ids");
    return [3, 2];
  });
  const get = s.host.Items.getAsync;
  s.host.Items.getAsync = async (ids) => {
    events.push("get:" + String(ids));
    return get(ids);
  };
  s.host.Items.loadDataTypes = vi.fn(async (items, types) => {
    events.push(types.join(","));
    if (types.includes("annotationDeferred")) {
      expect(items).toEqual([a, b]);
      dataReady = true;
    }
    if (types.includes("itemData")) {
      if (items[0] === s.att) titleReady = true;
      else parentReady = true;
    }
  });
  s.att.getTabTitle = async () => {
    expect(titleReady && parentReady).toBe(true);
    return "Document";
  };
  for (const field of [
    "annotationType",
    "annotationText",
    "annotationPosition",
    "annotationSortIndex",
    "annotationComment",
    "getTags",
  ] as const) {
    const val = a[field];
    Object.defineProperty(a, field, {
      get() {
        expect(dataReady).toBe(true);
        return val;
      },
    });
  }
  const res = annotationsOutput.parse(await s.run());
  expect(events).toEqual([
    "childItems",
    "ids",
    "get:3,2",
    "annotation,annotationDeferred,tags",
    "itemData",
    "get:9",
    "itemData,childItems,creators",
  ]);
  expect(res.source).toMatchObject({
    title: "Document",
    pane: null,
    tabID: null,
    readerInstanceID: null,
    window: null,
    attachment: { ...attachment, itemID: 1 },
  });
  expect(res.annotations.map((row) => row.key)).toEqual(["K2", "K3"]);
  expect(res.annotations[0]).toMatchObject({
    pageLabel: "ii",
    locator: { format: "pdf", pageIndex: 1, rects: [[0, 1, 2, 3]] },
    dateModified: "2026-01-01T00:00:00Z",
    tags: ["tag"],
  });
});
it("returns 404 for a missing attachment and rejects non-PDF page ranges", async () => {
  const s = setup();
  await expect(s.run({ target: { attachment: { libraryID: 1, key: "absent" } } })).rejects.toMatchObject(
    { status: 404, code: "NOT_FOUND" },
  );
  s.att.attachmentReaderType = "epub";
  await expect(s.run({ pageRange: { from: 0, to: 0 } })).rejects.toMatchObject({
    status: 400,
    code: "INVALID_INPUT",
  });
});
it("filters type, first page, parent, library, and trash before applying sorted limit", async () => {
  const s = setup();
  s.add(8);
  s.add(6);
  s.add(3, { deleted: true });
  s.add(4, { parentItemID: 20 });
  s.add(5, { libraryID: 2 });
  s.add(7, {
    annotationPosition: JSON.stringify({
      pageIndex: 0,
      rects: [[0, 0, 1, 1]],
      nextPageRects: [[0, 0, 1, 1]],
    }),
  });
  s.add(9, { annotationType: "note" });
  expect(await s.run({ types: ["highlight"], pageRange: { from: 1, to: 1 }, limit: 1 })).toMatchObject({
    truncated: true,
    skipped: 0,
    annotations: [{ key: "K6" }],
  });
});
it("emits ink bounds or a page fallback, caps comments and applies S9", async () => {
  const s = setup();
  s.add(2, {
    annotationType: "ink",
    annotationText: null,
    annotationComment: "文".repeat(4001),
    annotationPosition: JSON.stringify({
      pageIndex: 0,
      paths: [
        [4, 8, 2, 9],
        [12, 1, 8, 7],
      ],
    }),
  });
  s.add(3, {
    annotationType: "ink",
    annotationPosition: JSON.stringify({ pageIndex: 0, paths: [[1, 2, 1, 3]] }),
  });
  s.add(4, {
    annotationPosition: JSON.stringify({
      pageIndex: 0,
      rects: Array.from({ length: 65 }, (_, i) => [0, i, 1, i + 1]),
    }),
  });
  const result = await s.run();
  expect(result.annotations).toMatchObject([
    {
      text: null,
      comment: "文".repeat(4000),
      commentTruncated: true,
      locator: { precision: "passage", rects: [[2, 1, 12, 9]] },
    },
    { locator: { precision: "page" } },
    { locator: { precision: "page" } },
  ]);
});
it.each(["epub", "snapshot"] as const)(
  "returns valid %s positions and retains text with an oversized locator",
  async (format) => {
    const s = setup();
    s.att.attachmentReaderType = format;
    const position = (long: boolean) =>
      format === "epub"
        ? {
            type: "FragmentSelector",
            value: "epubcfi(/6/2!/" + (long ? "1".repeat(17000) : "4") + ",/1:0,/1:3)",
          }
        : { type: "CssSelector", value: long ? "x".repeat(17000) : "#a" };
    for (const [i, long] of [false, true].entries())
      s.add(i + 2, { annotationPosition: JSON.stringify(position(long)) });
    expect((await s.run()).annotations).toMatchObject([
      { locator: { format, precision: "passage" } },
      { text: "word", locator: null, locatorOmitted: "too-large" },
    ]);
  },
);
it("counts missing, malformed, unloadable, and unserializable records separately", async () => {
  const s = setup();
  s.ids.push(7);
  s.add(2);
  s.add(3, { annotationPosition: "{}" });
  s.add(4, {
    getTags: () => {
      throw Error("record");
    },
  });
  s.add(5);
  s.host.Items.loadDataTypes = async (items, types) => {
    if (types.includes("tags") && items.some((i) => i.id === 5)) throw Error("load");
  };
  expect(await s.run()).toMatchObject({ skipped: 4, truncated: false, annotations: [{ key: "K2" }] });
});
it("stops before a serialized annotation crosses 1 MiB, including the first oversized row", async () => {
  const s = setup();
  const first = s.add(2, { annotationText: "龍".repeat(100000) });
  for (let id = 3; id < 8; id++) s.add(id, { annotationText: first.annotationText! });
  const r = await s.run();
  expect(r.annotations.map((a) => a.key)).toEqual(["K2", "K3", "K4"]);
  expect(bytes(JSON.stringify(r))).toBeLessThanOrEqual(1024 * 1024);
  expect(r.truncated).toBe(true);
  first.annotationText = "龍".repeat(360000);
  expect(await s.run()).toMatchObject({ annotations: [], truncated: true, skipped: 0 });
});
it("uses named and default UI identifiers only to identify a document, even if unloaded", async () => {
  const s = setup();
  s.add(2);
  s.tabs._tabs.push({ id: "a", data: { itemID: 1 }, title: "UI title", type: "reader-unloaded" });
  s.tabs.selectedID = "a";
  for (const input of [{}, { target: { tabID: "a" } }]) {
    const out = await getAnnotations(s.host, input, Date.now() + 15000);
    expect(out.source).toMatchObject({ tabID: "a", pane: null, title: "UI title" });
    expect(out.annotations).toHaveLength(1);
  }
  await expect(
    s.run({ target: { tabID: "a", attachment: { libraryID: 1, key: "wrong" } } }),
  ).rejects.toMatchObject({ code: "TARGET_MISMATCH" });
});

it("keeps annotations and the capped attachment title when a creators-less parent display title throws", async () => {
  const s = setup();
  s.add(2);
  s.att.parentItemID = 9;
  const parent = {
    ...s.att,
    id: 9,
    key: "parent",
    getDisplayTitle: vi.fn(() => {
      throw Error("missing creators");
    }),
  };
  s.items.set(9, parent);
  // Item 1138–1144, 1289: formatting a title can need creators on the attachment parent.
  s.att.getTabTitle = async () => parent.getDisplayTitle();
  s.att.getField = vi.fn(() => "t".repeat(999) + "𠀀");
  const out = annotationsOutput.parse(await s.run());
  expect(s.host.Items.loadDataTypes).toHaveBeenCalledWith(
    [parent],
    ["itemData", "childItems", "creators"],
  );
  expect(parent.getDisplayTitle).toHaveBeenCalledOnce();
  expect(s.att.getField).toHaveBeenCalledWith("title");
  expect(out.source).toMatchObject({ title: "t".repeat(999), titleTruncated: true });
  expect(out.annotations).toMatchObject([{ key: "K2" }]);
});
it("returns a typed 500 only when every child load fails, retaining partial successes", async () => {
  const s = setup();
  expect(await s.run()).toMatchObject({ annotations: [], skipped: 0 });
  s.add(2);
  s.add(3);
  const attempts: number[][] = [];
  let failAll = true;
  s.host.Items.loadDataTypes = async (items, types) => {
    if (!types.includes("annotationDeferred")) return;
    attempts.push(items.map((i) => i.id!));
    if (failAll || items.some((i) => i.id === 2)) throw Error("cannot load");
  };
  await expect(s.run()).rejects.toMatchObject({ status: 500, code: "ANNOTATIONS_UNAVAILABLE" });
  expect(attempts).toEqual([[2, 3], [2], [3]]);
  failAll = false;
  expect(await s.run()).toMatchObject({ annotations: [{ key: "K3" }], skipped: 1 });
  s.ids.splice(0, 2, 99);
  expect(await s.run()).toMatchObject({ annotations: [], skipped: 1 });
});
it("keeps comment and annotation quotes whole at a surrogate pair boundary", async () => {
  const s = setup();
  s.add(2, { annotationComment: "c".repeat(3999) + "𠀀", annotationText: "t".repeat(199) + "𠀀" });
  expect((await s.run()).annotations).toMatchObject([
    { comment: "c".repeat(3999), commentTruncated: true, locator: { quote: "t".repeat(199) } },
  ]);
});
it("omits the highlight quote on a stored EPUB point CFI", async () => {
  const s = setup();
  s.att.attachmentReaderType = "epub";
  s.add(2, {
    annotationPosition: JSON.stringify({ type: "FragmentSelector", value: "epubcfi(/6/2!/4/1:0)" }),
  });
  const [row] = (await s.run()).annotations;
  expect(row).toMatchObject({ text: "word", locator: { precision: "section" } });
  expect(row!.locator).not.toHaveProperty("quote");
});
it("derives unstored internal group author names through the cached Zotero user lookup", async () => {
  const s = setup(),
    group = { library: { libraryType: "group" }, createdByUserID: 17 };
  // annotations.js 138–151; users.js 132–134.
  const getName = vi.fn((id: number) => (id === 17 ? "Group author" : ""));
  s.host.Users = { getName };
  s.add(2, { ...group, annotationAuthorName: "Stored" });
  s.add(3, { ...group, annotationAuthorName: "" });
  s.add(4, { ...group, createdByUserID: null });
  s.add(5, { ...group, library: { libraryType: "user" } });
  s.add(6, { ...group, annotationIsExternal: true });
  s.add(7, { ...group, createdByUserID: 18 });
  expect((await s.run()).annotations.map((a) => a.authorName)).toEqual([
    "Stored",
    "Group author",
    null,
    null,
    null,
    null,
  ]);
  expect(getName.mock.calls).toEqual([[17], [18]]);
});

it("loads the attachment's title field when the UI title getter fails", async () => {
  const s = setup();
  s.add(2);
  s.tabs._tabs.push({
    id: "a",
    data: { itemID: 1 },
    type: "reader-unloaded",
    get title(): string {
      throw Error("UI unavailable");
    },
  });
  let ready = false;
  s.host.Items.loadDataTypes = async (items, types) => {
    if (items[0] === s.att && types.includes("itemData")) ready = true;
  };
  s.att.getField = () => {
    if (!ready) throw Error("cold");
    return "Attachment";
  };
  const output = await s.run({ target: { tabID: "a" } });
  expect(output.source.title).toBe("Attachment");
  expect(output.annotations).toMatchObject([{ key: "K2" }]);
  expect(s.att.getTabTitle).not.toHaveBeenCalled();
});

it("retries a one-record batch before treating every load as unavailable", async () => {
  const s = setup();
  s.add(2);
  let attempts = 0;
  s.host.Items.loadDataTypes = async (_, types) => {
    if (types.includes("tags") && ++attempts === 1) throw Error("transient");
  };
  expect(await s.run()).toMatchObject({ skipped: 0, annotations: [{ key: "K2" }] });
  expect(attempts).toBe(2);
});
