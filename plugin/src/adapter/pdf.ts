import { safeSlice, emitLocator, type Context, type Locator } from "@zotero-reader-bridge/shared";
import { location, selection, unavailable, type Capture, type Frame } from "./native.js";

type Pdf = Extract<Locator, { format: "pdf" }>;
export function page(frame: Frame, pageIndex: number): Pdf {
  return {
    format: "pdf",
    attachment: frame.attachment,
    pageIndex,
    precision: "page",
    pageLabel: frame.view._pageLabels?.[pageIndex] || String(pageIndex + 1),
  };
}
export function pdfSelection(frame: Frame): Context["selection"] {
  const raw = frame.view._selectionRanges;
  if (!Array.isArray(raw)) return unavailable("_selectionRanges");
  if (!raw.length || raw[0]?.collapsed) return { status: "none" };
  const [first, head] = [...raw].sort((a, b) => a.pageIndex - b.pageIndex).slice(0, 2);
  if (!first) return { status: "none" };
  const second = head?.collapsed || head?.position?.rects?.length === 0 ? undefined : head;
  const adjacent = second && second.pageIndex === first.pageIndex + 1;
  if (typeof first.text !== "string" || (adjacent && typeof second.text !== "string"))
    return unavailable("_selectionRanges.text");
  const text = adjacent ? first.text + " " + second.text : first.text;
  const base = page(frame, first.pageIndex);
  // Native position.rects already went through getRectsFromChars (Bundle 43298–43304).
  const rects = first.position?.rects;
  const next = adjacent ? second.position?.rects : undefined;
  const located = emitLocator({
    ...base,
    precision: "passage",
    quote: safeSlice(text, 0, 200),
    rects,
    ...(next && { nextPageRects: next }),
  });
  return selection(
    text,
    located,
    raw.length > 2 || (!!second && !adjacent) || located.locator?.precision === "page",
  );
}
export function pdfLocation(frame: Frame, readingMode: boolean) {
  const viewer = readingMode ? undefined : frame.view._iframeWindow?.PDFViewerApplication?.pdfViewer;
  const current = viewer?.currentPageNumber;
  const index =
    current && Number.isInteger(current) && current > 0 ? current - 1 : frame.stats.pageIndex;
  const count = viewer?.pagesCount ?? frame.stats.pagesCount;
  if (index == null && !readingMode) return unavailable("pdfViewer.currentPageNumber");
  return {
    ...(index == null ? { location: null } : location(emitLocator(page(frame, index)))),
    ...(count != null && { pageCount: count }),
  };
}
export function pdf(frame: Frame, readingMode: boolean): Capture {
  return {
    ...pdfLocation(frame, readingMode),
    selection: readingMode ? { status: "unavailable", reason: "reading-mode" } : pdfSelection(frame),
  };
}
