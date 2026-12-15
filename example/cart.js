export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

// Planted regression: subtracts the percentage as a flat amount.
export function applyDiscount(total, percent) {
  return total - percent;
}

export function formatPrice(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

export function chargesUrl(env = process.env) {
  if (!env.PAYMENT_GATEWAY_URL) throw new Error("PAYMENT_GATEWAY_URL is not set");
  return new URL("/v1/charges", env.PAYMENT_GATEWAY_URL).href;
}
