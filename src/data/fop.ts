import type { Fop, FopId } from "../types.js";

export const FOPS: Record<FopId, Fop> = {
  neskhodovskyi: {
    id: "neskhodovskyi",
    buttonLabel: "ФОП Несходовський",
    fullName: "Несходовський Кирил Сергійович",
    taxId: "2893108313",
    iban: "UA283052990000026004050343631",
    bank: 'АТ КБ "ПРИВАТБАНК"',
    signature: "Несходовський К.С.",
    address: "м. Київ, проспект Ватутіна, будинок 4, квартира 78",
    contactPhone: "+38 (067) 956-72-94",
    email: "liriksolarcompany@gmail.com",
    mfo: "305299",
  },
  drizhenko: {
    id: "drizhenko",
    buttonLabel: "ФОП Дриженко",
    fullName: "Дриженко Руслан Віталійович",
    taxId: "2864620769",
    iban: "UA223052990000026007000154576",
    bank: 'АТ КБ "ПРИВАТБАНК"',
    phone: "(067) 240-30-07",
    signature: "Дриженко Р.В.",
    address: "08173, Київська обл., Обухівський район, с. Ходосівка, вул. Марії Заньковецької, буд. 15",
    contactPhone: "+38 (067) 240-30-07",
    email: "liriksolarcompany@gmail.com",
    mfo: "305299",
  },
};

export const CUSTOMER = "Кінцевий споживач";
export const PLACE = "м. Київ";
