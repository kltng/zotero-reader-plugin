import type { Locator } from "@zotero-reader-bridge/shared";
import { cloneReader, nativeFailure, unresolved } from "./blocks.js";
import { unavailable, type Frame } from "./native.js";

export function resolveDom(frame: Frame, loc: Exclude<Locator, { format: "pdf" }>): Range {
  const view = frame.view;
  try {
    if (loc.format === "epub") {
      if (!view.getRange) return unavailable("getRange");
      const persistent = view.getRange(loc.cfi);
      if (!persistent) return unresolved();
      if (!persistent.toRange) return unavailable("PersistentRange.toRange");
      const range = persistent.toRange();
      if (!range || (range.collapsed && loc.precision !== "section")) return unresolved();
      return range;
    }
    const body = view._iframeDocument?.body ?? unavailable("_iframeDocument.body");
    const s = loc.selector;
    if (s.type === "CssSelector" && body.querySelectorAll(s.value).length !== 1) return unresolved();
    if (!view.toDisplayedRange) return unavailable("toDisplayedRange");
    const range = view.toDisplayedRange(cloneReader(frame, s));
    const span = s.type === "CssSelector" ? s.refinedBy : s;
    if (span && span.start === span.end && range) {
      const root = s.type === "CssSelector" ? body.querySelector(s.value)! : body;
      if (!root.contains(range.startContainer)) return unresolved();
      const prefix = body.ownerDocument.createRange();
      prefix.selectNodeContents(root);
      prefix.setEnd(range.startContainer, range.startOffset);
      if (!range.collapsed || prefix.toString().length !== span.start) return unresolved();
    }
    if (
      !range ||
      (loc.precision === "passage" && range.collapsed) ||
      (span && range.toString().length !== span.end - span.start)
    )
      return unresolved();
    return range;
  } catch (e) {
    nativeFailure(e);
    return unresolved();
  }
}
