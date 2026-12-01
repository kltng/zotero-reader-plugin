import { afterEach, expect, it, vi } from "vitest";
import {
  bytes,
  decodeCursor,
  encodeCursor,
  inputs,
  reading,
  type Locator,
} from "@zotero-reader-bridge/shared";
import { fixtureP1, glyph } from "./p1-fixture.js";
import { attachment } from "./readers.js";
import { pdfBlocks, viewportRect } from "../src/adapter/pdf-text.js";
import type { Frame } from "../src/adapter/native.js";
afterEach(() => vi.unstubAllGlobals());
// Matches Bundle 42817–42850 and the PDF-view realm in probe2.perReader[0].
const anchored: Locator = {
  format: "pdf",
  attachment,
  pageIndex: 0,
  pageLabel: null,
  precision: "passage",
  rects: [[0, 10, 2, 11]],
};
it("maps glyph indices, UTF-16 offsets, paragraphs and final line unions", () => {
  const s = fixtureP1();
  const frame: Frame = { view: s.view, reader: s.r, attachment, stats: {}, check: () => {} };
  const blocks = pdfBlocks(frame, 0, [
    glyph("𠀀", [1, 2, 2, 3], { spaceAfter: true }),
    glyph("skip", [0, 0, 99, 99], { ignorable: true }),
    glyph("x", [2, 1, 3, 3], { lineBreakAfter: true }),
    glyph("𠀀", [1, 0, 2, 1], { paragraphBreakAfter: true }),
    glyph("z"),
  ]);
  expect(blocks.map((b) => b.text)).toEqual(["𠀀 x 𠀀", "z"]);
  expect(blocks[0]!.glyphs!.map((g) => [g.index, g.start, g.end])).toEqual([
    [0, 0, 3],
    [2, 3, 5],
    [3, 5, 7],
  ]);
  expect(blocks[0]!.locate(0, 7).locator).toMatchObject({
    precision: "block",
    rects: [
      [1, 1, 3, 3],
      [1, 0, 2, 1],
    ],
  });
  const occurrences = [blocks[0]!.locate(0, 2), blocks[0]!.locate(5, 7)];
  expect(occurrences.map((v) => v.locator)).toMatchObject([
    { quote: "𠀀", rects: [[1, 2, 2, 3]] },
    { quote: "𠀀", rects: [[1, 0, 2, 1]] },
  ]);
});
it("ranges distinguish empty pages, failed units and cloned PDF requests", async () => {
  const s = fixtureP1();
  s.data
    .mockResolvedValueOnce({ chars: [glyph("no", [0, 0, 1, 1], { ignorable: true })] })
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("worker"));
  const result = reading.parse(await s.run({ mode: "pages", from: 0, to: 2 }));
  expect(result).toMatchObject({
    blocks: [],
    pagesWithoutText: [0],
    failedUnits: [1, 2],
    truncated: false,
  });
  expect(s.clone.mock.calls).toEqual(
    [0, 1, 2].map((pageIndex) => [{ pageIndex }, s.view._iframeWindow]),
  );
});
it.each(["no-text-layer", "extract-failed", "password"])(
  "reports an unreadable anchor (%s)",
  async (reason) => {
    const s = fixtureP1();
    if (reason === "password") s.r._internalReader!._state!.passwordPopup = {};
    s.data.mockResolvedValue(reason === "no-text-layer" ? { chars: [] } : {});
    await expect(s.run({ mode: "passage", at: anchored })).rejects.toMatchObject({
      code: "TEXT_UNAVAILABLE",
      details: { reason },
    });
  },
);
it("uses nearest vertical union on zero overlap, one-based visible pages for a page anchor, and guards the next page", async () => {
  const s = fixtureP1();
  s.data.mockResolvedValue({
    chars: [
      glyph("A", [0, 0, 1, 1], { paragraphBreakAfter: true }),
      glyph("B", [0, 9, 1, 10], { paragraphBreakAfter: true }),
      glyph("C", [0, 18, 1, 19]),
    ],
  });
  const args = { mode: "passage" as const, before: 0, after: 0 };
  expect((await s.run({ ...args, at: anchored })).blocks.map((b) => b.text)).toEqual(["B"]);
  s.visible.mockReturnValue({
    views: [{ id: 1, visibleArea: { minX: 0, minY: 8, maxX: 10, maxY: 20 } }],
  });
  expect(
    (await s.run({ ...args, at: { ...anchored, rects: undefined, precision: "page" } })).blocks[0]!.text,
  ).toBe("B");
  await expect(
    s.run({ ...args, at: { ...anchored, pageIndex: 2, nextPageRects: [[0, 0, 1, 1]] } }),
  ).rejects.toMatchObject({ code: "LOCATOR_UNRESOLVED" });
});
it("crosses units for a two-page anchor and neighbours and preserves the input locator", async () => {
  const s = fixtureP1();
  s.data.mockImplementation(async (q) => ({
    chars: [glyph("p" + (q as { pageIndex: number }).pageIndex, [0, 0, 1, 1])],
  }));
  const at: Locator = {
    ...anchored,
    pageIndex: 1,
    rects: [[0, 0, 1, 1]],
    nextPageRects: [[0, 0, 1, 1]],
    quote: "p1 p2",
  };
  const result = await s.run({ mode: "passage", at, before: 1, after: 0 });
  expect(result.anchor).toEqual(at);
  expect(result.stale).toBeUndefined();
  expect(result.blocks.map((b) => [b.text, b.containsAnchor])).toEqual([
    ["p0", false],
    ["p1", true],
    ["p2", true],
  ]);
});
it("centres a huge paragraph on the native offset, not the first identical quote", async () => {
  const s = fixtureP1();
  const chars = Array.from({ length: 2000 }, (_, i) => glyph(i === 1000 ? "Y" : "x", [i, 0, i + 1, 1]));
  s.data.mockResolvedValue({ chars });
  const r = await s.run({
    mode: "passage",
    at: { ...anchored, rects: [[1000, 0, 1001, 1]], quote: "x" },
    maxChars: 500,
  });
  expect(r.truncated).toBe(true);
  expect(r.blocks[0]!.text).toHaveLength(500);
  expect(r.blocks[0]!.text.indexOf("Y")).toBe(250);
  expect(r.stale).toBe(true);
});
it("continues inside a huge block, targets its document after a tab switch, and detects a changed witness", async () => {
  const s = fixtureP1();
  s.data.mockResolvedValue({ chars: [glyph("a".repeat(1200))] });
  const first = await s.run({ mode: "pages", from: 0, to: 0, maxChars: 500 });
  const c = first.cursor!;
  expect(decodeCursor(c)).toMatchObject({ charOffset: 500, witness: "a".repeat(32) });
  expect(encodeCursor(decodeCursor(c)!)).toBe(c);
  s.tabs.selectedID = "zotero-pane";
  const next = await s.run({ cursor: c, maxChars: 500 });
  expect(next.source.tabID).toBe("a");
  expect(await s.run({ cursor: c, maxChars: 500 })).toMatchObject({
    blocks: next.blocks,
    cursor: next.cursor,
  });
  const last = await s.run({ cursor: next.cursor!, maxChars: 500 });
  expect(first.blocks[0]!.text + next.blocks[0]!.text + last.blocks[0]!.text).toBe("a".repeat(1200));
  expect(last.cursor).toBeUndefined();
  s.data.mockResolvedValue({ chars: [glyph("b".repeat(1200))] });
  expect((await s.run({ cursor: c })).stale).toBe(true);
  for (const conflict of [
    { from: 1 },
    { to: 1 },
    { mode: "section" },
    { target: { attachment: { libraryID: 2, key: "A" } } },
  ]) {
    expect(inputs.read.safeParse({ cursor: c, ...conflict }).success).toBe(false);
  }
});
it("caps serialized range output with large locators and resumes at a block boundary", async () => {
  const s = fixtureP1();
  s.view._pageLabels = ["a".repeat(15000)];
  s.data.mockResolvedValue({
    chars: Array.from({ length: 90 }, (_, i) =>
      glyph(String(i), [0, i, 1, i + 1], { paragraphBreakAfter: true }),
    ),
  });
  const a = await s.run({ mode: "pages", from: 0, to: 0 });
  expect(bytes(JSON.stringify(a))).toBeLessThanOrEqual(512 * 1024);
  const c = decodeCursor(a.cursor!)!;
  expect(c.charOffset).toBe(0);
  expect(c.blockOrdinal).toBe(a.blocks.length);
  expect((await s.run({ cursor: a.cursor! })).blocks[0]!.text).toBe(String(c.blockOrdinal));
});
it("discards extraction on view replacement and rejects mode-only fields", async () => {
  const s = fixtureP1();
  s.data.mockImplementation(async () => {
    s.r._internalReader!._primaryView = {};
    return { chars: [] };
  });
  await expect(s.run({ mode: "pages", from: 0, to: 0 })).rejects.toMatchObject({
    code: "READER_CHANGED",
  });
  for (const arg of [
    {},
    { mode: "pages", from: 0, to: 10 },
    { mode: "pages", from: 3, to: 2 },
    { mode: "section", index: 0, before: 0 },
    { mode: "passage", at: "current", from: 0 },
    { mode: "pages", from: 0, to: 0, at: "current" },
    { cursor: "invalid!" },
  ])
    expect(inputs.read.safeParse(arg).success).toBe(false);
});

it("splits the first block when the serialized envelope reaches 512 KiB before maxChars", async () => {
  const s = fixtureP1();
  s.att.parentKey = "h".repeat(510 * 1024);
  s.data.mockResolvedValue({ chars: [glyph("漢".repeat(1800))] });
  const first = await s.run({ mode: "pages", from: 0, to: 0, maxChars: 20000 });
  expect(first.blocks[0]!.text.length).toBeGreaterThan(0);
  expect(first.blocks[0]!.text.length).toBeLessThan(1800);
  expect(bytes(JSON.stringify(first))).toBeLessThanOrEqual(512 * 1024);
  const c = decodeCursor(first.cursor!)!;
  expect(c.charOffset).toBe(first.blocks[0]!.text.length);
  expect((await s.run({ cursor: first.cursor! })).blocks[0]!.text.length).toBeGreaterThan(0);
});
it("returns format, doc mismatch, pageCount and not-ready errors before extraction", async () => {
  const s = fixtureP1();
  s.add("other", 2);
  await expect(
    s.run({ mode: "passage", at: anchored, target: { tabID: "other" } }),
  ).rejects.toMatchObject({ code: "LOCATOR_DOCUMENT_MISMATCH" });
  await expect(s.run({ mode: "section", index: 0 })).rejects.toMatchObject({
    status: 400,
    details: { reason: "format" },
  });
  await expect(s.run({ mode: "pages", from: 2, to: 3 })).rejects.toMatchObject({
    status: 400,
    details: { pageCount: 3 },
  });
  delete s.r._internalReader!._primaryView;
  await expect(s.run({ mode: "pages", from: 0, to: 0 })).rejects.toMatchObject({
    code: "NOT_LOADED",
    details: { hint: "call reader_navigate first" },
  });
  expect(s.data).not.toHaveBeenCalled();
});

it("fails without emitting an oversized range when required source metadata alone exceeds the budget", async () => {
  const s = fixtureP1();
  // Inject oversized required metadata to exercise the last-resort guard after the title cap.
  s.att.parentKey = "x".repeat(512 * 1024);
  await expect(s.run({ mode: "pages", from: 0, to: 0 })).rejects.toMatchObject({
    status: 500,
    code: "INTERNAL",
  });
});

it("anchors on the glyph centre when adjacent paragraphs have overlapping inline boxes", async () => {
  // Bundle 42785–42793 uses char.rect; 42817–42833 uses inlineRect for line geometry.
  const s = fixtureP1();
  s.data.mockResolvedValue({
    chars: [
      glyph("previous", [0, 0, 4, 16], { rect: [0, 12, 4, 16], paragraphBreakAfter: true }),
      glyph("selected", [0, 4, 4, 12], { rect: [0, 6, 4, 10] }),
    ],
  });
  const out = await s.run({
    mode: "passage",
    at: { ...anchored, rects: [[0, 7, 4, 9]] },
    before: 0,
    after: 0,
  });
  expect(out.blocks.map((b) => [b.text, b.containsAnchor])).toEqual([["selected", true]]);
});

it("normalizes the flipped PDF viewport before choosing a page-level passage", async () => {
  const s = fixtureP1();
  // Viewer 15495 supplies one-based IDs and page-local visibleArea. pdf.mjs 1329 transforms both corners.
  s.visible.mockReturnValue({
    views: [{ id: 2, visibleArea: { minX: 0, minY: 30, maxX: 100, maxY: 100 } }],
  });
  const convert = vi.fn((rect: unknown) => {
    const [x, y, u, v] = rect as [number, number, number, number];
    return [x, 100 - y, u, 100 - v];
  });
  s.viewer.getPageView = vi.fn(() => ({ viewport: { convertToViewportRectangle: convert } }));
  s.data.mockResolvedValue({
    chars: [
      glyph("above", [0, 80, 1, 90], { paragraphBreakAfter: true }),
      glyph("crosses top", [0, 65, 1, 75], { paragraphBreakAfter: true }),
      glyph("at top", [0, 60, 1, 70]),
    ],
  });
  const r = await s.run({
    mode: "passage",
    at: { ...anchored, rects: undefined, precision: "page", pageIndex: 1 },
    before: 0,
    after: 0,
  });
  expect(r.blocks.map((b) => b.text)).toEqual(["at top"]);
  expect(s.viewer.getPageView).toHaveBeenCalledWith(1);
  expect(convert).toHaveBeenCalledTimes(3);
});

it("reports an unavailable PDF viewport transform on a page-level read", async () => {
  const s = fixtureP1();
  s.visible.mockReturnValue({
    views: [{ id: 1, visibleArea: { minX: 0, minY: 30, maxX: 100, maxY: 100 } }],
  });
  delete s.viewer.getPageView;
  await expect(
    s.run({ mode: "passage", at: { ...anchored, rects: undefined, precision: "page" } }),
  ).rejects.toMatchObject({
    code: "CAPABILITY_UNAVAILABLE",
    details: { internal: "convertToViewportRectangle" },
  });
});

it("caps UTF-16 titles consistently in list, context, read, and navigate", async () => {
  const s = fixtureP1();
  const title = "𠀀".repeat(500);
  s.tabs._tabs[0]!.title = title;
  expect((await s.list()).tabs[0]).not.toHaveProperty("titleTruncated");
  expect((await s.context()).source).toMatchObject({ title });
  s.tabs._tabs[0]!.title = title + "文".repeat(512 * 1024);
  const result = reading.parse(await s.run({ mode: "pages", from: 0, to: 0 }));
  for (const fields of [
    (await s.list()).tabs[0],
    (await s.context()).source,
    result.source,
    (await s.nav(anchored)).source,
  ])
    expect(fields).toMatchObject({ title, titleTruncated: true });
  expect(bytes(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
  s.host.Items.getAsync = async () => {
    throw Error("cache miss");
  };
  expect((await s.list()).tabs[0]).toMatchObject({ title, titleTruncated: true, state: "unloaded" });
});

it.each(["neighbours", "anchors"] as const)(
  "enforces the 512 KiB passage budget for %s",
  async (kind) => {
    const s = fixtureP1();
    s.view._pageLabels = ["字".repeat(5000)];
    s.viewer.pagesCount = 1;
    const paragraphs = Array.from({ length: 51 }, (_, i) =>
      glyph(String(i).padStart(2, "0") + "x".repeat(30), [0, i, 1, i + 1], {
        paragraphBreakAfter: true,
      }),
    );
    s.data.mockResolvedValue({ chars: paragraphs });
    const at: Locator = {
      ...anchored,
      rects:
        kind === "anchors"
          ? [
              [0, 0, 1, 1],
              [0, 50, 1, 51],
            ]
          : [[0, 25, 1, 26]],
    };
    const result = await s.run({ mode: "passage", at, before: 20, after: 20 });
    expect(bytes(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
    expect(result.anchor).toEqual(at);
    expect(result.truncated).toBe(true);
    expect(result.blocks.length).toBeGreaterThan(25);
    if (kind === "neighbours") {
      const kept = result.blocks.map((b) => Number(b.text.slice(0, 2)));
      expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => i + kept[0]!));
      expect(Math.abs(25 - kept[0]! - (kept.at(-1)! - 25))).toBeLessThanOrEqual(1);
      expect(result.blocks.filter((b) => b.containsAnchor).map((b) => b.text)).toEqual([
        paragraphs[25]!.c,
      ]);
      expect(kept.length).toBeLessThan(41);
    } else {
      expect(result.blocks.every((b) => b.containsAnchor)).toBe(true);
      expect(result.blocks[0]!.text).toBe(paragraphs[0]!.c);
      expect(result.blocks.at(-1)!.text.endsWith("…")).toBe(true);
      const excerpt = result.blocks
        .map((b) => b.text)
        .join("")
        .slice(0, -1);
      expect(excerpt).toBe(
        paragraphs
          .map((g) => g.c)
          .join("")
          .slice(0, excerpt.length),
      );
    }
  },
);

it.each(["view._iframeWindow", "Components.utils.cloneInto"])(
  "detects %s before converting PDF coordinates",
  (internal) => {
    const s = fixtureP1();
    if (internal === "view._iframeWindow") delete s.view._iframeWindow;
    else vi.stubGlobal("Components", undefined);
    const frame = { reader: s.r, view: s.view, attachment, stats: {}, check: () => {} };
    expect(() => viewportRect(frame, 0, [0, 0, 1, 1])).toThrowError(
      expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE", details: { internal } }),
    );
  },
);

it("centres a byte-limited passage on its native offset inside one anchor block", async () => {
  const s = fixtureP1();
  s.att.parentKey = "p".repeat(508 * 1024);
  const chars = Array.from({ length: 4000 }, (_, i) =>
    glyph(i === 2000 ? "龍" : "字", [i, 0, i + 1, 1]),
  );
  s.data.mockResolvedValue({ chars });
  const at: Locator = { ...anchored, rects: [[2000, 0, 2001, 1]] };
  const result = await s.run({ mode: "passage", at, before: 0, after: 0, maxChars: 6000 });
  expect(bytes(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
  expect(result).toMatchObject({ truncated: true, anchor: at, blocks: [{ containsAnchor: true }] });
  const text = result.blocks[0]!.text;
  expect(text).toMatch(/^…字+龍字+…$/u);
  expect(text.indexOf("龍")).toBe(Math.floor(text.length / 2));
});
