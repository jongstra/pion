import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_FRACTION,
  HEAD_LINES,
  countLines,
  estimateTokens,
  firstLines,
  shouldTrimRead,
  trimmedReadMessage,
} from "../lib/read-guard.mjs";

test("estimateTokens uses the ~3.5 chars/token heuristic", () => {
  assert.equal(estimateTokens(35), 10);
  assert.equal(estimateTokens(0), 0);
});

test("firstLines and countLines behave on edges", () => {
  assert.equal(firstLines("a\nb\nc", 2), "a\nb");
  assert.equal(firstLines("a", 5), "a");
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a\nb\nc"), 3);
});

test("shouldTrimRead: unknown window does not trim; long lines still trim", () => {
  assert.equal(
    shouldTrimRead({ contentChars: 1e9, currentTokens: 0, contextWindow: 0, lineCount: 5000 }),
    false,
  );
  assert.equal(
    shouldTrimRead({ contentChars: 1e9, currentTokens: 0, contextWindow: 1000, lineCount: HEAD_LINES }),
    true,
  );
});

test("shouldTrimRead with known usage: trims only when current + estimate crosses the window", () => {
  const base = { contentChars: 3500, lineCount: 100, contextWindow: 2000 }; // est = 1000
  assert.equal(shouldTrimRead({ ...base, currentTokens: 500 }), false); // 1500 < 2000
  assert.equal(shouldTrimRead({ ...base, currentTokens: 1500 }), true); // 2500 > 2000
});

test("shouldTrimRead with unknown usage: trims past the fallback fraction", () => {
  const window = 2000;
  const overChars = Math.ceil(window * FALLBACK_FRACTION * 3.5) + 35;
  assert.equal(
    shouldTrimRead({ contentChars: overChars, currentTokens: null, contextWindow: window, lineCount: 100 }),
    true,
  );
  assert.equal(
    shouldTrimRead({ contentChars: 350, currentTokens: null, contextWindow: window, lineCount: 100 }),
    false,
  );
});

test("trimmedReadMessage names the numbers the model needs", () => {
  const msg = trimmedReadMessage({ shownLines: 30, totalLines: 1200, estTokens: 40000, contextWindow: 32768 });
  assert.ok(msg.includes("1200 lines"));
  assert.ok(msg.includes("40000 tokens"));
  assert.ok(msg.includes("32768"));
  assert.ok(msg.includes("offset"));
  assert.ok(msg.includes("Do NOT re-read"));
});
