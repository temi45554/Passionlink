# PassionLink

PassionLink is a Node.js booking app. The server handles Paystack checkout, stores users/bookings/email queue data in Supabase, and serves the private admin page.

Base prices are $1,000 for half day and $3,000 for full day. The app converts them to NGN using Frankfurter's latest USD/NGN reference rate and locks each quote for 15 minutes. A foreign card issuer may apply a different conversion rate or fees.

The booking form accepts an optional special favour/request and includes it with the companion preferences for admin review. It does not change the booking price or guarantee that the request can be accommodated.

## Deploy to Render

1. In Supabase, run [`supabase/schema.sql`](./supabase/schema.sql) in the SQL Editor.
2. In Render, choose **New → Blueprint** and connect `temi45554/Passionlink`. Render reads [`render.yaml`](./render.yaml) and creates the web service.
3. Enter the requested values in the Render dashboard:
   - `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
   - `PAYSTACK_SECRET_KEY`
   - `BREVO_API_KEY` and `BREVO_SENDER_EMAIL`
   - `ADMIN_EMAIL` and a strong `ADMIN_PASSWORD` (at least 12 characters)
4. Wait for the first deployment, then open `https://passionlink.onrender.com`. The frontend uses same-origin requests, and this public URL is used for Paystack's callback.

On Render, leave `PORT` to the platform; the server binds to `0.0.0.0` automatically. For local development, the values in `.env.example` use `127.0.0.1` and port `3000`.

Keep all secret values in Render's environment settings. Never put the Supabase service-role key, Paystack secret, Brevo API key, or admin password in browser code or commit them to GitHub.

GitHub Pages can serve static files, but it cannot run this Node.js server or its APIs. Use the Render URL for booking, checkout, and admin features; the GitHub Pages URL is not the deployed application.

## Run locally

Use Node.js 22.13 or newer. Copy `.env.example` to `.env`, fill in the same service credentials, then run:

```powershell
npm start
```

The existing local SQLite file, if present, is not automatically imported into Supabase.

## Netlify frontend

The Node.js API must run on Render; Netlify only serves the static frontend. The [`netlify.toml`](./netlify.toml) configuration proxies `/api/*` requests from `https://passionlink.netlify.app` to Render, so pricing, checkout, and admin requests work without changing the frontend URLs. Keep `PUBLIC_FRONTEND_ORIGINS` set on Render to the exact Netlify site origin. If you use a different custom frontend domain, update that variable and the Netlify proxy destination as needed.

## Security

The app sends a restrictive Content Security Policy and standard security headers from both Netlify and Render. Admin login is rate-limited, admin cookies are `HttpOnly`, `SameSite=Strict`, and `Secure` on HTTPS, state-changing requests validate the trusted origin, and checkout amounts are derived and verified on the server. Keep service keys and the admin password only in Render's environment settings; use a long, unique admin password and rotate any credential that may have been exposed. These controls reduce common risks but cannot guarantee that a website is unhackable.
