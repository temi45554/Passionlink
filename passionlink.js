const accountForm = document.querySelector("#account-form");
const accountMessage = document.querySelector("#account-message");
const bookingRequired = document.querySelector("#booking-required");
const checkoutSummary = document.querySelector("#checkout-summary");
const submitButton = accountForm.querySelector('button[type="submit"]');

let booking;
let pricingQuote = null;

try {
  const savedBooking = sessionStorage.getItem("passionlink-booking");
  booking = savedBooking ? JSON.parse(savedBooking) : null;
} catch (error) {
  console.error("Could not read the booking details.", error);
  booking = null;
  accountMessage.textContent = "Couldn't load your booking. Please return to the booking form and try again.";
}

if (booking && booking.preferences && booking.date && booking.duration) {
  const date = new Date(`${booking.date}T12:00:00`).toLocaleDateString();

  document.querySelector("#full-name").value = booking.name || "";
  document.querySelector("#email").value = booking.email || "";
  document.querySelector("#summary-duration").textContent = booking.duration;
  document.querySelector("#summary-date-time").textContent = `${date} · ${booking["start-time"]}`;
  document.querySelector("#summary-amount").textContent = "Checking live price…";
  checkoutSummary.hidden = false;
  submitButton.disabled = true;
  loadPricingQuote();
} else {
  accountForm.hidden = true;
  bookingRequired.hidden = false;
}

async function requestPricingQuote(url) {
  const response = await fetch(url, { cache: "no-store" });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("The pricing service returned an unreadable response.");
  }
  if (!response.ok) {
    const error = new Error(result.error || "Could not verify the live price.");
    error.status = response.status;
    throw error;
  }
  return result;
}

async function loadPricingQuote() {
  try {
    let result;
    let refreshed = !booking.pricingQuoteId;
    if (booking.pricingQuoteId) {
      try {
        result = await requestPricingQuote(`/api/pricing?quoteId=${encodeURIComponent(booking.pricingQuoteId)}`);
      } catch (error) {
        if (error.status !== 409) throw error;
        refreshed = true;
      }
    }
    if (!result) result = await requestPricingQuote("/api/pricing");
    if (result.refreshed === true) refreshed = true;

    const price = result.prices[booking.duration];
    if (!price) throw new Error("The selected booking duration is unavailable.");
    if (new Date(result.expiresAt).getTime() <= Date.now()) {
      throw new Error("The new price quote expired before it could be loaded. Please try again.");
    }

    pricingQuote = result;
    booking.pricingQuoteId = result.quoteId;
    let storageWarning = "";
    try {
      sessionStorage.setItem("passionlink-booking", JSON.stringify(booking));
    } catch (error) {
      console.error("Could not save the refreshed price quote.", error);
      storageWarning = " Keep this page open while continuing; this refreshed quote could not be saved to the browser session.";
    }

    document.querySelector("#summary-amount").textContent =
      `${price.display} (from ${price.usdDisplay})`;
    document.querySelector("#summary-rate").textContent =
      `Frankfurter reference rate: $1 USD = ₦${result.rateDisplay} NGN (as of ${result.rateDate}). Price valid for 15 minutes. Your card provider may apply its own exchange rate or fees.`;
    document.querySelector("#summary-rate").hidden = false;
    accountMessage.textContent = refreshed
      ? `Your previous price quote expired. We refreshed it; please review the updated total before continuing.${storageWarning}`
      : storageWarning;
    submitButton.disabled = false;

    window.setTimeout(() => {
      if (pricingQuote?.quoteId !== result.quoteId || Date.now() < new Date(result.expiresAt).getTime()) return;
      pricingQuote = null;
      submitButton.disabled = true;
      document.querySelector("#summary-amount").textContent = "Refreshing live price…";
      accountMessage.textContent = "Your price quote expired. Getting an updated price…";
      loadPricingQuote();
    }, Math.max(0, new Date(result.expiresAt).getTime() - Date.now()));
  } catch (error) {
    console.error("Could not verify live booking price.", error);
    accountMessage.textContent = error.message || "Could not verify the live price. Return to the booking page and try again.";
  }
}

accountForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!accountForm.reportValidity()) return;
  if (!pricingQuote || Date.now() >= new Date(pricingQuote.expiresAt).getTime()) {
    submitButton.disabled = true;
    accountMessage.textContent = "Your price quote expired. Getting an updated price…";
    loadPricingQuote();
    return;
  }

  const password = accountForm.elements.password.value;
  const passwordConfirmation = accountForm.elements["password-confirmation"].value;

  if (password !== passwordConfirmation) {
    accountMessage.textContent = "The passwords don't match. Please check and try again.";
    accountForm.elements["password-confirmation"].focus();
    return;
  }

  const payload = {
    name: accountForm.elements.name.value.trim(),
    email: accountForm.elements.email.value.trim(),
    password,
    adultConfirmed: accountForm.elements["adult-confirmation"].checked,
    booking: {
      preferences: booking.preferences.trim(),
      date: booking.date,
      startTime: booking["start-time"],
      duration: booking.duration,
      phone: booking.phone.trim(),
      meetingAddress: (booking["meeting-address"] || "").trim(),
      adultConfirmed: booking["adult-confirmation"] === "on",
      pricingQuoteId: pricingQuote.quoteId
    }
  };

  submitButton.disabled = true;
  submitButton.textContent = "Opening secure checkout...";
  accountMessage.textContent = "";

  try {
    const response = await fetch("/api/register-checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const result = await response.json();

    if (!response.ok) {
      const error = new Error(result.error || "Couldn't start card checkout. Please try again.");
      error.status = response.status;
      throw error;
    }

    const checkoutUrl = new URL(result.authorizationUrl);
    if (checkoutUrl.protocol !== "https:" || checkoutUrl.hostname !== "checkout.paystack.com") {
      throw new Error("The checkout service returned an unexpected payment address.");
    }

    sessionStorage.removeItem("passionlink-booking");
    window.location.assign(checkoutUrl.href);
  } catch (error) {
    console.error("Could not start Paystack checkout.", error);
    submitButton.innerHTML = 'Create account &amp; continue to card payment <span aria-hidden="true">→</span>';
    if (error.status === 409) {
      pricingQuote = null;
      accountMessage.textContent = "The quote expired before checkout. Getting an updated price…";
      await loadPricingQuote();
    } else {
      accountMessage.textContent = error.message || "Couldn't connect to card checkout. Please try again.";
    }
    submitButton.disabled = !pricingQuote || Date.now() >= new Date(pricingQuote.expiresAt).getTime();
  }
});
