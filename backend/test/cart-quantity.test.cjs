const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Cart = require('../dist/models/Cart.model').default;
const Product = require('../dist/models/Product.model').default;
const { addToCartService, updateCartItemService } = require('../dist/services/cart.service');
const { addToCartSchema, updateCartItemSchema } = require('../dist/validators/cart.validator');
const productId = '000000000000000000000001';
const itemId = '000000000000000000000002';
const userId = '000000000000000000000003';

test('cart API rejects fractional pair quantities', () => {
  assert.equal(addToCartSchema.safeParse({ body: { productId, size: 8, quantity: 1.5 } }).success, false);
  assert.equal(updateCartItemSchema.safeParse({ body: { quantity: 2.5 } }).success, false);
  assert.equal(addToCartSchema.safeParse({ body: { productId, size: 8, quantity: 1 } }).success, true);
  assert.equal(updateCartItemSchema.safeParse({ body: { quantity: 10 } }).success, true);
});

function mockCart(t, quantity, active = true) {
  const cart = {
    _id: 'cart', items: [{ _id: itemId, product: productId, size: 8, quantity }],
    save: t.mock.fn(async () => {}),
  };
  t.mock.method(Product, 'findById', async () => ({ isActive: active, sizes: [{ size: 8, stock: 50 }] }));
  t.mock.method(Cart, 'findOne', async () => cart);
  t.mock.method(Cart, 'findById', () => ({ populate: async () => cart }));
  return cart;
}

test('adding to an existing cart line cannot exceed the ten-pair limit', async t => {
  const cart = mockCart(t, 9);
  await assert.rejects(addToCartService(userId, { productId, size: 8, quantity: 2 }), { statusCode: 400 });
  assert.equal(cart.items[0].quantity, 9);
  assert.equal(cart.save.mock.callCount(), 0);
});

test('the exact ten-pair limit is accepted when stock is available', async t => {
  const cart = mockCart(t, 9);
  const result = await addToCartService(userId, { productId, size: 8, quantity: 1 });
  assert.equal(result.items[0].quantity, 10);
  assert.equal(cart.save.mock.callCount(), 1);
});

test('a discontinued product cannot have its quantity edited', async t => {
  const cart = mockCart(t, 1, false);
  await assert.rejects(updateCartItemService(userId, itemId, 2), { statusCode: 400 });
  assert.equal(cart.items[0].quantity, 1);
  assert.equal(cart.save.mock.callCount(), 0);
});

test('service rejects invalid quantities even without HTTP validation', async t => {
  const cart = mockCart(t, 1);
  for (const quantity of [0, -1, 1.5, 11, Infinity, NaN]) {
    await assert.rejects(addToCartService(userId, { productId, size: 8, quantity }), { statusCode: 400 });
    await assert.rejects(updateCartItemService(userId, itemId, quantity), { statusCode: 400 });
  }
  assert.equal(cart.save.mock.callCount(), 0);
  assert.equal(cart.items[0].quantity, 1);
});

test('checkout rejects a legacy cart with an invalid pair quantity before stock writes', async t => {
  const { createOrderService } = require('../dist/services/order.service');
  t.mock.method(mongoose.connection, 'transaction', async fn => fn({}));
  t.mock.method(Cart, 'findOne', () => ({
    session: async () => ({ items: [{ product: productId, size: 8, name: 'Sample', quantity: 1.5 }] }),
  }));
  const productRead = t.mock.method(Product, 'findById', async () => null);
  const stockWrite = t.mock.method(Product, 'updateOne', async () => null);
  await assert.rejects(createOrderService(userId, { paymentMethod: 'cod' }), { statusCode: 400 });
  assert.equal(productRead.mock.callCount(), 0);
  assert.equal(stockWrite.mock.callCount(), 0);
});

test('standalone MongoDB fails closed without attempting a nontransactional checkout', async t => {
  const { createOrderService } = require('../dist/services/order.service');
  t.mock.method(mongoose.connection, 'transaction', async () => {
    throw Object.assign(new Error('Transaction numbers require a replica set'), { code: 20 });
  });
  const cartLookup = t.mock.method(Cart, 'findOne', () => { throw new Error('must not run'); });
  await assert.rejects(createOrderService(userId, { paymentMethod: 'cod' }), { statusCode: 503 });
  assert.equal(cartLookup.mock.callCount(), 0);
});
