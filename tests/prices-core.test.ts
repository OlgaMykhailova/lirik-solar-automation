import { afterEach, describe, expect, it, vi } from "vitest";
import { AiClient, type ResponsesApi } from "../src/prices/ai.js";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoogleClient, googleConfigFromEnv, quoteSheet, signedAssertion } from "../src/prices/google.js";
import { isInStock, normalizeOffer, parseNumber, usableOffers, wattsFromName } from "../src/prices/normalize.js";
import type { Offer } from "../src/prices/types.js";

afterEach(() => vi.unstubAllGlobals());

describe("parseNumber", () => {
  it.each([
    ["1 500", 1500],
    ["102,00", 102],
    ["0,167", 0.167],
    ["43 000,00", 43000],
    ["1,796.00", 1796],
    ["1.234.567", 1234567],
    ["0,17 $/Вт", 0.17],
    ["1 190 $", 1190],
    ["0,19*", 0.19],
    [" 31 050 ", 31050],
    [645, 645],
    ["$1,2 /пог.м", 1.2],
    ["106 ₴ /пог.м", 106],
    ["€940", 940],
  ])("%s → %s", (input, out) => expect(parseNumber(input)).toBe(out));

  it.each(["", "-", "Під запит", "0", 0, null, undefined])("%s → undefined", (input) => expect(parseNumber(input)).toBeUndefined());
});

describe("isInStock", () => {
  it.each(["є", "є в наявності", "В наявності", "Закінчуються", "На складі", "75 шт", "більше 200 шт", "3"])("«%s» = є", (s) => expect(isInStock(s)).toBe(true));
  it.each(["В дорозі", "в дорозі", "передзамовлення", "немає в наявності", "Під запит", "Під замовлення", "Дата прибуття - 24.12.2026", "0", "", "щось незрозуміле"])(
    "«%s» = немає",
    (s) => expect(isInStock(s)).toBe(false),
  );
});

describe("wattsFromName", () => {
  it.each([
    ["LR8-66HGD-620M", 620],
    ["Longi LR8-66НGD 615M bifacial", 615],
    ["Сонячна панель 625 W", 625],
    ["Longi 460Вт", 460],
    ["NEG19RC.20 640 Wp Ultra", 640],
    ["LR8-66HGD-620M (620W) LONGі", 620],
    ["JAM54D41/460LR FB", 460],
    ["Інвертор 5 кВт", undefined],
  ])("%s → %s", (name, w) => expect(wattsFromName(name)).toBe(w));
});

describe("normalizeOffer / usableOffers", () => {
  const base: Offer = { supplier: "sucasna", rawName: "Панель LR8-66HGD-620M", inStock: true, currency: "USD" };

  it("$/Вт × потужність", () => {
    expect(normalizeOffer({ ...base, perWatt: true, priceNoVat: 0.15, priceVat: 0.18 }).offer).toMatchObject({ priceNoVat: 93, priceVat: 111.6, watts: 620, perWatt: false });
  });

  it("$/Вт без потужності — без ціни й з попередженням", () => {
    const r = normalizeOffer({ ...base, rawName: "Панель без потужності", perWatt: true, priceNoVat: 0.15 });
    expect(r.offer.priceNoVat).toBeUndefined();
    expect(r.warning).toMatch(/потужність невідома/);
  });

  it("UAH / EUR → USD за курсом; без курсу — без ціни", () => {
    const rates = { UAH: 42, EUR: 0.8 };
    expect(normalizeOffer({ ...base, currency: "UAH", priceNoVat: 4200, priceVat: 5040 }, { rates }).offer).toMatchObject({ priceNoVat: 100, priceVat: 120, currency: "USD" });
    expect(normalizeOffer({ ...base, currency: "EUR", priceNoVat: 80 }, { rates }).offer).toMatchObject({ priceNoVat: 100, currency: "USD" });
    expect(normalizeOffer({ ...base, currency: "UAH", priceNoVat: 4200 }).warning).toMatch(/курс невідомий/);
  });

  it("лишає тільки наявні з ціною", () => {
    const { offers } = usableOffers([
      { ...base, priceNoVat: 100 },
      { ...base, priceNoVat: 100, inStock: false },
      { ...base },
      { ...base, priceNoVat: 1.2, unit: "пог.м" },
    ]);
    expect(offers).toHaveLength(1);
  });
});

describe("GoogleClient", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const SA = { clientEmail: "prices@lirik.iam.gserviceaccount.com", privateKey: PEM };
  const KEY_JSON = JSON.stringify({ type: "service_account", client_email: SA.clientEmail, private_key: PEM });
  type Call = { url: string; init: RequestInit };
  function stub(handler: (url: string) => unknown) {
    const calls: Call[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      const body = handler(url);
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => new TextEncoder().encode("XLSX").buffer };
    });
    return calls;
  }

  it("бере ключ службового акаунта з JSON у змінній або з файлу", () => {
    expect(googleConfigFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON: KEY_JSON })).toEqual(SA);
    const file = join(mkdtempSync(join(tmpdir(), "sa-")), "key.json");
    writeFileSync(file, KEY_JSON);
    expect(googleConfigFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON: file })).toEqual(SA);
  });

  it("пояснює, що старий токен цін більше не працює, і відкидає чужий JSON", () => {
    expect(() => googleConfigFromEnv({ GOOGLE_PRICES_REFRESH_TOKEN: "rt" })).toThrow(/службовий акаунт/);
    expect(() => googleConfigFromEnv({})).toThrow(/GOOGLE_SERVICE_ACCOUNT_JSON/);
    expect(() => googleConfigFromEnv({ GOOGLE_SERVICE_ACCOUNT_JSON: '{"type":"authorized_user"}' })).toThrow(/не ключ службового/);
  });

  it("підписує JWT ключем службового акаунта з потрібними scopes", () => {
    const jwt = signedAssertion(SA, 1_000);
    const [h, c, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toEqual({
      iss: SA.clientEmail,
      scope: "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.readonly",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_000,
      exp: 4_600,
    });
    expect(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(sig!, "base64url"))).toBe(true);
  });

  it("підказує, з якою адресою поділитися, коли файл недоступний", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.includes("oauth2")
        ? { ok: true, status: 200, json: async () => ({ access_token: "AT" }) }
        : { ok: false, status: 404, text: async () => "File not found" },
    );
    await expect(new GoogleClient(SA).download("F1")).rejects.toThrow(/поділіться ним з prices@lirik\.iam\.gserviceaccount\.com/);
  });

  it("входить як службовий акаунт, кешує токен і читає всі аркуші одним batchGet", async () => {
    const calls = stub((url) => {
      if (url.includes("oauth2")) return { access_token: "AT", expires_in: 3600 };
      if (url.includes("fields=sheets")) return { sheets: [{ properties: { title: "Зміст", sheetId: 0 } }, { properties: { title: "Інвертори Гібридні", sheetId: 1 } }] };
      if (url.includes("values:batchGet")) return { valueRanges: [{ values: [["a", 1], [null, "b"]] }] };
      return {};
    });
    const g = new GoogleClient(SA);
    const sheets = await g.readAllSheets("SHEET", (t) => t !== "Зміст");
    expect([...sheets]).toEqual([["Інвертори Гібридні", [["a", "1"], ["", "b"]]]]);
    const tokenCalls = calls.filter((c) => c.url.includes("oauth2"));
    expect(tokenCalls).toHaveLength(1);
    const body = new URLSearchParams(String(tokenCalls[0]!.init.body));
    expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(body.get("assertion")?.split(".")).toHaveLength(3);
    const batch = calls.find((c) => c.url.includes("batchGet"))!;
    expect(new URL(batch.url).searchParams.getAll("ranges")).toEqual(["'Інвертори Гібридні'"]);
    expect((batch.init.headers as Record<string, string>).authorization).toBe("Bearer AT");
  });

  it("шукає файли в папці зі спільними дисками, найновіші першими", async () => {
    const calls = stub((url) => (url.includes("oauth2") ? { access_token: "AT" } : { files: [{ id: "F1", name: "Електро_Дилер.xlsx" }] }));
    const g = new GoogleClient(SA);
    const files = await g.listFolder("FOLDER", "Електро_Дилер");
    expect(files[0]!.id).toBe("F1");
    const url = new URL(calls[1]!.url);
    expect(url.searchParams.get("q")).toBe("'FOLDER' in parents and trashed = false and name contains 'Електро_Дилер'");
    expect(url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(url.searchParams.get("orderBy")).toBe("modifiedTime desc");
  });

  it("quoteSheet екранує апостроф", () => expect(quoteSheet("Комплекти «Все в Одному» О'К")).toBe("'Комплекти «Все в Одному» О''К'"));
});

describe("AiClient", () => {
  function fake(outputs: unknown[], usage = { input_tokens: 1_000_000, output_tokens: 100_000, input_tokens_details: { cached_tokens: 500_000 } }) {
    const bodies: Record<string, unknown>[] = [];
    const responses: ResponsesApi = {
      create: async (body) => {
        bodies.push(body);
        return { status: "completed", output_text: JSON.stringify(outputs.shift()), usage };
      },
    };
    return { responses, bodies };
  }

  it("Responses API + json_schema, рахує токени й вартість", async () => {
    const { responses, bodies } = fake([{ items: [] }]);
    const ai = new AiClient({ responses, model: "gpt-6-luna" });
    await ai.extract("інструкції", [{ type: "image", png: Buffer.from("PNG") }, { type: "text", text: "текст" }], { type: "object" });
    expect(bodies[0]).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "low" },
      text: { format: { type: "json_schema", strict: true } },
      input: [{ role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${Buffer.from("PNG").toString("base64")}` }, { type: "input_text", text: "текст" }] }],
    });
    // 0.5M свіжих × $0.10 + 0.5M кешованих × $0.01 + 0.1M вихідних × $0.50
    expect(ai.costUsd()).toBeCloseTo(0.05 + 0.005 + 0.05, 6);
  });

  it("зупиняється на межі витрат", async () => {
    const { responses } = fake([{ items: [] }, { items: [] }]);
    const ai = new AiClient({ responses, model: "gpt-6-luna", maxCostUsd: 0.1 });
    await ai.extract("i", [{ type: "text", text: "t" }], {});
    await expect(ai.extract("i", [{ type: "text", text: "t" }], {})).rejects.toThrow(/межу витрат/);
  });

  it("неповна відповідь — помилка", async () => {
    const ai = new AiClient({ responses: { create: async () => ({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }) } });
    await expect(ai.extract("i", [], {})).rejects.toThrow(/max_output_tokens/);
  });

  it("match відкидає вигадані артикули й чужі індекси", async () => {
    const { responses } = fake([
      { matches: [
        { index: 0, article: "A1", confidence: "high" },
        { index: 1, article: "ВИГАДАНИЙ", confidence: "high" },
        { index: 7, article: "A1", confidence: "high" },
      ] },
    ]);
    const ai = new AiClient({ responses });
    const res = await ai.match([{ index: 0, name: "x" }, { index: 1, name: "y" }], [{ article: "A1", name: "Товар" }]);
    expect(res).toEqual([
      { index: 0, article: "A1", confidence: "high" },
      { index: 1, article: null, confidence: "low" },
    ]);
  });
});
