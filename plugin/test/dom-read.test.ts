// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { inputs, type Locator } from "@zotero-reader-bridge/shared";
import { fixtureP1 } from "./p1-fixture.js";
import { attachment } from "./readers.js";
import { domAnchor, domBlocks } from "../src/adapter/blocks.js";
import { resolveDom } from "../src/adapter/resolution.js";
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const css: Extract<Locator, { format: "snapshot" }> = {
  format: "snapshot",
  attachment,
  precision: "passage",
  selector: { type: "CssSelector", value: "#p" },
};
const section: Extract<Locator, { format: "epub" }> = {
  format: "epub",
  attachment,
  precision: "section",
  cfi: "epubcfi(/6/2!/4/1:0)",
  sectionIndex: 0,
  pageLabel: null,
  pageLabelKind: null,
};
function open(format: "epub" | "snapshot", html: string) {
  const f = fixtureP1();
  f.att.attachmentReaderType = format;
  f.r.type = format;
  document.body.innerHTML = html;
  const view = f.view;
  view._iframeDocument = document;
  const selection = { rangeCount: 0, isCollapsed: true, getRangeAt: () => range };
  view._iframeWindow!.getSelection = () => selection as unknown as Selection;
  const range = document.createRange();
  range.selectNodeContents(document.body);
  range.collapse(true);
  // Bundle 55960–56020,57784–57815,60570–60637; probe1 EPUB flow and pageMapping.
  view._sectionRenderers = Array.from(document.querySelectorAll("[data-section-index]")).map(
    (container) => ({ body: container, container }),
  );
  view.flow = { startCFI: { toString: () => section.cfi }, startRange: range };
  view.getRange = vi.fn(() => ({ toRange: () => range }));
  view.toDisplayedRange = vi.fn(() => range);
  view.getCFI = () => ({ toString: () => section.cfi });
  view.toSelector = (r) =>
    format === "epub"
      ? { type: "FragmentSelector", value: `epubcfi(/6/2!/4,/1:${r.startOffset},/1:${r.endOffset})` }
      : {
          type: "CssSelector",
          value: "#p",
          refinedBy: { type: "TextPositionSelector", start: r.startOffset, end: r.endOffset },
        };
  view._getScrollYPercent = () => 0;
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: vi.fn(() => [{ left: 2, right: 8, top: 1, bottom: 4 }]),
  });
  const frame = { reader: f.r, view, attachment, stats: {}, check: () => {} };
  return { ...f, frame, range, selection };
}
it("splits root and nested list runs, drops excluded subtrees and maps br offsets", async () => {
  const f = open(
    "snapshot",
    'root<h1>head</h1><li>before<ul><li>nested</li></ul>after</li><p id="p">one<br>two<span id="annotation-overlay">hide</span>end</p><script>hide</script>tail',
  );
  const list = await domBlocks(f.frame, document.body, false);
  expect(list.map((b) => [b.kind, b.text])).toEqual([
    ["other", "root"],
    ["heading", "head"],
    ["list-item", "before"],
    ["list-item", "nested"],
    ["list-item", "after"],
    ["paragraph", "one\ntwo"],
    ["paragraph", "end"],
    ["other", "tail"],
  ]);
  const p = document.querySelector("p")!;
  for (const [offset, expected] of [
    [1, 3],
    [2, 4],
  ] as const) {
    f.range.setStart(p, offset);
    f.range.collapse(true);
    expect(domAnchor(list, f.range)).toEqual({ ordinal: 5, offset: expected });
  }
  f.range.setStart(p.childNodes[2]!, 3);
  f.range.collapse(true);
  expect(domAnchor(list, f.range)).toEqual({ ordinal: 6, offset: 0 });
});
it("maps two occurrences to different native spans and clips around the second occurrence", async () => {
  const text = "repeat" + "x".repeat(900) + "repeat" + "y".repeat(900);
  const f = open("snapshot", '<p id="p">' + text + "</p>");
  const block = (await domBlocks(f.frame, document.body, false))[0]!;
  expect(block.locate(0, 6).locator).toMatchObject({
    selector: { refinedBy: { start: 0, end: 6 } },
    quote: "repeat",
  });
  const second = block.locate(906, 912).locator!;
  expect(second).toMatchObject({ selector: { refinedBy: { start: 906, end: 912 } }, quote: "repeat" });
  const node = document.querySelector("p")!.firstChild!;
  f.range.setStart(node, 906);
  f.range.setEnd(node, 912);
  const out = await f.run({ mode: "passage", at: second, maxChars: 500 });
  expect(out.blocks[0]!.text.indexOf("repeat")).toBe(250);
  expect(out.anchor).toEqual(second);
});
it("rejects ambiguous or malformed CSS, invalid position lengths, and out-of-range points", () => {
  const f = open("snapshot", '<p id="p">abc</p><p>other</p>');
  const loc = (start: number, end: number): typeof css => ({
    ...css,
    precision: "block",
    selector: { type: "TextPositionSelector", start, end },
  });
  for (const value of ["p", "[", "html", "missing"])
    expect(() => resolveDom(f.frame, { ...css, selector: { type: "CssSelector", value } })).toThrow(
      "LOCATOR_UNRESOLVED",
    );
  f.range.selectNodeContents(document.querySelector("p")!);
  expect(() => resolveDom(f.frame, loc(0, 9))).toThrow("LOCATOR_UNRESOLVED");
  f.range.setStart(document.querySelector("p")!.firstChild!, 1);
  f.range.collapse(true);
  expect(resolveDom(f.frame, loc(1, 1))).toBe(f.range);
  expect(() => resolveDom(f.frame, loc(100, 100))).toThrow("LOCATOR_UNRESOLVED");
  expect(inputs.navigate.safeParse({ to: { ...loc(1, 1), precision: "passage" } }).success).toBe(false);
});
it("reads detached EPUB sections without mounting, with a section-start fallback and failed units", async () => {
  const f = open(
    "epub",
    '<div data-section-index="0"><p>a</p></div><div data-section-index="1"><p>b</p></div>',
  );
  const detached = f.view._sectionRenderers![0]!.body!;
  detached.remove();
  f.view.toSelector = () => null;
  f.range.setStart(detached.querySelector("p")!.firstChild!, 0);
  f.range.collapse(true);
  const r = await f.run({ mode: "passage", at: section, after: 1 });
  expect(r.blocks.map((b) => b.text)).toEqual(["a", "b"]);
  expect(r.blocks[0]!.locator).toMatchObject({ precision: "section", sectionIndex: 0 });
  expect(f.view.getRange).toHaveBeenCalledExactlyOnceWith(section.cfi);
  f.view._sectionRenderers![1]!.error = true;
  expect(await f.run({ mode: "section", index: 1 })).toMatchObject({ failedUnits: [1], blocks: [] });
  await expect(f.run({ mode: "section", index: 2 })).rejects.toMatchObject({
    status: 400,
    details: { sectionCount: 2 },
  });
});
it("handles missing current location, missing/unlocatable selection and partial selection", async () => {
  const f = open("epub", '<div data-section-index="0"><p>text</p></div>');
  f.view.flow!.startCFI = null;
  await expect(f.run({ mode: "passage", at: "current" })).rejects.toMatchObject({
    code: "NO_CURRENT_LOCATION",
  });
  await expect(f.run({ mode: "passage", at: "selection" })).rejects.toMatchObject({
    code: "NO_CURRENT_SELECTION",
  });
  f.selection.isCollapsed = false;
  f.selection.rangeCount = 2;
  f.range.selectNodeContents(document.querySelector("p")!.firstChild!);
  const current = await f.run({ mode: "passage", at: "selection" });
  expect(current).toMatchObject({
    partial: true,
    anchorKind: "selection",
    blocks: [{ text: "text", containsAnchor: true }],
  });
  f.view.toSelector = () => null;
  await expect(f.run({ mode: "passage", at: "selection" })).rejects.toMatchObject({
    code: "NO_CURRENT_SELECTION",
  });
  f.r._internalReader!._state!.readingModeLoading = true;
  await expect(f.run({ mode: "passage", at: "current" })).rejects.toMatchObject({
    code: "CAPABILITY_UNAVAILABLE",
  });
  expect((await f.run({ mode: "section", index: 0 })).blocks[0]!.text).toBe("text");
});
it.each(["snapshot", "epub"] as const)(
  "dispatches %s to its position in the bundle realm and verifies the first line",
  async (format) => {
    const f = open(format, '<div data-section-index="0"><p id="p">text</p></div>');
    const loc =
      format === "snapshot"
        ? css
        : { ...section, cfi: "epubcfi(/6/2!/4,/1:0,/1:4)", precision: "passage" as const };
    f.range.selectNodeContents(document.querySelector("p")!.firstChild!);
    const expected =
      format === "snapshot"
        ? css.selector
        : {
            type: "FragmentSelector",
            conformsTo: "http://www.idpf.org/epub/linking/cfi/epub-cfi.html",
            value: section.cfi.replace("4/1:0", "4,/1:0,/1:4"),
          };
    expect((await f.nav(loc, { focus: false })).verified).toBe("passage");
    expect(f.dispatch.mock.calls).toEqual([
      [{ position: expected }, { ifNeeded: false, block: "start" }],
    ]);
    expect(f.clone.mock.calls.every(([, win]) => win === f.r._iframeWindow)).toBe(true);
    expect((await f.nav({ ...loc, quote: "changed" })).verified).toBe(
      format === "snapshot" ? "block" : "section",
    );
    if (format === "epub") {
      f.range.collapse(true);
      await expect(f.nav(loc)).rejects.toMatchObject({ code: "LOCATOR_UNRESOLVED" });
      // Bundle 57770–57783: section-start can be collapsed at an element boundary.
      vi.mocked(Range.prototype.getClientRects).mockReturnValue([] as unknown as DOMRectList);
      vi.spyOn(document.querySelector("[data-section-index]")!, "getClientRects").mockReturnValue([
        new DOMRect(3, 900, 30, 10),
        new DOMRect(3, 20, 30, 10),
      ] as unknown as DOMRectList);
      expect((await f.nav(section)).verified).toBe("section");
    }
  },
);

it("rechecks the pin between DOM batches and rejects a replaced view", async () => {
  const f = open("snapshot", '<p id="p">anchor</p>' + "<p>next</p>".repeat(1100));
  f.range.selectNodeContents(document.querySelector("#p")!);
  const original = f.view.toDisplayedRange;
  f.view.toDisplayedRange = (s) => {
    setTimeout(() => {
      f.r._internalReader!._primaryView = {};
    }, 0);
    return original!(s);
  };
  await expect(f.run({ mode: "passage", at: css })).rejects.toMatchObject({ code: "READER_CHANGED" });
});
it("preserves every anchor block across a DOM selection and excludes a block starting exactly at its end", async () => {
  const f = open("snapshot", '<p id="p">first</p><p>second</p><p>third</p>');
  const paragraphs = document.querySelectorAll("p");
  f.range.setStart(paragraphs[0]!.firstChild!, 2);
  f.range.setEnd(paragraphs[2]!.firstChild!, 0);
  const r = await f.run({ mode: "passage", at: css, before: 0, after: 0 });
  expect(r.blocks.map((b) => [b.text, b.containsAnchor])).toEqual([
    ["first", true],
    ["second", true],
  ]);
});

it("returns no current location in an invisible snapshot and accepts saved locators in Reading Mode", async () => {
  const f = open("snapshot", '<p id="p">saved</p>');
  vi.mocked(Range.prototype.getClientRects).mockReturnValue([] as unknown as DOMRectList);
  await expect(f.run({ mode: "passage", at: "current" })).rejects.toMatchObject({
    code: "NO_CURRENT_LOCATION",
  });
  f.r._internalReader!._state!.primaryReadingModeEnabled = true;
  f.range.selectNodeContents(document.querySelector("p")!.firstChild!);
  expect(await f.run({ mode: "passage", at: css })).toMatchObject({
    anchor: css,
    blocks: [{ text: "saved" }],
  });
});

it.each([
  ["sibling div paragraphs", "<div>first</div><div>second</div>", ["first", "second"]],
  [
    "nested divs",
    "<div>before<div>nested<div>deep</div>end</div>after</div>",
    ["before", "nested", "deep", "end", "after"],
  ],
] as const)("reads %s as disjoint snapshot blocks", async (_name, html, expected) => {
  const f = open("snapshot", html);
  const blocks = await domBlocks(f.frame, document.body, false);
  expect(blocks.map((b) => b.text)).toEqual(expected);
});

it.each(["epub", "snapshot"] as const)(
  "search maps two %s occurrences to separate ranges and numbers coarse fallbacks",
  async (kind) => {
    const f = open(kind, '<div data-section-index="0"><p id="p">字 字 字 字</p></div>');
    const { search } = await import("../src/adapter/search.js");
    const run = () => search(f.host, { query: "字字" }, Date.now() + 40000);
    const exact = await run();
    expect(exact.results).toHaveLength(2);
    expect(exact.results.map((h) => h.locator?.precision)).toEqual(["passage", "passage"]);
    expect(exact.results[0]!.locator).not.toEqual(exact.results[1]!.locator);
    expect(exact.results.map((h) => h.locator?.quote)).toEqual(["字 字", "字 字"]);
    const original = f.view.toSelector!;
    f.view.toSelector = (r) => (r.toString().length === 7 ? original(r) : null);
    const coarse = await run();
    expect(coarse.results.map((h) => [h.occurrence, h.locator?.precision, h.locator?.quote])).toEqual([
      [1, "block", "字 字"],
      [2, "block", "字 字"],
    ]);
  },
);

it("numbers coarse EPUB hits across blocks in the same section and reports failed sections", async () => {
  const f = open(
    "epub",
    '<div data-section-index="0"><p>字</p><p>字</p></div><div data-section-index="1"><p>字</p></div>',
  );
  f.view.toSelector = () => null;
  f.view._sectionRenderers![1]!.error = true;
  const { search } = await import("../src/adapter/search.js");
  const result = await search(f.host, { query: "字" }, Date.now() + 40000);
  expect(result).toMatchObject({
    failedUnits: [1],
    complete: false,
    stopReason: "done",
    scanned: { unit: "section", done: 2, total: 2 },
    results: [
      { occurrence: 1, locator: { precision: "section" } },
      { occurrence: 2, locator: { precision: "section" } },
    ],
  });
});

it("reads and navigates at a section-start search fallback without marking the hit stale", async () => {
  const f = open("epub", '<div data-section-index="0"><p>opening</p><p>needle</p></div>');
  const container = f.view._sectionRenderers![0]!.container!;
  f.range.selectNodeContents(container);
  f.range.collapse(true);
  f.view.toSelector = () => null;
  vi.spyOn(container, "getClientRects").mockReturnValue([
    new DOMRect(3, 20, 30, 10),
  ] as unknown as DOMRectList);
  const { search } = await import("../src/adapter/search.js");
  const { results } = await search(f.host, { query: "needle" }, Date.now() + 40000);
  const hit = results[0]!.locator!;
  expect(hit.precision).toBe("section");
  expect(hit).not.toHaveProperty("quote");
  const passage = await f.run({ mode: "passage", at: hit });
  expect(passage.blocks[0]!.text).toBe("opening");
  expect(passage.stale).toBeUndefined();
  const nav = await f.nav(hit);
  expect(nav.verified).toBe("section");
  expect(nav.stale).toBeUndefined();
});

it.each(["epub", "snapshot"] as const)(
  "maps NFC hits to distinct raw UTF-16 ranges in the %s reader", async (kind) => {
    const raw = "𠀀て\u3099・て\u3099";
    const f = open(kind, '<div data-section-index="0"><p id="p">' + raw + "</p></div>");
    const selector = vi.spyOn(f.view, "toSelector");
    const { search } = await import("../src/adapter/search.js");
    const { results } = await search(f.host, { query: "で" }, Date.now() + 40000);
    const ranges = selector.mock.calls.map(([r]) => [r.startOffset, r.endOffset, r.toString()]);
    expect(ranges).toEqual([[2, 4, "て\u3099"], [5, 7, "て\u3099"]]);
    for (const [i, [start, end]] of [[2, 4], [5, 7]].entries()) {
      const position = kind === "snapshot"
        ? { selector: { refinedBy: { start, end } } }
        : { cfi: `epubcfi(/6/2!/4,/1:${start},/1:${end})` };
      expect(results[i]).toMatchObject({
        snippet: raw,
        locator: { precision: "passage", quote: "て\u3099", ...position },
      });
    }
  },
);
