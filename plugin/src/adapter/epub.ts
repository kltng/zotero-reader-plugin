import { safeSlice, emitLocator, type Locator } from "@zotero-reader-bridge/shared";
import { domSelection, nativeSelector, unlocatable } from "./dom.js";
import { changed, dead, location, unavailable, type Frame, type Capture } from "./native.js";

export function section(range?: Range | null) {
  const node = range?.startContainer;
  const element = node?.nodeType === 1 ? (node as Element) : node?.parentElement;
  return element?.closest("[data-section-index]") ?? null;
}
function rangeCFI(frame: Frame, range: Range) {
  const s = nativeSelector(frame.view, range) as { type?: string; value?: string } | null;
  return s?.type === "FragmentSelector" && typeof s.value === "string" ? s.value : null;
}
export function epubLocator(
  frame: Frame,
  cfi: string,
  range: Range | null | undefined,
  precision: "section" | "passage" | "block",
  quote?: string,
  viewport = false,
): Extract<Locator, { format: "epub" }> {
  const mapping = frame.view.pageMapping;
  const physical = viewport ? frame.stats.usePhysicalPageNumbers : mapping?.isPhysical;
  const index = section(range)?.getAttribute("data-section-index");
  return {
    format: "epub",
    attachment: frame.attachment,
    cfi,
    sectionIndex: index == null ? null : Number(index),
    pageLabel:
      !viewport && range ? (mapping?.getPageLabel?.(range) ?? null) : (frame.stats.pageLabel ?? null),
    pageLabelKind: physical == null ? null : physical ? "physical" : "location",
    precision,
    ...(precision !== "section" && quote !== undefined && { quote }),
  };
}
function sectionPoint(frame: Frame, range?: Range | null): Locator | null {
  const element = section(range);
  if (!element) return null;
  const point = element.ownerDocument.createRange();
  point.selectNodeContents(element.querySelector("replaced-body") ?? element);
  point.collapse(true);
  // getCFI accepts a native range and preserves a collapsed point (Bundle 57770–57783).
  const cfi = frame.view.getCFI?.(point)?.toString(true);
  if (!cfi) return null;
  return epubLocator(frame, cfi, point, "section");
}
export function sectionStart(frame: Frame, range?: Range | null) {
  try {
    return sectionPoint(frame, range);
  } catch (e) {
    if (dead(e)) changed();
    return null;
  }
}
export function locateEpub(frame: Frame, range: Range, text: string, precision: "block" | "passage") {
  const cfi = rangeCFI(frame, range);
  const fallback = () => sectionStart(frame, range);
  return cfi
    ? emitLocator(epubLocator(frame, cfi, range, precision, safeSlice(text, 0, 200)), fallback)
    : emitLocator(fallback());
}
export function epubLocation(frame: Frame) {
  const flow = frame.view.flow;
  if (!flow || !("startCFI" in flow)) return unavailable("flow.startCFI");
  const start = flow.startCFI?.toString(true);
  const range = flow.startRange;
  return start && start !== "_start"
    ? location(
        emitLocator(epubLocator(frame, start, range, "section", undefined, true), () =>
          sectionStart(frame, range),
        ),
      )
    : { location: null };
}
export function epubSelection(frame: Frame) {
  return domSelection(frame.view, (range, text) => {
    const cfi = rangeCFI(frame, range);
    return cfi
      ? emitLocator(epubLocator(frame, cfi, range, "passage", safeSlice(text, 0, 200)), () =>
          sectionStart(frame, range),
        )
      : unlocatable();
  });
}
export function epub(frame: Frame): Capture {
  return { ...epubLocation(frame), selection: epubSelection(frame) };
}
