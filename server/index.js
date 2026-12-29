const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const {
  initDb,
  queryAll,
  queryGet,
  queryRun,
  asDbBool,
  nowDbExpr,
  getStorageStatus,
  hashPassword,
  verifyPassword,
  normalizeEmail,
  getAuthorizedAdminEmails,
  isEmailAuthorized,
  hashSessionToken,
  createAdminInviteToken
} = require('./db');
const { processImageUpload, deleteFromCloudinary } = require('./cloudinary');

const app = express();
const PORT = process.env.PORT || 3005;
const SESSION_COOKIE_NAME = 'vedanta_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
const LOGIN_WINDOW_MS = 1000 * 60 * 15; // 15 minutes
const LOGIN_MAX_ATTEMPTS = 10;

// Behind Render / reverse proxy
app.set('trust proxy', 1);

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json({ limit: '10mb' }));
app.use('/uploads', express.static(uploadsDir));

// Prevent caching of all admin API responses
app.use('/api/admin', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});

// Simple cookie parser (zero external dependency)
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(val);
  }
  return cookies;
}

function isSecureRequest(req) {
  return (
    process.env.NODE_ENV === 'production' ||
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https'
  );
}

function setSessionCookie(req, res, token) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function extractSessionToken(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME]) return cookies[SESSION_COOKIE_NAME];
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  return null;
}

async function createServerSession(user, req) {
  await queryRun('DELETE FROM sessions WHERE expires_at <= ?', [Date.now()]);
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(token);
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const ipAddress = String(req.ip || req.socket?.remoteAddress || '').slice(0, 64);
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 255);

  await queryRun(
    'INSERT INTO sessions (user_id, token_hash, role, ip_address, user_agent, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    [user.id, tokenHash, user.role, ipAddress, userAgent, expiresAt]
  );
  return { token, expiresAt };
}

async function getAuthenticatedSession(req) {
  const token = extractSessionToken(req);
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const row = await queryGet(
    `SELECT
      s.id AS session_id,
      s.token_hash,
      s.expires_at,
      s.revoked_at,
      u.id AS user_id,
      u.username,
      u.email,
      u.role,
      u.is_active
    FROM sessions s
    JOIN admin_users u ON u.id = s.user_id
    WHERE s.token_hash = ?`,
    [tokenHash]
  );
  if (!row) return null;
  if (row.revoked_at || Number(row.expires_at) <= Date.now()) return null;
  if (!row.is_active) return null;
  return row;
}

async function requireAdmin(req, res, next) {
  try {
    const session = await getAuthenticatedSession(req);
    if (!session) {
      return res.status(401).json({ error: 'Unauthorized. Please sign in with an authorized administrator account.' });
    }
    if (session.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden. Administrator privileges are required.' });
    }
    if (getAuthorizedAdminEmails().length > 0 && !isEmailAuthorized(session.email)) {
      return res.status(403).json({ error: 'Forbidden. This account is not authorized for administrator access.' });
    }
    req.admin = {
      id: Number(session.user_id),
      username: session.username,
      email: session.email || '',
      role: session.role,
      sessionId: Number(session.session_id),
      tokenHash: session.token_hash
    };
    next();
  } catch (err) {
    console.error('Auth verification error:', err);
    res.status(500).json({ error: 'Authentication check failed.' });
  }
}

// In-memory login rate limiter (per IP)
const loginAttempts = new Map();

function checkLoginRateLimit(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) return { allowed: true };
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    const retryAfterSec = Math.ceil((LOGIN_WINDOW_MS - (now - entry.windowStart)) / 1000);
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true };
}

function recordLoginFailure(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.windowStart > LOGIN_WINDOW_MS) {
    loginAttempts.set(key, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

// Helper to fetch all public data in one fast call
async function getPublicData() {
  const settingsRows = await queryAll('SELECT key, value FROM settings');
  const settings = {};
  for (const row of settingsRows) settings[row.key] = row.value;

  const coursesRaw = await queryAll('SELECT * FROM courses ORDER BY sort_order ASC, id ASC');
  const courses = coursesRaw.map(c => ({
    ...c,
    id: Number(c.id),
    popular: Boolean(c.popular),
    highlights: (() => {
      try {
        return JSON.parse(c.highlights);
      } catch {
        return String(c.highlights).split(',').map(s => s.trim()).filter(Boolean);
      }
    })()
  }));

  const fees = (await queryAll('SELECT * FROM fees ORDER BY sort_order ASC, id ASC')).map(f => ({
    ...f,
    id: Number(f.id)
  }));
  const faculty = (await queryAll('SELECT * FROM faculty ORDER BY id ASC')).map(f => ({
    ...f,
    id: Number(f.id),
    is_placeholder: Boolean(f.is_placeholder)
  }));
  const gallery = (await queryAll('SELECT * FROM gallery ORDER BY id DESC')).map(g => ({
    ...g,
    id: Number(g.id),
    is_placeholder: Boolean(g.is_placeholder)
  }));
  const testimonials = (await queryAll('SELECT * FROM testimonials ORDER BY id DESC')).map(t => ({
    ...t,
    id: Number(t.id),
    is_placeholder: Boolean(t.is_placeholder)
  }));

  return { settings, courses, fees, faculty, gallery, testimonials };
}

// ================= PUBLIC API ROUTES =================

app.get('/api/public/data', async (req, res) => {
  try {
    res.json(await getPublicData());
  } catch (err) {
    console.error('Error fetching public data:', err);
    res.status(500).json({ error: 'Failed to load institute data' });
  }
});

app.post('/api/enquiries', async (req, res) => {
  try {
    const {
      student_name,
      parent_name = '',
      mobile,
      email = '',
      course_interested,
      board = 'CBSE',
      preferred_batch = 'Morning Batch',
      message = '',
      enquiry_type = 'Admission'
    } = req.body || {};

    if (!student_name || String(student_name).trim().length < 2) {
      return res.status(400).json({ error: 'Please provide a valid Student / Enquirer Name.' });
    }
    const cleanMobile = String(mobile || '').replace(/\D/g, '');
    if (cleanMobile.length < 10) {
      return res.status(400).json({ error: 'Please provide a valid 10-digit Mobile Number.' });
    }
    if (!course_interested || String(course_interested).trim().length === 0) {
      return res.status(400).json({ error: 'Please select a Class or Course of interest.' });
    }

    const result = await queryRun(
      `INSERT INTO enquiries (student_name, parent_name, mobile, email, course_interested, board, preferred_batch, message, enquiry_type, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'New')`,
      [
        String(student_name).trim(),
        String(parent_name || '').trim(),
        String(mobile).trim(),
        String(email || '').trim(),
        String(course_interested).trim(),
        String(board || 'CBSE').trim(),
        String(preferred_batch || 'Morning Batch').trim(),
        String(message || '').trim(),
        String(enquiry_type || 'Admission').trim()
      ],
      { returningId: true }
    );

    res.status(201).json({
      success: true,
      id: result.lastInsertRowid,
      message: 'Your enquiry has been recorded successfully. Vedanta Institute will contact you shortly.'
    });
  } catch (err) {
    console.error('Error submitting enquiry:', err);
    res.status(500).json({ error: 'Could not submit your enquiry. Please try again.' });
  }
});

// ================= ADMIN AUTH & RBAC ROUTES =================

app.post('/api/admin/login', async (req, res) => {
  try {
    const rateKey = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const rateCheck = checkLoginRateLimit(rateKey);
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      return res.status(429).json({
        error: 'Too many failed sign-in attempts. Please wait a few minutes and try again.'
      });
    }

    const { email, identifier, username, password } = req.body || {};
    const rawId = String(email || identifier || username || '').trim();
    if (!rawId || !password) {
      return res.status(400).json({ error: 'Authorized email (or username) and password are required.' });
    }

    const normalizedId = normalizeEmail(rawId);
    const user = await queryGet(
      `SELECT id, username, email, role, is_active, password_hash
       FROM admin_users
       WHERE LOWER(email) = ? OR LOWER(username) = ?
       LIMIT 1`,
      [normalizedId, normalizedId]
    );

    const invalidResponse = () => {
      recordLoginFailure(rateKey);
      return res.status(401).json({ error: 'Invalid credentials or unauthorized account.' });
    };

    if (!user || !user.is_active) return invalidResponse();
    if (!verifyPassword(String(password), user.password_hash)) return invalidResponse();

    if (user.role !== 'admin') {
      recordLoginFailure(rateKey);
      return res.status(403).json({ error: 'Access denied. Administrator privileges are required.' });
    }
    if (getAuthorizedAdminEmails().length > 0 && !isEmailAuthorized(user.email)) {
      recordLoginFailure(rateKey);
      return res.status(403).json({ error: 'Access denied. This email is not authorized for admin access.' });
    }

    clearLoginFailures(rateKey);
    const { token } = await createServerSession(user, req);
    setSessionCookie(req, res, token);

    await queryRun(`UPDATE admin_users SET last_login_at = ${nowDbExpr()} WHERE id = ?`, [user.id]);

    res.json({
      authenticated: true,
      role: 'admin',
      displayName: user.email || user.username,
      storage: getStorageStatus()
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Authentication failed.' });
  }
});

app.post('/api/admin/logout', async (req, res) => {
  try {
    const token = extractSessionToken(req);
    if (token) {
      await queryRun(
        `UPDATE sessions SET revoked_at = ${nowDbExpr()} WHERE token_hash = ?`,
        [hashSessionToken(token)]
      );
    }
    clearSessionCookie(req, res);
    res.json({ success: true, message: 'Signed out securely.' });
  } catch {
    clearSessionCookie(req, res);
    res.json({ success: true });
  }
});

app.get('/api/admin/verify', requireAdmin, (req, res) => {
  res.json({
    valid: true,
    role: req.admin.role,
    displayName: req.admin.email || req.admin.username,
    emailAllowlistEnabled: getAuthorizedAdminEmails().length > 0,
    storage: getStorageStatus()
  });
});

app.put('/api/admin/password', requireAdmin, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!newPassword || String(newPassword).length < 10) {
      return res.status(400).json({ error: 'New password must be at least 10 characters long.' });
    }
    const user = await queryGet('SELECT id, password_hash FROM admin_users WHERE id = ?', [req.admin.id]);
    if (!user || !verifyPassword(String(currentPassword || ''), user.password_hash)) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    await queryRun(
      `UPDATE admin_users SET password_hash = ?, updated_at = ${nowDbExpr()} WHERE id = ?`,
      [hashPassword(String(newPassword)), req.admin.id]
    );
    await queryRun(
      `UPDATE sessions SET revoked_at = ${nowDbExpr()} WHERE user_id = ? AND token_hash != ? AND revoked_at IS NULL`,
      [req.admin.id, req.admin.tokenHash]
    );

    res.json({ success: true, message: 'Admin password updated and other sessions signed out.' });
  } catch {
    res.status(500).json({ error: 'Failed to update password.' });
  }
});

// ================= ONE-TIME CLIENT PASSWORD SETUP INVITES =================

async function lookupValidInvite(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token || token.length < 20) return null;
  const row = await queryGet(
    `SELECT
      i.id AS invite_id,
      i.expires_at,
      i.used_at,
      u.id AS user_id,
      u.username,
      u.email,
      u.role,
      u.is_active
    FROM admin_invites i
    JOIN admin_users u ON u.id = i.user_id
    WHERE i.token_hash = ?`,
    [hashSessionToken(token)]
  );
  if (!row) return null;
  if (row.used_at || Number(row.expires_at) <= Date.now()) return null;
  if (!row.is_active || row.role !== 'admin') return null;
  if (getAuthorizedAdminEmails().length > 0 && !isEmailAuthorized(row.email)) return null;
  return row;
}

app.get('/api/admin/invite/verify', async (req, res) => {
  try {
    const invite = await lookupValidInvite(req.query.token);
    if (!invite) {
      return res.status(400).json({ valid: false, error: 'This setup link is invalid or has expired.' });
    }
    res.json({ valid: true, email: invite.email || invite.username, expiresAt: Number(invite.expires_at) });
  } catch {
    res.status(500).json({ valid: false, error: 'Could not verify setup link.' });
  }
});

app.post('/api/admin/invite/set-password', async (req, res) => {
  try {
    const rateKey = `invite:${String(req.ip || req.socket?.remoteAddress || 'unknown')}`;
    const rateCheck = checkLoginRateLimit(rateKey);
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }

    const { token, password } = req.body || {};
    const invite = await lookupValidInvite(token);
    if (!invite) {
      recordLoginFailure(rateKey);
      return res.status(400).json({ error: 'This setup link is invalid, expired, or has already been used.' });
    }
    if (!password || String(password).length < 10) {
      return res.status(400).json({ error: 'Password must be at least 10 characters long.' });
    }

    clearLoginFailures(rateKey);
    await queryRun(
      `UPDATE admin_users SET password_hash = ?, updated_at = ${nowDbExpr()} WHERE id = ?`,
      [hashPassword(String(password)), invite.user_id]
    );
    await queryRun(`UPDATE admin_invites SET used_at = ${nowDbExpr()} WHERE id = ?`, [invite.invite_id]);
    await queryRun(
      `UPDATE sessions SET revoked_at = ${nowDbExpr()} WHERE user_id = ? AND revoked_at IS NULL`,
      [invite.user_id]
    );

    const { token: sessionToken } = await createServerSession(
      { id: invite.user_id, role: invite.role },
      req
    );
    setSessionCookie(req, res, sessionToken);
    await queryRun(`UPDATE admin_users SET last_login_at = ${nowDbExpr()} WHERE id = ?`, [invite.user_id]);

    res.json({
      success: true,
      authenticated: true,
      role: 'admin',
      displayName: invite.email || invite.username,
      storage: getStorageStatus()
    });
  } catch (err) {
    console.error('Invite set-password error:', err);
    res.status(500).json({ error: 'Could not set password. Please try again.' });
  }
});

// ================= OWNER-ONLY USER / ROLE MANAGEMENT =================

async function listAuthorizedUsers() {
  const rows = await queryAll(
    `SELECT
      id,
      username,
      email,
      role,
      is_active,
      CASE WHEN password_hash = 'PASSWORD_NOT_SET' OR password_hash = '' THEN 0 ELSE 1 END AS password_set,
      created_at,
      last_login_at,
      updated_at
    FROM admin_users
    ORDER BY id ASC`
  );
  return rows.map(u => ({
    ...u,
    id: Number(u.id),
    is_active: Boolean(u.is_active),
    password_set: Boolean(Number(u.password_set))
  }));
}

function buildSetupUrl(req, token) {
  const proto = isSecureRequest(req) ? 'https' : 'http';
  const host = req.get('host');
  const setupPath = `/admin?setup=${encodeURIComponent(token)}`;
  return { setupPath, setupUrl: host ? `${proto}://${host}${setupPath}` : setupPath };
}

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    res.json({
      users: await listAuthorizedUsers(),
      authorizedEmails: getAuthorizedAdminEmails(),
      emailAllowlistEnabled: getAuthorizedAdminEmails().length > 0
    });
  } catch {
    res.status(500).json({ error: 'Failed to load authorized accounts.' });
  }
});

app.post('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const { email, password = '', role = 'admin' } = req.body || {};
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ error: 'Please provide a valid email address.' });
    }

    const assignedRole = role === 'admin' ? 'admin' : 'user';
    if (assignedRole === 'admin' && getAuthorizedAdminEmails().length > 0 && !isEmailAuthorized(normalizedEmail)) {
      return res.status(403).json({
        error: `Add "${normalizedEmail}" to AUTHORIZED_ADMIN_EMAILS in your server environment (comma-separated) first, then try again.`
      });
    }

    const existing = await queryGet(
      'SELECT id FROM admin_users WHERE LOWER(email) = ? OR LOWER(username) = ?',
      [normalizedEmail, normalizedEmail]
    );
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const rawPassword = String(password || '');
    if (rawPassword && rawPassword.length < 10) {
      return res.status(400).json({ error: 'Password must be at least 10 characters long (or leave blank to generate a client Setup Link).' });
    }

    const passwordHash = rawPassword ? hashPassword(rawPassword) : 'PASSWORD_NOT_SET';
    const result = await queryRun(
      'INSERT INTO admin_users (username, email, role, is_active, password_hash) VALUES (?, ?, ?, ?, ?)',
      [normalizedEmail, normalizedEmail, assignedRole, asDbBool(true), passwordHash],
      { returningId: true }
    );

    let invite = null;
    if (!rawPassword && assignedRole === 'admin') {
      const { token, expiresAt } = await createAdminInviteToken(result.lastInsertRowid, 72);
      invite = { ...buildSetupUrl(req, token), expiresAt, email: normalizedEmail };
    }

    res.status(201).json({
      success: true,
      users: await listAuthorizedUsers(),
      invite
    });
  } catch {
    res.status(500).json({ error: 'Failed to create account.' });
  }
});

app.post('/api/admin/users/:id/invite', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const target = await queryGet('SELECT id, username, email, role, is_active FROM admin_users WHERE id = ?', [id]);
    if (!target) return res.status(404).json({ error: 'Account not found.' });
    if (!target.is_active || target.role !== 'admin') {
      return res.status(400).json({ error: 'Setup links can only be generated for active Admin accounts.' });
    }
    if (getAuthorizedAdminEmails().length > 0 && !isEmailAuthorized(target.email)) {
      return res.status(403).json({
        error: `Add "${target.email}" to AUTHORIZED_ADMIN_EMAILS in your server environment first.`
      });
    }
    const { token, expiresAt } = await createAdminInviteToken(id, 72);
    res.json({
      success: true,
      invite: { ...buildSetupUrl(req, token), expiresAt, email: target.email || target.username }
    });
  } catch {
    res.status(500).json({ error: 'Failed to generate setup link.' });
  }
});

app.put('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const target = await queryGet('SELECT id, email, role, is_active FROM admin_users WHERE id = ?', [id]);
    if (!target) return res.status(404).json({ error: 'Account not found.' });

    const nextRole = req.body?.role ? (req.body.role === 'admin' ? 'admin' : 'user') : target.role;
    const nextActive = typeof req.body?.is_active === 'boolean' ? req.body.is_active : Boolean(target.is_active);

    if (id === req.admin.id && (nextRole !== 'admin' || !nextActive)) {
      return res.status(400).json({ error: 'You cannot deactivate or demote your own currently signed-in admin account.' });
    }
    if (nextRole === 'admin' && getAuthorizedAdminEmails().length > 0 && !isEmailAuthorized(target.email)) {
      return res.status(403).json({ error: 'This email is not in AUTHORIZED_ADMIN_EMAILS.' });
    }

    await queryRun(
      `UPDATE admin_users SET role = ?, is_active = ?, updated_at = ${nowDbExpr()} WHERE id = ?`,
      [nextRole, asDbBool(nextActive), id]
    );
    if (!nextActive || nextRole !== 'admin') {
      await queryRun(
        `UPDATE sessions SET revoked_at = ${nowDbExpr()} WHERE user_id = ? AND revoked_at IS NULL`,
        [id]
      );
    }

    res.json({ success: true, users: await listAuthorizedUsers() });
  } catch {
    res.status(500).json({ error: 'Failed to update account.' });
  }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (id === req.admin.id) {
      return res.status(400).json({ error: 'You cannot delete your own currently signed-in admin account.' });
    }
    await queryRun('DELETE FROM sessions WHERE user_id = ?', [id]);
    await queryRun('DELETE FROM admin_invites WHERE user_id = ?', [id]);
    await queryRun('DELETE FROM admin_users WHERE id = ?', [id]);
    res.json({ success: true, users: await listAuthorizedUsers() });
  } catch {
    res.status(500).json({ error: 'Failed to delete account.' });
  }
});

// Explicitly block unauthenticated access to unknown /api/admin/* endpoints
app.use('/api/admin', (req, res, next) => {
  if (
    req.path === '/login' ||
    req.path === '/logout' ||
    req.path === '/invite/verify' ||
    req.path === '/invite/set-password'
  ) {
    return next();
  }
  requireAdmin(req, res, next);
});

// ================= ADMIN SETTINGS ROUTES =================

app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const updates = req.body || {};
    for (const [key, value] of Object.entries(updates)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        await queryRun(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
          [key, String(value)]
        );
      }
    }
    res.json({ success: true, data: (await getPublicData()).settings });
  } catch (err) {
    console.error('Error updating settings:', err);
    res.status(500).json({ error: 'Failed to update institute settings' });
  }
});

// ================= ADMIN COURSES CRUD =================

app.post('/api/admin/courses', requireAdmin, async (req, res) => {
  try {
    const {
      title,
      category = 'School Education',
      board = 'JKBOSE & CBSE',
      eligibility = 'Open to eligible students',
      description = '',
      highlights = [],
      popular = false,
      sort_order = 100
    } = req.body || {};

    if (!title) return res.status(400).json({ error: 'Course title is required.' });
    const parsedHighlights = Array.isArray(highlights)
      ? JSON.stringify(highlights)
      : JSON.stringify(String(highlights).split(',').map(s => s.trim()).filter(Boolean));

    const result = await queryRun(
      'INSERT INTO courses (title, category, board, eligibility, description, highlights, popular, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        String(title).trim(),
        String(category).trim(),
        String(board).trim(),
        String(eligibility).trim(),
        String(description).trim(),
        parsedHighlights,
        asDbBool(popular),
        Number(sort_order) || 100
      ],
      { returningId: true }
    );

    res.status(201).json({ success: true, id: result.lastInsertRowid, courses: (await getPublicData()).courses });
  } catch (err) {
    console.error('Error creating course:', err);
    res.status(500).json({ error: 'Failed to add course' });
  }
});

app.put('/api/admin/courses/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const {
      title,
      category,
      board,
      eligibility,
      description,
      highlights = [],
      popular = false,
      sort_order = 100
    } = req.body || {};

    if (!title) return res.status(400).json({ error: 'Course title is required.' });
    const parsedHighlights = Array.isArray(highlights)
      ? JSON.stringify(highlights)
      : JSON.stringify(String(highlights).split(',').map(s => s.trim()).filter(Boolean));

    await queryRun(
      `UPDATE courses
       SET title = ?, category = ?, board = ?, eligibility = ?, description = ?, highlights = ?, popular = ?, sort_order = ?
       WHERE id = ?`,
      [
        String(title).trim(),
        String(category).trim(),
        String(board).trim(),
        String(eligibility).trim(),
        String(description).trim(),
        parsedHighlights,
        asDbBool(popular),
        Number(sort_order) || 100,
        id
      ]
    );

    res.json({ success: true, courses: (await getPublicData()).courses });
  } catch (err) {
    console.error('Error updating course:', err);
    res.status(500).json({ error: 'Failed to update course' });
  }
});

app.delete('/api/admin/courses/:id', requireAdmin, async (req, res) => {
  try {
    await queryRun('DELETE FROM courses WHERE id = ?', [Number(req.params.id)]);
    res.json({ success: true, courses: (await getPublicData()).courses });
  } catch {
    res.status(500).json({ error: 'Failed to delete course' });
  }
});

// ================= ADMIN FEES CRUD =================

app.post('/api/admin/fees', requireAdmin, async (req, res) => {
  try {
    const {
      group_name = 'Classes 5th to 8th',
      course_name,
      monthly_fee = '[To Be Updated by Admin]',
      admission_fee = '[To Be Updated by Admin]',
      study_material_fee = '[To Be Updated by Admin]',
      other_charges = '[To Be Updated by Admin]',
      sort_order = 100
    } = req.body || {};

    if (!course_name) return res.status(400).json({ error: 'Course/Class name is required.' });

    await queryRun(
      'INSERT INTO fees (group_name, course_name, monthly_fee, admission_fee, study_material_fee, other_charges, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        String(group_name).trim(),
        String(course_name).trim(),
        String(monthly_fee).trim(),
        String(admission_fee).trim(),
        String(study_material_fee).trim(),
        String(other_charges).trim(),
        Number(sort_order) || 100
      ]
    );

    res.status(201).json({ success: true, fees: (await getPublicData()).fees });
  } catch {
    res.status(500).json({ error: 'Failed to add fee row' });
  }
});

app.put('/api/admin/fees/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const {
      group_name,
      course_name,
      monthly_fee,
      admission_fee,
      study_material_fee,
      other_charges,
      sort_order = 100
    } = req.body || {};

    await queryRun(
      `UPDATE fees
       SET group_name = ?, course_name = ?, monthly_fee = ?, admission_fee = ?, study_material_fee = ?, other_charges = ?, sort_order = ?
       WHERE id = ?`,
      [
        String(group_name).trim(),
        String(course_name).trim(),
        String(monthly_fee).trim(),
        String(admission_fee).trim(),
        String(study_material_fee).trim(),
        String(other_charges).trim(),
        Number(sort_order) || 100,
        id
      ]
    );

    res.json({ success: true, fees: (await getPublicData()).fees });
  } catch {
    res.status(500).json({ error: 'Failed to update fee structure' });
  }
});

app.delete('/api/admin/fees/:id', requireAdmin, async (req, res) => {
  try {
    await queryRun('DELETE FROM fees WHERE id = ?', [Number(req.params.id)]);
    res.json({ success: true, fees: (await getPublicData()).fees });
  } catch {
    res.status(500).json({ error: 'Failed to delete fee entry' });
  }
});

// ================= ADMIN FACULTY CRUD =================

app.post('/api/admin/faculty', requireAdmin, async (req, res) => {
  try {
    const {
      name,
      role,
      department = '',
      qualifications = '',
      experience = '',
      bio = '',
      photo_url = '',
      is_placeholder = false
    } = req.body || {};

    if (!name || !role) return res.status(400).json({ error: 'Faculty name and role are required.' });
    const uploaded = await processImageUpload(photo_url, 'faculty', uploadsDir);

    await queryRun(
      'INSERT INTO faculty (name, role, department, qualifications, experience, bio, photo_url, photo_public_id, is_placeholder) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        String(name).trim(),
        String(role).trim(),
        String(department).trim(),
        String(qualifications).trim(),
        String(experience).trim(),
        String(bio).trim(),
        uploaded.url,
        uploaded.publicId || '',
        asDbBool(is_placeholder)
      ]
    );

    res.status(201).json({ success: true, faculty: (await getPublicData()).faculty });
  } catch (err) {
    console.error('Error adding faculty:', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to add faculty member' });
  }
});

app.put('/api/admin/faculty/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await queryGet('SELECT photo_url, photo_public_id FROM faculty WHERE id = ?', [id]);
    const {
      name,
      role,
      department = '',
      qualifications = '',
      experience = '',
      bio = '',
      photo_url = '',
      is_placeholder = false
    } = req.body || {};

    const uploaded = await processImageUpload(photo_url, 'faculty', uploadsDir);
    const nextPublicId =
      uploaded.storage === 'cloudinary'
        ? uploaded.publicId
        : uploaded.url === existing?.photo_url
          ? (existing?.photo_public_id || '')
          : '';

    await queryRun(
      `UPDATE faculty
       SET name = ?, role = ?, department = ?, qualifications = ?, experience = ?, bio = ?, photo_url = ?, photo_public_id = ?, is_placeholder = ?
       WHERE id = ?`,
      [
        String(name).trim(),
        String(role).trim(),
        String(department).trim(),
        String(qualifications).trim(),
        String(experience).trim(),
        String(bio).trim(),
        uploaded.url,
        nextPublicId,
        asDbBool(is_placeholder),
        id
      ]
    );

    if (existing?.photo_public_id && existing.photo_public_id !== nextPublicId) {
      deleteFromCloudinary(existing.photo_public_id).catch(() => {});
    }

    res.json({ success: true, faculty: (await getPublicData()).faculty });
  } catch (err) {
    console.error('Error updating faculty:', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update faculty profile' });
  }
});

app.delete('/api/admin/faculty/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await queryGet('SELECT photo_public_id FROM faculty WHERE id = ?', [id]);
    await queryRun('DELETE FROM faculty WHERE id = ?', [id]);
    if (existing?.photo_public_id) {
      deleteFromCloudinary(existing.photo_public_id).catch(() => {});
    }
    res.json({ success: true, faculty: (await getPublicData()).faculty });
  } catch {
    res.status(500).json({ error: 'Failed to delete faculty profile' });
  }
});

// ================= ADMIN GALLERY CRUD =================

app.post('/api/admin/gallery', requireAdmin, async (req, res) => {
  try {
    const {
      title,
      category = 'Classroom Activities',
      description = '',
      image_url = '',
      is_placeholder = false
    } = req.body || {};

    if (!title) return res.status(400).json({ error: 'Gallery item title is required.' });
    const uploaded = await processImageUpload(image_url, 'gallery', uploadsDir);

    await queryRun(
      'INSERT INTO gallery (title, category, description, image_url, image_public_id, is_placeholder) VALUES (?, ?, ?, ?, ?, ?)',
      [
        String(title).trim(),
        String(category).trim(),
        String(description).trim(),
        uploaded.url,
        uploaded.publicId || '',
        asDbBool(uploaded.url ? false : is_placeholder)
      ]
    );

    res.status(201).json({ success: true, gallery: (await getPublicData()).gallery });
  } catch (err) {
    console.error('Error uploading gallery item:', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to add gallery item' });
  }
});

app.put('/api/admin/gallery/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await queryGet('SELECT image_url, image_public_id FROM gallery WHERE id = ?', [id]);
    const {
      title,
      category,
      description = '',
      image_url = '',
      is_placeholder = false
    } = req.body || {};

    const uploaded = await processImageUpload(image_url, 'gallery', uploadsDir);
    const nextPublicId =
      uploaded.storage === 'cloudinary'
        ? uploaded.publicId
        : uploaded.url === existing?.image_url
          ? (existing?.image_public_id || '')
          : '';

    await queryRun(
      `UPDATE gallery
       SET title = ?, category = ?, description = ?, image_url = ?, image_public_id = ?, is_placeholder = ?
       WHERE id = ?`,
      [
        String(title).trim(),
        String(category).trim(),
        String(description).trim(),
        uploaded.url,
        nextPublicId,
        asDbBool(uploaded.url ? false : is_placeholder),
        id
      ]
    );

    if (existing?.image_public_id && existing.image_public_id !== nextPublicId) {
      deleteFromCloudinary(existing.image_public_id).catch(() => {});
    }

    res.json({ success: true, gallery: (await getPublicData()).gallery });
  } catch (err) {
    console.error('Error updating gallery item:', err);
    res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update gallery item' });
  }
});

app.delete('/api/admin/gallery/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await queryGet('SELECT image_public_id FROM gallery WHERE id = ?', [id]);
    await queryRun('DELETE FROM gallery WHERE id = ?', [id]);
    if (existing?.image_public_id) {
      deleteFromCloudinary(existing.image_public_id).catch(() => {});
    }
    res.json({ success: true, gallery: (await getPublicData()).gallery });
  } catch {
    res.status(500).json({ error: 'Failed to delete gallery item' });
  }
});

// ================= ADMIN TESTIMONIALS CRUD =================

app.post('/api/admin/testimonials', requireAdmin, async (req, res) => {
  try {
    const {
      author_name,
      author_role = 'Student',
      course_tag = 'School Education',
      content,
      rating = 5,
      is_placeholder = false
    } = req.body || {};

    if (!author_name || !content) return res.status(400).json({ error: 'Author name and feedback content are required.' });

    await queryRun(
      'INSERT INTO testimonials (author_name, author_role, course_tag, content, rating, is_placeholder) VALUES (?, ?, ?, ?, ?, ?)',
      [
        String(author_name).trim(),
        String(author_role).trim(),
        String(course_tag).trim(),
        String(content).trim(),
        Number(rating) || 5,
        asDbBool(is_placeholder)
      ]
    );

    res.status(201).json({ success: true, testimonials: (await getPublicData()).testimonials });
  } catch {
    res.status(500).json({ error: 'Failed to add testimonial' });
  }
});

app.put('/api/admin/testimonials/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const {
      author_name,
      author_role,
      course_tag,
      content,
      rating = 5,
      is_placeholder = false
    } = req.body || {};

    await queryRun(
      `UPDATE testimonials
       SET author_name = ?, author_role = ?, course_tag = ?, content = ?, rating = ?, is_placeholder = ?
       WHERE id = ?`,
      [
        String(author_name).trim(),
        String(author_role).trim(),
        String(course_tag).trim(),
        String(content).trim(),
        Number(rating) || 5,
        asDbBool(is_placeholder),
        id
      ]
    );

    res.json({ success: true, testimonials: (await getPublicData()).testimonials });
  } catch {
    res.status(500).json({ error: 'Failed to update testimonial' });
  }
});

app.delete('/api/admin/testimonials/:id', requireAdmin, async (req, res) => {
  try {
    await queryRun('DELETE FROM testimonials WHERE id = ?', [Number(req.params.id)]);
    res.json({ success: true, testimonials: (await getPublicData()).testimonials });
  } catch {
    res.status(500).json({ error: 'Failed to delete testimonial' });
  }
});

// ================= ADMIN ENQUIRIES MANAGEMENT =================

app.get('/api/admin/enquiries', requireAdmin, async (req, res) => {
  try {
    const enquiries = (await queryAll('SELECT * FROM enquiries ORDER BY id DESC')).map(e => ({
      ...e,
      id: Number(e.id)
    }));
    res.json({ enquiries });
  } catch {
    res.status(500).json({ error: 'Failed to fetch enquiries' });
  }
});

app.put('/api/admin/enquiries/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { status } = req.body || {};
    await queryRun('UPDATE enquiries SET status = ? WHERE id = ?', [String(status || 'Contacted'), id]);
    const enquiries = (await queryAll('SELECT * FROM enquiries ORDER BY id DESC')).map(e => ({
      ...e,
      id: Number(e.id)
    }));
    res.json({ success: true, enquiries });
  } catch {
    res.status(500).json({ error: 'Failed to update enquiry status' });
  }
});

app.delete('/api/admin/enquiries/:id', requireAdmin, async (req, res) => {
  try {
    await queryRun('DELETE FROM enquiries WHERE id = ?', [Number(req.params.id)]);
    const enquiries = (await queryAll('SELECT * FROM enquiries ORDER BY id DESC')).map(e => ({
      ...e,
      id: Number(e.id)
    }));
    res.json({ success: true, enquiries });
  } catch {
    res.status(500).json({ error: 'Failed to delete enquiry' });
  }
});

// Return JSON 404 for unknown API routes (never serve HTML)
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// ================= FRONTEND SERVING (VITE / STATIC) =================

async function startServer() {
  await initDb();

  const distPath = path.join(__dirname, '..', 'dist');
  const useStaticDist = process.env.VITE_DEV !== 'true' && fs.existsSync(path.join(distPath, 'index.html'));

  if (useStaticDist) {
    app.use(express.static(distPath));
    app.use((req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, () => {
    console.log(`Vedanta Institute Server running at http://localhost:${PORT}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
