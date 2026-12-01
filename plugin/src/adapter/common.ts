import {
  safeSlice,
  BridgeError,
  format,
  identity,
  type Context,
  type Identity,
  type Row,
  type Target,
} from "@zotero-reader-bridge/shared";
import { beforeDeadline } from "../deadline.js";
import { pdf } from "./pdf.js";
import { epub } from "./epub.js";
import { snapshot } from "./snapshot.js";
import {
  changed,
  checkDeadline,
  dead,
  unavailable,
  type Frame,
  type Internal,
  type Pane,
  type Reader,
  type ReaderHost,
  type Tab,
} from "./native.js";

interface Candidate {
  tabID: string | null;
  readerInstanceID: string | null;
  attachment: Identity;
  itemID: number;
  selected: boolean;
  tab?: Tab | undefined;
  reader?: Reader | undefined;
}
const readerTab = (t: Tab) => ["reader", "reader-loading", "reader-unloaded"].includes(t.type);
export function inventory(host: ReaderHost, requested?: Target | "selected") {
  if (!host.getMainWindow) return unavailable("getMainWindow");
  const win = host.getMainWindow();
  const tabs = win?.Zotero_Tabs;
  if (win && !Array.isArray(tabs?._tabs)) return unavailable("Zotero_Tabs._tabs");
  const readers = host.Reader?._readers;
  if (!Array.isArray(readers)) return unavailable("Reader._readers");
  const selectedTabID = tabs?.selectedID ?? null;
  let selectedReaderTab = false;
  const candidates: Candidate[] = [];
  function add(tab?: Tab, reader?: Reader) {
    // A named reader and the selected tab can be identified before reading attachment metadata.
    if (requested === "selected" && (!tab || tab.id !== selectedTabID)) return;
    if (requested && requested !== "selected" && (requested.tabID || requested.readerInstanceID)) {
      const namedTab = requested.tabID && tab?.id === requested.tabID;
      const namedReader =
        requested.readerInstanceID && reader?._instanceID === requested.readerInstanceID;
      if (!namedTab && !namedReader) return;
    }
    let itemID: number | undefined;
    let attachment: Identity;
    if (typeof host.Items?.getLibraryAndKeyFromID !== "function")
      return unavailable("Items.getLibraryAndKeyFromID");
    try {
      itemID = tab?.data?.itemID ?? reader?.itemID;
      if (!itemID) return;
      const id = host.Items.getLibraryAndKeyFromID(itemID);
      if (!id) return;
      const parsed = identity.safeParse({ libraryID: id.libraryID, key: id.key });
      if (!parsed.success) return;
      attachment = parsed.data;
    } catch {
      return; // A surviving UI row can outlive access to its attachment.
    }
    candidates.push({
      tab,
      reader,
      itemID,
      attachment,
      tabID: tab?.id ?? null,
      readerInstanceID: reader?._instanceID ?? null,
      selected: !!tab && tab.id === selectedTabID,
    });
  }
  for (const tab of tabs?._tabs ?? []) {
    if (!readerTab(tab)) continue;
    if (tab.id === selectedTabID) selectedReaderTab = true;
    add(
      tab,
      readers.find((r) => r.tabID === tab.id),
    );
  }
  for (const reader of readers) if (!reader.tabID) add(undefined, reader);
  if (requested === "selected" && selectedReaderTab && !candidates.length)
    throw new BridgeError(409, "TARGET_GONE");
  return candidates;
}
export const same = (a: Identity, b: Identity) => a.libraryID === b.libraryID && a.key === b.key;
export function narrow(candidates: Candidate[], target?: Target) {
  if (!target) {
    const active = candidates.find((c) => c.selected);
    if (!active) throw new BridgeError(400, "NO_ACTIVE_READER");
    return [active];
  }
  const tab = candidates.find((c) => c.tabID === target.tabID);
  const instance = candidates.find((c) => c.readerInstanceID === target.readerInstanceID);
  const conflicts = new Set<string>();
  if (tab && instance && tab !== instance) {
    conflicts.add("tabID");
    conflicts.add("readerInstanceID");
  }
  for (const [name, c] of [
    ["tabID", tab],
    ["readerInstanceID", instance],
  ] as const) {
    if (c && target.attachment && !same(target.attachment, c.attachment)) {
      conflicts.add(name);
      conflicts.add("attachment");
    }
  }
  if (conflicts.size) throw new BridgeError(409, "TARGET_MISMATCH", { fields: [...conflicts] });
  if ((target.tabID && !tab) || (target.readerInstanceID && !instance))
    throw new BridgeError(409, "TARGET_GONE");
  if (tab || instance) return [tab ?? instance!];
  const matching = candidates.filter((c) => target.attachment && same(c.attachment, target.attachment));
  const active = matching.find((c) => c.selected);
  if (!matching.length) throw new BridgeError(409, "NOT_OPEN");
  return active ? [active] : matching;
}
function readingMode(ir: Internal | undefined, pane: Pane) {
  return !!(
    ir?._state?.readingModeLoading ||
    ir?._state?.[`${pane}ReadingModeEnabled`] ||
    ir?.[`_${pane}SDTView`]
  );
}
function activePane(ir: Internal | undefined): Pane {
  if (ir && typeof ir._lastViewPrimary !== "boolean") return unavailable("_lastViewPrimary");
  return ir?._lastViewPrimary === false ? "secondary" : "primary";
}
export function bind(host: ReaderHost, c: Candidate, deadline: number, primary: boolean) {
  const r = c.reader;
  const pane = primary ? "primary" : activePane(r?._internalReader);
  const view = r?._internalReader?.[`_${pane}View`];
  const mode = readingMode(r?._internalReader, pane);
  function checkIdentity() {
    if (!r) {
      if (primary && c.tabID && host.Reader._readers.some((reader) => reader.tabID === c.tabID))
        changed();
      return;
    }
    const ir = r._internalReader;
    if (
      !host.Reader._readers.includes(r) ||
      c.readerInstanceID !== r._instanceID ||
      c.itemID !== r.itemID ||
      (!primary && activePane(ir) !== pane) ||
      ir?.[`_${pane}View`] !== view ||
      readingMode(ir, pane) !== mode
    )
      changed();
  }
  function check() {
    checkDeadline(deadline);
    checkIdentity();
  }
  return { c, pane, view, mode, check, checkIdentity };
}
export type Binding = ReturnType<typeof bind>;
function present(host: ReaderHost, c: Candidate) {
  return c.tabID
    ? !!host.getMainWindow()?.Zotero_Tabs?._tabs.some((t) => t.id === c.tabID && readerTab(t))
    : !!c.reader && host.Reader._readers.includes(c.reader);
}
export async function probe(pin: Binding, acquiring = false): Promise<Row["state"]> {
  const { c, view } = pin;
  const initialized = c.reader?._initPromise?.then(
    () => true,
    () => false,
  );
  if (c.tab?.type === "reader-unloaded") return "unloaded";
  if (!view || !initialized) return "loading";
  if (!view.initializedPromise?.then) return unavailable("initializedPromise");
  const ready = await Promise.race([
    Promise.all([initialized, view.initializedPromise]).then(
      ([ready]) => ready,
      () => false,
    ),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 0)),
  ]);
  if (ready || !acquiring) pin.check();
  return ready ? "ready" : "loading";
}
function saved(format: Row["format"], value: unknown): Row["lastSavedLocation"] {
  if (format === "pdf" && typeof value === "number" && Number.isInteger(value) && value >= 0)
    return { kind: "pdf-pageIndex", pageIndex: value };
  if (format === "epub" && typeof value === "string" && value && value !== "_start") {
    return { kind: "epub-cfi", cfi: value.startsWith("epubcfi(") ? value : `epubcfi(${value})` };
  }
  if (format === "snapshot" && typeof value === "number" && Number.isFinite(value))
    return { kind: "snapshot-scrollYPercent", value };
  return null;
}
export function boundedTitle(title: string) {
  return title.length > 1000
    ? {
        title: safeSlice(title, 0, 1000),
        titleTruncated: true as const,
      }
    : { title };
}
async function metadata(
  host: ReaderHost,
  c: Candidate,
  deadline: number,
  check: () => void,
  listing: boolean,
): Promise<Row> {
  checkDeadline(deadline);
  let item;
  let failed = false;
  try {
    if (typeof host.Items?.getAsync !== "function") return unavailable("Items.getAsync");
    item = await beforeDeadline(host.Items.getAsync(c.itemID), deadline);
    if (Array.isArray(item)) return unavailable("Items.getAsync");
  } catch (e) {
    check();
    if (e instanceof BridgeError) throw e;
    if (!listing && c.reader) throw e;
    try {
      // Objects:96–136. get() reads the in-memory item cache and can throw on a cache miss.
      item = c.reader?._item || host.Items.get?.(c.itemID);
    } catch {
      item = undefined;
    }
    if (!item && !c.reader) throw new BridgeError(409, "TARGET_GONE");
    if (!item) throw e;
    failed = true;
  }
  check();
  if (!item || !same(item, c.attachment)) throw new BridgeError(409, "TARGET_GONE");
  if (!("attachmentReaderType" in item)) return unavailable("attachmentReaderType");
  let kind;
  try {
    kind = format.safeParse(item.attachmentReaderType);
  } catch {
    return unavailable("attachmentReaderType");
  }
  if (!kind.success) throw new BridgeError(409, "TARGET_GONE");
  const row: Row = {
    tabID: c.tabID,
    readerInstanceID: c.readerInstanceID,
    window: c.tab ? "main" : "separate",
    selected: c.selected,
    state: failed ? "unloaded" : "loading",
    format: kind.data,
    title: "",
    attachment: { ...c.attachment, itemID: c.itemID },
    parentItem: null,
    lastSavedLocation: null,
    lastSavedLocationScope: "attachment",
  };
  try {
    Object.assign(row, boundedTitle(c.tab?.title ?? c.reader?._window?.document.title ?? ""));
    if (item.parentKey) row.parentItem = { libraryID: item.libraryID, key: item.parentKey };
    if (!item.getAttachmentLastPageIndex) return unavailable("getAttachmentLastPageIndex");
    row.lastSavedLocation = saved(row.format, item.getAttachmentLastPageIndex());
  } catch (e) {
    if (!listing) throw e;
    row.state = "unloaded";
  }
  return row;
}

function failedRow(c: Candidate): Row | null {
  let kind;
  try {
    kind = format.safeParse(c.reader?.type);
  } catch {
    return null;
  }
  if (!kind.success) return null;
  let title = "";
  try {
    title = c.tab?.title ?? c.reader?._window?.document.title ?? "";
  } catch {
    /* stale title */
  }
  return {
    tabID: c.tabID,
    readerInstanceID: c.readerInstanceID,
    window: c.tab ? "main" : "separate",
    selected: c.selected,
    state: "unloaded",
    format: kind.data,
    ...boundedTitle(title),
    attachment: { ...c.attachment, itemID: c.itemID },
    parentItem: null,
    lastSavedLocation: null,
    lastSavedLocationScope: "attachment",
  };
}
function stateAfterPinFailure(host: ReaderHost, c: Candidate): Row["state"] {
  const live = host.Reader._readers.some((reader) =>
    c.tabID ? reader.tabID === c.tabID : reader === c.reader,
  );
  return live ? "loading" : "unloaded";
}
export async function list(host: ReaderHost, deadline: number) {
  const capturedAt = new Date().toISOString();
  const candidates = inventory(host);
  const results = await Promise.all(
    candidates.map(async (c) => {
      let pin: Binding | undefined;
      try {
        pin = bind(host, c, deadline, true);
      } catch {
        // Still collect row metadata when the native view is being replaced.
      }
      let row: Row | null;
      try {
        row = await metadata(host, c, deadline, () => checkDeadline(deadline), true);
      } catch (e) {
        checkDeadline(deadline);
        if (e instanceof BridgeError && e.code === "CAPABILITY_UNAVAILABLE") throw e;
        if (!present(host, c) || (e instanceof BridgeError && e.code === "TARGET_GONE")) return null;
        row = failedRow(c);
      }
      if (!row) return null;
      if (!pin) {
        row.state = stateAfterPinFailure(host, c);
      } else if (row.state !== "unloaded") {
        try {
          pin.check();
          row.state = await probe(pin);
          pin.check();
        } catch (e) {
          checkDeadline(deadline);
          row.state =
            e instanceof BridgeError && e.code === "CAPABILITY_UNAVAILABLE"
              ? "unloaded"
              : stateAfterPinFailure(host, c);
        }
      }
      return { row, pin, c };
    }),
  );
  checkDeadline(deadline);
  const tabs: Row[] = [];
  for (const entry of results) {
    if (!entry || !present(host, entry.c)) continue;
    try {
      entry.pin?.check();
    } catch {
      checkDeadline(deadline);
      entry.row.state = stateAfterPinFailure(host, entry.c);
    }
    tabs.push(entry.row);
  }
  return {
    capturedAt,
    selectedTabID: tabs.find((row) => row.selected)?.tabID ?? null,
    tabs,
  };
}
export async function resolveReader(
  host: ReaderHost,
  target: Target | undefined,
  deadline: number,
  acquiring = false,
) {
  const pins = narrow(inventory(host, target ?? "selected"), target).map((c) =>
    bind(host, c, deadline, false),
  );
  const states = await Promise.all(pins.map((pin) => probe(pin, acquiring)));
  checkDeadline(deadline);
  for (const [i, pin] of pins.entries()) if (!acquiring || states[i] === "ready") pin.check();
  const ready = pins.filter((_, i) => states[i] === "ready");
  const pin = pins.length === 1 ? pins[0]! : ready.length === 1 ? ready[0]! : null;
  if (!pin)
    throw new BridgeError(409, "AMBIGUOUS_TARGET", {
      candidates: pins.map(({ c }, i) => ({
        tabID: c.tabID,
        readerInstanceID: c.readerInstanceID,
        state: states[i],
      })),
    });
  return { pin, state: states[pins.indexOf(pin)]! };
}
export async function describe(
  host: ReaderHost,
  pin: Binding,
  state: Row["state"],
  deadline: number,
  capturedAt: string,
) {
  const { c, pane, check } = pin;
  const row = await metadata(host, c, deadline, check, false);
  check();
  if (!present(host, c)) throw new BridgeError(409, "TARGET_GONE");
  const { tabID, readerInstanceID, window, attachment, parentItem, format, title, lastSavedLocation } =
    row;
  return {
    source: {
      tabID,
      readerInstanceID,
      window,
      attachment,
      parentItem,
      format,
      title,
      ...(row.titleTruncated && { titleTruncated: row.titleTruncated }),
      capturedAt,
      pane: state === "ready" ? pane : null,
    },
    lastSavedLocation,
  };
}

export function readerFrame({ c, view, pane, check }: Binding): Frame {
  if (!c.reader || !view) throw new BridgeError(409, "NOT_LOADED");
  return {
    reader: c.reader,
    view,
    attachment: c.attachment,
    stats: c.reader._internalReader?._state?.[`${pane}ViewStats`] ?? {},
    check,
  };
}
export async function capture(frame: Frame, format: Row["format"], mode: boolean) {
  let content;
  if (format === "pdf") content = pdf(frame, mode);
  else if (mode)
    content = {
      location: null,
      locationNote: "reading-mode",
      selection: { status: "unavailable", reason: "reading-mode" } as const,
    };
  else if (format === "epub") content = epub(frame);
  else content = await snapshot(frame);
  return content;
}

export async function getContext(
  host: ReaderHost,
  target: Target | undefined,
  deadline: number,
): Promise<Context> {
  try {
    const capturedAt = new Date().toISOString();
    const { pin, state } = await resolveReader(host, target, deadline);
    const { c, pane, view, mode, check } = pin;
    const { source, lastSavedLocation } = await describe(host, pin, state, deadline, capturedAt);
    check();
    if (state !== "ready" || !c.reader || !view)
      return {
        source,
        state,
        lastSavedLocation,
        location: null,
        view: { readingMode: null, splitView: null, pane: null },
        selection: { status: "unavailable", reason: "not-ready" },
      };
    const ir = c.reader._internalReader;
    const content = await capture(readerFrame(pin), source.format, mode);
    check();
    return {
      source,
      state,
      lastSavedLocation,
      view: { readingMode: mode, splitView: !!ir?._secondaryView, pane },
      ...content,
    };
  } catch (e) {
    if (dead(e)) changed();
    throw e;
  }
}
