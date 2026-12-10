// Тонкий клієнт OpenAI (Responses API + Structured Outputs) для розпізнавання прайсів і зіставлення товарів.
// Ключ обмежений: Responses працює, Chat Completions — ні. Модель — OPENAI_MODEL.
import OpenAI from "openai";

export const DEFAULT_MODEL = "gpt-6-luna";

/** Ціни $ за 1M токенів (developers.openai.com/api/docs/pricing, грудень 2026). */
const PRICING: Record<string, { input: number; cached: number; output: number }> = {
  "gpt-6-luna": { input: 0.1, cached: 0.01, output: 0.5 },
  "gpt-6.1-terra": { input: 1, cached: 0.1, output: 5 },
};

export type AiPart = { type: "text"; text: string } | { type: "image"; png: Buffer; detail?: "low" | "high" | "auto" };

export interface AiUsage {
  requests: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

/** Мінімальний інтерфейс client.responses, щоб у тестах підставляти заглушку. */
export interface ResponsesApi {
  create(body: Record<string, unknown>): Promise<{
    output_text?: string;
    status?: string;
    incomplete_details?: { reason?: string } | null;
    usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } } | null;
  }>;
}

export interface AiOptions {
  apiKey?: string;
  model?: string;
  /** Межа витрат на один запуск, $. Перевищення — помилка до наступного запиту. */
  maxCostUsd?: number;
  responses?: ResponsesApi;
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
}

export interface MatchCandidate {
  article: string;
  name: string;
}

export interface MatchItem {
  /** Індекс позиції постачальника в переданому списку. */
  index: number;
  name: string;
}

export interface MatchResult {
  index: number;
  /** Артикул з кандидатів або null, якщо відповідного товару немає. */
  article: string | null;
  confidence: "high" | "medium" | "low";
}

export class AiClient {
  readonly model: string;
  readonly usage: AiUsage = { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
  private responses: ResponsesApi;
  private maxCostUsd: number;
  private effort: NonNullable<AiOptions["reasoningEffort"]>;

  constructor(opts: AiOptions = {}) {
    this.model = opts.model ?? process.env.OPENAI_MODEL ?? DEFAULT_MODEL;
    this.maxCostUsd = opts.maxCostUsd ?? Number(process.env.OPENAI_MAX_COST_USD ?? 2);
    this.effort = opts.reasoningEffort ?? "low";
    if (opts.responses) {
      this.responses = opts.responses;
    } else {
      const apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY;
      if (!apiKey) throw new Error("Не задано OPENAI_API_KEY");
      const client = new OpenAI({ apiKey, timeout: 180_000, maxRetries: 2 });
      this.responses = client.responses as unknown as ResponsesApi;
    }
  }

  /** Вартість використаних токенів, $ (0, якщо ціни моделі невідомі). */
  costUsd(): number {
    const p = PRICING[this.model];
    if (!p) return 0;
    const fresh = this.usage.inputTokens - this.usage.cachedTokens;
    return (fresh * p.input + this.usage.cachedTokens * p.cached + this.usage.outputTokens * p.output) / 1_000_000;
  }

  /** Один запит зі структурованою відповіддю за JSON-схемою. */
  async json<T>(name: string, instructions: string, parts: AiPart[], schema: Record<string, unknown>): Promise<T> {
    if (this.costUsd() >= this.maxCostUsd) {
      throw new Error(`OpenAI: досягнуто межу витрат $${this.maxCostUsd} за запуск`);
    }
    const content = parts.map((p) =>
      p.type === "text"
        ? { type: "input_text", text: p.text }
        : { type: "input_image", image_url: `data:image/png;base64,${p.png.toString("base64")}`, detail: p.detail ?? "high" },
    );
    const res = await this.responses.create({
      model: this.model,
      instructions,
      input: [{ role: "user", content }],
      reasoning: { effort: this.effort },
      text: { format: { type: "json_schema", name, schema, strict: true } },
      store: false,
    });
    this.usage.requests++;
    this.usage.inputTokens += res.usage?.input_tokens ?? 0;
    this.usage.cachedTokens += res.usage?.input_tokens_details?.cached_tokens ?? 0;
    this.usage.outputTokens += res.usage?.output_tokens ?? 0;
    if (res.status && res.status !== "completed") {
      throw new Error(`OpenAI ${name}: відповідь неповна (${res.incomplete_details?.reason ?? res.status})`);
    }
    if (!res.output_text) throw new Error(`OpenAI ${name}: порожня відповідь`);
    return JSON.parse(res.output_text) as T;
  }

  /** Розпізнавання позицій прайсу (зображення сторінок і/або текст) за схемою. */
  extract<T>(instructions: string, parts: AiPart[], schema: Record<string, unknown>): Promise<T> {
    return this.json<T>("price_items", instructions, parts, schema);
  }

  /** Зіставлення позицій постачальника з товарами асортименту. */
  async match(items: MatchItem[], candidates: MatchCandidate[]): Promise<MatchResult[]> {
    if (items.length === 0) return [];
    const instructions =
      "Ти зіставляєш позиції з прайсу постачальника сонячного обладнання з товарами інтернет-магазину. " +
      "Для кожної позиції обери артикул товару магазину, який є ТОЧНО тією ж моделлю (той самий бренд, код моделі, потужність/ємність, модифікація). " +
      "Схожа, але інша модифікація (інший суфікс коду, інша потужність, з підігрівом / без, інше покоління GEN2/GEN3) — це НЕ збіг. " +
      "Аксесуар або запчастина «для» моделі (модуль Wi-Fi, кабель, стійка для…) — це НЕ сама модель. " +
      "Уцінений, відновлений (RFB), демо, б/у товар — це НЕ збіг з новим. " +
      "Якщо відповідного товару немає — article: null. confidence: high — код моделі збігається однозначно; medium — майже напевно; low — сумнівно.";
    const text =
      `Товари магазину (артикул | назва):\n${candidates.map((c) => `${c.article} | ${c.name}`).join("\n")}\n\n` +
      `Позиції постачальника (індекс | назва):\n${items.map((i) => `${i.index} | ${i.name}`).join("\n")}`;
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["matches"],
      properties: {
        matches: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["index", "article", "confidence"],
            properties: {
              index: { type: "integer" },
              article: { type: ["string", "null"] },
              confidence: { type: "string", enum: ["high", "medium", "low"] },
            },
          },
        },
      },
    };
    const res = await this.json<{ matches: MatchResult[] }>("matches", instructions, [{ type: "text", text }], schema);
    const known = new Set(candidates.map((c) => c.article));
    const asked = new Set(items.map((i) => i.index));
    // відкидаємо вигадані артикули й індекси
    return res.matches
      .filter((m) => asked.has(m.index))
      .map((m) => (m.article && !known.has(m.article) ? { ...m, article: null, confidence: "low" as const } : m));
  }
}
