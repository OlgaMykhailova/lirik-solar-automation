// Dolya: Google Sheets, усі аркуші крім «Зміст». На аркуші може бути кілька блоків шапки
// (рядок з «Ціна Дилер» … «Наявність» + рядок підзаголовків USD / UAH / $/Вт).
import type { Grid } from "../google.js";
import { GoogleClient } from "../google.js";
import { clean, findCol, isInStock, parseNumber } from "../normalize.js";
import type { Offer, SourceResult } from "../types.js";

export const DOLYA_SHEET_ID = "1Mt-FMjFO6p96hL_hJ-0SVuzupsf9wFeuN2OIo0oNq18";

interface Layout {
  article: number;
  name: number;
  brand: number;
  watts: number;
  vatUsd: number;
  noVatUsd: number;
  stock: number;
}

/** Колонка «USD» у блоці, що починається з заголовка start (до наступного непорожнього заголовка). */
function usdCol(header: string[], sub: string[], start: number): number {
  if (start < 0) return -1;
  let end = start + 1;
  while (end < Math.max(header.length, sub.length) && !clean(header[end])) end++;
  for (let i = start; i < end; i++) if (/^USD$/i.test(clean(sub[i]))) return i;
  return -1;
}

function layout(header: string[], sub: string[]): Layout | null {
  const stock = findCol(header, /^Наявність/i);
  const article = findCol(header, /^Артикул/i);
  const vatUsd = usdCol(header, sub, findCol(header, /Дилер.*ПДВ/i));
  const noVatUsd = usdCol(header, sub, findCol(header, /^Ціна\s+Дилер/i));
  if (stock < 0 || article < 0 || (vatUsd < 0 && noVatUsd < 0)) return null;
  const model = findCol(header, /^Модель/i);
  return {
    article,
    name: model >= 0 ? model : article + 1,
    brand: findCol(header, /^Бренд/i),
    watts: findCol(header, /^Потужність,\s*Wp/i),
    vatUsd,
    noVatUsd,
    stock,
  };
}

export function parseDolyaSheet(title: string, grid: Grid): Offer[] {
  const offers: Offer[] = [];
  let lay: Layout | null = null;
  let series = "";
  for (let r = 0; r < grid.length; r++) {
    const row = grid[r] ?? [];
    if (findCol(row, /^Наявність/i) >= 0 && findCol(row, /Дилер/i) >= 0) {
      lay = layout(row, grid[r + 1] ?? []);
      series = "";
      r++; // рядок підзаголовків
      continue;
    }
    if (!lay) continue;
    const name = clean(row[lay.name]);
    const article = clean(row[lay.article]);
    const noVat = parseNumber(row[lay.noVatUsd]);
    const vat = parseNumber(row[lay.vatUsd]);
    const stockText = clean(row[lay.stock]);
    if (!name && !article) continue;
    if (!article && !noVat && !vat && !stockText) {
      series = name; // «Серія DEYE Низьковольтні»
      continue;
    }
    const watts = lay.watts >= 0 ? parseNumber(row[lay.watts]) : undefined;
    offers.push({
      supplier: "dolya",
      rawName: name || article,
      model: article || undefined,
      brand: (lay.brand >= 0 && clean(row[lay.brand])) || undefined,
      section: series ? `${title} / ${series}` : title,
      priceNoVat: noVat,
      priceVat: vat,
      inStock: isInStock(stockText),
      watts,
      currency: "USD",
    });
  }
  return offers;
}

export function parseDolya(sheets: Map<string, Grid>): Offer[] {
  return [...sheets].filter(([t]) => !/^Зміст$/i.test(t.trim())).flatMap(([t, g]) => parseDolyaSheet(t, g));
}

export async function fetchDolya(google: GoogleClient): Promise<SourceResult> {
  const sheets = await google.readAllSheets(DOLYA_SHEET_ID, (t) => !/^Зміст$/i.test(t.trim()));
  const offers = parseDolya(sheets);
  const warnings = offers.length === 0 ? ["Dolya: не знайдено жодної позиції — змінилася структура таблиці?"] : [];
  return { supplier: "dolya", offers, origin: `Google Sheets, аркушів: ${sheets.size}`, warnings };
}
