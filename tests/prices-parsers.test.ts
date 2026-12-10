import { readFileSync } from "node:fs";
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import { usableOffers } from "../src/prices/normalize.js";
import { parseAltek, parseAltekSheet } from "../src/prices/sources/altek.js";
import { parseDolya } from "../src/prices/sources/dolya.js";
import { parseHelius } from "../src/prices/sources/helius.js";
import { parseSolarVerse, parseSolarVerseSheet } from "../src/prices/sources/solarverse.js";
import { parseSucasna } from "../src/prices/sources/sucasna.js";
import { mergeSunfixItems, type SunfixItem } from "../src/prices/sources/sunfix.js";
import type { Offer } from "../src/prices/types.js";

// Фікстури синтетичні: структура як у реальних прайсах, ціни й назви змінені (репозиторій публічний).
const fx = (name: string) => readFileSync(new URL(`./fixtures/prices/${name}`, import.meta.url), "utf8");
const json = <T>(name: string) => JSON.parse(fx(name)) as T;
const byModel = (offers: Offer[], model: string) => offers.find((o) => o.model === model);
const byName = (offers: Offer[], part: string) => offers.find((o) => o.rawName.includes(part));

function xlsxOf(sheets: Record<string, (string | number)[][]>): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

describe("Dolya", () => {
  const offers = parseDolya(new Map(Object.entries(json<Record<string, string[][]>>("dolya.json"))));

  it("пропускає «Зміст» і читає кілька блоків шапки на аркуші", () => {
    expect(offers.map((o) => o.model)).toEqual([
      "00-0001",
      "00-0002",
      "LR8-66HGD-610M",
      "JAM54D41/460LR FB",
      "SUN-6K-SG05LP1-EU",
      "SUN-8K-SG06LP1-EU-AM2-P",
      "SUN-6K-SG04LP3-EU",
    ]);
  });

  it("бере USD з блоків «Ціна Дилер» (без ПДВ) і «Дилер в т.ч. ПДВ», а не $/Вт чи UAH", () => {
    expect(byModel(offers, "LR8-66HGD-610M")).toMatchObject({ priceNoVat: 76.25, priceVat: 91.5, watts: 610, inStock: true, currency: "USD" });
    expect(byModel(offers, "SUN-8K-SG06LP1-EU-AM2-P")).toMatchObject({ priceNoVat: 1000.4, priceVat: 1200.5, inStock: true });
    expect(byModel(offers, "00-0001")).toMatchObject({ priceNoVat: 600, priceVat: 710, inStock: true });
  });

  it("наявність: «В дорозі» / «немає» = немає; рядок серії задає розділ", () => {
    expect(byModel(offers, "SUN-6K-SG05LP1-EU")).toMatchObject({ inStock: false, section: "Інвертори Гібридні / Серія DEYE Низьковольтні" });
    expect(byModel(offers, "00-0002")!.inStock).toBe(false);
  });

  it("ціна 0 = ціни немає, позиція не потрапляє в придатні", () => {
    expect(byModel(offers, "SUN-6K-SG04LP3-EU")).toMatchObject({ priceNoVat: undefined, priceVat: undefined, inStock: true });
    expect(usableOffers(offers).offers.map((o) => o.model)).toEqual(["00-0001", "LR8-66HGD-610M", "SUN-8K-SG06LP1-EU-AM2-P"]);
  });
});

describe("Helius", () => {
  const offers = parseHelius(json<string[][]>("helius.json"));

  it("бере лише «Ціни в наявності»; передзамовлення = немає", () => {
    expect(byName(offers, "BOS-GPack5.1")).toMatchObject({ inStock: false, priceNoVat: undefined });
    expect(byName(offers, "SUN-16K-SG01LP1")).toMatchObject({ inStock: false, priceNoVat: undefined });
    expect(byName(offers, "BOS-G-PDU2")).toMatchObject({ inStock: true, priceNoVat: 700, priceVat: 810, brand: "Deye" });
    expect(byName(offers, "3U-HRACK")).toMatchObject({ inStock: true, priceNoVat: 350, priceVat: undefined, brand: "Deye" });
  });

  it("бренд переноситься вниз, назва категорії — розділ", () => {
    expect(byName(offers, "SUN-12K-SG05LP3")).toMatchObject({ brand: "Deye", section: "Інвертори гібридні", priceNoVat: 1400, priceVat: 1650 });
    expect(byName(offers, "S6-EH1P6K-L-PLUS")).toMatchObject({ brand: "Solis", priceNoVat: 700 });
    expect(byName(offers, "LR8-66HGD-620M")).toMatchObject({ brand: "LONGI", section: "Сонячні панелі", priceNoVat: 95 });
    expect(byName(offers, "EP6")).toMatchObject({ brand: "FOX", section: "АКБ" });
    expect(offers).toHaveLength(8);
  });
});

describe("Altek", () => {
  const sheets = json<Record<string, (string | number)[][]>>("altek.json");

  it("панелі: ціна дилера за модуль (а не за Вт), підзаголовки «м² | шт.» перемикають колонку", () => {
    const offers = parseAltekSheet("ФЕМ", sheets["ФЕМ"]!);
    expect(byName(offers, "LR8-66HGD-620M")).toMatchObject({ model: "1000002", brand: "Longi", priceNoVat: 96.1, inStock: true });
    expect(byName(offers, "Керамічна черепиця")).toMatchObject({ priceNoVat: 6.38, inStock: true });
    expect(byName(offers, "Пакування")).toMatchObject({ priceNoVat: undefined, inStock: false });
  });

  it("наявність: «N шт» = є, «Дата прибуття», «Під замовлення» = немає", () => {
    const fem = parseAltekSheet("ФЕМ", sheets["ФЕМ"]!);
    expect(byName(fem, "JKM-620N")!.inStock).toBe(false);
    const inv = parseAltekSheet("Інвертори+LiFePO4", sheets["Інвертори+LiFePO4"]!);
    expect(inv.map((o) => [o.rawName, o.priceNoVat, o.inStock])).toEqual([
      ["Atlas 6KW-48V", 400, true],
      ["Hypontech HES-5000 5KW", 780.5, false],
      ["Solplanet ASW8000-SH", 1100, true], // акційна ціна, не «стара»
    ]);
  });

  it("читає xlsx: «Кодтовару» без пробілу, ціна «З ПДВ», пропускає «Зміст» і аркуші без ціни дилера", () => {
    const { offers, skipped } = parseAltek(xlsxOf(sheets));
    expect(skipped).toEqual(["BESS"]);
    expect(byName(offers, "Запобіжник")).toMatchObject({ priceVat: 2.9, priceNoVat: undefined, inStock: true, section: "Захист+лічильники" });
    expect(offers).toHaveLength(8);
  });
});

describe("Solar Verse", () => {
  const sheets = json<Record<string, (string | number)[][]>>("solarverse.json");

  it("BESS: «Ціна $» без ПДВ, «Під запит» = ціни немає, «В дорозі» = немає", () => {
    const offers = parseSolarVerseSheet("BESS", sheets.BESS!);
    expect(byModel(offers, "GE-F240-BC-2-A3")).toMatchObject({ priceNoVat: 33000, priceVat: 38000, inStock: true, section: "BESS / DEYE" });
    expect(byModel(offers, "GE-F60")!.inStock).toBe(false);
    expect(byModel(offers, "ST255CS-2H")).toMatchObject({ priceNoVat: undefined, priceVat: undefined });
  });

  it("ФМ: ціни за Вт перераховуються в ціну за штуку з потужності в назві", () => {
    const offers = parseSolarVerseSheet("ФМ", sheets["ФМ"]!);
    expect(byModel(offers, "LR7-60HVH-540M")).toMatchObject({ perWatt: true, priceNoVat: 0.18, priceVat: 0.2, inStock: true });
    const usable = usableOffers(offers).offers;
    expect(usable).toEqual([expect.objectContaining({ model: "LR7-60HVH-540M", priceNoVat: 97.2, priceVat: 108, watts: 540, perWatt: false })]);
  });

  it("читає xlsx, чистить BOM і переноси в моделі", () => {
    const offers = parseSolarVerse(xlsxOf(sheets));
    expect(byModel(offers, "S6-EH3P10K02-NV-YD-L")).toMatchObject({ priceNoVat: 1300, priceVat: 1500, inStock: true, section: "Гібридні інвертори / Гібридні Інвертори Solis LV" });
    expect(offers).toHaveLength(7);
  });
});

describe("Сучасна Енергія", () => {
  const offers = parseSucasna(fx("sucasna.html"));
  const named = (part: string) => byName(offers, part)!;

  it("розділ — з заголовка над таблицею, бренд — з data-brand, шапка пропускається", () => {
    expect(offers.map((o) => [o.rawName, o.section, o.brand])).toEqual([
      ["Longi LR8-66HGD-620M bifacial", "ФОТОМОДУЛІ", "longi"],
      ["Tongwei TWMNH-66HD 635 W Bifacial", "ФОТОМОДУЛІ", "longi"],
      ["KBE SOLAR DB+ 6 мм Чорний", "КАБЕЛЬ ДЛЯ СОНЯЧНИХ СИСТЕМ", "kbe"],
      ["Deye SUN-12K-SG04LP3-EU", "ІНВЕРТОРИ", "deye"],
      ["Deye SUN-5K-SG03LP1-EU", "ІНВЕРТОРИ", "deye"],
      ["Huawei SUN2000-12KTL-M5", "ІНВЕРТОРИ", "huawei"],
    ]);
  });

  it("наявність = сума span.loc-qty; «під замовлення» = немає", () => {
    expect(offers.map((o) => o.inStock)).toEqual([true, false, true, true, false, true]);
    expect(named("SUN-12K")).toMatchObject({ priceNoVat: 1450, priceVat: 1740, currency: "USD" });
  });

  it("панелі: «$0,15» без позначки — за Вт, × потужність з назви", () => {
    expect(named("LR8-66HGD-620M")).toMatchObject({ perWatt: true, priceNoVat: 0.15, watts: 620 });
    expect(byName(usableOffers(offers).offers, "LR8-66HGD-620M")).toMatchObject({ priceNoVat: 93, priceVat: 111.6, perWatt: false });
  });

  it("євро — EUR; ціна «/пог.м» — не за штуку, у придатні не йде", () => {
    expect(named("Huawei")).toMatchObject({ currency: "EUR", priceNoVat: 900, priceVat: 1080 });
    expect(named("KBE")).toMatchObject({ unit: "пог.м", priceNoVat: 1.1, perWatt: undefined });
    const { offers: usable, warnings } = usableOffers(offers, { rates: { EUR: 0.9 } });
    expect(usable.map((o) => [o.rawName, o.priceNoVat])).toEqual([
      ["Longi LR8-66HGD-620M bifacial", 93],
      ["Deye SUN-12K-SG04LP3-EU", 1450],
      ["Huawei SUN2000-12KTL-M5", 1000],
    ]);
    expect(warnings).toEqual(["sucasna: ціна за пог.м, не за штуку — пропущено «KBE SOLAR DB+ 6 мм Чорний»"]);
  });
});

describe("SUNFIX (зведення відповідей OpenAI)", () => {
  const offers = mergeSunfixItems(json<SunfixItem[]>("sunfix-items.json"));

  it("HOT PRICE нижча за табличну — береться вона, назва й розділ — з таблиці", () => {
    expect(byModel(offers, "X1-HYB-5.0-LV")).toMatchObject({
      priceNoVat: 650,
      priceVat: undefined, // ПДВ-ціна з таблиці не відповідає ціні HOT PRICE
      section: "Низьковольтні гібридні однофазні інвертори",
      rawName: "SolaX Power X1-HYB-5.0-LV гібридний однофазний інвертор 5 кВт",
      inStock: true,
    });
    expect(byModel(offers, "X1-HYB-6.0-LV")).toMatchObject({ priceNoVat: 780, priceVat: 936 });
  });

  it("панелі $/Вт → за штуку, порівняння з HOT PRICE за штуку", () => {
    expect(byModel(offers, "TWMNH-66HD625")).toMatchObject({ priceNoVat: 90, watts: 625 }); // 0.15 × 625 = 93.75 > 90
    expect(byModel(offers, "TWMNH-66HD630")).toMatchObject({ priceNoVat: 94.5, watts: 630, perWatt: undefined });
    expect(byModel(offers, "NEG19RC.20 615 Wp BIFACIAL")).toMatchObject({ priceNoVat: 98.4, watts: 615 }); // потужність з назви
  });

  it("передзамовлення й позиції без ціни відкидаються", () => {
    expect(byModel(offers, "TB-LD53")).toBeUndefined();
    expect(byModel(offers, "Without price")).toBeUndefined();
    expect(offers).toHaveLength(6);
  });
});
