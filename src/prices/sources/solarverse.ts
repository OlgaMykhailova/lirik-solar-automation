// Solar Verse: таблиця в Proton Docs (наскрізне шифрування, API немає).
// Headless-браузер відкриває публічне посилання (SOLARVERSE_URL; посилання не зберігаємо в коді, бо репозиторій публічний) → «Файл → Завантажити → Microsoft Excel (.xlsx)».
// Колонки: «Модель | Короткий опис | Наявність | Ціна з ПДВ, $ | Ціна без ПДВ*, $» (на аркуші BESS — «Ціна $»).
// Аркуш «ФМ» (панелі) — ціни за 1 Вт.
import { clean, findCol, isInStock, parseNumber } from "../normalize.js";
import type { Offer, SourceResult } from "../types.js";
import { type Cell, readWorkbook } from "./xlsx.js";


interface Layout {
  model: number;
  name: number;
  stock: number;
  noVat: number;
  vat: number;
}

function layout(row: string[]): Layout | null {
  const stock = findCol(row, /^Наявність$/i);
  if (stock < 0) return null;
  const vat = findCol(row, /(?<!бе)з\s+ПДВ/i);
  let noVat = findCol(row, /без\s+ПДВ/i);
  if (noVat < 0) noVat = findCol(row, /^Ціна\s*\$$/i);
  if (vat < 0 && noVat < 0) return null;
  const model = findCol(row, /^Модель$/i);
  const name = findCol(row, /Короткий опис/i);
  return { model: model >= 0 ? model : 0, name: name >= 0 ? name : 1, stock, noVat, vat };
}

export function parseSolarVerseSheet(title: string, rows: Cell[][]): Offer[] {
  const perWatt = /^ФМ$|модул|панел/i.test(title.trim());
  const offers: Offer[] = [];
  let lay: Layout | null = null;
  let group = "";
  for (const raw of rows) {
    const row = raw.map((c) => clean(c).replace(/﻿/g, "").trim());
    const next = layout(row);
    if (next) {
      lay = next;
      continue;
    }
    if (!lay) continue;
    const model = row[lay.model] ?? "";
    const name = row[lay.name] ?? "";
    if (!model && name) {
      group = name; // «SUNGROW», «Гібридні Інвертори Solis LV»
      continue;
    }
    if (!model || !name) continue;
    const noVat = lay.noVat >= 0 ? parseNumber(raw[lay.noVat]) : undefined;
    const vat = lay.vat >= 0 ? parseNumber(raw[lay.vat]) : undefined;
    offers.push({
      supplier: "solarverse",
      rawName: name,
      model,
      section: group ? `${title} / ${group}` : title,
      priceNoVat: noVat,
      priceVat: vat,
      inStock: isInStock(row[lay.stock]),
      perWatt: perWatt && ((noVat ?? vat ?? 99) < 5) ? true : undefined,
      currency: "USD",
    });
  }
  return offers;
}

export function parseSolarVerse(file: Buffer): Offer[] {
  return [...readWorkbook(file)].flatMap(([title, rows]) => parseSolarVerseSheet(title, rows));
}

/** Завантажує xlsx з Proton Docs. Потрібен playwright (Chromium) — лише в GitHub Actions / локально. */
export async function downloadSolarVerse(url = process.env.SOLARVERSE_URL): Promise<Buffer> {
  if (!url) throw new Error("Solar Verse: не задано SOLARVERSE_URL");
  const { chromium } = await import("playwright");
  // локально можна взяти встановлений Chrome: PLAYWRIGHT_CHANNEL=chrome
  const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  try {
    const ctx = await browser.newContext({ acceptDownloads: true, locale: "uk-UA", viewport: { width: 1400, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const editor = page.frameLocator('iframe[src*="docs-editor.proton.me"]');
    await editor.getByText(/^(Файл|File)$/).first().click({ timeout: 90_000 });
    await editor.getByText(/^(Завантажити|Download)$/).first().hover();
    const item = editor.getByText(/\.xlsx/i).first();
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 90_000 }), item.click({ timeout: 30_000 })]);
    const path = await download.path();
    const { readFile } = await import("node:fs/promises");
    return await readFile(path);
  } finally {
    await browser.close();
  }
}

export async function fetchSolarVerse(download: () => Promise<Buffer> = downloadSolarVerse): Promise<SourceResult> {
  const offers = parseSolarVerse(await download());
  const warnings = offers.length === 0 ? ["Solar Verse: не знайдено жодної позиції — змінилася структура таблиці?"] : [];
  return { supplier: "solarverse", offers, origin: "Proton Docs (xlsx)", warnings };
}
