require('dotenv').config();
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const nodemailer = require('nodemailer');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
    throw new Error('JWT_SECRET must be set to a random string of at least 32 characters.');
}
if (process.env.NODE_ENV === 'production' && !process.env.APP_BASE_URL) {
    throw new Error('APP_BASE_URL must be set to the public HTTPS site URL in production.');
}
if (Boolean(process.env.ADMIN_EMAIL) !== Boolean(process.env.ADMIN_PASSWORD)) {
    throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD to create the administrator account.');
}

const GMAIL_EMAIL = process.env.GMAIL_EMAIL;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;
const APP_BASE_URL = (process.env.APP_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'marketplace.sqlite');
if (!fs.existsSync(path.dirname(DB_PATH))) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
}
const transporter = GMAIL_EMAIL && GMAIL_APP_PASSWORD
    ? nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_EMAIL, pass: GMAIL_APP_PASSWORD } })
    : null;

function sendEmail(message) {
    if (!transporter) throw new Error('Email is not configured. Set GMAIL_EMAIL and GMAIL_APP_PASSWORD.');
    return transporter.sendMail({ from: GMAIL_EMAIL, ...message });
}

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// Health & readiness probe for cloud hosting platforms (Render, Railway, Fly.io)
app.get('/api/health', (req, res) => {
    res.json({
        status: 'ok',
        uptime: Math.round(process.uptime()),
        environment: process.env.NODE_ENV || 'development',
        emailConfigured: Boolean(transporter)
    });
});

// Store student ID uploads outside public/ so they are never publicly accessible
const privateUploadDir = process.env.UPLOAD_DIR || path.join(DATA_DIR, 'private_uploads');
const legacyUploadDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(privateUploadDir)) fs.mkdirSync(privateUploadDir, { recursive: true });

const upload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, privateUploadDir),
        filename: (req, file, cb) => cb(null, `${crypto.randomBytes(16).toString('hex')}${path.extname(file.originalname).toLowerCase()}`)
    }),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
            return cb(new Error('Only JPEG, PNG, and WebP ID images are accepted.'));
        }
        cb(null, true);
    }
});

function removeStoredFile(storedPath) {
    if (!storedPath) return;
    const filename = path.basename(storedPath);
    if (!/^[a-f0-9]{32}\.(?:jpg|jpeg|png|webp)$/i.test(filename)) return;
    for (const dir of [privateUploadDir, legacyUploadDir]) {
        const fullPath = path.join(dir, filename);
        if (fs.existsSync(fullPath)) {
            fs.unlink(fullPath, () => {});
        }
    }
}

const db = new sqlite3.Database(DB_PATH);
function dbRun(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) return reject(err);
            resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => db.get(sql, params, (err, row) => err ? reject(err) : resolve(row)));
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
}

async function ensureColumn(table, column, definition) {
    const columns = await dbAll(`PRAGMA table_info(${table})`);
    if (!columns.some((item) => item.name === column)) {
        await dbRun(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
}

async function initializeDatabase() {
    await dbRun('PRAGMA foreign_keys = ON');
    await dbRun(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, email TEXT UNIQUE, phone TEXT UNIQUE, password TEXT, role TEXT, dob DATE, schoolName TEXT, gradeOrYear TEXT, idCardUrl TEXT, upiId TEXT, walletBalance INTEGER DEFAULT 0, isEmailVerified BOOLEAN DEFAULT 0, verificationToken TEXT, phoneOtp TEXT, isPhoneVerified BOOLEAN DEFAULT 1, resetToken TEXT, resetTokenExpiry DATETIME, isVerified BOOLEAN DEFAULT 0, isReverify BOOLEAN DEFAULT 0, isRejected BOOLEAN DEFAULT 0, isAdmin BOOLEAN DEFAULT 0,
        parent_name TEXT, parent_email TEXT, parent_phone TEXT, parent_upi_id TEXT, parent_id_image_path TEXT, parent_verification_status TEXT DEFAULT 'PENDING', is_parent_verified BOOLEAN DEFAULT 0
    )`);
    await dbRun(`CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, buyerId INTEGER, developerId INTEGER, title TEXT, description TEXT, budget INTEGER, status TEXT DEFAULT 'open', deliverableUrl TEXT, reviewScore INTEGER, reviewText TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    await dbRun(`CREATE TABLE IF NOT EXISTS bids (id INTEGER PRIMARY KEY AUTOINCREMENT, jobId INTEGER, developerId INTEGER, amount INTEGER, message TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    await dbRun(`CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reportedUserId INTEGER, reporterId INTEGER, reason TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    await dbRun(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, jobId INTEGER, senderId INTEGER, text TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    await dbRun(`CREATE TABLE IF NOT EXISTS feedbacks (id INTEGER PRIMARY KEY AUTOINCREMENT, userId INTEGER, type TEXT, message TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    await dbRun(`CREATE TABLE IF NOT EXISTS follows (followerId INTEGER, followingId INTEGER, PRIMARY KEY(followerId, followingId))`);

    await ensureColumn('users', 'phoneOtpExpiry', 'INTEGER');
    await ensureColumn('users', 'parentApprovalToken', 'TEXT');
    await ensureColumn('users', 'parentApprovalTokenExpiry', 'INTEGER');
    await ensureColumn('users', 'isAdminApproved', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumn('jobs', 'fundedUtr', 'TEXT');
    await ensureColumn('jobs', 'fundedAt', 'TEXT');
    await ensureColumn('jobs', 'fundingVerified', 'INTEGER NOT NULL DEFAULT 0');
    await ensureColumn('jobs', 'paidOutUtr', 'TEXT');
    await ensureColumn('jobs', 'paidOutAt', 'TEXT');
    await ensureColumn('jobs', 'payoutRequested', 'INTEGER NOT NULL DEFAULT 0');

    // Backfill isAdminApproved for previously verified developer accounts
    await dbRun(`UPDATE users SET isAdminApproved = 1 WHERE role = 'developer' AND isVerified = 1 AND isAdminApproved = 0`);

    // Performance indexes
    await dbRun('CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_jobs_buyer ON jobs(buyerId)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_jobs_developer ON jobs(developerId)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_bids_job ON bids(jobId)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_bids_dev ON bids(developerId)');
    await dbRun('CREATE INDEX IF NOT EXISTS idx_messages_job ON messages(jobId)');

    await dbRun("DELETE FROM users WHERE email = 'admin@system.com' AND name = 'System Admin'");
    if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
        if (process.env.ADMIN_PASSWORD.length < 12) {
            throw new Error('ADMIN_PASSWORD must be at least 12 characters.');
        }
        const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
        await dbRun(
            `INSERT INTO users (email, password, name, role, isAdmin, isVerified, isEmailVerified, isPhoneVerified, isAdminApproved)
             VALUES (?, ?, 'System Admin', 'admin', 1, 1, 1, 1, 1)
             ON CONFLICT(email) DO UPDATE SET password = excluded.password, isAdmin = 1, isVerified = 1, isEmailVerified = 1, isPhoneVerified = 1, isAdminApproved = 1`,
            [process.env.ADMIN_EMAIL.trim().toLowerCase(), hash]
        );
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

// --- AUTH & REGISTRATION ROUTE ---
app.post('/api/register', upload.single('idCard'), async (req, res, next) => {
    try {
        const { name, email, phone, password, role, dob, schoolName, gradeOrYear, parent_name, parent_email, parent_upi_id } = req.body;
        const age = calculateAge(dob);
        if (!name?.trim() || !email?.trim() || !phone || !password || !['buyer', 'developer'].includes(role)) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(400).json({ error: 'Name, email, phone, password, and a valid account type are required.' });
        }
        if (!/^[0-9]{10}$/.test(phone)) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(400).json({ error: 'Enter a valid 10-digit contact/WhatsApp number.' });
        }
        if (password.length < 8) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(400).json({ error: 'Password must be at least 8 characters.' });
        }
        if (age === null || age < 0) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(400).json({ error: 'Enter a valid date of birth.' });
        }
        if (role === 'developer' && age >= 18) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(400).json({ error: 'TechnoDev developers must be under 18 years old. Adults may register as a Buyer.' });
        }
        if (role === 'buyer' && age < 18) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(400).json({ error: 'Buyers must be 18 or older. Under-18 students can register as a Developer.' });
        }
        if (role === 'developer') {
            if (!schoolName?.trim() || !gradeOrYear?.trim()) {
                if (req.file) removeStoredFile(req.file.filename);
                return res.status(400).json({ error: 'School name and class/grade are required for student developers.' });
            }
            if (!req.file) {
                return res.status(400).json({ error: 'Upload your School ID card for admin verification.' });
            }
            if (!parent_name?.trim() || !parent_email?.trim() || !isValidUpi(parent_upi_id)) {
                if (req.file) removeStoredFile(req.file.filename);
                return res.status(400).json({ error: 'Parent name, parent email, and a valid parent UPI ID are required.' });
            }
            if (parent_email.trim().toLowerCase() === email.trim().toLowerCase()) {
                if (req.file) removeStoredFile(req.file.filename);
                return res.status(400).json({ error: 'Parent email must be different from the student email.' });
            }
        }
        if (!transporter) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(503).json({ error: 'Email verification is unavailable. Please try again later.' });
        }

        const hash = await bcrypt.hash(password, 12);
        const verificationToken = crypto.randomBytes(32).toString('hex');
        const isDev = role === 'developer';
        const parentApprovalToken = isDev ? crypto.randomBytes(32).toString('hex') : null;
        const parentApprovalTokenExpiry = isDev ? Date.now() + 7 * 24 * 60 * 60 * 1000 : null;
        const idCardUrl = req.file ? req.file.filename : null;
        const finalSchool = role === 'buyer' ? (schoolName?.trim() || 'Independent Client') : schoolName.trim();
        const isVerified = role === 'buyer' ? 1 : 0;

        const result = await dbRun(
            `INSERT INTO users (name, email, phone, password, role, dob, schoolName, gradeOrYear, idCardUrl, isVerified, isEmailVerified, isPhoneVerified, isAdminApproved, verificationToken, parent_name, parent_email, parent_phone, parent_upi_id, parentApprovalToken, parentApprovalTokenExpiry)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                name.trim(),
                email.trim().toLowerCase(),
                phone,
                hash,
                role,
                dob,
                finalSchool,
                gradeOrYear?.trim() || null,
                idCardUrl,
                isVerified,
                role === 'buyer' ? 1 : 0,
                verificationToken,
                isDev ? parent_name.trim() : null,
                isDev ? parent_email.trim().toLowerCase() : null,
                null,
                isDev ? parent_upi_id.trim() : null,
                parentApprovalToken,
                parentApprovalTokenExpiry
            ]
        );
        const userId = result.lastID;

        try {
            const emailVerificationUrl = `${APP_BASE_URL}/api/verify-email/${verificationToken}`;
            await sendEmail({
                to: email.trim(),
                subject: 'Verify Your TechnoDev Account',
                html: `<h3>Welcome to TechnoDev!</h3><p>Click <a href="${emailVerificationUrl}">here</a> to verify your email address.</p>`
            });
            if (parentApprovalToken) {
                const approvalUrl = `${APP_BASE_URL}/api/parent-approve/${parentApprovalToken}`;
                await sendEmail({
                    to: parent_email.trim(),
                    subject: "Approve Your Child's TechnoDev Student Freelance Account",
                    html: `<p>${escapeHtml(name)} has registered as an under-18 student developer on TechnoDev.</p><p><a href="${approvalUrl}">Review and approve the account</a>. All project payouts will be sent strictly to the parent UPI ID (<b>${escapeHtml(parent_upi_id.trim())}</b>) provided during registration.</p>`
                });
            }
        } catch (error) {
            await dbRun('DELETE FROM users WHERE id = ?', [userId]);
            if (idCardUrl) removeStoredFile(idCardUrl);
            console.error('Registration verification delivery failed:', error);
            return res.status(503).json({ error: 'Could not deliver verification emails. Please try again later.' });
        }

        res.json({
            success: true,
            message: isDev
                ? 'Account created! Verify your email, ask your parent to approve via email, and wait for admin School ID approval.'
                : 'Account created! Check your email to verify your account.'
        });
    } catch (error) {
        if (req.file) removeStoredFile(req.file.filename);
        if (error.code === 'SQLITE_CONSTRAINT') return res.status(400).json({ error: 'Email or phone number already exists.' });
        next(error);
    }
});

app.get('/api/parent-approve/:token', (req, res) => {
    if (!/^[a-f0-9]{64}$/.test(req.params.token)) return res.status(400).send('Invalid or expired approval link.');
    res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Parent Approval - TechnoDev</title><body style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:20px;"><h1>Parent Approval</h1><p>Confirm that you approve your child's under-18 student developer account on TechnoDev and confirm that payouts go to your UPI ID.</p><form method="post" action="/api/parent-approve"><input type="hidden" name="token" value="${escapeHtml(req.params.token)}"><button type="submit" style="padding:12px 20px;background:#2563eb;color:#fff;border:none;border-radius:8px;font-weight:bold;cursor:pointer;">Approve Student Account</button></form></body></html>`);
});

app.post('/api/parent-approve', async (req, res, next) => {
    try {
        const result = await dbRun(
            `UPDATE users SET parent_verification_status = 'APPROVED', is_parent_verified = 1, parentApprovalToken = NULL, parentApprovalTokenExpiry = NULL,
             isVerified = CASE WHEN isEmailVerified = 1 AND isAdminApproved = 1 THEN 1 ELSE 0 END
             WHERE parentApprovalToken = ? AND parentApprovalTokenExpiry > ? AND role = 'developer' AND parent_email IS NOT NULL`,
            [req.body.token, Date.now()]
        );
        if (!result.changes) return res.status(400).send('Invalid or expired approval link.');
        res.send('<h1>Parent Approval Recorded</h1><p>Thank you. Once the student verifies their email and an admin approves their School ID, they can start bidding on projects.</p>');
    } catch (error) {
        next(error);
    }
});

app.get('/api/verify-email/:token', async (req, res, next) => {
    try {
        const result = await dbRun(
            `UPDATE users SET isEmailVerified = 1, verificationToken = NULL,
             isVerified = CASE WHEN role = 'buyer' OR (role = 'developer' AND is_parent_verified = 1 AND isAdminApproved = 1) THEN 1 ELSE isVerified END
             WHERE verificationToken = ?`,
            [req.params.token]
        );
        if (!result.changes) return res.status(400).send('Invalid or expired verification link.');
        res.send('<h1>Email Verified</h1><p>Your email is verified. You can now return to TechnoDev and log in.</p>');
    } catch (error) {
        next(error);
    }
});

app.post('/api/login', async (req, res, next) => {
    try {
        const user = await dbGet('SELECT * FROM users WHERE email = ?', [req.body.email?.trim().toLowerCase()]);
        if (!user || !(await bcrypt.compare(req.body.password || '', user.password))) {
            return res.status(400).json({ error: 'Invalid credentials.' });
        }
        if (!user.isEmailVerified) return res.status(403).json({ error: 'needs_email' });
        res.json({ token: jwt.sign({ id: user.id, role: user.role, isAdmin: user.isAdmin, isVerified: user.isVerified }, JWT_SECRET, { expiresIn: '7d' }) });
    } catch (error) {
        next(error);
    }
});

app.post('/api/forgot-password', async (req, res, next) => {
    try {
        if (!req.body.email || !transporter) {
            return res.status(503).json({ error: 'Password recovery is temporarily unavailable.' });
        }
        const resetToken = crypto.randomBytes(32).toString('hex');
        const result = await dbRun(
            'UPDATE users SET resetToken = ?, resetTokenExpiry = ? WHERE email = ?',
            [resetToken, Date.now() + 3600000, req.body.email.trim().toLowerCase()]
        );
        if (result.changes) {
            try {
                await sendEmail({
                    to: req.body.email.trim().toLowerCase(),
                    subject: 'Reset Your Password',
                    html: `<p>A password reset was requested for your TechnoDev account.</p><p><a href="${APP_BASE_URL}/?resetToken=${resetToken}">Reset your password</a>. This link expires in one hour.</p>`
                });
            } catch (error) {
                await dbRun('UPDATE users SET resetToken = NULL, resetTokenExpiry = NULL WHERE resetToken = ?', [resetToken]);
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
        const result = await dbRun(
            'UPDATE users SET password = ?, resetToken = NULL, resetTokenExpiry = NULL WHERE resetToken = ? AND resetTokenExpiry > ?',
            [hash, req.body.token, Date.now()]
        );
        if (!result.changes) return res.status(400).json({ error: 'Invalid or expired reset link.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Profile Editing & Data
app.post('/api/profile/edit', authenticate, upload.single('idCard'), async (req, res, next) => {
    try {
        const { name, email, phone, dob, schoolName, gradeOrYear } = req.body;
        if (!name?.trim() || !email?.trim() || !/^[0-9]{10}$/.test(phone || '')) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(400).json({ error: 'Enter a name, valid email, and 10-digit contact number.' });
        }
        const user = await dbGet(
            'SELECT email, phone, dob, idCardUrl, schoolName, role, isVerified, isEmailVerified, isAdminApproved FROM users WHERE id = ?',
            [req.user.id]
        );
        if (!user) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(404).json({ error: 'User not found.' });
        }
        if ((dob || null) !== user.dob) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(400).json({ error: 'Date of birth cannot be changed after registration.' });
        }
        const emailChanged = email.trim().toLowerCase() !== user.email;
        if (emailChanged && !transporter) {
            if (req.file) removeStoredFile(req.file.filename);
            return res.status(503).json({ error: 'Email verification is unavailable. Email was not changed.' });
        }
        const verificationToken = emailChanged ? crypto.randomBytes(32).toString('hex') : null;
        const oldIdCard = user.idCardUrl;
        const idCardUrl = req.file ? req.file.filename : user.idCardUrl;
        const needsReverify = user.role === 'developer' && (schoolName !== user.schoolName || Boolean(req.file));
        const isVerified = needsReverify ? 0 : user.isVerified;
        const isAdminApproved = needsReverify ? 0 : user.isAdminApproved;

        await dbRun(
            `UPDATE users SET name=?, email=?, phone=?, schoolName=?, gradeOrYear=?, idCardUrl=?, isEmailVerified=?, verificationToken=?, isVerified=?, isAdminApproved=?, isReverify=?, isRejected=0 WHERE id=?`,
            [name.trim(), email.trim().toLowerCase(), phone, schoolName || null, gradeOrYear || null, idCardUrl, emailChanged ? 0 : user.isEmailVerified, verificationToken, isVerified, isAdminApproved, needsReverify ? 1 : 0, req.user.id]
        );
        if (req.file && oldIdCard && oldIdCard !== idCardUrl) {
            removeStoredFile(oldIdCard);
        }
        if (emailChanged) {
            await sendEmail({
                to: email.trim().toLowerCase(),
                subject: 'Verify Your Updated Email',
                html: `<p>Verify your updated TechnoDev email address: <a href="${APP_BASE_URL}/api/verify-email/${verificationToken}">Verify email</a>.</p>`
            });
        }
        res.json({ success: true, emailChanged, reverify: needsReverify });
    } catch (error) {
        if (req.file) removeStoredFile(req.file.filename);
        if (error.code === 'SQLITE_CONSTRAINT') return res.status(400).json({ error: 'Email or phone number is already in use.' });
        next(error);
    }
});

app.post('/api/profile/password', authenticate, async (req, res, next) => {
    try {
        const user = await dbGet('SELECT password FROM users WHERE id = ?', [req.user.id]);
        if (!user || !(await bcrypt.compare(req.body.currentPassword || '', user.password))) {
            return res.status(400).json({ error: 'Incorrect current password.' });
        }
        if ((req.body.newPassword || '').length < 8) {
            return res.status(400).json({ error: 'New password must be at least 8 characters.' });
        }
        const hash = await bcrypt.hash(req.body.newPassword, 12);
        await dbRun('UPDATE users SET password = ? WHERE id = ?', [hash, req.user.id]);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.post('/api/profile/upi', authenticate, async (req, res, next) => {
    try {
        if (!isValidUpi(req.body.upiId)) return res.status(400).json({ error: 'Enter a valid UPI ID.' });
        const user = await dbGet('SELECT name, parent_email, dob, role FROM users WHERE id = ?', [req.user.id]);
        if (!user) return res.status(404).json({ error: 'User not found.' });
        const age = calculateAge(user.dob);
        await dbRun(
            'UPDATE users SET upiId = ?, parent_upi_id = CASE WHEN ? < 18 OR role = \'developer\' THEN ? ELSE parent_upi_id END WHERE id = ?',
            [req.body.upiId.trim(), age ?? 18, req.body.upiId.trim(), req.user.id]
        );
        if (user.parent_email && transporter) {
            await sendEmail({
                to: user.parent_email,
                subject: 'Alert: Parent Payout UPI ID Updated on TechnoDev',
                html: `<p>The parent payout UPI ID for <b>${escapeHtml(user.name)}'s</b> student account has been updated to <b>${escapeHtml(req.body.upiId.trim())}</b>.</p><p>If you did not authorize this, please contact TechnoDev support immediately.</p>`
            });
        }
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/account', authenticate, async (req, res, next) => {
    try {
        const user = await dbGet('SELECT idCardUrl FROM users WHERE id = ?', [req.user.id]);
        const activeJob = await dbGet(
            `SELECT id FROM jobs WHERE (buyerId = ? OR developerId = ?) AND status IN ('awaiting_payment', 'in_progress', 'in_review')`,
            [req.user.id, req.user.id]
        );
        if (activeJob) {
            return res.status(400).json({ error: 'Complete or cancel active escrow projects before deleting your account.' });
        }
        await dbRun(`DELETE FROM bids WHERE developerId = ? AND jobId IN (SELECT id FROM jobs WHERE status = 'open')`, [req.user.id]);
        await dbRun(`DELETE FROM bids WHERE jobId IN (SELECT id FROM jobs WHERE buyerId = ? AND status = 'open')`, [req.user.id]);
        await dbRun(`DELETE FROM jobs WHERE buyerId = ? AND status = 'open'`, [req.user.id]);
        await dbRun('DELETE FROM follows WHERE followerId = ? OR followingId = ?', [req.user.id, req.user.id]);
        await dbRun('DELETE FROM users WHERE id = ?', [req.user.id]);
        if (user?.idCardUrl) removeStoredFile(user.idCardUrl);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/me', authenticate, async (req, res, next) => {
    try {
        const user = await dbGet(
            'SELECT id, name, email, phone, role, dob, schoolName, gradeOrYear, isVerified, isAdmin, upiId, parent_upi_id, isRejected, is_parent_verified, isAdminApproved FROM users WHERE id = ?',
            [req.user.id]
        );
        if (!user) return res.status(404).json({ error: 'User not found.' });
        const earnings = await dbGet(
            `SELECT COALESCE(SUM(budget - CAST(budget * 0.1 AS INTEGER)), 0) as totalEarned,
                    COALESCE(SUM(CASE WHEN payoutRequested < 2 THEN budget - CAST(budget * 0.1 AS INTEGER) ELSE 0 END), 0) as pendingPayoutTotal,
                    COALESCE(SUM(CASE WHEN payoutRequested = 2 THEN budget - CAST(budget * 0.1 AS INTEGER) ELSE 0 END), 0) as paidOutTotal
             FROM jobs WHERE developerId = ? AND status = 'completed'`,
            [req.user.id]
        );
        user.age = calculateAge(user.dob);
        user.upiId = user.upiId || user.parent_upi_id;
        res.json({
            ...user,
            escrowUpiId: process.env.ESCROW_UPI_ID || null,
            totalEarned: earnings?.totalEarned || 0,
            pendingPayoutTotal: earnings?.pendingPayoutTotal || 0,
            paidOutTotal: earnings?.paidOutTotal || 0
        });
    } catch (error) {
        next(error);
    }
});

app.get('/api/my-transactions', authenticate, async (req, res, next) => {
    try {
        if (req.user.role === 'developer') {
            const rows = await dbAll(
                `SELECT jobs.id, jobs.title, jobs.budget, jobs.status, jobs.fundingVerified, jobs.payoutRequested, jobs.paidOutUtr, jobs.paidOutAt, jobs.fundedAt, jobs.createdAt,
                        COALESCE(buyer.name, 'Deleted User') as counterpartyName
                 FROM jobs LEFT JOIN users as buyer ON jobs.buyerId = buyer.id
                 WHERE jobs.developerId = ? AND jobs.status != 'open'
                 ORDER BY jobs.createdAt DESC`,
                [req.user.id]
            );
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
                    counterparty: r.counterpartyName,
                    grossAmount: r.budget,
                    netAmount,
                    utr: r.paidOutUtr || '—',
                    status: payoutStatus
                };
            }));
        } else {
            const rows = await dbAll(
                `SELECT jobs.id, jobs.title, jobs.budget, jobs.status, jobs.fundedUtr, jobs.fundedAt, jobs.paidOutAt, jobs.fundingVerified, jobs.createdAt,
                        COALESCE(dev.name, 'Unassigned') as counterpartyName
                 FROM jobs LEFT JOIN users as dev ON jobs.developerId = dev.id
                 WHERE jobs.buyerId = ? AND jobs.status != 'open'
                 ORDER BY jobs.createdAt DESC`,
                [req.user.id]
            );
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
                    counterparty: r.counterpartyName,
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

app.get('/api/profile/:id', authenticate, (req, res) => {
    db.get('SELECT id, name, schoolName, gradeOrYear, role FROM users WHERE id = ?', [req.params.id], (err, user) => {
        if (!user) return res.status(404).json({ error: 'User not found' });
        db.all('SELECT title, reviewScore, reviewText FROM jobs WHERE developerId = ? AND status = "completed"', [req.params.id], (err, reviews) => {
            const avgRating = reviews.length > 0 ? (reviews.reduce((acc, r) => acc + r.reviewScore, 0) / reviews.length).toFixed(1) : 0;
            db.get('SELECT COUNT(*) as followers FROM follows WHERE followingId = ?', [req.params.id], (err, f1) => {
                db.get('SELECT COUNT(*) as following FROM follows WHERE followerId = ?', [req.params.id], (err, f2) => {
                    db.get('SELECT 1 FROM follows WHERE followerId = ? AND followingId = ?', [req.user.id, req.params.id], (err, isF) => {
                        res.json({ ...user, reviews, avgRating, followers: f1?.followers || 0, following: f2?.following || 0, isFollowing: !!isF });
                    });
                });
            });
        });
    });
});

app.post('/api/follow/:id', authenticate, (req, res) => {
    if (req.user.id == req.params.id) return res.json({ success: false });
    db.get('SELECT 1 FROM follows WHERE followerId = ? AND followingId = ?', [req.user.id, req.params.id], (err, row) => {
        if (row) db.run('DELETE FROM follows WHERE followerId = ? AND followingId = ?', [req.user.id, req.params.id], () => res.json({ action: 'unfollowed' }));
        else db.run('INSERT INTO follows (followerId, followingId) VALUES (?, ?)', [req.user.id, req.params.id], () => res.json({ action: 'followed' }));
    });
});

// --- STATISTICS & COMMUNITY ---
app.get('/api/stats', authenticate, (req, res) => {
    if (req.user.role === 'developer') {
        db.get("SELECT COALESCE(SUM(budget - CAST(budget * 0.1 AS INTEGER)), 0) as earnings FROM jobs WHERE developerId = ? AND status = 'completed'", [req.user.id], (err, row1) => {
            db.get("SELECT COUNT(*) as ongoing FROM jobs WHERE developerId = ? AND status IN ('in_progress', 'in_review')", [req.user.id], (err, row2) => {
                db.get("SELECT COUNT(*) as proposals FROM bids WHERE developerId = ?", [req.user.id], (err, row3) => {
                    res.json({ earnings: row1?.earnings || 0, ongoing: row2?.ongoing || 0, proposals: row3?.proposals || 0 });
                });
            });
        });
    } else {
        db.get("SELECT COUNT(*) as posted FROM jobs WHERE buyerId = ?", [req.user.id], (err, row1) => {
            db.get("SELECT COALESCE(SUM(budget), 0) as moneyGiven FROM jobs WHERE buyerId = ? AND status = 'completed'", [req.user.id], (err, row2) => {
                res.json({ posted: row1?.posted || 0, moneyGiven: row2?.moneyGiven || 0 });
            });
        });
    }
});
app.get('/api/my-proposals', authenticate, (req, res) => {
    db.all(`SELECT bids.*, jobs.title as jobTitle, jobs.status as jobStatus FROM bids JOIN jobs ON bids.jobId = jobs.id WHERE bids.developerId = ? ORDER BY bids.createdAt DESC`, [req.user.id], (err, rows) => res.json(rows || []));
});
app.get('/api/users-list', authenticate, (req, res) => {
    db.all("SELECT id, name, role, schoolName FROM users WHERE role != 'admin' AND isVerified = 1 AND id != ?", [req.user.id], (err, rows) => res.json(rows || []));
});

// --- CORE JOB LOGIC ---
app.post('/api/jobs', authenticate, async (req, res, next) => {
    try {
        const title = req.body.title?.trim();
        const description = req.body.description?.trim();
        const budget = Number(req.body.budget);
        if (req.user.role !== 'buyer') return res.status(403).json({ error: 'Only buyers can post projects.' });
        if (!title || title.length > 120 || !description || description.length > 5000 || !Number.isSafeInteger(budget) || budget <= 0) {
            return res.status(400).json({ error: 'Enter a title, description, and positive whole-number budget.' });
        }
        await dbRun('INSERT INTO jobs (buyerId, title, description, budget) VALUES (?, ?, ?, ?)', [req.user.id, title, description, budget]);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/jobs/:id', authenticate, async (req, res, next) => {
    try {
        const result = await dbRun(`DELETE FROM jobs WHERE id = ? AND buyerId = ? AND status = 'open'`, [req.params.id, req.user.id]);
        if (result.changes === 0) return res.status(400).json({ error: 'Cannot delete this project.' });
        await dbRun('DELETE FROM bids WHERE jobId = ?', [req.params.id]);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/my-jobs', authenticate, (req, res) => {
    if (req.user.role === 'buyer') {
        db.all(`SELECT jobs.*, COUNT(bids.id) as bidCount FROM jobs LEFT JOIN bids ON jobs.id = bids.jobId WHERE jobs.buyerId = ? GROUP BY jobs.id ORDER BY jobs.createdAt DESC`, [req.user.id], (err, rows) => res.json(rows || []));
    } else {
        db.all(`SELECT jobs.*, COALESCE(users.name, 'Deleted User') as buyerName FROM jobs LEFT JOIN users ON jobs.buyerId = users.id WHERE jobs.developerId = ? ORDER BY jobs.createdAt DESC`, [req.user.id], (err, rows) => res.json(rows || []));
    }
});

app.get('/api/jobs', authenticate, (req, res) => {
    db.all(`SELECT jobs.*, users.name as buyerName, users.schoolName as buyerSchool FROM jobs JOIN users ON jobs.buyerId = users.id WHERE status = 'open' ORDER BY createdAt DESC`, (err, rows) => res.json(rows || []));
});

app.post('/api/bids', authenticate, async (req, res, next) => {
    try {
        if (req.user.role !== 'developer') return res.status(403).json({ error: 'Only developers can place bids.' });
        const amount = Number(req.body.amount);
        const message = req.body.message?.trim();
        if (!Number.isSafeInteger(amount) || amount <= 0 || !message || message.length > 2000) {
            return res.status(400).json({ error: 'Enter a positive whole-number bid and a message.' });
        }
        const developer = await dbGet(
            'SELECT isVerified, dob, upiId, parent_upi_id FROM users WHERE id = ? AND role = ?',
            [req.user.id, 'developer']
        );
        const age = calculateAge(developer?.dob);
        if (age === null || age >= 18) return res.status(403).json({ error: 'Only verified under-18 student developers may place bids.' });
        if (!developer?.isVerified) return res.status(403).json({ error: 'Parent approval and admin School ID verification are required to bid.' });
        if (!developer.upiId && !developer.parent_upi_id) return res.status(400).json({ error: 'Add a parent payout UPI ID before bidding.' });
        const job = await dbGet('SELECT buyerId, budget, status FROM jobs WHERE id = ?', [req.body.jobId]);
        if (!job || job.status !== 'open' || job.buyerId === req.user.id) {
            return res.status(400).json({ error: 'This project is not accepting bids.' });
        }
        if (amount > job.budget) return res.status(400).json({ error: 'Bid cannot exceed the project budget.' });

        const existingBid = await dbGet('SELECT id FROM bids WHERE jobId = ? AND developerId = ?', [req.body.jobId, req.user.id]);
        if (existingBid) {
            return res.status(400).json({ error: 'You have already submitted a bid for this project.' });
        }

        await dbRun('INSERT INTO bids (jobId, developerId, amount, message) VALUES (?, ?, ?, ?)', [req.body.jobId, req.user.id, amount, message]);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.delete('/api/bids/:id', authenticate, async (req, res, next) => {
    try {
        if (req.user.role !== 'developer') return res.status(403).json({ error: 'Only developers can withdraw bids.' });
        const result = await dbRun(
            `DELETE FROM bids WHERE id = ? AND developerId = ? AND jobId IN (SELECT id FROM jobs WHERE status = 'open')`,
            [req.params.id, req.user.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'Bid cannot be withdrawn.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/jobs/:id/bids', authenticate, async (req, res, next) => {
    try {
        const job = await dbGet('SELECT buyerId FROM jobs WHERE id = ?', [req.params.id]);
        if (!job || job.buyerId !== req.user.id || req.user.role !== 'buyer') return res.status(403).json({ error: 'Only the project buyer can view bids.' });
        const rows = await dbAll(
            `SELECT bids.*, users.name as devName, users.schoolName as devSchool FROM bids JOIN users ON bids.developerId = users.id WHERE jobId = ? ORDER BY bids.createdAt ASC`,
            [req.params.id]
        );
        res.json(rows);
    } catch (error) {
        next(error);
    }
});

app.post('/api/bids/:id/accept', authenticate, async (req, res, next) => {
    try {
        if (req.user.role !== 'buyer') return res.status(403).json({ error: 'Only buyers can accept bids.' });
        const bid = await dbGet(
            `SELECT bids.jobId, bids.developerId, bids.amount, jobs.buyerId, jobs.status
             FROM bids JOIN jobs ON jobs.id = bids.jobId WHERE bids.id = ?`,
            [req.params.id]
        );
        if (!bid || bid.buyerId !== req.user.id || bid.status !== 'open') {
            return res.status(400).json({ error: 'This bid is no longer available.' });
        }
        const result = await dbRun(
            `UPDATE jobs SET status = 'awaiting_payment', developerId = ?, budget = ?
             WHERE id = ? AND buyerId = ? AND status = 'open'`,
            [bid.developerId, bid.amount, bid.jobId, req.user.id]
        );
        if (!result.changes) return res.status(409).json({ error: 'The project has already been awarded.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Buyer funds specific project via UTR (with timestamp audit)
app.post('/api/jobs/:id/fund-utr', authenticate, async (req, res, next) => {
    try {
        if (req.user.role !== 'buyer' || !/^[0-9]{12}$/.test(req.body.utr || '')) {
            return res.status(400).json({ error: 'Enter a valid 12-digit UTR.' });
        }
        const fundedAt = new Date().toISOString();
        const result = await dbRun(
            `UPDATE jobs SET fundedUtr = ?, fundedAt = ? WHERE id = ? AND buyerId = ? AND status = 'awaiting_payment' AND fundedUtr IS NULL`,
            [req.body.utr, fundedAt, req.params.id, req.user.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'This project is not awaiting a funding confirmation.' });
        res.json({ success: true, message: 'UTR submitted for admin verification.', fundedAt });
    } catch (error) {
        next(error);
    }
});

// --- WORKSPACE & COMPLETION ---
app.get('/api/jobs/:id/workspace', authenticate, (req, res) => {
    db.get(`SELECT * FROM jobs WHERE id = ? AND (buyerId = ? OR developerId = ?)`, [req.params.id, req.user.id, req.user.id], (err, job) => {
        if (!job) return res.status(404).json({ error: 'Workspace not found or access denied.' });
        job.paymentRef = `TD-JOB-${job.id}`;
        db.all(`SELECT messages.*, COALESCE(users.name, 'Deleted User') as senderName FROM messages LEFT JOIN users ON messages.senderId = users.id WHERE jobId = ? ORDER BY messages.createdAt ASC`, [job.id], (err, messages) => res.json({ job, messages }));
    });
});
app.post('/api/jobs/:id/messages', authenticate, async (req, res, next) => {
    try {
        const text = req.body.text?.trim();
        if (!text || text.length > 2000) return res.status(400).json({ error: 'Message must contain 1–2,000 characters.' });
        const result = await dbRun(
            `INSERT INTO messages (jobId, senderId, text)
             SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND (buyerId = ? OR developerId = ?))`,
            [req.params.id, req.user.id, text, req.params.id, req.user.id, req.user.id]
        );
        if (!result.changes) return res.status(404).json({ error: 'Workspace not found or access denied.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});
app.post('/api/jobs/:id/submit', authenticate, async (req, res, next) => {
    try {
        let deliverable;
        try {
            deliverable = new URL(req.body.url);
        } catch {
            return res.status(400).json({ error: 'Enter a valid HTTPS delivery URL.' });
        }
        if (deliverable.protocol !== 'https:') return res.status(400).json({ error: 'Delivery URLs must use HTTPS.' });
        const result = await dbRun(
            `UPDATE jobs SET status = 'in_review', deliverableUrl = ? WHERE id = ? AND developerId = ? AND status = 'in_progress'`,
            [deliverable.href, req.params.id, req.user.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'This project is not ready for delivery.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Job Completed - Project-Based Accounting
app.post('/api/jobs/:id/complete', authenticate, async (req, res, next) => {
    try {
        const score = Number(req.body.score);
        const review = req.body.review?.trim();
        if (req.user.role !== 'buyer' || !Number.isInteger(score) || score < 1 || score > 5 || !review || review.length > 2000) {
            return res.status(400).json({ error: 'Select a 1–5 star rating and enter a review.' });
        }
        const result = await dbRun(
            `UPDATE jobs SET status = 'completed', reviewScore = ?, reviewText = ?
             WHERE id = ? AND buyerId = ? AND status = 'in_review' AND fundingVerified = 1`,
            [score, review, req.params.id, req.user.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'Only a funded project under review can be completed.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Developer specific project payout request
app.post('/api/jobs/:id/request-payout', authenticate, async (req, res, next) => {
    try {
        if (req.user.role !== 'developer') return res.status(403).json({ error: 'Only developers can request payouts.' });
        const result = await dbRun(
            `UPDATE jobs SET payoutRequested = 1 WHERE id = ? AND developerId = ? AND status = 'completed' AND fundingVerified = 1 AND payoutRequested = 0`,
            [req.params.id, req.user.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'Payout is unavailable or has already been requested.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// --- ADMIN, REPORTS & FEEDBACKS ---
app.post('/api/feedbacks', authenticate, (req, res) => {
    const message = req.body.message?.trim();
    if (!message || message.length > 2000) return res.status(400).json({ error: 'Enter feedback between 1 and 2,000 characters.' });
    db.run('INSERT INTO feedbacks (userId, type, message) VALUES (?, ?, ?)', [req.user.id, req.body.type, message], () => res.json({ success: true }));
});

app.post('/api/report', authenticate, async (req, res, next) => {
    try {
        const reportedUserId = Number(req.body.reportedUserId);
        const reason = req.body.reason?.trim();
        if (!Number.isSafeInteger(reportedUserId) || reportedUserId === req.user.id || !reason || reason.length > 2000) {
            return res.status(400).json({ error: 'Provide a valid user and reason.' });
        }
        await dbRun('INSERT INTO reports (reportedUserId, reporterId, reason) VALUES (?, ?, ?)', [reportedUserId, req.user.id, reason]);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

// Protected admin-only ID card viewer
app.get('/api/admin/id-card/:userId', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const user = await dbGet('SELECT idCardUrl FROM users WHERE id = ?', [req.params.userId]);
        if (!user?.idCardUrl) return res.status(404).send('ID card not found.');
        const filename = path.basename(user.idCardUrl);
        if (!/^[a-f0-9]{32}\.(?:jpg|jpeg|png|webp)$/i.test(filename)) {
            return res.status(400).send('Invalid file reference.');
        }
        for (const dir of [privateUploadDir, legacyUploadDir]) {
            const fullPath = path.join(dir, filename);
            if (fs.existsSync(fullPath)) {
                return res.sendFile(fullPath);
            }
        }
        res.status(404).send('ID card file missing on disk.');
    } catch (error) {
        next(error);
    }
});

// Admin queue for under-18 student ID verification (anti-adult-impersonation check)
app.get('/api/admin/pending', authenticate, requireAdmin, (req, res) => {
    db.all("SELECT id, name, email, phone, dob, schoolName, gradeOrYear, idCardUrl, isReverify, is_parent_verified, parent_name, parent_email FROM users WHERE role = 'developer' AND isAdminApproved = 0 AND isRejected = 0", (err, rows) => {
        const sanitized = (rows || []).map((r) => ({ ...r, hasIdCard: Boolean(r.idCardUrl), age: calculateAge(r.dob) }));
        res.json(sanitized);
    });
});
app.post('/api/admin/verify/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const target = await dbGet('SELECT id, dob, isEmailVerified, is_parent_verified FROM users WHERE id = ? AND role = ?', [req.params.id, 'developer']);
        if (!target) return res.status(404).json({ error: 'Student developer not found.' });
        const age = calculateAge(target.dob);
        if (age === null || age >= 18) {
            return res.status(400).json({ error: 'Cannot approve: user is 18 or older. Only under-18 students are allowed as developers.' });
        }
        const result = await dbRun(
            `UPDATE users SET isAdminApproved = 1, isReverify = 0, isRejected = 0,
             isVerified = CASE WHEN isEmailVerified = 1 AND is_parent_verified = 1 THEN 1 ELSE 0 END
             WHERE id = ? AND role = 'developer'`,
            [req.params.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'This account could not be verified.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});
app.post('/api/admin/reject/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const result = await dbRun(
            `UPDATE users SET isRejected = 1, isVerified = 0, isAdminApproved = 0, isReverify = 0
             WHERE id = ? AND role = 'developer'`,
            [req.params.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'This account cannot be rejected from the admin queue.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});
app.delete('/api/admin/users/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const user = await dbGet('SELECT idCardUrl, isAdmin FROM users WHERE id = ?', [req.params.id]);
        if (!user) return res.status(404).json({ error: 'User not found.' });
        if (user.isAdmin) return res.status(400).json({ error: 'Cannot delete admin accounts.' });
        await dbRun('DELETE FROM follows WHERE followerId = ? OR followingId = ?', [req.params.id, req.params.id]);
        await dbRun('DELETE FROM users WHERE id = ?', [req.params.id]);
        if (user.idCardUrl) removeStoredFile(user.idCardUrl);
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.get('/api/admin/reports', authenticate, requireAdmin, (req, res) => {
    db.all(`SELECT reports.*, COALESCE(reporter.name, 'Deleted User') as reporterName, COALESCE(reported.name, 'Deleted User') as reportedName, COALESCE(reported.email, 'N/A') as reportedEmail
            FROM reports LEFT JOIN users as reporter ON reports.reporterId = reporter.id
            LEFT JOIN users as reported ON reports.reportedUserId = reported.id
            ORDER BY reports.createdAt DESC`, (err, rows) => res.json(rows || []));
});
app.get('/api/admin/feedbacks', authenticate, requireAdmin, (req, res) => {
    db.all(`SELECT feedbacks.*, COALESCE(users.name, 'Deleted User') as name, COALESCE(users.email, 'N/A') as email
            FROM feedbacks LEFT JOIN users ON feedbacks.userId = users.id
            ORDER BY feedbacks.createdAt DESC`, (err, rows) => res.json(rows || []));
});
app.get('/api/admin/users', authenticate, requireAdmin, (req, res) => {
    db.all(`SELECT id, name, email, phone, dob, role, isVerified, isEmailVerified, is_parent_verified, isAdminApproved, upiId, parent_upi_id, isRejected FROM users WHERE role != 'admin' ORDER BY id DESC`, (err, rows) => {
        (rows || []).forEach(r => { r.upiId = r.upiId || r.parent_upi_id; r.age = calculateAge(r.dob); });
        res.json(rows || []);
    });
});

// Admin Banking & Project Escrow Trackers (with incoming & outgoing timestamps)
app.get('/api/admin/banking', authenticate, requireAdmin, (req, res) => {
    Promise.all([
        dbGet(`SELECT COALESCE(SUM(budget), 0) as volume, COALESCE(SUM(CAST(budget * 0.1 AS INTEGER)), 0) as profit FROM jobs WHERE fundingVerified = 1 AND status = 'completed'`),
        dbAll(`SELECT jobs.id, jobs.title, jobs.budget, jobs.fundedAt, COALESCE(dev.name, 'Deleted Developer') as devName, dev.upiId, dev.parent_upi_id
               FROM jobs LEFT JOIN users as dev ON jobs.developerId = dev.id
               WHERE jobs.payoutRequested = 1 AND jobs.status = 'completed' AND jobs.fundingVerified = 1`),
        dbAll(`SELECT jobs.id, jobs.title, jobs.budget, jobs.fundedUtr, jobs.fundedAt, jobs.fundingVerified, COALESCE(buyer.name, 'Deleted Buyer') as buyerName, COALESCE(dev.name, 'Unassigned') as devName, jobs.status
               FROM jobs LEFT JOIN users as buyer ON jobs.buyerId = buyer.id
               LEFT JOIN users as dev ON jobs.developerId = dev.id
               WHERE jobs.fundedUtr IS NOT NULL AND jobs.payoutRequested != 2`),
        dbAll(`SELECT jobs.id, jobs.title, jobs.budget, jobs.fundedUtr, jobs.fundedAt, jobs.paidOutUtr, jobs.paidOutAt, COALESCE(buyer.name, 'Deleted Buyer') as buyerName, COALESCE(dev.name, 'Deleted Developer') as devName, dev.upiId, dev.parent_upi_id
               FROM jobs LEFT JOIN users as buyer ON jobs.buyerId = buyer.id
               LEFT JOIN users as dev ON jobs.developerId = dev.id
               WHERE jobs.payoutRequested = 2 ORDER BY jobs.paidOutAt DESC LIMIT 25`)
    ]).then(([stats, pendingPayouts, escrowFunds, completedPayouts]) => {
        pendingPayouts.forEach((job) => { job.upiId = job.upiId || job.parent_upi_id; });
        completedPayouts.forEach((job) => { job.upiId = job.upiId || job.parent_upi_id; });
        res.json({ volume: stats.volume, profit: stats.profit, pendingPayouts, escrowFunds, completedPayouts });
    }).catch((error) => {
        console.error('Could not load admin banking data:', error);
        res.status(500).json({ error: 'Could not load banking data.' });
    });
});

app.post('/api/admin/verify-funding/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const result = await dbRun(
            `UPDATE jobs SET fundingVerified = 1,
             status = CASE WHEN status = 'awaiting_payment' THEN 'in_progress' ELSE status END
             WHERE id = ? AND status IN ('awaiting_payment', 'in_progress', 'in_review', 'completed')
             AND fundedUtr IS NOT NULL AND fundingVerified = 0`,
            [req.params.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'This project has no pending funding confirmation.' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
});

app.post('/api/admin/pay-job/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        if (!/^[0-9]{12}$/.test(req.body.utr || '')) return res.status(400).json({ error: 'Enter a valid 12-digit payout UTR.' });
        const paidOutAt = new Date().toISOString();
        const result = await dbRun(
            `UPDATE jobs SET paidOutUtr = ?, paidOutAt = ?, payoutRequested = 2
             WHERE id = ? AND status = 'completed' AND fundingVerified = 1 AND payoutRequested = 1`,
            [req.body.utr, paidOutAt, req.params.id]
        );
        if (!result.changes) return res.status(400).json({ error: 'This payout is not pending or has already been paid.' });
        res.json({ success: true, paidOutAt });
    } catch (error) {
        next(error);
    }
});

app.use((err, req, res, next) => {
    console.error(err);
    if (res.headersSent) return next(err);
    if (err instanceof multer.MulterError) return res.status(400).json({ error: 'ID image must be 5 MB or smaller.' });
    if (err.message?.startsWith('Only JPEG')) return res.status(400).json({ error: err.message });
    res.status(500).json({ error: 'An unexpected server error occurred.' });
});

initializeDatabase()
    .then(() => {
        const server = app.listen(PORT, () => console.log(`Marketplace running on port ${PORT}`));
        const shutdown = (signal) => {
            console.log(`${signal} received, shutting down gracefully...`);
            server.close(() => {
                db.close(() => process.exit(0));
            });
        };
        process.on('SIGTERM', () => shutdown('SIGTERM'));
        process.on('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((error) => {
        console.error('Database initialization failed:', error);
        process.exitCode = 1;
    });
