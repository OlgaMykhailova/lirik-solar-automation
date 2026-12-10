export type SupplierId = "sunfix" | "dolya" | "helius" | "solarverse" | "altek" | "sucasna";

export type Currency = "USD" | "UAH" | "EUR";

// Одна позиція з прайсу постачальника.
export interface Offer {
  supplier: SupplierId;
  /** Назва як у прайсі (повний текст рядка, якщо окремої назви немає). */
  rawName: string;
  /** Код моделі / артикул постачальника, якщо він є окремо. */
  model?: string;
  /** Бренд, якщо він є окремо (колонка або заголовок групи). */
  brand?: string;
  /** Розділ / категорія прайсу (назва аркуша, групи). */
  section?: string;
  priceNoVat?: number;
  priceVat?: number;
  /** Чи є товар у наявності у постачальника. */
  inStock: boolean;
  /** Ціна вказана за 1 Вт (сонячні панелі): price* — це $/Вт, а не ціна за штуку. */
  perWatt?: boolean;
  /** Потужність панелі у Вт (для перерахунку $/Вт → ціна за штуку). */
  watts?: number;
  currency: Currency;
  /** Ціна не за штуку, а за одиницю виміру (напр. «пог.м»): у зіставлення з товарами сайту не йде. */
  unit?: string;
}

export interface SourceResult {
  supplier: SupplierId;
  offers: Offer[];
  /** Що саме прочитано (назва файлу, дата), для звіту. */
  origin?: string;
  warnings: string[];
}
