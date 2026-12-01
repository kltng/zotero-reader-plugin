import {
  safeSlice,
  annotationRow,
  BridgeError,
  bytes,
  emitLocator,
  format,
  type AnnotationsInput,
  type AnnotationsOutput,
} from "@zotero-reader-bridge/shared";
import { beforeDeadline } from "../deadline.js";
import { lookup, storedLocator } from "./annotation.js";
import { boundedTitle, inventory, narrow, same } from "./common.js";
import { checkDeadline, unavailable, type ReaderHost, type Item } from "./native.js";

async function children(host: ReaderHost, ids: number[], deadline: number): Promise<Item[] | null> {
  if (!ids.length) return [];
  checkDeadline(deadline);
  if (typeof host.Items.getAsync !== "function") return unavailable("Items.getAsync");
  if (typeof host.Items.loadDataTypes !== "function") return unavailable("Items.loadDataTypes");
  try {
    const items = await beforeDeadline(host.Items.getAsync(ids), deadline);
    checkDeadline(deadline);
    if (!Array.isArray(items)) return unavailable("Items.getAsync");
    await beforeDeadline(
      host.Items.loadDataTypes(items, ["annotation", "annotationDeferred", "tags"]),
      deadline,
    );
    checkDeadline(deadline);
    return items;
  } catch (e) {
    checkDeadline(deadline);
    if (e instanceof BridgeError) throw e;
    // A single broken record must not hide its siblings on a cold batch load.
    if (ids.length === 1) return null;
    const mid = Math.floor(ids.length / 2);
    const left = await children(host, ids.slice(0, mid), deadline);
    const right = await children(host, ids.slice(mid), deadline);
    if (left === null && right === null) return null;
    return (left ?? []).concat(right ?? []);
  }
}

function documentTarget(host: ReaderHost, target: AnnotationsInput["target"]) {
  if (target?.attachment && !target.tabID && !target.readerInstanceID)
    return {
      attachment: target.attachment,
      tabID: null,
      readerInstanceID: null,
      window: null,
      title: undefined,
    };
  const [candidate] = narrow(inventory(host, target ?? "selected"), target);
  if (!candidate) throw new BridgeError(409, "TARGET_GONE");
  const { attachment, tabID, readerInstanceID, tab, reader } = candidate;
  let title;
  try {
    title = tab?.title ?? reader?._window?.document.title;
  } catch {
    title = null; // A broken UI title goes directly to the attachment’s own field.
  }
  return {
    attachment,
    tabID,
    readerInstanceID,
    window: tab ? ("main" as const) : ("separate" as const),
    title,
  };
}

async function attachmentTitle(host: ReaderHost, att: Item, deadline: number) {
  if (typeof att.getTabTitle !== "function") return unavailable("getTabTitle");
  // getTabTitle reads display fields and synchronously fetches its parent from the cache.
  if (att.parentItemID) {
    if (typeof host.Items.getAsync !== "function") return unavailable("Items.getAsync");
    const parent = await beforeDeadline(host.Items.getAsync(att.parentItemID), deadline);
    checkDeadline(deadline);
    if (parent && !Array.isArray(parent)) {
      if (typeof host.Items.loadDataTypes !== "function") return unavailable("Items.loadDataTypes");
      await beforeDeadline(
        host.Items.loadDataTypes([parent], ["itemData", "childItems", "creators"]),
        deadline,
      );
      checkDeadline(deadline);
    }
  }
  return beforeDeadline(att.getTabTitle(), deadline);
}

async function sourceTitle(
  host: ReaderHost,
  att: Item,
  uiTitle: string | null | undefined,
  deadline: number,
) {
  if (typeof uiTitle === "string") return uiTitle;
  try {
    if (typeof host.Items.loadDataTypes !== "function") return unavailable("Items.loadDataTypes");
    await beforeDeadline(host.Items.loadDataTypes([att], ["itemData"]), deadline);
    checkDeadline(deadline);
    if (uiTitle !== null) {
      const title = await attachmentTitle(host, att, deadline);
      if (typeof title === "string") return title;
    }
  } catch {
    checkDeadline(deadline);
  }
  try {
    const ownTitle = att.getField?.("title");
    return typeof ownTitle === "string" ? ownTitle : "";
  } catch {
    return "";
  }
}

function authorName(host: ReaderHost, item: Item) {
  if (item.annotationAuthorName) return item.annotationAuthorName;
  const user = item.createdByUserID;
  if (!user || item.annotationIsExternal || item.library?.libraryType !== "group") return null;
  if (typeof host.Users?.getName !== "function") return unavailable("Users.getName");
  return host.Users.getName(user) || null;
}

export async function getAnnotations(
  host: ReaderHost,
  input: AnnotationsInput,
  deadline: number,
): Promise<AnnotationsOutput> {
  const capturedAt = new Date().toISOString();
  // Capture plain identity and title before awaiting the DB. No operation view is involved.
  const target = documentTarget(host, input.target);
  const { attachment } = target;
  const att = await lookup(host, attachment, deadline);
  if (!same(att, attachment)) throw new BridgeError(409, "TARGET_MISMATCH");
  if (att.deleted) throw new BridgeError(404, "NOT_FOUND");
  if (typeof att.isFileAttachment !== "function") return unavailable("isFileAttachment");
  if (!att.isFileAttachment())
    throw new BridgeError(400, "INVALID_INPUT", { reason: "file-attachment" });
  if (!("attachmentReaderType" in att)) return unavailable("attachmentReaderType");
  let kind;
  try {
    kind = format.safeParse(att.attachmentReaderType);
  } catch {
    return unavailable("attachmentReaderType");
  }
  if (!kind.success) throw new BridgeError(400, "INVALID_INPUT", { reason: "format" });
  if (input.pageRange && kind.data !== "pdf")
    throw new BridgeError(400, "INVALID_INPUT", { reason: "pdf-only" });
  if (!att.id) return unavailable("item.id");
  if (typeof host.Items.loadDataTypes !== "function") return unavailable("Items.loadDataTypes");
  await beforeDeadline(host.Items.loadDataTypes([att], ["childItems"]), deadline);
  checkDeadline(deadline);
  if (typeof att.getAnnotations !== "function") return unavailable("getAnnotations");
  const ids = [...att.getAnnotations(false, true)];
  let items = await children(host, ids, deadline);
  // With only one ID the initial batch could not be split for a retry.
  if (items === null && ids.length === 1) items = await children(host, ids, deadline);
  checkDeadline(deadline);
  if (items === null) throw new BridgeError(500, "ANNOTATIONS_UNAVAILABLE");
  const title = await sourceTitle(host, att, target.title, deadline);
  checkDeadline(deadline);
  const source = {
    capturedAt,
    tabID: target.tabID,
    readerInstanceID: target.readerInstanceID,
    window: target.window,
    pane: null,
    attachment: { ...attachment, itemID: att.id },
    parentItem: att.parentKey ? { libraryID: att.libraryID, key: att.parentKey } : null,
    format: kind.data,
    ...boundedTitle(title),
  };
  const result: AnnotationsOutput = {
    source,
    annotations: [],
    truncated: false,
    skipped: ids.length - items.length,
  };
  const rows: { item: Item; sortIndex: string }[] = [];
  for (const item of items) {
    checkDeadline(deadline);
    try {
      if (typeof item.isAnnotation !== "function") return unavailable("isAnnotation");
      if (
        !item.isAnnotation() ||
        item.deleted ||
        item.parentItemID !== att.id ||
        item.libraryID !== att.libraryID
      )
        continue;
      if (input.types && !input.types.some((type) => type === item.annotationType)) continue;
      if (input.pageRange) {
        const loc = storedLocator(item, attachment, kind.data);
        if (
          loc.format === "pdf" &&
          (loc.pageIndex < input.pageRange.from || loc.pageIndex > input.pageRange.to)
        )
          continue;
      }
      const sortIndex = item.annotationSortIndex;
      if (typeof sortIndex !== "string") {
        result.skipped++;
        continue;
      }
      rows.push({ item, sortIndex });
    } catch (e) {
      if (e instanceof BridgeError && e.code !== "LOCATOR_UNRESOLVED") throw e;
      result.skipped++;
    }
  }
  rows.sort((a, b) => (a.sortIndex < b.sortIndex ? -1 : a.sortIndex > b.sortIndex ? 1 : 0));
  const limit = input.limit ?? 200;
  result.truncated = rows.length > limit;
  let rowsBytes = 0;
  const maxBytes = 1024 * 1024;
  for (const { item, sortIndex } of rows.slice(0, limit)) {
    checkDeadline(deadline);
    try {
      if (typeof item.getTags !== "function") return unavailable("getTags");
      if (typeof host.Date?.sqlToISO8601 !== "function") return unavailable("Date.sqlToISO8601");
      const loc = storedLocator(item, attachment, kind.data);
      const comment = item.annotationComment ?? "";
      const type = item.annotationType;
      const output = annotationRow.parse({
        key: item.key,
        type,
        text: type === "highlight" || type === "underline" ? (item.annotationText ?? null) : null,
        comment: safeSlice(comment, 0, 4000),
        ...(comment.length > 4000 && { commentTruncated: true }),
        color: item.annotationColor ?? null,
        pageLabel: item.annotationPageLabel ?? null,
        sortIndex,
        tags: item.getTags().map((t) => t.tag),
        isExternal: item.annotationIsExternal,
        authorName: authorName(host, item),
        dateModified: item.dateModified && host.Date.sqlToISO8601(item.dateModified),
        ...emitLocator(loc),
      });
      const cost = bytes(JSON.stringify(output)) + Number(result.annotations.length > 0);
      if (bytes(JSON.stringify({ ...result, annotations: [] })) + rowsBytes + cost > maxBytes) {
        result.truncated = true;
        break;
      }
      result.annotations.push(output);
      rowsBytes += cost;
    } catch (e) {
      if (e instanceof BridgeError && e.code !== "LOCATOR_UNRESOLVED") throw e;
      result.skipped++;
    }
  }
  // Later skipped records can increase the number of digits in the envelope.
  if (bytes(JSON.stringify(result)) > maxBytes) {
    result.annotations.pop();
    result.truncated = true;
  }
  checkDeadline(deadline);
  return result;
}
