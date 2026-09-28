import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_FRACTION,
  estimateTokens,
  firstLines,
  shouldTrimRead,
} from "../lib/read-guard.mjs";

test("estimateTokens uses the ~3.5 chars/token heuristic", () => {
  assert.equal(estimateTokens(35), 10);
  assert.equal(estimateTokens(0), 0);
});

test("firstLines behaves on edges", () => {
  assert.equal(firstLines("a\nb\nc", 2), "a\nb");
  assert.equal(firstLines("a", 5), "a");
});

test("shouldTrimRead: unknown window does not trim; long lines still trim", () => {
  assert.equal(
    shouldTrimRead({ contentChars: 1e9, currentTokens: 0, contextWindow: 0 }),
    false,
  );
  assert.equal(
    shouldTrimRead({ contentChars: 1e9, currentTokens: 0, contextWindow: 1000 }),
    true,
  );
});

test("shouldTrimRead with known usage reserves room for the response", () => {
  const base = { contentChars: 3500, contextWindow: 2000 }; // est = 1000
  assert.equal(shouldTrimRead({ ...base, currentTokens: 500 }), false);
  assert.equal(shouldTrimRead({ ...base, currentTokens: 501 }), true);
});

test("shouldTrimRead with unknown usage: trims past the fallback fraction", () => {
  const window = 2000;
  const overChars = Math.ceil(window * FALLBACK_FRACTION * 3.5) + 35;
  assert.equal(
    shouldTrimRead({ contentChars: overChars, currentTokens: null, contextWindow: window }),
    true,
  );
  assert.equal(
    shouldTrimRead({ contentChars: 350, currentTokens: null, contextWindow: window }),
    false,
  );
});
