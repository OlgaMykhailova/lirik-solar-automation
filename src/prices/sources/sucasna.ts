// Сучасна Енергія: прихована сторінка прайсу se.net.ua/price-list-hidden/?pass=… (адреса з паролем — у SUCASNA_PRICE_URL).
// Серверний HTML: рядки div.table-row, клітинки — дочірні елементи; шапка — рядок з «Ціна без ПДВ».
// Наявність — сума span.loc-qty по складах > 0. Панелі — ціна за 1 Вт («$/Вт»), потужність з назви.
import * as cheerio from "cheerio";
import { clean, findCol, parseNumber } from "../normalize.js";
import type { Currency, Offer, SourceResult } from "../types.js";

interface Layout {
  name: number;
  model: number;
  noVat: number;
  vat: number;
  currency: Currency;
}

function layout(cells: string[]): Layout | null {
  const noVat = findCol(cells, /без\s*ПДВ/i);
  const vat = findCol(cells, /(?<!бе)з\s*ПДВ/i);
  if (noVat < 0 && vat < 0) return null;
  let name = findCol(cells, /^(Назва|Найменування|Товар|Опис)/i);
  const model = findCol(cells, /^(Модель|Артикул|Код)/i);
  if (name < 0) name = model >= 0 ? model : 0;
  const currency: Currency = cells.some((c) => /грн|₴|UAH/i.test(c)) ? "UAH" : "USD";
  return { name, model, noVat, vat, currency };
}

export function parseSucasna(html: string): Offer[] {
  const $ = cheerio.load(html);
  const offers: Offer[] = [];
  let lay: Layout | null = null;
  let section = "";
  $("div.table-row").each((_, el) => {
    const row = $(el);
    const cells = row.children().toArray().map((c) => clean($(c).text()));
    const head = layout(cells);
    if (head && !cells.some((c, i) => (i === head.noVat || i === head.vat) && parseNumber(c))) {
      lay = head;
      return;
    }
    if (!lay) return;
    const name = cells[lay.name] ?? "";
    const noVatText = cells[lay.noVat] ?? "";
    const vatText = cells[lay.vat] ?? "";
    const noVat = parseNumber(noVatText);
    const vat = parseNumber(vatText);
    if (!noVat && !vat && cells.filter(Boolean).length <= 1) {
      if (name || cells[0]) section = name || cells[0]!; // заголовок групи
      return;
    }
    if (!name) return;
    const qty = row
      .find("span.loc-qty")
      .toArray()
      .reduce((sum, q) => sum + (parseNumber($(q).text()) ?? 0), 0);
    const perWatt = /\/\s*(Вт|W)\b/i.test(`${noVatText} ${vatText}`) || ((noVat ?? vat ?? 99) < 2 && /панел|модул|фем/i.test(`${section} ${name}`));
    offers.push({
      supplier: "sucasna",
      rawName: name,
      model: lay.model >= 0 && lay.model !== lay.name ? cells[lay.model] || undefined : undefined,
      section: section || undefined,
      priceNoVat: noVat,
      priceVat: vat,
      inStock: qty > 0,
      perWatt: perWatt || undefined,
      currency: /грн|₴/i.test(`${noVatText} ${vatText}`) ? "UAH" : lay.currency,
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
