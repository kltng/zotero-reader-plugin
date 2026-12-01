import { safeSlice, emitLocator, selector, type Locator } from "@zotero-reader-bridge/shared";
import { domSelection, nativeSelector, unlocatable } from "./dom.js";
import { changed, dead, location, unavailable, type Capture, type Frame } from "./native.js";

export const blocks = "p,div,h1,h2,h3,h4,h5,h6,li,blockquote,pre,td,th,dd,dt,figcaption,caption";
export const excluded = "script,style,template,noscript,head,#annotation-overlay";
export function bodyPosition(
  frame: Frame,
  original: Range,
  native: Extract<Locator, { format: "snapshot" }>,
): Locator | null {
  const doc = frame.view._iframeDocument;
  if (!doc?.body || !frame.view.toDisplayedRange || !frame.reader._iframeWindow) return null;
  const before = doc.createRange();
  before.selectNodeContents(doc.body);
  before.setEnd(original.startContainer, original.startOffset);
  const start = before.toString().length;
  const span = { type: "TextPositionSelector" as const, start, end: start + original.toString().length };
  const decoded = frame.view.toDisplayedRange(
    Components.utils.cloneInto(span, frame.reader._iframeWindow),
  );
  // Bundle 51858–51876 can move an endpoint across an image without changing the text.
  if (
    !decoded ||
    decoded.toString().length !== span.end - span.start ||
    decoded.compareBoundaryPoints(0, original) !== 0 ||
    decoded.compareBoundaryPoints(2, original) !== 0
  )
    return null;
  return { ...native, selector: span, precision: "block" };
}
export function locate(frame: Frame, range: Range, text: string, precision: "block" | "passage") {
  const parsed = selector.safeParse(nativeSelector(frame.view, range));
  if (!parsed.success) return unlocatable();
  const native = {
    format: "snapshot",
    attachment: frame.attachment,
    selector: parsed.data,
    precision,
    quote: safeSlice(text, 0, 200),
  } as const;
  return emitLocator(native, () => {
    try {
      return bodyPosition(frame, range, native);
    } catch (e) {
      if (dead(e)) changed();
      return null;
    }
  });
}

export function nextNode(node: Node, root: Node, skip: boolean): Node | null {
  if (!skip && node.firstChild) return node.firstChild;
  for (let current: Node | null = node; current && current !== root; current = current.parentNode) {
    if (current.nextSibling) return current.nextSibling;
  }
  return null;
}
export async function firstVisible(frame: Frame) {
  const doc = frame.view._iframeDocument;
  const win = frame.view._iframeWindow;
  if (!doc?.body || !win) return unavailable("_iframeDocument.body");
  const root = doc.body;
  const range = doc.createRange();
  const probe = doc.createRange();
  if (!probe.getClientRects) return unavailable("Range.getClientRects");
  let owner: Element | null = null;
  let text: string[] = [];
  let visible = false;
  let first: Node | null = null;
  let last: Node | null = null;
  function finish() {
    if (!visible || !first || !last) return null;
    const joined = text.join("");
    if (!joined.trim()) return null;
    range.setStart(first, 0);
    range.setEnd(last, last.nodeValue?.length ?? 0);
    return locate(frame, range, joined, "block");
  }
  let count = 0;
  for (let n: Node | null = root.firstChild; n; ) {
    if (count === 2000) {
      frame.check();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      frame.check();
      count = 0;
    }
    count++;
    const el = n.nodeType === 1 ? (n as Element) : null;
    const skip = !!el?.matches(excluded);
    const isText = n.nodeType === 3;
    const br = el?.localName === "br";
    if (skip || isText || br) {
      const nextOwner = skip ? null : ((el ?? n.parentElement)?.closest(blocks) ?? root);
      if (nextOwner !== owner) {
        const found = finish();
        if (found) return location(found);
        owner = nextOwner;
        text = [];
        visible = false;
        first = null;
        last = null;
      }
      if (isText) {
        first ??= n;
        last = n;
        text.push(n.nodeValue ?? "");
        if (!visible) {
          probe.selectNodeContents(n);
          for (const rect of Array.from(probe.getClientRects())) {
            if (
              rect.right > Math.max(0, rect.left) &&
              rect.left < win.innerWidth &&
              rect.bottom > Math.max(0, rect.top) &&
              rect.top < win.innerHeight
            ) {
              visible = true;
              break;
            }
          }
        }
      } else if (br) text.push("\n");
    }
    n = nextNode(n, root, skip);
  }
  const found = finish();
  return found ? location(found) : { location: null };
}
export function snapshotSelection(frame: Frame) {
  return domSelection(frame.view, (range, text) => locate(frame, range, text, "passage"));
}
export async function snapshot(frame: Frame): Promise<Capture> {
  const current = await firstVisible(frame);
  frame.check();
  if (!frame.view._getScrollYPercent) return unavailable("_getScrollYPercent");
  return {
    ...current,
    scrollYPercent: frame.view._getScrollYPercent(),
    selection: snapshotSelection(frame),
  };
}
