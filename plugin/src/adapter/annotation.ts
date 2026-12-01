import {
  safeSlice,
  BridgeError,
  index,
  selector,
  type Identity,
  type Locator,
} from "@zotero-reader-bridge/shared";
import { z } from "zod";
import { beforeDeadline } from "../deadline.js";
import { checkDeadline, type Item, type ReaderHost, type Rect, unavailable } from "./native.js";
import { unresolved } from "./blocks.js";

export async function lookup(host: ReaderHost, id: Identity, deadline: number) {
  checkDeadline(deadline);
  if (typeof host.Items?.getByLibraryAndKeyAsync !== "function")
    return unavailable("Items.getByLibraryAndKeyAsync");
  const item = await beforeDeadline(
    Promise.resolve(host.Items.getByLibraryAndKeyAsync(id.libraryID, id.key)),
    deadline,
  );
  checkDeadline(deadline);
  if (!item) throw new BridgeError(404, "NOT_FOUND");
  return item;
}
const rect = z
  .tuple([z.number(), z.number(), z.number(), z.number()])
  .refine(([x, y, r, t]) => x < r && y < t);
const pdfPosition = z.object({
  pageIndex: index,
  rects: z.array(rect).optional(),
  nextPageRects: z.array(rect).optional(),
  paths: z.array(z.array(z.number())).optional(),
});
function inkBounds(paths: number[][]) {
  const bounds: Rect = [Infinity, Infinity, -Infinity, -Infinity];
  for (const path of paths)
    for (let i = 0; i + 1 < path.length; i += 2) {
      const x = path[i]!,
        y = path[i + 1]!;
      bounds[0] = Math.min(x, bounds[0]);
      bounds[1] = Math.min(y, bounds[1]);
      bounds[2] = Math.max(x, bounds[2]);
      bounds[3] = Math.max(y, bounds[3]);
    }
  return bounds[0] < bounds[2] && bounds[1] < bounds[3] ? [bounds] : undefined;
}
export async function annotation(
  host: ReaderHost,
  att: Item,
  attachment: Identity,
  key: string,
  deadline: number,
): Promise<Locator> {
  const item = await lookup(host, { libraryID: attachment.libraryID, key }, deadline);
  if (typeof item.isAnnotation !== "function") return unavailable("isAnnotation");
  if (
    !item.isAnnotation() ||
    item.deleted ||
    item.parentItemID !== att.id ||
    item.libraryID !== att.libraryID
  )
    throw new BridgeError(409, "TARGET_MISMATCH", { fields: ["annotation", "attachment"] });
  if (typeof host.Items.loadDataTypes !== "function") return unavailable("Items.loadDataTypes");
  await beforeDeadline(host.Items.loadDataTypes([att], ["childItems"]), deadline);
  checkDeadline(deadline);
  if (typeof att.getAnnotations !== "function") return unavailable("getAnnotations");
  if (!item.id || !att.getAnnotations(false, true).includes(item.id))
    throw new BridgeError(409, "TARGET_MISMATCH");
  await beforeDeadline(host.Items.loadDataTypes([item], ["annotation", "annotationDeferred"]), deadline);
  checkDeadline(deadline);
  return storedLocator(item, attachment, att.attachmentReaderType);
}
export function storedLocator(
  item: Item,
  attachment: Identity,
  format: Item["attachmentReaderType"],
): Locator {
  if (!("annotationType" in item)) return unavailable("annotationType");
  if (!("annotationPosition" in item)) return unavailable("annotationPosition");
  const type = item.annotationType;
  const hasText = type === "highlight" || type === "underline";
  if (hasText && !("annotationText" in item)) return unavailable("annotationText");
  const text = hasText ? item.annotationText : null;
  const quote = text ? { quote: safeSlice(text, 0, 200) } : {};
  const rawPosition = item.annotationPosition;
  if (typeof rawPosition !== "string") return unresolved();
  let position: unknown;
  try {
    position = JSON.parse(rawPosition);
  } catch {
    return unresolved();
  }
  let loc: Locator;
  if (format === "pdf") {
    const p = pdfPosition.safeParse(position);
    if (!p.success) return unresolved();
    const { pageIndex, paths, nextPageRects } = p.data;
    if (nextPageRects?.length && !p.data.rects?.length) return unresolved();
    const rects = paths ? inkBounds(paths) : p.data.rects;
    loc = {
      format: "pdf",
      attachment,
      pageIndex,
      pageLabel: null,
      precision: rects?.length ? "passage" : "page",
      ...(rects?.length && { rects, ...(nextPageRects?.length && { nextPageRects }) }),
      ...quote,
    };
  } else if (format === "epub") {
    const p = z.object({ type: z.literal("FragmentSelector"), value: z.string() }).safeParse(position);
    if (!p.success) return unresolved();
    loc = {
      format: "epub",
      attachment,
      cfi: p.data.value,
      sectionIndex: null,
      pageLabel: null,
      pageLabelKind: null,
      ...(p.data.value.includes(",") ? { precision: "passage", ...quote } : { precision: "section" }),
    };
  } else {
    const s = selector.safeParse(position);
    if (!s.success) return unresolved();
    loc = { format: "snapshot", attachment, selector: s.data, precision: "passage", ...quote };
  }
  return loc;
}
