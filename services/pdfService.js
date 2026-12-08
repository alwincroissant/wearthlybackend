import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WEARTHLY = {
  cream: "#f5f0e6",
  softCream: "#faf7f2",
  olive: "#566546",
  oliveLight: "#f0f2eb",
  deepOlive: "#343a2f",
  taupe: "#8a7968",
  oat: "#d9cdbb",
  oatLight: "#eee7db",
};

const toPdfSafeImageUrl = (url) => {
  if (!url || typeof url !== "string") return "";
  // Cloudinary URLs may be WebP; force JPG thumbnail so pdfkit can embed them reliably.
  if (url.includes("res.cloudinary.com") && url.includes("/upload/")) {
    return url.replace("/upload/", "/upload/f_jpg,w_120,h_120,c_fill/");
  }
  return url;
};

const isPngOrJpeg = (buf) => {
  if (!buf || buf.length < 4) return false;
  const isPng =
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  return isPng || isJpeg;
};

const fetchImageBuffer = async (rawUrl) => {
  const url = toPdfSafeImageUrl(rawUrl);
  if (!url) return null;

  try {
    if (url.startsWith("http://") || url.startsWith("https://")) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) return null;
        const arrayBuffer = await res.arrayBuffer();
        const buf = Buffer.from(arrayBuffer);
        return isPngOrJpeg(buf) ? buf : null;
      } finally {
        clearTimeout(timeout);
      }
    }

    const localPath = path.resolve(url.replace(/^\/+/, ""));
    if (fs.existsSync(localPath)) {
      const buf = fs.readFileSync(localPath);
      return isPngOrJpeg(buf) ? buf : null;
    }
  } catch {
    return null;
  }

  return null;
};

/**
 * Generate a Wearthly-styled PDF receipt Buffer for an order.
 * @param {Object} order - Populated Order document
 * @param {Object} user - Customer User document or object
 * @returns {Promise<Buffer>}
 */
export const generateOrderInvoicePDF = async (order, user = {}) => {
  const items = order.orderItems || [];
  const itemImages = await Promise.all(
    items.map((item) =>
      fetchImageBuffer(item.image || item.product?.images?.[0]?.url),
    ),
  );

  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margin: 40,
        info: {
          Title: `Receipt - ${order.orderNumber}`,
          Author: "Wearthly",
          Subject: `Official Receipt for Order ${order.orderNumber}`,
        },
      });

      const buffers = [];
      doc.on("data", (chunk) => buffers.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(buffers)));
      doc.on("error", (err) => reject(err));

      const customerName = `${
        user?.firstName || order.shippingInfo?.recipientName || "Customer"
      } ${user?.lastName || ""}`.trim();
      const customerEmail = user?.email || order.shippingInfo?.email || "—";
      const customerPhone =
        order.shippingInfo?.contactNumber || user?.contactNumber || "—";
      const fulfillment =
        order.shippingInfo?.fulfillmentMethod === "pickup"
          ? "Store Pickup"
          : "Door-to-Door Delivery";
      const address =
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
      const postal = order.shippingInfo?.postalCode || "";

      const formatPHP = (val) =>
        `PHP ${Number(val || 0).toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}`;

      const dateStr = new Date(
        order.deliveredAt || order.createdAt || Date.now(),
      ).toLocaleDateString("en-PH", {
        year: "numeric",
        month: "long",
        day: "numeric",
      });

      // ─── Wearthly Cream Header Band ─────────────────────────────────────────
      doc.rect(0, 0, 595.28, 108).fill(WEARTHLY.cream);
      doc.rect(0, 0, 595.28, 5).fill(WEARTHLY.olive);

      const logoCandidates = [
        path.resolve(__dirname, "../../frontend/public/logowearthly.png"),
        path.resolve("assets/logo.png"),
        path.resolve("assets/logo-sm.png"),
      ];
      const logoPath = logoCandidates.find((p) => fs.existsSync(p));

      if (logoPath) {
        doc.image(logoPath, 40, 28, { fit: [44, 44] });
        doc
          .fillColor(WEARTHLY.olive)
          .fontSize(20)
          .font("Helvetica-Bold")
          .text("WEARTHLY", 94, 30);
        doc
          .fillColor(WEARTHLY.taupe)
          .fontSize(8.5)
          .font("Helvetica")
          .text("Comfort, Reimagined.", 94, 53);
        doc.text("Official Customer Receipt", 94, 65);
      } else {
        doc
          .fillColor(WEARTHLY.olive)
          .fontSize(22)
          .font("Helvetica-Bold")
          .text("WEARTHLY", 40, 30);
        doc
          .fillColor(WEARTHLY.taupe)
          .fontSize(9)
          .font("Helvetica")
          .text("Comfort, Reimagined.", 40, 56);
        doc.text("Official Customer Receipt", 40, 68);
      }

      // Invoice metadata on right
      doc
        .fillColor(WEARTHLY.deepOlive)
        .fontSize(13)
        .font("Helvetica-Bold")
        .text(order.orderNumber, 320, 30, { align: "right", width: 235 });
      doc
        .fillColor(WEARTHLY.taupe)
        .fontSize(8.5)
        .font("Helvetica")
        .text(`Date: ${dateStr}`, 320, 48, { align: "right", width: 235 });
      doc.text(
        `Status: ${
          order.orderStatus === "completed"
            ? "DELIVERED"
            : (order.orderStatus || "PENDING").toUpperCase()
        }`,
        320,
        60,
        { align: "right", width: 235 },
      );
      doc.text(
        `Payment: ${(order.paymentStatus || "PENDING").toUpperCase()}`,
        320,
        72,
        { align: "right", width: 235 },
      );

      doc
        .strokeColor(WEARTHLY.oat)
        .lineWidth(1)
        .moveTo(0, 108)
        .lineTo(595.28, 108)
        .stroke();

      // ─── Customer & Order Info Section ──────────────────────────────────────
      const infoTop = 126;
      doc
        .fillColor(WEARTHLY.olive)
        .fontSize(8.5)
        .font("Helvetica-Bold")
        .text("BILLED / DELIVERED TO", 40, infoTop);
      doc
        .fillColor(WEARTHLY.deepOlive)
        .fontSize(10)
        .font("Helvetica-Bold")
        .text(customerName, 40, infoTop + 14);
      doc.fillColor(WEARTHLY.taupe).fontSize(8.5).font("Helvetica");
      doc.text(customerEmail, 40, infoTop + 28, { width: 250 });
      doc.text(customerPhone, 40, infoTop + 40, { width: 250 });
      doc.text(address, 40, infoTop + 52, { width: 250 });
      if (postal) {
        doc.text(postal, 40, infoTop + 76);
      }

      const rightColX = 320;
      doc
        .fillColor(WEARTHLY.olive)
        .fontSize(8.5)
        .font("Helvetica-Bold")
        .text("FULFILLMENT & PAYMENT", rightColX, infoTop);
      doc
        .fillColor(WEARTHLY.deepOlive)
        .fontSize(10)
        .font("Helvetica-Bold")
        .text(fulfillment, rightColX, infoTop + 14);
      doc.fillColor(WEARTHLY.taupe).fontSize(8.5).font("Helvetica");
      doc.text(
        `Method: ${(order.paymentMethod || "").replace(/_/g, " ").toUpperCase()}`,
        rightColX,
        infoTop + 28,
        { width: 235 },
      );
      if (order.paidAt) {
        doc.text(
          `Paid At: ${new Date(order.paidAt).toLocaleDateString("en-PH")}`,
          rightColX,
          infoTop + 40,
          { width: 235 },
        );
      }

      // ─── Items Table Header ─────────────────────────────────────────────────
      const tableTop = 228;
      doc.rect(40, tableTop, 515, 24).fill(WEARTHLY.cream);
      doc
        .strokeColor(WEARTHLY.oat)
        .lineWidth(0.75)
        .rect(40, tableTop, 515, 24)
        .stroke();

      doc.fillColor(WEARTHLY.olive).fontSize(8).font("Helvetica-Bold");
      doc.text("ITEM", 48, tableTop + 8);
      doc.text("QTY", 300, tableTop + 8, { width: 40, align: "center" });
      doc.text("UNIT PRICE", 350, tableTop + 8, { width: 95, align: "right" });
      doc.text("AMOUNT", 455, tableTop + 8, { width: 92, align: "right" });

      // ─── Items Table Rows ───────────────────────────────────────────────────
      let rowY = tableTop + 32;

      items.forEach((item, index) => {
        if (index > 0) {
          doc
            .strokeColor(WEARTHLY.oatLight)
            .lineWidth(0.75)
            .moveTo(40, rowY - 6)
            .lineTo(555, rowY - 6)
            .stroke();
        }

        const itemName = item.name || "Product Item";
        const imgBuf = itemImages[index];

        // Product thumbnail (34x34)
        if (imgBuf) {
          try {
            doc
              .rect(48, rowY, 34, 34)
              .fillAndStroke(WEARTHLY.softCream, WEARTHLY.oat);
            doc.image(imgBuf, 49, rowY + 1, { fit: [32, 32], align: "center", valign: "center" });
          } catch {
            doc
              .rect(48, rowY, 34, 34)
              .fillAndStroke(WEARTHLY.cream, WEARTHLY.oat);
          }
        } else {
          doc
            .rect(48, rowY, 34, 34)
            .fillAndStroke(WEARTHLY.cream, WEARTHLY.oat);
          doc
            .fillColor(WEARTHLY.taupe)
            .fontSize(7)
            .font("Helvetica-Bold")
            .text("W", 48, rowY + 13, { width: 34, align: "center" });
        }

        doc.fillColor(WEARTHLY.deepOlive).fontSize(9).font("Helvetica-Bold");
        const nameHeight = doc.heightOfString(itemName, { width: 205 });
        doc.text(itemName, 90, rowY + 4, { width: 205 });

        // Show the chosen size for items that have one (e.g. XS–XXL apparel).
        const sizeLabel = item.size ? `Size: ${String(item.size).toUpperCase()}` : "";
        if (sizeLabel) {
          doc
            .fillColor(WEARTHLY.taupe)
            .fontSize(8)
            .font("Helvetica")
            .text(sizeLabel, 90, rowY + 4 + nameHeight + 2, { width: 205 });
        }

        doc
          .fillColor(WEARTHLY.deepOlive)
          .fontSize(9)
          .font("Helvetica")
          .text(String(item.quantity || 1), 300, rowY + 10, {
            width: 40,
            align: "center",
          });
        doc.text(formatPHP(item.price), 350, rowY + 10, {
          width: 95,
          align: "right",
        });
        doc
          .font("Helvetica-Bold")
          .text(
            formatPHP((item.price || 0) * (item.quantity || 1)),
            455,
            rowY + 10,
            { width: 92, align: "right" },
          );

        const rowHeight = Math.max(nameHeight + (sizeLabel ? 24 : 16), 44);
        rowY += rowHeight;
      });

      doc
        .strokeColor(WEARTHLY.oat)
        .lineWidth(1)
        .moveTo(40, rowY + 4)
        .lineTo(555, rowY + 4)
        .stroke();

      // ─── Totals Section ─────────────────────────────────────────────────────
      const totalsY = rowY + 16;
      const vat = (order.itemsPrice || 0) * 0.12;

      const totalsBoxX = 330;
      const totalsBoxWidth = 225;

      const renderTotalRow = (
        label,
        value,
        y,
        isBold = false,
        isAccent = false,
      ) => {
        doc
          .fillColor(
            isAccent
              ? WEARTHLY.olive
              : isBold
                ? WEARTHLY.deepOlive
                : WEARTHLY.taupe,
          )
          .fontSize(isBold ? 10.5 : 9)
          .font(isBold ? "Helvetica-Bold" : "Helvetica")
          .text(label, totalsBoxX, y);
        doc.text(value, totalsBoxX, y, {
          width: totalsBoxWidth,
          align: "right",
        });
      };

      renderTotalRow("Subtotal:", formatPHP(order.itemsPrice), totalsY);
      renderTotalRow(
        "Shipping / Delivery:",
        order.shippingPrice > 0
          ? formatPHP(order.shippingPrice)
          : "FREE (PHP 0.00)",
        totalsY + 16,
      );
      renderTotalRow("VAT (12% Included):", formatPHP(vat), totalsY + 32);

      doc
        .strokeColor(WEARTHLY.deepOlive)
        .lineWidth(1.25)
        .moveTo(totalsBoxX, totalsY + 48)
        .lineTo(555, totalsY + 48)
        .stroke();
      renderTotalRow(
        "Total Amount:",
        formatPHP(order.totalPrice),
        totalsY + 55,
        true,
        true,
      );

      // ─── Footer ─────────────────────────────────────────────────────────────
      const footerY = 724;
      doc
        .strokeColor(WEARTHLY.oat)
        .lineWidth(0.75)
        .moveTo(40, footerY)
        .lineTo(555, footerY)
        .stroke();
      doc
        .fillColor(WEARTHLY.taupe)
        .fontSize(8)
        .font("Helvetica")
        .text(
          "Official receipt generated by Wearthly. Thank you for choosing thoughtful everyday essentials.",
          40,
          footerY + 10,
          { align: "center", width: 515 },
        );
      doc.text(
        "For order inquiries or support, contact wearthlycustomerservice@gmail.com.",
        40,
        footerY + 23,
        { align: "center", width: 515 },
      );

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
};
