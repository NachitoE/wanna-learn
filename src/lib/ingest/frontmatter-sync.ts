/**
 * Markdown -> `fuentes.tags` sync helpers (backend side).
 *
 * The canonical Markdown parser lives in the frontend-owned
 * `src/lib/md/frontmatter.ts` (`parseFrontmatter` / `extractInlineTags`,
 * pure functions, safe to import server-side). This module is the thin
 * backend adapter over it: it pulls the Obsidian-style tags out of a
 * note's YAML frontmatter and body and normalizes them with the backend
 * canonical rule ({@link normalizeTags} in `./tags`: strip leading `#`,
 * lowercase, trim, dedupe, cap 20, truncate 40 chars) so DB tags always
 * match what PATCH / ingest would have stored.
 *
 * Supported frontmatter `tags:` forms (via `parseFrontmatter`):
 * - inline list:  `tags: [algebra, unidad-1]`
 * - block list:   `tags:` followed by `- item` lines
 * - comma string: `tags: algebra, unidad-1`
 * - single scalar:`tags: algebra`
 *
 * Inline body tags are `#tokens` outside frontmatter, fenced code
 * blocks, inline code, headings, links/URLs and wikilinks (see
 * `extractInlineTags` in the frontend parser).
 *
 * Merge rule everywhere below: the base set (caller-provided tags, or
 * the tags already stored in the DB) comes first and wins under the
 * 20-tag cap; markdown tags are unioned in afterwards. Syncing is
 * therefore additive — it never drops a base/stored tag (other than
 * the shared cap applying to a base that itself exceeds it).
 */

import {
  extractInlineTags,
  parseFrontmatter,
  type FrontmatterMeta,
} from "../md/frontmatter";
import { normalizeTags } from "./tags";

export { extractInlineTags };

function tagsFromMeta(meta: FrontmatterMeta): string[] {
  const raw = meta.tags;
  if (Array.isArray(raw)) return normalizeTags(raw);
  if (typeof raw === "string") return normalizeTags(raw);
  return [];
}

/**
 * Tags declared in the YAML frontmatter `tags:` key of `md`
 * (inline list, block list, comma-separated string or scalar),
 * normalized via {@link normalizeTags}. `[]` when there is no
 * frontmatter block or no `tags` key.
 */
export function parseFrontmatterTags(md: string): string[] {
  if (!md) return [];
  return tagsFromMeta(parseFrontmatter(md).meta);
}

/**
 * All tags carried by a markdown document: frontmatter `tags:` first,
 * then inline `#tokens` from the body (frontmatter excluded), unioned
 * and normalized via {@link normalizeTags} (cap 20 applies to the
 * union, frontmatter winning priority).
 */
export function extractMarkdownTags(md: string): string[] {
  if (!md) return [];
  const { meta, body } = parseFrontmatter(md);
  return normalizeTags([...tagsFromMeta(meta), ...extractInlineTags(body)]);
}

/** Order-sensitive equality for two already-normalized tag lists. */
export function tagListsEqual(
  a: readonly string[],
  b: readonly string[]
): boolean {
  return a.length === b.length && a.every((tag, i) => tag === b[i]);
}

export interface MarkdownTagSync {
  /** Tags found in the markdown (frontmatter + inline), normalized. */
  markdownTags: string[];
  /**
   * Additive union of the stored tags and `markdownTags` (stored
   * first, normalized, capped at 20): the value to persist in
   * `fuentes.tags`. Stored tags are never dropped by a sync.
   */
  tags: string[];
  /** Tags in `tags` that were not already stored (newly synced). */
  addedTags: string[];
}

/**
 * Compute the tag set a reindex/ingest should persist so the DB stays
 * in sync with the markdown without losing tags already stored:
 * `normalizeTags([...existing, ...extractMarkdownTags(md)])`.
 */
export function syncTagsWithMarkdown(
  existing: readonly string[] | string | null | undefined,
  md: string
): MarkdownTagSync {
  const base = normalizeTags(existing ?? []);
  const markdownTags = extractMarkdownTags(md);
  const tags = normalizeTags([...base, ...markdownTags]);
  const baseSet = new Set(base);
  return {
    markdownTags,
    tags,
    addedTags: tags.filter((tag) => !baseSet.has(tag)),
  };
}

/**
 * Ingest-time merge: caller-provided tags are the base set (first, so
 * they win under the cap), unioned with the tags found in `md`
 * (frontmatter + inline). With no caller tags this simply derives the
 * tags from the markdown.
 */
export function mergeTagsWithMarkdown(
  provided: readonly string[] | string | null | undefined,
  md: string
): string[] {
  return normalizeTags([
    ...normalizeTags(provided ?? []),
    ...extractMarkdownTags(md),
  ]);
}
