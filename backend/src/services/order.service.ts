import mongoose, { SortOrder } from "mongoose";
import Order, { IOrder, OrderStatus } from "../models/Order.model";
import Cart from "../models/Cart.model";
import Product from "../models/Product.model";
import Coupon from "../models/Coupon.model";
import { CreateOrderInput } from "../validators/order.validator";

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

// Keep all operations in the same session and run them sequentially. On a
// write conflict the driver can repeat the entire callback with a fresh snapshot.
async function inTransaction<T>(
  work: (session: mongoose.ClientSession) => Promise<T>
): Promise<T> {
  try {
    return await mongoose.connection.transaction(work);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 20) {
      throw createError("Orders require a MongoDB replica set or sharded cluster", 503);
    }
    throw error;
  }
}

async function changeStock(
  items: ReadonlyArray<{ product: mongoose.Types.ObjectId; size: number; quantity: number }>,
  direction: "reserve" | "restore",
  session: mongoose.ClientSession
): Promise<void> {
  for (const item of items) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) {
      throw createError("Invalid item quantity", 400);
    }
    const product = await Product.findById(item.product).session(session);
    if (!product || (direction === "reserve" && !product.isActive)) {
      throw createError("Product unavailable", 409);
    }
    const entry = product.sizes.find((size) => size.size === item.size);
    if (!entry || (direction === "reserve" && entry.stock < item.quantity)) {
      throw createError(`Insufficient inventory for ${product.name}, size ${item.size}`, 409);
    }
    entry.stock += direction === "reserve" ? -item.quantity : item.quantity;
    // The product's save hook recomputes totalStock from every size.
    await product.save({ session });
  }
}

export const createOrderService = (
  userId: string,
  data: CreateOrderInput
): Promise<IOrder> => inTransaction(async (session) => {
  const { shippingAddress, paymentMethod, couponCode, notes } = data;
  const cart = await Cart.findOne({ user: userId }).session(session);
  if (!cart || !cart.items.length) {
    throw createError("Your cart is empty. Add items before placing an order", 400);
  }

  await changeStock(cart.items, "reserve", session);

  // Use the price stored in cart (snapshot) not current product price
  const itemsTotal = cart.items.reduce(
    (sum, item) => sum + item.price * item.quantity,
    0
  );

  const shippingCharge = itemsTotal >= FREE_SHIPPING_THRESHOLD
    ? 0
    : SHIPPING_CHARGE;

  // GST is applied on itemsTotal only, not on shipping
  const taxAmount = Math.round(itemsTotal * GST_RATE);

  let discountAmount = 0;
  let validatedCouponCode: string | undefined;

  if (couponCode) {
    const coupon = await Coupon.findOne({
      code: couponCode.toUpperCase(),
    }).session(session);

    if (!coupon) {
      throw createError(`Coupon "${couponCode}" does not exist`, 404);
    }

    if (!coupon.isActive) {
      throw createError("This coupon is no longer active", 400);
    }

    if (new Date() > coupon.expiresAt) {
      throw createError("This coupon has expired", 400);
    }

    if (coupon.usedCount >= coupon.usageLimit) {
      throw createError("This coupon has reached its usage limit", 400);
    }

    if (itemsTotal < coupon.minOrderAmount) {
      throw createError(
        `This coupon requires a minimum order of ₹${coupon.minOrderAmount}. Your order total is ₹${itemsTotal}`,
        400
      );
    }

    // Calculate discount
    if (coupon.discountType === "percentage") {
      discountAmount = Math.round(itemsTotal * (coupon.discountValue / 100));
      // Apply max discount cap if set
      if (
        coupon.maxDiscountAmount &&
        discountAmount > coupon.maxDiscountAmount
      ) {
        discountAmount = coupon.maxDiscountAmount;
      }
    } else {
      // Fixed discount
      discountAmount = coupon.discountValue;
    }

    // Discount cannot exceed itemsTotal
    if (discountAmount > itemsTotal) {
      discountAmount = itemsTotal;
    }

    coupon.usedCount += 1;
    await coupon.save({ session });
    validatedCouponCode = coupon.code;
  }

  const totalAmount =
    itemsTotal + shippingCharge + taxAmount - discountAmount;

  // We copy name, image, price FROM the cart snapshot
  // This means even if product is deleted later,
  // the order still shows what was ordered
  const orderItems = cart.items.map((item) => ({
    product: item.product,
    name: item.name,
    image: item.image,
    size: item.size,
    quantity: item.quantity,
    price: item.price,
  }));

  const order = new Order({
    user: cart.user,
    items: orderItems,
    shippingAddress,
    itemsTotal,
    shippingCharge,
    taxAmount,
    discountAmount,
    totalAmount,
    couponCode: validatedCouponCode,
    paymentMethod,
    paymentStatus: "pending",
    orderStatus: "pending",
    notes,
  });
  await order.save({ session });
  cart.items = [];
  await cart.save({ session });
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
// Customer can only cancel if order is still pending or confirmed
// Once processing/shipped, cancellation must go through admin
export const cancelOrderService = (
  orderId: string,
  userId: string
): Promise<IOrder> => inTransaction(async (session) => {
  const order = await Order.findById(orderId).session(session);

  if (!order) {
    throw createError("Order not found", 404);
  }

  if (order.user.toString() !== userId) {
    throw createError("Access denied. This order does not belong to you", 403);
  }

  const cancellableStatuses: OrderStatus[] = ["pending", "confirmed"];
  if (!cancellableStatuses.includes(order.orderStatus)) {
    throw createError(
      `Order cannot be cancelled. Current status is "${order.orderStatus}". Contact support for help`,
      400
    );
  }

  await changeStock(order.items, "restore", session);
  order.orderStatus = "cancelled";
  await order.save({ session });

  return order;
});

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

// ─── UPDATE ORDER STATUS (admin) ──────────────────────────────────
export const updateOrderStatusService = (
  orderId: string,
  orderStatus: OrderStatus,
  trackingNumber?: string
): Promise<IOrder> => inTransaction(async (session) => {
  const order = await Order.findById(orderId).session(session);

  if (!order) {
    throw createError("Order not found", 404);
  }

  // Prevent invalid status transitions
  // e.g. you cannot go from "delivered" back to "pending"
  const statusFlow: Record<string, OrderStatus[]> = {
    pending: ["confirmed", "cancelled"],
    confirmed: ["processing", "cancelled"],
    processing: ["shipped", "cancelled"],
    shipped: ["delivered"],
    delivered: ["refunded"],
    cancelled: [],   // terminal state
    refunded: [],    // terminal state
  };

  const allowedNext = statusFlow[order.orderStatus] || [];
  if (!allowedNext.includes(orderStatus)) {
    throw createError(
      `Cannot change status from "${order.orderStatus}" to "${orderStatus}"`,
      400
    );
  }

  order.orderStatus = orderStatus;

  // Set deliveredAt timestamp when marked as delivered
  if (orderStatus === "delivered") {
    order.deliveredAt = new Date();
    if (order.paymentMethod === "cod") order.paymentStatus = "paid";
  }

  // Set tracking number if provided
  if (trackingNumber) {
    order.trackingNumber = trackingNumber;
  }

  if (orderStatus === "cancelled") {
    await changeStock(order.items, "restore", session);
  }

  await order.save({ session });
  return order;
});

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