import { safeSlice, emitLocator, type Locator } from "@zotero-reader-bridge/shared";
import { beforeDeadline } from "../deadline.js";
import { missingText, nativeFailure, unresolved, type GlyphSpan, type RawBlock } from "./blocks.js";
import { type Frame, type Glyph, type Rect, cloneInto, unavailable } from "./native.js";
import { page } from "./pdf.js";

type Pdf = Extract<Locator, { format: "pdf" }>;
export const intersects = (a: Rect, b: Rect) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
function union(a: Rect, b: Rect): Rect {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}
export function pdfViewer(frame: Frame) {
  return frame.view._iframeWindow?.PDFViewerApplication?.pdfViewer ?? unavailable("pdfViewer");
}
export function pageCount(frame: Frame) {
  return (
    frame.view._iframeWindow?.PDFViewerApplication?.pdfViewer?.pagesCount ??
    frame.stats.pagesCount ??
    unavailable("pagesCount")
  );
}
export function visiblePages(frame: Frame) {
  const views = pdfViewer(frame)._getVisiblePages?.()?.views;
  return Array.isArray(views) ? views : unavailable("_getVisiblePages");
}
export function viewportRect(frame: Frame, index: number, rect: Rect): Rect {
  const win = frame.view._iframeWindow ?? unavailable("view._iframeWindow");
  const port = pdfViewer(frame).getPageView?.(index)?.viewport;
  if (typeof port?.convertToViewportRectangle !== "function")
    return unavailable("convertToViewportRectangle");
  const [x, y, u, v] = port.convertToViewportRectangle(cloneInto(rect, win)) as Rect;
  return [Math.min(x, u), Math.min(y, v), Math.max(x, u), Math.max(y, v)];
}
export function validatePage(frame: Frame, loc: Pdf) {
  if (loc.pageIndex + Number(!!loc.nextPageRects) >= pageCount(frame)) unresolved();
}
export function pdfBlocks(frame: Frame, index: number, chars: Glyph[]) {
  const result: RawBlock[] = [];
  let text = "",
    glyphs: GlyphSpan[] = [],
    line = 0;
  function finish() {
    const raw = text.replace(/ +$/u, ""),
      spans = glyphs;
    if (raw.length)
      result.push({
        text: raw,
        kind: "paragraph",
        glyphs: spans,
        locate(start, end, match = false) {
          const rects: Rect[] = [];
          let previous = -1;
          let exact = true;
          for (const g of spans) {
            if (g.end <= start || g.start >= end) continue;
            if (start > g.start || end < g.glyphEnd) exact = false;
            if (previous === g.line) rects[rects.length - 1] = union(rects.at(-1)!, g.rect);
            else rects.push([...g.rect]);
            previous = g.line;
          }
          const base = page(frame, index);
          if (!rects.length) return emitLocator(base);
          return emitLocator({
            ...base,
            precision: exact && (match || start || end < raw.length) ? "passage" : "block",
            rects,
            quote: safeSlice(raw, start, Math.min(end, start + 200)),
          });
        },
      });
    text = "";
    glyphs = [];
    line = 0;
  }
  for (let i = 0; i < chars.length; i++) {
    const g = chars[i]!;
    if (g.ignorable) continue;
    const start = text.length;
    text += g.c;
    if (g.spaceAfter || g.lineBreakAfter) text += " ";
    glyphs.push({
      center: [g.rect[0] + (g.rect[2] - g.rect[0]) / 2, g.rect[1] + (g.rect[3] - g.rect[1]) / 2],
      index: i,
      start,
      glyphEnd: start + g.c.length,
      end: text.length,
      rect: [...g.inlineRect],
      line,
    });
    if (g.lineBreakAfter) line++;
    if (g.paragraphBreakAfter) finish();
  }
  finish();
  return result;
}
export async function pdfUnit(
  frame: Frame,
  index: number,
  deadline: number,
): Promise<RawBlock[] | null> {
  frame.check();
  if (frame.reader._internalReader?._state?.passwordPopup) return missingText("password");
  const win = frame.view._iframeWindow;
  const doc = win?.PDFViewerApplication?.pdfDocument;
  if (typeof doc?.getPageData !== "function" || !win) return unavailable("pdfDocument.getPageData");
  try {
    const data = await beforeDeadline(doc.getPageData(cloneInto({ pageIndex: index }, win)), deadline);
    frame.check();
    return Array.isArray(data?.chars) ? pdfBlocks(frame, index, data.chars) : null;
  } catch (e) {
    frame.check();
    nativeFailure(e);
    return null;
  }
}
export function pdfAnchor(frame: Frame, index: number, list: RawBlock[], rect?: Rect) {
  if (!list.length) return missingText("no-text-layer", index);
  let nearest = 0,
    distance = Infinity;
  const area = rect ? null : visiblePages(frame).find((v) => v.id === index + 1)?.visibleArea;
  for (const [ordinal, b] of list.entries()) {
    const glyphs = b.glyphs!;
    const hit =
      rect &&
      glyphs.find(({ center: [x, y] }) => rect[0] <= x && x <= rect[2] && rect[1] <= y && y <= rect[3]);
    if (hit) return { ordinal, offset: hit.start };
    const bounds = glyphs.reduce((r, g) => union(r, g.rect), glyphs[0]!.rect);
    if (!rect) {
      if (!area || viewportRect(frame, index, bounds)[1] >= area.minY) return { ordinal, offset: 0 };
    } else {
      const dy = Math.max(0, bounds[1] - rect[3], rect[1] - bounds[3]);
      if (dy < distance) {
        distance = dy;
        nearest = ordinal;
      }
    }
  }
  return { ordinal: nearest, offset: 0 };
}
export function pdfQuoteText(blocks: RawBlock[], rects?: Rect[]) {
  if (!rects) return blocks.map((b) => b.text).join(" ");
  return blocks
    .map((b) =>
      b
        .glyphs!.filter((g) => rects.some((r) => intersects(g.rect, r)))
        .map((g) => b.text.slice(g.start, g.end))
        .join(""),
    )
    .join(" ");
}
