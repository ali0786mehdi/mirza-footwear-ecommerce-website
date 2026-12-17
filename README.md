# Mirza Footwear API

An Express and TypeScript backend for a footwear catalogue. The main exercise is how a cart becomes an order when each shoe size has its own stock count.

## What runs

[The Express app](backend/src/app.ts) mounts five route groups under `/api/v1` for authentication, products, categories, carts and orders. [The order service](backend/src/services/order.service.ts) checks size availability, calculates totals, updates stock and clears the cart.

**Payment status** — Recording a payment method does not collect money. Delivery marks cash-on-delivery orders paid. For card, UPI and net banking orders, delivery leaves the payment status unchanged. There is no mounted payment gateway or webhook handler.

## Run locally

Use Node.js 22 or later, npm and a development MongoDB database.

```sh
cd backend
npm ci
cp .env.example .env
```

Set `MONGO_URI` and a private `JWT_SECRET` in `.env`. See [configuration](backend/src/config/env.ts) for optional integrations such as Cloudinary for uploads. Run `npm run dev`, then check [GET /health](http://localhost:5000/health) on the default port.

## Check the delivery rules

Run `npm test` from `backend/`. This builds the TypeScript code and runs [order tests](backend/test/order-status.test.cjs) using a mocked database lookup. They cover all four payment methods, a repeated delivery and order references. New references use the year and the order’s MongoDB ID. Existing numbers stay unchanged.

## Remaining work

Stock checks and writes are separate, so concurrent checkouts can oversell. Before accepting real orders, test two buyers checking out the last pair, make the stock and order writes transactional, and verify payments independently.

[Earlier development notes](https://github.com/ali0786mehdi/mirza-footwear-ecommerce-website/blob/451ad0b883af5a54274e635f35feb8e4fda4910a/README.md) include planned integrations. Use the mounted routes above for the current API.
