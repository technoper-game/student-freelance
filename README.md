# student-freelance (TechnoDev)

Under-18 student peer-to-peer freelance marketplace powered by **MongoDB Atlas** (cloud database) and **Google Drive** (private School ID storage), built with Node.js, Express, and Nodemailer.

## Cloud Architecture (Zero Ephemeral Disk Loss on Render Free Tier)

- **Database:** MongoDB Atlas (`MONGODB_URI` + `MONGODB_DB_NAME`) stores all users, projects, bids, workspace chats, and UTR payment audit logs permanently in the cloud.
- **School ID Storage:** Uploaded student School ID cards stream directly from memory (`multer.memoryStorage()`) into a private Google Drive folder (`GOOGLE_DRIVE_FOLDER_ID`) via OAuth2 (`googleapis`) and are streamed securely to the Admin Panel via `/api/admin/id-card/:userId`.
- **Under-18 Verification:** Developers must be strictly under 18 and complete Email Verification + Parent Email Approval + Manual Admin School ID Approval.

## Setup Instructions

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Configure MongoDB Atlas:**
   - Create a free M0 cluster on [MongoDB Atlas](https://www.mongodb.com/atlas), add `0.0.0.0/0` to Network Access (so Render can connect), and copy your connection string into `MONGODB_URI`.
3. **Configure Google Drive Storage:**
   - In Google Cloud Console, enable the **Google Drive API**, create an **OAuth 2.0 Client ID** (Desktop or Web with redirect URI `http://localhost:3333/oauth2callback`), and create a private folder in Google Drive (copy its folder ID from the URL into `GOOGLE_DRIVE_FOLDER_ID`).
   - Run `npm run drive:auth` once locally to generate `GOOGLE_DRIVE_REFRESH_TOKEN`.
4. **Deploy on Render:**
   - Push to GitHub (`npm run publish:prod`) and set all variables from `.env.example` in your Render service's **Environment** tab.
