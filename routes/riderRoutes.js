import express from "express";
import upload from "../middleware/multer.js";
import { auth, authorizeRoles } from "../middleware/authMiddleware.js";
import {
  assignRider,
  getRiderOrders,
  listRiders,
  reviewShipmentProof,
  uploadDeliveryProof,
  uploadShipmentProof,
} from "../controllers/riderController.js";
import {
  applyForRider,
  getMyRiderApplication,
  listRiderApplications,
  reviewRiderApplication,
} from "../controllers/riderApplicationController.js";

const router = express.Router();

// ── Rider routes ──────────────────────────────────────────────────────────────
router.get("/rider/orders", auth, authorizeRoles("rider"), getRiderOrders);
router.post(
  "/rider/order/:id/shipment-proof",
  auth,
  authorizeRoles("rider"),
  upload.single("proof"),
  uploadShipmentProof,
);
router.post(
  "/rider/order/:id/delivery-proof",
  auth,
  authorizeRoles("rider"),
  upload.single("proof"),
  uploadDeliveryProof,
);

// ── Rider applications (customer self-service + admin review) ─────────────────
router.get("/rider/application", auth, getMyRiderApplication);
router.post(
  "/rider/application",
  auth,
  upload.fields([
    { name: "verification", maxCount: 1 },
    { name: "license", maxCount: 1 },
    { name: "orcr", maxCount: 1 },
  ]),
  applyForRider,
);
router.get(
  "/admin/rider-applications",
  auth,
  authorizeRoles("admin"),
  listRiderApplications,
);
router.put(
  "/admin/rider-application/:userId/review",
  auth,
  authorizeRoles("admin"),
  reviewRiderApplication,
);

// ── Admin dispatch routes ─────────────────────────────────────────────────────
router.get("/admin/riders", auth, authorizeRoles("admin"), listRiders);
router.put("/admin/order/:id/assign-rider", auth, authorizeRoles("admin"), assignRider);
router.put(
  "/admin/order/:id/shipment-proof/review",
  auth,
  authorizeRoles("admin"),
  reviewShipmentProof,
);

export default router;
