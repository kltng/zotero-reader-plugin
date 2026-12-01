import {
  BridgeError,
  bytes,
  decodeCursor,
  encodeCursor,
  type Cursor,
  type Locator,
  type ReadInput,
  type Reading,
} from "@zotero-reader-bridge/shared";
import { describe, readerFrame, resolveReader, same } from "./common.js";
import {
  domAnchor,
  domBlocks,
  missingText,
  nativeFailure,
  render,
  staleQuote,
  unresolved,
  type RawBlock,
} from "./blocks.js";
import { pageCount, pdfAnchor, pdfQuoteText, pdfUnit, validatePage } from "./pdf-text.js";
import { pdfLocation, pdfSelection } from "./pdf.js";
import { epubLocation, epubSelection } from "./epub.js";
import { firstVisible, snapshotSelection } from "./snapshot.js";
import { resolveDom } from "./resolution.js";
import { type Frame, type ReaderHost, unavailable } from "./native.js";

const limit = 512 * 1024;
function invalid(details: Record<string, unknown>): never {
  throw new BridgeError(400, "INVALID_INPUT", details);
}
interface Entry {
  unit: number;
  ordinal: number;
  block: RawBlock;
}
function cursorFor(result: Reading, input: ReadInput, entry: Entry, charOffset: number) {
  const { libraryID, key } = result.source.attachment;
  const fields = {
    attachment: { libraryID, key },
    witness: entry.block.text.slice(0, 32),
    blockOrdinal: entry.ordinal,
    charOffset,
  };
  return encodeCursor(
    input.mode === "pages"
      ? { ...fields, mode: "pages", from: input.from!, to: input.to!, pageIndex: entry.unit }
      : { ...fields, mode: "section", index: entry.unit, sectionIndex: entry.unit },
  );
}
function inRange(i: number, count: number, key: string) {
  if (i < 0 || i >= count) invalid({ [key]: count });
}
export function units(
  frame: Frame,
  result: Pick<Reading, "source" | "pagesWithoutText" | "failedUnits">,
  deadline: number,
) {
  const format = result.source.format;
  const sections = frame.view._sectionRenderers;
  const count =
    format === "pdf"
      ? pageCount(frame)
      : format === "epub"
        ? (sections?.length ?? unavailable("_sectionRenderers"))
        : 1;
  async function load(i: number): Promise<RawBlock[]> {
    frame.check();
    let blocks;
    if (format === "pdf") blocks = await pdfUnit(frame, i, deadline);
    else if (format === "epub" && sections![i]?.error) blocks = null;
    else {
      const root =
        format === "snapshot"
          ? frame.view._iframeDocument?.body
          : (sections![i]?.body ?? sections![i]?.container);
      if (!root)
        return unavailable(format === "snapshot" ? "_iframeDocument.body" : "_sectionRenderers.body");
      blocks = await domBlocks(frame, root, format === "epub");
    }
    frame.check();
    if (!blocks) (result.failedUnits ??= []).push(i);
    else if (format === "pdf" && !blocks.length) (result.pagesWithoutText ??= []).push(i);
    return blocks ?? [];
  }
  return { load, count };
}
type Units = ReturnType<typeof units>;
async function rangeRead(frame: Frame, result: Reading, input: ReadInput, all: Units, c: Cursor | null) {
  const start = input.from ?? input.index!,
    stop = input.to ?? start;
  inRange(stop, all.count, input.mode === "pages" ? "pageCount" : "sectionCount");
  const first = c ? (c.mode === "pages" ? c.pageIndex : c.sectionIndex) : start;
  let remaining = input.maxChars ?? 6000;
  let blockBytes = 0;
  const emitted: { entry: Entry; offset: number; size: number }[] = [];
  function serializedSize(extra = 0) {
    // An empty blocks array already accounts for the brackets.
    return (
      bytes(JSON.stringify({ ...result, blocks: [] })) +
      blockBytes +
      extra +
      Math.max(0, result.blocks.length - 1)
    );
  }
  function stopAt(entry: Entry, offset: number) {
    result.truncated = true;
    result.cursor = cursorFor(result, input, entry, offset);
    while (serializedSize() > limit && emitted.length > 1) {
      const last = emitted.pop()!;
      result.blocks.pop();
      blockBytes -= last.size;
      result.cursor = cursorFor(result, input, last.entry, last.offset);
    }
    if (serializedSize() <= limit) return;
    const first = emitted[0];
    if (!first) throw new BridgeError(500, "INTERNAL");
    const full = result.blocks[0]!.text.length;
    let low = 1,
      high = full - 1,
      best = 0;
    function prefix(n: number) {
      const end = first!.offset + n;
      const output = render(first!.entry.block, false, first!.offset, end);
      result.cursor = cursorFor(result, input, first!.entry, end);
      result.blocks[0] = output;
      blockBytes = bytes(JSON.stringify(output));
    }
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      prefix(mid);
      if (serializedSize() <= limit) {
        best = mid;
        low = mid + 1;
      } else high = mid - 1;
    }
    if (!best) throw new BridgeError(500, "INTERNAL");
    prefix(best);
  }
  for (let i = first; i <= stop; i++) {
    const list = await all.load(i);
    frame.check();
    const ordinal = i === first && c ? c.blockOrdinal : 0;
    if (i === first && c && ordinal >= list.length) {
      result.stale = true;
      continue;
    }
    for (let j = ordinal; j < list.length; j++) {
      frame.check();
      const block = list[j]!,
        entry = { unit: i, ordinal: j, block };
      let offset = 0;
      if (c && i === first && j === ordinal) {
        if (c.witness !== block.text.slice(0, 32)) result.stale = true;
        offset = c.charOffset;
        if (offset >= block.text.length) {
          if (!result.stale) invalid({ reason: "cursor-offset" });
          continue;
        }
      }
      const end = Math.min(block.text.length, offset + remaining);
      if (end < block.text.length && emitted.length) {
        stopAt(entry, offset);
        return;
      }
      const output = render(block, false, offset, end);
      const size = bytes(JSON.stringify(output));
      if (emitted.length && serializedSize(size + 1) > limit) {
        stopAt(entry, offset);
        return;
      }
      result.blocks.push(output);
      emitted.push({ entry, offset, size });
      blockBytes += size;
      if (end < block.text.length || serializedSize() > limit) {
        stopAt(entry, end);
        return;
      }
      remaining -= end - offset;
    }
  }
  // A final empty or failed unit can add metadata after the last emitted block.
  if (serializedSize() > limit) {
    const last = emitted.at(-1);
    if (!last) throw new BridgeError(500, "INTERNAL");
    if (emitted.length > 1) {
      emitted.pop();
      result.blocks.pop();
      blockBytes -= last.size;
    }
    stopAt(last.entry, last.offset);
  }
}
async function passage(frame: Frame, result: Reading, input: ReadInput, all: Units, anchor: Locator) {
  let unit = 0,
    endUnit = 0;
  let range;
  if (anchor.format === "pdf") {
    validatePage(frame, anchor);
    unit = anchor.pageIndex;
    endUnit = unit + Number(!!anchor.nextPageRects);
  } else {
    range = resolveDom(frame, anchor);
    if (anchor.format === "epub") {
      const renderers = frame.view._sectionRenderers!;
      unit = renderers.findIndex(
        (s) =>
          (s.body ?? s.container)?.contains(range!.startContainer) ||
          s.container?.contains(range!.startContainer),
      );
      if (unit < 0) return unresolved();
      endUnit = unit;
    }
    if (staleQuote(anchor.quote, range.toString())) result.stale = true;
  }
  const first = await all.load(unit);
  frame.check();
  if (result.failedUnits?.includes(unit))
    missingText("extract-failed", anchor.format === "pdf" ? unit : undefined);
  const last = unit === endUnit ? first : await all.load(endUnit);
  frame.check();
  if (result.failedUnits?.includes(endUnit)) missingText("extract-failed", endUnit);
  const start =
    anchor.format === "pdf"
      ? pdfAnchor(frame, unit, first, anchor.rects?.[0])
      : domAnchor(first, range!);
  let end = start.ordinal;
  if (anchor.format === "pdf") {
    const tail = anchor.nextPageRects ?? anchor.rects;
    if (tail) end = pdfAnchor(frame, endUnit, last, tail.at(-1)).ordinal;
    if (anchor.quote) {
      const text =
        pdfQuoteText(first, anchor.rects) +
        (anchor.nextPageRects ? " " + pdfQuoteText(last, anchor.nextPageRects) : "");
      if (staleQuote(anchor.quote, text)) result.stale = true;
    }
  } else if (!range!.collapsed) end = domAnchor(last, range!, true).ordinal;
  const combined = unit === endUnit ? first : first.concat(last);
  const tail = Math.max(start.ordinal, end + (unit === endUnit ? 0 : first.length));
  const anchors = combined.slice(start.ordinal, tail + 1);
  const before = input.before ?? 3,
    after = input.after ?? 3;
  let left = combined.slice(Math.max(0, start.ordinal - before), start.ordinal);
  let right = combined.slice(tail + 1, tail + 1 + after);
  for (let i = unit - 1; left.length < before && i >= 0; i--) {
    const preceding = await all.load(i);
    frame.check();
    left = preceding.concat(left).slice(-before);
  }
  for (let i = endUnit + 1; right.length < after && i < all.count; i++) {
    const following = await all.load(i);
    frame.check();
    right = right.concat(following.slice(0, after - right.length));
  }
  const max = input.maxChars ?? 6000;
  let total = [...left, ...anchors, ...right].reduce((n, b) => n + b.text.length, 0);
  let dropLeft = true;
  while (total > max && (left.length || right.length)) {
    const removed = (dropLeft && left.length) || !right.length ? left.shift()! : right.pop()!;
    total -= removed.text.length;
    dropLeft = !dropLeft;
    result.truncated = true;
  }
  const anchorChars = anchors.reduce((n, b) => n + b.text.length, 0);
  function renderAnchors(budget: number) {
    const clipped = anchorChars > budget;
    const low = clipped
      ? Math.max(0, Math.min(start.offset - Math.floor((budget - 2) / 2), anchorChars - (budget - 1)))
      : 0;
    const available = budget - Number(low > 0);
    const high = Math.min(anchorChars, low + available - Number(low + available < anchorChars));
    const output: Reading["blocks"] = [];
    let size = bytes(JSON.stringify({ ...result, blocks: [] }));
    let pos = 0;
    for (const block of anchors) {
      const a = Math.max(0, low - pos),
        b = Math.min(block.text.length, high - pos);
      if (a < b) {
        frame.check();
        const item = render(
          block,
          true,
          a,
          b,
          low > 0 && pos + a === low ? "…" : "",
          high < anchorChars && pos + b === high ? "…" : "",
        );
        size += bytes(JSON.stringify(item)) + Number(output.length > 0);
        if (size > limit) return null;
        output.push(item);
      }
      pos += block.text.length;
      if (pos >= high) break;
    }
    return { output, size };
  }
  if (anchorChars > max) result.truncated = true;
  let kept = renderAnchors(max);
  if (!kept) {
    // Anchor locators can exhaust the byte budget before their text reaches maxChars.
    result.truncated = true;
    // Two ellipses plus one unit of anchor text always suffice for a centred slice.
    let lo = 3,
      hi = Math.min(anchorChars, max) - 1;
    while (lo <= hi) {
      const budget = Math.floor((lo + hi) / 2);
      const trial = renderAnchors(budget);
      if (trial) {
        kept = trial;
        lo = budget + 1;
      } else hi = budget - 1;
    }
    if (!kept) throw new BridgeError(500, "INTERNAL");
    result.blocks = kept.output;
    return;
  }
  const preceding = left.map((b) => render(b, false)),
    following = right.map((b) => render(b, false));
  const cost = (b: Reading["blocks"][number]) => bytes(JSON.stringify(b)) + 1;
  let size = kept.size + [...preceding, ...following].reduce((n, b) => n + cost(b), 0);
  while (size > limit && (preceding.length || following.length)) {
    const removed =
      (dropLeft && preceding.length) || !following.length ? preceding.shift()! : following.pop()!;
    size -= cost(removed);
    dropLeft = !dropLeft;
    result.truncated = true;
  }
  result.blocks = [...preceding, ...kept.output, ...following];
}
export async function read(host: ReaderHost, input: ReadInput, deadline: number): Promise<Reading> {
  try {
    const capturedAt = new Date().toISOString();
    const c = input.cursor ? decodeCursor(input.cursor) : null;
    if (input.cursor && !c) invalid({ reason: "cursor" });
    if (c)
      input = {
        ...(c.mode === "pages" ? { from: c.from, to: c.to } : { index: c.index }),
        mode: c.mode,
        ...input,
      };
    let anchor = typeof input.at === "object" ? input.at : undefined;
    const attachment = c?.attachment ?? anchor?.attachment;
    const target = input.target ?? (attachment && { attachment });
    const session = await resolveReader(host, target, deadline).catch((e) => {
      if (e instanceof BridgeError && e.code === "NOT_OPEN")
        throw new BridgeError(409, e.code, { hint: "call reader_navigate first" });
      throw e;
    });
    const { pin, state } = session;
    pin.check();
    if (attachment && !same(pin.c.attachment, attachment)) {
      if (c) invalid({ reason: "cursor-target" });
      throw new BridgeError(409, "LOCATOR_DOCUMENT_MISMATCH");
    }
    if (pin.c.reader?._internalReader?._state?.passwordPopup) missingText("password");
    if (state !== "ready")
      throw new BridgeError(409, "NOT_LOADED", { hint: "call reader_navigate first" });
    const { source } = await describe(host, pin, state, deadline, capturedAt);
    pin.check();
    const frame = readerFrame(pin);
    const mode = input.mode!;
    if (
      (anchor && anchor.format !== source.format) ||
      (mode === "pages" && source.format !== "pdf") ||
      (mode === "section" && source.format !== "epub")
    )
      invalid({ reason: "format" });
    const result: Reading = {
      source,
      mode,
      anchorKind: null,
      anchor: null,
      blocks: [],
      truncated: false,
      textSource: source.format === "pdf" ? "pdf-pagedata" : "dom",
    };
    if (mode === "passage" && !anchor) {
      if (pin.mode) return unavailable("reading-mode");
      if (input.at === "selection") {
        const selection =
          source.format === "pdf"
            ? pdfSelection(frame)
            : source.format === "epub"
              ? epubSelection(frame)
              : snapshotSelection(frame);
        if (selection.status !== "current" || !selection.locator)
          throw new BridgeError(409, "NO_CURRENT_SELECTION");
        anchor = selection.locator;
        if (selection.partial) result.partial = true;
      } else {
        const current =
          source.format === "pdf"
            ? pdfLocation(frame, false)
            : source.format === "epub"
              ? epubLocation(frame)
              : await firstVisible(frame);
        pin.check();
        anchor = current.location ?? undefined;
      }
      if (!anchor) throw new BridgeError(409, "NO_CURRENT_LOCATION");
    }
    const all = units(frame, result, deadline);
    if (anchor) {
      result.anchorKind = typeof input.at === "string" ? input.at : "locator";
      result.anchor = anchor;
      await passage(frame, result, input, all, anchor);
    } else await rangeRead(frame, result, input, all, c);
    pin.check();
    return result;
  } catch (e) {
    nativeFailure(e);
    throw e;
  }
}
