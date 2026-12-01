import {
  safeSlice,
  BridgeError,
  bytes,
  containsCJK,
  emitLocator,
  type Located,
  type Locator,
  type SearchInput,
  type SearchOutput,
} from "@zotero-reader-bridge/shared";
import { describe, readerFrame, resolveReader } from "./common.js";
import { missingText, nativeFailure, type RawBlock } from "./blocks.js";
import { unavailable, type ReaderHost } from "./native.js";
import { units } from "./read.js";

function mappedText(
  raw: string,
  segmenter: Intl.Segmenter,
  ignoreWhitespace: boolean,
  caseSensitive: boolean,
  check?: () => void,
) {
  let text = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let visited = 0;
  for (const { segment, index } of segmenter.segment(raw)) {
    const end = index + segment.length;
    let foldedCluster = "";
    for (const ch of segment.normalize("NFC")) {
      if (++visited % 2048 === 0) check?.();
      if (ignoreWhitespace && /\p{White_Space}/u.test(ch)) continue;
      const folded = caseSensitive ? ch : ch.toLowerCase();
      foldedCluster += folded.length === ch.length ? folded : ch;
    }
    const recomposed = foldedCluster.normalize("NFC");
    text += recomposed;
    // Every recomposed UTF-16 unit still identifies the entire original grapheme.
    for (let i = 0; i < recomposed.length; i++) {
      starts.push(index);
      ends.push(end);
    }
  }
  return { text, starts, ends };
}

function locateMatch(block: RawBlock, start: number, end: number): Located {
  const matched = block.locate(start, end, true);
  let located = matched;
  if (!matched.locator || matched.locator.precision === "section") {
    const whole = block.locate(0, block.text.length);
    if (whole.locator) located = whole;
  }
  const loc = located.locator;
  const quote = safeSlice(block.text, start, Math.min(end, start + 200));
  if (!loc || loc.precision === "section" || loc.quote === quote) return located;
  return emitLocator({ ...loc, quote }, () => ({ ...loc, quote: undefined }));
}

function geometry(loc: Locator) {
  switch (loc.format) {
    case "pdf":
      return JSON.stringify(["pdf", loc.pageIndex, loc.rects, loc.nextPageRects]);
    case "epub":
      return JSON.stringify(["epub", loc.cfi]);
    case "snapshot":
      return JSON.stringify(["snapshot", loc.selector]);
  }
}
type Hit = SearchOutput["results"][number];
interface Occurrences {
  first: Hit;
  count: number;
}
function numbered(hit: Hit, occurrence: number): Hit {
  const loc = hit.locator;
  if (loc?.format === "pdf" && loc.precision === "passage")
    return { ...hit, ...emitLocator({ ...loc, precision: "block" }), occurrence };
  return { ...hit, occurrence };
}

const jsonBytes = (value: unknown) => bytes(JSON.stringify(value));
const counterGrowth = (n: number) => String(n + 1).length - String(n).length;

// Include separators, counter growth and any change to the first hit in a duplicate group.
function appendHit(result: SearchOutput, hit: Hit, groups: Map<string, Occurrences>, remaining: number) {
  const loc = hit.locator;
  const key = loc && (loc.format === "pdf" || loc.precision !== "passage") ? geometry(loc) : null;
  const previous = key === null ? undefined : groups.get(key);
  const next = previous ? numbered(hit, previous.count + 1) : hit;
  let cost = jsonBytes(next) + Number(result.results.length > 0) + counterGrowth(result.foundAtLeast);
  const first = previous?.count === 1 ? numbered(previous.first, 1) : null;
  if (previous && first) cost += jsonBytes(first) - jsonBytes(previous.first);
  if (cost > remaining) return null;

  if (previous) {
    if (first) Object.assign(previous.first, first);
    previous.count++;
  } else if (key !== null) groups.set(key, { first: next, count: 1 });
  result.results.push(next);
  result.foundAtLeast++;
  return remaining - cost;
}

function snippet(text: string, start: number, end: number) {
  // Keep the context contiguous with the displayed portion of a long raw match.
  const matchEnd = Math.min(end, start + 200);
  return safeSlice(text, start - 80, matchEnd + 80);
}

export async function search(
  host: ReaderHost,
  input: SearchInput,
  deadline: number,
): Promise<SearchOutput> {
  try {
    const capturedAt = new Date().toISOString();
    if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function")
      return unavailable("Intl.Segmenter");
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const ignore = input.ignoreWhitespace ?? containsCJK(input.query.normalize("NFC"));
    const sensitive = input.caseSensitive ?? false;
    const needle = mappedText(input.query, segmenter, ignore, sensitive).text;
    if (!needle) throw new BridgeError(400, "INVALID_INPUT", { reason: "empty-query" });
    const { pin, state } = await resolveReader(host, input.target, deadline);
    pin.check();
    if (pin.c.reader?._internalReader?._state?.passwordPopup) missingText("password");
    if (state !== "ready")
      throw new BridgeError(409, "NOT_LOADED", { hint: "call reader_navigate first" });
    const { source } = await describe(host, pin, state, deadline, capturedAt);
    pin.check();
    const frame = readerFrame(pin);
    const pdf = source.format === "pdf";
    const result: SearchOutput = {
      source,
      complete: false,
      stopReason: "done",
      foundAtLeast: 0,
      scanned: {
        unit: pdf ? "page" : source.format === "epub" ? "section" : "document",
        done: 0,
        total: 0,
      },
      results: [],
      textSource: pdf ? "pdf-pagedata" : "dom",
    };
    const coverage = { source, failedUnits: [] as number[], pagesWithoutText: [] as number[] };
    const all = units(frame, coverage, deadline);
    result.scanned.total = all.count;
    // Reserve the longest stop reason so partial results always fit, including on deadline.
    let remaining = 512 * 1024 - jsonBytes({ ...result, stopReason: "size-budget" });
    const groups = new Map<string, Occurrences>();
    try {
      scan: for (let i = 0; i < all.count; i++) {
        if (i > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          pin.check();
        }
        const blocks = await all.load(i);
        pin.check();
        for (const block of blocks) {
          const { text, starts, ends } = mappedText(block.text, segmenter, ignore, sensitive, pin.check);
          for (
            let pos = text.indexOf(needle);
            pos >= 0;
            pos = text.indexOf(needle, pos + needle.length)
          ) {
            pin.check();
            const start = starts[pos]!,
              end = ends[pos + needle.length - 1]!;
            const hit = {
              ...locateMatch(block, start, end),
              snippet: snippet(block.text, start, end),
            };
            pin.check();
            const left = appendHit(result, hit, groups, remaining);
            if (left === null) {
              result.stopReason = "size-budget";
              break scan;
            }
            remaining = left;
            if (result.results.length === (input.maxResults ?? 20)) {
              result.stopReason = "max-results";
              break scan;
            }
          }
        }
        pin.check();
        const field = coverage.failedUnits.length
          ? "failedUnits"
          : coverage.pagesWithoutText.length
            ? "pagesWithoutText"
            : null;
        let cost = counterGrowth(result.scanned.done);
        if (field) {
          cost += result[field] ? 1 + String(i).length : jsonBytes({ [field]: [i] }) - 1;
        }
        if (cost > remaining) {
          result.stopReason = "size-budget";
          break;
        }
        if (field) {
          (result[field] ??= []).push(i);
          coverage[field].length = 0;
        }
        remaining -= cost;
        result.scanned.done++;
      }
      result.complete = result.stopReason === "done" && !result.failedUnits?.length;
    } catch (e) {
      if (!(e instanceof BridgeError && e.code === "DEADLINE_EXCEEDED")) throw e;
      result.stopReason = "deadline";
    }
    pin.checkIdentity();
    return result;
  } catch (e) {
    nativeFailure(e);
    throw e;
  }
}
