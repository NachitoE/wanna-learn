/**
 * Markdown link/embed parsing for notes (SPEC §6).
 * Pure functions, no dependencies, deterministic.
 */

export type EmbedKind = "wiki" | "md";

export interface ExtractedEmbed {
  alt: string;
  path: string;
  kind: EmbedKind;
}

/** Strip combining diacritical marks after NFD decomposition. */
export function stripAccents(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * Normalize a note title for matching (SPEC §9 rules applied to titles):
 * lowercase, trim, strip accents, collapse whitespace.
 * `[[Álgebra  I]]`, `"algebra i"` and `" ALGEBRA I "` all become `"algebra i"`.
 */
export function normalizeTitle(title: string): string {
  return stripAccents(title)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function stripCode(md: string): string {
  // Fenced code blocks (``` or ~~~), then inline code spans.
  const withoutFences = md.replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:\n\1[ \t]*$|\n\1)/gm, "\n");
  return withoutFences.replace(/(`+)[^\n]*?\1/g, (m) =>
    // Keep length roughly stable isn't required; blank the span out.
    " ".repeat(m.length)
  );
}

function tryDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Extract `[[wikilinks]]` targets, normalized via {@link normalizeTitle}.
 * - `[[Target]]`, `[[Target|alias]]` and `[[Target#section]]` all yield `target`.
 * - Embeds (`![[...]]`) and links inside code are ignored.
 * - Self-links (`[[#section]]`) are ignored.
 * Deduplicated, preserving first-seen order.
 */
export function extractWikilinks(md: string): string[] {
  if (!md) return [];
  const text = stripCode(md);
  const results: string[] = [];
  const seen = new Set<string>();

  const wikiRe = /(?<!\!)\[\[([^\]\[\n]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = wikiRe.exec(text)) !== null) {
    const rawInner = match[1];
    // Target is before any alias `|` or anchor `#`.
    const target = rawInner.split("|")[0].split("#")[0].trim();
    if (!target) continue;
    const normalized = normalizeTitle(target);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    results.push(normalized);
  }
  return results;
}

/**
 * Extract embeds in document order:
 * - Wiki: `![[path]]` and `![[path|alt text]]` (a numeric `200x300` size
 *   suffix is treated as size, not alt text).
 * - Markdown: `![alt](path)`, `![alt](<path with spaces>)`,
 *   `![alt](path "optional title")`.
 * Links/embeds inside code are ignored.
 */
export function extractEmbeds(md: string): ExtractedEmbed[] {
  if (!md) return [];
  const text = stripCode(md);

  interface Found extends ExtractedEmbed {
    index: number;
  }
  const found: Found[] = [];

  const wikiEmbedRe = /!\[\[([^\]\[\n]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = wikiEmbedRe.exec(text)) !== null) {
    const inner = match[1];
    const [rawPath, ...rest] = inner.split("|");
    const path = rawPath.trim();
    if (!path) continue;
    const pipePart = rest.join("|").trim();
    const isSize = /^\d+(x\d+)?$/i.test(pipePart);
    found.push({
      alt: pipePart && !isSize ? pipePart : "",
      path: tryDecode(path),
      kind: "wiki",
      index: match.index,
    });
  }

  // Destination: `<...>` form, or bare form up to the closing paren
  // (bare form tolerates spaces in the path, as Obsidian notes often do,
  // and an optional quoted title after the path).
  const mdEmbedRe = /!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^()\n]*?))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
  while ((match = mdEmbedRe.exec(text)) !== null) {
    const alt = match[1] ?? "";
    const path = (match[2] ?? match[3] ?? "").trim();
    if (!path) continue;
    found.push({ alt, path: tryDecode(path), kind: "md", index: match.index });
  }

  found.sort((a, b) => a.index - b.index);
  return found.map(({ alt, path, kind }) => ({ alt, path, kind }));
}
