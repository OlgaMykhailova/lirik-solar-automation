import { Bot, InlineKeyboard, type Context } from "grammy";
import type { CounterStore } from "../data/counters.js";
import { nextDocNumber } from "../data/counters.js";
import { CUSTOMER, FOPS } from "../data/fop.js";
import { generateAct } from "../generators/act.js";
import { generateInvoice } from "../generators/invoice.js";
import { generateWarranty } from "../generators/warranty.js";
import { generateWaybill } from "../generators/waybill.js";
import type { DocData, DocType, Fop, FopId, PricedItem } from "../types.js";
import { UNITS, UNIT_PIECE, UNIT_SERVICE, formatKop, parseQty, priceInKop, priceItems, totalKop } from "../utils/money.js";
import type { Session, SessionStore } from "./session.js";
import type { SendDocument } from "./telegram.js";

const DOC_LABEL: Record<DocType, string> = { invoice: "рахунок", waybill: "накладну", services: "рахунок і акт", bundle: "універсальний комплект" };
const DOC_TITLE: Record<DocType, string> = {
  invoice: "рахунок на оплату",
  waybill: "видаткова накладна",
  services: "рахунок на оплату + акт виконаних робіт",
  bundle: "універсальний комплект документів",
};
const MAX_CUSTOMER = 300;
const MAX_UNIT = 20;

const mainMenu = () =>
  new InlineKeyboard()
    .text("Рахунок на товари", "doc:invoice")
    .row()
    .text("Накладна на товари", "doc:waybill")
    .row()
    .text("Рахунок + акт на послуги", "doc:services")
    .row()
    .text("Універсальний комплект документів", "doc:bundle");
const fopMenu = () =>
  new InlineKeyboard()
    .text(FOPS.neskhodovskyi.buttonLabel, "fop:neskhodovskyi")
    .row()
    .text(FOPS.drizhenko.buttonLabel, "fop:drizhenko")
    .row()
    .text("Скасувати", "cancel");
const cancelOnly = () => new InlineKeyboard().text("Скасувати", "cancel");
const customerMenu = () =>
  new InlineKeyboard().text(CUSTOMER, "cust:end").text("Ввести назву", "cust:name").row().text("Скасувати", "cancel");
const unitMenu = () =>
  new InlineKeyboard()
    .text(UNITS[0]!, "unit:0")
    .text(UNITS[1]!, "unit:1")
    .row()
    .text(UNITS[2]!, "unit:2")
    .text(UNITS[3]!, "unit:3")
    .row()
    .text("Скасувати", "cancel");
const qtyMenu = () => new InlineKeyboard().text("1", "qty:1").row().text("Скасувати", "cancel");
const moreMenu = (s: Session) => {
  const [add, done] =
    s.docType === "bundle"
      ? ["Додати ще позицію", "Всі позиції введені"]
      : isServices(s)
        ? ["Додати ще послугу", "Всі послуги введені"]
        : ["Додати ще товар", "Всі товари введені"];
  return new InlineKeyboard().text(add, "more:add").row().text(done, "more:next").row().text("Скасувати", "cancel");
};
const warrantyMenu = () =>
  new InlineKeyboard().text("Так", "warranty:yes").text("Ні", "warranty:no").row().text("Скасувати", "cancel");
const confirmMenu = () => new InlineKeyboard().text("Згенерувати", "gen").text("Скасувати", "cancel");

interface Deps {
  token: string;
  allowedIds: number[];
  sessions: SessionStore;
  counters: CounterStore;
  sendDocument: SendDocument;
}

export function parseAllowedIds(raw: string | undefined): number[] {
  return (raw ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

const isServices = (s: Session) => s.docType === "services";
const defaultUnit = (s: Session) => (isServices(s) ? UNIT_SERVICE : UNIT_PIECE);
const draftUnit = (s: Session) => s.draftUnit ?? defaultUnit(s);

const unitKey = (u: string) => u.toLowerCase().replace(/[\s.]/g, "");
// «Послуга», «шт.» чи «м.пог.» мають потрапити в ті самі документи, що й кнопки
export function normalizeUnit(text: string): string {
  return UNITS.find((u) => unitKey(u) === unitKey(text)) ?? text;
}

function namePrompt(s: Session): string {
  const what = s.docType === "bundle" ? "товару або послуги" : isServices(s) ? "послуги" : "товару";
  return `Назва ${what} №${s.items.length + 1}:`;
}

async function askItemName(ctx: Context, s: Session) {
  await ctx.reply(namePrompt(s), { reply_markup: cancelOnly() });
}

async function askQty(ctx: Context, s: Session) {
  const unit = draftUnit(s);
  const suffix = unit === UNIT_SERVICE ? "" : `, ${unit}`;
  await ctx.reply(`Кількість${suffix} (натисніть 1 або напишіть число):`, { reply_markup: qtyMenu() });
}

async function askPrice(ctx: Context, s: Session) {
  await ctx.reply(draftUnit(s) === UNIT_SERVICE ? "Ціна за одну послугу в USD:" : "Ціна за одиницю в USD:", { reply_markup: cancelOnly() });
}

interface KitParts {
  goods: PricedItem[];
  services: PricedItem[];
  pieces: PricedItem[];
}

function splitKit(items: PricedItem[]): KitParts {
  return {
    goods: items.filter((it) => it.unit !== UNIT_SERVICE),
    services: items.filter((it) => it.unit === UNIT_SERVICE),
    pieces: items.filter((it) => it.unit === UNIT_PIECE),
  };
}

function kitPlan(items: PricedItem[]): string {
  const { goods, services, pieces } = splitKit(items);
  const parts = [`рахунок (${items.length} поз.)`];
  if (goods.length) parts.push(`накладна (${goods.length} поз.)`);
  if (services.length) parts.push(`акт (${services.length} поз.)`);
  if (pieces.length) parts.push(`гарантійний талон (${pieces.length} поз.)`);
  return `Буде створено: ${parts.join(", ")}`;
}

function summary(s: Session): string {
  const items = priceItems(s.items, s.rate ?? "0");
  const lines = items.map(
    (it, i) =>
      `${i + 1}. ${it.name}\n   ${it.qty} ${it.unit === UNIT_SERVICE ? "посл." : it.unit} × ${formatKop(it.priceKop)} = ${formatKop(it.sumKop)} грн`,
  );
  const fop = FOPS[s.fopId];
  return [
    `Документ: ${DOC_TITLE[s.docType]}`,
    `${fop.buttonLabel}, курс ${s.rate}`,
    `Замовник: ${s.customer ?? CUSTOMER}`,
    ...(s.docType === "waybill" ? [`Гарантійний талон: ${s.warranty ? "так" : "ні"}`] : []),
    ...(s.docType === "bundle" ? [kitPlan(items)] : []),
    "",
    ...lines,
    "",
    `Разом: ${formatKop(totalKop(items))} грн`,
  ].join("\n");
}

interface OutFile {
  buffer: Buffer;
  filename: string;
  caption: string;
}

// Рахунок на всі позиції; накладна, акт і гарантійний талон лише на свої позиції.
async function buildKit(counters: CounterStore, fopId: FopId, fop: Fop, date: Date, customer: string, items: PricedItem[]): Promise<OutFile[]> {
  const sig = fop.signature.replace(/\.+$/, "");
  const { goods, services, pieces } = splitKit(items);
  const base = { fop, date, customer };
  const invoiceNumber = await nextDocNumber(counters, fopId, "invoice", date);
  const files: OutFile[] = [
    { buffer: await generateInvoice({ ...base, number: invoiceNumber, items }), filename: `Рахунок на оплату ${invoiceNumber} ${sig}.docx`, caption: `№ ${invoiceNumber}` },
  ];
  if (goods.length) {
    const n = await nextDocNumber(counters, fopId, "waybill", date);
    files.push({ buffer: await generateWaybill({ ...base, number: n, items: goods }), filename: `Видаткова накладна ${n} ${sig}.docx`, caption: `№ ${n}` });
  }
  if (services.length) {
    const n = await nextDocNumber(counters, fopId, "act", date);
    const buffer = await generateAct({ ...base, number: n, items: services }, { invoiceNumber, invoiceDate: date });
    files.push({ buffer, filename: `Акт виконаних робіт ${n} ${sig}.docx`, caption: `№ ${n} (до рахунку № ${invoiceNumber})` });
  }
  if (pieces.length) {
    const n = await nextDocNumber(counters, fopId, "warranty", date);
    files.push({ buffer: await generateWarranty({ ...base, number: n, items: pieces }), filename: `Гарантійний талон ${n} ${sig}.docx`, caption: `№ ${n}` });
  }
  return files;
}

export function createBot({ token, allowedIds, sessions, counters, sendDocument }: Deps): Bot {
  // Без цього перший API-виклик іде як відповідь на вебхук, Vercel завершує запит
  // і може зупинити функцію до закінчення генерації документа.
  const bot = new Bot(token, { client: { canUseWebhookReply: () => false } });

  // bot.catch у grammY працює лише для long polling; на вебхуці помилка інакше дала б 500 і ретраї від Telegram
  bot.use(async (ctx, next) => {
    try {
      const id = ctx.from?.id;
      if (!id || !allowedIds.includes(id)) {
        if (ctx.chat) await ctx.reply("Доступ закрито.").catch(() => undefined);
        return;
      }
      if (await sessions.seenUpdate(ctx.update.update_id)) return;
      await next();
    } catch (err) {
      console.error("Помилка обробки оновлення:", err);
      const reason = err instanceof Error ? err.message : String(err);
      await ctx.reply(`Сталася помилка: ${reason.slice(0, 200)}\nСпробуйте ще раз: /start`).catch(() => undefined);
    }
  });

  const start = async (ctx: Context) => {
    if (ctx.from) await sessions.clear(ctx.from.id);
    await ctx.reply("Що згенерувати?", { reply_markup: mainMenu() });
  };
  bot.command("start", start);
  bot.command("cancel", start);

  bot.callbackQuery("cancel", async (ctx) => {
    await ctx.answerCallbackQuery();
    await sessions.clear(ctx.from.id);
    await ctx.reply("Скасовано.", { reply_markup: mainMenu() });
  });

  bot.callbackQuery(/^doc:(invoice|waybill|services|bundle)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const docType = ctx.match[1] as DocType;
    await sessions.set(ctx.from.id, { step: "fop", docType, fopId: "neskhodovskyi", items: [] });
    await ctx.reply(`Оберіть ФОП для документа (${DOC_LABEL[docType]}):`, { reply_markup: fopMenu() });
  });

  bot.callbackQuery(/^fop:(neskhodovskyi|drizhenko)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await sessions.get(ctx.from.id);
    if (!s) return ctx.reply("Сесія застаріла.", { reply_markup: mainMenu() });
    if (s.step !== "fop") return;
    s.fopId = ctx.match[1] as FopId;
    s.step = "customer";
    await sessions.set(ctx.from.id, s);
    await ctx.reply(s.docType === "waybill" ? "Покупець:" : "Замовник:", { reply_markup: customerMenu() });
  });

  bot.callbackQuery(/^cust:(end|name)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await sessions.get(ctx.from.id);
    if (!s || s.step !== "customer") return;
    if (ctx.match[1] === "name") {
      s.step = "customerName";
      await sessions.set(ctx.from.id, s);
      return ctx.reply("Введіть назву організації або ПІБ так, як має бути в документі:", { reply_markup: cancelOnly() });
    }
    s.customer = CUSTOMER;
    s.step = "name";
    await sessions.set(ctx.from.id, s);
    await askItemName(ctx, s);
  });

  bot.callbackQuery(/^unit:([0-3])$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await sessions.get(ctx.from.id);
    if (!s || s.step !== "unit") return;
    s.draftUnit = UNITS[Number(ctx.match[1])];
    s.step = "qty";
    await sessions.set(ctx.from.id, s);
    await askQty(ctx, s);
  });

  bot.callbackQuery("qty:1", async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await sessions.get(ctx.from.id);
    if (!s || s.step !== "qty") return;
    s.draftQty = 1;
    s.step = "price";
    await sessions.set(ctx.from.id, s);
    await askPrice(ctx, s);
  });

  bot.callbackQuery(/^more:(add|next)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await sessions.get(ctx.from.id);
    if (!s || s.step !== "more") return;
    if (ctx.match[1] === "add") {
      s.step = "name";
      await sessions.set(ctx.from.id, s);
      await askItemName(ctx, s);
    } else {
      s.step = "rate";
      await sessions.set(ctx.from.id, s);
      await ctx.reply("Курс USD → UAH (наприклад 41.5):", { reply_markup: cancelOnly() });
    }
  });

  bot.callbackQuery(/^warranty:(yes|no)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await sessions.get(ctx.from.id);
    if (!s || s.step !== "warranty") return;
    s.warranty = ctx.match[1] === "yes";
    s.step = "confirm";
    await sessions.set(ctx.from.id, s);
    await ctx.reply(summary(s), { reply_markup: confirmMenu() });
  });

  bot.callbackQuery("gen", async (ctx) => {
    await ctx.answerCallbackQuery();
    const s = await sessions.get(ctx.from.id);
    if (!s || s.step !== "confirm" || !s.rate) return ctx.reply("Нічого генерувати. /start");
    // видаляємо сесію до генерації, щоб подвійний клік не створив дубль
    await sessions.clear(ctx.from.id);
    const fop = FOPS[s.fopId];
    const sig = fop.signature.replace(/\.+$/, "");
    const date = new Date();
    const chatId = ctx.chat?.id ?? ctx.from.id;
    const items = priceItems(
      s.items.map((it) => ({ ...it, unit: it.unit ?? defaultUnit(s) })),
      s.rate,
    );
    const customer = s.customer ?? CUSTOMER;

    if (s.docType === "services" || s.docType === "bundle") {
      // усі файли готуємо до надсилання, щоб не лишити рахунок без решти комплекту
      const files = await buildKit(counters, s.fopId, fop, date, customer, items);
      for (const f of files) await sendDocument(chatId, f.buffer, f.filename, f.caption);
      await ctx.reply("Готово. Що далі?", { reply_markup: mainMenu() });
      return;
    }

    const number = await nextDocNumber(counters, s.fopId, s.docType, date);
    const data: DocData = { fop, number, date, customer, items };
    const buffer = s.docType === "invoice" ? await generateInvoice(data) : await generateWaybill(data);
    const filename = `${s.docType === "invoice" ? "Рахунок на оплату" : "Видаткова накладна"} ${number} ${sig}.docx`;
    await sendDocument(chatId, buffer, filename, `№ ${number}`);

    if (s.docType === "waybill" && s.warranty) {
      try {
        const warrantyNumber = await nextDocNumber(counters, s.fopId, "warranty", date);
        const warranty = await generateWarranty({ ...data, number: warrantyNumber });
        await sendDocument(chatId, warranty, `Гарантійний талон ${warrantyNumber} ${sig}.docx`, `№ ${warrantyNumber}`);
      } catch (err) {
        console.error("Помилка гарантійного талона:", err);
        const reason = err instanceof Error ? err.message : String(err);
        await ctx.reply(`Накладну надіслано, але гарантійний талон не вдалося створити: ${reason.slice(0, 200)}`);
      }
    }
    await ctx.reply("Готово. Що далі?", { reply_markup: mainMenu() });
  });

  bot.on("message:text", async (ctx) => {
    const s = await sessions.get(ctx.from.id);
    const text = ctx.message.text.trim();
    if (!s) return ctx.reply("Оберіть дію:", { reply_markup: mainMenu() });

    switch (s.step) {
      case "customerName": {
        if (!text) return ctx.reply("Введіть назву організації або ПІБ:");
        if (text.length > MAX_CUSTOMER) return ctx.reply(`Назва задовга (максимум ${MAX_CUSTOMER} символів). Введіть коротше:`);
        s.customer = text;
        s.step = "name";
        await sessions.set(ctx.from.id, s);
        return askItemName(ctx, s);
      }
      case "name": {
        if (!text) return ctx.reply(namePrompt(s));
        s.draftName = text;
        if (s.docType === "bundle") {
          s.step = "unit";
          await sessions.set(ctx.from.id, s);
          return ctx.reply("Одиниця виміру (натисніть або напишіть свою):", { reply_markup: unitMenu() });
        }
        s.step = "qty";
        await sessions.set(ctx.from.id, s);
        return askQty(ctx, s);
      }
      case "unit": {
        if (!text || text.length > MAX_UNIT) return ctx.reply(`Напишіть одиницю виміру (до ${MAX_UNIT} символів) або натисніть кнопку:`, { reply_markup: unitMenu() });
        s.draftUnit = normalizeUnit(text);
        s.step = "qty";
        await sessions.set(ctx.from.id, s);
        return askQty(ctx, s);
      }
      case "qty": {
        const qty = parseQty(text);
        if (qty === null) return ctx.reply("Введіть кількість цілим числом, наприклад 2:", { reply_markup: qtyMenu() });
        s.draftQty = qty;
        s.step = "price";
        await sessions.set(ctx.from.id, s);
        return askPrice(ctx, s);
      }
      case "price": {
        if (priceInKop(text, "1") === null) return ctx.reply("Введіть ціну числом (до 2 знаків після коми), наприклад 1150 або 1150,50:");
        s.items.push({ name: s.draftName ?? "", qty: s.draftQty ?? 1, priceUsd: text, unit: draftUnit(s) });
        delete s.draftName;
        delete s.draftQty;
        delete s.draftUnit;
        s.step = "more";
        await sessions.set(ctx.from.id, s);
        const what = s.docType === "bundle" ? "позицій" : isServices(s) ? "послуг" : "товарів";
        return ctx.reply(`Додано ${what}: ${s.items.length}. Що далі?`, { reply_markup: moreMenu(s) });
      }
      case "rate": {
        if (priceInKop("1", text) === null) return ctx.reply("Введіть курс числом (до 4 знаків після коми), наприклад 41.5:");
        s.rate = text;
        if (s.docType === "waybill") {
          s.step = "warranty";
          await sessions.set(ctx.from.id, s);
          return ctx.reply("Генерувати гарантійний талон?", { reply_markup: warrantyMenu() });
        }
        s.step = "confirm";
        await sessions.set(ctx.from.id, s);
        return ctx.reply(summary(s), { reply_markup: confirmMenu() });
      }
      default:
        return ctx.reply("Скористайтеся кнопками під повідомленням або /cancel.");
    }
  });

  return bot;
}
