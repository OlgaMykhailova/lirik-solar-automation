// Зіставлення позицій постачальників (і складу) з товарами асортименту:
// 1) збережена відповідність у Redis (лише рішення AI); 2) точний збіг коду моделі; 3) пакетно OpenAI з confidence.
// Певні відповіді AI зберігаються; сумнівні — у чергу на підтвердження менеджеру і до підтвердження не використовуються.
import { Redis } from "@upstash/redis";
import type { AiClient, MatchCandidate, MatchResult } from "./ai.js";

export interface Product {
  article: string;
  maker: string;
  name: string;
}

export interface MatchInput {
  /** Простір ключів кешу: id постачальника або «warehouse». */
  ns: string;
  name: string;
  model?: string;
  brand?: string;
  section?: string;
}

export type MatchSource = "cache" | "exact" | "ai";

export interface PendingMatch {
  ns: string;
  key: string;
  offerName: string;
  article: string;
  productName: string;
  confidence: "medium" | "low";
}

export interface MatchOutcome {
  input: MatchInput;
  key: string;
  article: string | null;
  source?: MatchSource;
  /** Відповідь AI, що потребує підтвердження (article тоді null). */
  pending?: PendingMatch;
}

export interface MatchStats {
  total: number;
  cache: number;
  exact: number;
  ai: number;
  pending: number;
  /** Без кандидатів за брендом — до AI не йшли. */
  noBrand: number;
  /** Уцінка / демо / відновлені — пропущено. */
  notNew: number;
  unmatched: number;
  aiRequests: number;
}

export interface MatchResultAll {
  outcomes: MatchOutcome[];
  stats: MatchStats;
  /** Простори (постачальники), де частину позицій не перевірено AI (без AI, збій, межа витрат): їхні колонки не очищаємо. */
  incomplete: Set<string>;
}

export interface MatchStore {
  get(keys: string[]): Promise<(string | null)[]>;
  set(key: string, value: string, ttlSec?: number): Promise<void>;
  addPending(p: PendingMatch): Promise<void>;
}

export const NONE = "none";
/** Значення кешу для сумнівної пари: «?<артикул>» — до підтвердження не використовується і AI повторно не питаємо. */
export const PENDING_PREFIX = "?";
const NONE_TTL_SEC = 30 * 24 * 3600;
const PENDING_TTL_SEC = 60 * 24 * 3600;

export class MemoryMatchStore implements MatchStore {
  readonly data = new Map<string, string>();
  readonly pending: PendingMatch[] = [];
  async get(keys: string[]) {
    return keys.map((k) => this.data.get(k) ?? null);
  }
  async set(key: string, value: string) {
    this.data.set(key, value);
  }
  async addPending(p: PendingMatch) {
    this.pending.push(p);
  }
}

export class RedisMatchStore implements MatchStore {
  constructor(private redis: Redis) {}
  async get(keys: string[]) {
    const out: (string | null)[] = [];
    for (let i = 0; i < keys.length; i += 500) {
      const part = keys.slice(i, i + 500);
      if (part.length) out.push(...(await this.redis.mget<(string | null)[]>(...part)).map((v) => (v == null ? null : String(v))));
    }
    return out;
  }
  async set(key: string, value: string, ttlSec?: number) {
    if (ttlSec) await this.redis.set(key, value, { ex: ttlSec });
    else await this.redis.set(key, value);
  }
  async addPending(p: PendingMatch) {
    await this.redis.set(`match-pending:${p.key.replace(/^match:/, "")}`, JSON.stringify(p), { ex: PENDING_TTL_SEC });
  }
}

/** Redis з KV_REST_API_* (Vercel) або UPSTASH_REDIS_REST_*; null — не налаштовано. */
export function redisFromEnv(env: NodeJS.ProcessEnv = process.env): Redis | null {
  const url = env.KV_REST_API_URL ?? env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN ?? env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? new Redis({ url, token }) : null;
}

// Кирилиця, схожа на латиницю, у кодах моделей («LR8-66НGD» з кириличною Н).
const LOOKALIKE: Record<string, string> = { А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", Х: "X", І: "I", У: "Y" };

/** Код моделі для порівняння: верхній регістр, кирилиця→латиниця, без пробілів, дефісів і крапок. */
export function normCode(s: string): string {
  return s
    .toUpperCase()
    .replace(/[АВЕКМНОРСТХІУ]/g, (ch) => LOOKALIKE[ch] ?? ch)
    .replace(/[^A-Z0-9]/g, "");
}

// Загальні слова з літер і цифр, що не є кодом конкретної моделі.
const GENERIC = new Set(["LIFEPO4", "LIFEPO", "MC4", "IP65", "IP66", "IP67", "WIFI", "RS485", "CAN", "4G", "N-TYPE"].map(normCode));

/**
 * Кандидати в коди моделей з назви: слова, де є і літера, і цифра, довжиною від 5 символів після нормалізації
 * («SUN-6K-SG05LP1-EU», «LR7-72HGD-620M», «AF6K-SLP»). Параметри на кшталт «460Вт» / «100Аг» сюди не потрапляють.
 */
export function codeTokens(name: string): string[] {
  const out = new Set<string>();
  for (const word of name.split(/[\s,;()[\]«»"'+]+/)) {
    const code = normCode(word);
    if (code.length < 5 || !/[A-Z]/.test(code) || !/\d/.test(code) || GENERIC.has(code)) continue;
    // число з одиницею виміру — не код моделі: «460Вт» → 460BT, «620W», «100Ah», «11,8kWh»
    if (/^\d+[A-Z]{1,3}$/.test(code)) continue;
    out.add(code);
  }
  return [...out];
}

/** Ключ кешу для позиції: код моделі, якщо він є, інакше нормалізована назва. */
export function cacheKey(input: MatchInput): string {
  const base = input.model ? `m:${normCode(input.model)}` : `n:${input.name.toLowerCase().replace(/\s+/g, " ").trim()}`;
  return `match:${input.ns}:${base}`.slice(0, 300);
}

/** Бренди товару з колонки «Виробник» («Deye\nLongi Solar» → deye, longi). */
export function makerWords(maker: string): string[] {
  return maker
    .split(/[\n,/+]+/)
    .map((m) => m.trim().toLowerCase().split(/\s+/)[0] ?? "")
    .filter((w) => w.length >= 2);
}

function haystack(input: MatchInput): string {
  return `${input.brand ?? ""} ${input.section ?? ""} ${input.model ?? ""} ${input.name}`.toLowerCase();
}

function offerLabel(input: MatchInput): string {
  return input.model ? `${input.model} — ${input.name}` : input.name;
}

/** Індекс кодів моделей асортименту: код → артикули. */
export function buildCodeIndex(products: Product[]): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const p of products) {
    for (const t of codeTokens(p.name)) {
      if (!index.has(t)) index.set(t, new Set());
      index.get(t)!.add(p.article);
    }
  }
  return index;
}

/** Уцінка, відновлений (RFB), демо, б/у — не новий товар: у зіставлення не йде зовсім. */
export const NOT_NEW = /\bRFB\d*\b|refurb|уцін|б\/у|[\s_-]demo\b|\bdemo\b|демо|вітрин/i;
/** Аксесуар «для інверторів X»: код збігається, але товар інший — вирішує AI. */
const ACCESSORY = /(^|[\s(])(для|for)\s/i;

/** Точний збіг: усі коди позиції, що є в асортименті, вказують на один і той самий товар. */
export function exactMatch(input: MatchInput, index: Map<string, Set<string>>): string | null {
  // аксесуар «для інверторів X», уцінка / відновлений (RFB) — не той самий товар, хоч код і збігається: вирішує AI
  if (ACCESSORY.test(`${input.model ?? ""} ${input.name}`) || NOT_NEW.test(`${input.model ?? ""} ${input.name}`)) return null;
  // «model» буває кодом моделі (Dolya) — тоді збіг лише за ним, або внутрішнім номером постачальника (Altek) — тоді за назвою
  const whole = normCode(input.model ?? "");
  const modelIsCode = whole.length >= 5 && /[A-Z]/.test(whole) && /\d/.test(whole);
  const tokens = modelIsCode ? [whole, ...codeTokens(input.model!)] : codeTokens(input.name);
  const hits = new Set<string>();
  for (const t of tokens) {
    const arts = index.get(t);
    if (!arts) continue;
    if (arts.size > 1) return null;
    hits.add([...arts][0]!);
  }
  return hits.size === 1 ? [...hits][0]! : null;
}

/** Товари асортименту, чий бренд згадано в позиції. */
export function brandCandidates(input: MatchInput, products: Product[]): Product[] {
  const h = haystack(input);
  return products.filter((p) => makerWords(p.maker).some((w) => h.includes(w)));
}

export interface MatchOptions {
  /** Позицій в одному запиті до AI. */
  batchSize?: number;
  /** Скільки запитів до AI одночасно. */
  concurrency?: number;
  onWarning?: (w: string) => void;
  /** Бренд у назві не знайдено — давати AI весь асортимент (для короткого списку складу). */
  fallbackAll?: boolean;
}

export async function matchAll(
  inputs: MatchInput[],
  products: Product[],
  store: MatchStore,
  ai: AiClient | undefined,
  opts: MatchOptions = {},
): Promise<MatchResultAll> {
  const stats: MatchStats = { total: inputs.length, cache: 0, exact: 0, ai: 0, pending: 0, noBrand: 0, notNew: 0, unmatched: 0, aiRequests: 0 };
  const articles = new Map(products.map((p) => [p.article, p]));
  const index = buildCodeIndex(products);
  const outcomes: MatchOutcome[] = inputs.map((input) => ({ input, key: cacheKey(input), article: null }));

  // 1) кеш
  const cached = await store.get(outcomes.map((o) => o.key));
  const rest: MatchOutcome[] = [];
  outcomes.forEach((o, i) => {
    if (NOT_NEW.test(`${o.input.model ?? ""} ${o.input.name}`)) {
      stats.notNew++;
      return;
    }
    const v = cached[i];
    if (v === NONE) {
      o.source = "cache";
      stats.cache++;
    } else if (v?.startsWith(PENDING_PREFIX) && articles.has(v.slice(1))) {
      const article = v.slice(1);
      o.pending = { ns: o.input.ns, key: o.key, offerName: offerLabel(o.input), article, productName: articles.get(article)!.name, confidence: "medium" };
      stats.pending++;
    } else if (v && articles.has(v)) {
      o.article = v;
      o.source = "cache";
      stats.cache++;
    } else {
      rest.push(o);
    }
  });

  // 2) точний код моделі
  const toAi: { o: MatchOutcome; cands: Product[] }[] = [];
  for (const o of rest) {
    const art = exactMatch(o.input, index);
    if (art) {
      o.article = art;
      o.source = "exact";
      stats.exact++; // не кешуємо: перерахунок безкоштовний, а правило може уточнитися
      continue;
    }
    let cands = brandCandidates(o.input, products);
    if (cands.length === 0 && opts.fallbackAll) cands = products;
    if (cands.length === 0) stats.noBrand++;
    else toAi.push({ o, cands });
  }

  // 3) AI пакетами: позиції з однаковим набором кандидатів (бренд) — в один запит
  const incomplete = new Set<string>();
  if (!ai) for (const { o } of toAi) incomplete.add(o.input.ns);
  if (ai && toAi.length) {
    const groups = new Map<string, { o: MatchOutcome; cands: Product[] }[]>();
    for (const item of toAi) {
      const g = item.cands.map((c) => c.article).join(",");
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push(item);
    }
    const batchSize = opts.batchSize ?? 40;
    const jobs: { items: MatchOutcome[]; cands: MatchCandidate[] }[] = [];
    for (const items of groups.values()) {
      const cands = items[0]!.cands.map((c) => ({ article: c.article, name: c.name }));
      for (let i = 0; i < items.length; i += batchSize) jobs.push({ items: items.slice(i, i + batchSize).map((x) => x.o), cands });
    }
    let next = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped && next < jobs.length) {
        const job = jobs[next++]!;
        let results: MatchResult[];
        try {
          stats.aiRequests++;
          results = await ai.match(
            job.items.map((o, index) => ({ index, name: [o.input.brand, o.input.model, o.input.name].filter(Boolean).join(" | ") })),
            job.cands,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          opts.onWarning?.(`Зіставлення AI: ${msg}`);
          if (/межу витрат/.test(msg)) stopped = true;
          for (const o of job.items) incomplete.add(o.input.ns);
          continue;
        }
        for (const r of results) {
          const o = job.items[r.index];
          if (!o || o.source) continue;
          if (r.article && r.confidence === "high") {
            o.article = r.article;
            o.source = "ai";
            stats.ai++;
            await store.set(o.key, r.article);
          } else if (r.article) {
            o.pending = {
              ns: o.input.ns,
              key: o.key,
              offerName: offerLabel(o.input),
              article: r.article,
              productName: articles.get(r.article)?.name ?? "",
              confidence: r.confidence === "medium" ? "medium" : "low",
            };
            stats.pending++;
            await store.addPending(o.pending);
            await store.set(o.key, PENDING_PREFIX + r.article, PENDING_TTL_SEC);
          } else {
            // «немає відповідника»: певне — на 30 днів, непевне — на тиждень (щоб не платити щоразу)
            o.source = "ai";
            await store.set(o.key, NONE, r.confidence === "low" ? 7 * 24 * 3600 : NONE_TTL_SEC);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 4, jobs.length) }, worker));
    for (const job of jobs.slice(next)) for (const o of job.items) incomplete.add(o.input.ns);
  }

  stats.unmatched = outcomes.filter((o) => !o.article).length;
  return { outcomes, stats, incomplete };
}
