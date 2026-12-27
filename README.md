# Mirza Footwear API

An Express and TypeScript backend for a footwear catalogue. The main exercise is how a cart becomes an order when each shoe size has its own stock count.

## What runs

[The Express app](backend/src/app.ts) mounts five route groups under `/api/v1` for authentication, products, categories, carts and orders. [The order service](backend/src/services/order.service.ts) checks size availability, calculates totals, updates stock and clears the cart.

### Checkout consistency

- Checkout claims a versioned cart, reserves coupon usage and stock, inserts the order and clears the cart in **one MongoDB transaction**. A failure aborts every write.
- Stock reservation uses a conditional update on the exact requested size with sufficient stock. Each stock update also recomputes `totalStock` from the size array. Duplicate size entries are rejected rather than guessed.
- Transient transaction conflicts are retried by the driver. Concurrent submissions of an unchanged cart cannot create two orders; stale cart edits are rejected with HTTP 409.
- Both customer and admin cancellation restore stock in a transaction with the order status change. Repeating a cancellation returns the already-cancelled order. If a historical SKU is missing, cancellation fails with HTTP 409 and requires reconciliation.
- Coupon usage counts successful checkouts and is not recycled on cancellation. Out-of-stock and exhausted-coupon races return HTTP 409. Existing pricing snapshots, shipping and GST rules are retained.

**Payment status** — Recording a payment method does not collect money. Delivery marks cash-on-delivery orders paid. For card, UPI and net banking orders, delivery leaves the payment status unchanged. There is no mounted payment gateway or webhook handler. Cancellation does not refund money.

## Run locally

Use Node.js 22 or later, npm and a MongoDB **replica set** (or a sharded cluster). Standalone MongoDB does not support the multi-document checkout transactions: order mutations fail closed with HTTP 503.

For development, start a disposable single-node replica set (requires Docker):

```sh
docker run -d --name mirza-dev-mongo -p 127.0.0.1:27017:27017 mongo:7.0.24 --replSet rs0 --bind_ip_all
# Wait for MongoDB to start, then initialize it once:
docker exec mirza-dev-mongo mongosh --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})'
# Wait until this reports true:
docker exec mirza-dev-mongo mongosh --eval 'db.hello().isWritablePrimary'

cd backend
npm ci
cp .env.example .env
```

Set a private random `JWT_SECRET` in `.env` (e.g. generate one with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`). The sample `MONGO_URI` targets the local replica set. See [configuration](backend/src/config/env.ts) for optional integrations. Run `npm run dev`, then check [GET /health](http://localhost:5000/health).

## Verification

From `backend/`:

```sh
npm test
MONGO_TEST_URI='mongodb://127.0.0.1:27017/?replicaSet=rs0' npm run test:integration
```

The [unit tests](backend/test/) build TypeScript and check quantity bounds, delivery payment state, order references and transaction-required behavior. The [integration suite](backend/test/integration/checkout.test.cjs) uses real database writes to test racing checkouts, coupon limits, rollback on inventory and order-insert failures, exact-once cancellation, competing status changes, stale cart edits and distinct order references. The suite requires a local disposable replica set; it creates and drops only a randomly named test database. [GitHub Actions](.github/workflows/backend.yml) provisions an isolated replica set for each run.

## Remaining work

Before accepting live orders:

- Verify the deployed database supports transactions and reconcile historical stock totals, missing sizes and orders created before this fix.
- Add explicit request idempotency keys for retrying checkout after network loss *even if the cart is subsequently refilled*; the current guarantee is for simultaneous submissions of the same cart snapshot.
- Harden admin inventory adjustments and product deletion against outstanding orders; current admin stock replacement can overwrite stock and removed SKUs need manual reconciliation.
- Implement independently verified payment and refund handling.

[Earlier development notes](https://github.com/ali0786mehdi/mirza-footwear-ecommerce-website/blob/451ad0b883af5a54274e635f35feb8e4fda4910a/README.md) include planned integrations. Use the mounted routes above for the current API.
