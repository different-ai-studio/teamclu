import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LOW_BALANCE_CREDITS,
  lowBalanceTransition,
} from "../src/credits.js";

const T = DEFAULT_LOW_BALANCE_CREDITS;

test("default threshold is 1000 UI points", () => {
  assert.equal(DEFAULT_LOW_BALANCE_CREDITS, 1000 * 100_000);
});

test("crossing from at-or-above the threshold to below claims one alert", () => {
  assert.equal(lowBalanceTransition(T, T - 1, T, false), "claim");
  assert.equal(lowBalanceTransition(T + 50, T - 10, T, false), "claim");
});

test("exactly the threshold is not low", () => {
  assert.equal(lowBalanceTransition(T + 1, T, T, false), "none");
});

test("staying below the threshold does not claim again", () => {
  assert.equal(lowBalanceTransition(T - 1, T - 20, T, true), "none");
  assert.equal(lowBalanceTransition(T - 1, T - 20, T, false), "none");
});

test("recovering to the threshold resets the episode", () => {
  assert.equal(lowBalanceTransition(T - 1, T, T, true), "reset");
  assert.equal(lowBalanceTransition(T - 1, T + 100, T, true), "reset");
});

test("a team that starts already below the threshold is not claimed", () => {
  assert.equal(lowBalanceTransition(0, T - 1, T, false), "none");
});
