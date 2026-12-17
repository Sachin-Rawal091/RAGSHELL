import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RECURSIVE_SEPARATORS,
  appendSeparatorEntry,
  decodeEscapedSeparator,
  describeSeparatorToken,
  encodeEscapedSeparator,
  getChunkerUnitLabel,
  getChunkerValidationErrors,
  moveSeparatorEntry,
  removeSeparatorEntry,
} from "../src/renderer/utils/chunkerUiUtils";
import { extractSourceCitation } from "../src/renderer/utils/sourceFormatters";

test("default separators exclude Japanese enumeration comma by default while keeping other scripts", () => {
  assert.equal(DEFAULT_RECURSIVE_SEPARATORS.includes("、"), false);
  assert.equal(DEFAULT_RECURSIVE_SEPARATORS.includes("。"), true);
  assert.equal(DEFAULT_RECURSIVE_SEPARATORS.includes("। "), true);
  assert.equal(DEFAULT_RECURSIVE_SEPARATORS.includes(". "), true);
});

test("escaped separator round-trip preserves whitespace and commas cleanly", () => {
  for (const sep of ["\n\n", "\n", "\t", "\r\n", ", ", "a,b", "### ", "", " "]) {
    const encoded = encodeEscapedSeparator(sep);
    assert.equal(decodeEscapedSeparator(encoded), sep);
  }
  assert.equal(describeSeparatorToken("").escaped, "(empty string)");
  assert.equal(describeSeparatorToken(" ").label, "Space");
});

test("moveSeparatorEntry and append/remove preserve exact user order without sorting or deduping", () => {
  const initial = ["\n\n", ". ", " ", ""];
  const movedUp = moveSeparatorEntry(initial, 2, -1);
  assert.deepEqual(movedUp, ["\n\n", " ", ". ", ""]);

  const movedDown = moveSeparatorEntry(movedUp, 0, 1);
  assert.deepEqual(movedDown, [" ", "\n\n", ". ", ""]);

  const withCustom = appendSeparatorEntry(movedDown, ", ");
  assert.deepEqual(withCustom, [" ", "\n\n", ". ", "", ", "]);

  const removed = removeSeparatorEntry(withCustom, 1);
  assert.deepEqual(removed, [" ", ". ", "", ", "]);
});

test("getChunkerUnitLabel adapts dynamically to length_unit and token_chunker", () => {
  assert.equal(
    getChunkerUnitLabel("recursive_chunker", { length_unit: "characters" }, "chunk_size"),
    "characters"
  );
  assert.equal(
    getChunkerUnitLabel("recursive_chunker", { length_unit: "tokens" }, "chunk_overlap"),
    "tokens"
  );
  assert.equal(
    getChunkerUnitLabel("recursive_chunker", { length_unit: "tokens" }, "min_chunk_size"),
    "tokens"
  );
  assert.equal(getChunkerUnitLabel("token_chunker", {}, "chunk_size"), "tokens");
  assert.equal(getChunkerUnitLabel("recursive_chunker", {}, "separators"), null);
});

test("Stage 2 getChunkerValidationErrors detects invalid legacy bounds and respects migration default", () => {
  const badOverlap = getChunkerValidationErrors("recursive_chunker", {
    chunk_size: 50,
    chunk_overlap: 80,
  });
  assert.equal(badOverlap.length, 1);
  assert.match(badOverlap[0], /chunk_overlap \(80\)/);

  const smallLegacyToken = getChunkerValidationErrors("token_chunker", {
    chunk_size: 20,
    chunk_overlap: 5,
  });
  assert.deepEqual(smallLegacyToken, []);

  const explicitBadMin = getChunkerValidationErrors("token_chunker", {
    chunk_size: 20,
    chunk_overlap: 5,
    min_chunk_size: 25,
  });
  assert.equal(explicitBadMin.length, 1);
  assert.match(explicitBadMin[0], /min_chunk_size \(25\)/);
});

test("extractSourceCitation extracts char spans and page from location or serialized LanceDB metadata", () => {
  const fromLoc = extractSourceCitation({
    location: { page: 3, start_char: 100, end_char: 240, source_spans: [[100, 150], [160, 240]] },
  });
  assert.deepEqual(fromLoc, { page: 3, startChar: 100, endChar: 240, spanCount: 2 });

  const fromLance = extractSourceCitation({
    metadata: JSON.stringify({ page: 2, start_char: 10, end_char: 88 }),
  });
  assert.deepEqual(fromLance, {
    page: 2,
    startChar: 10,
    endChar: 88,
    spanCount: undefined,
  });
});
