import { z } from "zod";
import { identity, index, locator, target } from "./locator.js";

const rangeFields = {
  blockOrdinal: index,
  charOffset: index,
  witness: z.string().max(32),
  attachment: identity,
};
const continuation = z.discriminatedUnion("mode", [
  z
    .strictObject({ ...rangeFields, mode: z.literal("pages"), from: index, to: index, pageIndex: index })
    .refine((v) => v.from <= v.pageIndex && v.pageIndex <= v.to && v.to - v.from <= 9),
  z
    .strictObject({ ...rangeFields, mode: z.literal("section"), index, sectionIndex: index })
    .refine((v) => v.index === v.sectionIndex),
]);
export type Cursor = z.infer<typeof continuation>;
export function encodeCursor(value: Cursor) {
  const utf8 = new TextEncoder().encode(JSON.stringify(continuation.parse(value)));
  return btoa(Array.from(utf8, (n) => String.fromCharCode(n)).join(""));
}
export function decodeCursor(value: string): Cursor | null {
  try {
    const raw = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    return continuation.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
  } catch {
    return null;
  }
}
export const readInput = z
  .strictObject({
    target: target.optional(),
    mode: z.enum(["passage", "pages", "section"]).optional(),
    at: z.union([locator, z.enum(["selection", "current"])]).optional(),
    before: index.max(20).optional(),
    after: index.max(20).optional(),
    from: index.optional(),
    to: index.optional(),
    index: index.optional(),
    cursor: z.string().min(1).optional(),
    maxChars: z.int().min(500).max(20000).optional(),
  })
  .superRefine((v, ctx) => {
    const reject = (reason: string) => ctx.addIssue({ code: "custom", message: reason });
    const c = v.cursor === undefined ? null : decodeCursor(v.cursor);
    if (v.cursor !== undefined && !c) return reject("invalid-cursor");
    if (c && v.mode && v.mode !== c.mode) return reject("cursor-mode-mismatch");
    const a = v.target?.attachment;
    if (a && c && (a.libraryID !== c.attachment.libraryID || a.key !== c.attachment.key))
      return reject("cursor-attachment-mismatch");
    const mode = v.mode ?? c?.mode;
    if (!mode) return reject("read-requires-mode-or-cursor");
    if (mode === "passage") {
      if (v.at === undefined) return reject("passage-mode-requires-at");
      if (v.from !== undefined || v.to !== undefined || v.index !== undefined)
        return reject("range-fields-outside-range-mode");
      return;
    }
    if (v.at !== undefined || v.before !== undefined || v.after !== undefined)
      return reject("passage-fields-outside-passage-mode");
    if (mode === "section") {
      if (v.from !== undefined || v.to !== undefined) return reject("pages-fields-outside-pages-mode");
      if (c?.mode === "section") {
        if (v.index !== undefined && v.index !== c.index) return reject("cursor-index-mismatch");
      } else if (v.index === undefined) return reject("section-mode-requires-index");
      return;
    }
    if (v.index !== undefined) return reject("index-outside-section-mode");
    if (c?.mode === "pages") {
      if ((v.from !== undefined && v.from !== c.from) || (v.to !== undefined && v.to !== c.to))
        return reject("cursor-extent-mismatch");
    } else if (v.from === undefined || v.to === undefined) return reject("pages-mode-requires-from-to");
    else if (v.to < v.from || v.to - v.from > 9) return reject("invalid-page-extent");
  });
export type ReadInput = z.infer<typeof readInput>;
export const navigateInput = z.strictObject({
  to: z.union([
    locator,
    z.strictObject({
      kind: z.literal("annotation"),
      annotationKey: z.string().min(1),
      attachment: identity,
    }),
    z.strictObject({ kind: z.literal("page"), pageIndex: index, attachment: identity }),
    z.strictObject({ kind: z.literal("pageLabel"), pageLabel: z.string(), attachment: identity }),
  ]),
  target: target.optional(),
  focus: z.boolean().optional(),
});
export type NavigateInput = z.infer<typeof navigateInput>;
