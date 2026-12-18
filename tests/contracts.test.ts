import test from "node:test";
import assert from "node:assert/strict";
import { ACCOUNT_COLOR_PALETTE } from "../src/types/calendar";

test("ACCOUNT_COLOR_PALETTE defines 8 distinct hex colors", () => {
  assert.equal(ACCOUNT_COLOR_PALETTE.length, 8);
  assert.equal(new Set(ACCOUNT_COLOR_PALETTE).size, 8);
  for (const hex of ACCOUNT_COLOR_PALETTE) {
    assert.match(hex, /^#[0-9A-F]{6}$/);
  }
});
