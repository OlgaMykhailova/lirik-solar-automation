import { Bot, InlineKeyboard, type Context } from "grammy";
import type { CounterStore } from "../data/counters.js";
import { nextDocNumber } from "../data/counters.js";
import { CUSTOMER, FOPS } from "../data/fop.js";
import { generateAct } from "../generators/act.js";
import { generateInvoice } from "../generators/invoice.js";
import { generateWarranty } from "../generators/warranty.js";
import { generateWaybill } from "../generators/waybill.js";
import type { DocData, DocType, FopId } from "../types.js";
import { formatKop, parseQty, priceInKop, priceItems, totalKop } from "../utils/money.js";
import type { Session, SessionStore } from "./session.js";
import type { SendDocument } from "./telegram.js";

const DOC_LABEL: Record<DocType, string> = { invoice: "рахунок", waybill: "накладну", services: "рахунок і акт" };
const DOC_TITLE: Record<DocType, string> = { invoice: "рахунок на оплату", waybill: "видаткова накладна", services: "рахунок на оплату + акт виконаних робіт" };
const MAX_CUSTOMER = 300;

const mainMenu = () =>
  new InlineKeyboard()
    .text("Рахунок на товари", "doc:invoice")
    .row()
    .text("Накладна на товари", "doc:waybill")
    .row()
    .text("Рахунок + акт на послуги", "doc:services");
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
const qtyMenu = () => new InlineKeyboard().text("1", "qty:1").row().text("Скасувати", "cancel");
const moreMenu = (s: Session) =>
  new InlineKeyboard()
    .text(isServices(s) ? "Додати ще послугу" : "Додати ще товар", "more:add")
    .row()
    .text(isServices(s) ? "Всі послуги введені" : "Всі товари введені", "more:next")
    .row()
    .text("Скасувати", "cancel");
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
const namePrompt = (s: Session) => `Назва ${isServices(s) ? "послуги" : "товару"} №${s.items.length + 1}:`;

async function askItemName(ctx: Context, s: Session) {
  await ctx.reply(namePrompt(s), { reply_markup: cancelOnly() });
}

async function askPrice(ctx: Context, s: Session) {
  await ctx.reply(isServices(s) ? "Ціна за одну послугу в USD:" : "Ціна за одиницю в USD:", { reply_markup: cancelOnly() });
}

function summary(s: Session): string {
  const items = priceItems(s.items, s.rate ?? "0");
  const unit = isServices(s) ? "посл." : "шт";
  const lines = items.map(
    (it, i) => `${i + 1}. ${it.name}\n   ${it.qty} ${unit} × ${formatKop(it.priceKop)} = ${formatKop(it.sumKop)} грн`,
  );
  const fop = FOPS[s.fopId];
  return [
    `Документ: ${DOC_TITLE[s.docType]}`,
    `${fop.buttonLabel}, курс ${s.rate}`,
    `Замовник: ${s.customer ?? CUSTOMER}`,
    ...(s.docType === "waybill" ? [`Гарантійний талон: ${s.warranty ? "так" : "ні"}`] : []),
    "",
    ...lines,
    "",
    `Разом: ${formatKop(totalKop(items))} грн`,
  ].join("\n");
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

  bot.callbackQuery(/^doc:(invoice|waybill|services)$/, async (ctx) => {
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
    const items = priceItems(s.items, s.rate);
    const customer = s.customer ?? CUSTOMER;

    if (s.docType === "services") {
      const invoiceNumber = await nextDocNumber(counters, s.fopId, "invoice", date);
      const actNumber = await nextDocNumber(counters, s.fopId, "act", date);
      const invoiceData: DocData = { fop, number: invoiceNumber, date, customer, items };
      // обидва файли готуємо до надсилання, щоб не лишити рахунок без акту
      const invoice = await generateInvoice(invoiceData, { services: true });
      const act = await generateAct({ ...invoiceData, number: actNumber }, { invoiceNumber, invoiceDate: date });
      await sendDocument(chatId, invoice, `Рахунок на оплату ${invoiceNumber} ${sig}.docx`, `№ ${invoiceNumber}`);
      await sendDocument(chatId, act, `Акт виконаних робіт ${actNumber} ${sig}.docx`, `№ ${actNumber} (до рахунку № ${invoiceNumber})`);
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
        if (!text) return ctx.reply(isServices(s) ? "Введіть назву послуги:" : "Введіть назву товару:");
        s.draftName = text;
        s.step = "qty";
        await sessions.set(ctx.from.id, s);
        return ctx.reply(`Кількість${isServices(s) ? "" : ", шт"} (натисніть 1 або напишіть число):`, { reply_markup: qtyMenu() });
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
        s.items.push({ name: s.draftName ?? "", qty: s.draftQty ?? 1, priceUsd: text });
        delete s.draftName;
        delete s.draftQty;
        s.step = "more";
        await sessions.set(ctx.from.id, s);
        return ctx.reply(`Додано ${isServices(s) ? "послуг" : "товарів"}: ${s.items.length}. Що далі?`, { reply_markup: moreMenu(s) });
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
