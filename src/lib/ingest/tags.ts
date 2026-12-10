/**
 * Tag normalization for `fuentes.tags` (Obsidian-style labels).
 *
 * Rules: trim, strip leading `#` characters, lowercase, drop empties,
 * dedupe (first occurrence wins), cap at {@link MAX_TAGS} tags and
 * {@link MAX_TAG_LENGTH} chars each (truncated). Comma-separated values
 * are split, so both `"#Algebra, funciones"` (multipart field) and
 * `["#Algebra", "funciones"]` (JSON body) normalize the same way.
 * Non-string entries are ignored.
 */

export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 40;

export function normalizeTags(
  input: readonly unknown[] | string | null | undefined
): string[] {
  if (input == null) return [];

  const rawItems: unknown[] =
    typeof input === "string" ? [input] : Array.isArray(input) ? input : [];

  const seen = new Set<string>();
  const tags: string[] = [];

  for (const item of rawItems) {
    if (typeof item !== "string") continue;
    // Accept comma-separated strings inside array entries too.
    for (const piece of item.split(",")) {
      const tag = piece
        .trim()
        .replace(/^#+/, "")
        .trim()
        .toLowerCase()
        .slice(0, MAX_TAG_LENGTH);
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      tags.push(tag);
      if (tags.length >= MAX_TAGS) return tags;
    }
  }

  return tags;
}
