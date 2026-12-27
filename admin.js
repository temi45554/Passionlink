const loginView = document.querySelector("#admin-login-view");
const loginForm = document.querySelector("#admin-login-form");
const loginMessage = document.querySelector("#admin-login-message");
const adminApp = document.querySelector("#admin-app");
const adminIdentity = document.querySelector("#admin-identity");
const logoutButton = document.querySelector("#admin-logout");
const adminNotice = document.querySelector("#admin-notice");
const bookingsList = document.querySelector("#bookings-list");
const filterButtons = document.querySelectorAll("[data-filter]");

let bookings = [];
let currentFilter = "all";

function setAuthenticated(email) {
  loginView.hidden = true;
  adminApp.hidden = false;
  logoutButton.hidden = false;
  adminIdentity.textContent = email;
}

function setUnauthenticated(message = "") {
  adminApp.hidden = true;
  loginView.hidden = false;
  logoutButton.hidden = true;
  adminIdentity.textContent = "";
  loginMessage.textContent = message;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("The server returned an unreadable response.");
  }
  if (!response.ok) {
    const error = new Error(result.error || "The request could not be completed.");
    error.status = response.status;
    throw error;
  }
  return result;
}

function createTextElement(tagName, className, text) {
  const element = document.createElement(tagName);
  element.className = className;
  element.textContent = text;
  return element;
}

function statusLabel(status) {
  const labels = {
    payment_pending: "Payment pending",
    paid_pending_review: "Awaiting review",
    accepted: "Accepted",
    declined: "Declined"
  };
  return labels[status] || status;
}

function formatBookingDate(date) {
  const parsedDate = new Date(`${date}T12:00:00`);
  return Number.isNaN(parsedDate.getTime()) ? date : parsedDate.toLocaleDateString();
}

function buildBookingCard(booking) {
  const card = document.createElement("article");
  card.className = "booking-card glass-card";

  const top = document.createElement("div");
  top.className = "booking-card-top";
  const customer = document.createElement("div");
  customer.append(
    createTextElement("h3", "", booking.full_name),
    createTextElement("p", "booking-contact", booking.email),
    createTextElement("p", "booking-contact", booking.phone)
  );
  const status = createTextElement("span", `booking-status status-${booking.status}`, statusLabel(booking.status));
  top.append(customer, status);
  card.append(top);

  const details = document.createElement("dl");
  details.className = "booking-details";
  const detailItems = [
    ["Date", formatBookingDate(booking.booking_date)],
    ["Start time", booking.start_time],
    ["Duration", booking.duration],
    ["Amount", new Intl.NumberFormat("en-NG", {
      style: "currency",
      currency: booking.currency,
      minimumFractionDigits: 0,
      maximumFractionDigits: 0
    }).format(booking.amount / 100)],
    ["Meeting address", booking.meeting_address || "Not provided"],
    ["Payment reference", booking.paystack_reference]
  ];
  for (const [label, value] of detailItems) {
    const row = document.createElement("div");
    row.append(createTextElement("dt", "", label), createTextElement("dd", "", value));
    details.append(row);
  }
  card.append(details, createTextElement("p", "booking-preferences", booking.preferences));

  if (booking.status === "paid_pending_review") {
    const actions = document.createElement("div");
    actions.className = "booking-actions";
    for (const statusValue of ["accepted", "declined"]) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = statusValue === "accepted" ? "button button-primary" : "button button-glass";
      button.textContent = statusValue === "accepted" ? "Accept booking" : "Decline";
      button.addEventListener("click", () => updateBookingStatus(booking.id, statusValue));
      actions.append(button);
    }
    card.append(actions);
  }

  return card;
}

function renderBookings() {
  bookingsList.replaceChildren();
  const visibleBookings = currentFilter === "all"
    ? bookings
    : bookings.filter((booking) => booking.status === currentFilter);

  if (visibleBookings.length === 0) {
    bookingsList.append(createTextElement("p", "empty-state", "No bookings in this view yet."));
    return;
  }

  for (const booking of visibleBookings) {
    bookingsList.append(buildBookingCard(booking));
  }
}

function renderStats(stats, emails) {
  document.querySelector("#stat-total").textContent = stats.total;
  document.querySelector("#stat-payment-pending").textContent = stats.paymentPending;
  document.querySelector("#stat-review").textContent = stats.awaitingReview;
  document.querySelector("#stat-accepted").textContent = stats.accepted;
  document.querySelector("#stat-declined").textContent = stats.declined;
  document.querySelector("#stat-emails").textContent = emails.pending + emails.failed;
}

async function loadBookings() {
  adminNotice.textContent = "";
  try {
    const result = await requestJson("/api/admin/bookings");
    bookings = result.bookings;
    renderStats(result.stats, result.emails);
    renderBookings();
  } catch (error) {
    if (error.status === 401) {
      setUnauthenticated("Your admin session expired. Sign in again.");
      return;
    }
    adminNotice.textContent = error.message;
  }
}

async function updateBookingStatus(id, status) {
  const action = status === "accepted" ? "accept" : "decline";
  if (!window.confirm(`Are you sure you want to ${action} this booking?`)) return;

  try {
    const result = await requestJson(`/api/admin/bookings/${encodeURIComponent(id)}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status })
    });
    await loadBookings();
    adminNotice.textContent = result.emailStatus === "sent"
      ? `Booking ${status}. Customer notification email sent.`
      : `Booking ${status}. Email ${result.emailStatus}: ${result.emailError || "check the email queue."}`;
  } catch (error) {
    adminNotice.textContent = error.message;
  }
}

async function retryEmailQueue() {
  const retryButton = document.querySelector("#retry-emails");
  retryButton.disabled = true;
  adminNotice.textContent = "";
  try {
    const result = await requestJson("/api/admin/emails/retry", { method: "POST" });
    await loadBookings();
    adminNotice.textContent = `Email retry finished: ${result.sent} sent, ${result.pending} pending, ${result.failed} failed.`;
  } catch (error) {
    adminNotice.textContent = error.message;
  } finally {
    retryButton.disabled = false;
  }
}

async function checkAdminSession() {
  try {
    const result = await requestJson("/api/admin/session");
    if (!result.authenticated) {
      setUnauthenticated();
      return;
    }
    setAuthenticated(result.email);
    await loadBookings();
  } catch (error) {
    setUnauthenticated(error.status === 401 ? "" : error.message);
  }
}

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!loginForm.reportValidity()) return;

  const submitButton = loginForm.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  loginMessage.textContent = "";
  try {
    const result = await requestJson("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: loginForm.elements.email.value.trim(),
        password: loginForm.elements.password.value
      })
    });
    loginForm.reset();
    setAuthenticated(result.email);
    await loadBookings();
  } catch (error) {
    loginMessage.textContent = error.message;
  } finally {
    submitButton.disabled = false;
  }
});

logoutButton.addEventListener("click", async () => {
  try {
    await requestJson("/api/admin/logout", { method: "POST" });
    setUnauthenticated();
  } catch (error) {
    adminNotice.textContent = error.message;
  }
});

document.querySelector("#refresh-bookings").addEventListener("click", loadBookings);
document.querySelector("#retry-emails").addEventListener("click", retryEmailQueue);

filterButtons.forEach((button) => {
  button.addEventListener("click", () => {
    currentFilter = button.dataset.filter;
    filterButtons.forEach((filter) => filter.setAttribute("aria-pressed", String(filter === button)));
    renderBookings();
  });
});

document.querySelectorAll(".admin-nav-link").forEach((link) => {
  link.addEventListener("click", () => {
    document.querySelectorAll(".admin-nav-link").forEach((item) => item.classList.remove("is-active"));
    link.classList.add("is-active");
  });
});

checkAdminSession();
