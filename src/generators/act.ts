import { AlignmentType, BorderStyle, Document, Packer, Paragraph, Table, TableCell, TableLayoutType, TableRow, WidthType } from "docx";
import { PLACE } from "../data/fop.js";
import type { DocData } from "../types.js";
import { formatKop, totalKop } from "../utils/money.js";
import { amountInWords, kyivDateParts, longDate } from "../utils/words.js";
import { PAGE, cell, para, run, scaleWidths, table } from "./shared.js";

const S = 22;
const SMALL = 18;
const SIGN = "___________________";
const NAME_BLANK = "_______________";

export interface ActBasis {
  invoiceNumber: string;
  invoiceDate: Date;
}

const none = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const NO_BORDERS = { top: none, bottom: none, left: none, right: none };

function plainCell(lines: Paragraph[], width: number): TableCell {
  return new TableCell({ width: { size: width, type: WidthType.DXA }, borders: NO_BORDERS, children: lines });
}

function twoColumns(left: Paragraph[], right: Paragraph[]): Table {
  const w = scaleWidths([50, 50]);
  return new Table({
    width: { size: w[0]! + w[1]!, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    columnWidths: w,
    borders: { ...NO_BORDERS, insideHorizontal: none, insideVertical: none },
    rows: [new TableRow({ children: [plainCell(left, w[0]!), plainCell(right, w[1]!)] })],
  });
}

const line = (text: string, size = S, opts: { bold?: boolean; after?: number } = {}) => para(text, { size, bold: opts.bold, after: opts.after ?? 0 });

export async function generateAct(data: DocData, basis: ActBasis): Promise<Buffer> {
  const { fop, items } = data;
  const total = totalKop(items);
  const totalText = formatKop(total);
  const d = kyivDateParts(data.date);
  const shortDate = `${d.day}.${d.month}.${d.year}`;
  const b = kyivDateParts(basis.invoiceDate);

  const approve = twoColumns(
    [line("ЗАТВЕРДЖУЮ", S, { bold: true }), line(`ФОП ${fop.fullName}`), line(`${SIGN} ${fop.signature}`, S, { after: 120 })],
    [line("ЗАТВЕРДЖУЮ", S, { bold: true }), line("Замовник"), line(`${SIGN} ${NAME_BLANK}`, S, { after: 120 })],
  );

  const w = scaleWidths([5, 41, 12, 13, 14, 15]);
  const head = ["№", "Найменування робіт", "Кількість", "Одиниці виміру", "Ціна, грн.", "Сума, грн."];
  const rows = [
    new TableRow({ tableHeader: true, children: head.map((h, i) => cell(h, w[i]!, S, { bold: true, align: AlignmentType.CENTER })) }),
    ...items.map(
      (it, idx) =>
        new TableRow({
          children: [
            cell(String(idx + 1), w[0]!, S, { align: AlignmentType.CENTER }),
            cell(it.name, w[1]!, S),
            cell(String(it.qty), w[2]!, S, { align: AlignmentType.CENTER }),
            cell("послуга", w[3]!, S, { align: AlignmentType.CENTER }),
            cell(formatKop(it.priceKop), w[4]!, S, { align: AlignmentType.RIGHT }),
            cell(formatKop(it.sumKop), w[5]!, S, { align: AlignmentType.RIGHT }),
          ],
        }),
    ),
  ];

  const intro =
    `Ми, що нижче підписалися, Виконавець ФІЗИЧНА ОСОБА – ПІДПРИЄМЕЦЬ ${fop.fullName.toUpperCase()}, ` +
    `реєстраційний номер облікової картки платника податків ${fop.taxId}, з одного боку, і Замовник ${data.customer}, з іншого боку, ` +
    `склали цей акт про те, що Виконавцем було виконано такі роботи згідно з Рахунком № ${basis.invoiceNumber} ` +
    `від «${b.day}» ${b.monthGen} ${b.year} року:`;

  const signatures = twoColumns(
    [
      line("Від Виконавця*", S, { bold: true }),
      line(`${SIGN} ${fop.signature}`, S, { after: 40 }),
      line("*Відповідальний за здійснення господарської операції і правильність її оформлення", 16, { after: 40 }),
      line(shortDate, S, { after: 120 }),
      line(`ФОП ${fop.fullName}`, SMALL, { bold: true }),
      line(`Реєстраційний номер облікової картки платника податків: ${fop.taxId}`, SMALL),
      line(fop.address, SMALL),
      line(`${fop.iban} в ${fop.bank}, МФО ${fop.mfo}`, SMALL),
      line(`email: ${fop.email}`, SMALL),
      line(`Телефон: ${fop.contactPhone}`, SMALL),
    ],
    [line("Від Замовника", S, { bold: true }), line(`${SIGN} ${NAME_BLANK}`, S, { after: 40 }), line(shortDate, S)],
  );

  const doc = new Document({
    sections: [
      {
        properties: { page: PAGE },
        children: [
          approve,
          para("АКТ", { size: 28, bold: true, align: AlignmentType.CENTER, before: 240, after: 0 }),
          para("здавання-приймання виконаної роботи", { size: S, bold: true, align: AlignmentType.CENTER, after: 0 }),
          para(`№ ${data.number} від ${longDate(data.date)}`, { size: S, bold: true, align: AlignmentType.CENTER, after: 240 }),
          para(intro, { size: S, align: AlignmentType.JUSTIFIED, after: 200 }),
          table(w, rows),
          para([run(`Всього: ${totalText}`, S, true)], { align: AlignmentType.RIGHT, before: 80, after: 160 }),
          para(`Загальна вартість робіт склала ${totalText} грн. без ПДВ (${amountInWords(total)}).`, { size: S }),
          para("Замовник претензій по обсягу, якості та строкам виконання робіт не має.", { size: S }),
          para(`Місце складання: ${PLACE}`, { size: S, after: 360 }),
          signatures,
        ],
      },
    ],
  });
  return Packer.toBuffer(doc);
}
