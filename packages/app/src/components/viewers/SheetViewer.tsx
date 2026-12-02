import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, FileSpreadsheet } from "lucide-react";
import type { WorkBook } from "xlsx";
import { ViewerHeader, ViewerSpinner } from "./ViewerHeader";
import { cn } from "@/lib/utils";

/** Rows rendered per sheet; the preview is for looking, not for 1e6-row dumps. */
export const SHEET_PREVIEW_MAX_ROWS = 2000;
const SHEET_PREVIEW_MAX_COLS = 200;

type Cell = string | number | boolean | null;

export interface SheetData {
  name: string;
  rows: Cell[][];
  /** The sheet had more rows than were read. */
  truncated: boolean;
}

function columnLabel(index: number): string {
  let label = "";
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

// Cells arrive formatted as text ("3,560.50", "12%"), so alignment goes by look.
const NUMERIC_TEXT = /^[-+]?[\d,]*\.?\d+(?:[eE][-+]?\d+)?%?$/;

function isNumericCell(value: Cell): boolean {
  if (typeof value === "number") return true;
  return typeof value === "string" && NUMERIC_TEXT.test(value.trim());
}

async function sheetsFromWorkbook(workbook: WorkBook): Promise<SheetData[]> {
  const XLSX = await import("xlsx");
  return workbook.SheetNames.map((name) => {
    const sheet = workbook.Sheets[name];
    const rows = sheet
      ? (XLSX.utils.sheet_to_json<Cell[]>(sheet, {
          header: 1,
          raw: false,
          defval: null,
          blankrows: false,
        }) as Cell[][])
      : [];
    const fullRef = sheet?.["!fullref"] ?? sheet?.["!ref"];
    const totalRows = fullRef ? XLSX.utils.decode_range(fullRef).e.r + 1 : rows.length;
    return {
      name,
      rows: rows.slice(0, SHEET_PREVIEW_MAX_ROWS).map((r) => r.slice(0, SHEET_PREVIEW_MAX_COLS)),
      truncated: totalRows > SHEET_PREVIEW_MAX_ROWS,
    };
  });
}

/** Parse workbook bytes (xlsx/xls/ods) into at most SHEET_PREVIEW_MAX_ROWS rows a sheet. */
export async function parseWorkbook(buffer: ArrayBuffer): Promise<SheetData[]> {
  const XLSX = await import("xlsx");
  const workbook = XLSX.read(buffer, {
    type: "array",
    sheetRows: SHEET_PREVIEW_MAX_ROWS + 1,
    cellHTML: false,
    cellFormula: false,
  });
  return sheetsFromWorkbook(workbook);
}

/** Parse CSV/TSV text the same way. */
export async function parseDelimitedText(text: string, filename: string): Promise<SheetData[]> {
  const XLSX = await import("xlsx");
  const isTsv = /\.tsv$/i.test(filename);
  const workbook = XLSX.read(text, {
    type: "string",
    sheetRows: SHEET_PREVIEW_MAX_ROWS + 1,
    // Keep "00123" and "1/2" as typed: a preview must not reinterpret cells.
    raw: true,
    ...(isTsv ? { FS: "\t" } : {}),
  });
  return sheetsFromWorkbook(workbook);
}

/** Read-only grid with A/B/C column headers and 1/2/3 row numbers. */
export function SheetTable({ sheet }: { sheet: SheetData }) {
  const { t } = useTranslation();
  const columnCount = useMemo(
    () => sheet.rows.reduce((max, row) => Math.max(max, row.length), 0),
    [sheet.rows],
  );

  if (sheet.rows.length === 0) {
    return (
      <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
        {t("app.sheetEmpty", "This sheet is empty")}
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto">
      <table className="border-collapse text-xs font-mono">
        <thead className="sticky top-0 z-10">
          <tr>
            <th className="sticky left-0 z-20 bg-muted border border-border px-2 py-1 min-w-10" />
            {Array.from({ length: columnCount }, (_, c) => (
              <th
                key={c}
                className="bg-muted border border-border px-2 py-1 font-medium text-muted-foreground"
              >
                {columnLabel(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sheet.rows.map((row, r) => (
            <tr key={r}>
              <td className="sticky left-0 bg-muted border border-border px-2 py-1 text-right text-muted-foreground">
                {r + 1}
              </td>
              {Array.from({ length: columnCount }, (_, c) => {
                const value = row[c];
                return (
                  <td
                    key={c}
                    className={cn(
                      "border border-border px-2 py-1 whitespace-pre max-w-[32rem] overflow-hidden text-ellipsis bg-background",
                      isNumericCell(value) && "text-right tabular-nums",
                    )}
                    title={value == null ? undefined : String(value)}
                  >
                    {value == null ? "" : String(value)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {sheet.truncated && (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {t("app.sheetTruncated", {
            defaultValue: "Showing the first {{count}} rows. Open the file to see the rest.",
            count: SHEET_PREVIEW_MAX_ROWS,
          })}
        </p>
      )}
    </div>
  );
}

/** Sheet tabs along the bottom, like the spreadsheet apps. */
export function SheetTabs({
  sheets,
  active,
  onSelect,
}: {
  sheets: SheetData[];
  active: number;
  onSelect: (index: number) => void;
}) {
  if (sheets.length <= 1) return null;
  return (
    <div className="flex shrink-0 gap-1 overflow-x-auto border-t bg-muted/30 px-2 py-1">
      {sheets.map((sheet, i) => (
        <button
          key={`${i}-${sheet.name}`}
          onClick={() => onSelect(i)}
          className={cn(
            "rounded px-2.5 py-1 text-xs whitespace-nowrap",
            i === active
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:bg-muted",
          )}
        >
          {sheet.name}
        </button>
      ))}
    </div>
  );
}

/** Excel / ODS workbook, read-only, from an `asset:` URL. */
export default function SheetViewer({ src, filePath }: { src: string; filePath: string }) {
  const { t } = useTranslation();
  const [sheets, setSheets] = useState<SheetData[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setSheets(null);
    setError(null);
    setActive(0);
    (async () => {
      try {
        const response = await fetch(src);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const parsed = await parseWorkbook(await response.arrayBuffer());
        if (!cancelled) setSheets(parsed);
      } catch (err) {
        if (cancelled) return;
        console.error("[SheetViewer] Failed to parse workbook:", err);
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [src]);

  return (
    <div className="flex flex-col h-full" data-testid="sheet-viewer">
      <ViewerHeader icon={FileSpreadsheet} filePath={filePath} />
      <div className="flex-1 min-h-0">
        {error ? (
          <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-3">
            <AlertCircle className="h-12 w-12 opacity-50 text-destructive" />
            <p className="text-sm font-medium">
              {t("app.previewLoadError", "Failed to load preview")}
            </p>
            <p className="text-xs text-muted-foreground/70 max-w-md text-center">{error}</p>
          </div>
        ) : !sheets ? (
          <ViewerSpinner />
        ) : sheets[active] ? (
          <SheetTable sheet={sheets[active]} />
        ) : null}
      </div>
      {sheets && <SheetTabs sheets={sheets} active={active} onSelect={setActive} />}
    </div>
  );
}
