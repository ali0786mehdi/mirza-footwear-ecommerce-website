// Run after npm run build. No database or payment credentials are needed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Order = require('../dist/models/Order.model').default;
const { updateOrderStatusService } = require('../dist/services/order.service');

function mockOrder(t, order) {
  const session = {};
  t.mock.method(mongoose.connection, 'transaction', work => work(session));
  t.mock.method(Order, 'findById', () => ({
    session: async actual => {
      assert.equal(actual, session);
      return order;
    },
  }));
}

for (const method of ['cod', 'upi', 'card', 'netbanking']) {
  test('delivery with ' + method + ' only records cash collected on delivery', async (t) => {
    const order = {
      paymentMethod: method, paymentStatus: 'pending', orderStatus: 'shipped',
      save: t.mock.fn(async () => {}),
    };
    mockOrder(t, order);
    const result = await updateOrderStatusService('sample', 'delivered');
    assert.equal(result.orderStatus, 'delivered');
    assert.ok(result.deliveredAt instanceof Date);
    assert.equal(result.paymentStatus, method === 'cod' ? 'paid' : 'pending');
    assert.equal(order.save.mock.callCount(), 1);
  });
}

test('repeated delivery is rejected without saving', async (t) => {
  const order = { orderStatus: 'delivered', save: t.mock.fn() };
  mockOrder(t, order);
  await assert.rejects(updateOrderStatusService('sample', 'delivered'), { statusCode: 400 });
  assert.equal(order.save.mock.callCount(), 0);
});


test('new orders get distinct references before any database writes', async () => {
  const a = new Order();
  const b = new Order();
  // Limit validation to the reference. These documents are never saved.
  await Promise.all([a.validate(['orderNumber']), b.validate(['orderNumber'])]);
  assert.match(a.orderNumber, /^MF-\d{4}-[A-F0-9]{24}$/);
  assert.notEqual(a.orderNumber, b.orderNumber);
  const original = a.orderNumber;
  await a.validate(['orderNumber']);
  assert.equal(a.orderNumber, original);
});

test('keeps existing order references', async () => {
  const order = new Order({ orderNumber: 'MF-2026-00042' });
  await order.validate(['orderNumber']);
  assert.equal(order.orderNumber, 'MF-2026-00042');
});
