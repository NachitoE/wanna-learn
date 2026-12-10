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
 * needed). Excludes: fenced code blocks, inline code spans, markdown
 * link targets / bare URLs, wikilink contents, and heading lines
 * (`# …`). Trailing `-`/`_` punctuation is trimmed; results are
 * normalized (lowercase, deduped, capped like the DB).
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
    if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) continue; // heading line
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
  for (const match of text.matchAll(/(?:^|[\s(])#([A-Za-z0-9][A-Za-z0-9_/-]*)/g)) {
    const tag = normalizeTag(match[1].replace(/[-_]+$/, ""));
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
    if (result.length >= MAX_TAGS) break;
  }
  return result;
}
