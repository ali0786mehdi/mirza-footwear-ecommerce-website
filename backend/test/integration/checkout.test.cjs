// Real replica-set tests. Never connect this suite to a production database.
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const Cart = require('../../dist/models/Cart.model').default;
const Product = require('../../dist/models/Product.model').default;
const Coupon = require('../../dist/models/Coupon.model').default;
const Order = require('../../dist/models/Order.model').default;
const { createOrderService, cancelOrderService, updateOrderStatusService } = require('../../dist/services/order.service');

const models = [Cart, Product, Coupon, Order];
const dbName = 'mirza_checkout_test_' + randomUUID().replaceAll('-', '');
const id = () => new mongoose.Types.ObjectId();
let connected = false;
before(async () => {
  const uri = process.env.MONGO_TEST_URI;
  assert.ok(uri, 'Set MONGO_TEST_URI to a disposable local replica set');
  const url = new URL(uri);
  assert.equal(url.protocol, 'mongodb:');
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'Only a local test database is permitted');
  assert.ok(!url.username && !url.password && url.searchParams.get('replicaSet'));
  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 15000 });
  connected = true;
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(hello.setName && hello.isWritablePrimary, 'A writable replica set is required');
  for (const model of models) await model.init();
});
beforeEach(async () => {
  for (const model of models) await model.deleteMany({});
});
after(async () => {
  try {
    if (connected && mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
  } finally { await mongoose.disconnect(); }
});

const address = {
  fullName: 'Integration Test', phone: '0000000000', street: 'Test street',
  city: 'Test city', state: 'Test state', pincode: '000000', country: 'India',
};
const checkout = (user, options = {}) => createOrderService(String(user), {
  shippingAddress: address, paymentMethod: 'cod', ...options,
});
const product = (sizes = [{ size: 8, stock: 1 }, { size: 9, stock: 10 }]) => Product.create({
  name: 'Test shoe', slug: 'shoe-' + randomUUID(), description: 'Test description',
  shortDescription: 'Test shoe', category: id(), price: 500, images: ['https://example.com/shoe.png'],
  sizes, color: 'black', gender: 'unisex',
});
const line = (p, size = 8, quantity = 1) => ({
  product: p._id, size, quantity, price: 500, name: p.name, image: p.images[0],
});
const cart = (user, items) => Cart.create({ user, items });
const coupon = (usageLimit = 1) => Coupon.create({
  code: 'TEST10', discountType: 'percentage', discountValue: 10,
  usageLimit, expiresAt: new Date(Date.now() + 60 * 60 * 1000),
});
async function assertStock(p, expected) {
  const fresh = await Product.findById(p._id);
  assert.deepEqual(fresh.sizes.map(s => s.stock), expected);
  assert.equal(fresh.totalStock, expected.reduce((a,b) => a+b, 0));
}
async function assertCart(user, quantities) {
  const fresh = await Cart.findOne({ user });
  assert.deepEqual(fresh.items.map(i => i.quantity), quantities);
  assert.equal(fresh.totalAmount, quantities.reduce((a,b) => a + b * 500, 0));
}
function singleWinner(results, statusCode) {
  const successes = results.filter(r => r.status === 'fulfilled');
  const failures = results.filter(r => r.status === 'rejected');
  assert.equal(successes.length, 1, String(failures[0]?.reason?.stack || 'expected one successful checkout'));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason.statusCode, statusCode);
  return successes[0].value;
}

test('two buyers racing for the last size-8 pair cannot oversell; totalStock is repaired', async () => {
  const p = await product();
  await Product.updateOne({ _id: p._id }, { $set: { totalStock: 999 } });
  const a = id(), b = id();
  await cart(a, [line(p)]); await cart(b, [line(p)]);
  const order = singleWinner(await Promise.allSettled([checkout(a), checkout(b)]), 409);
  assert.equal(await Order.countDocuments(), 1);
  await assertStock(p, [0, 10]);
  await assertCart(a, String(order.user) === String(a) ? [] : [1]);
  await assertCart(b, String(order.user) === String(b) ? [] : [1]);
  assert.equal(order.itemsTotal, 500);
  assert.equal(order.shippingCharge, 99);
  assert.equal(order.taxAmount, 90);
  assert.equal(order.totalAmount, 689);
});

test('same cart submitted concurrently is consumed only once even with ample stock', async () => {
  const p = await product([{ size: 8, stock: 5 }]), user = id();
  await cart(user, [line(p)]);
  singleWinner(await Promise.allSettled([checkout(user), checkout(user)]), 400);
  await assertStock(p, [4]); await assertCart(user, []);
  assert.equal(await Order.countDocuments(), 1);
});

test('multi-line order with unavailable later size rolls back earlier stock, coupon and cart', async () => {
  const p = await product([{ size: 8, stock: 3 }, { size: 9, stock: 0 }]), user = id();
  const c = await coupon();
  await cart(user, [line(p, 8, 2), line(p, 9, 1)]);
  await assert.rejects(checkout(user, { couponCode: c.code }), { statusCode: 409 });
  await assertStock(p, [3, 0]); await assertCart(user, [2, 1]);
  assert.equal((await Coupon.findById(c._id)).usedCount, 0);
  assert.equal(await Order.countDocuments(), 0);
});

test('stock in a different size cannot satisfy requested size', async () => {
  const p = await product([{ size: 8, stock: 0 }, { size: 9, stock: 99 }]), user = id();
  await cart(user, [line(p)]);
  await assert.rejects(checkout(user), { statusCode: 409 });
  await assertStock(p, [0, 99]); await assertCart(user, [1]);
  assert.equal(await Order.countDocuments(), 0);
});

test('one remaining coupon redemption has one winner across different products', async () => {
  const p = await product(), q = await product(), a = id(), b = id(), c = await coupon();
  await cart(a, [line(p)]); await cart(b, [line(q)]);
  const order = singleWinner(await Promise.allSettled([
    checkout(a, { couponCode: c.code }), checkout(b, { couponCode: c.code }),
  ]), 409);
  const aWon = String(order.user) === String(a);
  await assertStock(p, [aWon ? 0 : 1, 10]); await assertStock(q, [aWon ? 1 : 0, 10]);
  await assertCart(a, aWon ? [] : [1]); await assertCart(b, aWon ? [1] : []);
  assert.equal((await Coupon.findById(c._id)).usedCount, 1);
  assert.equal(await Order.countDocuments(), 1);
  assert.equal(order.discountAmount, 50);
  assert.equal(order.totalAmount, 639);
});

test('database rejection of order insert rolls back stock, coupon and cart', async () => {
  const p = await product([{ size: 8, stock: 5 }]), a = id(), b = id(), c = await coupon(5);
  const index = await Order.collection.createIndex({ notes: 1 }, { unique: true, sparse: true });
  try {
    await cart(a, [line(p)]); await checkout(a, { notes: 'unique test marker' });
    await cart(b, [line(p, 8, 2)]);
    await assert.rejects(checkout(b, { notes: 'unique test marker', couponCode: c.code }),
      error => error.code === 11000);
    await assertStock(p, [4]); await assertCart(b, [2]);
    assert.equal((await Coupon.findById(c._id)).usedCount, 0);
    assert.equal(await Order.countDocuments(), 1);
  } finally { await Order.collection.dropIndex(index); }
});

test('concurrent customer and admin cancellation restore stock once, including retries', async () => {
  const p = await product(), user = id(), c = await coupon();
  await cart(user, [line(p)]); const order = await checkout(user, { couponCode: c.code });
  const results = await Promise.all([
    cancelOrderService(String(order._id), String(user)),
    updateOrderStatusService(String(order._id), 'cancelled'),
    cancelOrderService(String(order._id), String(user)),
  ]);
  for (const result of results) assert.equal(result.orderStatus, 'cancelled');
  await assertStock(p, [1, 10]);
  assert.equal((await Order.findById(order._id)).orderStatus, 'cancelled');
  assert.equal((await Coupon.findById(c._id)).usedCount, 1);
  await assert.rejects(cancelOrderService(String(order._id), String(id())), { statusCode: 403 });
  await assertStock(p, [1, 10]);
});

test('customer cancellation racing with admin processing can commit only one transition', async () => {
  const p = await product(), user = id();
  await cart(user, [line(p)]); const order = await checkout(user);
  await updateOrderStatusService(String(order._id), 'confirmed');
  const result = singleWinner(await Promise.allSettled([
    cancelOrderService(String(order._id), String(user)),
    updateOrderStatusService(String(order._id), 'processing'),
  ]), 400);
  assert.equal((await Order.findById(order._id)).orderStatus, result.orderStatus);
  await assertStock(p, [result.orderStatus === 'cancelled' ? 1 : 0, 10]);
});

test('missing SKU during cancellation rolls back order status and prior restorations', async () => {
  const p = await product([{ size: 8, stock: 5 }, { size: 9, stock: 5 }]), user = id();
  await cart(user, [line(p), line(p, 9)]);
  const order = await checkout(user);
  await Product.updateOne({ _id: p._id }, { $pull: { sizes: { size: 9 } }, $set: { totalStock: 4 } });
  await assert.rejects(cancelOrderService(String(order._id), String(user)), { statusCode: 409 });
  assert.equal((await Order.findById(order._id)).orderStatus, 'pending');
  await assertStock(p, [4]);
});

test('a stale cart edit cannot resurrect checked-out items', async () => {
  const p = await product([{ size: 8, stock: 5 }]), user = id();
  await cart(user, [line(p)]);
  const stale = await Cart.findOne({ user });
  await checkout(user);
  stale.items[0].quantity = 2;
  await assert.rejects(stale.save(), { name: 'VersionError' });
  await assertCart(user, []); await assertStock(p, [4]);
});

test('duplicate size entries are rejected without changing ambiguous stock', async () => {
  const p = await product([{ size: 8, stock: 3 }, { size: 8, stock: 2 }]), user = id();
  await cart(user, [line(p)]);
  await assert.rejects(checkout(user), { statusCode: 409 });
  await assertStock(p, [3, 2]); await assertCart(user, [1]);
  assert.equal(await Order.countDocuments(), 0);
});

test('independent successful checkouts create distinct order references', async () => {
  const p = await product([{ size: 8, stock: 4 }]), a = id(), b = id();
  await cart(a, [line(p, 8, 2)]); await cart(b, [line(p)]);
  const orders = await Promise.all([checkout(a), checkout(b)]);
  assert.notEqual(orders[0].orderNumber, orders[1].orderNumber);
  assert.equal(orders[0].shippingCharge, 0);
  assert.equal(orders[0].totalAmount, 1180);
  assert.equal(await Order.countDocuments(), 2);
  await assertStock(p, [1]); await assertCart(a, []); await assertCart(b, []);
});
