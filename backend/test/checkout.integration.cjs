// Run against an isolated, local, single-member replica set.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');
const Cart = require('../dist/models/Cart.model').default;
const Coupon = require('../dist/models/Coupon.model').default;
const Order = require('../dist/models/Order.model').default;
const Product = require('../dist/models/Product.model').default;
const {
  createOrderService, cancelOrderService, updateOrderStatusService,
} = require('../dist/services/order.service');

const db = 'checkout_test_' + randomUUID().replaceAll('-', '');
before(async () => {
  await mongoose.connect('mongodb://127.0.0.1:27017/' + db + '?replicaSet=rs0', {
    serverSelectionTimeoutMS: 8000,
  });
  await Promise.all([Cart.init(), Coupon.init(), Order.init(), Product.init()]);
});
after(async () => {
  try {
    if (mongoose.connection.name === db && mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase();
    }
  } finally {
    await mongoose.disconnect();
  }
});

const input = {
  paymentMethod: 'cod',
  shippingAddress: {
    fullName: 'Test Buyer', street: 'Sample Lane', city: 'Mumbai',
    state: 'Maharashtra', country: 'India', pincode: '400001', phone: '9000000000',
  },
};
async function fixture(stock = 1) {
  const product = await Product.create({
    name: 'Sample', slug: randomUUID(), description: 'Test pair',
    shortDescription: 'Sample', category: new mongoose.Types.ObjectId(),
    gender: 'unisex', images: ['pair.jpg'], color: 'black', price: 1000,
    sizes: [{ size: 8, stock }, { size: 9, stock: 4 }],
  });
  const users = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  for (const user of users) {
    await Cart.create({ user, items: [{
      product: product._id, name: product.name, image: product.images[0],
      price: product.price, size: 8, quantity: 1,
    }] });
  }
  return { users: users.map(String), productId: product._id };
}
async function checkStock(productId, expected) {
  const p = await Product.findById(productId);
  assert.deepEqual(p.sizes.map(s => s.stock), [expected, 4]);
  assert.equal(p.totalStock, expected + 4);
}
async function coupon() {
  return Coupon.create({
    code: randomUUID().toUpperCase(), discountType: 'fixed', discountValue: 100,
    usageLimit: 1, expiresAt: new Date(Date.now() + 60000),
  });
}
function oneSuccess(results, expectedError) {
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.statusCode, expectedError);
}

test('only one buyer can take the final pair', async () => {
  const { users, productId } = await fixture();
  const results = await Promise.allSettled(users.map(u => createOrderService(u, input)));
  oneSuccess(results, 409);
  await checkStock(productId, 0);
  assert.equal(await Order.countDocuments({ user: { $in: users } }), 1);
  for (const [i, user] of users.entries()) {
    const cart = await Cart.findOne({ user });
    const won = results[i].status === 'fulfilled';
    assert.equal(cart.items.length, won ? 0 : 1);
    assert.equal(cart.totalAmount, won ? 0 : 1000);
  }
});

test('retrying the same cart cannot create two orders', async () => {
  const { users: [user], productId } = await fixture(2);
  const results = await Promise.allSettled([1, 2].map(() => createOrderService(user, input)));
  oneSuccess(results, 400);
  assert.equal(await Order.countDocuments({ user }), 1);
  await checkStock(productId, 1);
});

test('failure at the final cart save rolls back stock, order and coupon', async t => {
  const { users: [user], productId } = await fixture();
  const offer = await coupon();
  t.mock.method(Cart.prototype, 'save', async () => { throw new Error('cart write failed'); });
  await assert.rejects(createOrderService(user, { ...input, couponCode: offer.code }), /cart write failed/);
  await checkStock(productId, 1);
  assert.equal(await Order.countDocuments({ user }), 0);
  assert.equal((await Coupon.findById(offer._id)).usedCount, 0);
  assert.equal((await Cart.findOne({ user })).items.length, 1);
});

test('two different products still contend for the last coupon use', async () => {
  const a = await fixture();
  const b = await fixture();
  const offer = await coupon();
  const results = await Promise.allSettled([a, b].map(f =>
    createOrderService(f.users[0], { ...input, couponCode: offer.code })));
  oneSuccess(results, 400);
  assert.equal((await Coupon.findById(offer._id)).usedCount, 1);
  assert.equal(await Order.countDocuments({ couponCode: offer.code }), 1);
  await checkStock(a.productId, results[0].status === 'fulfilled' ? 0 : 1);
  await checkStock(b.productId, results[1].status === 'fulfilled' ? 0 : 1);
});

test('customer and admin racing to cancel only restore stock once', async () => {
  const { users: [user], productId } = await fixture();
  const order = await createOrderService(user, input);
  const id = String(order._id);
  oneSuccess(await Promise.allSettled([
    cancelOrderService(id, user), updateOrderStatusService(id, 'cancelled'),
  ]), 400);
  await checkStock(productId, 1);
  assert.equal((await Order.findById(id)).orderStatus, 'cancelled');
});
