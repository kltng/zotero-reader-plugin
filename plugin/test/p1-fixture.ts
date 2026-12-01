import { vi } from "vitest";
import { type NavigateInput, type ReadInput } from "@zotero-reader-bridge/shared";
import { fixture, attachment } from "./readers.js";
import { navigate } from "../src/adapter/navigate.js";
import { read } from "../src/adapter/read.js";
import type { Glyph, Reader, Rect } from "../src/adapter/native.js";

// Bundle 42817–42850 consumes c, inlineRect, ignorable and the three trailing break flags.
export function glyph(c: string, rect: Rect = [0, 0, 1, 1], flags: Partial<Glyph> = {}): Glyph {
  return { c, rect, inlineRect: rect, ...flags };
}
export function fixtureP1() {
  const f = fixture();
  const r = f.add("a"),
    view = r._internalReader!._primaryView!;
  f.tabs.selectedID = "a";
  const att = f.items.get(1)!;
  att.id = 1;
  att.isFileAttachment = () => true;
  f.host.Items.getByLibraryAndKeyAsync = async (libraryID, key) =>
    [...f.items.values()].find((i) => i.libraryID === libraryID && i.key === key) ?? false;
  const win = f.host.getMainWindow()!;
  const select = vi.fn((id: string) => {
    f.tabs.selectedID = id;
  });
  Object.assign(f.tabs, { select });
  f.host.getMainWindow = () => win;
  const activate = vi.fn();
  f.host.Utilities = { Internal: { activate } };
  const dispatch = vi.fn();
  view.navigate = dispatch;
  const clone = vi.fn((data: unknown, _realm: object) => structuredClone(data));
  vi.stubGlobal("Components", { utils: { cloneInto: clone } });
  // Probe 2 getPageData_current; Viewer 331–341,14405,15495; PDF viewport 1329.
  const app = view._iframeWindow!.PDFViewerApplication!;
  const viewer = app.pdfViewer!;
  viewer.pagesCount = 3;
  const visible = vi.fn(() => ({
    views: [
      { id: 1, visibleArea: null as { minX: number; minY: number; maxX: number; maxY: number } | null },
    ],
  }));
  viewer._getVisiblePages = visible;
  viewer.getPageView = () => ({
    viewport: { width: 800, height: 600, convertToViewportRectangle: (v) => v as Rect },
  });
  const data = vi.fn(
    async (_arg: unknown): Promise<{ chars?: Glyph[] } | undefined> => ({ chars: [glyph("example")] }),
  );
  app.pdfDocument = { getPageData: data };
  view._pageLabelsPromise = Promise.resolve();
  const nav = (to: NavigateInput["to"], options: Omit<NavigateInput, "to"> = {}, ms = 3000) =>
    navigate(f.host, { to, ...options }, Date.now() + ms);
  const run = (input: ReadInput) => read(f.host, input, Date.now() + 5000);
  const replace = (): Reader => {
    const next = { ...r, _instanceID: "reloaded", _initPromise: Promise.resolve() };
    f.readers.splice(0, 1, next);
    f.tabs._tabs[0]!.type = "reader";
    return next;
  };
  return {
    ...f,
    r,
    view,
    viewer,
    att,
    data,
    visible,
    activate,
    select,
    dispatch,
    clone,
    nav,
    run,
    replace,
  };
}
export const pageTo = { kind: "page", attachment, pageIndex: 0 } as const;
