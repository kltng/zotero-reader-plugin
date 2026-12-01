import {
  BridgeError,
  normalizeCJK,
  type Context,
  type Identity,
  type Located,
  type Row,
} from "@zotero-reader-bridge/shared";

export type Pane = "primary" | "secondary";
export type Rect = [number, number, number, number];
export interface Glyph {
  c: string;
  rect: Rect;
  inlineRect: Rect;
  ignorable?: boolean;
  spaceAfter?: boolean;
  lineBreakAfter?: boolean;
  paragraphBreakAfter?: boolean;
}
export interface PdfViewer {
  currentPageNumber?: number;
  pagesCount?: number;
  _getVisiblePages?(): {
    views: {
      id: number;
      visibleArea: { minX: number; minY: number; maxX: number; maxY: number } | null;
    }[];
  };
  getPageView?(index: number): {
    viewport: { width?: number; height?: number; convertToViewportRectangle(rect: unknown): number[] };
  };
}
export interface View {
  navigate?(location: unknown, options: unknown): void | Promise<void>;
  _sectionRenderers?: { body?: Element; container?: Element; error?: boolean }[];
  getRange?(cfi: string): { toRange(): Range } | null;
  _pageLabelsPromise?: Promise<unknown>;
  initializedPromise?: Promise<unknown>;
  _iframeDocument?: Document;
  _iframeWindow?: {
    innerWidth: number;
    innerHeight: number;
    getSelection?(): Selection | null;
    PDFViewerApplication?: {
      pdfViewer?: PdfViewer;
      pdfDocument?: { getPageData(arg: unknown): Promise<{ chars?: Glyph[] } | undefined> };
    };
  };
  _pageLabels?: string[];
  _selectionRanges?: {
    pageIndex: number;
    text: string;
    collapsed?: boolean;
    position: { rects: Rect[] };
  }[];
  flow?: {
    startCFI: { toString(excludeAssertions: boolean): string } | null;
    startRange?: Range | null;
  };
  pageMapping?: { isPhysical?: boolean; getPageLabel?(range: Range): string | null };
  getCFI?(range: Range): { toString(excludeAssertions: boolean): string } | null;
  toSelector?(range: Range): unknown;
  toDisplayedRange?(selector: unknown): Range | null;
  _getScrollYPercent?(): number;
}
export interface Stats {
  pageIndex?: number;
  pagesCount?: number;
  pageLabel?: string;
  usePhysicalPageNumbers?: boolean;
}
export interface Internal {
  _lastViewPrimary?: boolean;
  _primaryView?: View;
  _secondaryView?: View;
  _primarySDTView?: unknown;
  _secondarySDTView?: unknown;
  _state?: {
    passwordPopup?: unknown;
    primaryReadingModeEnabled?: boolean;
    secondaryReadingModeEnabled?: boolean;
    readingModeLoading?: boolean;
    primaryViewStats?: Stats;
    secondaryViewStats?: Stats;
  };
}
export interface Reader {
  tabID?: string;
  itemID: number;
  _instanceID: string;
  type: Row["format"];
  _internalReader?: Internal;
  _initPromise?: Promise<unknown>;
  _item?: Item;
  _window?: { document: { title: string } };
  _iframeWindow?: object;
}
export interface Item extends Identity {
  id?: number;
  deleted?: boolean;
  parentItemID?: number;
  getField?(field: "title"): string;
  library?: { libraryType: string };
  createdByUserID?: number | null;
  getTabTitle?(): Promise<string>;
  getTags?(): { tag: string }[];
  annotationComment?: string | null;
  annotationColor?: string | null;
  annotationPageLabel?: string | null;
  annotationSortIndex?: string;
  annotationIsExternal?: boolean;
  annotationAuthorName?: string | null;
  dateModified?: string;
  annotationType?: string;
  annotationPosition?: string;
  annotationText?: string | null;
  isFileAttachment?(): boolean;
  isAnnotation?(): boolean;
  getAnnotations?(includeTrashed: false, asIDs: true): number[];
  attachmentReaderType: Row["format"];
  parentKey?: string | false;
  getAttachmentLastPageIndex?(): unknown;
}
export interface Tab {
  id: string;
  type: string;
  title: string;
  data?: { itemID?: number };
}
export interface ReaderHost {
  getMainWindow(): {
    Zotero_Tabs?: { _tabs: Tab[]; selectedID: string; select?(id: string): void };
  } | null;
  Reader: {
    _readers: Reader[];
    open?(id: number, location: undefined, options: object): Promise<Reader | undefined>;
  };
  Users?: { getName(userID: number): string };
  Date?: { sqlToISO8601(date: string): string };
  Utilities?: { Internal: { activate(win: object): void } };
  Items: {
    getByLibraryAndKeyAsync?(library: number, key: string): Promise<Item | false> | false;
    loadDataTypes?(items: Item[], types: string[]): Promise<unknown>;
    getLibraryAndKeyFromID(id: number): Identity | false;
    get?(id: number): Item | false;
    getAsync(id: number | number[]): Promise<Item | Item[] | false>;
  };
}
export function unavailable(internal: string): never {
  throw new BridgeError(409, "CAPABILITY_UNAVAILABLE", { internal });
}
export function cloneInto(data: unknown, owner: object) {
  if (typeof Components === "undefined" || typeof Components?.utils?.cloneInto !== "function")
    return unavailable("Components.utils.cloneInto");
  return Components.utils.cloneInto(data, owner);
}
export function changed(): never {
  throw new BridgeError(409, "READER_CHANGED");
}
export function checkDeadline(deadline: number) {
  if (Date.now() >= deadline) throw new BridgeError(409, "DEADLINE_EXCEEDED");
}
export function dead(e: unknown) {
  return /dead object|dead wrapper/iu.test(String((e as { message?: unknown } | null)?.message ?? ""));
}
export function selection(text: string, located: Located, partial: boolean): Context["selection"] {
  const clipped = text.slice(0, 20000);
  const normalized = normalizeCJK(clipped);
  return {
    status: "current",
    text: clipped,
    ...located,
    partial: partial || text.length > clipped.length,
    ...(normalized !== clipped && { textNormalized: normalized }),
  };
}
export function location({ locator, locatorOmitted }: Located) {
  return { location: locator, ...(locatorOmitted && { locatorOmitted }) };
}
export type Capture = Pick<
  Context,
  "location" | "selection" | "locatorOmitted" | "locationNote" | "scrollYPercent" | "pageCount"
>;
export interface Frame {
  view: View;
  reader: Reader;
  attachment: Identity;
  stats: Stats;
  check(): void;
}
