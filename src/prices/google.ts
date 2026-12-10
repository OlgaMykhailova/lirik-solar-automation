// Доступ до Google Sheets / Drive для оновлення цін.
// Окремий refresh token (GOOGLE_PRICES_REFRESH_TOKEN, scopes spreadsheets + drive.readonly),
// щоб не зачіпати доставку документів (src/drive/oauth.ts, GOOGLE_REFRESH_TOKEN, scope drive.file).

const API = "https://www.googleapis.com";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export interface GoogleConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  size?: string;
}

export type Grid = string[][];
/** Значення клітинок як є (UNFORMATTED_VALUE): числа — числами, текст — текстом. */
export type Cell = string | number | boolean;
export type RawGrid = Cell[][];

export interface SheetMeta {
  title: string;
  sheetId: number;
  frozenColumnCount: number;
  columnCount: number;
}

export interface ValueRange {
  range: string;
  values: (string | number)[][];
}

export function googleConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GoogleConfig {
  const clientId = env.GOOGLE_CLIENT_ID;
  const clientSecret = env.GOOGLE_CLIENT_SECRET;
  const refreshToken = env.GOOGLE_PRICES_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Не задано GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_PRICES_REFRESH_TOKEN");
  }
  return { clientId, clientSecret, refreshToken };
}

async function failText(res: Response): Promise<string> {
  return `відповідь ${res.status}: ${(await res.text()).slice(0, 300)}`;
}

export class GoogleClient {
  private token?: { value: string; expiresAt: number };

  constructor(private cfg: GoogleConfig) {}

  async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
        refresh_token: this.cfg.refreshToken,
        grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = (await res.json()) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !data.access_token) {
      throw new Error(`вхід у Google (токен цін): ${data.error ?? res.status} ${data.error_description ?? ""}`.trim());
    }
    this.token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
    return this.token.value;
  }

  private async get(url: string, timeout = TIMEOUT_MS): Promise<Response> {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${await this.accessToken()}` },
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) throw new Error(`Google ${new URL(url).pathname}: ${await failText(res)}`);
    return res;
  }

  private async send(method: "POST" | "PUT", url: string, body: unknown): Promise<Response> {
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${await this.accessToken()}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS * 2),
    });
    if (!res.ok) throw new Error(`Google ${new URL(url).pathname}: ${await failText(res)}`);
    return res;
  }

  /** Аркуші з властивостями сітки (закріплені колонки, кількість колонок). */
  async sheetsMeta(spreadsheetId: string): Promise<SheetMeta[]> {
    const res = await this.get(`${SHEETS}/${spreadsheetId}?fields=sheets.properties(title,sheetId,gridProperties)`);
    const data = (await res.json()) as {
      sheets?: { properties: { title: string; sheetId: number; gridProperties?: { frozenColumnCount?: number; columnCount?: number } } }[];
    };
    return (data.sheets ?? []).map(({ properties: p }) => ({
      title: p.title,
      sheetId: p.sheetId,
      frozenColumnCount: p.gridProperties?.frozenColumnCount ?? 0,
      columnCount: p.gridProperties?.columnCount ?? 0,
    }));
  }

  /** Значення кількох діапазонів без форматування (числа — числами) або формули. */
  async batchGetRaw(spreadsheetId: string, ranges: string[], render: "UNFORMATTED_VALUE" | "FORMULA" = "UNFORMATTED_VALUE"): Promise<RawGrid[]> {
    if (ranges.length === 0) return [];
    const q = new URLSearchParams({ valueRenderOption: render, majorDimension: "ROWS" });
    for (const r of ranges) q.append("ranges", r);
    const res = await this.get(`${SHEETS}/${spreadsheetId}/values:batchGet?${q}`);
    const data = (await res.json()) as { valueRanges?: { values?: Cell[][] }[] };
    return (data.valueRanges ?? []).map((v) => v.values ?? []);
  }

  /** Запис значень (RAW: число — числом, "" — очистити клітинку). Повертає кількість оновлених клітинок. */
  async writeValues(spreadsheetId: string, data: ValueRange[]): Promise<number> {
    let cells = 0;
    for (let i = 0; i < data.length; i += 500) {
      const res = await this.send("POST", `${SHEETS}/${spreadsheetId}/values:batchUpdate`, {
        valueInputOption: "RAW",
        data: data.slice(i, i + 500),
      });
      cells += ((await res.json()) as { totalUpdatedCells?: number }).totalUpdatedCells ?? 0;
    }
    return cells;
  }

  /** Структурні зміни таблиці (вставка колонок, закріплення тощо). */
  async batchUpdate(spreadsheetId: string, requests: object[]): Promise<void> {
    if (requests.length === 0) return;
    await this.send("POST", `${SHEETS}/${spreadsheetId}:batchUpdate`, { requests });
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
