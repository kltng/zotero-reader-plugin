import {
  safeSlice,
  BridgeError,
  normalizeCJK,
  type Block,
  type Located,
} from "@zotero-reader-bridge/shared";
import type { Frame, Rect } from "./native.js";
import { changed, cloneInto, dead, unavailable } from "./native.js";
import { nextNode, blocks, excluded, locate } from "./snapshot.js";
import { locateEpub } from "./epub.js";

export interface Point {
  node: Node;
  offset: number;
}
interface Piece {
  node: Node;
  start: number;
  end: number;
}
export interface GlyphSpan {
  center: [number, number];
  glyphEnd: number;
  start: number;
  end: number;
  rect: Rect;
  line: number;
  index: number;
}
export interface RawBlock {
  text: string;
  kind: Block["kind"];
  locate(start: number, end: number, match?: boolean): Located;
  pieces?: Piece[];
  glyphs?: GlyphSpan[];
}
export function render(
  b: RawBlock,
  anchor: boolean,
  start = 0,
  end = b.text.length,
  prefix = "",
  suffix = "",
): Block {
  const text = prefix + b.text.slice(start, end) + suffix;
  const normalized = normalizeCJK(text);
  return {
    text,
    ...(normalized !== text && { textNormalized: normalized }),
    kind: b.kind,
    containsAnchor: anchor,
    ...b.locate(start, end),
  };
}
export function unresolved(): never {
  throw new BridgeError(409, "LOCATOR_UNRESOLVED");
}
export function missingText(reason: string, pageIndex?: number): never {
  throw new BridgeError(409, "TEXT_UNAVAILABLE", {
    reason,
    ...(pageIndex !== undefined && { pageIndex }),
  });
}
export function nativeFailure(e: unknown) {
  if (e instanceof BridgeError) throw e;
  if (dead(e)) changed();
}
export function staleQuote(quote: string | undefined, text: string) {
  const squash = (s: string) => s.replace(/\s+/gu, "");
  return !!quote && !squash(text).includes(squash(quote));
}
function boundary(piece: Piece, offset: number): Point {
  if (piece.node.nodeType === 3) return { node: piece.node, offset: offset - piece.start };
  // A synthetic newline spans the child positions immediately before/after its br.
  const marker = piece.node.ownerDocument!.createRange();
  marker.selectNode(piece.node);
  return {
    node: marker.startContainer,
    offset: offset === piece.start ? marker.startOffset : marker.endOffset,
  };
}
export async function domBlocks(frame: Frame, root: Element, epub: boolean) {
  const result: RawBlock[] = [];
  let pieces: Piece[] = [],
    text = "",
    owner: Element | null = null;
  function finish() {
    if (!text.trim()) return;
    // Only breaks between text nodes belong to their run.
    while (pieces.at(-1)?.node.nodeType === 1) pieces.pop();
    const parts = pieces,
      raw = text.slice(0, pieces.at(-1)!.end);
    const name = owner?.localName;
    const kind =
      name === "li"
        ? "list-item"
        : name === "p"
          ? "paragraph"
          : /^h[1-6]$/u.test(name ?? "")
            ? "heading"
            : "other";
    result.push({
      text: raw,
      kind,
      pieces: parts,
      locate(start, end, match = false) {
        const first = parts.find((p) => p.end > start)!;
        const last = parts.find((p) => p.end >= end)!;
        const a = boundary(first, start),
          b = boundary(last, end);
        const range = root.ownerDocument.createRange();
        range.setStart(a.node, a.offset);
        range.setEnd(b.node, b.offset);
        const precision = match || start || end < raw.length ? "passage" : "block";
        return (epub ? locateEpub : locate)(frame, range, safeSlice(raw, start, end), precision);
      },
    });
  }
  let count = 0;
  for (let node: Node | null = root.firstChild; node; ) {
    if (++count > 2000) {
      frame.check();
      await new Promise<void>((r) => setTimeout(r, 0));
      frame.check();
      count = 1;
    }
    const el = node.nodeType === 1 ? (node as Element) : null;
    const skip = !!el?.matches(excluded);
    const value = node.nodeType === 3 ? node.nodeValue : el?.localName === "br" ? "\n" : null;
    if (skip || value !== null || el?.matches(blocks)) {
      const nextOwner = skip ? null : ((el ?? node.parentElement)?.closest(blocks) ?? root);
      if (owner !== nextOwner) {
        finish();
        text = "";
        pieces = [];
        owner = nextOwner;
      }
      if (value && (node.nodeType === 3 || pieces.length)) {
        pieces.push({ node, start: text.length, end: text.length + value.length });
        text += value;
      }
    }
    node = nextNode(node, root, skip);
  }
  finish();
  frame.check();
  return result;
}
// comparePoint compares DOM boundary points even for element-container or collapsed anchors.
export function domAnchor(list: RawBlock[], range: Range, end = false) {
  const point = range.cloneRange();
  point.collapse(!end);
  if (!list.length) return unresolved();
  // Both arrays are in document order. Binary search avoids another DOM traversal.
  function firstAfter(length: number, pieceAt: (i: number) => Piece) {
    let low = 0,
      high = length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const piece = pieceAt(mid),
        last = boundary(piece, piece.end);
      const cmp = point.comparePoint(last.node, last.offset);
      if (cmp > 0 || (end && cmp === 0)) high = mid;
      else low = mid + 1;
    }
    return low;
  }
  const ordinal = firstAfter(list.length, (i) => list[i]!.pieces!.at(-1)!);
  if (ordinal === list.length) return { ordinal: ordinal - 1, offset: list.at(-1)!.text.length };
  const pieces = list[ordinal]!.pieces!;
  const piece = pieces[firstAfter(pieces.length, (i) => pieces[i]!)]!;
  if (end && ordinal > 0 && piece === pieces[0]) {
    const first = boundary(piece, piece.start);
    if (point.comparePoint(first.node, first.offset) >= 0)
      return { ordinal: ordinal - 1, offset: list[ordinal - 1]!.text.length };
  }
  const offset = point.startContainer === piece.node ? piece.start + point.startOffset : piece.start;
  return { ordinal, offset };
}

export function cloneReader(frame: Frame, obj: unknown) {
  if (!frame.reader._iframeWindow) return unavailable("reader._iframeWindow");
  return cloneInto(obj, frame.reader._iframeWindow);
}
