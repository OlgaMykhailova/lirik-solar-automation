// Одноразове налаштування таблиці «Ціни нові» для оновлення цін:
// 1) вписати постачальників без колонок (Altek, Сучасна Енергія) у перші порожні блоки, що вже входять у формулу min;
// 2) додати колонку «Ціна сайту (авто)» одразу після «max» на кожному аркуші-категорії.
//
//   tsx scripts/price-setup.ts                        — лише показати план (нічого не змінює)
//   tsx scripts/price-setup.ts --apply --sheet <id>   — застосувати до копії таблиці
//   tsx scripts/price-setup.ts --apply --live         — застосувати до робочої таблиці
// Повторний запуск безпечний: вже додані блоки й колонка пропускаються.
import "dotenv/config";
import { parseArgs } from "node:util";
import { AUTO_PRICE_HEADER, colLetter, PRICES_SHEET_ID, readAssortment, SUPPLIER_LABELS } from "../src/prices/assortment.js";
import { GoogleClient, googleConfigFromEnv, quoteSheet, type ValueRange } from "../src/prices/google.js";
import { planSetup } from "../src/prices/setup.js";

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      sheet: { type: "string" },
    },
  });
  const id = values.sheet ?? PRICES_SHEET_ID;
  if (values.apply && id === PRICES_SHEET_ID && !values.live) {
    throw new Error("Зміни в робочій таблиці «Ціни нові» — лише з прапорцем --live (для копії вкажіть --sheet <id>)");
  }
  const google = new GoogleClient(googleConfigFromEnv());
  const sheets = await readAssortment(google, id);
  const plans = planSetup(sheets);

  for (const p of plans) {
    const parts = p.blocks.map((b) => `${SUPPLIER_LABELS[b.supplier].title} → ${colLetter(b.col)}:${colLetter(b.col + 1)}`);
    if (p.insertAuto !== undefined) parts.push(`«${AUTO_PRICE_HEADER}» → нова колонка ${colLetter(p.insertAuto)} (решта зсувається праворуч)`);
    if (p.noRoom.length) parts.push(`⚠️ немає порожнього блоку для: ${p.noRoom.map((s) => SUPPLIER_LABELS[s].title).join(", ")}`);
    console.log(`«${p.sheet}»: ${parts.length ? parts.join("; ") : "вже налаштовано"}`);
  }
  if (!values.apply) {
    console.log("\nНічого не змінено. Щоб застосувати: --apply --sheet <id копії> або --apply --live");
    return;
  }

  // 1) назви постачальників у рядках 1–2 (до вставки колонки, поки індекси ще ті самі)
  const headers: ValueRange[] = plans.flatMap((p) =>
    p.blocks.map((b) => ({
      range: `${quoteSheet(p.sheet)}!${colLetter(b.col)}1:${colLetter(b.col + 1)}2`,
      values: [
        [SUPPLIER_LABELS[b.supplier].title, ""],
        ["без ПДВ, $", "з ПДВ, $"],
      ],
    })),
  );
  if (headers.length) await google.writeValues(id, headers);

  // 2) колонка «Ціна сайту (авто)»: вставка зсуває формули таблиці автоматично
  const meta = new Map((await google.sheetsMeta(id)).map((m) => [m.title, m]));
  const requests: object[] = [];
  const autoHeaders: ValueRange[] = [];
  for (const p of plans) {
    if (p.insertAuto === undefined) continue;
    const m = meta.get(p.sheet)!;
    requests.push({
      insertDimension: { range: { sheetId: m.sheetId, dimension: "COLUMNS", startIndex: p.insertAuto, endIndex: p.insertAuto + 1 }, inheritFromBefore: true },
    });
    if (m.frozenColumnCount > p.insertAuto) {
      requests.push({
        updateSheetProperties: {
          properties: { sheetId: m.sheetId, gridProperties: { frozenColumnCount: m.frozenColumnCount + 1 } },
          fields: "gridProperties.frozenColumnCount",
        },
      });
    }
    const c = colLetter(p.insertAuto);
    autoHeaders.push({ range: `${quoteSheet(p.sheet)}!${c}1:${c}2`, values: [[AUTO_PRICE_HEADER], ["$"]] });
  }
  await google.batchUpdate(id, requests);
  if (autoHeaders.length) await google.writeValues(id, autoHeaders);
  console.log("\nГотово.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
