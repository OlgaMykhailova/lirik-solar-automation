export type DocType = "invoice" | "waybill" | "services" | "bundle";
export type CounterType = "invoice" | "waybill" | "warranty" | "act";
export type FopId = "neskhodovskyi" | "drizhenko";

export interface Fop {
  id: FopId;
  buttonLabel: string;
  fullName: string;
  taxId: string;
  iban: string;
  bank: string;
  phone?: string;
  signature: string;
  address: string;
  contactPhone: string;
  email: string;
  mfo: string;
}

export interface Item {
  name: string;
  qty: number;
  priceUsd: string;
  unit?: string;
}

export interface PricedItem {
  name: string;
  qty: number;
  unit: string;
  priceKop: number;
  sumKop: number;
}

export interface DocData {
  fop: Fop;
  number: string;
  date: Date;
  customer: string;
  items: PricedItem[];
}
