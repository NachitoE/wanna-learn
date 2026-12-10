/**
 * Minimal YAML-ish frontmatter for notes (Obsidian Properties style).
 *
 * Supported shape — a leading `---` block (must be the very first line)
 * with simple `key: value` lines:
 *
 *     ---
 *     tema: Unidad 1
 *     tags: [algebra, unidad-1]
 *     ---
 *     # Body…
 *
 * `tags` (and any other key) may also be written as a comma-separated
 * scalar (`tags: a, b`) or as an inline list (`tags: [a, b]`), but
 * serialization always emits the Obsidian list form:
 *
 *     tags:
 *       - a
 *       - b
 *
 * Unknown keys are preserved (order included) across parse/serialize.
 * Tag normalization mirrors the backend (`src/lib/ingest/tags.ts`):
 * trim, strip leading `#`, lowercase, truncate to 40 chars, drop
 * empties, dedupe, cap 20 tags.
 */

export type FrontmatterMeta = Record<string, string | string[]>;

export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 40;

export function normalizeTag(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, "")
    .trim()
    .toLowerCase()
    .slice(0, MAX_TAG_LENGTH);
}

/** Normalize any tag-ish input (array, comma/space string, unknown). */
export function normalizeTagList(input: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(input)) {
    for (const item of input) if (typeof item === "string") items.push(item);
  } else if (typeof input === "string") {
    items.push(...input.split(/[\s,]+/));
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    // A single entry may itself be comma-separated ("a, b").
    for (const piece of item.split(",")) {
      const tag = normalizeTag(piece);
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      result.push(tag);
      if (result.length >= MAX_TAGS) return result;
    }
  }
  return result;
}

/** Dedupe-preserving union of tag lists, capped/normalized like the DB. */
export function unionTags(
  ...lists: readonly (readonly string[] | string | undefined | null)[]
): string[] {
  return normalizeTagList(lists.flatMap((list) => normalizeTagList(list)));
}

/**
 * Obsidian nested-tag inheritance (Tags, "Nested tags"): a filter matches
 * the tag itself and every descendant — `inbox` matches `inbox` and
 * `inbox/to-read`, but not `inbox2` or `unrelated/inbox`. Case-insensitive;
 * a leading `#` on either side is optional.
 */
export function tagMatchesFilter(tag: string, filter: string): boolean {
  const normalizedTag = normalizeTag(tag).replace(/^\/+|\/+$/g, "");
  const normalizedFilter = normalizeTag(filter).replace(/^\/+|\/+$/g, "");
  if (!normalizedTag || !normalizedFilter) return false;
  return (
    normalizedTag === normalizedFilter ||
    normalizedTag.startsWith(`${normalizedFilter}/`)
  );
}

function unquote(value: string): string {
  const v = value.trim();
  if (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'")))
  ) {
    try {
      return v.startsWith('"') ? (JSON.parse(v) as string) : v.slice(1, -1);
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
}

function parseScalarOrInlineList(raw: string): string | string[] {
  const v = raw.trim();
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(",")
      .map((part) => unquote(part))
      .filter(Boolean);
  }
  return unquote(v);
}

export function parseFrontmatter(md: string): {
  meta: FrontmatterMeta;
  body: string;
  hasFrontmatter: boolean;
} {
  const lines = md.split("\n");
  if (lines.length === 0 || lines[0].trimEnd() !== "---") {
    return { meta: {}, body: md, hasFrontmatter: false };
  }
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trimEnd();
    if (t === "---" || t === "...") {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) {
    return { meta: {}, body: md, hasFrontmatter: false };
  }

  const meta: FrontmatterMeta = {};
  let currentKey: string | null = null;
  for (let i = 1; i < closeIndex; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const listItem = trimmed.match(/^[-*]\s+(.*)$/);
    if (listItem && currentKey) {
      const item = unquote(listItem[1]);
      const existing = meta[currentKey];
      if (Array.isArray(existing)) existing.push(item);
      else if (typeof existing === "string" && existing === "") meta[currentKey] = [item];
      else meta[currentKey] = [existing ?? "", item].filter(Boolean);
      continue;
    }
    const kv = raw.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) {
      currentKey = kv[1];
      const value = kv[2];
      meta[currentKey] = value.trim() === "" ? "" : parseScalarOrInlineList(value);
      continue;
    }
    // Unrecognized line: ignore (keeps parsing total, never throws).
    currentKey = null;
  }
  // A key left as "" by `key:` with no list items stays "" (scalar).
  const body = lines.slice(closeIndex + 1).join("\n");
  return { meta, body, hasFrontmatter: true };
}

/** Normalize a single alias: trim, unquote, lowercase (matching form). */
export function normalizeAlias(raw: string): string {
  return unquote(raw.trim()).trim().toLowerCase();
}

/**
 * Normalize any alias-ish input (array, comma string, scalar, unknown)
 * into a deduped lowercase `string[]` (like `extractInlineTags`).
 * Aliases may contain spaces, so a comma string splits on commas only
 * (never on whitespace); array items are not comma-split (block-list
 * entries are already separate items).
 */
export function normalizeAliasList(input: unknown): string[] {
  const items: string[] = [];
  if (Array.isArray(input)) {
    for (const item of input) if (typeof item === "string") items.push(item);
  } else if (typeof input === "string") {
    items.push(...input.split(","));
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const alias = normalizeAlias(item);
    if (!alias || seen.has(alias)) continue;
    seen.add(alias);
    result.push(alias);
  }
  return result;
}

/**
 * Aliases declared in a note's frontmatter (`aliases:`, Obsidian's
 * default List property), normalized to lowercase. Supports every form
 * `parseFrontmatter` accepts: YAML block list (`- item` per line),
 * inline list (`aliases: [a, b]`), comma string (`aliases: a, b`)
 * and scalar (`aliases: a`). Key lookup is case-insensitive.
 */
export function parseAliases(md: string): string[] {
  if (!md) return [];
  const { meta } = parseFrontmatter(md);
  const raw =
    meta.aliases ??
    Object.entries(meta).find(([key]) => key.toLowerCase() === "aliases")?.[1];
  return normalizeAliasList(raw);
}

/** Aliases of a source-ish object whose `body` holds full note markdown. */
export function getNoteAliases(source: {
  body?: string | null;
}): string[] {
  return source?.body ? parseAliases(source.body) : [];
}

function formatScalar(value: string): string {
  const needsQuotes =
    value !== value.trim() ||
    value.includes(": ") ||
    value.startsWith("[") ||
    value.startsWith("#") ||
    value.includes("\n");
  return needsQuotes ? JSON.stringify(value) : value;
}

export function serializeFrontmatter(meta: FrontmatterMeta, body: string): string {
  const out: FrontmatterMeta = { ...meta };
  // Tags are always written (normalized), even when empty.
  out.tags = normalizeTagList(meta.tags);
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(out)) {
    if (Array.isArray(value)) {
      // Obsidian list form (Properties docs): one `- item` per line.
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of value) lines.push(`  - ${formatScalar(item)}`);
      }
    } else {
      lines.push(`${key}: ${formatScalar(value)}`);
    }
  }
  lines.push("---");
  return `${lines.join("\n")}\n${body}`;
}

/**
 * `#tag` tokens in a note BODY (frontmatter excluded by the caller when
 * needed). Charset follows Obsidian's "Tag format": Unicode letters and
 * numbers, `_`, `-`, `/` (nesting) and commonly accepted symbols including
 * emoji — so `#álgebra`, `#日本語` and `#🚀rocket` are tags. A tag must
 * contain at least one non-numeric character (letter/emoji), so `#1984`
 * is invalid while `#y1984` is valid. Excludes: fenced code blocks, inline
 * code spans, markdown link targets / bare URLs, and wikilink contents.
 * Heading lines are NOT excluded: per spec §2 (docs/obsidian-frontmatter-
 * spec.md), official Obsidian docs define tags by token, not by block
 * context, and do not exclude headings or lists. Trailing `-`/`_`/`/`
 * punctuation is trimmed; results are normalized (lowercase, deduped,
 * capped like the DB).
 */
export function extractInlineTags(body: string): string[] {
  const kept: string[] = [];
  let inFence = false;
  for (const line of body.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    let cleaned = line;
    cleaned = cleaned.replace(/\[\[[^\]]*\]\]/g, " "); // wikilinks
    cleaned = cleaned.replace(/\]\([^)\n]*\)/g, "]()"); // link targets
    cleaned = cleaned.replace(/https?:\/\/\S+/g, " "); // bare URLs
    cleaned = cleaned.replace(/`[^`\n]*`/g, " "); // inline code spans
    kept.push(cleaned);
  }
  const text = kept.join("\n");
  const seen = new Set<string>();
  const result: string[] = [];
  // Unicode-aware tag token. The first char cannot be `-`/`/` (so `#- …`
  // and `#/…` are not tags); ZWJ (U+200D), VS16 (U+FE0F) and skin-tone
  // modifiers (U+1F3FB–U+1F3FF) keep emoji sequences in a single tag, and
  // \p{M} keeps decomposed accents (e + U+0301) attached to their letter.
  const tagRe =
    /(?:^|[\s(])#([\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}_\u{1F3FB}-\u{1F3FF}][\p{L}\p{M}\p{N}_\-/\p{Extended_Pictographic}\p{Regional_Indicator}\u200D\uFE0F\u{1F3FB}-\u{1F3FF}]*)/gu;
  const hasNonNumeric = /[\p{L}\p{M}\p{Extended_Pictographic}\p{Regional_Indicator}]/u;
  for (const match of text.matchAll(tagRe)) {
    const tag = normalizeTag(match[1].replace(/[-_/]+$/, ""));
    // Obsidian: at least one non-numeric character — rejects pure-numeric
    // tags such as `#1984` (also `#1984-85`, `#_1984`).
    if (!tag || !hasNonNumeric.test(tag) || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
    if (result.length >= MAX_TAGS) break;
  }
  return result;
}
