import { z } from "zod";

export const index = z.int().nonnegative();
export const identity = z.strictObject({ libraryID: z.int().positive(), key: z.string().min(1) });
export type Identity = z.infer<typeof identity>;
export const target = z
  .strictObject({
    tabID: z.string().min(1).optional(),
    readerInstanceID: z.string().min(1).optional(),
    attachment: identity.optional(),
  })
  .refine((value) => Object.values(value).some((v) => v !== undefined))
  .meta({ minProperties: 1 });
export type Target = z.infer<typeof target>;

const common = { attachment: identity, quote: z.string().max(200).optional() };
const rect = z
  .tuple([z.number(), z.number(), z.number(), z.number()])
  .refine(([left, bottom, right, top]) => left < right && bottom < top);
const rects = z.array(rect).min(1).max(64);
const pdf = z
  .strictObject({
    ...common,
    format: z.literal("pdf"),
    pageIndex: index,
    pageLabel: z.string().nullable(),
    rects: rects.optional(),
    nextPageRects: rects.optional(),
    precision: z.enum(["passage", "block", "page"]),
  })
  .refine(
    (v) =>
      (!v.nextPageRects || !!v.rects) &&
      (v.precision === "page" ? !v.rects : v.precision !== "passage" || !!v.rects),
  );

const epub = z
  .strictObject({
    ...common,
    format: z.literal("epub"),
    cfi: z.string().regex(/^epubcfi\(.+\)$/u),
    sectionIndex: index.nullable(),
    pageLabel: z.string().nullable(),
    pageLabelKind: z.enum(["physical", "location"]).nullable(),
    precision: z.enum(["passage", "block", "section"]),
  })
  .refine((v) => v.precision !== "passage" || /,[^,]+,[^,]+\)$/u.test(v.cfi));
const textPosition = z
  .strictObject({ type: z.literal("TextPositionSelector"), start: index, end: index })
  .refine((v) => v.end >= v.start);
export const selector = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("CssSelector"),
    value: z.string().min(1),
    refinedBy: textPosition.optional(),
  }),
  textPosition,
]);
const snapshot = z
  .strictObject({
    ...common,
    format: z.literal("snapshot"),
    selector,
    precision: z.enum(["passage", "block"]),
  })
  .refine((v) => {
    const span = v.selector.type === "CssSelector" ? v.selector.refinedBy : v.selector;
    return !span || v.precision !== "passage" || span.end > span.start;
  });
export const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const native = z.discriminatedUnion("format", [pdf, epub, snapshot]);
const fits = (value: unknown) => bytes(JSON.stringify(value)) <= 16 * 1024;
export const locator = native.refine(fits);
export type Locator = z.infer<typeof locator>;
export const omission = z.enum(["too-large", "unrepresentable"]);
export type Located = { locator: Locator | null; locatorOmitted?: z.infer<typeof omission> };

// Adapter supplies the section start or the verified same-span snapshot fallback lazily.
export function emitLocator(value: Locator | null, bounded?: () => Locator | null): Located {
  if (!value) return { locator: null, locatorOmitted: "unrepresentable" };
  let candidate: Locator | null = value;
  if (
    candidate.format === "pdf" &&
    ((candidate.rects?.length ?? 0) > 64 || (candidate.nextPageRects?.length ?? 0) > 64)
  ) {
    candidate = {
      format: "pdf",
      attachment: candidate.attachment,
      pageIndex: candidate.pageIndex,
      precision: "page",
      pageLabel: candidate.pageLabel,
    };
  }
  if (!fits(candidate)) {
    if (candidate.format === "pdf") {
      candidate = { ...candidate, pageLabel: null };
      if (!fits(candidate)) {
        candidate = {
          format: "pdf",
          attachment: candidate.attachment,
          pageIndex: candidate.pageIndex,
          pageLabel: null,
          precision: "page",
        };
      }
    } else {
      if (!bounded) return { locator: null, locatorOmitted: "too-large" };
      candidate = bounded();
    }
  }
  if (!candidate) return { locator: null, locatorOmitted: "unrepresentable" };
  if (!fits(candidate)) return { locator: null, locatorOmitted: "too-large" };
  const parsed = native.safeParse(candidate);
  return parsed.success
    ? { locator: parsed.data }
    : { locator: null, locatorOmitted: "unrepresentable" };
}
