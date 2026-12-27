const bookingForm = document.querySelector("#booking-form");
const bookingMessage = document.querySelector("#form-message");
const dateInput = document.querySelector("#date");
const pricingNote = document.querySelector("#pricing-note");
const submitButton = bookingForm.querySelector('button[type="submit"]');

let pricingQuote = null;

function setMinimumDate() {
  const localToday = new Date();
  localToday.setMinutes(localToday.getMinutes() - localToday.getTimezoneOffset());
  dateInput.min = localToday.toISOString().split("T")[0];
}

setMinimumDate();

async function loadPricing() {
  submitButton.disabled = true;
  try {
    const response = await fetch("/api/pricing", { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Live pricing is unavailable.");

    pricingQuote = result;
    for (const [duration, price] of Object.entries(result.prices)) {
      document.querySelector(`[data-duration-price="${duration}"]`).textContent =
        `${price.display} (from ${price.usdDisplay})`;
    }
    pricingNote.textContent =
      `Frankfurter reference rate: $1 USD = ₦${result.rateDisplay} NGN (as of ${result.rateDate}).`;
    bookingMessage.textContent = "";
    submitButton.disabled = false;

    window.setTimeout(() => {
      if (pricingQuote?.quoteId !== result.quoteId || Date.now() < new Date(result.expiresAt).getTime()) return;
      pricingQuote = null;
      submitButton.disabled = true;
      pricingNote.textContent = "This price quote expired. Reload the page for the latest rate.";
      bookingMessage.textContent = "Reload the page to continue with an updated price.";
    }, Math.max(0, new Date(result.expiresAt).getTime() - Date.now()));
  } catch (error) {
    console.error("Could not load live pricing.", error);
    pricingNote.textContent = "Live NGN pricing is temporarily unavailable.";
    bookingMessage.textContent = "Please try again later; we can't accept a booking without a current price.";
  }
}

loadPricing();

bookingForm.addEventListener("submit", (event) => {
  event.preventDefault();

  if (!bookingForm.reportValidity()) return;
  if (!pricingQuote || Date.now() >= new Date(pricingQuote.expiresAt).getTime()) {
    submitButton.disabled = true;
    bookingMessage.textContent = "Your price quote expired. Reload this page to get the latest rate.";
    return;
  }

  const booking = Object.fromEntries(new FormData(bookingForm));
  const favourRequest = (booking["favour-request"] || "").trim();
  delete booking["favour-request"];
  booking.preferences = booking.preferences.trim();
  if (favourRequest) {
    const updatedPreferences = `${booking.preferences}\n\nFavour request: ${favourRequest}`;
    if (updatedPreferences.length > 1000) {
      bookingMessage.textContent = "Shorten the companion description or favour request so the total is under 1,000 characters.";
      return;
    }
    booking.preferences = updatedPreferences;
  }
  booking.pricingQuoteId = pricingQuote.quoteId;

  try {
    sessionStorage.setItem("passionlink-booking", JSON.stringify(booking));
    window.location.assign("passionlink.html");
  } catch (error) {
    console.error("Could not save the booking details for checkout.", error);
    bookingMessage.textContent = "Couldn't continue to account creation. Please allow session storage and try again.";
  }
});
