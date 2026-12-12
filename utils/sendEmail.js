const BREVO_ENDPOINT = "https://api.brevo.com/v3/smtp/email";

/**
 * Send a transactional email via Brevo's HTTP API.
 * Gracefully no-ops if BREVO_API_KEY is not configured.
 */
export async function sendEmail({ to, subject, html, text }) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    console.warn("[sendEmail] BREVO_API_KEY is not set; skipping email to", to);
    return { skipped: true };
  }

  const senderEmail = process.env.EMAIL_FROM || "alwin.benitez9@gmail.com";
  const recipients = (Array.isArray(to) ? to : [to]).map((email) => ({ email }));

  const res = await fetch(BREVO_ENDPOINT, {
    method: "POST",
    headers: {
      "api-key": apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      sender: { name: "Wearthly", email: senderEmail },
      to: recipients,
      subject,
      htmlContent: html,
      textContent: text,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Brevo API error (${res.status}): ${body}`);
  }

  return res.json();
}

/**
 * Send a welcome email to a newly registered Wearthly user.
 */
export async function sendWelcomeEmail(user) {
  if (!user?.email) return { skipped: true };

  const firstName = user.firstName || user.fullName || "there";
  const shopUrl = `${(process.env.FRONTEND_URL || "https://wearthlyfrontend.onrender.com").replace(/\/$/, "")}/shop`;

  const subject = "Welcome to Wearthly — Comfort, Reimagined";
  const text = `Hi ${firstName},\n\nThank you for joining Wearthly! We're glad to have you here.\n\nExplore our collection anytime at ${shopUrl}.\n\nWarmly,\nThe Wearthly Team`;

  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Welcome to Wearthly</title>
</head>
<body style="margin:0;padding:32px 16px;background-color:#f5f0e6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#343a2f;">
  <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #d9cdbb;border-top:4px solid #566546;border-radius:10px;padding:36px 32px;">
    <div style="font-family:Georgia,serif;font-size:26px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#566546;">
      Wearthly
    </div>
    <p style="font-size:12px;color:#8a7968;margin:4px 0 24px;">Comfort, Reimagined.</p>

    <h1 style="font-size:20px;font-weight:600;color:#343a2f;margin:0 0 12px;">
      Welcome, ${firstName}!
    </h1>
    <p style="font-size:14px;line-height:1.6;color:#59614f;margin:0 0 16px;">
      Thank you for joining Wearthly. Your account is all set up and ready to go.
    </p>
    <p style="font-size:14px;line-height:1.6;color:#59614f;margin:0 0 24px;">
      Discover thoughtfully made, everyday essentials crafted for comfort and durability.
    </p>

    <a href="${shopUrl}" style="display:inline-block;background-color:#566546;color:#f5f0e6;text-decoration:none;font-size:13px;font-weight:600;padding:12px 24px;border-radius:6px;">
      Explore the Shop
    </a>

    <div style="margin-top:32px;padding-top:16px;border-top:1px solid #eee7db;font-size:11px;color:#8a7968;">
      You received this email because you created an account on Wearthly.
    </div>
  </div>
</body>
</html>`;

  return sendEmail({ to: user.email, subject, html, text });
}
