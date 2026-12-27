import mongoose, { ClientSession, SortOrder } from "mongoose";
import Order, { IOrder, OrderStatus } from "../models/Order.model";
import Cart from "../models/Cart.model";
import Product from "../models/Product.model";
import Coupon from "../models/Coupon.model";
import { CreateOrderInput } from "../validators/order.validator";
import { MAX_CART_QUANTITY, isValidCartQuantity } from "../utils/cartQuantity";

// ─── Reusable error creator ────────────────────────────────────────
const createError = (message: string, statusCode: number): Error => {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
};

// ─── TAX & SHIPPING CONSTANTS ─────────────────────────────────────
const GST_RATE = 0.18;              // 18% GST
const FREE_SHIPPING_THRESHOLD = 999; // free shipping above ₹999
const SHIPPING_CHARGE = 99;          // ₹99 below threshold

// The driver retries transient write conflicts and ambiguous commits. Every
// operation in the callback must be awaited sequentially on the same session;
// no external/payment side effects are permitted inside a retried callback.
const inOrderTransaction = async <T>(
  operation: (session: ClientSession) => Promise<T>
): Promise<T> => {
  try {
    return await mongoose.connection.transaction(operation, {
      readPreference: "primary",
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
  } catch (error) {
    // Standalone MongoDB cannot run multi-document transactions. Fail closed
    // instead of silently reverting to inconsistent, non-transactional writes.
    if (typeof error === "object" && error !== null && "code" in error && error.code === 20) {
      throw createError("Order operations require a MongoDB replica set or sharded cluster", 503);
    }
    if (error instanceof mongoose.Error.VersionError) {
      throw createError("The cart or order changed. Refresh and try again", 409);
    }
    throw error;
  }
};

type StockLine = { product: mongoose.Types.ObjectId; size: number; quantity: number; name: string };

const changeStock = async (
  line: StockLine,
  reserve: boolean,
  session: ClientSession
): Promise<void> => {
  const delta = reserve ? -line.quantity : line.quantity;
  if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
    throw createError("Invalid historical stock quantity; manual reconciliation required", 409);
  }

  // $elemMatch ties the requested size and available stock to the SAME array
  // element. Reject ambiguous legacy products with duplicate size entries.
  // The pipeline updates the size and recalculates totalStock from the new
  // array in one write, including products with stale historical totals.
  const result = await Product.updateOne(
    {
      _id: line.product,
      ...(reserve ? { isActive: true } : {}),
      sizes: { $elemMatch: { size: line.size, ...(reserve ? { stock: { $gte: line.quantity } } : {}) } },
      $expr: {
        $eq: [
          { $size: { $filter: {
            input: { $ifNull: ["$sizes", []] },
            as: "entry",
            cond: { $eq: ["$$entry.size", line.size] },
          } } },
          1,
        ],
      },
    },
    [
      { $set: {
        sizes: { $map: {
          input: "$sizes",
          as: "entry",
          in: { $cond: [
            { $eq: ["$$entry.size", line.size] },
            { $mergeObjects: ["$$entry", { stock: { $add: ["$$entry.stock", delta] } }] },
            "$$entry",
          ] },
        } },
      } },
      { $set: { totalStock: { $sum: "$sizes.stock" } } },
    ],
    { session, updatePipeline: true }
  );
  if (result.matchedCount !== 1) {
    throw createError(
      reserve
        ? `Stock unavailable for "${line.name}" in size ${line.size}. Refresh your cart`
        : `Cannot restore stock for "${line.name}" in size ${line.size}. Manual reconciliation required`,
      409
    );
  }
};

const orderedStockLines = <T extends StockLine>(lines: T[]): T[] =>
  [...lines].sort((a, b) => String(a.product).localeCompare(String(b.product)) || a.size - b.size);

// ─── CREATE ORDER ─────────────────────────────────────────────────
export const createOrderService = async (
  userId: string,
  data: CreateOrderInput
): Promise<IOrder> => inOrderTransaction(async session => {
  const { shippingAddress, paymentMethod, couponCode, notes } = data;

  const cart = await Cart.findOne({ user: userId }).session(session);
  if (!cart || cart.items.length === 0) {
    throw createError("Your cart is empty. Add items before placing an order", 400);
  }

  // Preserve the committed cart price snapshots; validate legacy cart rows
  // before making any changes. Each SKU may appear only once.
  const seen = new Set<string>();
  const orderItems = cart.items.map(item => {
    if (!isValidCartQuantity(item.quantity)) {
      throw createError(
        `Product "${item.name}" must have a whole-number quantity between 1 and ${MAX_CART_QUANTITY}`,
        400
      );
    }
    if (!Number.isFinite(item.price) || item.price < 0) {
      throw createError("Invalid cart price. Remove and re-add the item", 400);
    }
    const key = `${item.product}:${item.size}`;
    if (seen.has(key)) {
      throw createError("Duplicate cart items. Remove and re-add the items", 400);
    }
    seen.add(key);
    return {
      product: item.product,
      name: item.name,
      image: item.image,
      size: item.size,
      quantity: item.quantity,
      price: item.price,
    };
  });
  const itemsTotal = orderItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const shippingCharge = itemsTotal >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_CHARGE;
  const taxAmount = Math.round(itemsTotal * GST_RATE);

  // Claim the exact cart snapshot before reserving scarce stock. A competing
  // checkout/cart mutation conflicts, and a retry sees the current cart.
  // This clear is invisible until commit and rolls back on any later failure.
  cart.items = [];
  cart.totalAmount = 0;
  await cart.save({ session });

  let discountAmount = 0;
  let validatedCouponCode: string | undefined;
  if (couponCode) {
    const now = new Date();
    const coupon = await Coupon.findOne({ code: couponCode.trim().toUpperCase() }).session(session);
    if (!coupon) throw createError(`Coupon "${couponCode}" does not exist`, 404);
    if (!coupon.isActive) throw createError("This coupon is no longer active", 400);
    if (coupon.expiresAt <= now) throw createError("This coupon has expired", 400);
    if (coupon.usedCount >= coupon.usageLimit) {
      throw createError("This coupon has reached its usage limit", 409);
    }
    if (itemsTotal < coupon.minOrderAmount) {
      throw createError(
        `This coupon requires a minimum order of ₹${coupon.minOrderAmount}. Your order total is ₹${itemsTotal}`,
        400
      );
    }

    discountAmount = coupon.discountType === "percentage"
      ? Math.round(itemsTotal * (coupon.discountValue / 100))
      : coupon.discountValue;
    if (coupon.discountType === "percentage" && coupon.maxDiscountAmount) {
      discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
    }
    discountAmount = Math.max(0, Math.min(discountAmount, itemsTotal));

    // Check the constraint again in the write, not only in the snapshot.
    const reservation = await Coupon.updateOne(
      {
        _id: coupon._id,
        isActive: true,
        expiresAt: { $gt: now },
        $expr: { $lt: ["$usedCount", "$usageLimit"] },
      },
      { $inc: { usedCount: 1 } },
      { session }
    );
    if (reservation.matchedCount !== 1) {
      throw createError("This coupon is no longer available", 409);
    }
    validatedCouponCode = coupon.code;
  }

  for (const item of orderedStockLines(orderItems)) {
    await changeStock(item, true, session);
  }

  const order = new Order({
    user: new mongoose.Types.ObjectId(userId),
    items: orderItems,
    shippingAddress,
    itemsTotal,
    shippingCharge,
    taxAmount,
    discountAmount,
    totalAmount: itemsTotal + shippingCharge + taxAmount - discountAmount,
    couponCode: validatedCouponCode,
    paymentMethod,
    paymentStatus: "pending",
    orderStatus: "pending",
    notes,
  });
  await order.save({ session });
  return order;
});

// ─── GET MY ORDERS (customer) ─────────────────────────────────────
export const getMyOrdersService = async (
  userId: string,
  page: number = 1,
  limit: number = 10
): Promise<{
  orders: IOrder[];
  total: number;
  page: number;
  totalPages: number;
}> => {
  const skip = (page - 1) * limit;

  const [orders, total] = await Promise.all([
    Order.find({ user: userId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .select("-__v"),
    Order.countDocuments({ user: userId }),
  ]);

  return {
    orders,
    total,
    page,
    totalPages: Math.ceil(total / limit),
  };
};

// ─── GET SINGLE ORDER BY ID ───────────────────────────────────────
// Verifies the order belongs to the requesting user
// Admins bypass this check in a separate service function
export const getOrderByIdService = async (
  orderId: string,
  userId: string
): Promise<IOrder> => {
  const order = await Order.findById(orderId);

  if (!order) {
    throw createError("Order not found", 404);
  }

  // Security check — customer can only see their own orders
  if (order.user.toString() !== userId) {
    throw createError("Access denied. This order does not belong to you", 403);
  }

  return order;
};

// ─── CANCEL ORDER (customer) ──────────────────────────────────────
export const cancelOrderService = async (
  orderId: string,
  userId: string
): Promise<IOrder> => transitionOrder(orderId, "cancelled", undefined, userId);

// ─── GET ALL ORDERS (admin) ───────────────────────────────────────
export const getAllOrdersService = async (
  page: number = 1,
  limit: number = 20,
  orderStatus?: string,
  paymentStatus?: string
): Promise<{
  orders: IOrder[];
  total: number;
  page: number;
  totalPages: number;
}> => {
  const filter: Record<string, unknown> = {};
  if (orderStatus) filter.orderStatus = orderStatus;
  if (paymentStatus) filter.paymentStatus = paymentStatus;

  const skip = (page - 1) * limit;
  const sortOptions: Record<string, SortOrder> = { createdAt: -1 };

  const [orders, total] = await Promise.all([
    Order.find(filter)
      .populate("user", "name email phone")
      .sort(sortOptions)
      .skip(skip)
      .limit(limit),
    Order.countDocuments(filter),
  ]);

  return {
    orders,
    total,
    page,
    totalPages: Math.ceil(total / limit),
  };
};

// ─── ORDER TRANSITIONS (customer and admin share the cancellation path) ─
const statusFlow: Record<OrderStatus, OrderStatus[]> = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["processing", "cancelled"],
  processing: ["shipped", "cancelled"],
  shipped: ["delivered"],
  delivered: ["refunded"],
  cancelled: [],
  refunded: [],
};

const transitionOrder = async (
  orderId: string,
  nextStatus: OrderStatus,
  trackingNumber?: string,
  customerId?: string
): Promise<IOrder> => inOrderTransaction(async session => {
  const order = await Order.findById(orderId).session(session);
  if (!order) throw createError("Order not found", 404);

  if (customerId !== undefined && order.user.toString() !== customerId) {
    throw createError("Access denied. This order does not belong to you", 403);
  }
  // Idempotent cancellation: a retry returns the already-cancelled order
  // and must never restore the same stock twice.
  if (nextStatus === "cancelled" && order.orderStatus === "cancelled") return order;

  if (customerId !== undefined && !["pending", "confirmed"].includes(order.orderStatus)) {
    throw createError(
      `Order cannot be cancelled. Current status is "${order.orderStatus}". Contact support for help`,
      400
    );
  }
  if (!statusFlow[order.orderStatus]?.includes(nextStatus)) {
    throw createError(`Cannot change status from "${order.orderStatus}" to "${nextStatus}"`, 400);
  }

  order.orderStatus = nextStatus;
  if (nextStatus === "delivered") {
    order.deliveredAt = new Date();
    if (order.paymentMethod === "cod") order.paymentStatus = "paid";
  }
  if (trackingNumber) order.trackingNumber = trackingNumber;

  // Acquire the order write before restocking. Concurrent status changes
  // conflict with this write and must re-read the status on retry.
  await order.save({ session });
  if (nextStatus === "cancelled") {
    for (const item of orderedStockLines(order.items)) {
      await changeStock(item, false, session);
    }
    // Coupon usage counts completed checkouts, as before. Cancelling an
    // order does not recycle the redemption or imply a payment refund.
  }
  return order;
});

export const updateOrderStatusService = async (
  orderId: string,
  orderStatus: OrderStatus,
  trackingNumber?: string
): Promise<IOrder> => transitionOrder(orderId, orderStatus, trackingNumber);

// ─── GET ORDER STATS (admin dashboard) ───────────────────────────
export const getOrderStatsService = async (): Promise<{
  totalOrders: number;
  totalRevenue: number;
  pendingOrders: number;
  deliveredOrders: number;
  cancelledOrders: number;
  revenueToday: number;
}> => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const [stats, todayRevenue] = await Promise.all([
    Order.aggregate([
      {
        $group: {
          _id: null,
          totalOrders: { $sum: 1 },
          totalRevenue: {
            $sum: {
              $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$totalAmount", 0],
            },
          },
          pendingOrders: {
            $sum: { $cond: [{ $eq: ["$orderStatus", "pending"] }, 1, 0] },
          },
          deliveredOrders: {
            $sum: { $cond: [{ $eq: ["$orderStatus", "delivered"] }, 1, 0] },
          },
          cancelledOrders: {
            $sum: { $cond: [{ $eq: ["$orderStatus", "cancelled"] }, 1, 0] },
          },
        },
      },
    ]),
    Order.aggregate([
      {
        $match: {
          createdAt: { $gte: today },
          paymentStatus: "paid",
        },
      },
      {
        $group: {
          _id: null,
          revenue: { $sum: "$totalAmount" },
        },
      },
    ]),
  ]);

  const s = stats[0] || {};

  return {
    totalOrders: s.totalOrders || 0,
    totalRevenue: s.totalRevenue || 0,
    pendingOrders: s.pendingOrders || 0,
    deliveredOrders: s.deliveredOrders || 0,
    cancelledOrders: s.cancelledOrders || 0,
    revenueToday: todayRevenue[0]?.revenue || 0,
  };
};
