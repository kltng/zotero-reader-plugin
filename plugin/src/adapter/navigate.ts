import {
  BridgeError,
  emitLocator,
  type Locator,
  type NavigateInput,
  type Navigation,
  type Target,
} from "@zotero-reader-bridge/shared";
import { beforeDeadline, deadlineError, type NavigationWait } from "../deadline.js";
import { annotation, lookup } from "./annotation.js";
import { cloneReader, missingText, nativeFailure, staleQuote, unresolved } from "./blocks.js";
import { bind, describe, inventory, narrow, probe, readerFrame, resolveReader, same } from "./common.js";
import {
  type Frame,
  type Reader,
  type ReaderHost,
  changed,
  checkDeadline,
  unavailable,
} from "./native.js";
import { page } from "./pdf.js";
import {
  intersects,
  pageCount,
  pdfViewer,
  pdfQuoteText,
  pdfUnit,
  validatePage,
  viewportRect,
  visiblePages,
} from "./pdf-text.js";
import { resolveDom } from "./resolution.js";
import { epubLocator, section, sectionStart } from "./epub.js";
import { bodyPosition } from "./snapshot.js";

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const timeout = () => new BridgeError(409, "READER_TIMEOUT");
const gone = () => new BridgeError(409, "TARGET_GONE");
function selected(host: ReaderHost) {
  return host.getMainWindow()?.Zotero_Tabs?.selectedID;
}
function select(host: ReaderHost, id: string) {
  const tabs = host.getMainWindow()?.Zotero_Tabs;
  if (!tabs?.select) return unavailable("Zotero_Tabs.select");
  tabs.select(id);
}
async function pinnedWait<T>(frame: Frame, work: Promise<T>, deadline: number) {
  try {
    return await beforeDeadline(work, deadline);
  } finally {
    frame.check();
  }
}
async function waitReady(
  host: ReaderHost,
  target: Target,
  id: string,
  named: Reader | undefined,
  deadline: number,
) {
  for (;;) {
    if (Date.now() >= deadline) throw timeout();
    const c = narrow(inventory(host, { tabID: id }), { tabID: id })[0]!;
    if (!target.attachment || !same(c.attachment, target.attachment)) throw gone();
    if (named && !c.reader) throw gone();
    if (named && c.reader !== named) changed();
    if (c.reader?._internalReader?._state?.passwordPopup) missingText("password");
    const pin = bind(host, c, deadline, false);
    try {
      if ((await probe(pin, true)) === "ready") {
        pin.check();
        return pin;
      }
    } catch (e) {
      // Stage A may replace the view or instance. A named reader's identity stays fixed.
      if (!(e instanceof BridgeError && e.code === "READER_CHANGED")) throw e;
    }
    await delay(Math.min(25, deadline - Date.now()));
  }
}
async function acquire(
  host: ReaderHost,
  input: NavigateInput,
  itemID: number,
  deadline: number,
  initial: string | undefined,
  wait: NavigationWait,
) {
  const attachment = input.to.attachment,
    focus = input.focus !== false;
  const target = input.target ?? { attachment };
  if (target.attachment && !same(target.attachment, attachment)) {
    // Resolve compound target disagreement first (§3).
    if (target.tabID || target.readerInstanceID) narrow(inventory(host, target), target);
    throw new BridgeError(409, "LOCATOR_DOCUMENT_MISMATCH");
  }
  let resolved,
    opened = false;
  try {
    resolved = await resolveReader(host, target, deadline, true);
  } catch (e) {
    if (!(e instanceof BridgeError && e.code === "NOT_OPEN") || !focus) throw e;
    if (!host.Reader.open) return unavailable("Reader.open");
    checkDeadline(deadline);
    const r = await beforeDeadline(host.Reader.open(itemID, undefined, {}), deadline);
    checkDeadline(deadline);
    if (r && r.itemID !== itemID) throw new BridgeError(409, "LOCATOR_DOCUMENT_MISMATCH");
    if (r && !r.tabID) return unavailable("separate-window");
    if (r && !host.Reader._readers.includes(r)) throw gone();
    resolved = await resolveReader(
      host,
      r ? { tabID: r.tabID!, readerInstanceID: r._instanceID } : { attachment },
      deadline,
      true,
    );
    opened = true;
  }
  const { pin, state } = resolved;
  if (!same(pin.c.attachment, attachment)) throw new BridgeError(409, "LOCATOR_DOCUMENT_MISMATCH");
  const id = pin.c.tabID;
  if (!id) return unavailable("separate-window");
  if (state === "ready") {
    pin.check();
    return { pin, expected: opened ? id : initial };
  }
  if (!focus) throw new BridgeError(409, "NOT_LOADED");
  const named = target.readerInstanceID ? pin.c.reader : undefined;
  let expected = opened ? id : initial;
  if (!named) {
    const current = selected(host);
    if (current !== expected && current !== id)
      throw new BridgeError(409, "NOT_LOADED", { verifyNote: "user-switched" });
    select(host, id);
    expected = id;
  }
  wait.stage = "readiness";
  const ready = await waitReady(host, { attachment }, id, named, deadline);
  ready.check();
  delete wait.stage;
  return { pin: ready, expected };
}
function mapping(loc: Locator) {
  if (loc.format === "pdf") {
    if (!loc.rects) return { pageIndex: loc.pageIndex };
    return {
      position: {
        pageIndex: loc.pageIndex,
        rects: loc.rects,
        ...(loc.nextPageRects && { nextPageRects: loc.nextPageRects }),
      },
    };
  }
  if (loc.format === "epub")
    return {
      position: {
        type: "FragmentSelector",
        conformsTo: "http://www.idpf.org/epub/linking/cfi/epub-cfi.html",
        value: loc.cfi,
      },
    };
  return { position: loc.selector };
}
function visible(frame: Frame, loc: Locator) {
  if (loc.format === "pdf") {
    const entry = visiblePages(frame).find((p) => p.id === loc.pageIndex + 1);
    if (!entry) return false;
    if (!loc.rects) return true;
    const port = pdfViewer(frame).getPageView?.(loc.pageIndex)?.viewport;
    const { minX, minY, maxX, maxY } = entry.visibleArea ?? {
      minX: 0,
      minY: 0,
      maxX: port?.width ?? unavailable("viewport.width"),
      maxY: port?.height ?? unavailable("viewport.height"),
    };
    return intersects(viewportRect(frame, loc.pageIndex, loc.rects[0]!), [minX, minY, maxX, maxY]);
  }
  let range;
  try {
    range = resolveDom(frame, loc);
  } catch (e) {
    if (e instanceof BridgeError && e.code === "LOCATOR_UNRESOLVED") return false;
    throw e;
  }
  const sectionTarget = loc.format === "epub" && loc.precision === "section";
  const node = sectionTarget ? section(range) : range;
  if (!node) return false;
  if (typeof node.getClientRects !== "function")
    return unavailable(sectionTarget ? "Element.getClientRects" : "Range.getClientRects");
  const win = frame.view._iframeWindow ?? unavailable("view._iframeWindow");
  const rects = node.getClientRects();
  const onScreen = (r: DOMRect) =>
    r.right >= r.left &&
    r.bottom > r.top &&
    intersects([r.left, r.top, r.right, r.bottom], [0, 0, win.innerWidth, win.innerHeight]);
  return sectionTarget ? Array.from(rects).some(onScreen) : !!rects[0] && onScreen(rects[0]);
}
function capped(loc: Locator, stale: boolean) {
  if (loc.format === "pdf") return stale || !loc.rects ? "page" : loc.precision;
  if (loc.format === "epub") return stale ? "section" : loc.precision;
  return stale ? "block" : loc.precision;
}
export async function navigate(
  host: ReaderHost,
  input: NavigateInput,
  deadline: number,
  wait: NavigationWait = {},
): Promise<Navigation> {
  try {
    const start = new Date().toISOString(),
      initial = selected(host);
    const { to } = input,
      att = await lookup(host, to.attachment, deadline);
    if (!att.isFileAttachment) return unavailable("isFileAttachment");
    if (!same(att, to.attachment)) throw new BridgeError(409, "LOCATOR_DOCUMENT_MISMATCH");
    if (!att.isFileAttachment() || att.deleted)
      throw new BridgeError(400, "INVALID_INPUT", { reason: "file-attachment" });
    if (!("attachmentReaderType" in att)) return unavailable("attachmentReaderType");
    let format;
    try {
      format = att.attachmentReaderType;
    } catch {
      return unavailable("attachmentReaderType");
    }
    if ("kind" in to && to.kind !== "annotation" && format !== "pdf")
      throw new BridgeError(400, "INVALID_INPUT", { reason: "pdf-only" });
    if ("format" in to && to.format !== format)
      throw new BridgeError(400, "INVALID_INPUT", { reason: "format" });
    if (!["pdf", "epub", "snapshot"].includes(format))
      throw new BridgeError(400, "INVALID_INPUT", { reason: "format" });
    let loc: Locator | undefined =
      "format" in to
        ? to
        : to.kind === "annotation"
          ? await annotation(host, att, to.attachment, to.annotationKey, deadline)
          : undefined;
    if (!att.id) return unavailable("item.id");
    const { pin, expected } = await acquire(host, input, att.id, deadline, initial, wait);
    pin.check();
    if (pin.mode)
      throw new BridgeError(409, "CAPABILITY_UNAVAILABLE", {
        internal: "reading-mode",
        hint: "turn off Reading Mode",
      });
    const frame = readerFrame(pin),
      id = pin.c.tabID!;
    const { source } = await describe(host, pin, "ready", deadline, start);
    pin.check();
    if (source.format !== format) changed();
    if (!loc && "kind" in to) {
      let i = 0;
      if (to.kind === "pageLabel") {
        if (!frame.view._pageLabelsPromise) return unavailable("_pageLabelsPromise");
        await pinnedWait(frame, frame.view._pageLabelsPromise, deadline);
        pin.check();
        const candidates: number[] = [];
        if (!Array.isArray(frame.view._pageLabels)) return unavailable("_pageLabels");
        frame.view._pageLabels.forEach((label, index) => {
          if (label === to.pageLabel) candidates.push(index);
        });
        if (!candidates.length) throw new BridgeError(409, "PAGE_LABEL_NOT_FOUND");
        if (candidates.length !== 1) throw new BridgeError(409, "AMBIGUOUS_PAGE_LABEL", { candidates });
        i = candidates[0]!;
      } else if (to.kind === "page") i = to.pageIndex;
      const count = pageCount(frame);
      if (i >= count) throw new BridgeError(400, "INVALID_INPUT", { pageCount: count });
      loc = page(frame, i);
    }
    if (!loc) return unresolved();
    let range: Range | undefined;
    let stale = false;
    if (loc.format === "pdf") {
      validatePage(frame, loc);
      if ("kind" in to && to.kind === "annotation")
        loc = { ...loc, pageLabel: page(frame, loc.pageIndex).pageLabel };
      if (loc.quote) {
        const blocks = await pdfUnit(frame, loc.pageIndex, deadline);
        pin.check();
        let text = blocks && pdfQuoteText(blocks, loc.rects);
        if (text !== null && loc.nextPageRects) {
          const next = await pdfUnit(frame, loc.pageIndex + 1, deadline);
          pin.check();
          text = next && text + " " + pdfQuoteText(next, loc.nextPageRects);
        }
        if (text !== null) stale = staleQuote(loc.quote, text);
      }
    } else {
      range = resolveDom(frame, loc);
      stale = staleQuote(loc.quote, range.toString());
      if ("kind" in to && to.kind === "annotation" && loc.format === "epub")
        loc = epubLocator(frame, loc.cfi, range, loc.precision, loc.quote);
    }
    const arrived = emitLocator(loc, () => {
      if (!range || !loc || loc.format === "pdf") return null;
      if (loc.format === "epub") return sectionStart(frame, range);
      try {
        return bodyPosition(frame, range, loc);
      } catch (e) {
        nativeFailure(e);
        return null;
      }
    });
    const focus = input.focus !== false;
    let switched = selected(host) !== expected && selected(host) !== id;
    if (focus && !switched) {
      const win = host.getMainWindow();
      if (!win || !host.Utilities?.Internal.activate) return unavailable("Utilities.Internal.activate");
      if (selected(host) !== id) select(host, id);
      pin.check();
      host.Utilities.Internal.activate(win);
    }
    const wasVisible = selected(host) === id;
    if (loc.format === "pdf" && loc.rects) {
      while (!visiblePages(frame).length) {
        wait.stage = "layout";
        if (!focus || Date.now() >= deadline)
          throw new BridgeError(409, "NOT_DISPATCHED", { reason: "not-laid-out" });
        await delay(Math.min(50, deadline - Date.now()));
        if (Date.now() >= deadline)
          throw new BridgeError(409, "NOT_DISPATCHED", { reason: "not-laid-out" });
        pin.check();
      }
    }
    delete wait.stage;
    pin.check();
    if (!frame.view.navigate) return unavailable("view.navigate");
    const options = loc.format === "pdf" ? {} : { ifNeeded: false, block: "start" };
    const location = cloneReader(frame, mapping(loc));
    const nativeOptions = cloneReader(frame, options);
    pin.check();

    const cutoff = deadline - 250;
    try {
      wait.dispatched = true;
      await beforeDeadline(Promise.resolve(frame.view.navigate(location, nativeOptions)), cutoff);
    } catch (e) {
      if (!(e instanceof BridgeError && e.code === "DEADLINE_EXCEEDED")) {
        nativeFailure(e);
        throw new BridgeError(409, "NOT_DISPATCHED", { reason: "native-error" });
      }
    } finally {
      pin.checkIdentity();
    }
    const result: Navigation = {
      source,
      arrivedAt: arrived.locator,
      ...(arrived.locatorOmitted && { locatorOmitted: arrived.locatorOmitted }),
      verified: false,
      ...(stale && { stale: true }),
    };
    const until = Math.min(cutoff, Date.now() + 1500);
    for (;;) {
      pin.checkIdentity();
      if (Date.now() >= cutoff) {
        result.verified = selected(host) === id && !switched ? false : null;
        result.verifyNote = "deadline";
        break;
      }
      switched ||= wasVisible && selected(host) !== id;
      if (switched || selected(host) !== id) {
        result.verified = null;
        result.verifyNote = switched ? "user-switched" : "background";
        break;
      }
      if (visible(frame, loc)) {
        result.verified = capped(arrived.locator ?? loc, stale);
        break;
      }
      if (Date.now() >= until) {
        if (until < cutoff) break;
        continue;
      }
      await delay(Math.min(100, until - Date.now()));
    }
    pin.checkIdentity();
    return result;
  } catch (e) {
    if (e instanceof BridgeError && e.code === "DEADLINE_EXCEEDED") throw deadlineError(wait);
    nativeFailure(e);
    throw e;
  }
}
