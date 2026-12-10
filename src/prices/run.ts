// Оркестрація щотижневого оновлення цін (крок 4: dry_run — сайт OpenCart не змінюється).
//
//   tsx src/prices/run.ts                      — лише читання: прайси → зіставлення → звіт (таблиця не змінюється)
//   tsx src/prices/run.ts --write --sheet <id> — записати колонки постачальників і «Ціна сайту (авто)» у копію таблиці
//   tsx src/prices/run.ts --write --live       — те саме в робочу таблицю «Ціни нові»
//   --only dolya,helius   — лише ці постачальники (решта колонок не змінюється)
//   --no-ai               — без OpenAI (SUNFIX пропускається, зіставлення — лише кеш і код моделі)
//   --telegram            — надіслати звіт у бот (ALLOWED_USER_IDS або PRICES_REPORT_CHAT_IDS)
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AiClient } from "./ai.js";
import {
  applyWrites,
  computeMinPlus,
  type CellWrite,
  planSupplierWrites,
  PRICES_SHEET_ID,
  readAssortment,
  readMinPlus,
  readRates,
  type SheetData,
  SUPPLIERS,
  type SupplierPrice,
  toValueRanges,
} from "./assortment.js";
import { decide } from "./decide.js";
import { GoogleClient, googleConfigFromEnv } from "./google.js";
import { type MatchInput, matchAll, type MatchStats, MemoryMatchStore, type PendingMatch, type Product, RedisMatchStore, redisFromEnv } from "./matching.js";
import { usableOffers } from "./normalize.js";
import { buildReport, sendReport, type SourceStatus, SUPPLIER_NAMES } from "./report.js";
import { fetchAltek } from "./sources/altek.js";
import { fetchDolya } from "./sources/dolya.js";
import { fetchHelius } from "./sources/helius.js";
import { fetchSolarVerse } from "./sources/solarverse.js";
import { fetchSucasna } from "./sources/sucasna.js";
import { fetchSunfix } from "./sources/sunfix.js";
import type { Offer, SourceResult, SupplierId } from "./types.js";
import { readWarehouse } from "./warehouse.js";

export interface RunOptions {
  write: boolean;
  spreadsheetId: string;
  only?: SupplierId[];
  ai: boolean;
  telegram: boolean;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Мінімальна ціна кожного постачальника по артикулу (кілька позицій прайсу → один товар). */
export function pricesByArticle(offers: Offer[], articles: (string | null)[]): Map<SupplierId, Map<string, SupplierPrice>> {
  const out = new Map<SupplierId, Map<string, SupplierPrice>>();
  offers.forEach((o, i) => {
    const art = articles[i];
    if (!art) return;
    if (!out.has(o.supplier)) out.set(o.supplier, new Map());
    const m = out.get(o.supplier)!;
    const prev = m.get(art);
    if (!prev || (o.priceNoVat ?? o.priceVat ?? Infinity) < (prev.noVat ?? prev.vat ?? Infinity)) {
      m.set(art, { noVat: o.priceNoVat, vat: o.priceVat });
    }
  });
  return out;
}

export async function run(opts: RunOptions) {
  const started = Date.now();
  const google = new GoogleClient(googleConfigFromEnv());
  const ai = opts.ai ? new AiClient() : undefined;
  const redis = redisFromEnv();
  const store = redis ? new RedisMatchStore(redis) : new MemoryMatchStore();
  const warnings: string[] = [];
  if (!redis) warnings.push("Redis не налаштовано: відповідності не збережуться між запусками");

  // 1) асортимент, курси, склад
  const [sheets, rates, warehouse] = await Promise.all([
    readAssortment(google, opts.spreadsheetId),
    readRates(google, opts.spreadsheetId),
    readWarehouse(google),
  ]);
  if (sheets.length === 0) throw new Error("У таблиці асортименту не знайдено аркушів з колонкою «MIN+%»");
  const products: Product[] = [];
  const seen = new Set<string>();
  for (const s of sheets) {
    for (const r of s.rows) {
      if (seen.has(r.article)) continue;
      seen.add(r.article);
      products.push({ article: r.article, maker: r.maker, name: r.name });
    }
  }
  console.log(`Асортимент: ${sheets.length} аркушів, ${products.length} товарів; склад: ${warehouse.length} позицій; курси: ${JSON.stringify(rates)}`);

  // 2) прайси (збій одного не зупиняє інших)
  const wanted = (opts.only ?? SUPPLIERS).filter((s) => s !== "sunfix" || ai);
  if (!ai && (opts.only ?? SUPPLIERS).includes("sunfix")) warnings.push("SUNFIX пропущено: запуск без AI");
  const fetchers: Record<SupplierId, () => Promise<SourceResult>> = {
    sunfix: () => fetchSunfix(google, ai!),
    dolya: () => fetchDolya(google),
    helius: () => fetchHelius(google),
    solarverse: () => fetchSolarVerse(),
    altek: () => fetchAltek(google),
    sucasna: () => fetchSucasna(),
  };
  const settled = await Promise.allSettled(wanted.map((s) => fetchers[s]()));
  const sources: SourceStatus[] = [];
  const offers: Offer[] = [];
  settled.forEach((res, i) => {
    const supplier = wanted[i]!;
    if (res.status === "rejected") {
      sources.push({ supplier, ok: false, error: errText(res.reason) });
      return;
    }
    const { offers: usable, warnings: w } = usableOffers(res.value.offers, { rates });
    warnings.push(...res.value.warnings, ...w);
    offers.push(...usable);
    sources.push({ supplier, ok: true, offers: res.value.offers.length, usable: usable.length, origin: res.value.origin });
    console.log(`${SUPPLIER_NAMES[supplier]}: ${res.value.offers.length} позицій, придатних ${usable.length}`);
  });

  // 3) зіставлення прайсів і складу
  const inputs: MatchInput[] = offers.map((o) => ({ ns: o.supplier, name: o.rawName, model: o.model, brand: o.brand, section: o.section }));
  const matched = await matchAll(inputs, products, store, ai, { onWarning: (w) => warnings.push(w) });
  const wh = await matchAll(
    warehouse.map((w) => ({ ns: "warehouse", name: w.name })),
    products,
    store,
    ai,
    { onWarning: (w) => warnings.push(w), fallbackAll: true },
  );
  const inWarehouse = new Set(wh.outcomes.map((o) => o.article).filter((a): a is string => !!a));
  const articles = matched.outcomes.map((o) => o.article);
  for (const s of sources) s.matched = new Set(articles.filter((a, i) => a && offers[i]!.supplier === s.supplier)).size;
  console.log(`Зіставлення: ${JSON.stringify(matched.stats)}; склад: ${JSON.stringify(wh.stats)}`);

  // 4) колонки постачальників (лише ті, чий прайс прочитано)
  const prices = pricesByArticle(offers, articles);
  for (const s of sources) if (s.ok && !prices.has(s.supplier)) prices.set(s.supplier, new Map());
  const missingBlocks = sources
    .filter((s) => s.ok)
    .flatMap((s) => sheets.filter((sh) => !sh.layout.blocks[s.supplier]).map((sh) => `${SUPPLIER_NAMES[s.supplier]} — «${sh.layout.title}»`));
  if (missingBlocks.length) warnings.push(`Немає колонок постачальника (запустіть price-setup): ${missingBlocks.join(", ")}`);
  const keepArticles = new Map<SupplierId, Set<string>>();
  for (const o of matched.outcomes) {
    if (!o.pending) continue;
    const ns = o.input.ns as SupplierId;
    if (!keepArticles.has(ns)) keepArticles.set(ns, new Set());
    keepArticles.get(ns)!.add(o.pending.article);
  }
  const keepSuppliers = new Set([...matched.incomplete] as SupplierId[]);
  for (const s of keepSuppliers) warnings.push(`${SUPPLIER_NAMES[s]}: частину позицій не зіставлено AI — старі ціни в його колонках не очищено`);
  const writes = planSupplierWrites(sheets, prices, { suppliers: keepSuppliers, articles: keepArticles });
  applyWrites(sheets, writes);

  let minPlus: Map<string, Map<number, number | undefined>>;
  if (opts.write) {
    const cells = await google.writeValues(opts.spreadsheetId, toValueRanges(writes));
    console.log(`Записано клітинок постачальників: ${cells}`);
    minPlus = await readMinPlus(google, opts.spreadsheetId, sheets);
    await writeAutoPrices(google, opts.spreadsheetId, sheets, minPlus, warnings);
  } else {
    minPlus = new Map(sheets.map((s) => [s.layout.title, new Map(s.rows.map((r) => [r.row, computeMinPlus(s.layout, r)]))]));
  }

  // 5) рішення і звіт
  const decisions = decide(
    sheets.flatMap((s) => s.rows.map((r) => ({ article: r.article, sheet: r.sheet, maker: r.maker, name: r.name, usd: r.usd, minPlus: minPlus.get(r.sheet)?.get(r.row), minPlusBefore: r.minPlus }))),
    inWarehouse,
  );
  const pending: PendingMatch[] = [...matched.outcomes, ...wh.outcomes].flatMap((o) => (o.pending ? [o.pending] : []));
  const stats: MatchStats = matched.stats;
  const report = buildReport({
    dryRun: true,
    sheetWritten: opts.write,
    sheetCopy: opts.write && opts.spreadsheetId !== PRICES_SHEET_ID,
    sources,
    match: stats,
    decisions,
    pending,
    warehouseUnmatched: wh.outcomes.filter((o) => !o.article).map((o) => o.input.name),
    aiCostUsd: ai?.costUsd() ?? 0,
    warnings,
  });

  mkdirSync("out", { recursive: true });
  const file = `out/prices-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(
    file,
    JSON.stringify(
      {
        options: opts,
        seconds: Math.round((Date.now() - started) / 1000),
        sources,
        match: stats,
        warehouse: wh.stats,
        ai: ai ? { model: ai.model, usage: ai.usage, costUsd: ai.costUsd() } : null,
        supplierCellWrites: writes.length,
        decisions,
        pending,
        matchedOffers: matched.outcomes.flatMap((o, i) =>
          o.article ? [{ article: o.article, supplier: o.input.ns, name: o.input.name, model: o.input.model, noVat: offers[i]!.priceNoVat, vat: offers[i]!.priceVat, via: o.source }] : [],
        ),
        warehouseMatches: wh.outcomes.map((o) => ({ name: o.input.name, article: o.article, via: o.source })),
        unmatchedOffers: matched.outcomes.filter((o) => !o.article && !o.pending).map((o) => ({ ns: o.input.ns, name: o.input.name, model: o.input.model })),
        warnings,
      },
      null,
      2,
    ),
  );
  console.log(`\n${report.replace(/<[^>]+>/g, "")}\n\nПовний звіт: ${file}`);

  if (opts.telegram) {
    const token = process.env.BOT_TOKEN;
    const ids = (process.env.PRICES_REPORT_CHAT_IDS ?? process.env.ALLOWED_USER_IDS ?? "")
      .split(/[,\s]+/)
      .map(Number)
      .filter((n) => Number.isFinite(n) && n !== 0);
    if (!token || ids.length === 0) throw new Error("Для --telegram потрібні BOT_TOKEN і ALLOWED_USER_IDS / PRICES_REPORT_CHAT_IDS");
    await sendReport(token, ids, report);
  }
  return { decisions, report, file };
}

/** «Ціна сайту (авто)» = MIN+% після запису (порожньо, якщо мінімуму немає). */
async function writeAutoPrices(
  google: GoogleClient,
  spreadsheetId: string,
  sheets: SheetData[],
  minPlus: Map<string, Map<number, number | undefined>>,
  warnings: string[],
): Promise<void> {
  const writes: CellWrite[] = [];
  for (const s of sheets) {
    if (s.layout.auto < 0) {
      warnings.push(`«${s.layout.title}»: немає колонки «Ціна сайту (авто)» (запустіть price-setup)`);
      continue;
    }
    for (const r of s.rows) {
      const v = minPlus.get(s.layout.title)?.get(r.row);
      const value = v ?? "";
      const cur = r.cells[s.layout.auto];
      if (value === "" ? cur === undefined || cur === "" : cur === value) continue;
      writes.push({ sheet: s.layout.title, row: r.row, col: s.layout.auto, value });
    }
  }
  if (writes.length) await google.writeValues(spreadsheetId, toValueRanges(writes));
}

async function main() {
  await import("dotenv/config");
  const { values } = parseArgs({
    options: {
      write: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      sheet: { type: "string" },
      only: { type: "string" },
      "no-ai": { type: "boolean", default: false },
      telegram: { type: "boolean", default: false },
    },
  });
  const spreadsheetId = values.sheet ?? process.env.PRICES_SHEET_ID ?? PRICES_SHEET_ID;
  if (values.write && spreadsheetId === PRICES_SHEET_ID && !values.live) {
    throw new Error("Запис у робочу таблицю «Ціни нові» — лише з прапорцем --live (для копії вкажіть --sheet <id>)");
  }
  const only = values.only?.split(",").map((s) => s.trim()) as SupplierId[] | undefined;
  const unknown = only?.filter((s) => !SUPPLIERS.includes(s));
  if (unknown?.length) throw new Error(`Невідомі постачальники: ${unknown.join(", ")} (є: ${SUPPLIERS.join(", ")})`);
  await run({ write: values.write!, spreadsheetId, only, ai: !values["no-ai"], telegram: values.telegram! });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(errText(err));
    process.exit(1);
  });
}
