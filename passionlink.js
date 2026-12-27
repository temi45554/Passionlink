const accountForm = document.querySelector("#account-form");
const accountMessage = document.querySelector("#account-message");
const bookingRequired = document.querySelector("#booking-required");
const checkoutSummary = document.querySelector("#checkout-summary");
const submitButton = accountForm.querySelector('button[type="submit"]');

let booking;

try {
  const savedBooking = sessionStorage.getItem("passionlink-booking");
  booking = savedBooking ? JSON.parse(savedBooking) : null;
} catch (error) {
  console.error("Could not read the booking details.", error);
  booking = null;
  accountMessage.textContent = "Couldn't load your booking. Please return to the booking form and try again.";
}

if (booking && booking.preferences && booking.date && booking.duration) {
  const price = booking.duration === "Half day" ? "1,000" : "3,000";
  const date = new Date(`${booking.date}T12:00:00`).toLocaleDateString();

  document.querySelector("#full-name").value = booking.name || "";
  document.querySelector("#email").value = booking.email || "";
  document.querySelector("#summary-duration").textContent = booking.duration;
  document.querySelector("#summary-date-time").textContent = `${date} · ${booking["start-time"]}`;
  document.querySelector("#summary-amount").textContent = price;
  checkoutSummary.hidden = false;
} else {
  accountForm.hidden = true;
  bookingRequired.hidden = false;
}

accountForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  if (!accountForm.reportValidity()) return;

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
      adultConfirmed: booking["adult-confirmation"] === "on"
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
      throw new Error(result.error || "Couldn't start card checkout. Please try again.");
    }

    const checkoutUrl = new URL(result.authorizationUrl);
    if (checkoutUrl.protocol !== "https:" || checkoutUrl.hostname !== "checkout.paystack.com") {
      throw new Error("The checkout service returned an unexpected payment address.");
    }

    sessionStorage.removeItem("passionlink-booking");
    window.location.assign(checkoutUrl.href);
  } catch (error) {
    console.error("Could not start Paystack checkout.", error);
    accountMessage.textContent = error.message || "Couldn't connect to card checkout. Please try again.";
    submitButton.disabled = false;
    submitButton.innerHTML = 'Create account &amp; continue to card payment <span aria-hidden="true">→</span>';
  }
});
