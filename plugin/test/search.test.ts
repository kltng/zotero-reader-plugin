import { afterEach, expect, it, vi } from "vitest";
import { bytes, deadlineMs, searchOutput, inputs, type SearchInput } from "@zotero-reader-bridge/shared";
import { fixtureP1, glyph } from "./p1-fixture.js";
import { search } from "../src/adapter/search.js";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function setup(text: string) {
  // Native glyph geometry and breaks mirror Bundle 42817–42850 and the P1 read fixture.
  const s = fixtureP1();
  s.viewer.pagesCount = 1;
  s.data.mockResolvedValue({ chars: Array.from(text, (ch, i) => glyph(ch, [i, 0, i + 1, 1])) });
  const run = async (input: SearchInput) =>
    searchOutput.parse(await search(s.host, input, Date.now() + 40000));
  return { ...s, run };
}
it("maps CJK whitespace and unequal case-fold lengths to exact native UTF-16 offsets", async () => {
  const s = setup("İ A\u0085字𠀀 A\u00a0字𠀀");
  const r = await s.run({ query: "a字𠀀" });
  expect(r).toMatchObject({
    complete: true,
    stopReason: "done",
    foundAtLeast: 2,
    scanned: { unit: "page", done: 1, total: 1 },
  });
  expect(r.results.map((h) => h.locator)).toMatchObject([
    { quote: "A\u0085字𠀀", precision: "passage", rects: [[2, 0, 6, 1]] },
    { quote: "A\u00a0字𠀀", precision: "passage", rects: [[7, 0, 11, 1]] },
  ]);
  expect((await s.run({ query: "a字𠀀", ignoreWhitespace: false })).results).toEqual([]);
  expect((await s.run({ query: "a字𠀀", caseSensitive: true })).results).toEqual([]);
  expect((await s.run({ query: "i" })).results).toEqual([]);
  expect((await s.run({ query: "İ" })).results).toHaveLength(1);
  expect(s.dispatch).not.toHaveBeenCalled();
});
it("finds literal non-overlapping matches inside individual blocks with raw snippet context", async () => {
  const s = setup("x".repeat(81) + "aaaaa?." + "y".repeat(90));
  const r = await s.run({ query: "aa" });
  expect(r.results).toHaveLength(2);
  expect(r.results[0]!.snippet).toBe("x".repeat(80) + "aaaaa?." + "y".repeat(75));
  expect((await s.run({ query: "?." })).results).toHaveLength(1);
  s.data.mockResolvedValue({
    chars: [glyph("a", [0, 0, 1, 1], { paragraphBreakAfter: true }), glyph("b")],
  });
  expect((await s.run({ query: "ab" })).results).toEqual([]);
});
it("rejects empty queries, including after Unicode whitespace removal", async () => {
  expect(inputs.search.safeParse({ query: "" }).success).toBe(false);
  const s = setup(" ");
  await expect(s.run({ query: "\u2003\t", ignoreWhitespace: true })).rejects.toMatchObject({
    status: 400,
    code: "INVALID_INPUT",
  });
  expect(s.data).not.toHaveBeenCalled();
});
it("numbers repeated PDF geometry at block precision and stops on the exact limit", async () => {
  const s = setup("");
  s.viewer.pagesCount = 2;
  s.data.mockResolvedValue({ chars: [glyph("A"), glyph("A"), glyph("A", [1, 2, 2, 3])] });
  const out = await s.run({ query: "a", maxResults: 2 });
  expect(out).toMatchObject({
    complete: false,
    foundAtLeast: 2,
    stopReason: "max-results",
    results: [
      { occurrence: 1, locator: { precision: "block" } },
      { occurrence: 2, locator: { precision: "block" } },
    ],
  });
  expect(s.data).toHaveBeenCalledTimes(1);
});
it("distinguishes empty pages, failed units, and full negative coverage", async () => {
  const s = setup("whole");
  expect((await s.run({ query: "whole" })).results[0]!.locator).toMatchObject({ precision: "passage" });
  s.viewer.pagesCount = 3;
  s.data
    .mockResolvedValueOnce({ chars: [] })
    .mockRejectedValueOnce(Error("worker"))
    .mockResolvedValueOnce({ chars: [glyph("whole")] });
  expect(await s.run({ query: "absent" })).toMatchObject({
    foundAtLeast: 0,
    results: [],
    scanned: { done: 3, total: 3 },
    complete: false,
    stopReason: "done",
    failedUnits: [1],
    pagesWithoutText: [0],
  });
});
it("returns deadline coverage, ignores late native results and stops issuing requests", async () => {
  vi.useFakeTimers();
  const s = setup("a");
  s.viewer.pagesCount = 3;
  let finish!: () => void;
  s.data.mockResolvedValueOnce({ chars: [glyph("a")] }).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ chars: [glyph("a")] });
      }),
  );
  expect(deadlineMs("search")).toBe(40000);
  const work = s.run({ query: "a" });
  await vi.advanceTimersByTimeAsync(40000);
  const out = await work;
  expect(out).toMatchObject({
    complete: false,
    stopReason: "deadline",
    foundAtLeast: 1,
    scanned: { done: 1, total: 3 },
  });
  finish();
  await vi.runAllTimersAsync();
  expect(out.results).toHaveLength(1);
  expect(s.data).toHaveBeenCalledTimes(2);
});
it("discards partial hits if the Stage B view is replaced between pages", async () => {
  const s = setup("a");
  s.viewer.pagesCount = 2;
  s.data.mockResolvedValueOnce({ chars: [glyph("a")] }).mockImplementationOnce(async () => {
    s.r._internalReader!._primaryView = {};
    return { chars: [] };
  });
  await expect(s.run({ query: "a" })).rejects.toMatchObject({ code: "READER_CHANGED" });
});

it("uses the matched glyphs' inline rectangles and merges each line separately", async () => {
  const s = setup("");
  s.data.mockResolvedValue({
    chars: [
      glyph("x", [0, 0, 1, 1]),
      glyph("A", [1, 1, 2, 4]),
      glyph("B", [2, 1, 3, 4], { lineBreakAfter: true }),
      glyph("C", [0, 0, 1, 3]),
      glyph("y", [1, 0, 2, 3]),
    ],
  });
  expect((await s.run({ query: "ABC", ignoreWhitespace: true })).results).toMatchObject([
    {
      locator: {
        precision: "passage",
        quote: "AB C",
        rects: [
          [1, 1, 3, 4],
          [0, 0, 1, 3],
        ],
      },
    },
  ]);
});

it("preserves the full raw match span when the locator quote reaches the 200-unit limit", async () => {
  const text = "字" + " ".repeat(250) + "書";
  const s = setup(text);
  expect((await s.run({ query: "字書" })).results).toMatchObject([
    {
      snippet: text,
      locator: { precision: "passage", quote: text.slice(0, 200), rects: [[0, 0, 252, 1]] },
    },
  ]);
});

it("stops a 100-hit search at the UTF-8 response budget without numbering an unreturned duplicate", async () => {
  const s = setup("x".repeat(100));
  s.view._pageLabels = ["字".repeat(5000)];
  const run = () => s.run({ query: "x", maxResults: 100 });
  const out = await run();
  const n = out.results.length;
  expect(n).toBeGreaterThan(0);
  expect(n).toBeLessThan(100);
  expect(out).toMatchObject({
    complete: false,
    stopReason: "size-budget",
    foundAtLeast: n,
    scanned: { done: 0, total: 1 },
  });
  const size = bytes(JSON.stringify(out));
  expect(size).toBeLessThanOrEqual(512 * 1024);
  expect(size + bytes(JSON.stringify(out.results[n - 1]))).toBeGreaterThan(512 * 1024);
  const chars = Array.from({ length: 100 }, (_, i) =>
    glyph("x", i === n ? [0, 0, 1, 1] : [i, 0, i + 1, 1]),
  );
  s.data.mockResolvedValue({ chars });
  const duplicate = await run();
  expect(duplicate.results).toEqual(out.results);
  expect(duplicate.results[0]!.locator?.precision).toBe("passage");
  expect(duplicate.results[0]).not.toHaveProperty("occurrence");
});
it("bounds the raw snippet around a whitespace-insensitive match across a huge gap", async () => {
  const s = setup("");
  const gap = "\u00a0".repeat(512 * 1024);
  s.data.mockResolvedValue({
    chars: [glyph("p".repeat(90)), glyph("字"), glyph(gap), glyph("書"), glyph("s".repeat(90))],
  });
  const out = await s.run({ query: "字書" });
  expect(out.complete).toBe(true);
  expect(out.results).toHaveLength(1);
  expect(out.results[0]!.snippet).toBe("p".repeat(80) + "字" + gap.slice(0, 279));
  expect(out.results[0]!.snippet.length).toBeLessThanOrEqual(400);
});
it("keeps both snippet edges and the quote cap on code point boundaries", async () => {
  const p = "p".repeat(79),
    s = "s".repeat(79);
  const short = setup("𠀀" + p + "字" + s + "𠀀");
  expect((await short.run({ query: "字" })).results[0]!.snippet).toBe(p + "字" + s);
  const matched = "字" + "\u00a0".repeat(198);
  const doc = setup("𠀀" + p + matched + "𠀀" + s + "𠀀");
  const out = await doc.run({ query: "字𠀀" });
  expect(out.results).toMatchObject([{ snippet: p + matched + "𠀀" + s, locator: { quote: matched } }]);
});

it("matches both kana forms and maps repeated hits to the original PDF glyphs", async () => {
  const decomposed = "学 問的て\u3099 あり";
  const composed = "学問的であり";
  const text = decomposed + "/" + composed;
  const s = setup(text);
  for (const query of [composed, "学問的て\u3099あり"]) {
    const out = await s.run({ query });
    expect(out.results).toMatchObject([
      { snippet: text, locator: { precision: "passage", quote: decomposed, rects: [[0, 0, 9, 1]] } },
      { snippet: text, locator: { precision: "passage", quote: composed, rects: [[10, 0, 16, 1]] } },
    ]);
  }
  expect((await s.run({ query: composed, ignoreWhitespace: false })).results).toMatchObject([
    { locator: { quote: composed, rects: [[10, 0, 16, 1]] } },
  ]);
});

it("normalizes before whitespace removal and length-preserving case folding", async () => {
  const s = setup("て \u3099 A\u030a\tで");
  expect((await s.run({ query: "で" })).results).toMatchObject([
    { locator: { quote: "で", rects: [[7, 0, 8, 1]] } },
  ]);
  expect((await s.run({ query: "åて\u3099" })).results).toMatchObject([
    { locator: { quote: "A\u030a\tで", rects: [[4, 0, 8, 1]] } },
  ]);
});

it.each([
  ["ϊ\u0301", "Ϊ\u0301"],
  ["j\u030c", "J\u030c"],
  ["ǰ", "J\u030c"],
  ["J\u030c", "ǰ"],
])("recomposes folded clusters for query %s on raw text %s", async (query, raw) => {
  const s = setup(raw + "!");
  const hit = await s.run({ query });
  expect(hit.results).toMatchObject([
    { locator: { precision: "passage", quote: raw, rects: [[0, 0, raw.length, 1]] } },
  ]);
  expect((await s.run({ query: "!" })).results).toMatchObject([
    { locator: { quote: "!", rects: [[raw.length, 0, raw.length + 1, 1]] } },
  ]);
});

it("applies the length rule after initial NFC when folding dotted I", async () => {
  // NFC first produces İ, whose lowercase form is longer. Folding first would produce i + dot.
  const s = setup("I\u0307");
  expect((await s.run({ query: "i\u0307" })).results).toEqual([]);
  expect((await s.run({ query: "İ" })).results).toMatchObject([
    { locator: { quote: "I\u0307", rects: [[0, 0, 2, 1]] } },
  ]);
});

it("finds a Hangul syllable and quotes all three original conjoining jamo", async () => {
  const s = setup("\u1112\u1161\u11ab \u1100\u1173\u11af");
  expect((await s.run({ query: "한" })).results).toMatchObject([
    { locator: { precision: "passage", quote: "\u1112\u1161\u11ab", rects: [[0, 0, 3, 1]] } },
  ]);
});

it.each([
  ["Xà", [0, 0, 4, 1], "Xa\u0315\u0300"],
  ["\u0315B", [1, 0, 5, 1], "a\u0315\u0300B"],
] as const)("expands a match ending or starting inside a reordered cluster for %s", async (query, rect, quote) => {
  const s = setup("Xa\u0315\u0300B");
  const out = await s.run({ query });
  expect(out.results).toMatchObject([{ locator: { precision: "passage", quote, rects: [rect] } }]);
});
