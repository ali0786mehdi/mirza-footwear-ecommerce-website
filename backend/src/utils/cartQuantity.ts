/** Quantity limits apply per product and shoe size, not per request. */
export const MAX_CART_QUANTITY = 10;

export function isValidCartQuantity(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity >= 1 && quantity <= MAX_CART_QUANTITY;
}
