// SUNFIX: найновіший «SUNFIX*.pdf» у папці Диску — дизайнерський PDF (~30 стор.).
// Кожна сторінка рендериться в PNG (pdftoppm) і разом з текстовим шаром (pdftotext) іде в OpenAI,
// який повертає позиції за JSON-схемою. «Ціна дилер» → без ПДВ (рядок «… $ з ПДВ» → з ПДВ);
// панелі — $/Вт × потужність. HOT PRICE (стор. 2–4): якщо нижча за табличну — беремо її.
// Наявності в прайсі немає: усе, крім передзамовлення, вважаємо наявним.
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AiClient } from "../ai.js";
import type { GoogleClient } from "../google.js";
import { clean, wattsFromName } from "../normalize.js";
import type { Offer, SourceResult } from "../types.js";

const run = promisify(execFile);
const round2 = (n: number) => Math.round(n * 100) / 100;

export const SUNFIX_FOLDER_ID = "1T6pWfaaKosvY50P-Ht9WrT49P1V8WD82";
const RENDER_DPI = 110;
const CONCURRENCY = 4;

export interface SunfixItem {
  section: string;
  brand: string | null;
  model: string;
  name: string;
  dealer_price: number | null;
  dealer_price_vat: number | null;
  unit: "piece" | "watt";
  watts: number | null;
  currency: "USD" | "UAH";
  hot_price: boolean;
  preorder: boolean;
}

export const SUNFIX_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["section", "brand", "model", "name", "dealer_price", "dealer_price_vat", "unit", "watts", "currency", "hot_price", "preorder"],
        properties: {
          section: { type: "string", description: "Розділ прайсу (заголовок над таблицею), напр. «Низьковольтні гібридні однофазні інвертори»" },
          brand: { type: ["string", "null"] },
          model: { type: "string", description: "Код моделі точно як у прайсі, без переносів рядка, напр. X1-HYB-5.0-LV" },
          name: { type: "string", description: "Бренд + модель + коротко тип/потужність" },
          dealer_price: { type: ["number", "null"], description: "«Ціна дилер» без ПДВ (рядок без «з ПДВ»)" },
          dealer_price_vat: { type: ["number", "null"], description: "«Ціна дилер» з ПДВ (рядок «… $ з ПДВ»), якщо є" },
          unit: { type: "string", enum: ["piece", "watt"], description: "watt — ціна за 1 Вт ($/Вт)" },
          watts: { type: ["number", "null"], description: "Потужність панелі у Вт (лише для сонячних панелей)" },
          currency: { type: "string", enum: ["USD", "UAH"] },
          hot_price: { type: "boolean", description: "Позиція зі сторінки HOT PRICE / «Топові ціни»" },
          preorder: { type: "boolean", description: "Позначено як передзамовлення / попереднє бронювання / очікується" },
        },
      },
    },
  },
} as const;

export const SUNFIX_INSTRUCTIONS = [
  "Це одна сторінка прайс-листа SUNFIX (сонячне обладнання). Є зображення сторінки і її текстовий шар (текст може бути розірваний по рядках).",
  "Витягни КОЖНУ товарну позицію з ціною. Не вигадуй позицій, яких немає на сторінці. Якщо товарів немає (обкладинка, зміст) — items: [].",
  "Ціна: бери колонку «Ціна дилер» (не «Ціна роздріб»). Число без «з ПДВ» → dealer_price; число з позначкою «з ПДВ» → dealer_price_vat.",
  "Якщо одна ціна (об'єднана клітинка) стосується кількох моделей — повтори її для кожної моделі.",
  "Ціни у форматі «0,17 $/Вт» → unit: watt, і вкажи watts з колонки «Потужність». Інакше unit: piece.",
  "Числа без пробілів-роздільників: «1 190 $» → 1190; «0,155» → 0.155. Валюта $ → USD, грн/₴ → UAH.",
  "Код моделі збирай з тексту, з'єднуючи перенесені частини (напр. «X1-HYB-5.0-» + «LV» → «X1-HYB-5.0-LV»). Бренд — з назви або заголовка (SolaX Power, Solis, Trina Solar, TW Solar, Sunport Power, SUNFIX…).",
  "Сторінки HOT PRICE («Топові ціни на топові позиції») → hot_price: true, ціна на плашці — dealer_price. Зірочка «попереднє бронювання» → preorder: true.",
].join("\n");

/** Ключ для зведення однакових моделей (HOT PRICE + таблиця). */
export function modelKey(model: string): string {
  return model.toUpperCase().replace(/[\s\-_./]/g, "");
}

/** Зводить позиції з усіх сторінок: одна модель — одна позиція, ціна — мінімальна з табличної та HOT PRICE. */
export function mergeSunfixItems(items: SunfixItem[]): Offer[] {
  const byKey = new Map<string, Offer>();
  for (const it of items) {
    const model = clean(it.model);
    if (!model || it.preorder) continue;
    if (!it.dealer_price && !it.dealer_price_vat) continue;
    // $/Вт одразу переводимо в ціну за штуку, щоб порівнювати з HOT PRICE (вона завжди за штуку)
    let noVat = it.dealer_price ?? undefined;
    let vat = it.dealer_price_vat ?? undefined;
    const watts = it.watts ?? wattsFromName(`${model} ${it.name}`);
    const perWatt = it.unit === "watt";
    if (perWatt && watts) {
      noVat = noVat && round2(noVat * watts);
      vat = vat && round2(vat * watts);
    }
    const offer: Offer = {
      supplier: "sunfix",
      rawName: clean(it.name) || model,
      model,
      brand: it.brand ? clean(it.brand) : undefined,
      section: clean(it.section) || undefined,
      priceNoVat: noVat,
      priceVat: vat,
      inStock: true,
      // потужність невідома — лишаємо $/Вт, normalize дасть попередження
      perWatt: perWatt && !watts ? true : undefined,
      watts,
      currency: it.currency,
    };
    if (!offer.priceNoVat && !offer.priceVat) continue;
    const key = modelKey(model);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, offer);
      continue;
    }
    const cheaper = (offer.priceNoVat ?? Infinity) < (prev.priceNoVat ?? Infinity);
    const base = it.hot_price ? prev : offer; // назва й розділ — з таблиці, не з плашки HOT PRICE
    byKey.set(key, {
      ...base,
      rawName: prev.rawName.length >= offer.rawName.length ? prev.rawName : offer.rawName,
      priceNoVat: cheaper ? offer.priceNoVat : prev.priceNoVat,
      // ПДВ-ціна — лише з того ж рядка, що й мінімальна без ПДВ
      priceVat: cheaper ? offer.priceVat : prev.priceVat,
      watts: prev.watts ?? offer.watts,
    });
  }
  return [...byKey.values()];
}

export interface RenderedPage {
  page: number;
  png: Buffer;
  text: string;
}

/** Рендер PDF у PNG посторінково + текстовий шар (poppler-utils: pdftoppm, pdftotext). */
export async function renderPdf(pdf: Buffer, dpi = RENDER_DPI): Promise<RenderedPage[]> {
  const dir = await mkdtemp(join(tmpdir(), "sunfix-"));
  try {
    const file = join(dir, "price.pdf");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, pdf);
    await run("pdftoppm", ["-png", "-r", String(dpi), file, join(dir, "p")], { maxBuffer: 1 << 26 });
    const pngs = (await readdir(dir)).filter((f) => /^p-\d+\.png$/.test(f)).sort();
    const pages: RenderedPage[] = [];
    for (const f of pngs) {
      const page = Number(f.match(/(\d+)/)![1]);
      const { stdout } = await run("pdftotext", ["-layout", "-f", String(page), "-l", String(page), file, "-"], { maxBuffer: 1 << 24 });
      pages.push({ page, png: await readFile(join(dir, f)), text: stdout });
    }
    return pages;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Сторінки без товарів: обкладинка, зміст. */
export function isServicePage(p: RenderedPage): boolean {
  return p.page === 1 || /Навігація по розділам/i.test(p.text);
}

async function pool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function extractSunfix(ai: AiClient, pages: RenderedPage[]): Promise<{ items: SunfixItem[]; warnings: string[] }> {
  const warnings: string[] = [];
  const results = await pool(pages.filter((p) => !isServicePage(p)), CONCURRENCY, async (p) => {
    try {
      const res = await ai.extract<{ items: SunfixItem[] }>(SUNFIX_INSTRUCTIONS, [
        { type: "image", png: p.png },
        { type: "text", text: `Сторінка ${p.page}. Текстовий шар:\n${p.text.replace(/[ \t]{3,}/g, "   ").slice(0, 12_000)}` },
      ], SUNFIX_SCHEMA as unknown as Record<string, unknown>);
      return res.items;
    } catch (err) {
      warnings.push(`SUNFIX, стор. ${p.page}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  });
  return { items: results.flat(), warnings };
}

export async function fetchSunfix(google: GoogleClient, ai: AiClient): Promise<SourceResult> {
  const files = await google.listFolder(SUNFIX_FOLDER_ID, "SUNFIX");
  const file = files.find((f) => /^SUNFIX.*\.pdf$/i.test(f.name.trim()));
  if (!file) throw new Error("SUNFIX: у папці немає файлу SUNFIX*.pdf");
  const pages = await renderPdf(await google.download(file.id));
  const { items, warnings } = await extractSunfix(ai, pages);
  const offers = mergeSunfixItems(items);
  if (offers.length === 0) warnings.push("SUNFIX: не розпізнано жодної позиції");
  return { supplier: "sunfix", offers, origin: `${file.name} від ${file.modifiedTime.slice(0, 10)}`, warnings };
}
