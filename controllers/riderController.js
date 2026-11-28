import mongoose from "mongoose";
import Order from "../model/Order.js";
import User from "../model/User.js";
import { cloudConf, cloudinaryFolder } from "../config/cloudinary.js";
import { sendNotification } from "../services/notificationService.js";

/**
 * Rider dispatch & proof-of-delivery controllers.
 * Image uploads reuse the existing multer memoryStorage -> Cloudinary
 * upload_stream pipeline used by AuthController.js and UserController.js.
 */

const ASSIGNABLE_STATUSES = ["processing", "ready_for_pickup", "shipped"];
const PICKUP_PROOF_STATUSES = ["processing", "ready_for_pickup"];
const TERMINAL_STATUSES = ["completed", "canceled"];

const uploadProofImage = (fileBuffer, folder) =>
  new Promise((resolve, reject) => {
    const stream = cloudConf.uploader.upload_stream(
      { folder: cloudinaryFolder(folder), resource_type: "image" },
      (error, result) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(result);
      },
    );
    stream.end(fileBuffer);
  });

const destroyImage = async (publicId) => {
  if (!publicId) return;
  try {
    await cloudConf.uploader.destroy(publicId);
  } catch (error) {
    console.error("[riderController] Failed to remove replaced proof image:", error.message);
  }
};

const notify = async ({ recipientId, subject, message, orderId }) => {
  if (!recipientId) return;
  await sendNotification({
    recipientId,
    type: "order_status_update",
    subject,
    message,
    orderId,
  });
};

const riderName = (user) =>
  [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || "Rider";

const isAssignedTo = (order, userId) =>
  Boolean(order?.assignedRider && order.assignedRider.toString() === userId.toString());

// ── Rider side ────────────────────────────────────────────────────────────────

export const getRiderOrders = async (req, res) => {
  try {
    const orders = await Order.find({ assignedRider: req.user._id })
      .populate("user", "firstName lastName email contactNumber")
      .populate("assignedRider", "firstName lastName email")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      orders,
      data: { orders },
    });
  } catch (error) {
    console.error("getRiderOrders error:", error);
    return res.status(500).json({ success: false, message: "Server error fetching assigned orders" });
  }
};

/**
 * POST /api/v1/rider/order/:id/shipment-proof
 * Uploads pickup evidence. The order stays in `processing` until admin review.
 */
export const uploadShipmentProof = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: "Please choose a pickup evidence photo" });
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (!isAssignedTo(order, req.user._id)) {
      return res.status(403).json({ success: false, message: "This order is not assigned to you" });
    }
    if (!PICKUP_PROOF_STATUSES.includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: "Pickup evidence can only be uploaded while the order is processing or ready for pickup",
      });
    }

    const currentStatus = order.shipmentProof?.status || "not_uploaded";
    if (!["not_uploaded", "rejected"].includes(currentStatus)) {
      return res.status(400).json({
        success: false,
        message:
          currentStatus === "pending_review"
            ? "Your pickup photo is already awaiting admin review"
            : "Pickup evidence has already been approved",
      });
    }

    const previousPublicId = order.shipmentProof?.image?.publicId;
    let uploaded;
    try {
      uploaded = await uploadProofImage(req.file.buffer, "shipment-proof");
    } catch (error) {
      console.error("Shipment proof upload error:", error);
      return res.status(502).json({ success: false, message: "Could not upload the pickup evidence photo" });
    }

    order.shipmentProof = {
      status: "pending_review",
      image: { url: uploaded.secure_url, publicId: uploaded.public_id },
      uploadedAt: new Date(),
      reviewedAt: null,
      reviewedBy: null,
      note: "",
    };

    try {
      await order.save();
    } catch (error) {
      await destroyImage(uploaded.public_id);
      throw error;
    }
    await destroyImage(previousPublicId);

    return res.status(200).json({
      success: true,
      message: "Pickup evidence uploaded. Waiting for admin approval.",
      order,
    });
  } catch (error) {
    console.error("uploadShipmentProof error:", error);
    return res.status(500).json({ success: false, message: "Server error uploading pickup evidence" });
  }
};

/**
 * POST /api/v1/rider/order/:id/delivery-proof
 * Completes a shipped order once the final proof of delivery is uploaded.
 */
export const uploadDeliveryProof = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: "Please choose a proof of delivery photo" });
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (!isAssignedTo(order, req.user._id)) {
      return res.status(403).json({ success: false, message: "This order is not assigned to you" });
    }
    if (order.orderStatus !== "shipped") {
      return res.status(400).json({
        success: false,
        message: "Delivery proof can only be uploaded for orders that are out for delivery",
      });
    }
    if (order.shipmentProof?.status !== "approved") {
      return res.status(400).json({
        success: false,
        message: "Admin must approve the pickup evidence before delivery can be confirmed",
      });
    }

    let uploaded;
    try {
      uploaded = await uploadProofImage(req.file.buffer, "delivery-proof");
    } catch (error) {
      console.error("Delivery proof upload error:", error);
      return res.status(502).json({ success: false, message: "Could not upload the proof of delivery photo" });
    }

    const now = new Date();
    const previousPublicId = order.deliveryProof?.image?.publicId;
    order.deliveryProof = {
      image: { url: uploaded.secure_url, publicId: uploaded.public_id },
      deliveredAt: now,
    };
    order.deliveredAt = now;
    order.orderStatus = "completed";

    // Keep the existing payment behavior used by updateOrderStatus in orderController.js.
    if (order.paymentStatus !== "paid") {
      order.paymentStatus = "paid";
      if (!order.paidAt) order.paidAt = now;
    }

    try {
      await order.save();
    } catch (error) {
      await destroyImage(uploaded.public_id);
      throw error;
    }
    await destroyImage(previousPublicId);

    await notify({
      recipientId: order.user,
      subject: `Order ${order.orderNumber} delivered`,
      message: `Your order has been delivered. The proof of delivery is now available in My Orders.`,
      orderId: order._id,
    });

    return res.status(200).json({
      success: true,
      message: "Proof of delivery uploaded. Order marked as delivered.",
      order,
    });
  } catch (error) {
    console.error("uploadDeliveryProof error:", error);
    return res.status(500).json({ success: false, message: "Server error uploading proof of delivery" });
  }
};

// ── Admin side ────────────────────────────────────────────────────────────────

export const listRiders = async (_req, res) => {
  try {
    const riders = await User.find({ role: "rider", isActive: true })
      .select("firstName lastName fullName email contactNumber profilePicture")
      .sort({ firstName: 1, lastName: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      riders,
      data: { riders },
    });
  } catch (error) {
    console.error("listRiders error:", error);
    return res.status(500).json({ success: false, message: "Server error fetching riders" });
  }
};

export const assignRider = async (req, res) => {
  try {
    const { riderId } = req.body;
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (TERMINAL_STATUSES.includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: `A ${order.orderStatus} order cannot be reassigned`,
      });
    }
    if (!ASSIGNABLE_STATUSES.includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: "Only packed, ready-for-pickup, or shipped orders can be assigned to a rider",
      });
    }

    let rider = null;
    if (riderId && String(riderId).trim()) {
      if (!mongoose.isValidObjectId(riderId)) {
        return res.status(400).json({ success: false, message: "Invalid rider account" });
      }
      rider = await User.findOne({ _id: riderId, role: "rider", isActive: true }).select(
        "firstName lastName email",
      );
      if (!rider) {
        return res.status(400).json({
          success: false,
          message: "Selected rider is not an active rider account",
        });
      }
    }

    order.assignedRider = rider?._id || null;
    order.assignedAt = rider ? new Date() : null;
    await order.save();

    if (rider) {
      await notify({
        recipientId: rider._id,
        subject: `Delivery assigned — ${order.orderNumber}`,
        message: `You have been assigned to order ${order.orderNumber}. Pick up the parcel and upload your pickup evidence photo.`,
        orderId: order._id,
      });
    }

    return res.status(200).json({
      success: true,
      message: rider ? `Assigned to ${riderName(rider)}` : "Rider assignment removed",
      order,
    });
  } catch (error) {
    console.error("assignRider error:", error);
    return res.status(500).json({ success: false, message: "Server error assigning rider" });
  }
};

/**
 * PUT /api/v1/admin/order/:id/shipment-proof/review
 * Approving verified pickup evidence moves processing -> shipped. Rejecting
 * keeps the order in processing and returns a note to the rider.
 */
export const reviewShipmentProof = async (req, res) => {
  try {
    const { decision, note } = req.body;
    if (!["approved", "rejected"].includes(decision)) {
      return res.status(400).json({ success: false, message: "Invalid review decision" });
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (order.shipmentProof?.status !== "pending_review") {
      return res.status(400).json({
        success: false,
        message: "There is no pickup evidence awaiting review for this order",
      });
    }
    if (!PICKUP_PROOF_STATUSES.includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: "Only processing or ready-for-pickup orders can be reviewed from the dispatch table",
      });
    }

    // The reason is optional; riders see it when a rejection needs explanation.
    const rejectionNote = String(note || "").trim().slice(0, 500);

    order.shipmentProof.status = decision;
    order.shipmentProof.reviewedAt = new Date();
    order.shipmentProof.reviewedBy = req.user._id;
    order.shipmentProof.note = decision === "rejected" ? rejectionNote : "";

    if (decision === "approved") {
      order.orderStatus = "shipped";
    }

    await order.save();

    await notify({
      recipientId: order.assignedRider || null,
      subject:
        decision === "approved"
          ? `Pickup evidence approved — ${order.orderNumber}`
          : `Pickup evidence rejected — ${order.orderNumber}`,
      message:
        decision === "approved"
          ? `Your pickup evidence for ${order.orderNumber} was approved. The order is now out for delivery.`
          : `Your pickup evidence for ${order.orderNumber} was rejected.${rejectionNote ? ` Reason: ${rejectionNote}` : ""}`,
      orderId: order._id,
    });

    if (decision === "approved") {
      await notify({
        recipientId: order.user,
        subject: `Order ${order.orderNumber} is on the way`,
        message: `Your order has been packed, picked up by our rider, and verified by Wearthly. It is now on the way to you.`,
        orderId: order._id,
      });
    }

    return res.status(200).json({
      success: true,
      message:
        decision === "approved"
          ? "Pickup evidence approved. Order is now out for delivery."
          : "Pickup evidence rejected. The rider can upload a new photo.",
      order,
    });
  } catch (error) {
    console.error("reviewShipmentProof error:", error);
    return res.status(500).json({ success: false, message: "Server error reviewing pickup evidence" });
  }
};
