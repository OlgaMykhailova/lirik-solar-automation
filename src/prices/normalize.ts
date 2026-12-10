import type { Currency, Offer } from "./types.js";

/**
 * Число з тексту прайсу: «1 500», «102,00», «1,796.00», «0,17 $/Вт», «43 000,00 грн».
 * Повертає undefined для порожнього, нуля й нечислового тексту.
 */
export function parseNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
  if (value == null) return undefined;
  // перше число в тексті (пробіли між тисячами дозволені): «$1,2 /пог.м» → «1,2», а не «1,2.»
  const token = String(value).match(/\d[\d\u00a0\u202f\u2009 .,]*/);
  if (!token) return undefined;
  let s = token[0].replace(/[\u00a0\u202f\u2009 ]/g, "").replace(/[.,]+$/, "");
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    // обидва роздільники: десятковий — той, що правіше
    if (lastComma > lastDot) s = s.replace(/\./g, "").replace(",", ".");
    else s = s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    // у наших прайсах кома — десятковий роздільник («102,50», «0,167»); кілька ком — тисячі («1,234,567»)
    const parts = s.split(",");
    s = parts.length === 2 ? parts.join(".") : parts.join("");
  } else if ((s.match(/\./g) ?? []).length > 1) {
    s = s.replace(/\./g, "");
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

const OUT_OF_STOCK = [/немає/i, /нема(\s|$)/i, /відсутн/i, /в\s*дороз/i, /передзамовлен/i, /під\s*замовлен/i, /під\s*запит/i, /очікуєт/i, /дата\s*прибут/i, /^-+$/, /^0\s*(шт)?\.?$/i];
const IN_STOCK = [/^є(\s|$)/i, /є\s+в\s+наявн/i, /в\s+наявн/i, /^наявн/i, /закінчуют/i, /на\s+склад/i, /\d+\s*шт/i, /більше\s*\d+/i, /^так$/i, /^\+$/, /^\d+$/];

/** Текст колонки наявності → чи є товар зараз. Порожній / невідомий текст = немає. */
export function isInStock(text: string | undefined | null): boolean {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!s) return false;
  if (OUT_OF_STOCK.some((r) => r.test(s))) return false;
  if (/^\d+$/.test(s)) return Number(s) > 0;
  return IN_STOCK.some((r) => r.test(s));
}

/** Потужність панелі з назви: «615M», «LR8-66HGD-620M», «625 W», «460Вт», «640 Wp», «(620W)». */
export function wattsFromName(name: string): number | undefined {
  const s = name.replace(/\s+/g, " ");
  const explicit = s.match(/(\d{2,4}(?:[.,]\d+)?)\s*(?:wp|w|вт)(?![a-zа-яіїє])/i);
  if (explicit) {
    const n = parseNumber(explicit[1]);
    if (n && n >= 10 && n <= 1000) return n;
  }
  // коди моделей панелей: «-620M», «-450MB», «/460LR», « 615M»
  const code = s.match(/[-/\s](\d{3})(?:M|MB|N|NB|LR|H)\b/i);
  if (code) {
    const n = Number(code[1]);
    if (n >= 100 && n <= 1000) return n;
  }
  return undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface NormalizeOptions {
  /** Курси з OpenCart: скільки одиниць валюти за $1 (UAH ≈ 41, EUR ≈ 0.86). Потрібні для позицій не в USD. */
  rates?: Partial<Record<Currency, number>>;
}

/**
 * Приводить позицію до ціни за штуку в USD:
 * $/Вт × потужність (з назви, якщо не вказана) і UAH / EUR → USD за курсом.
 * Позицію, яку не вдалося перерахувати, повертає з warning і без цін.
 */
export function normalizeOffer(offer: Offer, opts: NormalizeOptions = {}): { offer: Offer; warning?: string } {
  const o: Offer = { ...offer };
  let warning: string | undefined;
  if (o.perWatt) {
    const watts = o.watts ?? wattsFromName(`${o.model ?? ""} ${o.rawName}`);
    if (!watts) {
      return { offer: { ...o, priceNoVat: undefined, priceVat: undefined }, warning: `${o.supplier}: ціна за Вт, але потужність невідома — «${o.rawName}»` };
    }
    o.watts = watts;
    if (o.priceNoVat) o.priceNoVat = round2(o.priceNoVat * watts);
    if (o.priceVat) o.priceVat = round2(o.priceVat * watts);
    o.perWatt = false;
  }
  if (o.currency !== "USD") {
    const rate = opts.rates?.[o.currency];
    if (!rate) {
      return { offer: { ...o, priceNoVat: undefined, priceVat: undefined }, warning: `${o.supplier}: ціна в ${o.currency}, курс невідомий — «${o.rawName}»` };
    }
    if (o.priceNoVat) o.priceNoVat = round2(o.priceNoVat / rate);
    if (o.priceVat) o.priceVat = round2(o.priceVat / rate);
    o.currency = "USD";
  }
  return { offer: o, warning };
}

/** Нормалізує всі позиції й лишає тільки ті, що є в наявності та мають ціну. */
export function usableOffers(offers: Offer[], opts: NormalizeOptions = {}): { offers: Offer[]; warnings: string[] } {
  const out: Offer[] = [];
  const warnings: string[] = [];
  for (const raw of offers) {
    if (!raw.inStock) continue;
    if (raw.unit) {
      warnings.push(`${raw.supplier}: ціна за ${raw.unit}, не за штуку — пропущено «${raw.rawName}»`);
      continue;
    }
    const { offer, warning } = normalizeOffer(raw, opts);
    if (warning) warnings.push(warning);
    if (offer.priceNoVat || offer.priceVat) out.push(offer);
  }
  return { offers: out, warnings };
}

/** Прибирає зайві пробіли й переноси. */
export function clean(s: unknown): string {
  return String(s ?? "").replace(/[ \s]+/g, " ").trim();
}

/** Пошук колонки в рядку заголовка за регулярним виразом (по тексту, не за літерою). */
export function findCol(row: readonly string[], re: RegExp, from = 0): number {
  for (let i = from; i < row.length; i++) if (re.test(clean(row[i]))) return i;
  return -1;
}
