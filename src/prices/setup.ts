// План одноразового налаштування таблиці (scripts/price-setup.ts): які блоки зайняти й куди вставити «Ціна сайту (авто)».
import { DATA_START, type SheetData, SUPPLIERS } from "./assortment.js";
import type { SupplierId } from "./types.js";

export interface SetupPlan {
  sheet: string;
  /** Постачальник → початок порожнього блоку. */
  blocks: { supplier: SupplierId; col: number }[];
  /** Постачальники, для яких порожнього блоку не знайшлося. */
  noRoom: SupplierId[];
  /** Індекс, куди вставити «Ціна сайту (авто)», або undefined — колонка вже є. */
  insertAuto?: number;
}

function columnEmpty(s: SheetData, col: number): boolean {
  return s.grid.slice(DATA_START).every((row) => row[col] === undefined || row[col] === "");
}

export function planSetup(sheets: SheetData[]): SetupPlan[] {
  return sheets.map((s) => {
    const free = s.layout.emptyBlocks.filter((c) => columnEmpty(s, c) && columnEmpty(s, c + 1));
    const blocks: SetupPlan["blocks"] = [];
    const noRoom: SupplierId[] = [];
    for (const supplier of SUPPLIERS) {
      if (s.layout.blocks[supplier]) continue;
      const col = free.shift();
      if (col === undefined) noRoom.push(supplier);
      else blocks.push({ supplier, col });
    }
    return { sheet: s.layout.title, blocks, noRoom, insertAuto: s.layout.auto >= 0 ? undefined : s.layout.max + 1 };
  });
}
