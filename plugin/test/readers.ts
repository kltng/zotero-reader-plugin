import { getContext, list } from "../src/adapter/common.js";
import type { Item, Reader, ReaderHost, Tab, View } from "../src/adapter/native.js";
import type { Target } from "@zotero-reader-bridge/shared";

// Host 65–75, 1973–1980, 2228–2246, 2276, 2682; Tabs 988–1000.
// Item and per-view data mirror probe1.perReader[].item,viewStats,pdf.selectionRanges.
export const attachment = { libraryID: 1, key: "A" };
export const pending = () => new Promise<void>(() => {});
export function pdfView(): View {
  return {
    initializedPromise: Promise.resolve(),
    _pageLabels: ["i", "ii", "iii", "iv"],
    _iframeWindow: {
      innerHeight: 800,
      innerWidth: 600,
      PDFViewerApplication: { pdfViewer: { currentPageNumber: 4, pagesCount: 680 } },
    },
    _selectionRanges: [
      { pageIndex: 3, text: "字 字", position: { rects: [[40.5, 144.6, 188.8, 154.1]] } },
    ],
  };
}
export function fixture() {
  const tabs: { _tabs: Tab[]; selectedID: string } = { _tabs: [], selectedID: "library" };
  const readers: Reader[] = [];
  const items = new Map<number, Item>();
  const host: ReaderHost = {
    getMainWindow: () => ({ Zotero_Tabs: tabs }),
    Reader: { _readers: readers },
    Items: {
      getLibraryAndKeyFromID: (id) => items.get(id) ?? false,
      getAsync: async (id) =>
        Array.isArray(id) ? id.flatMap((i) => items.get(i) ?? []) : (items.get(id) ?? false),
    },
  };
  function add(id: string, itemID = 1, window = false, view = pdfView()) {
    const item = items.get(itemID) ?? {
      ...attachment,
      libraryID: itemID,
      attachmentReaderType: "pdf",
      parentKey: "parent",
      getAttachmentLastPageIndex: () => 3,
    };
    items.set(itemID, item);
    const reader: Reader = {
      itemID,
      type: item.attachmentReaderType,
      ...(!window && { tabID: id }),
      _instanceID: "instance-" + id,
      _initPromise: Promise.resolve(),
      _internalReader: {
        _lastViewPrimary: true,
        _primaryView: view,
        _state: { primaryViewStats: { pageIndex: 1, pagesCount: 680 } },
      },
      _window: { document: { title: "window " + id } },
      _iframeWindow: {},
    };
    if (!window) tabs._tabs.push({ id, type: "reader", title: "tab " + id, data: { itemID } });
    readers.push(reader);
    return reader;
  }
  return {
    host,
    tabs,
    readers,
    items,
    add,
    list: () => list(host, Date.now() + 15000),
    context: (target?: Target) => getContext(host, target, Date.now() + 15000),
  };
}
