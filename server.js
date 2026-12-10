require('dotenv').config();
const express = require('express');
const { MongoClient } = require('mongodb');
const { google } = require('googleapis');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const cors = require('cors');
const nodemailer = require('nodemailer');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must be set to a random string of at least 32 characters.');
}
const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
    throw new Error('MONGODB_URI must be set to your MongoDB Atlas connection string.');
}
if (process.env.NODE_ENV === 'production' && !process.env.APP_BASE_URL) {
    throw new Error('APP_BASE_URL must be set to the public HTTPS site URL in production.');
}
if (Boolean(process.env.ADMIN_EMAIL) !== Boolean(process.env.ADMIN_PASSWORD)) {
    throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD to create the administrator account.');
}

const BREVO_API_KEY = process.env.BREVO_API_KEY;
const BREVO_SENDER_EMAIL = (process.env.BREVO_SENDER_EMAIL || process.env.GMAIL_EMAIL || '').trim();
const BREVO_SENDER_NAME = (process.env.BREVO_SENDER_NAME || 'TechnoDev').trim();
const GMAIL_EMAIL = process.env.GMAIL_EMAIL;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;
const APP_BASE_URL = (process.env.APP_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const DB_NAME = process.env.MONGODB_DB_NAME || 'technodev_marketplace';

const transporter = GMAIL_EMAIL && GMAIL_APP_PASSWORD
    ? nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_EMAIL, pass: GMAIL_APP_PASSWORD } })
    : null;

const isEmailConfigured = Boolean((BREVO_API_KEY && BREVO_SENDER_EMAIL) || transporter);

async function sendEmail(message) {
    if (BREVO_API_KEY && BREVO_SENDER_EMAIL) {
        const res = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'accept': 'application/json',
                'api-key': BREVO_API_KEY,
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                sender: { name: BREVO_SENDER_NAME, email: BREVO_SENDER_EMAIL },
                to: [{ email: message.to }],
                subject: message.subject,
                htmlContent: message.html
            })
        });
        if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            throw new Error(`Brevo API error (${res.status}): ${errBody}`);
        }
        return res.json();
    }
    if (!transporter) throw new Error('Email is not configured. Set BREVO_API_KEY (and BREVO_SENDER_EMAIL) or GMAIL_EMAIL/GMAIL_APP_PASSWORD.');
    return transporter.sendMail({ from: GMAIL_EMAIL, ...message });
}

// --- GOOGLE DRIVE STORAGE SETUP ---
const GOOGLE_DRIVE_CLIENT_ID = process.env.GOOGLE_DRIVE_CLIENT_ID;
const GOOGLE_DRIVE_CLIENT_SECRET = process.env.GOOGLE_DRIVE_CLIENT_SECRET;
const GOOGLE_DRIVE_REFRESH_TOKEN = process.env.GOOGLE_DRIVE_REFRESH_TOKEN;
const GOOGLE_DRIVE_FOLDER_ID = process.env.GOOGLE_DRIVE_FOLDER_ID || null;

let driveClient = null;
if (GOOGLE_DRIVE_CLIENT_ID && GOOGLE_DRIVE_CLIENT_SECRET && GOOGLE_DRIVE_REFRESH_TOKEN) {
    const oauth2Client = new google.auth.OAuth2(
        GOOGLE_DRIVE_CLIENT_ID,
        GOOGLE_DRIVE_CLIENT_SECRET,
        'http://localhost:3333/oauth2callback'
    );
    oauth2Client.setCredentials({ refresh_token: GOOGLE_DRIVE_REFRESH_TOKEN });
    driveClient = google.drive({ version: 'v3', auth: oauth2Client });
}

const localFallbackUploadDir = path.join(__dirname, 'private_uploads');
const legacyUploadDir = path.join(__dirname, 'public', 'uploads');

async function storeUploadedImage(file) {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    const safeName = `${crypto.randomBytes(16).toString('hex')}${ext}`;

    if (driveClient) {
        const fileMetadata = {
            name: safeName,
            ...(GOOGLE_DRIVE_FOLDER_ID ? { parents: [GOOGLE_DRIVE_FOLDER_ID] } : {})
        };
        const media = {
            mimeType: file.mimetype,
            body: Readable.from(file.buffer)
        };
        const created = await driveClient.files.create({
            requestBody: fileMetadata,
            media,
            fields: 'id'
        });
        return `gdrive:${created.data.id}`;
    }

    if (process.env.NODE_ENV === 'production') {
        throw new Error('Google Drive storage is not configured. Set GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, and GOOGLE_DRIVE_REFRESH_TOKEN.');
    }

    if (!fs.existsSync(localFallbackUploadDir)) fs.mkdirSync(localFallbackUploadDir, { recursive: true });
    fs.writeFileSync(path.join(localFallbackUploadDir, safeName), file.buffer);
    return safeName;
}

async function removeStoredFile(storedRef) {
    if (!storedRef) return;
    if (storedRef.startsWith('gdrive:')) {
        const fileId = storedRef.slice('gdrive:'.length);
        if (driveClient && /^[a-zA-Z0-9_-]+$/.test(fileId)) {
            await driveClient.files.delete({ fileId }).catch(() => {});
        }
        return;
    }
    const filename = path.basename(storedRef);
    if (!/^[a-f0-9]{32}\.(?:jpg|jpeg|png|webp)$/i.test(filename)) return;
    for (const dir of [localFallbackUploadDir, legacyUploadDir]) {
        const fullPath = path.join(dir, filename);
        if (fs.existsSync(fullPath)) {
            fs.unlink(fullPath, () => {});
        }
    }
}

async function streamStoredImage(storedRef, res, next) {
    if (!storedRef) return res.status(404).send('Image not found.');
    if (storedRef.startsWith('gdrive:')) {
        if (!driveClient) return res.status(503).send('Google Drive credentials are not configured on this server.');
        const fileId = storedRef.slice('gdrive:'.length);
        if (!/^[a-zA-Z0-9_-]+$/.test(fileId)) return res.status(400).send('Invalid Drive file ID.');

        const meta = await driveClient.files.get({ fileId, fields: 'mimeType,name' });
        const streamRes = await driveClient.files.get({ fileId, alt: 'media' }, { responseType: 'stream' });
        res.setHeader('Content-Type', meta.data.mimeType || 'image/jpeg');
        res.setHeader('Cache-Control', 'private, max-age=300');
        streamRes.data.on('error', (err) => next(err));
        return streamRes.data.pipe(res);
    }

    const filename = path.basename(storedRef);
    if (!/^[a-f0-9]{32}\.(?:jpg|jpeg|png|webp)$/i.test(filename)) {
        return res.status(400).send('Invalid file reference.');
    }
    for (const dir of [localFallbackUploadDir, legacyUploadDir]) {
        const fullPath = path.join(dir, filename);
        if (fs.existsSync(fullPath)) {
            return res.sendFile(fullPath);
        }
    }
    return res.status(404).send('Image file missing.');
}

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// Health probe
app.get('/api/health', async (req, res) => {
    let dbConnected = false;
    try {
        if (db) {
            await db.command({ ping: 1 });
            dbConnected = true;
        }
    } catch {
        dbConnected = false;
    }
    res.status(dbConnected ? 200 : 503).json({
        status: dbConnected ? 'ok' : 'degraded',
        uptime: Math.round(process.uptime()),
        environment: process.env.NODE_ENV || 'development',
        database: dbConnected ? 'mongodb_connected' : 'disconnected',
        driveConfigured: Boolean(driveClient),
        emailConfigured: isEmailConfigured,
        emailProvider: (BREVO_API_KEY && BREVO_SENDER_EMAIL) ? 'brevo_api' : (transporter ? 'gmail_smtp' : 'none')
    });
});

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
            return cb(new Error('Only JPEG, PNG, and WebP images are accepted.'));
        }
        cb(null, true);
    }
});

// --- MONGODB ATLAS SETUP ---
const mongoClient = new MongoClient(MONGODB_URI);
let db;
let usersCol;
let jobsCol;
let bidsCol;
let reportsCol;
let messagesCol;
let feedbacksCol;
let followsCol;
let announcementsCol;
let countersCol;

async function nextSequence(name) {
    const res = await countersCol.findOneAndUpdate(
        { _id: name },
        { $inc: { seq: 1 } },
        { upsert: true, returnDocument: 'after' }
    );
    return res.seq;
}

function parseIntId(raw) {
    const num = Number(raw);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
}

const JOB_CATEGORIES = [
    'Web Development',
    'Mobile App',
    'Discord / Telegram Bot',
    'UI/UX & Graphic Design',
    'Video Editing & 3D',
    'Python / Automation',
    'Game Development',
    'Other'
];

async function initializeDatabase() {
    await mongoClient.connect();
    db = mongoClient.db(DB_NAME);
    usersCol = db.collection('users');
    jobsCol = db.collection('jobs');
    bidsCol = db.collection('bids');
    reportsCol = db.collection('reports');
    messagesCol = db.collection('messages');
    feedbacksCol = db.collection('feedbacks');
    followsCol = db.collection('follows');
    announcementsCol = db.collection('announcements');
    countersCol = db.collection('counters');

    await usersCol.dropIndex('email_1').catch(() => {});
    await usersCol.dropIndex('phone_1').catch(() => {});

    await Promise.all([
        usersCol.createIndex({ id: 1 }, { unique: true }),
        usersCol.createIndex({ email: 1, role: 1 }, { unique: true }),
        usersCol.createIndex({ phone: 1, role: 1 }, { unique: true }),
        usersCol.createIndex({ verificationToken: 1 }, { sparse: true }),
        usersCol.createIndex({ parentApprovalToken: 1 }, { sparse: true }),
        usersCol.createIndex({ resetToken: 1 }, { sparse: true }),
        jobsCol.createIndex({ id: 1 }, { unique: true }),
        jobsCol.createIndex({ status: 1 }),
        jobsCol.createIndex({ category: 1 }),
        jobsCol.createIndex({ buyerId: 1 }),
        jobsCol.createIndex({ developerId: 1 }),
        bidsCol.createIndex({ id: 1 }, { unique: true }),
        bidsCol.createIndex({ jobId: 1, developerId: 1 }, { unique: true }),
        messagesCol.createIndex({ id: 1 }, { unique: true }),
        messagesCol.createIndex({ jobId: 1, createdAt: 1 }),
        reportsCol.createIndex({ id: 1 }, { unique: true }),
        feedbacksCol.createIndex({ id: 1 }, { unique: true }),
        announcementsCol.createIndex({ id: 1 }, { unique: true }),
        followsCol.createIndex({ followerId: 1, followingId: 1 }, { unique: true })
    ]);

    await usersCol.deleteOne({ email: 'admin@system.com', name: 'System Admin' });
    if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
        if (process.env.ADMIN_PASSWORD.length < 12) {
            throw new Error('ADMIN_PASSWORD must be at least 12 characters.');
        }
        const adminEmail = process.env.ADMIN_EMAIL.trim().toLowerCase();
        const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
        const existingAdmin = await usersCol.findOne({ email: adminEmail, role: 'admin' });
        if (existingAdmin) {
            await usersCol.updateOne(
                { id: existingAdmin.id },
                { $set: { password: hash, isAdmin: 1, isVerified: 1, isEmailVerified: 1, isPhoneVerified: 1, isAdminApproved: 1 } }
            );
        } else {
            const adminId = await nextSequence('users');
            await usersCol.insertOne({
                id: adminId,
                email: adminEmail,
                phone: `000000000${adminId}`.slice(-10),
                password: hash,
                name: 'System Admin',
                role: 'admin',
                isAdmin: 1,
                isVerified: 1,
                isEmailVerified: 1,
                isPhoneVerified: 1,
                isAdminApproved: 1,
                isRejected: 0,
                createdAt: new Date().toISOString()
            });
        }
    }
}

const authenticate = (req, res, next) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.sendStatus(401);
    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.sendStatus(403);
        req.user = user;
        next();
    });
};
const requireAdmin = (req, res, next) => req.user?.isAdmin ? next() : res.status(403).json({ error: 'Admin required' });

function calculateAge(dobString) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dobString || '')) return null;
    const birthDate = new Date(`${dobString}T00:00:00Z`);
    if (Number.isNaN(birthDate.getTime()) || birthDate.toISOString().slice(0, 10) !== dobString) return null;
    const today = new Date();
    let age = today.getUTCFullYear() - birthDate.getUTCFullYear();
    const monthDifference = today.getUTCMonth() - birthDate.getUTCMonth();
    if (monthDifference < 0 || (monthDifference === 0 && today.getUTCDate() < birthDate.getUTCDate())) age--;
    return age;
}

function isValidUpi(value) {
    return /^[a-zA-Z0-9._-]{2,100}@[a-zA-Z][a-zA-Z0-9]{1,30}$/.test(value || '');
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
}

function requiresMinorVerification(role, age) {
    return role === 'developer' || (role === 'buyer' && age !== null && age < 18);
}

// --- AUTH & REGISTRATION ROUTE ---
app.post('/api/register', upload.single('idCard'), async (req, res, next) => {
    let storedIdRef = null;
    try {
        const { name, email, phone, password, role, dob, schoolName, gradeOrYear, parent_name, parent_email, parent_upi_id } = req.body;
        const age = calculateAge(dob);
        if (!name?.trim() || !email?.trim() || !phone || !password || !['buyer', 'developer'].includes(role)) {
            return res.status(400).json({ error: 'Name, email, phone, password, and a valid account type are required.' });
        }
        if (!/^[0-9]{10}$/.test(phone)) {
            return res.status(400).json({ error: 'Enter a valid 10-digit contact/WhatsApp number.' });
        }
        if (password.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters.' });
        }
        if (age === null || age < 0) {
            return res.status(400).json({ error: 'Enter a valid date of birth.' });
        }
        if (role === 'developer' && age >= 18) {
            return res.status(400).json({ error: 'TechnoDev developers must be under 18 years old. Users 18+ can register as a Buyer.' });
        }

        const isMinorAccount = requiresMinorVerification(role, age);
        const isDev = role === 'developer';

        if (isMinorAccount) {
            if (!schoolName?.trim() || !gradeOrYear?.trim()) {
                return res.status(400).json({ error: 'School name and class/grade are required for under-18 accounts.' });
            }
            if (!req.file) {
                return res.status(400).json({ error: 'Upload your School ID card for admin verification.' });
            }
            if (!parent_name?.trim() || !parent_email?.trim()) {
                return res.status(400).json({ error: 'Parent name and parent email are required for under-18 accounts.' });
            }
            if (isDev && !isValidUpi(parent_upi_id)) {
                return res.status(400).json({ error: 'A valid parent payout UPI ID is required for student developers.' });
            }
            if (parent_upi_id?.trim() && !isValidUpi(parent_upi_id)) {
                return res.status(400).json({ error: 'Enter a valid UPI ID or leave it blank.' });
            }
            if (parent_email.trim().toLowerCase() === email.trim().toLowerCase()) {
                return res.status(400).json({ error: 'Student email and parent email cannot be the same. Please enter a different parent email address.' });
            }
        }
        if (!isEmailConfigured) {
            return res.status(503).json({ error: 'Email verification is unavailable. Please try again later.' });
        }

        const normalizedEmail = email.trim().toLowerCase();
        const existingSameRole = await usersCol.findOne({
            role,
            $or: [{ email: normalizedEmail }, { phone }]
        });
        if (existingSameRole) {
            return res.status(400).json({
                error: `A ${role === 'developer' ? 'Student Developer' : 'Buyer'} account already exists with this email or phone number. You can still use this email for a ${role === 'developer' ? 'Buyer' : 'Student Developer'} account or log in.`
            });
        }

        if (req.file) {
            storedIdRef = await storeUploadedImage(req.file);
        }

        const hash = await bcrypt.hash(password, 12);
        const verificationToken = crypto.randomBytes(32).toString('hex');
        const parentApprovalToken = isMinorAccount ? crypto.randomBytes(32).toString('hex') : null;
        const parentApprovalTokenExpiry = isMinorAccount ? Date.now() + 7 * 24 * 60 * 60 * 1000 : null;
        const finalSchool = !isMinorAccount ? (schoolName?.trim() || 'Independent Client') : schoolName.trim();
        const isVerified = isMinorAccount ? 0 : 1;
        const userId = await nextSequence('users');

        await usersCol.insertOne({
            id: userId,
            name: name.trim(),
            email: normalizedEmail,
            phone,
            password: hash,
            role,
            dob,
            schoolName: finalSchool,
            gradeOrYear: isMinorAccount ? gradeOrYear.trim() : null,
            idCardUrl: storedIdRef,
            profilePhotoUrl: null,
            bio: '',
            portfolioItems: [],
            notifyChatEmail: true,
            notifyAnnouncementEmail: true,
            upiId: null,
            walletBalance: 0,
            isEmailVerified: 0,
            verificationToken,
            isPhoneVerified: 1,
            resetToken: null,
            resetTokenExpiry: null,
            isVerified,
            isReverify: 0,
            isRejected: 0,
            isAdmin: 0,
            isAdminApproved: isMinorAccount ? 0 : 1,
            parent_name: isMinorAccount ? parent_name.trim() : null,
            parent_email: isMinorAccount ? parent_email.trim().toLowerCase() : null,
            parent_phone: null,
            parent_upi_id: isMinorAccount && parent_upi_id?.trim() ? parent_upi_id.trim() : null,
            parent_verification_status: isMinorAccount ? 'PENDING' : 'NOT_REQUIRED',
            is_parent_verified: isMinorAccount ? 0 : 1,
            parentApprovalToken,
            parentApprovalTokenExpiry,
            createdAt: new Date().toISOString()
        });

        try {
            const roleLabel = isDev ? 'Student Developer' : 'Buyer';
            const emailVerificationUrl = `${APP_BASE_URL}/api/verify-email/${verificationToken}`;
            await sendEmail({
                to: normalizedEmail,
                subject: `Verify Your TechnoDev ${roleLabel} Account`,
                html: `<h3>Welcome to TechnoDev!</h3><p>Click <a href="${emailVerificationUrl}">here</a> to verify your email address for your <b>${roleLabel}</b> account.</p>`
            });
            if (parentApprovalToken) {
                const approvalUrl = `${APP_BASE_URL}/api/parent-approve/${parentApprovalToken}`;
                const payoutClause = isDev
                    ? ` All project payouts will be sent strictly to the parent UPI ID (<b>${escapeHtml(parent_upi_id.trim())}</b>) provided during registration.`
                    : ' Please review and approve their account so they can post and fund projects safely.';
                await sendEmail({
                    to: parent_email.trim(),
                    subject: `Approve Your Child's TechnoDev ${roleLabel} Account`,
                    html: `<p>${escapeHtml(name)} has registered an under-18 <b>${roleLabel}</b> account on TechnoDev.</p><p><a href="${approvalUrl}">Review and approve the account</a>.${payoutClause}</p>`
                });
            }
        } catch (error) {
            await usersCol.deleteOne({ id: userId });
            if (storedIdRef) await removeStoredFile(storedIdRef);
            console.error('Registration verification delivery failed:', error);
            return res.status(503).json({ error: 'Could not deliver verification emails. Please try again later.' });
        }

        res.json({
            success: true,
            requiresMinorVerification: isMinorAccount,
            role,
            message: isMinorAccount
                ? `Account created! Verify your email, ask your parent (${parent_email.trim()}) to approve via email, and wait for admin School ID approval.`
                : 'Account created! Check your email to verify your account before logging in.'
        });
    } catch (error) {
        if (storedIdRef) await removeStoredFile(storedIdRef);
        if (error.code === 11000) return res.status(400).json({ error: 'An account for this role already exists with this email or phone number.' });
        next(error);
    }
});

app.get('/api/parent-approve/:token', (req, res) => {
    if (!/^[a-f0-9]{64}$/.test(req.params.token)) return res.status(400).send('Invalid or expired approval link.');
    res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Parent Approval - TechnoDev</title><body style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:20px;"><h1>Parent Approval</h1><p>Confirm that you approve your child's under-18 account on TechnoDev.</p><form method="post" action="/api/parent-approve"><input type="hidden" name="token" value="${escapeHtml(req.params.token)}"><button type="submit" style="padding:12px 20px;background:#2563eb;color:#fff;border:none;border-radius:8px;font-weight:bold;cursor:pointer;">Approve Account</button></form></body></html>`);
});

app.post('/api/parent-approve', async (req, res, next) => {
    try {
        const user = await usersCol.findOne({
            parentApprovalToken: req.body.token,
            parentApprovalTokenExpiry: { $gt: Date.now() },
            parent_email: { $ne: null }
        });
        if (!user) return res.status(400).send('Invalid or expired approval link.');

        const isVerified = user.isEmailVerified === 1 && user.isAdminApproved === 1 ? 1 : 0;
        await usersCol.updateOne(
            { id: user.id },
            {
                $set: {
                    parent_verification_status: 'APPROVED',
                    is_parent_verified: 1,
                    parentApprovalToken: null,
                    parentApprovalTokenExpiry: null,
                    isVerified
                }
            }
        );
        res.send('<h1>Parent Approval Recorded</h1><p>Thank you. Once the student verifies their email and an admin approves their School ID, the account is ready to use.</p>');
    } catch (error) {
        next(error);
    }
});

app.get('/api/verify-email/:token', async (req, res, next) => {
    try {
        const user = await usersCol.findOne({ verificationToken: req.params.token });
        if (!user) return res.status(400).send('Invalid or expired verification link.');

        const isMinor = requiresMinorVerification(user.role, calculateAge(user.dob));
        const isVerified = (!isMinor || (user.is_parent_verified === 1 && user.isAdminApproved === 1))
            ? 1
            : user.isVerified;
        await usersCol.updateOne(
            { id: user.id },
            { $set: { isEmailVerified: 1, verificationToken: null, isVerified } }
        );
        res.send('<h1>Email Verified</h1><p>Your email is verified. You can now return to TechnoDev and log in.</p>');
    } catch (error) {
        next(error);
    }
});

app.post('/api/login', async (req, res, next) => {
    try {
        const email = req.body.email?.trim().toLowerCase();
        const password = req.body.password || '';
        const preferredRole = req.body.role;
        if (!email || !password) return res.status(400).json({ error: 'Invalid credentials.' });

        const matchingUsers = await usersCol.find({ email }).toArray();
        const validAccounts = [];
        for (const candidate of matchingUsers) {
            if (await bcrypt.compare(password, candidate.password)) {
                validAccounts.push(candidate);
            }
        }
        if (!validAccounts.length) {
            return res.status(400).json({ error: 'Invalid credentials.' });
        }

        let user = validAccounts[0];
        if (validAccounts.length > 1) {
            if (preferredRole && ['developer', 'buyer', 'admin'].includes(preferredRole)) {
                const chosen = validAccounts.find((u) => u.role === preferredRole);
                if (chosen) user = chosen;
            } else {
                return res.status(409).json({
                    error: 'choose_role',
                    roles: validAccounts.map((u) => u.role)
                });
            }
        }

        if (!user.isEmailVerified) return res.status(403).json({ error: 'needs_email' });
        res.json({ token: jwt.sign({ id: user.id, role: user.role, isAdmin: user.isAdmin, isVerified: user.isVerified }, JWT_SECRET, { expiresIn: '7d' }) });
    } catch (error) {
        next(error);
    }
});

app.post('/api/forgot-password', async (req, res, next) => {
    try {
        if (!req.body.email || !isEmailConfigured) {
            return res.status(503).json({ error: 'Password recovery is temporarily unavailable.' });
        }
        const resetToken = crypto.randomBytes(32).toString('hex');
        const targetEmail = req.body.email.trim().toLowerCase();
        const result = await usersCol.updateMany(
            { email: targetEmail },
            { $set: { resetToken, resetTokenExpiry: Date.now() + 3600000 } }
        );
        if (result.modifiedCount) {
            try {
                await sendEmail({
                    to: targetEmail,
                    subject: 'Reset Your Password',
                    html: `<p>A password reset was requested for your TechnoDev account(s).</p><p><a href="${APP_BASE_URL}/?resetToken=${resetToken}">Reset your password</a>. This link expires in one hour.</p>`
                });
            } catch (error) {
                await usersCol.updateMany({ resetToken }, { $set: { resetToken: null, resetTokenExpiry: null } });
                throw error;
            }
        }
        res.json({ success: true });
    } catch (error) {
        console.error('Password recovery delivery failed:', error);
        next(error);
    }
});

app.post('/api/reset-password', async (req, res, next) => {
    try {
        if (!/^[a-f0-9]{64}$/.test(req.body.token || '') || (req.body.newPassword || '').length < 8) {
            return res.status(400).json({ error: 'Use a valid reset link and a password of at least 8 characters.' });
        }
        const hash = await bcrypt.hash(req.body.newPassword, 12);
        const result = await usersCol.updateMany(
            { resetToken: req.body.token, resetTokenExpiry: { $gt: Date.now() } },
            { $set: { password: hash, resetToken: null, resetTokenExpiry: null } }
        );
        if (!result.modifiedCount) return res.status(400).json({ error: 'Invalid or expired reset link.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// --- PROFILE PHOTO, PORTFOLIO, BIO & PREFERENCES ---
app.post('/api/profile/photo', authenticate, upload.single('photo'), async (req, res, next) => {
    let uploadedRef = null;
    try {
        if (!req.file) return res.status(400).json({ error: 'Choose a JPEG, PNG, or WebP profile photo.' });
        const user = await usersCol.findOne({ id: req.user.id });
        if (!user) return res.status(404).json({ error: 'User not found.' });

        uploadedRef = await storeUploadedImage(req.file);
        const oldPhoto = user.profilePhotoUrl;
        await usersCol.updateOne({ id: req.user.id }, { $set: { profilePhotoUrl: uploadedRef } });
        if (oldPhoto && oldPhoto !== uploadedRef) {
            await removeStoredFile(oldPhoto);
        }
        res.json({ success: true, hasProfilePhoto: true });
    } catch (error) {
        if (uploadedRef) await removeStoredFile(uploadedRef);
        next(error);
    }
});

app.delete('/api/profile/photo', authenticate, async (req, res, next) => {
    try {
        const user = await usersCol.findOne({ id: req.user.id });
        if (user?.profilePhotoUrl) {
            await removeStoredFile(user.profilePhotoUrl);
            await usersCol.updateOne({ id: req.user.id }, { $set: { profilePhotoUrl: null } });
        }
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/users/:id/photo', authenticate, async (req, res, next) => {
    try {
        const userId = parseIntId(req.params.id);
        const user = userId ? await usersCol.findOne({ id: userId }, { projection: { profilePhotoUrl: 1 } }) : null;
        if (!user?.profilePhotoUrl) return res.status(404).send('No profile photo.');
        return streamStoredImage(user.profilePhotoUrl, res, next);
    } catch (error) {
        next(error);
    }
});

app.post('/api/profile/bio', authenticate, async (req, res, next) => {
    try {
        const bio = String(req.body.bio ?? '').trim();
        if (bio.length > 600) return res.status(400).json({ error: 'Bio must be 600 characters or fewer.' });
        await usersCol.updateOne({ id: req.user.id }, { $set: { bio } });
        res.json({ success: true, bio });
    } catch (error) {
        next(error);
    }
});

app.post('/api/profile/portfolio', authenticate, async (req, res, next) => {
    try {
        const title = String(req.body.title ?? '').trim();
        const description = String(req.body.description ?? '').trim();
        const rawUrl = String(req.body.url ?? '').trim();
        const techStack = String(req.body.techStack ?? '').trim();

        if (!title || title.length > 100) return res.status(400).json({ error: 'Project title is required (max 100 chars).' });
        if (description.length > 500) return res.status(400).json({ error: 'Description must be 500 characters or fewer.' });
        if (techStack.length > 120) return res.status(400).json({ error: 'Tech stack must be 120 characters or fewer.' });

        let cleanUrl = null;
        if (rawUrl) {
            let parsed;
            try {
                parsed = new URL(rawUrl);
            } catch {
                return res.status(400).json({ error: 'Enter a valid HTTPS project URL.' });
            }
            if (parsed.protocol !== 'https:') {
                return res.status(400).json({ error: 'Portfolio links must use HTTPS.' });
            }
            cleanUrl = parsed.href;
        }

        const user = await usersCol.findOne({ id: req.user.id }, { projection: { portfolioItems: 1 } });
        const currentItems = Array.isArray(user?.portfolioItems) ? user.portfolioItems : [];
        if (currentItems.length >= 12) {
            return res.status(400).json({ error: 'Maximum of 12 portfolio items allowed.' });
        }

        const item = {
            id: crypto.randomBytes(8).toString('hex'),
            title,
            description,
            url: cleanUrl,
            techStack,
            createdAt: new Date().toISOString()
        };
        await usersCol.updateOne({ id: req.user.id }, { $push: { portfolioItems: item } });
        res.json({ success: true, item });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/profile/portfolio/:itemId', authenticate, async (req, res, next) => {
    try {
        const itemId = String(req.params.itemId || '');
        if (!/^[a-f0-9]{16}$/.test(itemId)) return res.status(400).json({ error: 'Invalid portfolio item.' });
        await usersCol.updateOne({ id: req.user.id }, { $pull: { portfolioItems: { id: itemId } } });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.post('/api/profile/notifications', authenticate, async (req, res, next) => {
    try {
        const notifyChatEmail = Boolean(req.body.notifyChatEmail);
        const notifyAnnouncementEmail = Boolean(req.body.notifyAnnouncementEmail);
        await usersCol.updateOne(
            { id: req.user.id },
            { $set: { notifyChatEmail, notifyAnnouncementEmail } }
        );
        res.json({ success: true, notifyChatEmail, notifyAnnouncementEmail });
    } catch (error) {
        next(error);
    }
});

// Profile Editing & Data
app.post('/api/profile/edit', authenticate, upload.single('idCard'), async (req, res, next) => {
    let newlyUploadedRef = null;
    try {
        const { name, email, phone, dob, schoolName, gradeOrYear } = req.body;
        if (!name?.trim() || !email?.trim() || !/^[0-9]{10}$/.test(phone || '')) {
            return res.status(400).json({ error: 'Enter a name, valid email, and 10-digit contact number.' });
        }
        const user = await usersCol.findOne({ id: req.user.id });
        if (!user) return res.status(404).json({ error: 'User not found.' });
        if ((dob || null) !== (user.dob || null)) {
            return res.status(400).json({ error: 'Date of birth cannot be changed after registration.' });
        }

        const normalizedEmail = email.trim().toLowerCase();
        const emailChanged = normalizedEmail !== user.email;
        if (emailChanged && !isEmailConfigured) {
            return res.status(503).json({ error: 'Email verification is unavailable. Email was not changed.' });
        }

        const duplicate = await usersCol.findOne({
            id: { $ne: req.user.id },
            role: user.role,
            $or: [{ email: normalizedEmail }, { phone }]
        });
        if (duplicate) {
            return res.status(400).json({ error: `Another ${user.role} account already uses this email or phone number.` });
        }

        if (req.file) {
            newlyUploadedRef = await storeUploadedImage(req.file);
        }

        const isMinor = requiresMinorVerification(user.role, calculateAge(user.dob));
        const verificationToken = emailChanged ? crypto.randomBytes(32).toString('hex') : null;
        const oldIdCard = user.idCardUrl;
        const idCardUrl = newlyUploadedRef || user.idCardUrl;
        const needsReverify = isMinor && (schoolName !== user.schoolName || Boolean(newlyUploadedRef));
        const isVerified = needsReverify ? 0 : user.isVerified;
        const isAdminApproved = needsReverify ? 0 : user.isAdminApproved;

        await usersCol.updateOne(
            { id: req.user.id },
            {
                $set: {
                    name: name.trim(),
                    email: normalizedEmail,
                    phone,
                    schoolName: schoolName || null,
                    gradeOrYear: gradeOrYear || null,
                    idCardUrl,
                    isEmailVerified: emailChanged ? 0 : user.isEmailVerified,
                    verificationToken,
                    isVerified,
                    isAdminApproved,
                    isReverify: needsReverify ? 1 : 0,
                    isRejected: 0
                }
            }
        );

        if (newlyUploadedRef && oldIdCard && oldIdCard !== idCardUrl) {
            await removeStoredFile(oldIdCard);
        }
        if (emailChanged) {
            await sendEmail({
                to: normalizedEmail,
                subject: 'Verify Your Updated Email',
                html: `<p>Verify your updated TechnoDev email address: <a href="${APP_BASE_URL}/api/verify-email/${verificationToken}">Verify email</a>.</p>`
            });
        }
        res.json({ success: true, emailChanged, reverify: needsReverify });
    } catch (error) {
        if (newlyUploadedRef) await removeStoredFile(newlyUploadedRef);
        if (error.code === 11000) return res.status(400).json({ error: 'Email or phone number is already in use for this role.' });
        next(error);
    }
});

app.post('/api/profile/password', authenticate, async (req, res, next) => {
    try {
        const user = await usersCol.findOne({ id: req.user.id });
        if (!user || !(await bcrypt.compare(req.body.currentPassword || '', user.password))) {
            return res.status(400).json({ error: 'Incorrect current password.' });
        }
        if ((req.body.newPassword || '').length < 8) {
            return res.status(400).json({ error: 'New password must be at least 8 characters.' });
        }
        const hash = await bcrypt.hash(req.body.newPassword, 12);
        await usersCol.updateOne({ id: req.user.id }, { $set: { password: hash } });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.post('/api/profile/upi', authenticate, async (req, res, next) => {
    try {
        if (!isValidUpi(req.body.upiId)) return res.status(400).json({ error: 'Enter a valid UPI ID.' });
        const user = await usersCol.findOne({ id: req.user.id });
        if (!user) return res.status(404).json({ error: 'User not found.' });
        const age = calculateAge(user.dob);
        const cleanUpi = req.body.upiId.trim();
        const updateSet = { upiId: cleanUpi };
        if ((age !== null && age < 18) || user.role === 'developer') {
            updateSet.parent_upi_id = cleanUpi;
        }
        await usersCol.updateOne({ id: req.user.id }, { $set: updateSet });

        if (user.parent_email && isEmailConfigured) {
            await sendEmail({
                to: user.parent_email,
                subject: 'Alert: Parent Payout UPI ID Updated on TechnoDev',
                html: `<p>The parent payout UPI ID for <b>${escapeHtml(user.name)}'s</b> student account has been updated to <b>${escapeHtml(cleanUpi)}</b>.</p><p>If you did not authorize this, please contact TechnoDev support immediately.</p>`
            });
        }
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/account', authenticate, async (req, res, next) => {
    try {
        const user = await usersCol.findOne({ id: req.user.id });
        const activeJob = await jobsCol.findOne({
            $or: [{ buyerId: req.user.id }, { developerId: req.user.id }],
            status: { $in: ['awaiting_payment', 'in_progress', 'in_review'] }
        });
        if (activeJob) {
            return res.status(400).json({ error: 'Complete or cancel active escrow projects before deleting your account.' });
        }

        const openBuyerJobs = await jobsCol.find({ buyerId: req.user.id, status: 'open' }).project({ id: 1 }).toArray();
        const openBuyerJobIds = openBuyerJobs.map((j) => j.id);
        const openAllJobs = await jobsCol.find({ status: 'open' }).project({ id: 1 }).toArray();
        const openAllJobIds = openAllJobs.map((j) => j.id);

        await bidsCol.deleteMany({ developerId: req.user.id, jobId: { $in: openAllJobIds } });
        if (openBuyerJobIds.length) {
            await bidsCol.deleteMany({ jobId: { $in: openBuyerJobIds } });
        }
        await jobsCol.deleteMany({ buyerId: req.user.id, status: 'open' });
        await followsCol.deleteMany({ $or: [{ followerId: req.user.id }, { followingId: req.user.id }] });
        await usersCol.deleteOne({ id: req.user.id });
        if (user?.idCardUrl) await removeStoredFile(user.idCardUrl);
        if (user?.profilePhotoUrl) await removeStoredFile(user.profilePhotoUrl);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/me', authenticate, async (req, res, next) => {
    try {
        const user = await usersCol.findOne(
            { id: req.user.id },
            { projection: { _id: 0, password: 0, verificationToken: 0, resetToken: 0, parentApprovalToken: 0 } }
        );
        if (!user) return res.status(404).json({ error: 'User not found.' });

        const completedJobs = await jobsCol.find({ developerId: req.user.id, status: 'completed' }).toArray();
        let totalEarned = 0;
        let pendingPayoutTotal = 0;
        let paidOutTotal = 0;
        for (const j of completedJobs) {
            const net = j.budget - Math.floor(j.budget * 0.1);
            totalEarned += net;
            if ((j.payoutRequested || 0) < 2) pendingPayoutTotal += net;
            if (j.payoutRequested === 2) paidOutTotal += net;
        }

        user.age = calculateAge(user.dob);
        user.requiresMinorVerification = requiresMinorVerification(user.role, user.age);
        user.upiId = user.upiId || user.parent_upi_id;
        user.hasProfilePhoto = Boolean(user.profilePhotoUrl);
        user.notifyChatEmail = user.notifyChatEmail !== false;
        user.notifyAnnouncementEmail = user.notifyAnnouncementEmail !== false;
        delete user.profilePhotoUrl;
        delete user.idCardUrl;

        res.json({
            ...user,
            escrowUpiId: process.env.ESCROW_UPI_ID || null,
            totalEarned,
            pendingPayoutTotal,
            paidOutTotal
        });
    } catch (error) {
        next(error);
    }
});

app.get('/api/my-transactions', authenticate, async (req, res, next) => {
    try {
        if (req.user.role === 'developer') {
            const rows = await jobsCol.find({ developerId: req.user.id, status: { $ne: 'open' } }).sort({ createdAt: -1 }).toArray();
            const buyerIds = [...new Set(rows.map((r) => r.buyerId).filter(Boolean))];
            const buyers = await usersCol.find({ id: { $in: buyerIds } }).toArray();
            const buyerMap = new Map(buyers.map((u) => [u.id, u.name]));

            return res.json(rows.map((r) => {
                const netAmount = r.budget - Math.floor(r.budget * 0.1);
                let payoutStatus = 'In Escrow / Work Active';
                if (r.status === 'completed') {
                    if (r.payoutRequested === 2) payoutStatus = `Paid (UTR: ${r.paidOutUtr})`;
                    else if (r.payoutRequested === 1) payoutStatus = 'Payout Requested';
                    else payoutStatus = 'Ready to Request Payout';
                }
                return {
                    id: r.id,
                    date: r.paidOutAt || r.fundedAt || r.createdAt,
                    fundedAt: r.fundedAt || null,
                    paidOutAt: r.paidOutAt || null,
                    title: r.title,
                    counterparty: buyerMap.get(r.buyerId) || 'Deleted User',
                    grossAmount: r.budget,
                    netAmount,
                    utr: r.paidOutUtr || '—',
                    status: payoutStatus
                };
            }));
        } else {
            const rows = await jobsCol.find({ buyerId: req.user.id, status: { $ne: 'open' } }).sort({ createdAt: -1 }).toArray();
            const devIds = [...new Set(rows.map((r) => r.developerId).filter(Boolean))];
            const devs = await usersCol.find({ id: { $in: devIds } }).toArray();
            const devMap = new Map(devs.map((u) => [u.id, u.name]));

            return res.json(rows.map((r) => {
                let fundStatus = 'Awaiting UTR Submission';
                if (r.fundingVerified) fundStatus = `Escrow Verified (${r.status.replace('_', ' ')})`;
                else if (r.fundedUtr) fundStatus = 'UTR Submitted (Pending Admin)';
                return {
                    id: r.id,
                    date: r.fundedAt || r.createdAt,
                    fundedAt: r.fundedAt || null,
                    paidOutAt: r.paidOutAt || null,
                    title: r.title,
                    counterparty: devMap.get(r.developerId) || 'Unassigned',
                    grossAmount: r.budget,
                    netAmount: r.budget,
                    utr: r.fundedUtr || '—',
                    status: fundStatus
                };
            }));
        }
    } catch (error) {
        next(error);
    }
});

app.get('/api/profile/:id', authenticate, async (req, res, next) => {
    try {
        const targetId = parseIntId(req.params.id);
        if (!targetId) return res.status(404).json({ error: 'User not found' });
        const user = await usersCol.findOne(
            { id: targetId },
            { projection: { _id: 0, id: 1, name: 1, schoolName: 1, gradeOrYear: 1, role: 1, bio: 1, portfolioItems: 1, profilePhotoUrl: 1 } }
        );
        if (!user) return res.status(404).json({ error: 'User not found' });

        const [reviews, followerDocs, followingDocs, isF] = await Promise.all([
            jobsCol.find({ developerId: targetId, status: 'completed' }).project({ _id: 0, title: 1, reviewScore: 1, reviewText: 1 }).toArray(),
            followsCol.find({ followingId: targetId }).toArray(),
            followsCol.find({ followerId: targetId }).toArray(),
            followsCol.findOne({ followerId: req.user.id, followingId: targetId })
        ]);

        const followerIds = followerDocs.map((f) => f.followerId);
        const followingIds = followingDocs.map((f) => f.followingId);
        const relatedIds = [...new Set([...followerIds, ...followingIds])];
        const relatedUsers = relatedIds.length
            ? await usersCol.find(
                { id: { $in: relatedIds } },
                { projection: { _id: 0, id: 1, name: 1, role: 1, schoolName: 1, profilePhotoUrl: 1 } }
            ).toArray()
            : [];
        const userMap = new Map(relatedUsers.map((u) => [u.id, {
            id: u.id,
            name: u.name,
            role: u.role,
            schoolName: u.schoolName || '',
            hasProfilePhoto: Boolean(u.profilePhotoUrl)
        }]));

        const followersList = followerIds.map((id) => userMap.get(id)).filter(Boolean);
        const followingList = followingIds.map((id) => userMap.get(id)).filter(Boolean);

        const avgRating = reviews.length > 0 ? (reviews.reduce((acc, r) => acc + (r.reviewScore || 0), 0) / reviews.length).toFixed(1) : 0;
        const hasProfilePhoto = Boolean(user.profilePhotoUrl);
        delete user.profilePhotoUrl;

        res.json({
            ...user,
            bio: user.bio || '',
            portfolioItems: Array.isArray(user.portfolioItems) ? user.portfolioItems : [],
            hasProfilePhoto,
            reviews,
            avgRating,
            followers: followersList.length,
            following: followingList.length,
            followersList,
            followingList,
            isFollowing: Boolean(isF)
        });
    } catch (error) {
        next(error);
    }
});

app.post('/api/follow/:id', authenticate, async (req, res, next) => {
    try {
        const targetId = parseIntId(req.params.id);
        if (!targetId || req.user.id === targetId) return res.json({ success: false });
        const existing = await followsCol.findOne({ followerId: req.user.id, followingId: targetId });
        if (existing) {
            await followsCol.deleteOne({ followerId: req.user.id, followingId: targetId });
            return res.json({ action: 'unfollowed' });
        }
        await followsCol.insertOne({ followerId: req.user.id, followingId: targetId });
        res.json({ action: 'followed' });
    } catch (error) {
        next(error);
    }
});

// --- STATISTICS & COMMUNITY ---
app.get('/api/stats', authenticate, async (req, res, next) => {
    try {
        if (req.user.role === 'developer') {
            const [completed, ongoing, proposals] = await Promise.all([
                jobsCol.find({ developerId: req.user.id, status: 'completed' }).toArray(),
                jobsCol.countDocuments({ developerId: req.user.id, status: { $in: ['awaiting_payment', 'in_progress', 'in_review'] } }),
                bidsCol.countDocuments({ developerId: req.user.id })
            ]);
            const earnings = completed.reduce((sum, j) => sum + (j.budget - Math.floor(j.budget * 0.1)), 0);
            return res.json({ earnings, ongoing, completedCount: completed.length, proposals });
        } else {
            const [posted, ongoing, completed] = await Promise.all([
                jobsCol.countDocuments({ buyerId: req.user.id }),
                jobsCol.countDocuments({ buyerId: req.user.id, status: { $in: ['open', 'awaiting_payment', 'in_progress', 'in_review'] } }),
                jobsCol.find({ buyerId: req.user.id, status: 'completed' }).toArray()
            ]);
            const moneyGiven = completed.reduce((sum, j) => sum + (j.budget || 0), 0);
            return res.json({ posted, ongoing, completedCount: completed.length, moneyGiven });
        }
    } catch (error) {
        next(error);
    }
});

app.get('/api/my-proposals', authenticate, async (req, res, next) => {
    try {
        const bids = await bidsCol.find({ developerId: req.user.id }).sort({ createdAt: -1 }).toArray();
        const jobIds = [...new Set(bids.map((b) => b.jobId))];
        const jobs = await jobsCol.find({ id: { $in: jobIds } }).toArray();
        const jobMap = new Map(jobs.map((j) => [j.id, j]));
        res.json(bids.map((b) => {
            const job = jobMap.get(b.jobId);
            return { ...b, jobTitle: job?.title || 'Deleted Project', jobStatus: job?.status || 'closed' };
        }));
    } catch (error) {
        next(error);
    }
});

app.get('/api/users-list', authenticate, async (req, res, next) => {
    try {
        const users = await usersCol.find(
            { role: { $ne: 'admin' }, isVerified: 1, id: { $ne: req.user.id } },
            { projection: { _id: 0, id: 1, name: 1, role: 1, schoolName: 1, bio: 1, profilePhotoUrl: 1 } }
        ).toArray();
        res.json(users.map((u) => {
            const hasProfilePhoto = Boolean(u.profilePhotoUrl);
            delete u.profilePhotoUrl;
            return { ...u, hasProfilePhoto };
        }));
    } catch (error) {
        next(error);
    }
});

// --- CORE JOB LOGIC ---
app.post('/api/jobs', authenticate, async (req, res, next) => {
    try {
        const title = req.body.title?.trim();
        const description = req.body.description?.trim();
        const budget = Number(req.body.budget);
        const category = JOB_CATEGORIES.includes(req.body.category) ? req.body.category : 'Web Development';
        const timeline = String(req.body.timeline ?? '').trim();
        const skillsRequired = String(req.body.skillsRequired ?? '').trim();
        const deliverables = String(req.body.deliverables ?? '').trim();

        if (req.user.role !== 'buyer') return res.status(403).json({ error: 'Only buyers can post projects.' });
        const buyer = await usersCol.findOne({ id: req.user.id, role: 'buyer' });
        if (!buyer?.isVerified) {
            return res.status(403).json({ error: 'Under-18 buyer accounts require parent email approval and admin School ID verification before posting projects.' });
        }
        if (!title || title.length > 120 || !description || description.length > 5000 || !Number.isSafeInteger(budget) || budget <= 0) {
            return res.status(400).json({ error: 'Enter a title, description, and positive whole-number budget.' });
        }
        if (timeline.length > 80 || skillsRequired.length > 200 || deliverables.length > 1000) {
            return res.status(400).json({ error: 'Project details exceed allowed length.' });
        }

        const jobId = await nextSequence('jobs');
        await jobsCol.insertOne({
            id: jobId,
            buyerId: req.user.id,
            developerId: null,
            title,
            category,
            timeline: timeline || 'Flexible',
            skillsRequired,
            deliverables,
            description,
            budget,
            status: 'open',
            deliverableUrl: null,
            revisionNote: null,
            reviewScore: null,
            reviewText: null,
            fundedUtr: null,
            fundedAt: null,
            fundingVerified: 0,
            paidOutUtr: null,
            paidOutAt: null,
            payoutRequested: 0,
            createdAt: new Date().toISOString()
        });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/jobs/:id', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        if (!jobId) return res.status(400).json({ error: 'Cannot delete this project.' });
        const result = await jobsCol.deleteOne({ id: jobId, buyerId: req.user.id, status: 'open' });
        if (!result.deletedCount) return res.status(400).json({ error: 'Cannot delete this project.' });
        await bidsCol.deleteMany({ jobId });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/my-jobs', authenticate, async (req, res, next) => {
    try {
        if (req.user.role === 'buyer') {
            const jobs = await jobsCol.find({ buyerId: req.user.id }).sort({ createdAt: -1 }).toArray();
            const jobIds = jobs.map((j) => j.id);
            const devIds = [...new Set(jobs.map((j) => j.developerId).filter(Boolean))];
            const [bidCounts, devs] = await Promise.all([
                bidsCol.aggregate([
                    { $match: { jobId: { $in: jobIds } } },
                    { $group: { _id: '$jobId', count: { $sum: 1 } } }
                ]).toArray(),
                devIds.length ? usersCol.find({ id: { $in: devIds } }).toArray() : []
            ]);
            const countMap = new Map(bidCounts.map((c) => [c._id, c.count]));
            const devMap = new Map(devs.map((u) => [u.id, u.name]));
            return res.json(jobs.map((j) => ({
                ...j,
                category: j.category || 'Web Development',
                bidCount: countMap.get(j.id) || 0,
                devName: devMap.get(j.developerId) || null
            })));
        } else {
            const jobs = await jobsCol.find({ developerId: req.user.id }).sort({ createdAt: -1 }).toArray();
            const buyerIds = [...new Set(jobs.map((j) => j.buyerId).filter(Boolean))];
            const buyers = await usersCol.find({ id: { $in: buyerIds } }).toArray();
            const buyerMap = new Map(buyers.map((u) => [u.id, u.name]));
            return res.json(jobs.map((j) => ({
                ...j,
                category: j.category || 'Web Development',
                buyerName: buyerMap.get(j.buyerId) || 'Deleted User'
            })));
        }
    } catch (error) {
        next(error);
    }
});

app.get('/api/jobs', authenticate, async (req, res, next) => {
    try {
        const jobs = await jobsCol.find({ status: 'open' }).sort({ createdAt: -1 }).toArray();
        const buyerIds = [...new Set(jobs.map((j) => j.buyerId).filter(Boolean))];
        const buyers = await usersCol.find({ id: { $in: buyerIds } }).toArray();
        const buyerMap = new Map(buyers.map((u) => [u.id, u]));
        res.json(jobs.map((j) => {
            const buyer = buyerMap.get(j.buyerId);
            return {
                ...j,
                category: j.category || 'Web Development',
                buyerName: buyer?.name || 'Client',
                buyerSchool: buyer?.schoolName || 'Independent Client'
            };
        }));
    } catch (error) {
        next(error);
    }
});

app.post('/api/bids', authenticate, async (req, res, next) => {
    try {
        if (req.user.role !== 'developer') return res.status(403).json({ error: 'Only developers can place bids.' });
        const amount = Number(req.body.amount);
        const jobId = parseIntId(req.body.jobId);
        const message = req.body.message?.trim();
        if (!jobId || !Number.isSafeInteger(amount) || amount <= 0 || !message || message.length > 2000) {
            return res.status(400).json({ error: 'Enter a positive whole-number bid and a message.' });
        }
        const developer = await usersCol.findOne({ id: req.user.id, role: 'developer' });
        const age = calculateAge(developer?.dob);
        if (age === null || age >= 18) return res.status(403).json({ error: 'Only verified under-18 student developers may place bids.' });
        if (!developer?.isVerified) return res.status(403).json({ error: 'Parent approval and admin School ID verification are required to bid.' });
        if (!developer.upiId && !developer.parent_upi_id) return res.status(400).json({ error: 'Add a parent payout UPI ID before bidding.' });

        const job = await jobsCol.findOne({ id: jobId });
        if (!job || job.status !== 'open' || job.buyerId === req.user.id) {
            return res.status(400).json({ error: 'This project is not accepting bids.' });
        }
        if (amount > job.budget) return res.status(400).json({ error: 'Bid cannot exceed the project budget.' });

        const existingBid = await bidsCol.findOne({ jobId, developerId: req.user.id });
        if (existingBid) {
            return res.status(400).json({ error: 'You have already submitted a bid for this project.' });
        }

        const bidId = await nextSequence('bids');
        await bidsCol.insertOne({
            id: bidId,
            jobId,
            developerId: req.user.id,
            amount,
            message,
            createdAt: new Date().toISOString()
        });
        res.json({ success: true });
    } catch (error) {
        if (error.code === 11000) return res.status(400).json({ error: 'You have already submitted a bid for this project.' });
        next(error);
    }
});

app.delete('/api/bids/:id', authenticate, async (req, res, next) => {
    try {
        if (req.user.role !== 'developer') return res.status(403).json({ error: 'Only developers can withdraw bids.' });
        const bidId = parseIntId(req.params.id);
        if (!bidId) return res.status(400).json({ error: 'Bid cannot be withdrawn.' });
        const bid = await bidsCol.findOne({ id: bidId, developerId: req.user.id });
        if (!bid) return res.status(400).json({ error: 'Bid cannot be withdrawn.' });
        const job = await jobsCol.findOne({ id: bid.jobId, status: 'open' });
        if (!job) return res.status(400).json({ error: 'Bid cannot be withdrawn.' });

        await bidsCol.deleteOne({ id: bidId });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/jobs/:id/bids', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        const job = jobId ? await jobsCol.findOne({ id: jobId }) : null;
        if (!job || job.buyerId !== req.user.id || req.user.role !== 'buyer') {
            return res.status(403).json({ error: 'Only the project buyer can view bids.' });
        }
        const bids = await bidsCol.find({ jobId }).sort({ createdAt: 1 }).toArray();
        const devIds = [...new Set(bids.map((b) => b.developerId))];
        const devs = await usersCol.find({ id: { $in: devIds } }).toArray();
        const devMap = new Map(devs.map((u) => [u.id, u]));
        res.json(bids.map((b) => {
            const dev = devMap.get(b.developerId);
            return { ...b, devName: dev?.name || 'Student Developer', devSchool: dev?.schoolName || '' };
        }));
    } catch (error) {
        next(error);
    }
});

app.post('/api/bids/:id/accept', authenticate, async (req, res, next) => {
    try {
        if (req.user.role !== 'buyer') return res.status(403).json({ error: 'Only buyers can accept bids.' });
        const buyer = await usersCol.findOne({ id: req.user.id, role: 'buyer' });
        if (!buyer?.isVerified) {
            return res.status(403).json({ error: 'Under-18 buyer accounts require parent approval and admin School ID verification before hiring.' });
        }
        const bidId = parseIntId(req.params.id);
        const bid = bidId ? await bidsCol.findOne({ id: bidId }) : null;
        if (!bid) return res.status(400).json({ error: 'This bid is no longer available.' });

        const result = await jobsCol.updateOne(
            { id: bid.jobId, buyerId: req.user.id, status: 'open' },
            { $set: { status: 'awaiting_payment', developerId: bid.developerId, budget: bid.amount } }
        );
        if (!result.modifiedCount) return res.status(409).json({ error: 'The project has already been awarded.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Buyer funds specific project via UTR (with duplicate-UTR protection)
app.post('/api/jobs/:id/fund-utr', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        const utr = String(req.body.utr || '').trim();
        if (!jobId || req.user.role !== 'buyer' || !/^[0-9]{12}$/.test(utr)) {
            return res.status(400).json({ error: 'Enter a valid 12-digit UTR.' });
        }
        const duplicateUtr = await jobsCol.findOne({ fundedUtr: utr, id: { $ne: jobId } });
        if (duplicateUtr) {
            return res.status(400).json({ error: 'This 12-digit UTR has already been submitted for another project.' });
        }

        const fundedAt = new Date().toISOString();
        const result = await jobsCol.updateOne(
            { id: jobId, buyerId: req.user.id, status: 'awaiting_payment', fundedUtr: null },
            { $set: { fundedUtr: utr, fundedAt } }
        );
        if (!result.modifiedCount) return res.status(400).json({ error: 'This project is not awaiting a funding confirmation.' });
        res.json({ success: true, message: 'UTR submitted for admin verification.', fundedAt });
    } catch (error) {
        next(error);
    }
});

// --- WORKSPACE, REVISION & COMPLETION ---
app.get('/api/jobs/:id/workspace', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        const job = jobId
            ? await jobsCol.findOne({ id: jobId, $or: [{ buyerId: req.user.id }, { developerId: req.user.id }] })
            : null;
        if (!job) return res.status(404).json({ error: 'Workspace not found or access denied.' });
        job.paymentRef = `TD-JOB-${job.id}`;

        const msgs = await messagesCol.find({ jobId: job.id }).sort({ createdAt: 1 }).toArray();
        const senderIds = [...new Set(msgs.map((m) => m.senderId))];
        const senders = await usersCol.find({ id: { $in: senderIds } }).toArray();
        const senderMap = new Map(senders.map((u) => [u.id, u.name]));
        const messages = msgs.map((m) => ({ ...m, senderName: senderMap.get(m.senderId) || 'Deleted User' }));
        res.json({ job, messages });
    } catch (error) {
        next(error);
    }
});

app.post('/api/jobs/:id/messages', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        const text = req.body.text?.trim();
        if (!text || text.length > 2000) return res.status(400).json({ error: 'Message must contain 1–2,000 characters.' });
        const job = jobId
            ? await jobsCol.findOne({ id: jobId, $or: [{ buyerId: req.user.id }, { developerId: req.user.id }] })
            : null;
        if (!job) return res.status(404).json({ error: 'Workspace not found or access denied.' });

        const msgId = await nextSequence('messages');
        const createdAt = new Date().toISOString();
        await messagesCol.insertOne({
            id: msgId,
            jobId,
            senderId: req.user.id,
            text,
            createdAt
        });

        // Notify recipient via email if enabled (throttled to 1 email per 10 mins per project/recipient)
        const recipientId = req.user.id === job.buyerId ? job.developerId : job.buyerId;
        if (recipientId && isEmailConfigured) {
            const [sender, recipient] = await Promise.all([
                usersCol.findOne({ id: req.user.id }, { projection: { name: 1 } }),
                usersCol.findOne({ id: recipientId }, { projection: { id: 1, name: 1, email: 1, notifyChatEmail: 1, lastChatEmailNotifiedAt: 1 } })
            ]);
            const wantsEmail = recipient && recipient.notifyChatEmail !== false && recipient.email;
            const lastSentMs = recipient?.lastChatEmailNotifiedAt ? new Date(recipient.lastChatEmailNotifiedAt).getTime() : 0;
            if (wantsEmail && (Date.now() - lastSentMs > 10 * 60 * 1000)) {
                await usersCol.updateOne({ id: recipient.id }, { $set: { lastChatEmailNotifiedAt: createdAt } });
                sendEmail({
                    to: recipient.email,
                    subject: `New Workspace Message on "${job.title}" - TechnoDev`,
                    html: `<p>Hi ${escapeHtml(recipient.name)},</p><p><b>${escapeHtml(sender?.name || 'Your project partner')}</b> sent a message in <b>${escapeHtml(job.title)}</b>:</p><blockquote style="border-left:3px solid #3b82f6;padding-left:12px;color:#334155;">${escapeHtml(text)}</blockquote><p><a href="${APP_BASE_URL}">Open TechnoDev Workspace to reply</a></p>`
                }).catch((err) => console.error('Chat email notification failed:', err));
            }
        }

        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.post('/api/jobs/:id/submit', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        let deliverable;
        try {
            deliverable = new URL(req.body.url);
        } catch {
            return res.status(400).json({ error: 'Enter a valid HTTPS delivery URL.' });
        }
        if (deliverable.protocol !== 'https:') return res.status(400).json({ error: 'Delivery URLs must use HTTPS.' });
        const result = await jobsCol.updateOne(
            { id: jobId, developerId: req.user.id, status: 'in_progress' },
            { $set: { status: 'in_review', deliverableUrl: deliverable.href, revisionNote: null } }
        );
        if (!result.modifiedCount) return res.status(400).json({ error: 'This project is not ready for delivery.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Buyer disapproves / requests revision so developer can rework and resubmit
app.post('/api/jobs/:id/request-revision', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        const note = String(req.body.note ?? '').trim();
        if (req.user.role !== 'buyer' || !jobId || !note || note.length > 2000) {
            return res.status(400).json({ error: 'Enter clear revision instructions (1–2,000 characters).' });
        }
        const job = await jobsCol.findOne({ id: jobId, buyerId: req.user.id, status: 'in_review' });
        if (!job) return res.status(400).json({ error: 'This project is not currently under review.' });

        await jobsCol.updateOne(
            { id: jobId },
            { $set: { status: 'in_progress', revisionNote: note } }
        );
        const msgId = await nextSequence('messages');
        await messagesCol.insertOne({
            id: msgId,
            jobId,
            senderId: req.user.id,
            text: `🔄 Revision Requested: ${note}`,
            createdAt: new Date().toISOString()
        });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Job Completed - Project-Based Accounting
app.post('/api/jobs/:id/complete', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        const score = Number(req.body.score);
        const review = req.body.review?.trim();
        if (req.user.role !== 'buyer' || !Number.isInteger(score) || score < 1 || score > 5 || !review || review.length > 2000) {
            return res.status(400).json({ error: 'Select a 1–5 star rating and enter a review.' });
        }
        const result = await jobsCol.updateOne(
            { id: jobId, buyerId: req.user.id, status: 'in_review', fundingVerified: 1 },
            { $set: { status: 'completed', reviewScore: score, reviewText: review, revisionNote: null } }
        );
        if (!result.modifiedCount) return res.status(400).json({ error: 'Only a funded project under review can be completed.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Developer specific project payout request
app.post('/api/jobs/:id/request-payout', authenticate, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        if (req.user.role !== 'developer') return res.status(403).json({ error: 'Only developers can request payouts.' });
        const result = await jobsCol.updateOne(
            { id: jobId, developerId: req.user.id, status: 'completed', fundingVerified: 1, payoutRequested: 0 },
            { $set: { payoutRequested: 1 } }
        );
        if (!result.modifiedCount) return res.status(400).json({ error: 'Payout is unavailable or has already been requested.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// --- ANNOUNCEMENTS (ADMIN PUBLISH + USER FEED + EMAIL BLAST) ---
app.get('/api/announcements', authenticate, async (req, res, next) => {
    try {
        const list = await announcementsCol.find().sort({ createdAt: -1 }).limit(30).toArray();
        res.json(list.map(({ _id, ...rest }) => rest));
    } catch (error) {
        next(error);
    }
});

app.post('/api/admin/announcements', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const title = String(req.body.title ?? '').trim();
        const message = String(req.body.message ?? '').trim();
        const sendEmailBlast = Boolean(req.body.sendEmailBlast);
        if (!title || title.length > 140 || !message || message.length > 3000) {
            return res.status(400).json({ error: 'Enter an announcement title and message.' });
        }

        const id = await nextSequence('announcements');
        const createdAt = new Date().toISOString();
        const announcement = { id, title, message, createdAt };
        await announcementsCol.insertOne(announcement);

        let emailedCount = 0;
        if (sendEmailBlast && isEmailConfigured) {
            const subscribers = await usersCol.find(
                { role: { $ne: 'admin' }, isEmailVerified: 1, notifyAnnouncementEmail: { $ne: false } },
                { projection: { email: 1, name: 1 } }
            ).toArray();
            const uniqueEmails = [...new Set(subscribers.map((u) => u.email).filter(Boolean))];
            for (const toEmail of uniqueEmails) {
                try {
                    await sendEmail({
                        to: toEmail,
                        subject: `📢 TechnoDev Announcement: ${title}`,
                        html: `<h2>${escapeHtml(title)}</h2><p style="white-space:pre-line;">${escapeHtml(message)}</p><hr><p style="font-size:12px;color:#64748b;">You received this because Announcement Email Notifications are enabled in your TechnoDev Settings. <a href="${APP_BASE_URL}">Open TechnoDev</a></p>`
                    });
                    emailedCount++;
                } catch (err) {
                    console.error(`Announcement email failed for ${toEmail}:`, err);
                }
            }
        }

        res.json({ success: true, announcement, emailedCount });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/admin/announcements/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const id = parseIntId(req.params.id);
        if (!id) return res.status(400).json({ error: 'Invalid announcement ID.' });
        await announcementsCol.deleteOne({ id });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// --- ADMIN, REPORTS & FEEDBACKS ---
app.post('/api/feedbacks', authenticate, async (req, res, next) => {
    try {
        const message = req.body.message?.trim();
        if (!message || message.length > 2000) return res.status(400).json({ error: 'Enter feedback between 1 and 2,000 characters.' });
        const fbId = await nextSequence('feedbacks');
        await feedbacksCol.insertOne({
            id: fbId,
            userId: req.user.id,
            type: req.body.type || 'General',
            message,
            createdAt: new Date().toISOString()
        });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.post('/api/report', authenticate, async (req, res, next) => {
    try {
        const reportedUserId = Number(req.body.reportedUserId);
        const reason = req.body.reason?.trim();
        if (!Number.isSafeInteger(reportedUserId) || reportedUserId === req.user.id || !reason || reason.length > 2000) {
            return res.status(400).json({ error: 'Provide a valid user and reason.' });
        }
        const repId = await nextSequence('reports');
        await reportsCol.insertOne({
            id: repId,
            reportedUserId,
            reporterId: req.user.id,
            reason,
            createdAt: new Date().toISOString()
        });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Protected admin-only School ID viewer
app.get('/api/admin/id-card/:userId', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const userId = parseIntId(req.params.userId);
        const user = userId ? await usersCol.findOne({ id: userId }) : null;
        if (!user?.idCardUrl) return res.status(404).send('ID card not found.');
        return streamStoredImage(user.idCardUrl, res, next);
    } catch (error) {
        next(error);
    }
});

// Admin queue for under-18 student ID verification
app.get('/api/admin/pending', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const rows = await usersCol.find(
            { role: { $in: ['developer', 'buyer'] }, isAdminApproved: { $ne: 1 }, isRejected: { $ne: 1 } },
            { projection: { _id: 0, id: 1, name: 1, email: 1, phone: 1, role: 1, dob: 1, schoolName: 1, gradeOrYear: 1, idCardUrl: 1, isReverify: 1, is_parent_verified: 1, parent_name: 1, parent_email: 1 } }
        ).toArray();
        res.json(rows.map((r) => ({ ...r, hasIdCard: Boolean(r.idCardUrl), age: calculateAge(r.dob) })));
    } catch (error) {
        next(error);
    }
});

app.post('/api/admin/verify/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const userId = parseIntId(req.params.id);
        const target = userId ? await usersCol.findOne({ id: userId, role: { $in: ['developer', 'buyer'] } }) : null;
        if (!target) return res.status(404).json({ error: 'Account not found.' });
        const age = calculateAge(target.dob);
        if (target.role === 'developer' && (age === null || age >= 18)) {
            return res.status(400).json({ error: 'Cannot approve: user is 18 or older. Only under-18 students are allowed as developers.' });
        }
        const isVerified = target.isEmailVerified === 1 && target.is_parent_verified === 1 ? 1 : 0;
        await usersCol.updateOne(
            { id: userId },
            { $set: { isAdminApproved: 1, isReverify: 0, isRejected: 0, isVerified } }
        );
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.post('/api/admin/reject/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const userId = parseIntId(req.params.id);
        const result = await usersCol.updateOne(
            { id: userId, role: { $in: ['developer', 'buyer'] } },
            { $set: { isRejected: 1, isVerified: 0, isAdminApproved: 0, isReverify: 0 } }
        );
        if (!result.modifiedCount) return res.status(400).json({ error: 'This account cannot be rejected from the admin queue.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/admin/users/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const userId = parseIntId(req.params.id);
        const user = userId ? await usersCol.findOne({ id: userId }) : null;
        if (!user) return res.status(404).json({ error: 'User not found.' });
        if (user.isAdmin) return res.status(400).json({ error: 'Cannot delete admin accounts.' });
        await followsCol.deleteMany({ $or: [{ followerId: userId }, { followingId: userId }] });
        await usersCol.deleteOne({ id: userId });
        if (user.idCardUrl) await removeStoredFile(user.idCardUrl);
        if (user.profilePhotoUrl) await removeStoredFile(user.profilePhotoUrl);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/reports', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const reports = await reportsCol.find().sort({ createdAt: -1 }).toArray();
        const userIds = [...new Set(reports.flatMap((r) => [r.reporterId, r.reportedUserId]).filter(Boolean))];
        const users = await usersCol.find({ id: { $in: userIds } }).toArray();
        const userMap = new Map(users.map((u) => [u.id, u]));
        res.json(reports.map((r) => ({
            ...r,
            reporterName: userMap.get(r.reporterId)?.name || 'Deleted User',
            reportedName: userMap.get(r.reportedUserId)?.name || 'Deleted User',
            reportedEmail: userMap.get(r.reportedUserId)?.email || 'N/A'
        })));
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/feedbacks', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const feedbacks = await feedbacksCol.find().sort({ createdAt: -1 }).toArray();
        const userIds = [...new Set(feedbacks.map((f) => f.userId).filter(Boolean))];
        const users = await usersCol.find({ id: { $in: userIds } }).toArray();
        const userMap = new Map(users.map((u) => [u.id, u]));
        res.json(feedbacks.map((f) => ({
            ...f,
            name: userMap.get(f.userId)?.name || 'Deleted User',
            email: userMap.get(f.userId)?.email || 'N/A'
        })));
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/users', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const rows = await usersCol.find(
            { role: { $ne: 'admin' } },
            { projection: { _id: 0, id: 1, name: 1, email: 1, phone: 1, dob: 1, role: 1, isVerified: 1, isEmailVerified: 1, is_parent_verified: 1, isAdminApproved: 1, upiId: 1, parent_upi_id: 1, isRejected: 1 } }
        ).sort({ id: -1 }).toArray();
        rows.forEach((r) => { r.upiId = r.upiId || r.parent_upi_id; r.age = calculateAge(r.dob); });
        res.json(rows);
    } catch (error) {
        next(error);
    }
});

// Admin Banking & Project Escrow Trackers
app.get('/api/admin/banking', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const [completedFunded, pendingPayoutJobs, escrowJobs, completedPayoutJobs] = await Promise.all([
            jobsCol.find({ fundingVerified: 1, status: 'completed' }).toArray(),
            jobsCol.find({ payoutRequested: 1, status: 'completed', fundingVerified: 1 }).toArray(),
            jobsCol.find({ fundedUtr: { $ne: null }, payoutRequested: { $ne: 2 } }).toArray(),
            jobsCol.find({ payoutRequested: 2 }).sort({ paidOutAt: -1 }).limit(25).toArray()
        ]);

        const allUserIds = [...new Set([
            ...pendingPayoutJobs.map((j) => j.developerId),
            ...escrowJobs.flatMap((j) => [j.buyerId, j.developerId]),
            ...completedPayoutJobs.flatMap((j) => [j.buyerId, j.developerId])
        ].filter(Boolean))];
        const users = await usersCol.find({ id: { $in: allUserIds } }).toArray();
        const userMap = new Map(users.map((u) => [u.id, u]));

        const volume = completedFunded.reduce((sum, j) => sum + (j.budget || 0), 0);
        const profit = completedFunded.reduce((sum, j) => sum + Math.floor((j.budget || 0) * 0.1), 0);

        const pendingPayouts = pendingPayoutJobs.map((j) => {
            const dev = userMap.get(j.developerId);
            return {
                id: j.id,
                title: j.title,
                budget: j.budget,
                fundedAt: j.fundedAt,
                devName: dev?.name || 'Deleted Developer',
                upiId: dev?.upiId || dev?.parent_upi_id || null
            };
        });

        const escrowFunds = escrowJobs.map((j) => ({
            id: j.id,
            title: j.title,
            budget: j.budget,
            fundedUtr: j.fundedUtr,
            fundedAt: j.fundedAt,
            fundingVerified: j.fundingVerified,
            buyerName: userMap.get(j.buyerId)?.name || 'Deleted Buyer',
            devName: userMap.get(j.developerId)?.name || 'Unassigned',
            status: j.status
        }));

        const completedPayouts = completedPayoutJobs.map((j) => {
            const dev = userMap.get(j.developerId);
            return {
                id: j.id,
                title: j.title,
                budget: j.budget,
                fundedUtr: j.fundedUtr,
                fundedAt: j.fundedAt,
                paidOutUtr: j.paidOutUtr,
                paidOutAt: j.paidOutAt,
                buyerName: userMap.get(j.buyerId)?.name || 'Deleted Buyer',
                devName: dev?.name || 'Deleted Developer',
                upiId: dev?.upiId || dev?.parent_upi_id || null
            };
        });

        res.json({ volume, profit, pendingPayouts, escrowFunds, completedPayouts });
    } catch (error) {
        next(error);
    }
});

app.post('/api/admin/verify-funding/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        const job = jobId
            ? await jobsCol.findOne({
                id: jobId,
                status: { $in: ['awaiting_payment', 'in_progress', 'in_review', 'completed'] },
                fundedUtr: { $ne: null },
                fundingVerified: 0
            })
            : null;
        if (!job) return res.status(400).json({ error: 'This project has no pending funding confirmation.' });

        await jobsCol.updateOne(
            { id: jobId },
            {
                $set: {
                    fundingVerified: 1,
                    status: job.status === 'awaiting_payment' ? 'in_progress' : job.status
                }
            }
        );
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.post('/api/admin/pay-job/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const jobId = parseIntId(req.params.id);
        if (!jobId || !/^[0-9]{12}$/.test(req.body.utr || '')) {
            return res.status(400).json({ error: 'Enter a valid 12-digit payout UTR.' });
        }
        const paidOutAt = new Date().toISOString();
        const result = await jobsCol.updateOne(
            { id: jobId, status: 'completed', fundingVerified: 1, payoutRequested: 1 },
            { $set: { paidOutUtr: req.body.utr, paidOutAt, payoutRequested: 2 } }
        );
        if (!result.modifiedCount) return res.status(400).json({ error: 'This payout is not pending or has already been paid.' });
        res.json({ success: true, paidOutAt });
    } catch (error) {
        next(error);
    }
});

app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return next(err);
    if (err instanceof multer.MulterError) return res.status(400).json({ error: 'Image must be 5 MB or smaller.' });
    if (err.message?.startsWith('Only JPEG')) return res.status(400).json({ error: err.message });
    if (err.message?.startsWith('Google Drive storage')) return res.status(503).json({ error: err.message });
    res.status(500).json({ error: 'An unexpected server error occurred.' });
});

initializeDatabase()
    .then(() => {
        const server = app.listen(PORT, () => console.log(`Marketplace running on port ${PORT}`));
        const shutdown = (signal) => {
            console.log(`${signal} received, shutting down gracefully...`);
            server.close(() => {
                mongoClient.close().finally(() => process.exit(0));
            });
        };
        process.on('SIGTERM', () => shutdown('SIGTERM'));
        process.on('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((error) => {
        console.error('Database initialization failed:', error);
        process.exitCode = 1;
    });
