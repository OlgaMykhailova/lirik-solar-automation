// Таблиця асортименту «Ціни нові»: аркуші-категорії, колонки постачальників, MIN+% і «Ціна сайту (авто)».
// Колонки завжди шукаємо за текстом заголовків (рядки 1–2), а не за літерами.
import type { Cell, GoogleClient, RawGrid, ValueRange } from "./google.js";
import { quoteSheet } from "./google.js";
import { clean } from "./normalize.js";
import type { SupplierId } from "./types.js";

export const PRICES_SHEET_ID = "1ZlK9kqAlU4JXYPVClp3wFTGFvUDFH9uDSRxMLfwiDQ8";
export const AUTO_PRICE_HEADER = "Ціна сайту (авто)";
/** Рядки 1–2 — шапка, далі товари (індекс у сітці з 0). */
export const DATA_START = 2;

/** Як постачальник підписаний у рядку 1 таблиці (і як його вписати в порожній блок). */
export const SUPPLIER_LABELS: Record<SupplierId, { re: RegExp; title: string }> = {
  solarverse: { re: /^solar\s*verse/i, title: "Solar Verse" },
  helius: { re: /^helius/i, title: "Helius" },
  dolya: { re: /^dolya/i, title: "Dolya Solar Energy" },
  sunfix: { re: /^sunfix/i, title: "SUNFIX" },
  altek: { re: /^altek/i, title: "Altek" },
  sucasna: { re: /^сучасна\s*енерг/i, title: "Сучасна Енергія" },
};
export const SUPPLIERS = Object.keys(SUPPLIER_LABELS) as SupplierId[];

export interface SupplierBlock {
  noVat: number;
  vat: number;
}

export interface SheetLayout {
  title: string;
  maker: number;
  name: number;
  article: number;
  /** Колонка «$» (поточна ціна сайту, яку веде менеджер). */
  usd: number;
  margin: number;
  minPlus: number;
  min: number;
  max: number;
  /** «Ціна сайту (авто)», -1 — ще не додана (scripts/price-setup.ts). */
  auto: number;
  /** Колонки, з яких формула min бере мінімум. */
  priceCols: number[];
  blocks: Partial<Record<SupplierId, SupplierBlock>>;
  /** Початки блоків у формулі min без назви постачальника (кандидати для нових постачальників). */
  emptyBlocks: number[];
}

export interface AssortmentRow {
  sheet: string;
  /** Індекс рядка в сітці (0 = рядок 1 таблиці). */
  row: number;
  article: string;
  maker: string;
  name: string;
  /** Поточна ціна «$». */
  usd?: number;
  margin?: number;
  /** Значення «MIN+%» з таблиці (до нашого запису). */
  minPlus?: number;
  /** Сирий рядок (для локального перерахунку min). */
  cells: Cell[];
}

export interface SheetData {
  layout: SheetLayout;
  rows: AssortmentRow[];
  /** Кількість рядків у сітці (для перевірок порожніх блоків). */
  grid: RawGrid;
}

export function colLetter(i: number): string {
  let s = "";
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Колонки з формули мінімуму: «= MIN(R4; S4; U4 …)» → [17, 18, 20, …]. */
export function formulaColumns(formula: string): number[] {
  const cols = new Set<number>();
  for (const m of formula.matchAll(/\$?([A-Z]{1,3})\$?\d+/g)) cols.add(colIndex(m[1]!));
  return [...cols].sort((a, b) => a - b);
}

function text(c: Cell | undefined): string {
  return clean(c ?? "");
}

function find(row: readonly Cell[], re: RegExp, from = 0): number {
  for (let i = from; i < row.length; i++) if (re.test(text(row[i]))) return i;
  return -1;
}

export function num(c: Cell | undefined): number | undefined {
  if (typeof c === "number") return Number.isFinite(c) ? c : undefined;
  return undefined;
}

/**
 * Розмітка аркуша-категорії за шапкою. null — аркуш без блоків постачальників
 * (комплекти, СЕС, послуги, склад): у оновленні цін не бере участі.
 */
export function parseLayout(title: string, h1: readonly Cell[], h2: readonly Cell[], minFormula?: string): SheetLayout | null {
  const minPlus = find(h2, /^MIN\s*\+\s*%$/i);
  const min = find(h2, /^min$/i);
  const article = find(h1, /^Арт/i);
  const name = find(h1, /^Назва/i);
  const margin = find(h1, /^Маржа/i);
  if (minPlus < 0 || min < 0 || article < 0 || name < 0 || margin < 0) return null;
  const site = find(h1, /^Сайт$/i);
  const usd = site >= 0 ? find(h2, /^\$$/, site) : -1;
  const max = find(h2, /^max$/i, min);
  const auto = find(h1, new RegExp(`^${AUTO_PRICE_HEADER.replace(/[()]/g, "\\$&")}$`, "i"));

  const blocks: Partial<Record<SupplierId, SupplierBlock>> = {};
  for (let c = Math.max(min, max) + 1; c < h1.length; c++) {
    const label = text(h1[c]);
    if (!label) continue;
    for (const id of Object.keys(SUPPLIER_LABELS) as SupplierId[]) {
      if (!blocks[id] && SUPPLIER_LABELS[id].re.test(label)) blocks[id] = { noVat: c, vat: c + 1 };
    }
  }

  let priceCols = minFormula ? formulaColumns(minFormula.replace(/^\s*=\s*MIN\s*\(/i, "(")) : [];
  if (priceCols.length === 0) priceCols = Object.values(blocks).flatMap((b) => [b.noVat, b.vat]);
  const inFormula = new Set(priceCols);
  const emptyBlocks = priceCols.filter((c) => !inFormula.has(c - 1) && inFormula.has(c + 1) && !text(h1[c]) && !text(h1[c + 1]));

  return {
    title,
    maker: find(h1, /^Виробник/i),
    name,
    article,
    usd,
    margin,
    minPlus,
    min,
    max,
    auto,
    priceCols,
    blocks,
    emptyBlocks,
  };
}

/** Рядки товарів: є артикул і назва. */
export function parseRows(layout: SheetLayout, grid: RawGrid): AssortmentRow[] {
  const rows: AssortmentRow[] = [];
  for (let r = DATA_START; r < grid.length; r++) {
    const cells = grid[r] ?? [];
    const article = text(cells[layout.article]);
    const name = text(cells[layout.name]);
    if (!article || !name) continue;
    rows.push({
      sheet: layout.title,
      row: r,
      article,
      maker: layout.maker >= 0 ? text(cells[layout.maker]) : "",
      name,
      usd: layout.usd >= 0 ? num(cells[layout.usd]) : undefined,
      margin: num(cells[layout.margin]),
      minPlus: num(cells[layout.minPlus]),
      cells,
    });
  }
  return rows;
}

/** Читає всі аркуші-категорії таблиці асортименту. */
export async function readAssortment(google: GoogleClient, spreadsheetId: string): Promise<SheetData[]> {
  const titles = (await google.sheetTitles(spreadsheetId)).map((s) => s.title);
  const grids = await google.batchGetRaw(spreadsheetId, titles.map(quoteSheet));
  // формула min — з першого рядка товару кожного аркуша
  const candidates: { title: string; grid: RawGrid; minCol: number; firstRow: number }[] = [];
  titles.forEach((title, i) => {
    const grid = grids[i] ?? [];
    const probe = parseLayout(title, grid[0] ?? [], grid[1] ?? []);
    if (!probe) return;
    const first = parseRows(probe, grid)[0];
    if (first) candidates.push({ title, grid, minCol: probe.min, firstRow: first.row });
  });
  const formulas = await google.batchGetRaw(
    spreadsheetId,
    candidates.map((c) => `${quoteSheet(c.title)}!${colLetter(c.minCol)}${c.firstRow + 1}`),
    "FORMULA",
  );
  return candidates.map((c, i) => {
    const f = formulas[i]?.[0]?.[0];
    const layout = parseLayout(c.title, c.grid[0] ?? [], c.grid[1] ?? [], typeof f === "string" ? f : undefined)!;
    return { layout, rows: parseRows(layout, c.grid), grid: c.grid };
  });
}

/** Курси з аркуша «Головна»: «₴» 42,2 / «€» 0,92 за $1. */
export async function readRates(google: GoogleClient, spreadsheetId: string): Promise<{ UAH?: number; EUR?: number }> {
  const [grid = []] = await google.batchGetRaw(spreadsheetId, [`${quoteSheet("Головна")}!A1:Z20`]);
  const rates: { UAH?: number; EUR?: number } = {};
  for (const row of grid) {
    for (let c = 0; c < row.length; c++) {
      const label = text(row[c]);
      const value = row.slice(c + 1).map(num).find((v) => v !== undefined);
      if (!value) continue;
      if (label === "₴" && !rates.UAH) rates.UAH = value;
      if (label === "€" && !rates.EUR) rates.EUR = value;
    }
  }
  return rates;
}

export interface SupplierPrice {
  noVat?: number;
  vat?: number;
}

export interface CellWrite {
  sheet: string;
  row: number;
  col: number;
  value: number | "";
}

function same(cur: Cell | undefined, value: number | ""): boolean {
  if (value === "") return cur === undefined || cur === "";
  return typeof cur === "number" && Math.abs(cur - value) < 0.005;
}

/**
 * Що записати в колонки постачальників: ціна для зіставлених артикулів, порожньо — для решти товарів.
 * Лише для постачальників, чий прайс цього разу прочитано (збій джерела не стирає його колонки).
 * Клітинки, де значення вже таке саме, пропускаються.
 * keep — що НЕ очищати: постачальник цілком (зіставлення неповне) або окремі артикули (сумнівна пара чекає підтвердження).
 */
export function planSupplierWrites(
  sheets: SheetData[],
  prices: Map<SupplierId, Map<string, SupplierPrice>>,
  keep: { suppliers?: Set<SupplierId>; articles?: Map<SupplierId, Set<string>> } = {},
): CellWrite[] {
  const writes: CellWrite[] = [];
  for (const { layout, rows } of sheets) {
    for (const [supplier, byArticle] of prices) {
      const block = layout.blocks[supplier];
      if (!block) continue;
      for (const r of rows) {
        const p = byArticle.get(r.article);
        if (!p && (keep.suppliers?.has(supplier) || keep.articles?.get(supplier)?.has(r.article))) continue;
        const pairs: [number, number | ""][] = [
          [block.noVat, p?.noVat ?? ""],
          [block.vat, p?.vat ?? ""],
        ];
        for (const [col, value] of pairs) {
          if (!same(r.cells[col], value)) writes.push({ sheet: layout.title, row: r.row, col, value });
        }
      }
    }
  }
  return writes;
}

/** Застосовує записи до сирих рядків у пам'яті (для локального перерахунку min). */
export function applyWrites(sheets: SheetData[], writes: CellWrite[]): void {
  const bySheet = new Map(sheets.map((s) => [s.layout.title, new Map(s.rows.map((r) => [r.row, r]))]));
  for (const w of writes) {
    const r = bySheet.get(w.sheet)?.get(w.row);
    if (!r) continue;
    while (r.cells.length <= w.col) r.cells.push("");
    r.cells[w.col] = w.value;
  }
}

/**
 * Як формули таблиці: min = MIN(колонок постачальників) (текст і порожні ігноруються),
 * MIN+% = ROUND(min × (1 + Маржа/100)), порожньо, якщо min = 0 або маржі немає.
 */
export function computeMinPlus(layout: SheetLayout, row: AssortmentRow): number | undefined {
  const values = layout.priceCols.map((c) => num(row.cells[c])).filter((v): v is number => v !== undefined);
  const min = values.length ? Math.min(...values) : 0;
  if (row.margin === undefined || min === 0) return undefined;
  // toFixed прибирає похибку float: 750 × 1.15 = 862.4999… у JS, а Google рахує 862.5 → 863
  const v = Math.round(Number((min * (1 + row.margin / 100)).toFixed(6)));
  return v === 0 ? undefined : v;
}

/** Записи → діапазони A1: одна колонка, суцільні рядки. */
export function toValueRanges(writes: CellWrite[]): ValueRange[] {
  const sorted = [...writes].sort((a, b) => a.sheet.localeCompare(b.sheet) || a.col - b.col || a.row - b.row);
  const out: ValueRange[] = [];
  let cur: { sheet: string; col: number; start: number; values: (number | "")[] } | undefined;
  const flush = () => {
    if (!cur) return;
    const c = colLetter(cur.col);
    out.push({
      range: `${quoteSheet(cur.sheet)}!${c}${cur.start + 1}:${c}${cur.start + cur.values.length}`,
      values: cur.values.map((v) => [v]),
    });
  };
  for (const w of sorted) {
    if (cur && cur.sheet === w.sheet && cur.col === w.col && cur.start + cur.values.length === w.row) {
      cur.values.push(w.value);
      continue;
    }
    flush();
    cur = { sheet: w.sheet, col: w.col, start: w.row, values: [w.value] };
  }
  flush();
  return out;
}

/** Повторне читання «MIN+%» після запису (формули перераховує Google). */
export async function readMinPlus(google: GoogleClient, spreadsheetId: string, sheets: SheetData[]): Promise<Map<string, Map<number, number | undefined>>> {
  const grids = await google.batchGetRaw(
    spreadsheetId,
    sheets.map((s) => `${quoteSheet(s.layout.title)}!${colLetter(s.layout.minPlus)}:${colLetter(s.layout.minPlus)}`),
  );
  const out = new Map<string, Map<number, number | undefined>>();
  sheets.forEach((s, i) => {
    const grid = grids[i] ?? [];
    out.set(s.layout.title, new Map(s.rows.map((r) => [r.row, num(grid[r.row]?.[0])])));
  });
  return out;
}
