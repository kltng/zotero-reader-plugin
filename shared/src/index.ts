import { z } from "zod";
import { identity, index, locator, omission, target } from "./locator.js";
import { navigateInput, readInput } from "./reading.js";
export * from "./reading.js";
export * from "./locator.js";

export const MEDIA = "application/x-zotero-reader-bridge+json";
export const PREFIX = "/reader-bridge/v1/";
export const DEADLINE_MS = 15000;
// Trim both edges inward when a UTF-16 boundary falls inside a surrogate pair.
export function safeSlice(text: string, start: number, end: number) {
  function splitsPair(offset: number) {
    const high = text.charCodeAt(offset - 1),
      low = text.charCodeAt(offset);
    return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
  }
  const from = Math.max(0, start),
    to = Math.min(text.length, end);
  return text.slice(from + Number(splitsPair(from)), to - Number(splitsPair(to)));
}
export const validToken = (s: string) => s.length === 64 && /^[0-9a-f]+$/u.test(s);
export function fileToken(s: string) {
  const token = s.endsWith("\n") ? s.slice(0, -1) : s;
  return validToken(token) ? token : null;
}
export const codes = z.enum([
  "FORBIDDEN",
  "INVALID_CONTENT_TYPE",
  "INVALID_JSON",
  "INVALID_INPUT",
  "INPUT_TOO_LARGE",
  "NO_ACTIVE_READER",
  "NOT_OPEN",
  "NOT_FOUND",
  "ANNOTATIONS_UNAVAILABLE",
  "NOT_LOADED",
  "TARGET_GONE",
  "TARGET_MISMATCH",
  "AMBIGUOUS_TARGET",
  "LOCATOR_DOCUMENT_MISMATCH",
  "LOCATOR_UNRESOLVED",
  "READER_CHANGED",
  "READER_TIMEOUT",
  "NO_CURRENT_SELECTION",
  "NO_CURRENT_LOCATION",
  "NOT_DISPATCHED",
  "TEXT_UNAVAILABLE",
  "PAGE_LABEL_NOT_FOUND",
  "AMBIGUOUS_PAGE_LABEL",
  "CAPABILITY_UNAVAILABLE",
  "DEADLINE_EXCEEDED",
  "INTERNAL",
]);
export const notDispatchedReason = z.enum(["not-laid-out", "native-error"]);
export const errorEnvelope = z.strictObject({
  error: z
    .strictObject({
      code: codes,
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    })
    .refine(
      (e) => e.code !== "NOT_DISPATCHED" || notDispatchedReason.safeParse(e.details?.reason).success,
    ),
});
export class BridgeError extends Error {
  constructor(
    readonly status: number,
    readonly code: z.infer<typeof codes>,
    readonly details?: Record<string, unknown>,
  ) {
    super(code);
  }
}
export const format = z.enum(["pdf", "epub", "snapshot"]);
const pane = z.enum(["primary", "secondary"]).nullable();
const state = z.enum(["ready", "loading", "unloaded"]);
const docFields = {
  tabID: z.string().nullable(),
  readerInstanceID: z.string().nullable(),
  attachment: identity.extend({ itemID: z.int().positive() }),
  parentItem: identity.nullable(),
  format,
  title: z.string().max(1000),
  titleTruncated: z.literal(true).optional(),
};
const windowKind = z.enum(["main", "separate"]);
export const source = z.strictObject({
  ...docFields,
  window: windowKind.nullable(),
  pane,
  capturedAt: z.iso.datetime(),
});
const saved = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("pdf-pageIndex"), pageIndex: index }),
    z.strictObject({ kind: z.literal("epub-cfi"), cfi: z.string() }),
    z.strictObject({ kind: z.literal("snapshot-scrollYPercent"), value: z.number() }),
  ])
  .nullable();
export const row = z.strictObject({
  ...docFields,
  window: windowKind,
  selected: z.boolean(),
  state,
  lastSavedLocation: saved,
  lastSavedLocationScope: z.literal("attachment"),
});
export type Row = z.infer<typeof row>;
const empty = z.strictObject({});
const annotationType = z.enum(["highlight", "underline", "note", "text", "image", "ink"]);
export const searchInput = z.strictObject({
  target: target.optional(),
  query: z.string().min(1).max(200),
  maxResults: z.int().min(1).max(100).optional(),
  ignoreWhitespace: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
});
export const annotationsInput = z.strictObject({
  target: target.optional(),
  types: z.array(annotationType).optional(),
  pageRange: z
    .strictObject({ from: index, to: index })
    .refine((r) => r.from <= r.to)
    .optional(),
  limit: z.int().min(1).max(500).optional(),
});
export type SearchInput = z.infer<typeof searchInput>;
export type AnnotationsInput = z.infer<typeof annotationsInput>;
const locatedFields = { locator: locator.nullable(), locatorOmitted: omission.optional() };
export const searchOutput = z.strictObject({
  source,
  results: z.array(
    z.strictObject({
      snippet: z.string().max(400),
      ...locatedFields,
      occurrence: z.int().positive().optional(),
    }),
  ),
  complete: z.boolean(),
  stopReason: z.enum(["done", "max-results", "deadline", "size-budget"]),
  foundAtLeast: index,
  scanned: z.strictObject({ unit: z.enum(["page", "section", "document"]), done: index, total: index }),
  pagesWithoutText: z.array(index).optional(),
  failedUnits: z.array(index).optional(),
  textSource: z.enum(["pdf-pagedata", "dom"]),
});
export const annotationRow = z.strictObject({
  key: identity.shape.key,
  type: annotationType,
  text: z.string().nullable(),
  comment: z.string().max(4000),
  commentTruncated: z.literal(true).optional(),
  color: z.string().nullable(),
  pageLabel: z.string().nullable(),
  sortIndex: z.string(),
  tags: z.array(z.string()),
  isExternal: z.boolean(),
  authorName: z.string().nullable(),
  dateModified: z.string(),
  ...locatedFields,
});
export const annotationsOutput = z.strictObject({
  source,
  annotations: z.array(annotationRow),
  truncated: z.boolean(),
  skipped: index,
});
export type SearchOutput = z.infer<typeof searchOutput>;
export type AnnotationsOutput = z.infer<typeof annotationsOutput>;
export const inputs = {
  discovery: empty,
  list_tabs: empty,
  get_context: z.strictObject({ target: target.optional() }),
  read: readInput,
  navigate: navigateInput,
  search: searchInput,
  get_annotations: annotationsInput,
};
export type Operation = keyof typeof inputs;
const capabilities = z.strictObject({
  selection: z.boolean(),
  read: z.boolean(),
  search: z.boolean(),
  annotations: z.boolean(),
  navigate: z.boolean(),
});
export const discovery = z.strictObject({
  plugin: z.strictObject({ version: z.string() }),
  zotero: z.strictObject({ version: z.string(), probedHostBuild: z.literal("10.0.9") }),
  operations: z.array(
    z.strictObject({
      name: z.enum([
        "discovery",
        "list_tabs",
        "get_context",
        "read",
        "navigate",
        "search",
        "get_annotations",
      ]),
      inputSchema: z.record(z.string(), z.unknown()),
    }),
  ),
  formats: z.strictObject({ pdf: capabilities, epub: capabilities, snapshot: capabilities }),
});
export const listTabs = z.strictObject({
  capturedAt: z.iso.datetime(),
  selectedTabID: z.string().nullable(),
  tabs: z.array(row),
});
const selection = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("current"),
    text: z.string().max(20000),
    textNormalized: z.string().optional(),
    locator: locator.nullable(),
    locatorOmitted: omission.optional(),
    partial: z.boolean(),
  }),
  z.strictObject({ status: z.literal("none") }),
  z.strictObject({ status: z.literal("unavailable"), reason: z.enum(["reading-mode", "not-ready"]) }),
]);
export const context = z.strictObject({
  source,
  state,
  location: locator.nullable(),
  locatorOmitted: omission.optional(),
  locationNote: z.string().optional(),
  lastSavedLocation: saved,
  scrollYPercent: z.number().optional(),
  pageCount: index.optional(),
  view: z.strictObject({ readingMode: z.boolean().nullable(), splitView: z.boolean().nullable(), pane }),
  selection,
});
export type Context = z.infer<typeof context>;
export const block = z.strictObject({
  text: z.string(),
  textNormalized: z.string().optional(),
  locator: locator.nullable(),
  locatorOmitted: omission.optional(),
  kind: z.enum(["paragraph", "heading", "list-item", "other"]),
  containsAnchor: z.boolean(),
});
export type Block = z.infer<typeof block>;
export const reading = z.strictObject({
  source,
  mode: z.enum(["passage", "pages", "section"]),
  anchorKind: z.enum(["locator", "selection", "current"]).nullable(),
  anchor: locator.nullable(),
  blocks: z.array(block),
  truncated: z.boolean(),
  partial: z.boolean().optional(),
  cursor: z.string().optional(),
  stale: z.boolean().optional(),
  pagesWithoutText: z.array(index).optional(),
  failedUnits: z.array(index).optional(),
  textSource: z.enum(["pdf-pagedata", "dom"]),
});
export type Reading = z.infer<typeof reading>;
export const navigation = z.strictObject({
  source,
  arrivedAt: locator.nullable(),
  locatorOmitted: omission.optional(),
  verified: z.union([z.enum(["passage", "block", "section", "page"]), z.literal(false), z.null()]),
  verifyNote: z.string().optional(),
  stale: z.boolean().optional(),
});
export type Navigation = z.infer<typeof navigation>;
export const outputs = {
  discovery,
  list_tabs: listTabs,
  get_context: context,
  read: reading,
  navigate: navigation,
  search: searchOutput,
  get_annotations: annotationsOutput,
};
export const deadlineMs = (op: Operation) =>
  op === "navigate" ? 20000 : op === "search" ? 40000 : DEADLINE_MS;

const cjk =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Bopomofo}\\u3000-\\u302d\\u3030-\\u303f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65]";
const cjkBase = `(?!\\p{M})${cjk}`;
const cjkCharacter = new RegExp(cjkBase, "u");
export const containsCJK = (text: string) => cjkCharacter.test(text);
const padding = new RegExp(`(${cjkBase}\\p{M}*)[ \\t\\u00a0]+(?=${cjkBase}|[,.;:!?)])`, "gu");
export const normalizeCJK = (text: string) => text.normalize("NFC").replace(padding, "$1");
