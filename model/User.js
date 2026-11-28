import mongoose from "mongoose";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";

const userSchema = new mongoose.Schema({
  firstName: {
    type: String,
    required: true,
  },
  lastName: {
    type: String,
    required: true,
  },
  fullName: {
    type: String,
    default: "",
  },
  email: {
    type: String,
    required: true,
    unique: true,
  },
  password: {
    type: String,
    required: true,
  },
  role: {
    type: String,
    enum: ["customer", "admin", "rider"],
    default: "customer",
  },
  contactNumber: {
    type: String,
    default: "",
  },
  profilePicture: {
    type: String,
    default: "/default-avatar.svg",
  },
  authProvider: {
    type: String,
    enum: ["local"],
    default: "local",
  },
  isActive: {
    type: Boolean,
    default: true,
  },
  // Self-service rider onboarding. The account stays a customer until an
  // admin approves the application and promotes the role to "rider".
  riderApplication: {
    status: {
      type: String,
      enum: ["none", "pending", "approved", "rejected"],
      default: "none",
    },
    submittedAt: { type: Date, default: null },
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    contactNumber: { type: String, default: "" },
    vehicleType: { type: String, default: "" },
    plateNumber: { type: String, default: "" },
    licenseNumber: { type: String, default: "" },
    statement: { type: String, default: "" },
    note: { type: String, default: "" },
    verificationImage: {
      publicId: { type: String, default: "" },
      url: { type: String, default: "" },
    },
    licenseImage: {
      publicId: { type: String, default: "" },
      url: { type: String, default: "" },
    },
    orcrImage: {
      publicId: { type: String, default: "" },
      url: { type: String, default: "" },
    },
  },
  resetPasswordToken: {
    type: String,
  },
  resetPasswordExpire: {
    type: Date,
  },
});

// Compare a plain-text password with the stored (hashed) password.
userSchema.methods.comparePassword = function (enteredPassword) {
  return bcrypt.compare(enteredPassword, this.password);
};

// Create a signed JWT for this user.
userSchema.methods.getJWTToken = function () {
  return jwt.sign({ id: this._id, role: this.role }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_TIME || process.env.JWT_EXPIRE || "7d",
  });
};

const User = mongoose.model("User", userSchema);
export default User;
