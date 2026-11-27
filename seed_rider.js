import bcrypt from "bcrypt";
import User from "./model/User.js";

/**
 * Optional demo rider account.
 * Enable with SEED_RIDER=true and provide RIDER_PASSWORD (see .env.example).
 * Existing accounts with the configured email are promoted to rider instead
 * of being duplicated.
 */
export const seedRider = async () => {
  if (process.env.SEED_RIDER !== "true") return null;

  const email = (process.env.RIDER_EMAIL || "rider@wearthly.com")
    .trim()
    .toLowerCase();
  const password = process.env.RIDER_PASSWORD;

  if (!password) {
    throw new Error("RIDER_PASSWORD is required when SEED_RIDER is true.");
  }

  const passwordHash = await bcrypt.hash(password, 10);
  let rider = await User.findOne({ email });

  if (rider) {
    rider.role = "rider";
    rider.isActive = true;
    rider.authProvider = "local";
    rider.password = passwordHash;
    await rider.save();
    console.log(`Rider account confirmed: ${email}`);
    return rider;
  }

  rider = await User.create({
    firstName: "Sample",
    lastName: "Rider",
    email,
    password: passwordHash,
    contactNumber: process.env.RIDER_CONTACT_NUMBER || "09123456789",
    role: "rider",
    authProvider: "local",
    isActive: true,
  });

  console.log(`Rider account created: ${email}`);
  return rider;
};
