const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Turn tool results into readable text without inventing Markdown structure. */
export function resultText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (record(parsed)) return resultText(parsed);
    } catch {
      // Ordinary result strings are preserved verbatim.
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(resultText).filter(Boolean).join("\n\n");
  const object = record(value);
  if (!object) return String(value);
  if (object.type === "Text" && typeof object.text === "string") return object.text;
  if (object.type === "plain_text" && object.icon === "wrench" && typeof object.text === "string")
    return object.text;
  if ("OkayOutput" in object) return resultText(object.OkayOutput);
  if ("ErrOutput" in object) return resultText(object.ErrOutput);
  if (Array.isArray(object.content))
    return object.content
      .map((block) => {
        const item = record(block);
        return item?.type === "text" ? resultText(item.text) : resultText(block);
      })
      .filter(Boolean)
      .join("\n\n");
  if (typeof object.success === "boolean" && "data" in object && "error" in object)
    return resultText(object.success ? object.data : (object.error ?? object.data));
  if (typeof object.message === "string" && Object.keys(object).length === 1) return object.message;
  return JSON.stringify(value, null, 2) ?? "";
}
