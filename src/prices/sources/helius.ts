// Helius: Google Sheets, аркуш «Price». Модель — у вільному тексті колонки «Товар».
// Беремо лише пару «Ціни в наявності» (без / з ПДВ); «Ціни для передзамовлення» ігноруємо.
// Порожні ціни в наявності = товару немає.
import type { Grid } from "../google.js";
import { GoogleClient, quoteSheet } from "../google.js";
import { clean, findCol, parseNumber } from "../normalize.js";
import type { Offer, SourceResult } from "../types.js";

export const HELIUS_SHEET_ID = "1OpG0sPkM8oFXYCNgVCUp-EZx5AIhj0aS_WGVQahWrt8";
export const HELIUS_SHEET = "Price";

const CATEGORY = /акб|акумулятор|інвертор|систем|лічильник|панел|модул|кабел|кріплен|аксесуар|зарядн/i;

export function parseHelius(grid: Grid): Offer[] {
  // колонка «Ціни в наявності» у верхніх рядках задає пару без ПДВ / з ПДВ
  let noVatCol = -1;
  for (let r = 0; r < Math.min(grid.length, 10) && noVatCol < 0; r++) noVatCol = findCol(grid[r] ?? [], /Ціни?\s+в\s+наявності/i);
  const offers: Offer[] = [];
  let section = "";
  let brand = "";
  let nameCol = -1;
  for (const row of grid) {
    const product = findCol(row, /^Товар$/i);
    if (product >= 0) {
      nameCol = product;
      if (noVatCol < 0) noVatCol = findCol(row, /^без\s+ПДВ$/i, product);
      section = clean(row[0]) || section;
      brand = "";
      continue;
    }
    if (nameCol < 0 || noVatCol < 0) continue;
    const name = clean(row[nameCol]);
    if (!name) continue;
    const first = clean(row[0]);
    if (first && nameCol > 0) {
      if (CATEGORY.test(first)) section = first;
      else brand = first;
    }
    const noVat = parseNumber(row[noVatCol]);
    const vat = parseNumber(row[noVatCol + 1]);
    offers.push({
      supplier: "helius",
      rawName: name,
      brand: brand || undefined,
      section: section || undefined,
      priceNoVat: noVat,
      priceVat: vat,
      inStock: Boolean(noVat || vat),
      currency: "USD",
    });
  }
  return offers;
}

export async function fetchHelius(google: GoogleClient): Promise<SourceResult> {
  const [grid] = await google.batchGet(HELIUS_SHEET_ID, [quoteSheet(HELIUS_SHEET)]);
  const offers = parseHelius(grid ?? []);
  const warnings = offers.length === 0 ? ["Helius: не знайдено жодної позиції — змінилася структура таблиці?"] : [];
  return { supplier: "helius", offers, origin: `Google Sheets «${HELIUS_SHEET}»`, warnings };
}
