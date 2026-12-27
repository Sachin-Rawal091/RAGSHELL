import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseInlineMarkdown, parseMarkdown } from "../src/renderer/utils/markdownUtils";

test("parseMarkdown parses headings, bold/code bullets, paragraphs, and fenced code cleanly", () => {
  const sample = [
    "Based on the provided text, the **Bureau of India Standards (BIS)** serves as:",
    "",
    "* **Source of Truth:** The official websites (`bis.gov.in` and `standards.bis.gov.in`).",
    "* **Taxonomy:** Aligns with BIS divisions.",
    "",
    "### Example",
    "```json",
    '{"ok": true}',
    "```",
  ].join("\n");

  const blocks = parseMarkdown(sample);
  assert.equal(blocks[0].type, "paragraph");
  assert.equal(blocks[1].type, "ul");
  if (blocks[1].type === "ul") {
    assert.equal(blocks[1].items.length, 2);
    assert.equal(blocks[1].items[0].tokens[0].type, "strong");
    assert.ok(blocks[1].items[0].tokens.some((t) => t.type === "code" && t.value === "bis.gov.in"));
  }
  assert.equal(blocks[2].type, "heading");
  assert.equal(blocks[3].type, "code");
  if (blocks[3].type === "code") {
    assert.equal(blocks[3].lang, "json");
    assert.equal(blocks[3].value, '{"ok": true}');
  }
});

test("parseInlineMarkdown blocks unsafe link schemes while preserving safe links", () => {
  const tokens = parseInlineMarkdown(
    "[safe](https://bis.gov.in) and [bad](javascript:alert(1)) and foo_bar_baz"
  );
  assert.equal(tokens[0].type, "link");
  if (tokens[0].type === "link") {
    assert.equal(tokens[0].href, "https://bis.gov.in");
  }
  assert.ok(!tokens.some((t) => t.type === "link" && /javascript:/i.test(t.href)));
  assert.ok(tokens.some((t) => t.type === "text" && t.value.includes("foo_bar_baz")));
});

test("MarkdownText avoids dangerouslySetInnerHTML and hardcoded hex colors, and CaseResults and RunView use it", () => {
  const desktopRoot = path.resolve(__dirname, "../../../..");
  const mdSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/MarkdownText.tsx"),
    "utf8"
  );
  const caseSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/comparison/CaseResults.tsx"),
    "utf8"
  );
  const runViewSrc = fs.readFileSync(
    path.join(desktopRoot, "src/renderer/components/RunView.tsx"),
    "utf8"
  );
  assert.equal(/dangerouslySetInnerHTML/.test(mdSrc), false);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(mdSrc), false);
  assert.match(caseSrc, /<MarkdownText\s+content=\{answerText\}\s*\/>/);
  assert.match(runViewSrc, /<MarkdownText\s+content=\{turn\.answer\}\s*\/>/);
});
