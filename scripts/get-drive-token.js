// One-time helper to generate GOOGLE_DRIVE_REFRESH_TOKEN for your Google Drive folder
// Usage: set GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET in .env, then run: npm run drive:auth
require('dotenv').config();
const http = require('http');
const { google } = require('googleapis');

const clientId = process.env.GOOGLE_DRIVE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
    console.error('Set GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET in your .env file first.');
    process.exit(1);
}

const redirectUri = 'http://localhost:3333/oauth2callback';
const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/drive.file']
});

console.log('\n1. Open this URL in your browser and sign in with your Google Drive account:\n');
console.log(authUrl);
console.log('\n2. Waiting for Google callback on http://localhost:3333/oauth2callback ...\n');

const server = http.createServer(async (req, res) => {
    if (!req.url.startsWith('/oauth2callback')) return;
    const url = new URL(req.url, redirectUri);
    const code = url.searchParams.get('code');
    if (!code) {
        res.end('Authorization failed: no code returned.');
        return;
    }
    try {
        const { tokens } = await oauth2Client.getToken(code);
        console.log('=== COPY THIS INTO YOUR .env AND RENDER ENVIRONMENT ===');
        console.log(`GOOGLE_DRIVE_REFRESH_TOKEN=${tokens.refresh_token}`);
        console.log('======================================================\n');
        res.end('<h1>Google Drive Connected!</h1><p>Check your terminal for GOOGLE_DRIVE_REFRESH_TOKEN. You can close this tab.</p>');
    } catch (err) {
        console.error('Error exchanging code:', err);
        res.end('Failed to retrieve token. Check terminal output.');
    } finally {
        server.close();
    }
});

server.listen(3333);
