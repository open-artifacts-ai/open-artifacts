/**
 * Splits a Windows `PATH` value on unquoted `;` delimiters, keeping literal
 * semicolons inside double-quoted entries (e.g. `"C:\Work;Tools";C:\Bin`)
 * intact as a single directory.
 */
export function splitWinPath(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ";" && !inQuotes) {
      const entry = cur.trim();
      if (entry) out.push(entry);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const last = cur.trim();
  if (last) out.push(last);
  return out;
}
