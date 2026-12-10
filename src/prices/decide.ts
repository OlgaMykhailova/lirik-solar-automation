// Рішення по кожному артикулу асортименту: нова ціна, без змін, «Немає в наявності» або залишити (є на складі).
// Товари Deye / Longi застосовуються лише після підтвердження менеджера.

export type Action = "price" | "unchanged" | "keep_stock" | "out_of_stock";

export interface DecideRow {
  article: string;
  sheet: string;
  maker: string;
  name: string;
  /** Поточна ціна сайту ($, колонка «$»). */
  usd?: number;
  /** Нова ціна з «MIN+%». */
  minPlus?: number;
  /** «MIN+%» у таблиці до запуску (для звіту: зміна від нашого запису чи вже була). */
  minPlusBefore?: number;
}

export interface Decision {
  article: string;
  sheet: string;
  maker: string;
  name: string;
  action: Action;
  oldPrice?: number;
  newPrice?: number;
  /** Зміна ціни, % від поточної. */
  changePct?: number;
  /** Deye / Longi: на сайт — лише після підтвердження. */
  needsConfirm: boolean;
  /** «MIN+%» у таблиці до запуску. */
  minPlusBefore?: number;
}

export const CONFIRM_MAKERS = /deye|longi/i;

export function decide(rows: DecideRow[], inWarehouse: Set<string>, confirmMakers: RegExp = CONFIRM_MAKERS): Decision[] {
  const seen = new Set<string>();
  const out: Decision[] = [];
  for (const r of rows) {
    if (seen.has(r.article)) continue;
    seen.add(r.article);
    const base = { article: r.article, sheet: r.sheet, maker: r.maker, name: r.name, oldPrice: r.usd, minPlusBefore: r.minPlusBefore, needsConfirm: confirmMakers.test(`${r.maker} ${r.name}`) };
    if (r.minPlus && r.minPlus > 0) {
      const changePct = r.usd ? Math.round(((r.minPlus - r.usd) / r.usd) * 1000) / 10 : undefined;
      const action: Action = r.usd !== undefined && Math.abs(r.minPlus - r.usd) < 0.005 ? "unchanged" : "price";
      out.push({ ...base, action, newPrice: r.minPlus, changePct });
    } else if (inWarehouse.has(r.article)) {
      out.push({ ...base, action: "keep_stock" });
    } else {
      out.push({ ...base, action: "out_of_stock" });
    }
  }
  return out;
}
