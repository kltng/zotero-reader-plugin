import { emitLocator, type Located, type Context } from "@zotero-reader-bridge/shared";
import { changed, dead, selection, unavailable, type View } from "./native.js";

export function nativeSelector(view: View, range: Range): unknown {
  try {
    return view.toSelector?.(range) ?? null;
  } catch (e) {
    if (dead(e)) changed();
    return null;
  }
}

export function domSelection(
  view: View,
  locate: (range: Range, text: string) => Located,
): Context["selection"] {
  const win = view._iframeWindow;
  if (!win?.getSelection) return unavailable("getSelection");
  const sel = win.getSelection();
  if (!sel?.rangeCount || sel.isCollapsed) return { status: "none" };
  const range = sel.getRangeAt(0);
  const text = range.toString();
  if (range.collapsed || !text.trim()) return { status: "none" };
  return selection(text, locate(range, text), sel.rangeCount > 1);
}

export const unlocatable = () => emitLocator(null);
