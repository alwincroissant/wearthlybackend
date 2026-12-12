import bcrypt from "bcrypt";
import User from "../model/User.js";
import Address from "../model/Address.js";
import { cloudConf, cloudinaryFolder } from "../config/cloudinary.js";
import { sendWelcomeEmail } from "../utils/sendEmail.js";

const uploadHandler = (fileBuffer, folder) => {
  return new Promise((res, rej) => {
    const stream = cloudConf.uploader.upload_stream(
      {
        folder: cloudinaryFolder(folder),
        resource_type: "image",
      },
      (error, result) => {
        error ? rej(error) : res(result.secure_url);
      },
    );
    stream.end(fileBuffer);
  });
};

const useCrossOriginCookies =
  String(process.env.NODE_ENV).toLowerCase() === "production";
const DUMMY_PASSWORD_HASH =
  "$2b$10$7EqJtq98hPqEX7fNZaFWoOeYc4v5v5yQbO5B5H4a2B8h8Z9d9W6aK";

// Sign a JWT and send it as an httpOnly cookie, together with the user.
const sendToken = async (user, statusCode, res) => {
  const token = user.getJWTToken();
  const address = await Address.findOne({ userId: user._id }).lean();

  const cookieExpireDays =
    Number(process.env.COOKIE_EXPIRES_TIME || process.env.COOKIE_EXPIRE) || 7;
  const options = {
    expires: new Date(Date.now() + cookieExpireDays * 24 * 60 * 60 * 1000),
    httpOnly: true,
    sameSite: useCrossOriginCookies ? "none" : "lax",
    secure: useCrossOriginCookies,
  };

  user.password = undefined;

  return res.status(statusCode).cookie("token", token, options).json({
    success: true,
    user,
    address,
  });
};

export const register = async (req, res) => {
  try {
    const profilePicture = req.files?.profilePicture?.[0];

    let profilePictureUrl = null;
    if (profilePicture) {
      profilePictureUrl = await uploadHandler(profilePicture.buffer, "profile");
    }

    const {
      firstName,
      lastName,
      contactNumber,
      email,
      password,
      confirmPassword,
      dataConsent,
    } = req.body;

    if (dataConsent !== true && dataConsent !== "true") {
      return res.status(400).json({
        message: "Consent to the use of your data is required",
        success: false,
      });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({
        message: "Passwords do not match",
        success: false,
      });
    }

    const hashedpassword = await bcrypt.hash(password, 10);

    const isExisting = await User.findOne({
      email,
    });

    if (isExisting) {
      return res.status(409).json({
        message: "Email already exists",
        success: false,
      });
    }

    const user = await User.create({
      profilePicture: profilePictureUrl,
      firstName,
      lastName,
      fullName: `${firstName || ""} ${lastName || ""}`.trim(),
      contactNumber,
      email,
      password: hashedpassword,
    });

    // Fire-and-forget welcome email so mail issues never block registration.
    sendWelcomeEmail(user).catch((mailErr) => {
      console.error("[register] Failed to send welcome email:", mailErr.message);
    });

    return await sendToken(user, 201, res);
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      message: "Internal service error",
      success: false,
    });
  }
};

export const login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        message: "Please enter email & password",
        success: false,
      });
    }

    // Allow logging in with either the email or the contact number.
    const user = await User.findOne({
      $or: [{ email }, { contactNumber: email }],
    });

    const passwordMatches = user
      ? await user.comparePassword(password)
      : await bcrypt.compare(password, DUMMY_PASSWORD_HASH);

    if (!user || !passwordMatches) {
      return res.status(401).json({
        message: "Invalid email or password",
        success: false,
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        message: "This account has been deactivated. Contact support for assistance.",
        success: false,
      });
    }

    return await sendToken(user, 200, res);
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      message: "Internal service error",
      success: false,
    });
  }
};

export const logout = (_req, res) => {
  res.cookie("token", null, {
    expires: new Date(Date.now()),
    httpOnly: true,
    sameSite: useCrossOriginCookies ? "none" : "lax",
    secure: useCrossOriginCookies,
  });

  return res.status(200).json({
    success: true,
    message: "Logged out successfully",
  });
};

// Returns the currently authenticated user (set by the auth middleware).
export const getUserProfile = async (req, res) => {
  try {
    const address = await Address.findOne({ userId: req.user._id }).lean();

    return res.status(200).json({
      success: true,
      user: req.user,
      address,
    });
  } catch (error) {
    console.error("Failed to load user address:", error);
    return res.status(500).json({
      message: "Internal service error",
      success: false,
    });
  }
};

export const forgotPassword = (req, res) => {};

export const resetPassword = (req, res) => {};
