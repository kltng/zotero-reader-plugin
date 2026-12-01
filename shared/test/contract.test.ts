import { describe, expect, it } from "vitest";
import {
  bytes,
  emitLocator,
  fileToken,
  safeSlice,
  inputs,
  locator,
  normalizeCJK,
  type Locator,
} from "../src/index.js";
describe("§5.7 normalizeCJK", () => {
  it.each([
    ["天 地 玄 黃 宇 宙 洪 荒", "天地玄黃宇宙洪荒"],
    ["日 月 盈 昃 ,辰宿列張", "日月盈昃,辰宿列張"],
    ["此頁不含 JavaScript。", "此頁不含 JavaScript。"],
    ["可用 Zotero 查找", "可用 Zotero 查找"],
    ["寒來23 ? 暑往", "寒來23 ? 暑往"],
    ["字 𠀀 字", "字𠀀字"],
    ["第一段\n\n第二段", "第一段\n\n第二段"],
    ["学 問的て\u3099 あり", "学問的であり"],
    ["字\u0301\u0315 字\u0301 )", "字\u0301\u0315字\u0301)"],
    ["A\u302A 字", "A\u302A 字"],
    ["字 \u0301字", "字 \u0301字"],
    ["한\u0301 글", "한\u0301 글"],
    ["\u1112\u1161\u11ab \u1100\u1173\u11af", "한 글"],
    ["Ａ\u0301 Ｂ", "Ａ\u0301 Ｂ"],
    ["한국 어", "한국 어"],
    ["ｱ ｲ", "ｱｲ"],
    ["Ａ Ｂ", "Ａ Ｂ"],
    ["字　字", "字　字"],
    ["字 \t 字 )", "字字)"],
    ["字 〮 ﾡ １", "字 〮 ﾡ １"],
  ])("%s", (raw, expected) => expect(normalizeCJK(raw)).toBe(expected));
});
const attachment = { libraryID: 1, key: "K" };
const pdf = {
  attachment,
  format: "pdf",
  precision: "passage",
  pageIndex: 0,
  pageLabel: "i",
  rects: [[0, 0, 1, 1]],
} as const;
it.each([
  { rects: [] },
  { rects: [[1, 0, 0, 2]] },
  { rects: [[0, 0, 1, Infinity]] },
  { rects: undefined },
  { precision: "page" },
  { precision: "page", rects: undefined, nextPageRects: [[0, 0, 1, 1]] },
  { nextPageRects: [] },
  { rects: Array(65).fill([0, 0, 1, 1]) },
  { pageIndex: -1 },
  { quote: "𠀀".repeat(101) },
  { pageLabel: "漢".repeat(6000) },
])("rejects invalid PDF locator %#", (patch) =>
  expect(locator.safeParse({ ...pdf, ...patch }).success).toBe(false),
);
it("rechecks size after dropping the label and preserves passage geometry", () => {
  const value = { ...locator.parse(pdf), pageLabel: "大".repeat(6000) };
  expect(emitLocator(value)).toMatchObject({
    locator: { precision: "passage", pageLabel: null, rects: pdf.rects },
  });
});
it("allows exactly 16 KiB and omits an unbounded identity", () => {
  const base = locator.parse({ ...pdf, pageLabel: "" });
  if (base.format !== "pdf") throw new Error("Expected PDF");
  const label = "x".repeat(16384 - bytes(JSON.stringify(base)));
  expect(emitLocator({ ...base, pageLabel: label })).toMatchObject({ locator: { pageLabel: label } });
  expect(emitLocator({ ...base, attachment: { ...attachment, key: label + "x".repeat(200) } })).toEqual({
    locator: null,
    locatorOmitted: "too-large",
  });
});
it("rejects reversed snapshot positions and a point CFI advertised as passage", () => {
  expect(
    locator.safeParse({
      format: "snapshot",
      attachment,
      precision: "passage",
      selector: { type: "TextPositionSelector", start: 2, end: 1 },
    }).success,
  ).toBe(false);
  expect(
    locator.safeParse({
      format: "epub",
      attachment,
      precision: "passage",
      cfi: "epubcfi(/6/2!/4/1:0)",
      sectionIndex: 0,
      pageLabel: null,
      pageLabelKind: null,
    }).success,
  ).toBe(false);
});
it("bounds EPUB section replacements and preserves their lower precision", () => {
  const native: Locator = {
    format: "epub",
    attachment,
    precision: "section",
    cfi: "epubcfi(" + "x".repeat(18000) + ")",
    sectionIndex: 0,
    pageLabel: null,
    pageLabelKind: null,
  };
  const short = { ...native, cfi: "epubcfi(/6/2!/4/1:0)" };
  expect(emitLocator(native, () => short)).toEqual({ locator: short });
  expect(emitLocator(native, () => native).locatorOmitted).toBe("too-large");
});
it("requires target identity and strict object inputs", () => {
  for (const arg of [{ target: {} }, { target: { libraryID: 1 } }, { ignored: true }, []])
    expect(inputs.get_context.safeParse(arg).success).toBe(false);
});
it("accepts exactly one optional LF in the token file", () => {
  const key = "a".repeat(64);
  expect(fileToken(key + "\n")).toBe(key);
  for (const value of [key + "\n\n", key + "\r\n", key.toUpperCase(), " " + key, "\ufeff" + key])
    expect(fileToken(value)).toBeNull();
});

it("enforces search and annotation input bounds and native dispatch reasons", async () => {
  const { errorEnvelope } = await import("../src/index.js");
  for (const input of [
    { query: "x".repeat(201) },
    { query: "x", maxResults: 101 },
    { query: "x", maxResults: 0 },
    { query: "x", extra: true },
  ])
    expect(inputs.search.safeParse(input).success).toBe(false);
  for (const input of [
    { pageRange: { from: 2, to: 1 } },
    { limit: 501 },
    { types: ["invalid"] },
    { limit: 0 },
  ])
    expect(inputs.get_annotations.safeParse(input).success).toBe(false);
  for (const reason of ["not-laid-out", "native-error", "unknown"]) {
    const value = { error: { code: "NOT_DISPATCHED", message: "NOT_DISPATCHED", details: { reason } } };
    expect(errorEnvelope.safeParse(value).success).toBe(reason !== "unknown");
  }
});

it("trims split surrogate pairs inward at either edge and preserves complete pairs", () => {
  const text = "x𠀀A𠀁y";
  expect(safeSlice(text, 2, 5)).toBe("A");
  expect(safeSlice(text, 1, 5)).toBe("𠀀A");
  expect(safeSlice(text, 2, 6)).toBe("A𠀁");
  expect(safeSlice(text, 2, 2)).toBe("");
  expect(safeSlice(text, -80, 400)).toBe(text);
});
