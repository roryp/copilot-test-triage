import {test} from "node:test";
import assert from "node:assert/strict";
import {applyDiscount, chargesUrl, formatPrice, subtotal} from "./cart.js";

// Three tests fail on purpose: a code regression, a wrong expectation and a missing environment variable.

test("subtotal adds price times quantity", () => {
  assert.equal(subtotal([{price: 250, quantity: 2}, {price: 100, quantity: 1}]), 600);
});

test("applyDiscount takes 10% off a 200 total", () => {
  assert.equal(applyDiscount(200, 10), 180);
});

test("formatPrice always shows two decimals", () => {
  assert.equal(formatPrice(550), "$5.5");
});

test("chargesUrl points at the payment gateway", () => {
  assert.match(chargesUrl(), /\/v1\/charges$/);
});
