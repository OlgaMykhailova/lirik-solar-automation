// Таблиця складу: «Найменування товару» + «Доступно товару». Артикулу немає —
// назви зіставляються з асортиментом тим самим матчером (простір ключів «warehouse»).
import type { GoogleClient, RawGrid } from "./google.js";
import { quoteSheet } from "./google.js";
import type { MatchInput } from "./matching.js";
import { clean, parseNumber } from "./normalize.js";

export const WAREHOUSE_SHEET_ID = "1-LgCn_4YaYnIBO1INxg6X2_RGh9GfsD_elCoUHAoKyo";
export const WAREHOUSE_GID = 331412858;

export interface WarehouseItem {
  name: string;
  available: number;
}

/** Позиції з «Доступно» > 0. Шапку шукаємо за текстом у перших рядках. */
export function parseWarehouse(grid: RawGrid): WarehouseItem[] {
  for (let h = 0; h < Math.min(grid.length, 10); h++) {
    const header = (grid[h] ?? []).map((c) => clean(c));
    const name = header.findIndex((c) => /^Найменування/i.test(c));
    const avail = header.findIndex((c) => /^Доступно/i.test(c));
    if (name < 0 || avail < 0) continue;
    const items: WarehouseItem[] = [];
    for (const row of grid.slice(h + 1)) {
      const n = clean(row[name]);
      const a = parseNumber(row[avail]);
      if (n && a && a > 0) items.push({ name: n, available: a });
    }
    return items;
  }
  throw new Error("Склад: не знайдено колонок «Найменування товару» / «Доступно товару»");
}

export async function readWarehouse(google: GoogleClient, spreadsheetId = WAREHOUSE_SHEET_ID, gid = WAREHOUSE_GID): Promise<WarehouseItem[]> {
  const sheet = (await google.sheetTitles(spreadsheetId)).find((s) => s.sheetId === gid);
  if (!sheet) throw new Error(`Склад: аркуш gid=${gid} не знайдено`);
  const [grid = []] = await google.batchGetRaw(spreadsheetId, [quoteSheet(sheet.title)]);
  return parseWarehouse(grid);
}

export function warehouseInputs(items: WarehouseItem[]): MatchInput[] {
  return items.map((i) => ({ ns: "warehouse", name: i.name }));
}
