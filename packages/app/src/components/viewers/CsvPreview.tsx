import { useEffect, useState } from "react";
import { AlertCircle } from "lucide-react";
import { parseDelimitedText, SheetTable, type SheetData } from "./SheetViewer";
import { ViewerSpinner } from "./ViewerHeader";

/**
 * Table view of CSV/TSV text, inside the text editor's preview toggle — the
 * file stays editable as text; this is how it reads.
 */
export default function CsvPreview({ content, filename }: { content: string; filename: string }) {
  const [sheet, setSheet] = useState<SheetData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    // Re-parse after typing settles, not on every keystroke.
    const timer = setTimeout(() => {
      parseDelimitedText(content, filename)
        .then((sheets) => {
          if (!cancelled) setSheet(sheets[0] ?? { name: "", rows: [], truncated: false });
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [content, filename]);

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-3">
        <AlertCircle className="h-10 w-10 opacity-50 text-destructive" />
        <p className="text-xs max-w-md text-center">{error}</p>
      </div>
    );
  }
  if (!sheet) return <ViewerSpinner />;
  return <SheetTable sheet={sheet} />;
}
