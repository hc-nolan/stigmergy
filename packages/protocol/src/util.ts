/** A one-line summary of arbitrary tool input for compact UI: at most `limit` characters, plus `…` when cut. */
export function summarizeArgs(value: unknown, limit = 200): string {
  let text: string;
  if (typeof value === "string") text = value;
  else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
