// Сучасна Енергія: прихована сторінка прайсу se.net.ua/price-list-hidden/?pass=… (адреса з паролем — у SUCASNA_PRICE_URL).
// Серверний HTML (Elementor): заголовок розділу h2.elementor-heading-title, далі таблиці div.table-wrapper[data-brand].
// Рядок — div.table-row: div.cell-title (назва) + div.cell-value (Ціна без ПДВ | Ціна з ПДВ | Наявність | Техпаспорт).
// Перший рядок таблиці — шапка (у cell-title логотип бренду). Ціни: «$720», «€940», «106 ₴ /пог.м»;
// панелі — «$0,16» за 1 Вт без позначки, потужність — з назви. Наявність — сума span.loc-qty по складах > 0.
import * as cheerio from "cheerio";
import { clean, findCol, parseNumber, wattsFromName } from "../normalize.js";
import type { Currency, Offer, SourceResult } from "../types.js";

function currencyOf(text: string): Currency | undefined {
  if (/€|EUR/i.test(text)) return "EUR";
  if (/₴|грн|UAH/i.test(text)) return "UAH";
  if (/\$|USD/i.test(text)) return "USD";
  return undefined;
}

/** Одиниця виміру ціни після «/»: «/пог.м», «/м», «/Вт». */
function unitOf(text: string): string | undefined {
  const m = text.match(/\/\s*([^\d\s$€₴][^\s]*)\s*$/);
  return m ? m[1]!.replace(/\.$/, "") : undefined;
}

export function parseSucasna(html: string): Offer[] {
  const $ = cheerio.load(html);
  const offers: Offer[] = [];
  let section = "";
  $("h2.elementor-heading-title, div.table-wrapper").each((_, el) => {
    const node = $(el);
    if (node.is("h2")) {
      const title = clean(node.text());
      if (title && !/завантажити|техпаспорт/i.test(title)) section = title;
      return;
    }
    const brand = clean(node.attr("data-brand")) || undefined;
    let cols: { noVat: number; vat: number } | null = null;
    node.find("div.table-row").each((_, r) => {
      const row = $(r);
      const cells = row.children().toArray().map((c) => clean($(c).text()));
      const noVatCol = findCol(cells, /без\s*ПДВ/i);
      if (noVatCol >= 0) {
        cols = { noVat: noVatCol, vat: findCol(cells, /(?<!бе)з\s*ПДВ/i) };
        return;
      }
      if (!cols) return;
      const name = cells[0] ?? "";
      if (!name) return;
      const noVatText = cells[cols.noVat] ?? "";
      const vatText = cols.vat >= 0 ? cells[cols.vat] ?? "" : "";
      const noVat = parseNumber(noVatText);
      const vat = parseNumber(vatText);
      const qty = row
        .find("span.loc-qty")
        .toArray()
        .reduce((sum, q) => sum + (parseNumber($(q).text()) ?? 0), 0);
      let unit = unitOf(noVatText) ?? unitOf(vatText);
      const watts = wattsFromName(name);
      // панелі: ціна за 1 Вт без позначки одиниці («$0,16»). Якщо потужності в назві немає —
      // normalize відкине позицію з попередженням, а не візьме 0,16 як ціну за штуку.
      const perWatt = unit === "Вт" || unit === "W" || (!unit && (noVat ?? vat ?? 99) < 1);
      if (perWatt) unit = undefined;
      offers.push({
        supplier: "sucasna",
        rawName: name,
        brand,
        section: section || undefined,
        priceNoVat: noVat,
        priceVat: vat,
        inStock: qty > 0,
        perWatt: perWatt || undefined,
        watts: perWatt ? watts : undefined,
        currency: currencyOf(`${noVatText} ${vatText}`) ?? "USD",
        unit,
      });
    });
  });
  return offers;
}

export async function fetchSucasna(url = process.env.SUCASNA_PRICE_URL): Promise<SourceResult> {
  if (!url) throw new Error("Сучасна Енергія: не задано SUCASNA_PRICE_URL");
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000), headers: { "user-agent": "Mozilla/5.0 (price sync)" } });
  if (!res.ok) throw new Error(`Сучасна Енергія: відповідь ${res.status}`);
  const offers = parseSucasna(await res.text());
  const warnings = offers.length === 0 ? ["Сучасна Енергія: не знайдено жодної позиції — змінилася сторінка або пароль?"] : [];
  return { supplier: "sucasna", offers, origin: "se.net.ua (HTML)", warnings };
}
