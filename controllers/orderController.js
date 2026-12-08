import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import Product from "../model/Product.js";
import Order from "../model/Order.js";
import InstallmentApplication from "../model/InstallmentApplication.js";
import User from "../model/User.js";
import InventoryTransaction from "../model/InventoryTransaction.js";
import { cloudConf } from "../config/cloudinary.js";
import { notifyOrderPlaced, sendNotification } from "../services/notificationService.js";
import { generateOrderInvoicePDF } from "../services/pdfService.js";
import { runInTransaction } from "../utils/transaction.js";

// ─── Helpers ───────────────────────────────────────────────────────────────────

const SHIPPING_DELIVERY = 350;

class HttpError extends Error {
  constructor(message, statusCode = 400, details = null) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.details = details;
  }
}

/**
 * Check if the chosen payment method is cash on delivery / cash on releasing / COD.
 * Note: Digital wallets like 'gcash' contain the letters 'cash' but are NOT cash on delivery.
 */
const makeTransactionRef = (prefix = "TXN") =>
  `${prefix}-${new mongoose.Types.ObjectId().toString().slice(-8).toUpperCase()}`;

const performedByName = (user) =>
  [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || "Customer";

export const isCashOnDeliveryMethod = (method) => {
  if (!method) return false;
  const m = String(method).toLowerCase().trim();
  if (m === "gcash" || m === "maya" || m === "bank_deposit") {
    return false;
  }
  return (
    m === "cash_on_releasing" ||
    m === "cash_on_delivery" ||
    m === "cod" ||
    m === "cash"
  );
};

// ─── newCheckout ───────────────────────────────────────────────────────────────

/**
 * POST /api/v1/checkout
 * Processes a checkout session as a direct cash order.
 */
export const newCheckout = async (req, res) => {
  try {
    const { checkoutSessionId, items, shippingInfo, paymentMethod, paymentDetails, paymentProof } = req.body;

    // ── 1. Basic validation ──────────────────────────────────────────────────
    if (!checkoutSessionId) {
      return res.status(400).json({ success: false, message: "checkoutSessionId is required" });
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "items array is required and must be non-empty" });
    }
    if (!shippingInfo) {
      return res.status(400).json({ success: false, message: "shippingInfo is required" });
    }
    if (!shippingInfo.recipientName || !shippingInfo.contactNumber || !shippingInfo.fulfillmentMethod) {
      return res.status(400).json({
        success: false,
        message: "shippingInfo must include recipientName, contactNumber, and fulfillmentMethod",
      });
    }
    const requestedFulfillmentMethod = "delivery";
    if (
      requestedFulfillmentMethod === "delivery" &&
      (!shippingInfo.address ||
        !shippingInfo.region ||
        !shippingInfo.province ||
        !shippingInfo.barangay ||
        !shippingInfo.city ||
        !/^\d{4}$/.test(String(shippingInfo.postalCode || "")))
    ) {
      return res.status(400).json({
        success: false,
        message: "Complete delivery address is required for delivery orders",
      });
    }
    if (!paymentMethod) {
      return res.status(400).json({ success: false, message: "paymentMethod is required" });
    }
    const isQrPayment = String(paymentMethod).toLowerCase().trim() === "qr_payment";
    if (isQrPayment && !paymentProof) {
      return res.status(400).json({
        success: false,
        message: "Payment proof screenshot is required for QR payment",
      });
    }

    let uploadedPaymentProof = undefined;
    if (isQrPayment && paymentProof) {
      if (typeof paymentProof === "string" && paymentProof.startsWith("data:")) {
        const result = await cloudConf.uploader.upload(paymentProof, {
          folder: "wearthly/payment-proofs",
        });
        uploadedPaymentProof = {
          url: result.secure_url,
          publicId: result.public_id,
          status: "pending_review",
          uploadedAt: new Date(),
        };
      } else if (typeof paymentProof === "string" && paymentProof.startsWith("http")) {
        uploadedPaymentProof = {
          url: paymentProof,
          publicId: "",
          status: "pending_review",
          uploadedAt: new Date(),
        };
      }
    }

    // ── 2. Idempotency check ─────────────────────────────────────────────────
    const existingOrders = await Order.find({ checkoutSessionId });

    if (existingOrders.length > 0) {
      const previousResults = existingOrders.map((o) => ({
          type: "order",
          reference: o.orderNumber,
          status: "success",
        }));
      return res.status(200).json({
        success: true,
        message: "Checkout session already processed (idempotent response)",
        data: {
          results: previousResults,
          summary: {
            totalOrders: existingOrders.length,
            sessionId: checkoutSessionId,
          },
        },
      });
    }

    // ── 3. Fetch products + determine types ──────────────────────────────────
    const results = [];
    const motorcycleCashItems = [];
    const partsItems = [];

    for (const item of items) {
      const { productId, quantity = 1 } = item;
      const size = item.size ? String(item.size).trim().toUpperCase() : null;

      if (!productId) {
        results.push({ productId: null, status: "error", error: "productId is required" });
        continue;
      }

      let product;
      try {
        product = await Product.findById(productId);
      } catch {
        results.push({ productId, status: "error", error: "Invalid product ID" });
        continue;
      }

      if (!product) {
        results.push({ productId, status: "error", error: "Product not found" });
        continue;
      }
      if (product.isArchived) {
        results.push({ productId, status: "error", error: "Product is no longer available" });
        continue;
      }

      const isMotorcycle = false;
      const itemType = "part";

      if (product.hasSizes) {
        if (!size) {
          results.push({ productId, status: "error", error: `Please select a size for "${product.name}"` });
          continue;
        }
        const sizeEntry = (product.sizes || []).find((s) => s.size === size);
        if (!sizeEntry || sizeEntry.stock < quantity) {
          results.push({ productId, status: "error", error: `Insufficient stock for "${product.name}" (${size})` });
          continue;
        }
        partsItems.push({ product, quantity, size, itemType });
      } else if (!isMotorcycle) {
        if (product.stock < quantity) {
          results.push({ productId, status: "error", error: "Insufficient stock" });
          continue;
        }
        partsItems.push({ product, quantity, size: null, itemType });
      } else {
        if (product.stock < quantity) {
          results.push({ productId, status: "error", error: "Insufficient stock" });
          continue;
        }
        motorcycleCashItems.push({ product, quantity, size: null, itemType });
      }
    }

    const itemErrors = results.filter((result) => result.status === "error");
    if (itemErrors.length > 0) {
      return res.status(400).json({
        success: false,
        message:
          "Some items could not be checked out. Remove unavailable items and try again.",
        errors: itemErrors,
      });
    }

    // ── 3.5. All Wearthly orders use door-to-door delivery ──────────────────
    const motorcycleShippingInfo = {
      ...shippingInfo,
      fulfillmentMethod: "delivery",
    };

    const partsFulfillmentMethod = "delivery";

    const partsShippingInfo = {
      ...shippingInfo,
      fulfillmentMethod: partsFulfillmentMethod,
    };

    const shippingPrice =
      partsFulfillmentMethod === "delivery" ? SHIPPING_DELIVERY : 0;

    const { createdOrders, transactionResults } = await runInTransaction(async (session) => {
      const orders = [];
      const transactionResults = [];

      // ── 4. Create parts Order (grouped) ────────────────────────────────────
      if (partsItems.length > 0) {
        const orderItems = [];

        for (const pi of partsItems) {
          const updated = pi.size
            ? await Product.findOneAndUpdate(
                {
                  _id: pi.product._id,
                  stock: { $gte: pi.quantity },
                  sizes: { $elemMatch: { size: pi.size, stock: { $gte: pi.quantity } } },
                },
                { $inc: { stock: -pi.quantity, "sizes.$.stock": -pi.quantity } },
                { new: true, session },
              )
            : await Product.findOneAndUpdate(
                { _id: pi.product._id, stock: { $gte: pi.quantity } },
                { $inc: { stock: -pi.quantity } },
                { new: true, session },
              );

          if (!updated) {
            throw new HttpError(
              `"${pi.product.name}"${pi.size ? ` (${pi.size})` : ""} no longer has enough stock.`,
              409,
              { productId: pi.product._id.toString(), productName: pi.product.name },
            );
          }

          orderItems.push({
            product: pi.product._id,
            name: pi.product.name,
            quantity: pi.quantity,
            price: pi.product.price,
            costPrice: Number(pi.product.costPrice || 0),
            size: pi.size || null,
            image: pi.product.images?.[0]?.url || "",
            itemType: pi.itemType,
          });
        }

        const itemsPrice = orderItems.reduce(
          (sum, item) => sum + item.price * item.quantity,
          0,
        );
        const totalPrice = itemsPrice + shippingPrice;

        const isCod = isCashOnDeliveryMethod(paymentMethod);
        const isQr = String(paymentMethod).toLowerCase().trim() === "qr_payment";
        const partsOrder = new Order({
          checkoutSessionId,
          user: req.user._id,
          orderItems,
          shippingInfo: partsShippingInfo,
          paymentMethod,
          paymentDetails: paymentDetails || {},
          ...(uploadedPaymentProof ? { paymentProof: uploadedPaymentProof } : {}),
          paymentStatus: isCod || isQr ? "pending" : "paid",
          paidAt: isCod || isQr ? undefined : new Date(),
          itemsPrice,
          shippingPrice,
          totalPrice,
        });
        await partsOrder.save({ session });
        orders.push(partsOrder);

        const customerName = performedByName(req.user);
        for (const item of orderItems) {
          await InventoryTransaction.create(
            [
              {
                transactionRef: makeTransactionRef("TXN-SALE"),
                product: item.product,
                productName: item.name,
                type: "sale",
                quantityChange: -item.quantity,
                orderRef: partsOrder.orderNumber,
                unitCost: Number(item.costPrice || 0),
                performedBy: req.user._id,
                performedByName: customerName,
                note: `Customer purchase via Order #${partsOrder.orderNumber}`,
              },
            ],
            { session },
          );

          transactionResults.push({
            productId: item.product.toString(),
            productName: item.name,
            status: "success",
            type: "order",
            reference: partsOrder.orderNumber,
          });
        }
      }

      // ── 5. Create individual Orders for cash motorcycle purchases ───────────
      for (const mi of motorcycleCashItems) {
        const updated = await Product.findOneAndUpdate(
          { _id: mi.product._id, stock: { $gte: mi.quantity } },
          { $inc: { stock: -mi.quantity } },
          { new: true, session },
        );

        if (!updated) {
          throw new HttpError(
            `"${mi.product.name}" no longer has enough stock.`,
            409,
            { productId: mi.product._id.toString(), productName: mi.product.name },
          );
        }

        const itemsPrice = mi.product.price * mi.quantity;
        // Motorcycles are always picked up from dealership for delivery coordination;
        // use shippingPrice = 0 for motorcycles (dealership standard).
        const isCod = isCashOnDeliveryMethod(paymentMethod);
        const isQr = String(paymentMethod).toLowerCase().trim() === "qr_payment";
        const motoOrder = new Order({
          checkoutSessionId,
          user: req.user._id,
          orderItems: [
            {
              product: mi.product._id,
              name: mi.product.name,
              quantity: mi.quantity,
              price: mi.product.price,
              costPrice: Number(mi.product.costPrice || 0),
              image: mi.product.images?.[0]?.url || "",
              itemType: mi.itemType,
            },
          ],
          shippingInfo: motorcycleShippingInfo,
          paymentMethod,
          paymentDetails: paymentDetails || {},
          ...(uploadedPaymentProof ? { paymentProof: uploadedPaymentProof } : {}),
          paymentStatus: isCod || isQr ? "pending" : "paid",
          paidAt: isCod || isQr ? undefined : new Date(),
          itemsPrice,
          shippingPrice: 0,
          totalPrice: itemsPrice,
        });
        await motoOrder.save({ session });
        orders.push(motoOrder);

        const customerName = performedByName(req.user);
        await InventoryTransaction.create(
          [
            {
              transactionRef: makeTransactionRef("TXN-SALE"),
              product: mi.product._id,
              productName: mi.product.name,
              type: "sale",
              quantityChange: -mi.quantity,
              orderRef: motoOrder.orderNumber,
              unitCost: Number(mi.product.costPrice || 0),
              performedBy: req.user._id,
              performedByName: customerName,
              note: `Motorcycle purchase via Order #${motoOrder.orderNumber}`,
            },
          ],
          { session },
        );

        transactionResults.push({
          productId: mi.product._id.toString(),
          productName: mi.product.name,
          status: "success",
          type: "order",
          reference: motoOrder.orderNumber,
        });
      }

      return { createdOrders: orders, transactionResults };
    });

    results.push(...transactionResults);

    // Notifications run only after the transaction has committed.
    for (const order of createdOrders) {
      try {
        await notifyOrderPlaced(order, req.user);
      } catch (notificationError) {
        console.error(
          `[newCheckout] Order notification failed for ${order.orderNumber}:`,
          notificationError.message,
        );
      }
    }

    // ── 7. Build summary ──────────────────────────────────────────────────────
    const totalOrders = results.filter((r) => r.status === "success" && r.type === "order").length;
    return res.status(201).json({
      success: true,
      message: "Checkout processed",
      data: {
        results,
        summary: { totalOrders, sessionId: checkoutSessionId },
      },
    });
  } catch (error) {
    if (error instanceof HttpError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        ...(error.details ? { errors: [error.details] } : {}),
      });
    }

    console.error("newCheckout error:", error);
    return res.status(500).json({ success: false, message: "Server error during checkout" });
  }
};

// ─── newOrder (Reference / Course API Compatibility) ──────────────────────────
// POST /api/v1/order/new
// Reference: itcp318-s3a-2026/backend/controllers/order.js
export const newOrder = async (req, res) => {
  try {
    const {
      orderItems = [],
      shippingInfo = {},
      itemsPrice,
      taxPrice = 0,
      shippingPrice = 0,
      totalPrice,
      paymentMethod = "cash_on_releasing",
      paymentInfo,
    } = req.body;

    if (!orderItems || orderItems.length === 0) {
      return res.status(400).json({ success: false, message: "No order items provided" });
    }

    const items = orderItems.map((item) => ({
      product: item.product || item._id,
      name: item.name,
      quantity: item.quantity || 1,
      price: item.price,
      costPrice: Number(item.costPrice || 0),
      image: item.image || "",
      itemType: item.itemType || "part",
    }));

    const finalShippingInfo = {
      recipientName:
        shippingInfo.recipientName ||
        shippingInfo.name ||
        `${req.user.firstName || ""} ${req.user.lastName || ""}`.trim() ||
        "Customer",
      contactNumber: shippingInfo.contactNumber || shippingInfo.phoneNo || "—",
      email: shippingInfo.email || req.user.email || "—",
      address: shippingInfo.address || "—",
      city: shippingInfo.city || "—",
      postalCode: shippingInfo.postalCode || "—",
      fulfillmentMethod: shippingInfo.fulfillmentMethod || "delivery",
    };

    const calculatedItemsPrice =
      itemsPrice !== undefined
        ? Number(itemsPrice)
        : items.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const calculatedTotalPrice =
      totalPrice !== undefined
        ? Number(totalPrice)
        : calculatedItemsPrice + Number(shippingPrice) + Number(taxPrice);

    const isCod = isCashOnDeliveryMethod(paymentMethod);
    const resolvedPaymentStatus =
      paymentInfo?.status === "succeeded" || !isCod ? "paid" : "pending";
    const resolvedPaidAt =
      paymentInfo?.status === "succeeded" || !isCod ? new Date() : undefined;

    const order = new Order({
      checkoutSessionId: req.body.checkoutSessionId || `session_${Date.now()}`,
      user: req.user._id,
      orderItems: items,
      shippingInfo: finalShippingInfo,
      paymentMethod: [
        "cash_on_releasing",
        "cash_on_delivery",
        "cod",
        "bank_deposit",
        "gcash",
        "maya",
      ].includes(paymentMethod)
        ? paymentMethod
        : "cash_on_releasing",
      paymentStatus: resolvedPaymentStatus,
      itemsPrice: calculatedItemsPrice,
      shippingPrice: Number(shippingPrice) || 0,
      totalPrice: calculatedTotalPrice,
      paidAt: resolvedPaidAt,
    });

    await order.save();
    return res.status(200).json({ success: true, order });
  } catch (error) {
    console.error("newOrder error:", error);
    return res
      .status(500)
      .json({ success: false, message: error.message || "Failed to create order" });
  }
};

// ─── getMyOrders ───────────────────────────────────────────────────────────────

/**
 * GET /api/v1/orders/me
 * Returns all orders belonging to the logged-in user.
 */
export const getMyOrders = async (req, res) => {
  try {
    const orders = await Order.find({ user: req.user._id })
      .populate("orderItems.product", "name images")
      .populate("assignedRider", "firstName lastName contactNumber profilePicture")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      orders,
      data: { orders },
    });
  } catch (error) {
    console.error("getMyOrders error:", error);
    return res.status(500).json({ success: false, message: "Server error fetching orders" });
  }
};

// ─── getOrderDetails ───────────────────────────────────────────────────────────

/**
 * GET /api/v1/order/:id
 * Returns a single order. Accessible by the owning customer or an admin.
 */
export const getOrderDetails = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate("orderItems.product", "name images")
      .populate("assignedRider", "firstName lastName contactNumber profilePicture");

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const isOwner = order.user.toString() === req.user._id.toString();
    const isAdmin = req.user.role === "admin";

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    return res.status(200).json({ success: true, order, data: { order } });
  } catch (error) {
    console.error("getOrderDetails error:", error);
    return res.status(500).json({ success: false, message: "Server error fetching order" });
  }
};

// ─── getApplicationDetails ─────────────────────────────────────────────────────

/**
 * GET /api/v1/application/:id
 * Returns a single installment application. Accessible by the owning customer or an admin.
 */
export const getApplicationDetails = async (req, res) => {
  try {
    const application = await InstallmentApplication.findById(req.params.id).populate(
      "product",
      "name category images price",
    );

    if (!application) {
      return res
        .status(404)
        .json({ success: false, message: "Installment application not found" });
    }

    const isOwner = application.user.toString() === req.user._id.toString();
    const isAdmin = req.user.role === "admin";

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    return res.status(200).json({ success: true, application, data: { application } });
  } catch (error) {
    console.error("getApplicationDetails error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error fetching application" });
  }
};

// ─── getAdminOrders ────────────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/orders
 * Returns all orders (admin only).
 */
export const getAdminOrders = async (req, res) => {
  try {
    const orders = await Order.find()
      .populate("user", "firstName lastName email contactNumber")
      .populate("assignedRider", "firstName lastName email contactNumber")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      orders,
      data: { orders, total: orders.length },
    });
  } catch (error) {
    console.error("getAdminOrders error:", error);
    return res.status(500).json({ success: false, message: "Server error fetching orders" });
  }
};

// ─── getAdminApplications ──────────────────────────────────────────────────────

/**
 * GET /api/v1/admin/applications
 * Returns all installment applications (admin only).
 */
export const getAdminApplications = async (req, res) => {
  try {
    const applications = await InstallmentApplication.find()
      .populate("user", "firstName lastName email contactNumber validId proofOfIncome")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      applications,
      data: { applications, total: applications.length },
    });
  } catch (error) {
    console.error("getAdminApplications error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error fetching applications" });
  }
};

// ─── updateOrderStatus ─────────────────────────────────────────────────────────

/**
 * PUT /api/v1/admin/order/:id/status
 * Updates order and/or payment status (admin only).
 */
export const updateOrderStatus = async (req, res) => {
  try {
    const { orderStatus, paymentStatus, paidAt } = req.body;

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (["completed", "delivered", "canceled"].includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: "Payment proof cannot be modified after the order is delivered or canceled.",
      });
    }

    // Active orders may be moved freely between valid fulfillment states.
    // Delivered and canceled orders are terminal.
    if (orderStatus && orderStatus !== order.orderStatus) {
      if (!["pending", "processing", "shipped", "completed", "canceled"].includes(orderStatus)) {
        return res.status(400).json({
          success: false,
          message: `Invalid order status '${orderStatus}'`,
        });
      }
      if (["completed", "canceled"].includes(order.orderStatus)) {
        return res.status(400).json({
          success: false,
          message: `A ${order.orderStatus} order cannot be changed`,
        });
      }
      const previousStatus = order.orderStatus;
      order.orderStatus = orderStatus;

      // When cancelling an order that was pending or processing, restore inventory stock
      if (orderStatus === "canceled" && ["pending", "processing"].includes(previousStatus)) {
        const adminName = performedByName(req.user);
        for (const item of order.orderItems || []) {
          if (item.product && item.quantity > 0) {
            await Product.findByIdAndUpdate(item.product, {
              $inc: { stock: item.quantity },
            });

            await InventoryTransaction.create({
              transactionRef: makeTransactionRef("TXN-CNCL"),
              product: item.product,
              productName: item.name,
              type: "cancellation",
              quantityChange: item.quantity,
              orderRef: order.orderNumber,
              unitCost: Number(item.costPrice || 0),
              performedBy: req.user._id,
              performedByName: adminName,
              note: `Restored stock from canceled order #${order.orderNumber}`,
            });
          }
        }
      }
    }

    if (paymentStatus) {
      order.paymentStatus = paymentStatus;
    }

    // Auto-mark payment as paid when order reaches completed status (e.g., Cash on Releasing / COD)
    if (order.orderStatus === "completed" && order.paymentStatus !== "paid") {
      order.paymentStatus = "paid";
      if (!order.paidAt) {
        order.paidAt = new Date();
      }
    }

    if (paidAt) {
      order.paidAt = new Date(paidAt);
    }

    await order.save();

    // Populate user and order details for the in-app notification ledger.
    const populatedOrder = await Order.findById(order._id)
      .populate("user", "firstName lastName email contactNumber")
      .populate("orderItems.product", "name category brand");

    try {
      await sendNotification({
        recipientId: populatedOrder.user?._id || order.user,
        type: "order_status_update",
        subject: `Order ${order.orderNumber} Status Updated: ${order.orderStatus.toUpperCase()}`,
        message: `Your order status has been updated to ${order.orderStatus.toUpperCase()}.`,
        orderId: order._id,
      });
    } catch (notifyErr) {
      console.error("[updateOrderStatus] Notification/PDF receipt error:", notifyErr.message);
    }

    return res.status(200).json({
      success: true,
      message: "Order status updated",
      order,
      data: {
        order,
      },
    });
  } catch (error) {
    console.error("updateOrderStatus error:", error);
    return res.status(500).json({ success: false, message: "Server error updating order" });
  }
};

// ─── approveApplication ────────────────────────────────────────────────────────

/**
 * PUT /api/v1/admin/application/:id/approve
 * Approves an installment application with confirmed financing terms (admin only).
 */
export const approveApplication = async (req, res) => {
  try {
    const { confirmedTerms } = req.body;

    if (!confirmedTerms) {
      return res.status(400).json({ success: false, message: "confirmedTerms is required" });
    }

    const application = await InstallmentApplication.findById(req.params.id);
    if (!application) {
      return res
        .status(404)
        .json({ success: false, message: "Installment application not found" });
    }

    if (application.applicationStatus !== "pending") {
      return res.status(400).json({
        success: false,
        message: `Application is already '${application.applicationStatus}' and cannot be approved`,
      });
    }

    application.applicationStatus = "approved";
    application.approvedAt = new Date();
    application.confirmedTerms = confirmedTerms;

    // Ephemeral document purge (DPA compliance)
    if (application.documentUploads) {
      if (application.documentUploads.idCard?.publicId) {
        try {
          await cloudConf.uploader.destroy(application.documentUploads.idCard.publicId);
        } catch (cErr) {
          console.error("Cloudinary purge error for idCard:", cErr);
        }
      }
      if (application.documentUploads.proofOfIncome?.publicId) {
        try {
          await cloudConf.uploader.destroy(application.documentUploads.proofOfIncome.publicId);
        } catch (cErr) {
          console.error("Cloudinary purge error for proofOfIncome:", cErr);
        }
      }
      application.documentUploads.documentVerified = true;
      application.documentUploads.purgedAt = new Date();
      application.documentUploads.idCard = undefined;
      application.documentUploads.proofOfIncome = undefined;
    }

    await application.save();

    const applicant = await User.findById(application.user);
    if (applicant) {
      notifyInstallmentUpdate(application, applicant, "approved");
    }

    return res.status(200).json({
      success: true,
      message: "Installment application approved and sensitive documents securely purged",
      data: { application },
    });
  } catch (error) {
    console.error("approveApplication error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error approving application" });
  }
};

// ─── rejectApplication ─────────────────────────────────────────────────────────

/**
 * PUT /api/v1/admin/application/:id/reject
 * Rejects an installment application with an optional reason (admin only).
 */
export const rejectApplication = async (req, res) => {
  try {
    const { rejectionReason } = req.body;

    const application = await InstallmentApplication.findById(req.params.id);
    if (!application) {
      return res
        .status(404)
        .json({ success: false, message: "Installment application not found" });
    }

    if (application.applicationStatus !== "pending") {
      return res.status(400).json({
        success: false,
        message: `Application is already '${application.applicationStatus}' and cannot be rejected`,
      });
    }

    application.applicationStatus = "rejected";
    application.rejectedAt = new Date();
    if (rejectionReason) {
      application.rejectionReason = rejectionReason;
    }

    // Ephemeral document purge (DPA compliance)
    if (application.documentUploads) {
      if (application.documentUploads.idCard?.publicId) {
        try {
          await cloudConf.uploader.destroy(application.documentUploads.idCard.publicId);
        } catch (cErr) {
          console.error("Cloudinary purge error for idCard:", cErr);
        }
      }
      if (application.documentUploads.proofOfIncome?.publicId) {
        try {
          await cloudConf.uploader.destroy(application.documentUploads.proofOfIncome.publicId);
        } catch (cErr) {
          console.error("Cloudinary purge error for proofOfIncome:", cErr);
        }
      }
      application.documentUploads.purgedAt = new Date();
      application.documentUploads.idCard = undefined;
      application.documentUploads.proofOfIncome = undefined;
    }

    await application.save();

    const applicant = await User.findById(application.user);
    if (applicant) {
      notifyInstallmentUpdate(application, applicant, "rejected", rejectionReason);
    }

    return res.status(200).json({
      success: true,
      message: "Installment application rejected",
      data: { application },
    });
  } catch (error) {
    console.error("rejectApplication error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error rejecting application" });
  }
};

// ─── confirmInstallmentOrder ───────────────────────────────────────────────────

/**
 * PUT /api/v1/admin/application/:id/confirm-order
 * Called after downpayment is confirmed. Creates the linked Order for an
 * approved installment application and deducts stock (admin only).
 */
export const confirmInstallmentOrder = async (req, res) => {
  try {
    const { application, order } = await runInTransaction(async (session) => {
      const application = await InstallmentApplication.findById(req.params.id).session(session);

      if (!application) {
        throw new HttpError("Installment application not found", 404);
      }

      if (application.applicationStatus !== "approved") {
        throw new HttpError(
          `Application must be 'approved' before confirming an order (current: '${application.applicationStatus}')`,
          400,
        );
      }

      if (application.linkedOrderId) {
        throw new HttpError("An order has already been created for this application", 400);
      }

      const updatedProduct = await Product.findOneAndUpdate(
        { _id: application.product, stock: { $gt: 0 } },
        { $inc: { stock: -1 } },
        { new: true, session },
      );

      if (!updatedProduct) {
        throw new HttpError("Product is out of stock and cannot be ordered", 400);
      }

      // Use confirmed terms if available, otherwise fall back to application terms
      const terms = application.confirmedTerms || application;

      const itemsPrice = application.productPrice;
      const order = new Order({
        checkoutSessionId: application.checkoutSessionId,
        user: application.user,
        orderItems: [
          {
            product: application.product,
            name: application.productName,
            quantity: 1,
            price: application.productPrice,
            costPrice: Number(updatedProduct.costPrice || 0),
            image: application.productImage || "",
            itemType: "motorcycle",
          },
        ],
        shippingInfo: application.shippingInfo,
        paymentMethod: "bank_deposit",
        paymentStatus: "processing",
        itemsPrice,
        shippingPrice: 0,
        totalPrice: terms.totalRepayment || itemsPrice,
        orderStatus: "pending",
      });
      await order.save({ session });

      application.linkedOrderId = order._id;
      await application.save({ session });

      await InventoryTransaction.create(
        [
          {
            transactionRef: makeTransactionRef("TXN-SALE"),
            product: application.product,
            productName: application.productName,
            type: "sale",
            quantityChange: -1,
            orderRef: order.orderNumber,
            unitCost: Number(updatedProduct.costPrice || 0),
            performedBy: req.user._id,
            performedByName: performedByName(req.user),
            note: `Installment order confirmed (${application.applicationRef || "Financing"})`,
          },
        ],
        { session },
      );

      return { application, order };
    });

    return res.status(201).json({
      success: true,
      message: "Installment order confirmed and created",
      data: { application, order },
    });
  } catch (error) {
    if (error instanceof HttpError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    console.error("confirmInstallmentOrder error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error confirming installment order" });
  }
};

/**
 * GET /api/v1/order/:id/receipt
 * Renders printable HTML / PDF invoice receipt for an order.
 */
export const getOrderReceipt = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate("user", "firstName lastName email contactNumber")
      .populate("orderItems.product", "name category brand images");

    if (!order) {
      return res.status(404).send("Order not found");
    }

    const isOwner = order.user && order.user._id.toString() === req.user._id.toString();
    const isAdmin = req.user.role === "admin";
    if (!isOwner && !isAdmin) {
      return res.status(403).send("Unauthorized to access this receipt");
    }
    if (!isAdmin && order.orderStatus !== "completed") {
      return res.status(403).send("Receipt is available once your order is delivered.");
    }

    // Direct binary PDF stream if format=pdf or download=true requested
    if (req.query.format === "pdf" || req.query.download === "true") {
      const pdfBuffer = await generateOrderInvoicePDF(order, order.user);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="Receipt-${order.orderNumber}.pdf"`
      );
      return res.status(200).send(pdfBuffer);
    }

    const itemsHtml = (order.orderItems || [])
      .map((i) => {
        const imgUrl = i.image || i.product?.images?.[0]?.url || "";
        const thumbHtml = imgUrl
          ? `<img src="${imgUrl}" alt="${i.name}" style="width: 44px; height: 44px; object-fit: cover; border-radius: 6px; border: 1px solid #d9cdbb; background: #faf7f2; flex-shrink: 0;" />`
          : `<div style="width: 44px; height: 44px; border-radius: 6px; border: 1px solid #d9cdbb; background: #f5f0e6; color: #8a7968; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">W</div>`;
        const sizeHtml = i.size
          ? `<span style="display: inline-block; margin-top: 4px; padding: 2px 7px; font-size: 10px; font-weight: 600; color: #566546; background: #f0f2eb; border: 1px solid #c6d0b9; border-radius: 4px;">Size: ${String(i.size).toUpperCase()}</span>`
          : "";
        return `
        <tr>
          <td style="padding: 12px 10px; border-bottom: 1px solid #eee7db;">
            <div style="display: flex; align-items: center; gap: 12px;">
              ${thumbHtml}
              <div style="display: flex; flex-direction: column; align-items: flex-start; gap: 2px;">
                <strong style="color: #343a2f;">${i.name}</strong>
                ${sizeHtml}
              </div>
            </div>
          </td>
          <td style="padding: 12px 10px; border-bottom: 1px solid #eee7db; text-align: center; color: #343a2f;">${i.quantity}</td>
          <td style="padding: 12px 10px; border-bottom: 1px solid #eee7db; text-align: right; color: #59614f;">₱${i.price.toLocaleString("en-US", { minimumFractionDigits: 2 })}</td>
          <td style="padding: 12px 10px; border-bottom: 1px solid #eee7db; text-align: right; font-weight: 700; color: #343a2f;">₱${(i.price * i.quantity).toLocaleString("en-US", { minimumFractionDigits: 2 })}</td>
        </tr>`;
      })
      .join("");

    const vat = order.itemsPrice * 0.12;
    const customerFullName =
      [order.user?.firstName, order.user?.lastName].filter(Boolean).join(" ") ||
      order.shippingInfo?.recipientName ||
      "Customer";
    const deliveryAddress =
      [
        order.shippingInfo?.address,
        order.shippingInfo?.barangay,
        order.shippingInfo?.city,
        order.shippingInfo?.province,
      ]
        .filter(Boolean)
        .join(", ") ||
      order.shippingInfo?.branch ||
      "Delivery address on file";

    let logoHtml = "";
    try {
      const logoFile = path.resolve("assets/logo.png");
      if (fs.existsSync(logoFile)) {
        const b64 = fs.readFileSync(logoFile).toString("base64");
        logoHtml = `<img src="data:image/png;base64,${b64}" alt="Wearthly" style="width: 48px; height: 48px; object-fit: contain; border-radius: 6px;" />`;
      }
    } catch {}

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Receipt — ${order.orderNumber}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@600;700&family=Montserrat:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    body { font-family: "Montserrat", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #343a2f; margin: 0; padding: 36px 20px; background: #f5f0e6; }
    .invoice-box { max-width: 800px; margin: auto; padding: 36px; border: 1px solid #d9cdbb; border-top: 5px solid #566546; background: #ffffff; border-radius: 10px; box-shadow: 0 8px 24px -8px rgba(52,58,47,0.12); }
    .header { display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; border-bottom: 1px solid #d9cdbb; padding-bottom: 22px; margin-bottom: 24px; }
    .brand-title { font-family: "Cormorant Garamond", Georgia, serif; font-size: 30px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #566546; line-height: 1; }
    .badge { display: inline-block; padding: 4px 10px; font-size: 10px; font-weight: 700; border-radius: 4px; text-transform: uppercase; letter-spacing: 0.05em; }
    .badge-paid { background: #f0f2eb; color: #48553c; border: 1px solid #c6d0b9; }
    .badge-pending { background: #fdf6e9; color: #8a5a19; border: 1px solid #ead4a8; }
    table { width: 100%; border-collapse: collapse; margin-top: 18px; font-size: 12.5px; }
    th { background: #f5f0e6; text-align: left; padding: 10px; text-transform: uppercase; font-size: 10.5px; letter-spacing: 0.06em; color: #566546; border-top: 1px solid #d9cdbb; border-bottom: 1px solid #d9cdbb; }
    .total-table { width: 320px; margin-left: auto; margin-top: 20px; }
    .total-table td { padding: 6px 10px; }
    .actions { max-width: 800px; margin: 0 auto 14px; display: flex; justify-content: flex-end; gap: 10px; }
    .btn-print { background: #566546; color: #f5f0e6; border: none; padding: 10px 18px; font-family: inherit; font-size: 12px; font-weight: 600; border-radius: 6px; cursor: pointer; }
    .btn-print:hover { background: #48553c; }
    @media print { .actions { display: none; } body { padding: 0; background: #ffffff; } .invoice-box { border: none; box-shadow: none; padding: 0; } }
  </style>
</head>
<body>
  <div class="actions">
    <button class="btn-print" onclick="window.print()">Print / Save PDF</button>
  </div>
  <div class="invoice-box">
    <div class="header">
      <div style="display: flex; align-items: center; gap: 14px;">
        ${logoHtml}
        <div>
          <div class="brand-title">Wearthly</div>
          <div style="font-size: 12px; color: #8a7968; margin-top: 6px;">Comfort, Reimagined.</div>
          <div style="font-size: 11px; color: #8a7968; margin-top: 2px;">Official Customer Receipt</div>
        </div>
      </div>
      <div style="text-align: right;">
        <div style="font-size: 17px; font-weight: 700; color: #343a2f;">${order.orderNumber}</div>
        <div style="font-size: 12px; color: #8a7968; margin-top: 4px;">Date: ${new Date(order.deliveredAt || order.createdAt).toLocaleDateString("en-PH", { year: "numeric", month: "long", day: "numeric" })}</div>
        <div style="margin-top: 8px;">
          <span class="badge ${order.paymentStatus === 'paid' ? 'badge-paid' : 'badge-pending'}">
            PAYMENT: ${order.paymentStatus.toUpperCase()}
          </span>
        </div>
      </div>
    </div>

    <div style="display: flex; justify-content: space-between; gap: 24px; font-size: 12.5px; margin-bottom: 24px;">
      <div>
        <div style="font-weight: 700; color: #566546; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em;">Billed / Delivered To</div>
        <div style="font-weight: 700; margin-top: 4px; color: #343a2f;">${customerFullName}</div>
        <div style="color: #59614f; margin-top: 2px;">${order.user?.email || order.shippingInfo?.email || ''} · ${order.shippingInfo?.contactNumber || order.user?.contactNumber || ''}</div>
        <div style="color: #59614f; margin-top: 2px;">${deliveryAddress}</div>
        <div style="color: #59614f;">${order.shippingInfo?.postalCode || ''}</div>
      </div>
      <div style="text-align: right;">
        <div style="font-weight: 700; color: #566546; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em;">Fulfillment &amp; Method</div>
        <div style="font-weight: 600; margin-top: 4px; color: #343a2f;">${order.shippingInfo?.fulfillmentMethod === 'pickup' ? 'Store Pickup' : 'Door-to-Door Delivery'}</div>
        <div style="color: #59614f; text-transform: capitalize; margin-top: 2px;">Payment Method: ${order.paymentMethod?.replace(/_/g, ' ')}</div>
        <div style="color: #59614f; margin-top: 2px;">Order Status: ${order.orderStatus === 'completed' ? 'DELIVERED' : order.orderStatus.toUpperCase()}</div>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th>Item</th>
          <th style="text-align: center;">Qty</th>
          <th style="text-align: right;">Unit Price</th>
          <th style="text-align: right;">Subtotal</th>
        </tr>
      </thead>
      <tbody>
        ${itemsHtml}
      </tbody>
    </table>

    <table class="total-table">
      <tr>
        <td style="color: #8a7968;">Subtotal:</td>
        <td style="text-align: right; font-weight: 600; color: #343a2f;">₱${order.itemsPrice.toLocaleString("en-US", { minimumFractionDigits: 2 })}</td>
      </tr>
      <tr>
        <td style="color: #8a7968;">Shipping / Delivery:</td>
        <td style="text-align: right; font-weight: 600; color: #343a2f;">${order.shippingPrice > 0 ? `₱${order.shippingPrice.toFixed(2)}` : 'FREE (₱0.00)'}</td>
      </tr>
      <tr>
        <td style="color: #8a7968;">VAT (12% Included):</td>
        <td style="text-align: right; color: #8a7968;">₱${vat.toLocaleString("en-US", { minimumFractionDigits: 2 })}</td>
      </tr>
      <tr style="border-top: 2px solid #343a2f;">
        <td style="font-size: 14px; font-weight: 700; color: #343a2f;">Total Amount:</td>
        <td style="text-align: right; font-size: 16px; font-weight: 700; color: #566546;">₱${order.totalPrice.toLocaleString("en-US", { minimumFractionDigits: 2 })}</td>
      </tr>
    </table>

    <div style="margin-top: 36px; padding-top: 18px; border-top: 1px solid #d9cdbb; font-size: 11px; color: #8a7968; text-align: center;">
      Official receipt generated by Wearthly. Thank you for choosing thoughtful everyday essentials.
    </div>
  </div>
</body>
</html>`;

    res.setHeader("Content-Type", "text/html");
    return res.status(200).send(html);
  } catch (error) {
    console.error("getOrderReceipt error:", error);
    return res.status(500).send("Error generating receipt");
  }
};

/**
 * POST /api/v1/application/:id/pay-installment
 * Allows a customer to pay their monthly amortization or settle installments online.
 */
export const payInstallment = async (req, res) => {
  try {
    const { paymentMethod = "gcash", referenceNumber } = req.body;

    const application = await InstallmentApplication.findById(req.params.id);
    if (!application) {
      return res.status(404).json({ success: false, message: "Installment application not found" });
    }

    if (
      application.user.toString() !== req.user._id.toString() &&
      req.user.role !== "admin"
    ) {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }

    const currentPaid = application.installmentsPaid || 0;
    const termMonths = application.termMonths || 12;

    if (currentPaid >= termMonths) {
      return res.status(400).json({
        success: false,
        message: "This motorcycle financing has already been fully paid!",
      });
    }

    const nextNumber = currentPaid + 1;
    application.installmentsPaid = nextNumber;

    if (!application.paymentHistory) {
      application.paymentHistory = [];
    }

    application.paymentHistory.push({
      paidAt: new Date(),
      amount: application.monthlyPayment,
      paymentMethod,
      referenceNumber: referenceNumber || `WR-PAY-${Date.now().toString().slice(-6)}`,
      installmentNumber: nextNumber,
    });

    await application.save();

    return res.status(200).json({
      success: true,
      message: `Installment #${nextNumber} of ${termMonths} paid successfully!`,
      data: { application },
    });
  } catch (error) {
    console.error("payInstallment error:", error);
    return res.status(500).json({ success: false, message: "Error processing installment payment" });
  }
};

// ─── getDashboardStats (Quiz 2: 15pts - Sales Charts with Date Range Filter) ──

/**
 * GET /api/v1/admin/dashboard-stats
 * Returns live operational telemetry, financial metrics, and timeline sales aggregation
 * with support for custom date range filters and preset filters.
 */
export const getDashboardStats = async (req, res) => {
  try {
    const { startDate, endDate, preset = "30d" } = req.query;

    let start = new Date();
    let end = new Date();
    end.setHours(23, 59, 59, 999);

    if (startDate && endDate) {
      start = new Date(startDate);
      start.setHours(0, 0, 0, 0);
      end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
    } else {
      const now = new Date();
      if (preset === "7d") {
        start = new Date(now);
        start.setDate(start.getDate() - 7);
        start.setHours(0, 0, 0, 0);
      } else if (preset === "30d") {
        start = new Date(now);
        start.setDate(start.getDate() - 30);
        start.setHours(0, 0, 0, 0);
      } else if (preset === "90d") {
        start = new Date(now);
        start.setDate(start.getDate() - 90);
        start.setHours(0, 0, 0, 0);
      } else if (preset === "this_month") {
        start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      } else if (preset === "ytd") {
        start = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
      } else {
        start = new Date(now);
        start.setDate(start.getDate() - 30);
        start.setHours(0, 0, 0, 0);
      }
    }

    const [
      allOrders,
      allApps,
      lowStockProducts,
      restockTotals,
      inventoryTotals,
      recentRestocksRaw,
    ] = await Promise.all([
      Order.find()
        .populate("user", "firstName lastName email contactNumber")
        .populate("orderItems.product", "name category price images costPrice")
        .sort({ createdAt: -1 }),
      InstallmentApplication.find()
        .populate("user", "firstName lastName email contactNumber validId proofOfIncome")
        .populate("product", "name price category images")
        .sort({ createdAt: -1 }),
      Product.find({ stock: { $lte: 5 }, isArchived: false })
        .select("name price stock category brand images")
        .sort({ stock: 1 }),
      InventoryTransaction.aggregate([
        { $match: { type: "restock" } },
        {
          $group: {
            _id: null,
            totalSpent: {
              $sum: { $multiply: [{ $abs: "$quantityChange" }, "$unitCost"] },
            },
          },
        },
      ]),
      Product.aggregate([
        { $match: { isArchived: { $ne: true } } },
        {
          $group: {
            _id: null,
            // Valuation uses only the cost stored in the database. Products
            // without a recorded cost contribute zero until they are restocked.
            totalValue: {
              $sum: {
                $multiply: [
                  { $ifNull: ["$stock", 0] },
                  { $ifNull: ["$costPrice", 0] },
                ],
              },
            },
          },
        },
      ]),
      InventoryTransaction.find()
        .sort({ createdAt: -1 })
        .limit(30)
        .select(
          "product productName type quantityChange unitCost supplierId supplierName orderRef note performedByName createdAt",
        )
        .lean(),
    ]);

    const pendingApps = allApps.filter((a) => a.applicationStatus === "pending");

    // Financial totals across all time
    const completedOrders = allOrders.filter(
      (o) => o.orderStatus === "completed" || o.paymentStatus === "paid"
    );
    const totalOrderSales = completedOrders.reduce((sum, o) => sum + (o.totalPrice || 0), 0);

    const approvedApps = allApps.filter((a) => a.applicationStatus === "approved");
    const downpaymentCollections = approvedApps.reduce(
      (sum, a) => sum + (a.downPayment || 0),
      0
    );
    const amortizationCollections = approvedApps.reduce((sum, a) => {
      const history = a.paymentHistory || [];
      return sum + history.reduce((acc, h) => acc + (h.amount || a.monthlyPayment || 0), 0);
    }, 0);

    const totalRevenue = totalOrderSales + downpaymentCollections + amortizationCollections;

    // Inventory and profitability telemetry (FR1.9).
    // COGS uses the cost snapshot taken at sale time; older orders fall back to
    // the product's current recorded cost.
    const totalRestockSpent = restockTotals[0]?.totalSpent || 0;
    const inventoryValue = inventoryTotals[0]?.totalValue || 0;
    const cogs = completedOrders.reduce(
      (sum, order) =>
        sum +
        (order.orderItems || []).reduce((acc, item) => {
          const cost =
            Number(item.costPrice) > 0
              ? Number(item.costPrice)
              : Number(item.product?.costPrice || 0);
          return acc + cost * Number(item.quantity || 0);
        }, 0),
      0,
    );
    const grossProfit = totalOrderSales - cogs;
    const netCashRecovery = totalRevenue - totalRestockSpent;
    const recoveryRate =
      totalRestockSpent > 0
        ? Math.min(100, Math.max(0, (totalRevenue / totalRestockSpent) * 100))
        : totalRevenue > 0
          ? 100
          : 0;

    const recentActivity = recentRestocksRaw.map((transaction) => {
      const quantityChange = Number(transaction.quantityChange || 0);
      const unitCost = Number(transaction.unitCost || 0);

      return {
        ...transaction,
        productId: transaction.product ? String(transaction.product) : "",
        quantityChange,
        unitCost,
        totalCost: Math.abs(quantityChange) * unitCost,
      };
    });

    const recentRestocks = recentActivity.filter((t) => t.type === "restock");
    const recentStockActivity = recentActivity;

    // Cash flow is all-time; the charts below handle the selected date range.
    const cashFlow = {
      cashIn: totalRevenue,
      cashOut: totalRestockSpent,
      netCashFlow: netCashRecovery,
    };

    const toYMD = (date) => {
      const d = new Date(date);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    };

    const startKey = toYMD(start);
    const endKey = toYMD(end);

    // Filtered range sales
    const rangeOrders = allOrders.filter((o) => {
      if (o.orderStatus === "canceled") return false;
      const orderKey = toYMD(o.paidAt || o.updatedAt || o.createdAt);
      return orderKey >= startKey && orderKey <= endKey;
    });

    // Generate continuous date map for smooth Line/Bar charting
    const dayMap = {};
    const iter = new Date(start);
    iter.setHours(0, 0, 0, 0);
    const endIter = new Date(end);
    endIter.setHours(0, 0, 0, 0);
    while (iter <= endIter) {
      const key = toYMD(iter);
      dayMap[key] = {
        date: key,
        displayDate: iter.toLocaleDateString("en-US", { month: "short", day: "numeric" }),
        sales: 0,
        orders: 0,
        units: 0,
      };
      iter.setDate(iter.getDate() + 1);
    }

    for (const o of rangeOrders) {
      const key = toYMD(o.paidAt || o.updatedAt || o.createdAt);
      if (dayMap[key]) {
        dayMap[key].sales += o.totalPrice || 0;
        dayMap[key].orders += 1;
        const totalQty = (o.orderItems || []).reduce((acc, it) => acc + (it.quantity || 1), 0);
        dayMap[key].units += totalQty;
      }
    }

    const salesTimeline = Object.values(dayMap);

    // Category Sales breakdown within range
    const categoryMap = {};
    for (const o of rangeOrders) {
      for (const item of o.orderItems || []) {
        const cat = item.itemType || "parts";
        const catName = cat.charAt(0).toUpperCase() + cat.slice(1);
        if (!categoryMap[catName]) {
          categoryMap[catName] = { name: catName, sales: 0, units: 0 };
        }
        categoryMap[catName].sales += (item.price || 0) * (item.quantity || 1);
        categoryMap[catName].units += item.quantity || 1;
      }
    }
    const categorySales = Object.values(categoryMap);

    const rangeTotalSales = rangeOrders.reduce((sum, o) => sum + (o.totalPrice || 0), 0);
    const rangeTotalOrders = rangeOrders.length;
    const rangeAverageOrderValue =
      rangeTotalOrders > 0 ? Math.round(rangeTotalSales / rangeTotalOrders) : 0;
    const rangeTotalUnits = rangeOrders.reduce((sum, o) => {
      return sum + (o.orderItems || []).reduce((acc, it) => acc + (it.quantity || 1), 0);
    }, 0);

    // Latest 8 orders for real live activity
    const recentOrders = allOrders.slice(0, 8).map((o) => ({
      _id: o._id,
      orderNumber: o.orderNumber,
      customer: o.user ? `${o.user.firstName || ""} ${o.user.lastName || ""}`.trim() : (o.shippingInfo?.recipientName || "Walk-in Guest"),
      email: o.user?.email || o.shippingInfo?.email || "—",
      city: o.shippingInfo?.city || "Showroom Claim",
      itemsCount: (o.orderItems || []).length,
      firstItemName: o.orderItems?.[0]?.name || "Catalog Product",
      firstItemType: o.orderItems?.[0]?.itemType || "part",
      totalPrice: o.totalPrice,
      paymentMethod: o.paymentMethod,
      paymentStatus: o.paymentStatus,
      orderStatus: o.orderStatus,
      createdAt: o.createdAt,
    }));

    // Formatted real pending underwriting applications
    const formattedPendingApprovals = pendingApps.map((app) => ({
      _id: app._id,
      id: app.applicationRef,
      customer: app.user ? `${app.user.firstName || ""} ${app.user.lastName || ""}`.trim() : "Financing Applicant",
      email: app.user?.email || app.shippingInfo?.email || "—",
      phone: app.user?.contactNumber || app.shippingInfo?.contactNumber || "—",
      vehicle: app.productName,
      productPrice: app.productPrice,
      term: `${app.termMonths || 12} Months Standard`,
      downpayment: app.downPayment || Math.round(app.productPrice * 0.2),
      monthly: app.monthlyPayment,
      submittedDate: new Date(app.createdAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }),
      validId: app.user?.validId || "PH Government Valid ID",
      incomeProof: app.user?.proofOfIncome || "3-Month Bank / Payslip Records",
    }));

    return res.status(200).json({
      success: true,
      data: {
        metrics: {
          totalRevenue,
          totalOrders: allOrders.length,
          activeInstallmentsCount: approvedApps.length,
          activeInstallmentsValue: approvedApps.reduce(
            (acc, a) => acc + (a.totalRepayment || a.productPrice || 0),
            0
          ),
          pendingScreeningCount: pendingApps.length,
          lowStockCount: lowStockProducts.length,
        },
        cashFlow,
        financials: {
          totalRestockSpent,
          inventoryValue,
          cogs,
          grossProfit,
          netCashRecovery,
          recoveryRate,
        },
        rangeSummary: {
          startDate: start.toISOString().split("T")[0],
          endDate: end.toISOString().split("T")[0],
          preset,
          totalSales: rangeTotalSales,
          totalOrders: rangeTotalOrders,
          averageOrderValue: rangeAverageOrderValue,
          totalUnits: rangeTotalUnits,
        },
        salesTimeline,
        categorySales,
        pendingApprovals: formattedPendingApprovals,
        recentOrders,
        recentActivity,
        recentStockActivity,
        recentRestocks,
        lowStockProducts,
      },
    });
  } catch (error) {
    console.error("getDashboardStats error:", error);
    return res.status(500).json({ success: false, message: "Server error generating dashboard telemetry" });
  }
};

// ─── cancelMyOrder ─────────────────────────────────────────────────────────────

/**
 * PUT /api/v1/order/:id/cancel
 * Allows a customer to cancel their own order if it's still pending or processing.
 */
export const cancelMyOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const isOwner = order.user.toString() === req.user._id.toString();
    if (!isOwner) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    if (!["pending", "processing"].includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: "Only orders that are pending or processing can be canceled",
      });
    }

    const previousStatus = order.orderStatus;
    order.orderStatus = "canceled";

    const customerName = performedByName(req.user);
    for (const item of order.orderItems || []) {
      if (item.product && item.quantity > 0) {
        if (item.size) {
          await Product.findOneAndUpdate(
            { _id: item.product, "sizes.size": item.size },
            { $inc: { stock: item.quantity, "sizes.$.stock": item.quantity } },
          );
        } else {
          await Product.findByIdAndUpdate(item.product, {
            $inc: { stock: item.quantity },
          });
        }

        await InventoryTransaction.create({
          transactionRef: makeTransactionRef("TXN-CNCL"),
          product: item.product,
          productName: item.name,
          type: "cancellation",
          quantityChange: item.quantity,
          orderRef: order.orderNumber,
          unitCost: Number(item.costPrice || 0),
          performedBy: req.user._id,
          performedByName: customerName,
          note: `Stock restored from canceled order #${order.orderNumber} (customer request, was ${previousStatus})`,
        });
      }
    }

    await order.save();

    return res.status(200).json({
      success: true,
      message: "Order canceled successfully",
      order,
    });
  } catch (error) {
    console.error("cancelMyOrder error:", error);
    return res.status(500).json({ success: false, message: "Server error canceling order" });
  }
};

// ─── Admin: Review QR Payment Proof ───────────────────────────────────────────
export const reviewPaymentProof = async (req, res) => {
  try {
    const { decision, reviewNote } = req.body;
    if (!["approve", "reject"].includes(decision)) {
      return res.status(400).json({ success: false, message: "decision must be 'approve' or 'reject'" });
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (["completed", "delivered", "canceled"].includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: "Payment proof cannot be modified after the order is delivered or canceled.",
      });
    }

    order.paymentProof = {
      ...(order.paymentProof?.toObject ? order.paymentProof.toObject() : order.paymentProof || {}),
      status: decision === "approve" ? "approved" : "rejected",
      reviewedAt: new Date(),
      reviewNote:
        (reviewNote || "").trim() ||
        (decision === "reject" ? "Order canceled due to payment verification issues." : ""),
    };

    if (decision === "approve") {
      order.paymentStatus = "paid";
      if (!order.paidAt) order.paidAt = new Date();
    } else {
      order.paymentStatus = "failed";
      order.orderStatus = "canceled";
    }

    await order.save();
    return res.status(200).json({
      success: true,
      message:
        decision === "approve"
          ? "QR payment approved."
          : "QR payment rejected and order automatically canceled due to payment issues.",
      order,
    });
  } catch (error) {
    console.error("reviewPaymentProof error:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to review payment proof" });
  }
};
