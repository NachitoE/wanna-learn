/**
 * Heading-aware Markdown chunking for RAG (SPEC §7).
 *
 * Splits a document by headings into sections, then packs paragraphs,
 * lists, tables and fenced code blocks into chunks of ~`maxChars` with
 * `overlapChars` of overlap between consecutive chunks in a section.
 * Deterministic, no dependencies.
 */

export interface ChunkOptions {
  /** Target maximum chunk size in characters. Default 2400 (~600 tokens). */
  maxChars?: number;
  /** Overlap carried from the previous chunk in the same section. Default 400. */
  overlapChars?: number;
}

export interface MarkdownChunk {
  content: string;
  /** Heading titles from the outermost heading down to the current section. */
  headingPath: string[];
  /** 0-based position of the chunk in the document. */
  order: number;
}

const DEFAULT_MAX_CHARS = 2400;
const DEFAULT_OVERLAP_CHARS = 400;

interface Block {
  text: string;
  kind: "paragraph" | "list" | "table" | "code";
}

interface Section {
  headingPath: string[];
  headingLine: string | null;
  blocks: Block[];
}

function isHeadingLine(line: string): { level: number; text: string } | null {
  const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
  if (!m) return null;
  return { level: m[1].length, text: m[2].trim() };
}

function isTableLine(line: string): boolean {
  return /^\s*\|/.test(line) && /\|\s*$/.test(line.trimEnd()) || /^\s*\|.*\|\s*$/.test(line);
}

function isListLine(line: string): boolean {
  return /^\s*([-*+]|\d+[.)])\s+/.test(line) || /^\s+([-*+]|\d+[.)])\s+/.test(line);
}

/** Group the lines of a section body into paragraph/list/table/code blocks. */
function splitBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  let buffer: string[] = [];
  let bufferKind: Block["kind"] | null = null;

  const flush = () => {
    if (bufferKind && buffer.length > 0) {
      blocks.push({ text: buffer.join("\n").trim(), kind: bufferKind });
    }
    buffer = [];
    bufferKind = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (/^(```|~~~)/.test(trimmed)) {
      flush();
      const fence = trimmed.slice(0, 3);
      const codeLines = [line];
      i++;
      for (; i < lines.length; i++) {
        codeLines.push(lines[i]);
        if (lines[i].trim().startsWith(fence)) break;
      }
      blocks.push({ text: codeLines.join("\n").trim(), kind: "code" });
      continue;
    }

    if (!trimmed) {
      flush();
      continue;
    }

    const kind: Block["kind"] = isTableLine(line)
      ? "table"
      : isListLine(line)
        ? "list"
        : "paragraph";

    // A new kind starts a new block (lists/tables stay together as units).
    if (bufferKind !== null && bufferKind !== kind) flush();
    bufferKind = kind;
    buffer.push(line);
  }
  flush();
  return blocks.filter((b) => b.text.length > 0);
}

function splitIntoSections(md: string): Section[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const sections: Section[] = [];

  let headingStack: { level: number; text: string }[] = [];
  let current: Section = { headingPath: [], headingLine: null, blocks: [] };
  let bodyLines: string[] = [];

  const closeSection = () => {
    current.blocks = splitBlocks(bodyLines);
    if (current.headingLine !== null || current.blocks.length > 0) {
      sections.push(current);
    }
    bodyLines = [];
  };

  for (const line of lines) {
    const heading = isHeadingLine(line);
    if (heading) {
      closeSection();
      // Pop headings of same/deeper level, then push this one.
      headingStack = headingStack.filter((h) => h.level < heading.level);
      headingStack.push(heading);
      current = {
        headingPath: headingStack.map((h) => h.text),
        headingLine: line.trim(),
        blocks: [],
      };
    } else {
      bodyLines.push(line);
    }
  }
  closeSection();
  return sections;
}

/** Longest suffix of `text` up to `overlapChars`, cut at a whitespace boundary. */
function overlapSuffix(text: string, overlapChars: number): string {
  if (overlapChars <= 0 || text.length === 0) return "";
  if (text.length <= overlapChars) return text.trim();
  const slice = text.slice(-overlapChars);
  const wsIndex = slice.search(/\s/);
  const suffix = wsIndex >= 0 ? slice.slice(wsIndex + 1) : slice;
  return suffix.trim();
}

/** Split an over-long block into pieces of at most `maxChars`. */
function splitOversizedBlock(block: Block, maxChars: number, overlapChars: number): string[] {
  if (block.text.length <= maxChars) return [block.text];

  if (block.kind === "table") {
    const lines = block.text.split("\n");
    const header = lines[0];
    const separator = lines.length > 1 && /^\s*\|[\s:|-]+\|\s*$/.test(lines[1]) ? lines[1] : null;
    const rows = separator ? lines.slice(2) : lines.slice(1);
    const prefix = separator ? `${header}\n${separator}` : header;
    const pieces: string[] = [];
    let currentRows: string[] = [];

    const pieceText = (rowsToUse: string[]) =>
      rowsToUse.length ? `${prefix}\n${rowsToUse.join("\n")}` : prefix;

    for (const row of rows) {
      if (currentRows.length > 0 && pieceText([...currentRows, row]).length > maxChars) {
        pieces.push(pieceText(currentRows));
        currentRows = [];
      }
      // A single row longer than maxChars is hard-split below.
      if (pieceText([row]).length > maxChars) {
        if (currentRows.length) pieces.push(pieceText(currentRows));
        currentRows = [];
        pieces.push(...hardSplit(row, maxChars, overlapChars));
        continue;
      }
      currentRows.push(row);
    }
    if (currentRows.length) pieces.push(pieceText(currentRows));
    if (pieces.length === 0) pieces.push(prefix);
    return pieces;
  }

  if (block.kind === "paragraph" || block.kind === "list") {
    // Prefer line/sentence boundaries, fall back to hard slicing.
    const byLines = packLines(block.text.split("\n"), maxChars, overlapChars);
    // packLines already bounds pieces; return them.
    return byLines;
  }

  return hardSplit(block.text, maxChars, overlapChars);
}

function hardSplit(text: string, maxChars: number, overlapChars: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);
    if (end < text.length) {
      // Prefer cutting at the last whitespace inside the window.
      const window = text.slice(start, end);
      const ws = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
      if (ws > maxChars * 0.5) end = start + ws;
    }
    pieces.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    const nextStart = end - overlapChars;
    start = nextStart > start ? nextStart : end;
    // Avoid leading whitespace fragments on the next piece.
    while (start < text.length && /\s/.test(text[start])) start++;
  }
  return pieces.filter((p) => p.length > 0);
}

function packLines(lines: string[], maxChars: number, overlapChars: number): string[] {
  const pieces: string[] = [];
  let current: string[] = [];
  let currentLen = 0;

  const flush = () => {
    if (current.length) pieces.push(current.join("\n").trim());
    current = [];
    currentLen = 0;
  };

  for (const rawLine of lines) {
    const line = rawLine;
    if (line.length > maxChars) {
      flush();
      pieces.push(...hardSplit(line, maxChars, overlapChars));
      continue;
    }
    const added = current.length ? line.length + 1 : line.length;
    if (current.length > 0 && currentLen + added > maxChars) {
      flush();
      // Carry an overlap suffix from the piece just emitted.
      const prev = pieces[pieces.length - 1] ?? "";
      const suffix = overlapSuffix(prev, overlapChars);
      if (suffix && suffix.length + 1 + line.length <= maxChars) {
        current = [suffix, line];
        currentLen = suffix.length + 1 + line.length;
        continue;
      }
    }
    current.push(line);
    currentLen += added;
  }
  flush();
  return pieces;
}

/**
 * Chunk Markdown into heading-aware chunks.
 *
 * @throws RangeError if `maxChars <= 0` or `overlapChars` is negative or >= `maxChars`.
 */
export function chunkMarkdown(md: string, options: ChunkOptions = {}): MarkdownChunk[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const overlapChars = options.overlapChars ?? DEFAULT_OVERLAP_CHARS;

  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    throw new RangeError(`chunkMarkdown: maxChars must be > 0, got ${maxChars}.`);
  }
  if (!Number.isFinite(overlapChars) || overlapChars < 0) {
    throw new RangeError(`chunkMarkdown: overlapChars must be >= 0, got ${overlapChars}.`);
  }
  if (overlapChars >= maxChars) {
    throw new RangeError(
      `chunkMarkdown: overlapChars (${overlapChars}) must be < maxChars (${maxChars}).`
    );
  }

  if (!md || !md.trim()) return [];

  const sections = splitIntoSections(md);
  const chunks: MarkdownChunk[] = [];

  const emit = (content: string, headingPath: string[]) => {
    const trimmed = content.trim();
    if (!trimmed) return;
    chunks.push({ content: trimmed, headingPath: [...headingPath], order: chunks.length });
  };

  for (const section of sections) {
    // Heading line prefixes the first chunk of the section for retrieval context.
    const headingPrefix = section.headingLine ?? "";
    let currentParts: string[] = [];
    let currentLen = headingPrefix ? headingPrefix.length : 0;
    let firstInSection = true;

    const flushSection = () => {
      if (currentParts.length === 0) return;
      emit(currentParts.join("\n\n"), section.headingPath);
      currentParts = [];
      currentLen = 0;
      firstInSection = false;
    };

    for (const block of section.blocks) {
      const pieces = splitOversizedBlock(block, maxChars, overlapChars);
      for (const piece of pieces) {
        const sepLen = currentParts.length > 0 ? 2 : 0;
        if (
          currentParts.length > 0 &&
          currentLen + sepLen + piece.length > maxChars
        ) {
          const prevContent = currentParts.join("\n\n");
          flushSection();
          const suffix = overlapSuffix(prevContent, overlapChars);
          if (suffix && suffix.length + 2 + piece.length <= maxChars) {
            currentParts = [suffix];
            currentLen = suffix.length;
          }
        } else if (currentParts.length === 0 && firstInSection && headingPrefix) {
          // Deposit the heading line as the first part, if the piece fits with it.
          if (headingPrefix.length + 2 + piece.length <= maxChars) {
            currentParts = [headingPrefix];
            currentLen = headingPrefix.length;
          }
        }
        currentParts.push(piece);
        currentLen += (currentParts.length > 1 ? 2 : 0) + piece.length;
      }
    }
    flushSection();
  }

  return chunks;
}
