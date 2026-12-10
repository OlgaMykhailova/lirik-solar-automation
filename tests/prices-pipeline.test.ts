// Асортимент, склад, зіставлення, рішення, звіт. Дані синтетичні (репозиторій публічний).
import { describe, expect, it } from "vitest";
import { AiClient, type ResponsesApi } from "../src/prices/ai.js";
import {
  applyWrites,
  colIndex,
  colLetter,
  computeMinPlus,
  formulaColumns,
  parseLayout,
  parseRows,
  planSupplierWrites,
  type SheetData,
  toValueRanges,
} from "../src/prices/assortment.js";
import { decide } from "../src/prices/decide.js";
import type { Cell, RawGrid } from "../src/prices/google.js";
import { cacheKey, codeTokens, exactMatch, buildCodeIndex, matchAll, MemoryMatchStore, NONE, normCode, type Product } from "../src/prices/matching.js";
import { buildReport } from "../src/prices/report.js";
import { pricesByArticle } from "../src/prices/run.js";
import { planSetup } from "../src/prices/setup.js";
import type { Offer } from "../src/prices/types.js";
import { parseWarehouse } from "../src/prices/warehouse.js";

// Шапка як у таблиці: A Виробник, B Назва, C Арт, E:G Сайт (грн/Є/$), M Маржа %, N MIN+%, O min, P max,
// R:S Solar Verse, U:V Helius, X:Y порожній блок у формулі, AA:AB ще один порожній блок.
function header(): [Cell[], Cell[]] {
  const h1: Cell[] = Array(28).fill("");
  const h2: Cell[] = Array(28).fill("");
  Object.assign(h1, { 0: "Виробник", 1: "Назва на сайті", 2: "Арт", 4: "Сайт", 12: "Маржа", 14: "Діапазон", 17: "Solar Verse", 20: "Helius" });
  Object.assign(h2, { 4: "грн", 5: "Є", 6: "$", 12: "%", 13: "MIN+%", 14: "min", 15: "max", 17: "без ПДВ", 18: "з ПДВ, $", 20: "без ПДВ", 21: "з ПДВ, $" });
  Object.assign(h2, { 23: "без ПДВ", 24: "з ПДВ", 26: "без ПДВ", 27: "з ПДВ" });
  return [h1, h2];
}
const MIN_FORMULA = "= MIN(R3; S3; U3; V3; X3; Y3; AA3; AB3)";

function row(maker: string, name: string, art: string, usd: number, margin: number, prices: Record<number, Cell> = {}): Cell[] {
  const r: Cell[] = Array(28).fill("");
  Object.assign(r, { 0: maker, 1: name, 2: art, 6: usd, 12: margin }, prices);
  return r;
}

function sheet(): SheetData {
  const [h1, h2] = header();
  const grid: RawGrid = [
    h1,
    h2,
    row("Acme", "Інвертор Acme AX-5000-H (5 кВт)", "00001", 600, 20, { 17: 500, 18: 600, 20: 480 }),
    row("Acme", "Інвертор Acme AX-8000-H (8 кВт)", "00002", 900, 10, { 20: 800 }),
    [],
    row("Volta", "Акумулятор Volta VB-51100 (51,2В 100Аг)", "00003", 700, 15),
  ];
  const layout = parseLayout("Інвертори", h1, h2, MIN_FORMULA)!;
  return { layout, rows: parseRows(layout, grid), grid };
}

describe("assortment", () => {
  it("літери колонок ↔ індекси", () => {
    expect(colLetter(0)).toBe("A");
    expect(colLetter(27)).toBe("AB");
    expect(colIndex("AB")).toBe(27);
    expect(colIndex(colLetter(104))).toBe(104);
    expect(formulaColumns(MIN_FORMULA)).toEqual([17, 18, 20, 21, 23, 24, 26, 27]);
  });

  it("розмітка за текстом заголовків", () => {
    const { layout } = sheet();
    expect(layout).toMatchObject({ maker: 0, name: 1, article: 2, usd: 6, margin: 12, minPlus: 13, min: 14, max: 15, auto: -1 });
    expect(layout.blocks).toEqual({ solarverse: { noVat: 17, vat: 18 }, helius: { noVat: 20, vat: 21 } });
    expect(layout.emptyBlocks).toEqual([23, 26]);
  });

  it("аркуш без MIN+% (комплекти, послуги) — не категорія", () => {
    expect(parseLayout("Послуги", ["Тип", "ПОСЛУГА", "Арт"], ["", "", ""])).toBeNull();
  });

  it("рядки товарів — лише з артикулом і назвою", () => {
    const rows = sheet().rows;
    expect(rows.map((r) => [r.article, r.row])).toEqual([
      ["00001", 2],
      ["00002", 3],
      ["00003", 5],
    ]);
    expect(rows[0]).toMatchObject({ maker: "Acme", usd: 600, margin: 20 });
  });

  it("MIN+% як формула таблиці: ROUND(min × (1 + маржа/100)), без мінімуму — порожньо", () => {
    const s = sheet();
    expect(computeMinPlus(s.layout, { ...s.rows[1]!, cells: row("A", "B", "9", 0, 15, { 20: 750 }), margin: 15 })).toBe(863); // 862.5 → 863, як ROUND у Google
    expect(computeMinPlus(s.layout, s.rows[0]!)).toBe(576); // min 480 × 1.2
    expect(computeMinPlus(s.layout, s.rows[1]!)).toBe(880);
    expect(computeMinPlus(s.layout, s.rows[2]!)).toBeUndefined();
  });

  it("запис колонок постачальника: нові ціни, очищення відсутніх, однакові — пропуск", () => {
    const s = sheet();
    const prices = new Map([["helius" as const, new Map([["00001", { noVat: 480 }], ["00003", { noVat: 610, vat: 732 }]])]]);
    const writes = planSupplierWrites([s], prices);
    expect(writes).toEqual([
      { sheet: "Інвертори", row: 3, col: 20, value: "" }, // 00002 зник у Helius
      { sheet: "Інвертори", row: 5, col: 20, value: 610 },
      { sheet: "Інвертори", row: 5, col: 21, value: 732 },
    ]);
    applyWrites([s], writes);
    expect(computeMinPlus(s.layout, s.rows[1]!)).toBeUndefined();
    expect(computeMinPlus(s.layout, s.rows[2]!)).toBe(702); // 610 × 1.15 = 701.5 → 702
  });

  it("неповне зіставлення або сумнівна пара — старі ціни не стираються", () => {
    const s = sheet();
    const prices = new Map([["helius" as const, new Map<string, { noVat?: number }>()]]);
    expect(planSupplierWrites([s], prices, { suppliers: new Set(["helius"]) })).toEqual([]);
    const kept = planSupplierWrites([s], prices, { articles: new Map([["helius", new Set(["00001"])]]) });
    expect(kept.map((w) => w.row)).toEqual([3]);
  });

  it("записи → суцільні діапазони однієї колонки", () => {
    const ranges = toValueRanges([
      { sheet: "Аркуш", row: 2, col: 20, value: 1 },
      { sheet: "Аркуш", row: 3, col: 20, value: "" },
      { sheet: "Аркуш", row: 5, col: 20, value: 3 },
      { sheet: "Аркуш", row: 2, col: 21, value: 4 },
    ]);
    expect(ranges).toEqual([
      { range: "'Аркуш'!U3:U4", values: [[1], [""]] },
      { range: "'Аркуш'!U6:U6", values: [[3]] },
      { range: "'Аркуш'!V3:V3", values: [[4]] },
    ]);
  });

  it("price-setup: нові постачальники в перші порожні блоки, «Ціна сайту (авто)» після max", () => {
    const [plan] = planSetup([sheet()]);
    expect(plan).toMatchObject({
      blocks: [
        { supplier: "dolya", col: 23 },
        { supplier: "sunfix", col: 26 },
      ],
      noRoom: ["altek", "sucasna"],
      insertAuto: 16,
    });
  });

  it("price-setup: блок з даними не займається", () => {
    const s = sheet();
    s.grid[3]![23] = 123;
    expect(planSetup([s])[0]!.blocks).toEqual([{ supplier: "dolya", col: 26 }]);
  });
});

describe("matching", () => {
  const products: Product[] = [
    { article: "00001", maker: "Acme", name: "Інвертор Acme AX-5000-H (5 кВт)" },
    { article: "00002", maker: "Acme", name: "Інвертор Acme AX-5000-H-PRO (5 кВт)" },
    { article: "00003", maker: "Volta", name: "Панель 450Вт Volta VP-450M-BF" },
    { article: "00004", maker: "Volta", name: "Панель 460Вт Volta VP-460M-BF" },
  ];

  it("код моделі: регістр, дефіси, кирилиця-двійники", () => {
    expect(normCode("ax-5000-н")).toBe("AX5000H");
    expect(codeTokens("Інвертор Acme AX-5000-H (5 кВт, 1 фаза)")).toEqual(["AX5000H"]);
    // число з одиницею — не код
    expect(codeTokens("Панель 460Вт 620W 100Ah 11,8kWh LiFePO4")).toEqual([]);
  });

  it("точний збіг коду; інша модифікація, аксесуар «для», уцінка — ні", () => {
    const index = buildCodeIndex(products);
    expect(exactMatch({ ns: "x", name: "Acme AX5000-H inverter" }, index)).toBe("00001");
    expect(exactMatch({ ns: "x", name: "Будь-що", model: "AX-5000-H-PRO" }, index)).toBe("00002");
    expect(exactMatch({ ns: "x", name: "Acme AX-5000-H-EU" }, index)).toBeNull();
    expect(exactMatch({ ns: "x", name: "Wi-Fi модуль для інверторів AX-5000-H" }, index)).toBeNull();
    expect(exactMatch({ ns: "x", name: "AX-5000-H (RFB)" }, index)).toBeNull();
    // номер постачальника замість коду моделі — дивимось у назву
    expect(exactMatch({ ns: "x", name: "VP-450M-BF", model: "2100001" }, index)).toBe("00003");
  });

  function fakeAi(reply: (text: string) => object): AiClient {
    const responses: ResponsesApi = {
      create: async (body) => {
        const input = body.input as { content: { text: string }[] }[];
        return { status: "completed", output_text: JSON.stringify(reply(input[0]!.content[0]!.text)), usage: { input_tokens: 1000, output_tokens: 100 } };
      },
    };
    return new AiClient({ responses, model: "gpt-6-luna" });
  }

  it("кеш → код → AI: певні зберігаються, сумнівні — на підтвердження", async () => {
    const store = new MemoryMatchStore();
    const cachedInput = { ns: "helius", name: "Volta панель 460 ватт", model: "VP460" };
    await store.set(cacheKey(cachedInput), "00004");
    await store.set(cacheKey({ ns: "helius", name: "Acme старий" }), NONE);
    const prompts: string[] = [];
    const ai = fakeAi((text) => {
      prompts.push(text);
      return {
        matches: [
          { index: 0, article: "00002", confidence: "high" },
          { index: 1, article: "00001", confidence: "medium" },
          { index: 2, article: null, confidence: "high" },
        ],
      };
    });
    const { outcomes, stats, incomplete } = await matchAll(
      [
        cachedInput,
        { ns: "helius", name: "Acme старий" },
        { ns: "helius", name: "Acme AX-5000-H" },
        { ns: "helius", name: "Acme AX5000 Pro edition" },
        { ns: "helius", name: "Acme AX 5k щось" },
        { ns: "helius", name: "Acme зарядний пристрій" },
        { ns: "helius", name: "Невідомий бренд Z-100" },
        { ns: "helius", name: "Acme AX-5000-H Demo" },
      ],
      products,
      store,
      ai,
    );
    expect(outcomes.map((o) => o.article)).toEqual(["00004", null, "00001", "00002", null, null, null, null]);
    expect(stats).toMatchObject({ cache: 2, exact: 1, ai: 1, pending: 1, noBrand: 1, notNew: 1, aiRequests: 1 });
    expect(incomplete.size).toBe(0);
    // AI бачить лише товари бренду
    expect(prompts[0]).toContain("00001");
    expect(prompts[0]).not.toContain("00003");
    expect(store.pending).toEqual([expect.objectContaining({ article: "00001", confidence: "medium" })]);
    expect(store.data.get(cacheKey({ ns: "helius", name: "Acme AX5000 Pro edition" }))).toBe("00002");
    expect(store.data.get(cacheKey({ ns: "helius", name: "Acme зарядний пристрій" }))).toBe(NONE);
    // точні збіги не кешуються
    expect(store.data.has(cacheKey({ ns: "helius", name: "Acme AX-5000-H" }))).toBe(false);
  });

  it("сумнівна пара запам'ятовується: повторно AI не питаємо, ціну не використовуємо", async () => {
    const store = new MemoryMatchStore();
    const input = { ns: "dolya", name: "Acme AX 5k щось" };
    let calls = 0;
    const ai = fakeAi(() => {
      calls++;
      return { matches: [{ index: 0, article: "00001", confidence: "low" }] };
    });
    await matchAll([input], products, store, ai);
    const again = await matchAll([input], products, store, ai);
    expect(calls).toBe(1);
    expect(again.outcomes[0]).toMatchObject({ article: null, pending: { article: "00001" } });
    expect(again.stats.pending).toBe(1);
  });

  it("без AI — постачальник позначається як неповний", async () => {
    const r = await matchAll([{ ns: "dolya", name: "Acme щось нове" }], products, new MemoryMatchStore(), undefined);
    expect([...r.incomplete]).toEqual(["dolya"]);
  });

  it("мінімальна ціна постачальника по артикулу", () => {
    const base: Offer = { supplier: "dolya", rawName: "x", inStock: true, currency: "USD" };
    const m = pricesByArticle(
      [
        { ...base, priceNoVat: 500, priceVat: 600 },
        { ...base, priceNoVat: 450 },
        { ...base, priceNoVat: 100 },
      ],
      ["00001", "00001", null],
    );
    expect(m.get("dolya")?.get("00001")).toEqual({ noVat: 450, vat: undefined });
    expect(m.get("dolya")?.size).toBe(1);
  });
});

describe("warehouse", () => {
  it("шапка за текстом, лише «Доступно» > 0", () => {
    const grid: RawGrid = [
      ["Дата", "Категорія", "Найменування товару", "Кількість", "Доступно товару"],
      ["", "Інвертори", "Гібрид Acme AX-5000-H", 3, 2],
      ["", "АКБ", "Volta VB-51100", 1, 0],
      ["", "", "", "", ""],
    ];
    expect(parseWarehouse(grid)).toEqual([{ name: "Гібрид Acme AX-5000-H", available: 2 }]);
    expect(() => parseWarehouse([["щось"]])).toThrow(/Найменування/);
  });
});

describe("decide", () => {
  it("ціна / без змін / склад / немає; Deye і Longi — на підтвердження", () => {
    const d = decide(
      [
        { article: "1", sheet: "s", maker: "Acme", name: "A", usd: 100, minPlus: 110 },
        { article: "2", sheet: "s", maker: "Acme", name: "B", usd: 100, minPlus: 100 },
        { article: "3", sheet: "s", maker: "Acme", name: "C", usd: 100 },
        { article: "4", sheet: "s", maker: "Acme", name: "D", usd: 100 },
        { article: "5", sheet: "s", maker: "Deye", name: "E", usd: 100, minPlus: 90 },
        { article: "1", sheet: "s2", maker: "Acme", name: "A дубль", usd: 1 },
      ],
      new Set(["3"]),
    );
    expect(d.map((x) => [x.article, x.action, x.needsConfirm])).toEqual([
      ["1", "price", false],
      ["2", "unchanged", false],
      ["3", "keep_stock", false],
      ["4", "out_of_stock", false],
      ["5", "price", true],
    ]);
    expect(d[0]).toMatchObject({ oldPrice: 100, newPrice: 110, changePct: 10 });
  });
});

describe("report", () => {
  it("HTML-екранування і межа довжини Telegram", () => {
    const decisions = decide(
      Array.from({ length: 300 }, (_, i) => ({ article: String(i), sheet: "s", maker: "Acme", name: `Товар <${i}> & ${"x".repeat(80)}`, usd: 100 })),
      new Set(),
    );
    const text = buildReport({
      dryRun: true,
      sheetWritten: false,
      sources: [
        { supplier: "dolya", ok: true, offers: 10, usable: 8, matched: 5 },
        { supplier: "sunfix", ok: false, error: "немає файлу" },
      ],
      match: { total: 8, cache: 1, exact: 2, ai: 1, pending: 0, noBrand: 3, notNew: 0, unmatched: 4, aiRequests: 1 },
      decisions,
      pending: [],
      warehouseUnmatched: [],
      aiCostUsd: 0.0123,
      warnings: [],
    });
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain("пробний запуск");
    expect(text).toContain("⚠️ SUNFIX: немає файлу");
    expect(text).toContain("&lt;0&gt; &amp;");
    expect(text).not.toMatch(/<\d+>/);
    expect(text).toContain("«Немає в наявності» 300");
  });
});
