import * as XLSX from "xlsx";

export type Cell = string | number;

/** Усі аркуші xlsx-файлу як масиви рядків (числа — числами, решта — текстом). */
export function readWorkbook(file: Buffer): Map<string, Cell[][]> {
  const wb = XLSX.read(file, { type: "buffer", dense: true, cellStyles: false, cellHTML: false, cellFormula: false });
  return new Map(
    wb.SheetNames.map((name) => [name, XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[name]!, { header: 1, raw: true, defval: "" })]),
  );
}
