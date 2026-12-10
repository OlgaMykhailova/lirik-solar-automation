// Звіт про оновлення цін для Telegram (HTML, до 4096 символів) і відправка в бот.
import type { Decision } from "./decide.js";
import type { MatchStats, PendingMatch } from "./matching.js";
import type { SupplierId } from "./types.js";

export const SUPPLIER_NAMES: Record<SupplierId, string> = {
  sunfix: "SUNFIX",
  dolya: "Dolya",
  helius: "Helius",
  solarverse: "Solar Verse",
  altek: "Altek",
  sucasna: "Сучасна Енергія",
};

export interface SourceStatus {
  supplier: SupplierId;
  ok: boolean;
  /** Позицій у прайсі / придатних (в наявності, з ціною) / зіставлених з асортиментом. */
  offers?: number;
  usable?: number;
  matched?: number;
  origin?: string;
  error?: string;
}

export interface ReportInput {
  dryRun: boolean;
  /** Чи записано колонки в таблицю (інакше MIN+% пораховано локально). */
  sheetWritten: boolean;
  sheetCopy?: boolean;
  sources: SourceStatus[];
  match: MatchStats;
  decisions: Decision[];
  pending: PendingMatch[];
  /** Позиції складу з «Доступно» > 0, яких не знайдено в асортименті. */
  warehouseUnmatched: string[];
  aiCostUsd: number;
  warnings: string[];
}

const LIMIT = 4000;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function money(n: number | undefined): string {
  return n === undefined ? "—" : `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

function short(name: string, max = 60): string {
  return name.length > max ? `${name.slice(0, max - 1)}…` : name;
}

function list(title: string, lines: string[], max: number): string[] {
  if (lines.length === 0) return [];
  const out = [`\n<b>${title}</b> (${lines.length})`, ...lines.slice(0, max)];
  if (lines.length > max) out.push(`… і ще ${lines.length - max}`);
  return out;
}

export function buildReport(r: ReportInput): string {
  const by = (a: Decision["action"]) => r.decisions.filter((d) => d.action === a);
  const changes = by("price");
  const auto = changes.filter((d) => !d.needsConfirm);
  const confirm = changes.filter((d) => d.needsConfirm);
  const out = by("out_of_stock");
  const keep = by("keep_stock");

  const head = [
    `<b>${r.dryRun ? "Оновлення цін — пробний запуск (сайт не змінено)" : "Оновлення цін"}</b>`,
    r.sheetWritten ? `Таблицю${r.sheetCopy ? " (копію)" : ""} оновлено: колонки постачальників і «Ціна сайту (авто)».` : "Таблицю не змінено: MIN+% пораховано локально за формулою таблиці.",
    "",
    "<b>Прайси</b>",
    ...r.sources.map((s) =>
      s.ok
        ? `✅ ${SUPPLIER_NAMES[s.supplier]}: ${s.usable ?? 0} в наявності, зіставлено ${s.matched ?? 0}${s.origin ? ` (${escapeHtml(short(s.origin, 50))})` : ""}`
        : `⚠️ ${SUPPLIER_NAMES[s.supplier]}: ${escapeHtml(short(s.error ?? "помилка", 120))} — колонки не змінено`,
    ),
    "",
    `<b>Зіставлення</b>: збережені ${r.match.cache}, код моделі ${r.match.exact}, AI ${r.match.ai}, сумнівні ${r.match.pending}, без відповідника ${r.match.unmatched}. AI: $${r.aiCostUsd.toFixed(3)}`,
    "",
    `<b>Підсумок</b>: нова ціна ${auto.length}, Deye/Longi на підтвердження ${confirm.length}, без змін ${by("unchanged").length}, «Немає в наявності» ${out.length}, на складі без прайсів ${keep.length}`,
  ];

  const changeLine = (d: Decision) =>
    `${escapeHtml(d.article)} ${escapeHtml(short(d.name, 50))}: ${money(d.oldPrice)} → ${money(d.newPrice)}${d.changePct !== undefined ? ` (${d.changePct > 0 ? "+" : ""}${d.changePct}%)` : ""}${
      d.changePct !== undefined && Math.abs(d.changePct) >= 25 ? " ❗" : ""
    }`;
  const byChange = (a: Decision, b: Decision) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0);

  const sections = [
    ...list("Найбільші зміни цін", [...auto].sort(byChange).map(changeLine), 12),
    ...list("Deye / Longi — чекають підтвердження", [...confirm].sort(byChange).map(changeLine), 8),
    ...list("Немає в жодного постачальника → «Немає в наявності»", out.map((d) => `${escapeHtml(d.article)} ${escapeHtml(short(d.name))}`), 10),
    ...list("Є на складі, немає в прайсах — не чіпаємо", keep.map((d) => `${escapeHtml(d.article)} ${escapeHtml(short(d.name))}`), 10),
    ...list(
      "Сумнівні відповідності — потрібне підтвердження",
      r.pending.map((p) => `${escapeHtml(short(p.offerName, 45))} ≟ ${escapeHtml(p.article)} ${escapeHtml(short(p.productName, 45))}`),
      8,
    ),
    ...list("Склад: не знайдено в асортименті", r.warehouseUnmatched.map((n) => escapeHtml(short(n))), 5),
    ...list("Попередження", r.warnings.map((w) => escapeHtml(short(w, 150))), 6),
  ];

  let text = head.join("\n");
  for (const line of sections) {
    if (text.length + line.length + 40 > LIMIT) {
      text += "\n… звіт скорочено, повний — у файлі запуску";
      break;
    }
    text += `\n${line}`;
  }
  return text;
}

/** Надсилає звіт отримувачам (за замовчуванням ALLOWED_USER_IDS). */
export async function sendReport(token: string, chatIds: number[], text: string): Promise<void> {
  for (const chat_id of chatIds) {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id, text, parse_mode: "HTML", disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Telegram sendMessage ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}
