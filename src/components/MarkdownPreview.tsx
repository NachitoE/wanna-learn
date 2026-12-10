/** Minimal safe Markdown preview (headings, lists, bold, inline code, [[wikilinks]]).
 *  Real rendering (react-markdown) lands with the editor step; this keeps the
 *  frontend dependency-free and XSS-safe since everything renders as text nodes. */

function renderInline(text: string, keyPrefix: string) {
  const parts = text.split(/(\[\[[^\]]+\]\]|\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean);
  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`;
    if (part.startsWith("[[") && part.endsWith("]]")) {
      return (
        <span key={key} className="font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
          {part.slice(2, -2)}
        </span>
      );
    }
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={key} className="rounded bg-zinc-100 px-1 font-mono text-[0.85em] dark:bg-zinc-800">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={key}>{part}</span>;
  });
}

export function MarkdownPreview({ content }: { content: string }) {
  const lines = content.split("\n");
  const blocks: React.ReactNode[] = [];
  let listItems: string[] = [];

  const flushList = (key: string) => {
    if (listItems.length === 0) return;
    blocks.push(
      <ul key={key} className="list-disc space-y-1 pl-5">
        {listItems.map((item, i) => (
          <li key={i}>{renderInline(item, `${key}-${i}`)}</li>
        ))}
      </ul>,
    );
    listItems = [];
  };

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("- ")) {
      listItems.push(trimmed.slice(2));
      return;
    }
    flushList(`list-${index}`);
    if (!trimmed) return;
    if (trimmed.startsWith("### ")) {
      blocks.push(<h3 key={index} className="text-base font-semibold">{renderInline(trimmed.slice(4), `h3-${index}`)}</h3>);
    } else if (trimmed.startsWith("## ")) {
      blocks.push(<h2 key={index} className="text-lg font-semibold">{renderInline(trimmed.slice(3), `h2-${index}`)}</h2>);
    } else if (trimmed.startsWith("# ")) {
      blocks.push(<h1 key={index} className="text-xl font-bold">{renderInline(trimmed.slice(2), `h1-${index}`)}</h1>);
    } else if (trimmed.startsWith("![")) {
      const match = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
      blocks.push(
        <p key={index} className="rounded border border-dashed border-zinc-300 px-3 py-2 font-mono text-xs text-zinc-500 dark:border-zinc-700">
          🖼 {match ? `${match[1] || match[2]}` : trimmed}
        </p>,
      );
    } else {
      blocks.push(<p key={index}>{renderInline(trimmed, `p-${index}`)}</p>);
    }
  });
  flushList("list-end");

  return <div className="space-y-3 leading-7">{blocks}</div>;
}
