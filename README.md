# student-freelance (TechnoDev)

Under-18 student peer-to-peer freelance marketplace built with Node.js, Express, SQLite, and Nodemailer.

## Verification & Safety Architecture

- **Under-18 Developers Only:** Developers must be strictly under 18 years old. Adults (18+) may register as Buyers.
- **3-Layer Student Verification:** Every student developer must complete:
  1. Email verification link (`GMAIL_EMAIL` / `GMAIL_APP_PASSWORD`)
  2. Parent email approval link + parent UPI ID (`parent_upi_id`)
  3. School ID card upload (`private_uploads/`) reviewed and approved manually by the Admin
- **Escrow UPI Flow:** Buyers pay via a dynamically generated UPI QR code or one-tap `upi://pay` app link tagged with `TD-JOB-<id>` and submit their 12-digit UTR with automatic timestamps (`fundedAt` and `paidOutAt`).

## Local Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and set your environment variables:
   - `JWT_SECRET`: random string (32+ characters).
   - `APP_BASE_URL`: `http://localhost:3000` locally, or your public `https://...` URL in production.
   - `ADMIN_EMAIL` & `ADMIN_PASSWORD`: administrator account seeded at startup (password must be 12+ characters).
   - `ESCROW_UPI_ID`: verified UPI ID shown in buyer QR codes and `upi://pay` links.
   - `GMAIL_EMAIL` & `GMAIL_APP_PASSWORD`: Gmail account and App Password for student, parent, and password-reset emails.
3. Start the server:
   ```bash
   npm start
   ```

## Deploying & Publishing

- **One-Command GitHub Publish:** `npm run publish:prod`
- **Render Blueprint:** Includes `render.yaml` with a persistent disk at `/var/data` (`DATA_DIR=/var/data`) and `/api/health` readiness check.
- **Docker:** Includes a lightweight Node 20 `Dockerfile` with built-in `HEALTHCHECK`.
