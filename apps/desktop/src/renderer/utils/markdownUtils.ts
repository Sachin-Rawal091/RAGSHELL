export type InlineToken =
  | { type: "text"; value: string }
  | { type: "strong"; children: InlineToken[] }
  | { type: "em"; children: InlineToken[] }
  | { type: "code"; value: string }
  | { type: "link"; label: string; href: string };

export interface ListItemBlock {
  tokens: InlineToken[];
  children?: MarkdownBlock[];
}

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; tokens: InlineToken[] }
  | { type: "paragraph"; lines: InlineToken[][] }
  | { type: "code"; lang: string; value: string }
  | { type: "ul"; items: ListItemBlock[] }
  | { type: "ol"; items: ListItemBlock[] }
  | { type: "blockquote"; blocks: MarkdownBlock[] }
  | { type: "hr" };

const SAFE_URL_RE = /^(?:https?:\/\/|mailto:)/i;

export function isSafeMarkdownHref(href: string): boolean {
  const trimmed = href.trim();
  return SAFE_URL_RE.test(trimmed);
}

const MAX_MD_DEPTH = 16;

function parseHeadingLine(trimmed: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  let hashes = 0;
  while (hashes < trimmed.length && hashes < 4 && trimmed[hashes] === "#") {
    hashes += 1;
  }
  if (hashes === 0 || hashes >= trimmed.length || (trimmed[hashes] !== " " && trimmed[hashes] !== "\t")) {
    return null;
  }
  let text = trimmed.slice(hashes).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") {
    end -= 1;
  }
  if (end < text.length && (end === 0 || text[end - 1] === " " || text[end - 1] === "\t")) {
    text = text.slice(0, end).trim();
  }
  if (!text) return null;
  return { level: hashes as 1 | 2 | 3 | 4, text };
}

/**
 * Parse inline markdown (`code`, **bold**, *italic*, [label](safe-url))
 * into pure AST tokens with zero HTML interpolation.
 */
export function parseInlineMarkdown(input: string, depth = 0): InlineToken[] {
  if (depth >= MAX_MD_DEPTH) {
    return input ? [{ type: "text", value: input }] : [];
  }
  const tokens: InlineToken[] = [];
  let i = 0;

  const pushText = (text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === "text") {
      prev.value += text;
    } else {
      tokens.push({ type: "text", value: text });
    }
  };

  while (i < input.length) {
    // Inline code span: `...`
    if (input[i] === "`") {
      const end = input.indexOf("`", i + 1);
      if (end > i + 1) {
        tokens.push({ type: "code", value: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Safe link: [label](url)
    if (input[i] === "[") {
      const closeBracket = input.indexOf("]", i + 1);
      if (closeBracket > i + 1 && input[closeBracket + 1] === "(") {
        const closeParen = input.indexOf(")", closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = input.slice(i + 1, closeBracket);
          const href = input.slice(closeBracket + 2, closeParen).trim();
          if (isSafeMarkdownHref(href)) {
            tokens.push({ type: "link", label, href });
            i = closeParen + 1;
            continue;
          }
          pushText(label);
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bold: **...** or __...__
    if (
      (input[i] === "*" && input[i + 1] === "*") ||
      (input[i] === "_" && input[i + 1] === "_")
    ) {
      const marker = input.slice(i, i + 2);
      const end = input.indexOf(marker, i + 2);
      if (end > i + 2) {
        tokens.push({
          type: "strong",
          children: parseInlineMarkdown(input.slice(i + 2, end), depth + 1),
        });
        i = end + 2;
        continue;
      }
    }

    // Italic: *...* or _..._ (avoid breaking snake_case words)
    if (input[i] === "*" || input[i] === "_") {
      const marker = input[i];
      const prevChar = i > 0 ? input[i - 1] : " ";
      const nextChar = i + 1 < input.length ? input[i + 1] : " ";
      const wordChar = /[A-Za-z0-9]/;
      if (
        nextChar !== " " &&
        !(marker === "_" && wordChar.test(prevChar))
      ) {
        let end = input.indexOf(marker, i + 1);
        while (
          end > i + 1 &&
          marker === "_" &&
          end + 1 < input.length &&
          wordChar.test(input[end + 1])
        ) {
          end = input.indexOf(marker, end + 1);
        }
        if (end > i + 1 && input[end - 1] !== " ") {
          tokens.push({
            type: "em",
            children: parseInlineMarkdown(input.slice(i + 1, end), depth + 1),
          });
          i = end + 1;
          continue;
        }
      }
    }

    pushText(input[i]);
    i += 1;
  }

  return tokens;
}

const FENCE_RE = /^```([\w+-]*)\s*$/;
const HR_RE = /^(?:-{3,}|\*{3,}|_{3,})\s*$/;
const UL_RE = /^(\s*)([*\-•])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const QUOTE_RE = /^>\s?(.*)$/;

function parseListBlock(
  lines: string[],
  startIndex: number,
  kind: "ul" | "ol",
  depth = 0
): { block: MarkdownBlock; nextIndex: number } {
  const re = kind === "ul" ? UL_RE : OL_RE;
  const baseMatch = lines[startIndex].match(re)!;
  const baseIndent = baseMatch[1].length;
  const items: ListItemBlock[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Allow a single blank line only if next non-empty line continues the same list
      let look = i + 1;
      while (look < lines.length && !lines[look].trim()) look += 1;
      if (look < lines.length && re.test(lines[look])) {
        i = look;
        continue;
      }
      break;
    }

    const match = line.match(re);
    if (match && match[1].length === baseIndent) {
      items.push({ tokens: parseInlineMarkdown(match[3]) });
      i += 1;
      continue;
    }

    // Nested indented child list
    const nestedUl = line.match(UL_RE);
    const nestedOl = line.match(OL_RE);
    const nested = nestedUl ?? nestedOl;
    if (nested && nested[1].length > baseIndent && items.length > 0 && depth < MAX_MD_DEPTH) {
      const childKind: "ul" | "ol" = nestedUl ? "ul" : "ol";
      const parsedChild = parseListBlock(lines, i, childKind, depth + 1);
      const last = items[items.length - 1];
      last.children = [...(last.children ?? []), parsedChild.block];
      i = parsedChild.nextIndex;
      continue;
    }

    break;
  }

  return { block: { type: kind, items }, nextIndex: i };
}

/**
 * Parse a markdown string into safe structured block & inline AST nodes.
 * Zero HTML strings or dangerouslySetInnerHTML used.
 */
export function parseMarkdown(source: string, depth = 0): MarkdownBlock[] {
  const normalized = (source || "").replace(/\r\n?/g, "\n");
  if (depth >= MAX_MD_DEPTH) {
    return normalized.trim()
      ? [{ type: "paragraph", lines: [[{ type: "text", value: normalized }]] }]
      : [];
  }
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = trimmed.match(FENCE_RE);
    if (fence) {
      const lang = fence[1] || "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", lang, value: codeLines.join("\n") });
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Heading
    const heading = parseHeadingLine(trimmed);
    if (heading) {
      blocks.push({
        type: "heading",
        level: heading.level,
        tokens: parseInlineMarkdown(heading.text),
      });
      i += 1;
      continue;
    }

    // Blockquote
    if (QUOTE_RE.test(trimmed)) {
      const qLines: string[] = [];
      while (i < lines.length) {
        const m = lines[i].trim().match(QUOTE_RE);
        if (!m) break;
        qLines.push(m[1]);
        i += 1;
      }
      blocks.push({ type: "blockquote", blocks: parseMarkdown(qLines.join("\n"), depth + 1) });
      continue;
    }

    // Unordered list
    if (UL_RE.test(line)) {
      const parsed = parseListBlock(lines, i, "ul", depth + 1);
      blocks.push(parsed.block);
      i = parsed.nextIndex;
      continue;
    }

    // Ordered list
    if (OL_RE.test(line)) {
      const parsed = parseListBlock(lines, i, "ol", depth + 1);
      blocks.push(parsed.block);
      i = parsed.nextIndex;
      continue;
    }

    // Paragraph (stop before another block construct)
    const paraLines: InlineToken[][] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (
        !curTrim ||
        FENCE_RE.test(curTrim) ||
        HR_RE.test(curTrim) ||
        parseHeadingLine(curTrim) ||
        QUOTE_RE.test(curTrim) ||
        UL_RE.test(cur) ||
        OL_RE.test(cur)
      ) {
        break;
      }
      paraLines.push(parseInlineMarkdown(curTrim));
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: "paragraph", lines: paraLines });
    }
  }

  return blocks;
}
