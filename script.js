const bookingForm = document.querySelector("#booking-form");
const bookingMessage = document.querySelector("#form-message");
const dateInput = document.querySelector("#date");

function setMinimumDate() {
  const localToday = new Date();
  localToday.setMinutes(localToday.getMinutes() - localToday.getTimezoneOffset());
  dateInput.min = localToday.toISOString().split("T")[0];
}

setMinimumDate();

bookingForm.addEventListener("submit", (event) => {
  event.preventDefault();

  if (!bookingForm.reportValidity()) return;

  const booking = Object.fromEntries(new FormData(bookingForm));

  try {
    sessionStorage.setItem("passionlink-booking", JSON.stringify(booking));
    window.location.assign("passionlink.html");
  } catch (error) {
    console.error("Could not save the booking details for checkout.", error);
    bookingMessage.textContent = "Couldn't continue to account creation. Please allow session storage and try again.";
  }
});
