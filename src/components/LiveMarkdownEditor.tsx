"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

/**
 * Obsidian-style Live Preview editor: ONE surface.
 *
 * Technique: a transparent <textarea> (the only editable/scrollable layer)
 * sits exactly on top of a rendered backdrop layer (pointer-events-none).
 * The backdrop reproduces EVERY source character in the same order — only
 * styling differs (markers dimmed, bold/code/wikilink coloured). Because
 * every glyph is rendered as a text node in the same monospace metrics,
 * caret positions in the transparent textarea line up with the formatted
 * text underneath.
 *
 * Alignment invariants (both layers MUST share these exactly):
 * - same font: font-mono (Geist Mono)
 * - same font-size / line-height / letter-spacing / padding
 * - same wrapping: whitespace-pre-wrap + overflow-wrap:anywhere
 * - one fixed-height line box per source line in BOTH layers:
 *   headings, code, embeds etc. may change weight/colour/background ONLY —
 *   never padding or margins — or every line below would drift.
 *
 * Obsidian Live Preview behaviour:
 * - On the caret (active) line, markdown markers (#, -, **, `, [[ ]], …)
 *   show dimmed; on every other line they render fully TRANSPARENT.
 *   Transparency changes colour only — the glyphs keep their monospace
 *   widths in the backdrop, so caret alignment is unchanged.
 * - Heading GLYPHS render larger (weight + font-size) inside the same
 *   fixed line box in both layers (line-height + min-height never
 *   change), so following lines never shift vertically; the textarea
 *   itself stays text-sm for caret math.
 */

const SHARED_TEXT_CLASSES =
  "p-4 font-mono text-sm leading-7 tracking-normal whitespace-pre-wrap break-words [overflow-wrap:anywhere]";

const LINE_CLASSES =
  "min-h-7 whitespace-pre-wrap break-words [overflow-wrap:anywhere]";

const MARKER_CLASS = "text-zinc-400 dark:text-zinc-600";
/** Inactive-line markers: colour transparent, widths preserved. */
const MARKER_HIDDEN_CLASS = "text-transparent";

function markerClass(active: boolean): string {
  return active ? MARKER_CLASS : MARKER_HIDDEN_CLASS;
}

const CODE_BG_CLASS = "bg-zinc-100/80 dark:bg-zinc-800/60";

// Order matters: embed before link, bold before italic.
const INLINE_TOKEN_RE =
  /(\[\[[^\]\n]+\]\]|!\[[^\]]*\]\([^)\n]+\)|\[[^\]\n]+\]\([^)\n]+\)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|`[^`\n]+`|\*[^*\n]+\*|_[^_\n]+_|\|)/g;

function Dim({ children, active }: { children: ReactNode; active: boolean }) {
  return <span className={markerClass(active)}>{children}</span>;
}

function renderInline(text: string, keyPrefix: string, active: boolean): ReactNode[] {
  const parts = text.split(INLINE_TOKEN_RE).filter(Boolean);
  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`;

    // [[wikilink]] or [[target|alias]]
    if (part.startsWith("[[") && part.endsWith("]]")) {
      const inner = part.slice(2, -2);
      const pipe = inner.indexOf("|");
      return (
        <span key={key}>
          <Dim active={active}>[[</Dim>
          {pipe >= 0 ? (
            <>
              <span className={markerClass(active)}>{inner.slice(0, pipe)}</span>
              <Dim active={active}>|</Dim>
              <span className="text-blue-600 underline decoration-blue-300 underline-offset-2 dark:text-blue-400 dark:decoration-blue-500">
                {inner.slice(pipe + 1)}
              </span>
            </>
          ) : (
            <span className="text-blue-600 underline decoration-blue-300 underline-offset-2 dark:text-blue-400 dark:decoration-blue-500">
              {inner}
            </span>
          )}
          <Dim active={active}>]]</Dim>
        </span>
      );
    }

    // ![alt](path) embed: dimmed, dashed outline (outline paints outside the
    // box, so it adds NO width/height and cannot shift wrapping/caret).
    if (part.startsWith("![") && part.includes("](")) {
      return (
        <span
          key={key}
          className="rounded-[2px] bg-zinc-100/70 text-zinc-500 outline outline-1 outline-dashed outline-zinc-400 dark:bg-zinc-800/60 dark:text-zinc-400 dark:outline-zinc-600"
        >
          {part}
        </span>
      );
    }

    // [text](url) link: brackets/parens dimmed, text coloured.
    if (part.startsWith("[") && part.includes("](") && part.endsWith(")")) {
      const sep = part.indexOf("](");
      return (
        <span key={key}>
          <Dim active={active}>[</Dim>
          <span className="text-blue-600 underline decoration-blue-300 underline-offset-2 dark:text-blue-400 dark:decoration-blue-500">
            {part.slice(1, sep)}
          </span>
          <Dim active={active}>](</Dim>
          <span className={markerClass(active)}>{part.slice(sep + 2, -1)}</span>
          <Dim active={active}>)</Dim>
        </span>
      );
    }

    // **bold**
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <span key={key}>
          <Dim active={active}>**</Dim>
          <strong className="font-bold">{part.slice(2, -2)}</strong>
          <Dim active={active}>**</Dim>
        </span>
      );
    }

    // ~~strikethrough~~
    if (part.startsWith("~~") && part.endsWith("~~") && part.length > 4) {
      return (
        <span key={key}>
          <Dim active={active}>~~</Dim>
          <s>{part.slice(2, -2)}</s>
          <Dim active={active}>~~</Dim>
        </span>
      );
    }

    // `inline code` — background only: no padding, no smaller font,
    // otherwise following characters would shift vs. the textarea.
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <span key={key}>
          <Dim active={active}>`</Dim>
          <code className={`rounded-[2px] ${CODE_BG_CLASS}`}>{part.slice(1, -1)}</code>
          <Dim active={active}>`</Dim>
        </span>
      );
    }

    // *italic* / _italic_
    if (
      (part.startsWith("*") && part.endsWith("*") && part.length > 2) ||
      (part.startsWith("_") && part.endsWith("_") && part.length > 2)
    ) {
      return (
        <span key={key}>
          <Dim active={active}>{part[0]}</Dim>
          <em className="italic">{part.slice(1, -1)}</em>
          <Dim active={active}>{part[part.length - 1]}</Dim>
        </span>
      );
    }

    // Table pipe / plain text — colour only, same glyphs.
    if (part === "|") {
      return <Dim key={key} active={active}>|</Dim>;
    }
    return <span key={key}>{part}</span>;
  });
}

function renderLineContent(line: string, keyPrefix: string, active: boolean): ReactNode {
  // Horizontal rule: --- / *** / ___ (also the frontmatter delimiters:
  // dimmed on the active line, transparent elsewhere, like Obsidian).
  if (/^\s*([-*_])(\s*\1\s*){2,}$/.test(line)) {
    return <span className={markerClass(active)}>{line}</span>;
  }

  // Table separator: | --- | :---: |
  if (/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.includes("---")) {
    return <span className={markerClass(active)}>{line}</span>;
  }

  // Heading: "# Title" — marker follows the active-line rule; the title
  // glyphs render larger (Obsidian-like) but only inside the fixed line
  // box, so no following line can shift vertically.
  const heading = line.match(/^(#{1,6})(\s+)(.*)$/) ?? line.match(/^(#{1,6})\s*$/);
  if (heading) {
    const marker = `${heading[1]}${heading[2] ?? ""}`;
    const title = heading[3] ?? "";
    const level = heading[1].length;
    const titleClass =
      level === 1
        ? "text-xl font-bold text-zinc-900 dark:text-zinc-50"
        : level === 2
          ? "text-lg font-bold text-zinc-900 dark:text-zinc-50"
          : level === 3
            ? "text-[15px] font-semibold text-zinc-900 dark:text-zinc-50"
            : "font-bold text-zinc-900 dark:text-zinc-50";
    return (
      <>
        <Dim active={active}>{marker}</Dim>
        <span className={titleClass}>{renderInline(title, `${keyPrefix}-h`, active)}</span>
      </>
    );
  }

  // Blockquote: "> text"
  const quote = line.match(/^(\s*> ?)(.*)$/);
  if (quote && line.trimStart().startsWith(">")) {
    return (
      <>
        <Dim active={active}>{quote[1]}</Dim>
        <span className="text-zinc-600 italic dark:text-zinc-300">
          {renderInline(quote[2], `${keyPrefix}-q`, active)}
        </span>
      </>
    );
  }

  // Task list item: "- [ ] todo" / "- [x] done" (glyphs kept verbatim)
  const task = line.match(/^(\s*[-*+] )(\[[ xX]\] )(.*)$/);
  if (task) {
    return (
      <>
        <Dim active={active}>{task[1]}</Dim>
        <Dim active={active}>{task[2]}</Dim>
        {renderInline(task[3], `${keyPrefix}-t`, active)}
      </>
    );
  }

  // List item: "- item", "* item", "1. item"
  const list = line.match(/^(\s*(?:[-*+]|\d+[.)]) )(.*)$/);
  if (list) {
    return (
      <>
        <Dim active={active}>{list[1]}</Dim>
        {renderInline(list[2], `${keyPrefix}-l`, active)}
      </>
    );
  }

  return renderInline(line, keyPrefix, active);
}

/** Per-line fenced-code flags: delimiter lines toggle the fence state. */
function getFenceFlags(lines: string[]): { inFence: boolean; isDelimiter: boolean }[] {
  let inFence = false;
  return lines.map((line) => {
    const isDelimiter = line.trimStart().startsWith("```");
    if (isDelimiter) {
      inFence = !inFence;
      return { inFence: true, isDelimiter };
    }
    return { inFence, isDelimiter };
  });
}

export function LiveMarkdownEditor({
  value,
  onChange,
  placeholder = "",
  ariaLabel,
  className = "",
  autoFocus = false,
  hideFrontmatter = false,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  /** Focus the textarea on mount (used right after creating a note). */
  autoFocus?: boolean;
  /**
   * When true, the leading `--- … ---` frontmatter block renders with
   * transparent text in the backdrop (delimiters included, active line
   * too) instead of the default dimmed-visible YAML — for when a
   * Properties panel above the editor already shows those fields, so
   * the YAML is not duplicated (Obsidian "Properties in document:
   * Visible" hides the raw YAML). Colour only: glyphs keep their
   * monospace widths, so caret math is unchanged and the block stays
   * editable in the transparent textarea. Default false = unchanged.
   */
  hideFrontmatter?: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const pendingCaretRef = useRef<number | null>(null);
  // Line containing the caret: markdown markers show (dimmed) only here.
  const [caretLine, setCaretLine] = useState(0);

  const updateCaretLine = (ta: HTMLTextAreaElement | null) => {
    if (!ta) return;
    const pos = ta.selectionStart ?? 0;
    const line = ta.value.slice(0, pos).split("\n").length - 1;
    setCaretLine((prev) => (prev === line ? prev : line));
  };

  const syncScroll = () => {
    const ta = textareaRef.current;
    const bd = backdropRef.current;
    if (!ta || !bd) return;
    bd.scrollTop = ta.scrollTop;
    bd.scrollLeft = ta.scrollLeft;
  };

  // After the content changes (typing grows/shrinks lines, Tab insert):
  // restore a pending caret if any, then re-sync the backdrop scroll.
  useEffect(() => {
    if (pendingCaretRef.current !== null) {
      const ta = textareaRef.current;
      if (ta) {
        const pos = pendingCaretRef.current;
        pendingCaretRef.current = null;
        ta.setSelectionRange(pos, pos);
        updateCaretLine(ta);
      }
    }
    syncScroll();
  }, [value]);

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const ta = e.currentTarget;
    const start = ta.selectionStart ?? value.length;
    const end = ta.selectionEnd ?? start;
    pendingCaretRef.current = start + 2;
    onChange(`${value.slice(0, start)}  ${value.slice(end)}`);
  };

  // One block per source line so wrapped lines and blank lines line up 1:1
  // with the soft-wrapped textarea. Fenced-code state is tracked per line.
  const lines = value.split("\n");
  const fenceFlags = getFenceFlags(lines);
  // Frontmatter block (leading --- … ---): rendered dimmed in the editor
  // (the `---` delimiters follow the active-line marker rule above); the
  // primary Properties view lives outside the editor in Workspace. With
  // `hideFrontmatter`, the whole block is transparent instead (below).
  let fmCloseIndex = -1;
  if (lines[0]?.trimEnd() === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trimEnd() === "---" || lines[i].trimEnd() === "...") {
        fmCloseIndex = i;
        break;
      }
    }
  }
  const renderedLines = lines.map((line, index) => {
    const keyPrefix = `line-${index}`;
    const active = index === caretLine;
    const { inFence, isDelimiter } = fenceFlags[index];

    // hideFrontmatter: the leading --- … --- block (delimiters included)
    // renders fully transparent — even on the caret line — so a Properties
    // panel above the editor is the only visible copy of the YAML. Plain
    // text at the same monospace metrics: widths preserved, caret math
    // unchanged, block still editable via the transparent textarea.
    if (hideFrontmatter && fmCloseIndex >= 0 && index <= fmCloseIndex) {
      return (
        <div key={index} className={LINE_CLASSES}>
          <span className="text-transparent">{line}</span>
        </div>
      );
    }

    if (isDelimiter) {
      return (
        <div key={index} className={`${LINE_CLASSES} ${CODE_BG_CLASS}`}>
          <span className={markerClass(active)}>{line}</span>
        </div>
      );
    }

    if (inFence) {
      return (
        <div key={index} className={`${LINE_CLASSES} ${CODE_BG_CLASS}`}>
          {line}
        </div>
      );
    }

    const content = renderLineContent(line, keyPrefix, active);
    return (
      <div key={index} className={LINE_CLASSES}>
        {fmCloseIndex >= 0 && index <= fmCloseIndex ? (
          <span className="text-zinc-500 dark:text-zinc-400">{content}</span>
        ) : (
          content
        )}
      </div>
    );
  });

  return (
    <div
      className={`relative h-[30rem] w-full overflow-hidden rounded-md border border-zinc-300 bg-white dark:border-zinc-700 dark:bg-zinc-950 ${className}`}
    >
      {/* Rendered layer: same text metrics + wrapping as the textarea,
          scroll-synced from it, never interactive. */}
      <div
        ref={backdropRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 overflow-y-auto overflow-x-hidden [scrollbar-gutter:stable]"
      >
        <div className={`${SHARED_TEXT_CLASSES} min-h-full`}>{renderedLines}</div>
      </div>

      {/* Editable layer: transparent text, visible caret + selection. */}
      <textarea
        ref={textareaRef}
        value={value}
        autoFocus={autoFocus}
        onChange={(e) => {
          updateCaretLine(e.currentTarget);
          onChange(e.target.value);
        }}
        onKeyDown={handleKeyDown}
        onKeyUp={(e) => updateCaretLine(e.currentTarget)}
        onClick={(e) => updateCaretLine(e.currentTarget)}
        onSelect={(e) => updateCaretLine(e.currentTarget)}
        onFocus={(e) => updateCaretLine(e.currentTarget)}
        onScroll={syncScroll}
        placeholder={placeholder}
        aria-label={ariaLabel}
        spellCheck={false}
        wrap="soft"
        className={`${SHARED_TEXT_CLASSES} absolute inset-0 h-full w-full resize-none overflow-y-auto overflow-x-hidden border-0 bg-transparent text-transparent caret-zinc-900 selection:bg-blue-200/70 selection:text-transparent focus:outline-none dark:caret-zinc-100 dark:selection:bg-blue-400/40 [-webkit-text-fill-color:transparent] [scrollbar-gutter:stable]`}
      />
    </div>
  );
}
