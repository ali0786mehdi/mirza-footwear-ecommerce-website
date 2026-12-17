# Mirza Footwear API

An Express and TypeScript backend for a footwear catalogue. The main exercise is how a cart becomes an order when each shoe size has its own stock count.

## What runs

[The Express app](backend/src/app.ts) mounts five route groups under `/api/v1` for authentication, products, categories, carts and orders. [The order service](backend/src/services/order.service.ts) checks size availability, calculates totals, updates stock and clears the cart.

**Payment status** — Recording a payment method does not collect money. Delivery marks cash-on-delivery orders paid. For card, UPI and net banking orders, delivery leaves the payment status unchanged. There is no mounted payment gateway or webhook handler.

## Run locally

Use Node.js 22 or later, npm and a development MongoDB replica set or sharded cluster. Checkout and order status changes require transactions. A standalone MongoDB server cannot run these operations.

```sh
cd backend
npm ci
cp .env.example .env
```

Set `MONGO_URI` and a private `JWT_SECRET` in `.env`. See [configuration](backend/src/config/env.ts) for optional integrations such as Cloudinary for uploads. Run `npm run dev`, then check [GET /health](http://localhost:5000/health) on the default port.

## Check the delivery rules

Run `npm test` from `backend/`. This builds the TypeScript code and runs [order tests](backend/test/order-status.test.cjs) using a mocked database lookup. They cover all four payment methods, a repeated delivery and order references. New references use the year and the order’s MongoDB ID. Existing numbers stay unchanged.

## Checkout consistency

Checkout reserves each requested size, applies the coupon, inserts the order and clears the cart in one MongoDB transaction. A failed write rolls back the other changes. Cancellation restores stock and updates the order in one transaction. The product save hook recomputes total stock. Cancellations keep the existing coupon usage policy.

Run `bash verify-checkout.sh` from `backend/` after `npm ci` with Docker running and port 27017 free. The script builds the service, runs unit tests and starts a temporary single-member replica set on loopback. The [integration tests](backend/test/checkout.integration.cjs) use a randomly named database and never read the application database URI.

The tests cover competing buyers, duplicate checkout, a failed cart write, a single-use coupon and concurrent cancellation. A single-member replica set tests transaction behavior. It cannot demonstrate recovery after losing a database node.

## Remaining work

Verify payments independently before accepting real orders. A request retried after a customer refills their cart still needs a checkout idempotency key.

[Earlier development notes](https://github.com/ali0786mehdi/mirza-footwear-ecommerce-website/blob/451ad0b883af5a54274e635f35feb8e4fda4910a/README.md) include planned integrations. Use the mounted routes above for the current API.
