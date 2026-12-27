"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const ROOT = __dirname;
const IS_RENDER = Boolean(process.env.RENDER_EXTERNAL_URL);
const PORT = Number(process.env.PORT || (IS_RENDER ? 10000 : 3000));
const HOST = IS_RENDER ? "0.0.0.0" : process.env.HOST || "127.0.0.1";
const BASE_URL = process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
const TRUSTED_FRONTEND_ORIGINS = new Set(
  [BASE_URL, ...(process.env.PUBLIC_FRONTEND_ORIGINS || "").split(",")]
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => new URL(origin).origin)
);
const SUPABASE_URL = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const BREVO_API_KEY = process.env.BREVO_API_KEY;
const BREVO_SENDER_EMAIL = process.env.BREVO_SENDER_EMAIL;
const BREVO_SENDER_NAME = process.env.BREVO_SENDER_NAME || "PassionLink";
const ADMIN_NOTIFICATION_EMAIL = process.env.ADMIN_NOTIFICATION_EMAIL || "jwylrhmt@gmail.com";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_SESSION_LENGTH_MS = 8 * 60 * 60 * 1000;
const ADMIN_COOKIE_NAME = "passionlink_admin";
const CURRENCY = "NGN";
const USD_NGN_RATE_URL = "https://api.frankfurter.dev/v2/rate/usd/ngn";
const USD_NGN_RATE_CACHE_MS = 15 * 60 * 1000;
const PRICING_QUOTE_TTL_MS = 15 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const USD_PRICE_CENTS = {
  "Half day": 100000,
  "Full day": 300000
};
const PUBLIC_FILES = new Set([
  "index.html",
  "styles.css",
  "script.js",
  "passionlink.html",
  "passionlink.js",
  "admin.html",
  "admin.js",
  "payment-success.html",
  "payment-failed.html",
  "favicon.svg"
]);
const BASE_SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self'; frame-src 'none'",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY"
};
const adminSessions = new Map();
const failedAdminLogins = new Map();
const pricingQuotes = new Map();
let usdNgnRateCache = null;

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

function requireSupabaseConfig() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw Object.assign(new Error("Supabase is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the server."), {
      statusCode: 503
    });
  }
  try {
    const url = new URL(SUPABASE_URL);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid protocol.");
  } catch {
    throw Object.assign(new Error("SUPABASE_URL must be a valid HTTP or HTTPS URL."), { statusCode: 503 });
  }
}

function getSecurityHeaders() {
  return new URL(BASE_URL).protocol === "https:"
    ? { ...BASE_SECURITY_HEADERS, "Strict-Transport-Security": "max-age=31536000; includeSubDomains" }
    : BASE_SECURITY_HEADERS;
}

function formatCurrency(amountInMinorUnits, currency = CURRENCY) {
  return new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  }).format(amountInMinorUnits / 100);
}

function formatUsd(amountInCents) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  }).format(amountInCents / 100);
}

function formatExchangeRate(rate) {
  return new Intl.NumberFormat("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4
  }).format(rate);
}

async function getUsdNgnRate() {
  if (usdNgnRateCache && Date.now() - usdNgnRateCache.fetchedAt < USD_NGN_RATE_CACHE_MS) {
    return usdNgnRateCache;
  }

  let response;
  try {
    response = await fetch(USD_NGN_RATE_URL, { signal: AbortSignal.timeout(10000) });
  } catch (cause) {
    throw Object.assign(new Error("Could not retrieve the current USD/NGN exchange rate."), {
      statusCode: 502,
      cause
    });
  }
  if (!response.ok) {
    throw Object.assign(new Error(`Exchange-rate service returned HTTP ${response.status}.`), { statusCode: 502 });
  }

  let result;
  try {
    result = await response.json();
  } catch (cause) {
    throw Object.assign(new Error("Exchange-rate service returned invalid data."), { statusCode: 502, cause });
  }
  const rate = Number(result.rate);
  if (
    result.base !== "USD" ||
    result.quote !== "NGN" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(result.date || "") ||
    !Number.isFinite(rate) ||
    rate <= 0
  ) {
    throw Object.assign(new Error("Exchange-rate service returned an invalid USD/NGN rate."), { statusCode: 502 });
  }

  usdNgnRateCache = { rate, date: result.date, fetchedAt: Date.now() };
  return usdNgnRateCache;
}

function createPricingQuote(rateData) {
  const now = Date.now();
  for (const [quoteId, quote] of pricingQuotes) {
    if (quote.expiresAt <= now) pricingQuotes.delete(quoteId);
  }
  if (pricingQuotes.size >= 1000) {
    pricingQuotes.delete(pricingQuotes.keys().next().value);
  }

  const quoteId = crypto.randomUUID();
  const prices = Object.fromEntries(Object.entries(USD_PRICE_CENTS).map(([duration, usdAmountCents]) => {
    const amountNaira = Math.round((usdAmountCents * rateData.rate) / 100);
    const amount = amountNaira * 100;
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw Object.assign(new Error("The converted booking price is invalid."), { statusCode: 502 });
    }
    return [duration, {
      amount,
      usdAmountCents,
      display: formatCurrency(amount),
      usdDisplay: formatUsd(usdAmountCents)
    }];
  }));
  const quote = {
    quoteId,
    currency: CURRENCY,
    rate: rateData.rate,
    rateDate: rateData.date,
    expiresAt: now + PRICING_QUOTE_TTL_MS,
    prices
  };
  pricingQuotes.set(quoteId, quote);
  return quote;
}

function publicPricingQuote(quote) {
  return {
    quoteId: quote.quoteId,
    currency: quote.currency,
    rate: quote.rate,
    rateDisplay: formatExchangeRate(quote.rate),
    rateDate: quote.rateDate,
    expiresAt: new Date(quote.expiresAt).toISOString(),
    prices: quote.prices
  };
}

function getPricingQuote(quoteId) {
  const quote = pricingQuotes.get(quoteId);
  if (!quote || quote.expiresAt <= Date.now()) {
    pricingQuotes.delete(quoteId);
    throw Object.assign(new Error("Your price quote expired. Return to the booking page to get the latest price."), {
      statusCode: 409
    });
  }
  return quote;
}

async function supabaseRequest(resource, options = {}) {
  requireSupabaseConfig();
  const endpoint = new URL(`${SUPABASE_URL}/rest/v1/${resource}`);
  for (const [key, value] of Object.entries(options.query || {})) {
    endpoint.searchParams.set(key, String(value));
  }

  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    Accept: "application/json"
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.prefer) headers.Prefer = options.prefer;

  let response;
  try {
    response = await fetch(endpoint, {
      method: options.method || "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(15000)
    });
  } catch (cause) {
    throw Object.assign(new Error("Could not connect to Supabase."), { statusCode: 502, cause });
  }

  const responseText = await response.text();
  let result = null;
  if (responseText) {
    try {
      result = JSON.parse(responseText);
    } catch {
      result = responseText;
    }
  }
  if (!response.ok) {
    console.error("Supabase request failed.", { resource, status: response.status });
    throw Object.assign(new Error(`Supabase data request failed (HTTP ${response.status}).`), { statusCode: 502 });
  }
  return result;
}

async function getUserByEmail(email) {
  const rows = await supabaseRequest("users", {
    query: { select: "*", email: `eq.${email}`, limit: 1 }
  });
  return rows[0] || null;
}

async function getPendingCheckout(reference) {
  const rows = await supabaseRequest("pending_checkouts", {
    query: { select: "*", reference: `eq.${reference}`, limit: 1 }
  });
  return rows[0] || null;
}

async function insertPendingCheckout(checkout) {
  await supabaseRequest("pending_checkouts", {
    method: "POST",
    body: checkout,
    prefer: "return=minimal"
  });
}

async function updatePendingCheckout(status, reference) {
  await supabaseRequest("pending_checkouts", {
    method: "PATCH",
    query: { reference: `eq.${reference}` },
    body: { status },
    prefer: "return=minimal"
  });
}

async function confirmPaidCheckout(reference) {
  return supabaseRequest("rpc/confirm_paid_checkout", {
    method: "POST",
    body: { p_reference: reference }
  });
}

async function listAdminBookings() {
  const rows = await supabaseRequest("bookings", {
    query: {
      select: "id,preferences,booking_date,start_time,duration,phone,meeting_address,amount,currency,paystack_reference,status,created_at,user:users!bookings_user_id_fkey(full_name,email)",
      order: "created_at.desc"
    }
  });
  return rows.map(({ user, ...booking }) => ({
    ...booking,
    full_name: user.full_name,
    email: user.email
  }));
}

async function listPendingAdminCheckouts() {
  return supabaseRequest("pending_checkouts", {
    query: {
      select: "reference,booking_id,full_name,email,booking_json,amount,currency,created_at",
      status: "eq.pending",
      order: "created_at.desc"
    }
  });
}

async function getAdminBooking(bookingId) {
  const rows = await supabaseRequest("bookings", {
    query: {
      select: "id,preferences,booking_date,start_time,duration,phone,meeting_address,amount,currency,paystack_reference,status,created_at,user:users!bookings_user_id_fkey(full_name,email)",
      id: `eq.${bookingId}`,
      limit: 1
    }
  });
  if (!rows[0]) return null;
  const { user, ...booking } = rows[0];
  return { ...booking, full_name: user.full_name, email: user.email };
}

async function getBookingStatus(bookingId) {
  const rows = await supabaseRequest("bookings", {
    query: { select: "status", id: `eq.${bookingId}`, limit: 1 }
  });
  return rows[0] || null;
}

async function setBookingStatus(status, bookingId) {
  return supabaseRequest("bookings", {
    method: "PATCH",
    query: { id: `eq.${bookingId}`, status: "eq.paid_pending_review" },
    body: { status },
    prefer: "return=representation"
  });
}

async function addOutboxEmail(email) {
  await supabaseRequest("email_outbox", {
    method: "POST",
    query: { on_conflict: "event_key" },
    body: email,
    prefer: "resolution=ignore-duplicates,return=minimal"
  });
}

async function getOutboxEmail(eventKey) {
  const rows = await supabaseRequest("email_outbox", {
    query: { select: "*", event_key: `eq.${eventKey}`, limit: 1 }
  });
  return rows[0] || null;
}

async function getOutboxEmailById(id) {
  const rows = await supabaseRequest("email_outbox", {
    query: { select: "*", id: `eq.${id}`, limit: 1 }
  });
  return rows[0] || null;
}

async function updateOutboxEmail(id, update) {
  await supabaseRequest("email_outbox", {
    method: "PATCH",
    query: { id: `eq.${id}` },
    body: update,
    prefer: "return=minimal"
  });
}

async function listRetryableOutboxEmails() {
  return supabaseRequest("email_outbox", {
    query: { select: "id", status: "in.(pending,failed)", order: "created_at.asc", limit: 50 }
  });
}

async function countRetryableOutboxEmails() {
  return supabaseRequest("rpc/get_email_outbox_counts", { method: "POST", body: {} });
}

function getAdminSession(request) {
  const cookies = (request.headers.cookie || "").split(";");
  const value = cookies.map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(`${ADMIN_COOKIE_NAME}=`));
  if (!value) return null;

  const token = value.slice(ADMIN_COOKIE_NAME.length + 1);
  const session = adminSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    adminSessions.delete(token);
    return null;
  }
  return session;
}

function requireAdmin(request, response) {
  const session = getAdminSession(request);
  if (!session) {
    sendJson(response, 401, { error: "Admin sign-in is required." });
    return null;
  }
  return session;
}

function isSameOrigin(request) {
  if (!request.headers.origin || !request.headers.host) return false;
  try {
    const origin = new URL(request.headers.origin);
    return origin.host === request.headers.host || TRUSTED_FRONTEND_ORIGINS.has(origin.origin);
  } catch {
    return false;
  }
}

function safeCredentialMatch(candidate, expected) {
  const candidateHash = crypto.createHash("sha256").update(candidate).digest();
  const expectedHash = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(candidateHash, expectedHash);
}

function checkAdminLoginRateLimit(ipAddress) {
  const windowMs = 15 * 60 * 1000;
  const attempts = (failedAdminLogins.get(ipAddress) || []).filter((time) => Date.now() - time < windowMs);
  if (attempts.length >= 5) {
    failedAdminLogins.set(ipAddress, attempts);
    return false;
  }
  attempts.push(Date.now());
  failedAdminLogins.set(ipAddress, attempts);
  return true;
}

function clearAdminLoginAttempts(ipAddress) {
  failedAdminLogins.delete(ipAddress);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function createEmailContent(title, message, details, action) {
  const detailRows = details.map(([label, value]) => `
    <tr>
      <td style="padding:10px 0;color:#786d7c;font-size:13px;border-bottom:1px solid #eee8f0;">${escapeHtml(label)}</td>
      <td style="padding:10px 0;color:#241b2a;font-size:13px;font-weight:600;text-align:right;border-bottom:1px solid #eee8f0;">${escapeHtml(value || "Not provided")}</td>
    </tr>`).join("");
  const actionHtml = action
    ? `<p style="margin:26px 0 0;"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:14px 22px;border-radius:999px;background:#ff9aaf;color:#311a29;font-weight:700;font-size:14px;text-decoration:none;">${escapeHtml(action.label)}</a></p>`
    : "";
  const htmlContent = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 12px;background:#f4f0f5;font-family:Arial,Helvetica,sans-serif;color:#241b2a;">
  <div style="max-width:600px;margin:0 auto;border:1px solid #e8e0ea;border-radius:18px;overflow:hidden;background:#ffffff;">
    <div style="padding:22px 28px;background:#17121f;color:#fffaf8;font-weight:700;font-size:17px;letter-spacing:.3px;">✳ PassionLink</div>
    <div style="padding:32px 28px;">
      <div style="color:#d4557c;font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;">Booking update</div>
      <h1 style="margin:10px 0 12px;color:#241b2a;font-size:27px;line-height:1.2;">${escapeHtml(title)}</h1>
      <p style="margin:0;color:#685d6d;font-size:15px;line-height:1.7;">${escapeHtml(message)}</p>
      <table role="presentation" style="width:100%;margin-top:22px;border-collapse:collapse;">${detailRows}</table>
      ${actionHtml}
    </div>
    <div style="padding:18px 28px;background:#faf8fb;color:#827785;font-size:11px;line-height:1.6;">PassionLink · Adults 18+ · Public, respectful meetups only.<br>If you didn't make this request, reply to this email to let us know.</div>
  </div>
</body></html>`;
  const textContent = [
    "PassionLink booking update",
    "",
    title,
    "",
    message,
    "",
    ...details.map(([label, value]) => `${label}: ${value || "Not provided"}`),
    ...(action ? ["", `${action.label}: ${action.url}`] : []),
    "",
    "PassionLink — Adults 18+. Public, respectful meetups only."
  ].join("\n");
  return { htmlContent, textContent };
}

async function deliverOutboxEmail(id) {
  const email = await getOutboxEmailById(id);
  if (!email || email.status === "sent") return { status: email?.status || "missing", error: null };

  if (!BREVO_API_KEY || !BREVO_SENDER_EMAIL) {
    const message = "Brevo is not configured. Set BREVO_API_KEY and BREVO_SENDER_EMAIL.";
    await updateOutboxEmail(id, {
      status: "pending",
      attempts: email.attempts,
      last_error: message,
      sent_at: null
    });
    return { status: "pending", error: message };
  }

  try {
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": BREVO_API_KEY,
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify({
        sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL },
        to: [{ email: email.recipient_email, name: email.recipient_name }],
        subject: email.subject,
        htmlContent: email.html_content,
        textContent: email.text_content,
        tags: ["passionlink"]
      }),
      signal: AbortSignal.timeout(12000)
    });
    const responseText = await response.text();
    let result = {};
    if (responseText) {
      try {
        result = JSON.parse(responseText);
      } catch {
        result = {};
      }
    }

    if (!response.ok) {
      const error = String(result.message || `Brevo returned HTTP ${response.status}.`).slice(0, 300);
      await updateOutboxEmail(id, {
        status: "failed",
        attempts: email.attempts + 1,
        last_error: error,
        sent_at: null
      });
      console.error("Brevo email delivery failed.", { id, status: response.status, error });
      return { status: "failed", error };
    }

    await updateOutboxEmail(id, {
      status: "sent",
      attempts: email.attempts + 1,
      last_error: null,
      sent_at: new Date().toISOString()
    });
    return { status: "sent", error: null };
  } catch (error) {
    const message = String(error.message || "Could not connect to Brevo.").slice(0, 300);
    await updateOutboxEmail(id, {
      status: "failed",
      attempts: email.attempts + 1,
      last_error: message,
      sent_at: null
    });
    console.error("Brevo email delivery failed.", { id, error: message });
    return { status: "failed", error: message };
  }
}

async function queueEmail(eventKey, recipientEmail, recipientName, subject, title, message, details, action) {
  const content = createEmailContent(title, message, details, action);
  await addOutboxEmail({
    event_key: eventKey,
    recipient_email: recipientEmail,
    recipient_name: recipientName || "",
    subject,
    html_content: content.htmlContent,
    text_content: content.textContent,
    created_at: new Date().toISOString()
  });
  const queued = await getOutboxEmail(eventKey);
  return deliverOutboxEmail(queued.id);
}

async function sendBookingEmails(reference, payUrl, customer, booking, price) {
  const details = [
    ["Name", customer.name],
    ["Email", customer.email],
    ["Phone", booking.phone],
    ["Date", booking.date],
    ["Preferred start", booking.startTime],
    ["Duration", booking.duration],
    ["Amount due", price.display],
    ["USD base price", price.usdDisplay],
    ["USD/NGN reference rate", `1 USD = NGN ${formatExchangeRate(price.rate)} (as of ${price.rateDate})`],
    ["Preferences", booking.preferences],
    ["Meeting address", booking.meetingAddress]
  ];
  const customerDetails = details.filter(([label]) => label !== "Email" && label !== "Phone");
  await Promise.all([
    queueEmail(
      `booking-request:${reference}:customer`,
      customer.email,
      customer.name,
      "We received your PassionLink booking request",
      "Your booking request is in",
      "We have received your request. Complete the secure card payment to submit it for admin review.",
      customerDetails,
      { label: "Continue to card payment", url: payUrl }
    ),
    queueEmail(
      `booking-request:${reference}:admin`,
      ADMIN_NOTIFICATION_EMAIL,
      "PassionLink Admin",
      "New PassionLink booking request — payment pending",
      "A new booking request needs review",
      "A customer started a booking and has been sent to card checkout. Payment is not confirmed yet.",
      details
    )
  ]);
}

async function sendPaymentEmails(checkout, booking, reference) {
  const amount = formatCurrency(checkout.amount, checkout.currency);
  const details = [
    ["Name", checkout.full_name],
    ["Email", checkout.email],
    ["Phone", booking.phone],
    ["Date", booking.date],
    ["Preferred start", booking.startTime],
    ["Duration", booking.duration],
    ["Amount paid", amount],
    ...(Number.isSafeInteger(booking.usdAmountCents) ? [
      ["USD base price", formatUsd(booking.usdAmountCents)],
      ["USD/NGN reference rate", `1 USD = NGN ${formatExchangeRate(booking.usdNgnRate)} (as of ${booking.exchangeRateDate})`]
    ] : []),
    ["Payment reference", reference]
  ];
  await Promise.all([
    queueEmail(
      `payment-confirmed:${reference}:customer`,
      checkout.email,
      checkout.full_name,
      "Payment confirmed — PassionLink",
      "Your payment is confirmed",
      "Your card payment was verified and your booking request is now waiting for admin review. We will email you when its status changes.",
      details
    ),
    queueEmail(
      `payment-confirmed:${reference}:admin`,
      ADMIN_NOTIFICATION_EMAIL,
      "PassionLink Admin",
      "Payment received — PassionLink booking",
      "A booking has been paid",
      "Paystack confirmed this card payment. The booking is ready for admin review.",
      details
    )
  ]);
}

async function sendBookingDecisionEmail(bookingId, status) {
  const row = await getAdminBooking(bookingId);
  if (!row) throw new Error("Booking was not found for email notification.");
  const accepted = status === "accepted";
  const amount = formatCurrency(row.amount, row.currency);
  return queueEmail(
    `booking-status:${bookingId}:${status}:customer`,
    row.email,
    row.full_name,
    accepted ? "Your PassionLink booking was accepted" : "Update on your PassionLink booking",
    accepted ? "Your booking is accepted" : "Your booking request was declined",
    accepted
      ? "The admin has accepted your booking request. Keep this email for your booking details."
      : "The admin has declined your booking request. Please contact the site administrator about the payment and any refund.",
    [
      ["Date", row.booking_date],
      ["Preferred start", row.start_time],
      ["Duration", row.duration],
      ["Amount paid", amount],
      ["Meeting address", row.meeting_address]
    ]
  );
}

async function retryOutboxEmails() {
  const pending = await listRetryableOutboxEmails();
  const outcomes = await Promise.all(pending.map(({ id }) => deliverOutboxEmail(id)));
  return {
    attempted: outcomes.length,
    sent: outcomes.filter((outcome) => outcome.status === "sent").length,
    pending: outcomes.filter((outcome) => outcome.status === "pending").length,
    failed: outcomes.filter((outcome) => outcome.status === "failed").length
  };
}

async function notifySafely(eventDescription, sendNotifications) {
  try {
    await sendNotifications();
  } catch (error) {
    console.error(`Could not queue ${eventDescription} emails.`, error);
  }
}

function sendJson(response, statusCode, data, extraHeaders = {}) {
  response.writeHead(statusCode, {
    ...getSecurityHeaders(),
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  response.end(JSON.stringify(data));
}

function redirect(response, location) {
  response.writeHead(303, {
    ...getSecurityHeaders(),
    Location: location,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer"
  });
  response.end();
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    let tooLarge = false;

    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        return;
      }
      if (!tooLarge) body += chunk;
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("Request is too large."), { statusCode: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(Object.assign(new Error("Request body must be valid JSON."), { statusCode: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function validateBookingPayload(payload) {
  const { name, email, password, adultConfirmed, booking } = payload || {};

  if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100) {
    throw new Error("Enter your full name.");
  }
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Enter a valid email address.");
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    throw new Error("Use a password between 8 and 128 characters.");
  }
  if (adultConfirmed !== true) {
    throw new Error("You must confirm that you are 18 or older.");
  }
  if (!booking || typeof booking !== "object") {
    throw new Error("Your booking details are missing. Return to the booking form and try again.");
  }
  if (typeof booking.preferences !== "string" || booking.preferences.trim().length < 2 || booking.preferences.length > 1000) {
    throw new Error("Describe the kind of companion you are looking for.");
  }
  if (!Object.prototype.hasOwnProperty.call(USD_PRICE_CENTS, booking.duration)) {
    throw new Error("Choose a half-day or full-day booking.");
  }
  if (typeof booking.pricingQuoteId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(booking.pricingQuoteId)) {
    throw new Error("Refresh the booking page to get a current price.");
  }
  if (!["Morning", "Afternoon", "Evening"].includes(booking.startTime)) {
    throw new Error("Choose a preferred start time.");
  }
  if (typeof booking.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(booking.date)) {
    throw new Error("Choose a valid booking date.");
  }
  const bookingDate = new Date(`${booking.date}T00:00:00.000Z`);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  if (Number.isNaN(bookingDate.getTime()) || bookingDate < today || bookingDate.toISOString().slice(0, 10) !== booking.date) {
    throw new Error("Choose a valid date today or later.");
  }
  if (typeof booking.phone !== "string" || !/^[+0-9()\-\s]{7,32}$/.test(booking.phone.trim())) {
    throw new Error("Enter a valid phone number on the booking form.");
  }
  if (booking.adultConfirmed !== true) {
    throw new Error("Confirm you are 18 or older on the booking form.");
  }
  if (typeof booking.meetingAddress !== "string" || booking.meetingAddress.length > 500) {
    throw new Error("The meeting address is too long.");
  }
}

async function initializePaystackCheckout(payload) {
  requireSupabaseConfig();
  const quote = getPricingQuote(payload.booking.pricingQuoteId);
  const price = {
    ...quote.prices[payload.booking.duration],
    rate: quote.rate,
    rateDate: quote.rateDate
  };
  const email = payload.email.trim().toLowerCase();
  const existingUser = await getUserByEmail(email);

  let userId = crypto.randomUUID();
  let passwordSalt = null;
  let passwordHash = null;

  if (existingUser) {
    const candidate = crypto.scryptSync(payload.password, Buffer.from(existingUser.password_salt, "hex"), 64);
    const storedHash = Buffer.from(existingUser.password_hash, "hex");
    if (candidate.length !== storedHash.length || !crypto.timingSafeEqual(candidate, storedHash)) {
      throw Object.assign(new Error("This email already has an account. Enter its password to continue."), { statusCode: 401 });
    }
    userId = existingUser.id;
  } else {
    const salt = crypto.randomBytes(16);
    passwordSalt = salt.toString("hex");
    passwordHash = crypto.scryptSync(payload.password, salt, 64).toString("hex");
  }

  const reference = `PL-${crypto.randomUUID()}`;
  const bookingId = crypto.randomUUID();
  const callbackUrl = new URL("/payment/verify", BASE_URL).toString();
  let paystackResponse;
  let result;
  try {
    paystackResponse = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        email,
        amount: price.amount,
        currency: CURRENCY,
        reference,
        callback_url: callbackUrl,
        channels: ["card"],
        metadata: {
          booking_id: bookingId,
          duration: payload.booking.duration,
          usd_amount_cents: price.usdAmountCents,
          usd_ngn_rate: quote.rate,
          exchange_rate_date: quote.rateDate
        }
      }),
      signal: AbortSignal.timeout(15000)
    });
    result = await paystackResponse.json();
  } catch (error) {
    throw Object.assign(new Error("Could not connect to Paystack. Please try again."), {
      isPaystackError: true,
      cause: error
    });
  }

  if (!paystackResponse.ok || result.status !== true || !result.data?.authorization_url) {
    throw Object.assign(new Error(result.message || "Paystack could not start card checkout. Please try again."), {
      isPaystackError: true
    });
  }

  const authorizationUrl = new URL(result.data.authorization_url);
  if (authorizationUrl.protocol !== "https:" || authorizationUrl.hostname !== "checkout.paystack.com") {
    throw Object.assign(new Error("Paystack returned an unexpected checkout address."), { isPaystackError: true });
  }

  await insertPendingCheckout({
    reference,
    booking_id: bookingId,
    user_id: userId,
    full_name: payload.name.trim(),
    email,
    password_salt: passwordSalt,
    password_hash: passwordHash,
    booking_json: {
      preferences: payload.booking.preferences.trim(),
      date: payload.booking.date,
      startTime: payload.booking.startTime,
      duration: payload.booking.duration,
      phone: payload.booking.phone.trim(),
      meetingAddress: payload.booking.meetingAddress.trim(),
      pricingQuoteId: quote.quoteId,
      usdAmountCents: price.usdAmountCents,
      usdNgnRate: quote.rate,
      exchangeRateDate: quote.rateDate
    },
    amount: price.amount,
    currency: CURRENCY,
    status: "pending",
    created_at: new Date().toISOString()
  });

  await notifySafely("booking request", () => sendBookingEmails(
    reference,
    authorizationUrl.href,
    { name: payload.name.trim(), email },
    {
      preferences: payload.booking.preferences.trim(),
      date: payload.booking.date,
      startTime: payload.booking.startTime,
      duration: payload.booking.duration,
      phone: payload.booking.phone.trim(),
      meetingAddress: payload.booking.meetingAddress.trim()
    },
    price
  ));

  return authorizationUrl.href;
}

async function verifyPaystackPayment(reference, response) {
  const checkout = await getPendingCheckout(reference);
  if (!checkout) {
    redirect(response, "/payment-failed.html");
    return;
  }

  if (checkout.status === "paid") {
    redirect(response, "/payment-success.html");
    return;
  }

  const verificationResponse = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
      signal: AbortSignal.timeout(15000)
    }
  );
  const verification = await verificationResponse.json();
  const transaction = verification.data;
  if (
    !verificationResponse.ok ||
    verification.status !== true ||
    transaction?.status !== "success" ||
    transaction.reference !== reference ||
    transaction.amount !== checkout.amount ||
    transaction.currency !== checkout.currency ||
    transaction.customer?.email?.toLowerCase() !== checkout.email.toLowerCase()
  ) {
    if (transaction?.status && transaction.status !== "success") {
      await updatePendingCheckout("failed", reference);
    }
    redirect(response, "/payment-failed.html");
    return;
  }

  const booking = typeof checkout.booking_json === "string"
    ? JSON.parse(checkout.booking_json)
    : checkout.booking_json;
  await confirmPaidCheckout(reference);

  await notifySafely("payment confirmation", () => sendPaymentEmails(checkout, booking, reference));
  redirect(response, "/payment-success.html");
}

function serveStaticFile(response, fileName) {
  if (!PUBLIC_FILES.has(fileName)) {
    sendJson(response, 404, { error: "Page not found." });
    return;
  }

  const filePath = path.join(ROOT, fileName);
  fs.readFile(filePath, (error, contents) => {
    if (error) {
      console.error(`Could not read ${fileName}.`, error);
      sendJson(response, 500, { error: "The requested page could not be loaded." });
      return;
    }

    const contentType = fileName.endsWith(".css")
      ? "text/css; charset=utf-8"
      : fileName.endsWith(".js")
        ? "text/javascript; charset=utf-8"
        : fileName.endsWith(".svg")
          ? "image/svg+xml"
          : "text/html; charset=utf-8";
    response.writeHead(200, {
      ...getSecurityHeaders(),
      "Content-Type": contentType,
    });
    response.end(contents);
  });
}

const server = http.createServer(async (request, response) => {
  let url;
  try {
    url = new URL(request.url, BASE_URL);
  } catch {
    sendJson(response, 400, { error: "Invalid request URL." });
    return;
  }

  if (url.pathname === "/api/pricing" && request.method === "GET") {
    try {
      const quoteId = url.searchParams.get("quoteId");
      let quote;
      let refreshed = false;
      if (quoteId) {
        try {
          quote = getPricingQuote(quoteId);
        } catch (error) {
          if (error.statusCode !== 409) throw error;
          quote = createPricingQuote(await getUsdNgnRate());
          refreshed = true;
        }
      } else {
        quote = createPricingQuote(await getUsdNgnRate());
      }
      sendJson(response, 200, { ...publicPricingQuote(quote), refreshed });
    } catch (error) {
      if (error.statusCode !== 409) console.error("Could not load live booking prices.", error);
      sendJson(response, error.statusCode || 502, {
        error: error.statusCode === 409
          ? error.message
          : "Live USD/NGN pricing is temporarily unavailable."
      });
    }
    return;
  }

  if (url.pathname === "/api/register-checkout" && request.method === "POST") {
    if (!PAYSTACK_SECRET_KEY) {
      sendJson(response, 503, { error: "Card checkout is not configured. Set PAYSTACK_SECRET_KEY on the server." });
      return;
    }
    if (!request.headers["content-type"]?.startsWith("application/json")) {
      sendJson(response, 415, { error: "Use a JSON request." });
      return;
    }
    try {
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      let payload;
      try {
        payload = await readJsonBody(request);
        validateBookingPayload(payload);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message || "Invalid booking details." });
        return;
      }

      try {
        const authorizationUrl = await initializePaystackCheckout(payload);
        sendJson(response, 200, { authorizationUrl });
      } catch (error) {
        const statusCode = error.statusCode || (error.isPaystackError ? 502 : 500);
        if (statusCode >= 500) console.error("Could not initialize checkout.", error);
        sendJson(response, statusCode, { error: error.message || "Could not start checkout." });
      }
    } catch (error) {
      console.error("Unexpected checkout request failure.", error);
      sendJson(response, 500, { error: "Could not start checkout." });
    }
    return;
  }

  if (url.pathname === "/api/admin/login" && request.method === "POST") {
    if (!ADMIN_EMAIL || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 12) {
      sendJson(response, 503, { error: "Admin login is not configured. Set ADMIN_EMAIL and a 12+ character ADMIN_PASSWORD on the server." });
      return;
    }
    if (!isSameOrigin(request)) {
      sendJson(response, 403, { error: "Sign-in requests must come from this website." });
      return;
    }
    if (!request.headers["content-type"]?.startsWith("application/json")) {
      sendJson(response, 415, { error: "Use a JSON request." });
      return;
    }

    const ipAddress = request.socket.remoteAddress || "unknown";
    if (!checkAdminLoginRateLimit(ipAddress)) {
      sendJson(response, 429, { error: "Too many sign-in attempts. Try again in 15 minutes." });
      return;
    }

    let credentials;
    try {
      credentials = await readJsonBody(request);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message || "Invalid sign-in request." });
      return;
    }

    const email = typeof credentials.email === "string" ? credentials.email.trim().toLowerCase() : "";
    const password = typeof credentials.password === "string" ? credentials.password : "";
    if (
      email.length > 254 ||
      password.length > 256 ||
      !safeCredentialMatch(email, ADMIN_EMAIL) ||
      !safeCredentialMatch(password, ADMIN_PASSWORD)
    ) {
      sendJson(response, 401, { error: "The email or password is incorrect." });
      return;
    }

    clearAdminLoginAttempts(ipAddress);
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = Date.now() + ADMIN_SESSION_LENGTH_MS;
    adminSessions.set(token, { email: ADMIN_EMAIL, expiresAt });
    const secure = new URL(BASE_URL).protocol === "https:" ? "; Secure" : "";
    const cookie = `${ADMIN_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=${ADMIN_SESSION_LENGTH_MS / 1000}${secure}`;
    sendJson(response, 200, { email: ADMIN_EMAIL }, { "Set-Cookie": cookie });
    return;
  }

  if (url.pathname === "/api/admin/session" && request.method === "GET") {
    const session = getAdminSession(request);
    sendJson(response, 200, session ? { authenticated: true, email: session.email } : { authenticated: false });
    return;
  }

  if (url.pathname === "/api/admin/logout" && request.method === "POST") {
    if (!isSameOrigin(request)) {
      sendJson(response, 403, { error: "Sign-out requests must come from this website." });
      return;
    }
    const cookie = (request.headers.cookie || "").split(";").map((part) => part.trim())
      .find((part) => part.startsWith(`${ADMIN_COOKIE_NAME}=`));
    if (cookie) adminSessions.delete(cookie.slice(ADMIN_COOKIE_NAME.length + 1));
    const secure = new URL(BASE_URL).protocol === "https:" ? "; Secure" : "";
    sendJson(response, 200, { ok: true }, {
      "Set-Cookie": `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=0${secure}`
    });
    return;
  }

  if (url.pathname === "/api/admin/bookings" && request.method === "GET") {
    if (!requireAdmin(request, response)) return;
    try {
      const [paidBookings, pendingCheckouts, emailStats] = await Promise.all([
        listAdminBookings(),
        listPendingAdminCheckouts(),
        countRetryableOutboxEmails()
      ]);
      const paymentPending = pendingCheckouts.map((checkout) => {
        const booking = typeof checkout.booking_json === "string"
          ? JSON.parse(checkout.booking_json)
          : checkout.booking_json;
        return {
          id: checkout.booking_id,
          full_name: checkout.full_name,
          email: checkout.email,
          preferences: booking.preferences,
          booking_date: booking.date,
          start_time: booking.startTime,
          duration: booking.duration,
          phone: booking.phone,
          meeting_address: booking.meetingAddress,
          amount: checkout.amount,
          currency: checkout.currency,
          paystack_reference: checkout.reference,
          status: "payment_pending",
          created_at: checkout.created_at
        };
      });
      const bookings = [...paidBookings, ...paymentPending]
        .sort((left, right) => right.created_at.localeCompare(left.created_at));
      const stats = {
        total: bookings.length,
        paymentPending: bookings.filter((booking) => booking.status === "payment_pending").length,
        awaitingReview: bookings.filter((booking) => booking.status === "paid_pending_review").length,
        accepted: bookings.filter((booking) => booking.status === "accepted").length,
        declined: bookings.filter((booking) => booking.status === "declined").length
      };
      sendJson(response, 200, {
        bookings,
        stats,
        emails: { pending: emailStats.pending || 0, failed: emailStats.failed || 0 }
      });
    } catch (error) {
      console.error("Could not load admin bookings.", error);
      sendJson(response, error.statusCode || 500, { error: error.statusCode === 503
        ? error.message
        : "Could not load booking records." });
    }
    return;
  }

  if (url.pathname === "/api/admin/emails/retry" && request.method === "POST") {
    if (!requireAdmin(request, response)) return;
    if (!isSameOrigin(request)) {
      sendJson(response, 403, { error: "Email retries must come from this website." });
      return;
    }
    try {
      const result = await retryOutboxEmails();
      sendJson(response, 200, result);
    } catch (error) {
      console.error("Could not retry email queue.", error);
      sendJson(response, error.statusCode || 500, { error: error.statusCode === 503
        ? error.message
        : "Could not retry queued emails." });
    }
    return;
  }

  const statusRoute = url.pathname.match(/^\/api\/admin\/bookings\/([0-9a-f-]{36})\/status$/i);
  if (statusRoute && request.method === "POST") {
    if (!requireAdmin(request, response)) return;
    if (!isSameOrigin(request)) {
      sendJson(response, 403, { error: "Booking updates must come from this website." });
      return;
    }

    let update;
    try {
      update = await readJsonBody(request);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message || "Invalid update request." });
      return;
    }
    if (!["accepted", "declined"].includes(update.status)) {
      sendJson(response, 400, { error: "Choose accepted or declined." });
      return;
    }
    try {
      const existingBooking = await getBookingStatus(statusRoute[1]);
      if (!existingBooking) {
        sendJson(response, 404, { error: "Booking not found." });
        return;
      }
      if (existingBooking.status !== "paid_pending_review") {
        sendJson(response, 409, { error: "Only paid bookings awaiting review can be updated." });
        return;
      }
      const updatedBookings = await setBookingStatus(update.status, statusRoute[1]);
      if (updatedBookings.length === 0) {
        sendJson(response, 409, { error: "This booking was already updated." });
        return;
      }
      let emailResult;
      try {
        emailResult = await sendBookingDecisionEmail(statusRoute[1], update.status);
      } catch (error) {
        console.error("Could not queue booking status email.", error);
        emailResult = { status: "failed", error: "Could not queue the customer email." };
      }
      sendJson(response, 200, {
        status: update.status,
        emailStatus: emailResult.status,
        emailError: emailResult.error
      });
    } catch (error) {
      console.error("Could not update booking status.", error);
      sendJson(response, error.statusCode || 500, { error: error.statusCode === 503
        ? error.message
        : "Could not update booking status." });
    }
    return;
  }

  if (url.pathname === "/payment/verify" && request.method === "GET") {
    if (!PAYSTACK_SECRET_KEY) {
      redirect(response, "/payment-failed.html");
      return;
    }
    const reference = url.searchParams.get("reference");
    if (!reference || reference.length > 120) {
      redirect(response, "/payment-failed.html");
      return;
    }
    try {
      await verifyPaystackPayment(reference, response);
    } catch (error) {
      console.error("Could not verify Paystack payment.", error);
      redirect(response, "/payment-failed.html");
    }
    return;
  }

  if (
    (request.method === "GET" || request.method === "HEAD") &&
    ["/passionlink.html", "/passionlink/"].includes(url.pathname)
  ) {
    redirect(response, "/account");
    return;
  }

  if (
    (request.method === "GET" || request.method === "HEAD") &&
    ["/account", "/passionlink"].includes(url.pathname)
  ) {
    serveStaticFile(response, "passionlink.html");
    return;
  }

  if (
    (request.method === "GET" || request.method === "HEAD") &&
    (url.pathname === "/admin" || url.pathname === "/admin/")
  ) {
    redirect(response, "/admin.html");
    return;
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  const fileName = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  serveStaticFile(response, fileName);
});

server.listen(PORT, HOST, () => {
  console.log(`PassionLink is running at http://${HOST}:${PORT}`);
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.warn("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are not configured. Data-backed features are disabled.");
  }
  if (!PAYSTACK_SECRET_KEY) {
    console.warn("PAYSTACK_SECRET_KEY is not configured. Pages will load, but checkout is disabled.");
  }
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
