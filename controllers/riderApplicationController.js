import User from "../model/User.js";
import { cloudConf, cloudinaryFolder } from "../config/cloudinary.js";
import { sendNotification } from "../services/notificationService.js";

/**
 * Self-service rider applications.
 *
 * A customer submits a verification photo, an admin reviews it, and approval
 * promotes the account to the existing `rider` role. Uploads reuse the same
 * multer memoryStorage -> Cloudinary upload_stream pipeline as the proof flow.
 */

const uploadVerificationImage = (fileBuffer) =>
  new Promise((resolve, reject) => {
    const stream = cloudConf.uploader.upload_stream(
      { folder: cloudinaryFolder("rider-application"), resource_type: "image" },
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
    console.error("[riderApplication] Failed to remove old verification image:", error.message);
  }
};

const fullName = (user) =>
  [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || "Applicant";

const normalizeContact = (value) => String(value || "").replace(/[\s-]/g, "");
const isValidContact = (value) => /^09\d{9}$/.test(value);

const applicationOf = (user) => ({
  status: user.riderApplication?.status || "none",
  submittedAt: user.riderApplication?.submittedAt || null,
  reviewedAt: user.riderApplication?.reviewedAt || null,
  note: user.riderApplication?.note || "",
  statement: user.riderApplication?.statement || "",
  contactNumber: user.riderApplication?.contactNumber || user.contactNumber || "",
  verificationImage: user.riderApplication?.verificationImage || {
    publicId: "",
    url: "",
  },
});

const ownApplicationOf = (user) => {
  const application = applicationOf(user);
  return {
    ...application,
    // Public ID is only needed by admin review; do not expose it to the owner.
    verificationImage: { url: application.verificationImage.url || "" },
  };
};

const notifyAdmins = async (applicant) => {
  try {
    const admins = await User.find({ role: "admin", isActive: true }).select("_id");
    await Promise.all(
      admins.map((admin) =>
        sendNotification({
          recipientId: admin._id,
          type: "rider_application",
          subject: "New rider application",
          message: `${fullName(applicant)} (${applicant.email}) applied to become a Wearthly rider. Review the verification photo in Admin > Rider Applications.`,
        }),
      ),
    );
  } catch (error) {
    console.error("[riderApplication] Failed to notify admins:", error.message);
  }
};

const notifyApplicant = async (user, approved, reason) => {
  await sendNotification({
    recipientId: user._id,
    type: "rider_application_decision",
    subject: approved ? "Rider application approved" : "Rider application update",
    message: approved
      ? `Hi ${fullName(user)}, your rider application was approved. ${reason} Open your rider dashboard to see assigned orders.`
      : `Hi ${fullName(user)}, your rider application was not approved at this time. ${reason}`,
  });
};

// ── Customer side ─────────────────────────────────────────────────────────────

export const getMyRiderApplication = async (req, res) => {
  try {
    return res.status(200).json({
      success: true,
      role: req.user.role,
      application: ownApplicationOf(req.user),
    });
  } catch (error) {
    console.error("getMyRiderApplication error:", error);
    return res.status(500).json({ success: false, message: "Server error fetching your application" });
  }
};

export const applyForRider = async (req, res) => {
  try {
    if (req.user.role !== "customer") {
      return res.status(400).json({
        success: false,
        message:
          req.user.role === "rider"
            ? "This account is already a rider"
            : "Only customer accounts can apply to become a rider",
      });
    }

    const currentStatus = req.user.riderApplication?.status || "none";
    if (currentStatus === "pending") {
      return res.status(400).json({
        success: false,
        message: "Your application is already awaiting admin review",
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Please upload a clear photo for identity verification",
      });
    }

    const contactNumber = normalizeContact(req.body.contactNumber || req.user.contactNumber);
    if (!isValidContact(contactNumber)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid 11-digit mobile number (09XXXXXXXXX)",
      });
    }

    let uploaded;
    try {
      uploaded = await uploadVerificationImage(req.file.buffer);
    } catch (error) {
      console.error("Rider verification upload error:", error);
      return res.status(502).json({
        success: false,
        message: "Could not upload the verification photo. Please try again.",
      });
    }

    // A rejected applicant may reapply; remove the superseded photo.
    await destroyImage(req.user.riderApplication?.verificationImage?.publicId);

    req.user.contactNumber = contactNumber;
    req.user.riderApplication = {
      status: "pending",
      submittedAt: new Date(),
      reviewedAt: null,
      reviewedBy: null,
      contactNumber,
      statement: String(req.body.statement || "").trim().slice(0, 500),
      note: "",
      verificationImage: {
        publicId: uploaded.public_id,
        url: uploaded.secure_url,
      },
    };
    await req.user.save();

    await notifyAdmins(req.user);

    return res.status(201).json({
      success: true,
      message: "Application submitted. An admin will review your verification photo.",
      application: ownApplicationOf(req.user),
    });
  } catch (error) {
    console.error("applyForRider error:", error);
    return res.status(500).json({ success: false, message: "Server error submitting your application" });
  }
};

// ── Admin side ────────────────────────────────────────────────────────────────

export const listRiderApplications = async (req, res) => {
  try {
    const requested = String(req.query.status || "pending").toLowerCase();
    const status = ["pending", "approved", "rejected", "all"].includes(requested)
      ? requested
      : "pending";

    const filter =
      status === "all"
        ? { "riderApplication.status": { $in: ["pending", "approved", "rejected"] } }
        : { "riderApplication.status": status };

    const applicants = await User.find(filter)
      .select("-password")
      .sort({ "riderApplication.submittedAt": -1 });

    const applications = applicants.map((user) => ({
      _id: user._id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      role: user.role,
      isActive: user.isActive,
      application: applicationOf(user),
    }));

    return res.status(200).json({ success: true, applications, data: { applications } });
  } catch (error) {
    console.error("listRiderApplications error:", error);
    return res.status(500).json({ success: false, message: "Server error fetching applications" });
  }
};

export const reviewRiderApplication = async (req, res) => {
  try {
    const decision = String(req.body.decision || "").toLowerCase();
    if (!["approve", "reject"].includes(decision)) {
      return res.status(400).json({
        success: false,
        message: "Decision must be either approve or reject",
      });
    }

    const user = await User.findById(req.params.userId).select("-password");
    if (!user) {
      return res.status(404).json({ success: false, message: "Applicant not found" });
    }
    if ((user.riderApplication?.status || "none") !== "pending") {
      return res.status(400).json({
        success: false,
        message: "This application has already been reviewed",
      });
    }

    const approved = decision === "approve";
    const note = String(req.body.note || "").trim().slice(0, 500);
    const reason =
      note ||
      (approved
        ? "Application approved by Wearthly administration."
        : "Application did not meet current verification requirements.");

    if (approved) {
      user.role = "rider";
    }
    user.riderApplication.status = approved ? "approved" : "rejected";
    user.riderApplication.reviewedAt = new Date();
    user.riderApplication.reviewedBy = req.user._id;
    user.riderApplication.note = reason;
    await user.save();

    await notifyApplicant(user, approved, reason);

    return res.status(200).json({
      success: true,
      message: approved
        ? `${fullName(user)} is now a Wearthly rider.`
        : `${fullName(user)}'s application was denied.`,
      role: user.role,
      application: applicationOf(user),
    });
  } catch (error) {
    console.error("reviewRiderApplication error:", error);
    return res.status(500).json({ success: false, message: "Server error reviewing the application" });
  }
};
