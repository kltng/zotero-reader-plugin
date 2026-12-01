// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { context } from "@zotero-reader-bridge/shared";
import { fixture } from "./readers.js";
import type { View } from "../src/adapter/native.js";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const cfi = "epubcfi(/6/8!/4/2/4/2,/1:0,/3:45)";
const start = "epubcfi(/6/8!/4/2/2/1:0)";
// probe1.perReader[].dom.{toSelectorOfSelection,domSelection,startCFI,scrollYPercent};
// Bundle 55974–55980 (data-section-index), 60559–60637 (snapshot), 57835–57845 (EPUB).
function open(
  format: "snapshot" | "epub",
  markup = '<section data-section-index="3"><p>start 字 字 end</p></section>',
) {
  const f = fixture();
  const r = f.add("tab");
  const ir = r._internalReader!;
  f.tabs.selectedID = "tab";
  f.items.get(1)!.attachmentReaderType = format;
  f.items.get(1)!.getAttachmentLastPageIndex = () => (format === "epub" ? "/6/8!/4/2/2/1:0" : 1.9);
  document.body.innerHTML = markup;
  const range = document.createRange();
  const node = document.querySelector("p")!.firstChild!;
  range.selectNodeContents(node);
  const selectionState = { rangeCount: 1, isCollapsed: false, getRangeAt: () => range };
  const view: View = {
    initializedPromise: Promise.resolve(),
    _iframeDocument: document,
    _iframeWindow: {
      innerWidth: 500,
      innerHeight: 500,
      getSelection: () => selectionState as unknown as Selection,
    },
    flow: { startCFI: { toString: () => start }, startRange: range },
    pageMapping: { isPhysical: false, getPageLabel: () => "4" },
    _getScrollYPercent: () => 1.878,
    toSelector: () =>
      format === "epub" ? { type: "FragmentSelector", value: cfi } : { type: "CssSelector", value: "p" },
  };
  ir._primaryView = view;
  ir._state!.primaryViewStats = { pageLabel: "4", usePhysicalPageNumbers: false };
  const owner = r._iframeWindow!;
  const clone = vi.fn((data: unknown, realm: object) => {
    expect(realm).toBe(owner);
    return JSON.parse(JSON.stringify(data));
  });
  vi.stubGlobal("Components", { utils: { cloneInto: clone } });
  // jsdom has no layout. Supply text-node rects per SPEC §5.2, independent of element rectangles.
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    writable: true,
    value: () => [],
  });
  return {
    f,
    r,
    view,
    range,
    selectionState,
    clone,
    capture: async () => context.parse(await f.context()),
  };
}
it.each(["snapshot", "epub"] as const)("DOM selection branches for %s", async (format) => {
  const s = open(format);
  s.range.setStart(s.range.startContainer, 6);
  s.range.setEnd(s.range.startContainer, 9);
  const out = await s.capture();
  expect(out.selection).toMatchObject({
    text: "字 字",
    textNormalized: "字字",
    partial: false,
    locator: {
      format,
      precision: "passage",
      quote: "字 字",
      ...(format === "epub" && { sectionIndex: 3, pageLabel: "4", pageLabelKind: "location", cfi }),
    },
  });
  s.selectionState.rangeCount = 2;
  expect((await s.capture()).selection).toMatchObject({ partial: true });
  s.view.toSelector = () => null;
  expect((await s.capture()).selection).toMatchObject({
    status: "current",
    text: "字 字",
    locator: null,
  });
  s.view.toSelector = () => {
    throw new Error("unlocatable");
  };
  expect((await s.capture()).selection).toMatchObject({ status: "current", locator: null });
  s.selectionState.isCollapsed = true;
  expect((await s.capture()).selection).toEqual({ status: "none" });
  s.selectionState.isCollapsed = false;
  s.selectionState.rangeCount = 0;
  expect((await s.capture()).selection).toEqual({ status: "none" });
  s.selectionState.rangeCount = 1;
  s.range.setStart(s.range.startContainer, 7);
  s.range.setEnd(s.range.startContainer, 8);
  expect((await s.capture()).selection).toEqual({ status: "none" });
  s.range.collapse(true);
  expect((await s.capture()).selection).toEqual({ status: "none" });
});
it("EPUB viewport and attachment-wide saved positions are independent, including null and _start", async () => {
  const s = open("epub");
  expect(await s.capture()).toMatchObject({
    location: { cfi: start, sectionIndex: 3, precision: "section", pageLabel: "4" },
    lastSavedLocation: { kind: "epub-cfi", cfi: start },
  });
  for (const saved of ["", "_start"]) {
    s.f.items.get(1)!.getAttachmentLastPageIndex = () => saved;
    s.view.flow!.startCFI = null;
    expect(await s.capture()).toMatchObject({ location: null, lastSavedLocation: null });
  }
  s.view.flow!.startCFI = { toString: () => "_start" };
  expect((await s.capture()).location).toBeNull();
});
it("EPUB oversized range falls back to a collapsed point in its own section", async () => {
  const s = open("epub");
  s.view.toSelector = () => ({ type: "FragmentSelector", value: cfi + "a".repeat(18000) });
  const pointCFI = vi.fn((r: Range) => {
    expect(r.collapsed).toBe(true);
    return { toString: () => start };
  });
  s.view.getCFI = pointCFI;
  expect((await s.capture()).selection).toMatchObject({
    text: "start 字 字 end",
    locator: { precision: "section", sectionIndex: 3, cfi: start },
  });
  expect(pointCFI).toHaveBeenCalledOnce();
});
it("returns the first partly visible text run of a tall paragraph, including its offscreen beginning", async () => {
  const s = open("snapshot", '<p>above</p><p id="tall">begin<br><b>far below</b></p><p>later</p>');
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    return [
      {
        top: this.toString() === "far below" ? -3 : -20,
        bottom: this.toString() === "far below" ? 7 : -1,
        left: 4,
        right: 100,
      },
    ] as unknown as DOMRectList;
  });
  s.view.toSelector = (range) => ({
    type: "CssSelector",
    value: range.toString() === "beginfar below" ? "#tall" : "p",
  });
  expect(await s.capture()).toMatchObject({
    location: { precision: "block", selector: { value: "#tall" }, quote: "begin\nfar below" },
    scrollYPercent: 1.878,
    lastSavedLocation: { kind: "snapshot-scrollYPercent", value: 1.9 },
  });
});
it.each([
  ["root", "root"],
  ["before", "before"],
  ["nested", "nested"],
  ["after", "after"],
  ["end", "end"],
])("separates DOM runs at root, nested blocks and exclusions: %s", async (hit, expected) => {
  const s = open(
    "snapshot",
    '<p>off</p>root<ul><li>before<ul><li>nested</li></ul>after<span id="annotation-overlay">overlay</span>end</li></ul><script>ignored</script>',
  );
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    expect(["ignored", "overlay"]).not.toContain(this.toString());
    return (this.toString() === hit
      ? [{ top: 0, bottom: 8, left: 0, right: 8 }]
      : []) as unknown as DOMRectList;
  });
  expect((await s.capture()).location?.quote).toBe(expected);
});
it("retains a selection when no block intersects", async () => {
  const s = open("snapshot");
  expect(await s.capture()).toMatchObject({ location: null, selection: { status: "current" } });
});
it.each(["same", "different end", "different start", "truncated"])(
  "checks round-trip boundaries for oversized selectors: %s",
  async (variant) => {
    const s = open("snapshot", "<p>words</p><img><p>words</p>");
    s.view.toSelector = () => ({ type: "CssSelector", value: "x".repeat(17000) });
    const second = document.querySelectorAll("p")[1]!.firstChild!;
    s.view.toDisplayedRange = (data) => {
      expect(data).toEqual({ type: "TextPositionSelector", start: 0, end: 5 });
      const decoded = s.range.cloneRange();
      if (variant === "different end") decoded.setEnd(second, 0);
      if (variant === "different start") decoded.setStart(document.body, 0);
      if (variant === "truncated") decoded.setEnd(decoded.startContainer, 2);
      if (variant.startsWith("different")) expect(decoded.toString()).toBe(s.range.toString());
      return decoded;
    };
    const selection = (await s.capture()).selection;
    expect(selection).toMatchObject(
      variant === "same"
        ? { locator: { selector: { type: "TextPositionSelector", start: 0, end: 5 } } }
        : { text: "words", status: "current", locator: null, locatorOmitted: "unrepresentable" },
    );
    expect(s.clone).toHaveBeenCalledOnce();
  },
);
it("yields before traversing the 2001st node and rejects a changed view after the yield", async () => {
  const s = open("snapshot", "<p>first</p>" + "<p>.</p>".repeat(1100));
  let count = 0;
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(() => {
    if (!count++)
      setTimeout(() => {
        s.r._internalReader!._primaryView = {};
      }, 0);
    return [] as unknown as DOMRectList;
  });
  await expect(s.capture()).rejects.toMatchObject({ code: "READER_CHANGED" });
  expect(count).toBeLessThanOrEqual(1000);
});
it("retains the text when decoding the replacement selector throws", async () => {
  const s = open("snapshot");
  s.view.toSelector = () => ({ type: "CssSelector", value: "x".repeat(18000) });
  s.view.toDisplayedRange = () => {
    throw new Error("unable to resolve");
  };
  expect((await s.capture()).selection).toMatchObject({
    status: "current",
    text: "start 字 字 end",
    locator: null,
    locatorOmitted: "unrepresentable",
  });
});
