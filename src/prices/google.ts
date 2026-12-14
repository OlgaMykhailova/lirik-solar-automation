// Доступ до Google Sheets / Drive для оновлення цін.
// Вхід через службовий акаунт Google (GOOGLE_SERVICE_ACCOUNT_JSON): він бачить лише ті таблиці
// й папки, якими з його адресою поділилися вручну, а не весь Диск власника.
// Доставку документів ботом це не зачіпає (src/drive/oauth.ts, GOOGLE_REFRESH_TOKEN, scope drive.file).

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const API = "https://www.googleapis.com";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPES = ["https://www.googleapis.com/auth/spreadsheets", "https://www.googleapis.com/auth/drive.readonly"];
const TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export interface GoogleConfig {
  /** Адреса службового акаунта (…@….iam.gserviceaccount.com). */
  clientEmail: string;
  /** Приватний ключ із JSON-файлу ключа (PEM). */
  privateKey: string;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  size?: string;
}

export type Grid = string[][];

const ENV = "GOOGLE_SERVICE_ACCOUNT_JSON";

/**
 * GOOGLE_SERVICE_ACCOUNT_JSON — або вміст JSON-ключа службового акаунта (зручно для Vercel),
 * або шлях до цього файлу на комп'ютері (зручно для .env локально).
 */
export function googleConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GoogleConfig {
  const raw = env[ENV]?.trim();
  if (!raw) {
    if (env.GOOGLE_PRICES_REFRESH_TOKEN) {
      throw new Error(`Оновлення цін тепер входить у Google через службовий акаунт: задайте ${ENV} (див. README), GOOGLE_PRICES_REFRESH_TOKEN більше не використовується`);
    }
    throw new Error(`Не задано ${ENV} (ключ службового акаунта Google, див. README)`);
  }
  let text = raw;
  if (!raw.startsWith("{")) {
    try {
      text = readFileSync(raw, "utf8");
    } catch {
      throw new Error(`${ENV}: не вдалося прочитати файл ключа ${raw}`);
    }
  }
  let key: { type?: string; client_email?: string; private_key?: string };
  try {
    key = JSON.parse(text);
  } catch {
    throw new Error(`${ENV}: ключ не схожий на JSON-файл службового акаунта`);
  }
  if (key.type !== "service_account" || !key.client_email || !key.private_key) {
    throw new Error(`${ENV}: це не ключ службового акаунта (потрібні type=service_account, client_email, private_key)`);
  }
  return { clientEmail: key.client_email, privateKey: key.private_key };
}

async function failText(res: Response): Promise<string> {
  return `відповідь ${res.status}: ${(await res.text()).slice(0, 300)}`;
}

function b64url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64url");
}

/** Підписаний JWT для обміну на access token (OAuth 2.0 для службових акаунтів). */
export function signedAssertion(cfg: GoogleConfig, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(
    JSON.stringify({ iss: cfg.clientEmail, scope: SCOPES.join(" "), aud: TOKEN_URL, iat: nowSec, exp: nowSec + 3600 }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(cfg.privateKey))}`;
}

export class GoogleClient {
  private token?: { value: string; expiresAt: number };

  constructor(private cfg: GoogleConfig) {}

  /** Адреса, з якою треба ділитися таблицями й папками. */
  get email(): string {
    return this.cfg.clientEmail;
  }

  async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: signedAssertion(this.cfg),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = (await res.json()) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !data.access_token) {
      throw new Error(`вхід у Google (службовий акаунт ${this.cfg.clientEmail}): ${data.error ?? res.status} ${data.error_description ?? ""}`.trim());
    }
    this.token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }

  private async get(url: string, timeout = TIMEOUT_MS): Promise<Response> {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${await this.accessToken()}` },
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) {
      const hint =
        res.status === 403 || res.status === 404
          ? ` — можливо, цей файл чи папку не відкрито службовому акаунту: поділіться ним з ${this.cfg.clientEmail}`
          : "";
      throw new Error(`Google ${new URL(url).pathname}: ${await failText(res)}${hint}`);
    }
    return res;
  }

  /** Назви аркушів таблиці (у порядку вкладок). */
  async sheetTitles(spreadsheetId: string): Promise<{ title: string; sheetId: number }[]> {
    const res = await this.get(`${SHEETS}/${spreadsheetId}?fields=sheets.properties(title,sheetId)`);
    const data = (await res.json()) as { sheets?: { properties: { title: string; sheetId: number } }[] };
    return (data.sheets ?? []).map((s) => s.properties);
  }

  /** Значення кількох діапазонів (форматований текст, як бачить людина). */
  async batchGet(spreadsheetId: string, ranges: string[]): Promise<Grid[]> {
    if (ranges.length === 0) return [];
    const q = new URLSearchParams({ valueRenderOption: "FORMATTED_VALUE", majorDimension: "ROWS" });
    for (const r of ranges) q.append("ranges", r);
    const res = await this.get(`${SHEETS}/${spreadsheetId}/values:batchGet?${q}`);
    const data = (await res.json()) as { valueRanges?: { values?: unknown[][] }[] };
    return (data.valueRanges ?? []).map((v) => (v.values ?? []).map((row) => row.map((c) => (c == null ? "" : String(c)))));
  }

  /** Усі аркуші таблиці: назва → значення. */
  async readAllSheets(spreadsheetId: string, filter: (title: string) => boolean = () => true): Promise<Map<string, Grid>> {
    const titles = (await this.sheetTitles(spreadsheetId)).map((s) => s.title).filter(filter);
    const grids = await this.batchGet(spreadsheetId, titles.map(quoteSheet));
    return new Map(titles.map((t, i) => [t, grids[i] ?? []]));
  }

  /** Файли в папці Диску (включно зі спільними дисками), найновіші першими. */
  async listFolder(folderId: string, nameContains?: string): Promise<DriveFile[]> {
    let q = `'${folderId}' in parents and trashed = false`;
    if (nameContains) q += ` and name contains '${nameContains.replace(/['\\]/g, "\\$&")}'`;
    const files: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q,
        orderBy: "modifiedTime desc",
        pageSize: "200",
        fields: "nextPageToken,files(id,name,mimeType,modifiedTime,size)",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await this.get(`${API}/drive/v3/files?${params}`);
      const data = (await res.json()) as { files?: DriveFile[]; nextPageToken?: string };
      files.push(...(data.files ?? []));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return files;
  }

  /** Вміст файлу з Диску. */
  async download(fileId: string): Promise<Buffer> {
    const res = await this.get(`${API}/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`, DOWNLOAD_TIMEOUT_MS);
    return Buffer.from(await res.arrayBuffer());
  }
}

/** Назва аркуша як діапазон A1-нотації ('Назва аркуша'). */
export function quoteSheet(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}
