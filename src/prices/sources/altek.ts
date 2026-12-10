// Altek: спільна папка Диску, файл «Електро_Дилер.xlsx» (~23 МБ).
// На кожному аркуші — блоки з шапкою «Код товару | Модель | ТМ | … Вартість Дилерська БЕЗ ПДВ ($) …».
// Ціна дилера займає 2 колонки; для панелей — «за Вт | за модуль» (беремо за модуль), інакше — перша.
// Наявність: «N шт» / «більше N шт» = є; «Дата прибуття …», «Під замовлення» = немає.
import { GoogleClient } from "../google.js";
import { clean, findCol, isInStock, parseNumber } from "../normalize.js";
import type { Offer, SourceResult } from "../types.js";
import { type Cell, readWorkbook } from "./xlsx.js";

export const ALTEK_FOLDER_ID = "1e4PqqUor4AGzS_hX0dWL3qtw40bzkygc";
export const ALTEK_FILE = "Електро_Дилер";

interface Layout {
  code: number;
  model: number;
  brand: number;
  /** Перша колонка блоку ціни дилера. */
  price: number;
  vat: boolean;
  stock: number;
}

function layout(row: string[]): Layout | null {
  const code = findCol(row, /^Код\s*товару/i);
  const model = findCol(row, /^Модель$/i);
  const stock = findCol(row, /^Наявність/i);
  let price = -1;
  let vat = false;
  for (let i = 0; i < row.length; i++) {
    const h = clean(row[i]);
    if (/стара/i.test(h)) continue;
    if (/Дилерськ\S*\s+(БЕЗ|З)\s+ПДВ/i.test(h)) {
      price = i;
      vat = /\sЗ\s+ПДВ/i.test(h);
      break;
    }
  }
  if (price < 0) price = findCol(row, /^Вартість без ПДВ,\s*\$/i);
  if (code < 0 || model < 0 || price < 0 || stock < 0) return null;
  return { code, model, brand: findCol(row, /^ТМ$/i), price, vat, stock };
}

export function parseAltekSheet(title: string, rows: Cell[][]): Offer[] {
  const offers: Offer[] = [];
  let lay: Layout | null = null;
  let priceCol = -1;
  for (const raw of rows) {
    const row = raw.map((c) => (typeof c === "number" ? String(c) : clean(c)));
    if (findCol(row, /^Код\s*товару/i) >= 0) {
      lay = layout(row);
      priceCol = lay?.price ?? -1;
      continue;
    }
    if (!lay) continue;
    const code = clean(row[lay.code]);
    // рядок підзаголовків: «за Вт | за модуль», «м² | шт.», «За шт.»
    if (!code) {
      const a = clean(row[lay.price]);
      const b = clean(row[lay.price + 1]);
      if (/^(за\s*)?модуль$|^шт\.?$/i.test(b) && a) priceCol = lay.price + 1;
      else if (a) priceCol = lay.price;
      continue;
    }
    const model = clean(row[lay.model]);
    if (!model) continue;
    const price = parseNumber(raw[priceCol]);
    offers.push({
      supplier: "altek",
      rawName: model,
      model: code,
      brand: (lay.brand >= 0 && clean(row[lay.brand])) || undefined,
      section: title,
      priceNoVat: lay.vat ? undefined : price,
      priceVat: lay.vat ? price : undefined,
      inStock: isInStock(row[lay.stock]),
      currency: "USD",
    });
  }
  return offers;
}

export function parseAltek(file: Buffer): { offers: Offer[]; skipped: string[] } {
  const offers: Offer[] = [];
  const skipped: string[] = [];
  for (const [name, rows] of readWorkbook(file)) {
    if (/^Зміст$/i.test(name.trim())) continue;
    const found = parseAltekSheet(name, rows);
    if (found.length === 0) skipped.push(name);
    offers.push(...found);
  }
  return { offers, skipped };
}

export async function fetchAltek(google: GoogleClient): Promise<SourceResult> {
  const files = await google.listFolder(ALTEK_FOLDER_ID, ALTEK_FILE);
  const file = files.find((f) => f.name.startsWith(ALTEK_FILE) && /\.xlsx$/i.test(f.name));
  if (!file) throw new Error(`Altek: у папці немає файлу «${ALTEK_FILE}.xlsx»`);
  const { offers, skipped } = parseAltek(await google.download(file.id));
  const warnings = skipped.length ? [`Altek: без цін дилера пропущено аркуші: ${skipped.join(", ")}`] : [];
  return { supplier: "altek", offers, origin: `${file.name} від ${file.modifiedTime.slice(0, 10)}`, warnings };
}
