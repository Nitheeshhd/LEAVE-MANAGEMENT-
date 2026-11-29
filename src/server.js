import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildDashboardData } from './analytics.js';
import { createToken, extractToken, hashPassword, verifyPassword, verifyToken } from './auth.js';
import { getDb } from './db.js';
import { calculateLeaveDuration } from './leave-utils.js';
import {
  dispatchCancellationEmails,
  dispatchOutcomeEmail,
  dispatchPasswordResetEmail,
  dispatchReminderEmail,
  dispatchSubmissionEmails,
  getSanitizedMailSettings,
  resolveApprovers,
  saveMailSettings,
  setupEtherealMail,
  testMailConnection,
} from './mailer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...extraHeaders,
  });
  res.end(payload);
}

function buildSessionCookie(token, maxAgeSeconds, req) {
  const proto = req.headers?.['x-forwarded-proto'] || '';
  const isHttps = proto.includes('https') || process.env.NODE_ENV === 'production';
  const secureFlag = isHttps ? '; Secure' : '';
  return `lp_token=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}${secureFlag}`;
}

function sanitizeUser(user) {
  if (!user) return null;
  const { password_hash, ...safe } = user;
  return safe;
}

function slugifyCompany(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function getAppUrl(req) {
  if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL;
  const proto = String(req.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost:3000';
  return `${proto}://${host}`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function calculateInclusiveDays(startDateStr, endDateStr) {
  const start = new Date(`${startDateStr}T00:00:00Z`);
  const end = new Date(`${endDateStr}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return null;
  }
  const diffMs = end.getTime() - start.getTime();
  if (diffMs < 0) return -1;
  return Math.floor(diffMs / (1000 * 60 * 60 * 24)) + 1;
}

async function authenticate(req, db) {
  const token = extractToken(req);
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload) return null;
  const user = await db.queryOne(
    `SELECT u.*, c.name AS company_name, c.code AS company_code
     FROM users u
     JOIN companies c ON c.id = u.company_id
     WHERE u.id = ?`,
    [payload.sub]
  );
  return user || null;
}

async function createNotification(db, { companyId, userId, leaveId = null, title, message, type = 'info' }) {
  const now = new Date().toISOString();
  const res = await db.execute(
    `INSERT INTO notifications (company_id, user_id, leave_id, title, message, type, is_read, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    [companyId, userId, leaveId, title, message, type, now]
  );
  return {
    id: res.lastInsertRowid,
    company_id: companyId,
    user_id: userId,
    leave_id: leaveId,
    title,
    message,
    type,
    is_read: 0,
    created_at: now,
  };
}

async function recordAuditLog(db, { companyId, actor, action, targetType = '', targetId = null, details = '' }) {
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO audit_logs (company_id, actor_id, actor_name, actor_role, action, target_type, target_id, details, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      companyId,
      actor?.id || null,
      actor?.name || 'System',
      actor?.role || 'system',
      action,
      targetType,
      targetId,
      details,
      now,
    ]
  );
}

/**
 * Resolve and persist a leave approval/rejection/ignore decision from HR or Manager.
 */
async function applyReviewerDecision(db, { leave, reviewer, decision, comment = '', appUrl = 'http://localhost:3000' }) {
  const now = new Date().toISOString();
  const normalizedDecision = decision.toLowerCase();
  const reviewerRole = reviewer.role;

  if (!['approve', 'reject', 'ignore'].includes(normalizedDecision)) {
    return { error: 'Decision must be approve, reject, or ignore.', status: 400 };
  }
  if (leave.company_id !== reviewer.company_id) {
    return { error: 'Cross-company access denied.', status: 403 };
  }
  if (leave.user_id === reviewer.id) {
    return { error: 'You cannot approve or reject your own leave request.', status: 403 };
  }
  if (leave.overall_status !== 'pending') {
    return { error: `This leave request is already ${leave.overall_status}.`, status: 409 };
  }

  let nextHrStatus = leave.hr_status;
  let nextHrId = leave.hr_reviewer_id;
  let nextHrName = leave.hr_reviewer_name;
  let nextHrComment = leave.hr_comment || '';
  let nextHrActed = leave.hr_acted_at;

  let nextMgrStatus = leave.manager_status;
  let nextMgrId = leave.manager_reviewer_id;
  let nextMgrName = leave.manager_reviewer_name;
  let nextMgrComment = leave.manager_comment || '';
  let nextMgrActed = leave.manager_acted_at;

  const mappedStatus = normalizedDecision === 'approve'
    ? 'approved'
    : normalizedDecision === 'ignore'
      ? 'ignored'
      : 'rejected';

  if (reviewerRole === 'hr') {
    if (leave.department.trim().toLowerCase() !== reviewer.department.trim().toLowerCase()) {
      return {
        error: `HR can only review leaves from their belonging department (${reviewer.department}).`,
        status: 403,
      };
    }
    if (leave.hr_status !== 'pending') {
      return { error: `HR has already ${leave.hr_status} this request.`, status: 409 };
    }
    nextHrStatus = mappedStatus;
    nextHrId = reviewer.id;
    nextHrName = reviewer.name;
    nextHrComment = comment.trim();
    nextHrActed = now;
  } else if (reviewerRole === 'manager') {
    if (leave.manager_status !== 'pending') {
      return { error: `Manager has already ${leave.manager_status} this request.`, status: 409 };
    }
    nextMgrStatus = mappedStatus;
    nextMgrId = reviewer.id;
    nextMgrName = reviewer.name;
    nextMgrComment = comment.trim();
    nextMgrActed = now;
  } else {
    return { error: 'Only HR or Manager can act on leave requests.', status: 403 };
  }

  let nextOverallStatus = 'pending';
  if (nextHrStatus === 'rejected' || nextHrStatus === 'ignored' || nextMgrStatus === 'rejected' || nextMgrStatus === 'ignored') {
    nextOverallStatus = 'rejected';
  } else if (nextHrStatus === 'approved' && nextMgrStatus === 'approved') {
    nextOverallStatus = 'approved';
  }

  await db.execute(
    `UPDATE leaves
     SET
       hr_status = ?, hr_reviewer_id = ?, hr_reviewer_name = ?, hr_comment = ?, hr_acted_at = ?,
       manager_status = ?, manager_reviewer_id = ?, manager_reviewer_name = ?, manager_comment = ?, manager_acted_at = ?,
       overall_status = ?, updated_at = ?
     WHERE id = ? AND company_id = ?`,
    [
      nextHrStatus, nextHrId, nextHrName, nextHrComment, nextHrActed,
      nextMgrStatus, nextMgrId, nextMgrName, nextMgrComment, nextMgrActed,
      nextOverallStatus, now, leave.id, reviewer.company_id,
    ]
  );

  const updatedLeave = await db.queryOne('SELECT * FROM leaves WHERE id = ? AND company_id = ?', [leave.id, reviewer.company_id]);
  let outcomeEmail = null;
  let outcomeNotification = null;

  if (nextOverallStatus === 'approved') {
    outcomeNotification = await createNotification(db, {
      companyId: updatedLeave.company_id,
      userId: updatedLeave.user_id,
      leaveId: updatedLeave.id,
      title: 'Leave Approved',
      message: `Your leave was approved! (${updatedLeave.reason_category}: ${updatedLeave.start_date} to ${updatedLeave.end_date}). Confirmed by both HR (${updatedLeave.hr_reviewer_name}) and Manager (${updatedLeave.manager_reviewer_name}).`,
      type: 'success',
    });
    outcomeEmail = await dispatchOutcomeEmail(db, updatedLeave, 'approved', '', appUrl);
  } else if (nextOverallStatus === 'rejected') {
    const actionWord = mappedStatus === 'ignored' ? 'ignored' : 'rejected';
    const actorLabel = `${reviewerRole.toUpperCase()} (${reviewer.name})`;
    const noteText = comment.trim() ? ` Note: ${comment.trim()}` : '';
    outcomeNotification = await createNotification(db, {
      companyId: updatedLeave.company_id,
      userId: updatedLeave.user_id,
      leaveId: updatedLeave.id,
      title: 'Leave Rejected',
      message: `Your leave was rejected (${updatedLeave.reason_category}: ${updatedLeave.start_date} to ${updatedLeave.end_date}) because it was ${actionWord} by ${actorLabel}.${noteText}`,
      type: 'danger',
    });
    outcomeEmail = await dispatchOutcomeEmail(db, updatedLeave, 'rejected', comment.trim(), appUrl);
  } else {
    const waitingFor = nextHrStatus === 'approved' ? 'Manager' : 'HR';
    outcomeNotification = await createNotification(db, {
      companyId: updatedLeave.company_id,
      userId: updatedLeave.user_id,
      leaveId: updatedLeave.id,
      title: `${reviewerRole.toUpperCase()} Confirmed Leave`,
      message: `${reviewer.name} (${reviewerRole.toUpperCase()}) approved your leave #${updatedLeave.id}. Awaiting ${waitingFor} confirmation.`,
      type: 'info',
    });
  }

  await recordAuditLog(db, {
    companyId: reviewer.company_id,
    actor: reviewer,
    action: `leave_${mappedStatus}`,
    targetType: 'leave',
    targetId: updatedLeave.id,
    details: `${reviewer.name} (${reviewerRole}) marked leave #${updatedLeave.id} for ${updatedLeave.applicant_name} as ${mappedStatus}. Overall: ${nextOverallStatus}.`,
  });

  return {
    leave: updatedLeave,
    notification: outcomeNotification,
    email: outcomeEmail,
  };
}

function toCsv(rows) {
  const headers = [
    'id', 'applicant_name', 'applicant_email', 'applicant_role', 'department',
    'reason_category', 'reason_details', 'start_date', 'end_date', 'days',
    'hr_status', 'hr_reviewer_name', 'manager_status', 'manager_reviewer_name',
    'overall_status', 'created_at',
  ];
  const escCsv = (val) => `"${String(val ?? '').replaceAll('"', '""')}"`;
  const lines = [headers.join(',')];
  for (const r of rows) {
    lines.push(headers.map((h) => escCsv(r[h])).join(','));
  }
  return lines.join('\r\n');
}

export function createAppServer({ dbPath } = {}) {
  const dbPromise = getDb(dbPath);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname;

    try {
      const db = await dbPromise;

      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, engine: db.dialect, time: new Date().toISOString() });
      }

      // ─── AUTH: SIGN UP (WITH MULTI-COMPANY WORKSPACE) ───────────────
      if (pathname === '/api/auth/signup' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const companyNameInput = String(body.companyName || '').trim() || 'Default Organization';
        const companyCode = slugifyCompany(companyNameInput);
        const name = String(body.name || '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const role = String(body.role || '').trim().toLowerCase();
        const rawDepartment = String(body.department || '').trim();
        const department = role === 'manager' ? (rawDepartment || 'All Departments') : rawDepartment;
        const password = String(body.password || '');

        if (!companyCode || companyCode.length < 2) {
          return sendJson(res, 400, { error: 'Please enter a valid company or workspace name.' });
        }
        if (!name || name.length < 2) {
          return sendJson(res, 400, { error: 'Please enter your full name (at least 2 characters).' });
        }
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return sendJson(res, 400, { error: 'Please enter a valid email address.' });
        }
        if (!['employee', 'hr', 'manager'].includes(role)) {
          return sendJson(res, 400, { error: 'Role must be employee, hr, or manager.' });
        }
        if (role !== 'manager' && (!department || department.length < 2)) {
          return sendJson(res, 400, { error: 'Please select or enter your department.' });
        }
        if (password.length < 6) {
          return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
        }

        const existing = await db.queryOne('SELECT id FROM users WHERE LOWER(email) = LOWER(?)', [email]);
        if (existing) {
          return sendJson(res, 409, { error: 'An account with this email already exists. Please log in.' });
        }

        const now = new Date().toISOString();
        let company = await db.queryOne(
          'SELECT * FROM companies WHERE LOWER(code) = LOWER(?) OR LOWER(name) = LOWER(?)',
          [companyCode, companyNameInput]
        );
        let createdNewCompany = false;
        if (!company) {
          const compRes = await db.execute(
            'INSERT INTO companies (name, code, created_at) VALUES (?, ?, ?)',
            [companyNameInput, companyCode, now]
          );
          company = await db.queryOne('SELECT * FROM companies WHERE id = ?', [compRes.lastInsertRowid]);
          createdNewCompany = true;
        }

        const passwordHash = hashPassword(password);
        const result = await db.execute(
          `INSERT INTO users (company_id, name, email, role, department, password_hash, annual_leave_quota, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 24, ?)`,
          [company.id, name, email, role, department, passwordHash, now]
        );

        const createdUser = await db.queryOne(
          `SELECT u.*, c.name AS company_name, c.code AS company_code
           FROM users u
           JOIN companies c ON c.id = u.company_id
           WHERE u.id = ?`,
          [result.lastInsertRowid]
        );
        const token = createToken(createdUser);

        await createNotification(db, {
          companyId: company.id,
          userId: createdUser.id,
          title: `Welcome to ${company.name}, ${createdUser.name}!`,
          message: `Signed up as ${createdUser.role.toUpperCase()} in ${createdUser.department} (${company.code}). Your email (${createdUser.email}) is connected for leave notifications.`,
          type: 'info',
        });

        await recordAuditLog(db, {
          companyId: company.id,
          actor: createdUser,
          action: createdNewCompany ? 'company_and_user_created' : 'user_signup',
          targetType: 'user',
          targetId: createdUser.id,
          details: `${createdUser.name} joined ${company.name} (${company.code}) as ${createdUser.role} in ${createdUser.department}.`,
        });

        return sendJson(
          res,
          201,
          { user: sanitizeUser(createdUser), token },
          { 'Set-Cookie': buildSessionCookie(token, 604800, req) }
        );
      }

      // ─── AUTH: LOGIN ────────────────────────────────────────────────
      if (pathname === '/api/auth/login' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        if (!email || !password) {
          return sendJson(res, 400, { error: 'Email and password are required.' });
        }

        const user = await db.queryOne(
          `SELECT u.*, c.name AS company_name, c.code AS company_code
           FROM users u
           JOIN companies c ON c.id = u.company_id
           WHERE LOWER(u.email) = LOWER(?)`,
          [email]
        );
        if (!user || !verifyPassword(password, user.password_hash)) {
          return sendJson(res, 401, { error: 'Invalid email or password.' });
        }

        const token = createToken(user);
        return sendJson(
          res,
          200,
          { user: sanitizeUser(user), token },
          { 'Set-Cookie': buildSessionCookie(token, 604800, req) }
        );
      }

      // ─── AUTH: LOGOUT ───────────────────────────────────────────────
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': buildSessionCookie('', 0, req) }
        );
      }

      // ─── AUTH: ME ───────────────────────────────────────────────────
      if (pathname === '/api/auth/me' && req.method === 'GET') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        return sendJson(res, 200, { user: sanitizeUser(user) });
      }

      // ─── AUTH: FORGOT & RESET PASSWORD VIA CONNECTED MAIL ───────────
      if (pathname === '/api/auth/forgot-password' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        if (!email) {
          return sendJson(res, 400, { error: 'Please enter your account email address.' });
        }

        const user = await db.queryOne('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [email]);
        if (!user) {
          return sendJson(res, 404, { error: 'No account found with this email address.' });
        }

        const code = String(crypto.randomInt(100000, 1000000));
        const codeHash = crypto.createHash('sha256').update(code, 'utf8').digest('hex');
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();

        await db.execute(
          `INSERT INTO password_resets (company_id, user_id, email, code_hash, expires_at, used, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)`,
          [user.company_id, user.id, user.email, codeHash, expiresAt, now.toISOString()]
        );

        try {
          const mailResult = await dispatchPasswordResetEmail(db, user, code);
          if (!mailResult.delivered) {
            return sendJson(res, 400, {
              error: 'Your company mail server is not connected yet. Ask HR or Manager to connect Gmail/SMTP/Ethereal in Mail Settings.',
            });
          }
          return sendJson(res, 200, {
            ok: true,
            message: `Verification code sent to ${user.email}.`,
            previewUrl: mailResult.previewUrl || '',
          });
        } catch (err) {
          return sendJson(res, 502, { error: `Failed to send reset email: ${err.message}` });
        }
      }

      if (pathname === '/api/auth/reset-password' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const code = String(body.code || '').trim();
        const newPassword = String(body.newPassword || '');

        if (!email || !code || newPassword.length < 6) {
          return sendJson(res, 400, { error: 'Email, 6-digit code, and new password (min 6 chars) are required.' });
        }

        const user = await db.queryOne('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [email]);
        if (!user) {
          return sendJson(res, 404, { error: 'Account not found.' });
        }

        const codeHash = crypto.createHash('sha256').update(code, 'utf8').digest('hex');
        const nowIso = new Date().toISOString();
        const resetRow = await db.queryOne(
          `SELECT * FROM password_resets
           WHERE user_id = ? AND code_hash = ? AND used = 0 AND expires_at > ?
           ORDER BY id DESC LIMIT 1`,
          [user.id, codeHash, nowIso]
        );
        if (!resetRow) {
          return sendJson(res, 400, { error: 'Invalid or expired reset code.' });
        }

        await db.execute('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), user.id]);
        await db.execute('UPDATE password_resets SET used = 1 WHERE id = ?', [resetRow.id]);
        await recordAuditLog(db, {
          companyId: user.company_id,
          actor: user,
          action: 'password_reset',
          targetType: 'user',
          targetId: user.id,
          details: `${user.name} reset their account password via email verification.`,
        });

        return sendJson(res, 200, { ok: true, message: 'Password updated! You can now log in.' });
      }

      // ─── MAIL CONNECTION SETTINGS (COMPANY-SCOPED & ENCRYPTED) ──────
      if (pathname === '/api/mail/settings' && req.method === 'GET') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        return sendJson(res, 200, { settings: await getSanitizedMailSettings(db, user.company_id) });
      }

      if (pathname === '/api/mail/settings' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        const body = await readJsonBody(req);
        try {
          const settings = await saveMailSettings(db, user.company_id, body);
          await recordAuditLog(db, {
            companyId: user.company_id,
            actor: user,
            action: 'mail_settings_updated',
            targetType: 'mail_settings',
            targetId: user.company_id,
            details: `Mail connection updated to provider ${settings.provider} (${settings.host}:${settings.port}). Password encrypted at rest.`,
          });
          return sendJson(res, 200, { settings });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (pathname === '/api/mail/ethereal' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        try {
          const settings = await setupEtherealMail(db, user.company_id);
          await recordAuditLog(db, {
            companyId: user.company_id,
            actor: user,
            action: 'mail_ethereal_connected',
            targetType: 'mail_settings',
            targetId: user.company_id,
            details: `Ethereal SMTP inbox configured (${settings.user}).`,
          });
          return sendJson(res, 200, { settings });
        } catch (err) {
          return sendJson(res, 502, { error: `Could not create Ethereal mail account: ${err.message}` });
        }
      }

      if (pathname === '/api/mail/test' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        const body = await readJsonBody(req);
        const toEmail = String(body.toEmail || user.email).trim();
        try {
          const result = await testMailConnection(db, user.company_id, toEmail);
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 400, { error: `Mail connection failed: ${err.message}` });
        }
      }

      // ─── COMPANY AUDIT & DATA EXPORT (ISOLATED TENANT & DEPT) ───────
      if (pathname === '/api/company/audit' && req.method === 'GET') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        if (!['hr', 'manager'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only HR or Manager can view company audit logs and backups.' });
        }

        const isMgr = user.role === 'manager';
        const logs = isMgr
          ? await db.queryAll(
              `SELECT * FROM audit_logs
               WHERE company_id = ?
               ORDER BY created_at DESC, id DESC
               LIMIT 50`,
              [user.company_id]
            )
          : await db.queryAll(
              `SELECT * FROM audit_logs
               WHERE company_id = ? AND (actor_id = ? OR LOWER(details) LIKE LOWER(?))
               ORDER BY created_at DESC, id DESC
               LIMIT 50`,
              [user.company_id, user.id, `%${user.department}%`]
            );
        const userCountRow = isMgr
          ? await db.queryOne('SELECT COUNT(*) AS cnt FROM users WHERE company_id = ?', [user.company_id])
          : await db.queryOne('SELECT COUNT(*) AS cnt FROM users WHERE company_id = ? AND LOWER(department) = LOWER(?)', [user.company_id, user.department]);
        const leaveCountRow = isMgr
          ? await db.queryOne('SELECT COUNT(*) AS cnt FROM leaves WHERE company_id = ?', [user.company_id])
          : await db.queryOne('SELECT COUNT(*) AS cnt FROM leaves WHERE company_id = ? AND LOWER(department) = LOWER(?)', [user.company_id, user.department]);
        const emailCountRow = isMgr
          ? await db.queryOne('SELECT COUNT(*) AS cnt FROM emails WHERE company_id = ?', [user.company_id])
          : await db.queryOne(
              `SELECT COUNT(*) AS cnt FROM emails
               WHERE company_id = ? AND (
                 LOWER(to_email) = LOWER(?)
                 OR leave_id IN (SELECT id FROM leaves WHERE company_id = ? AND LOWER(department) = LOWER(?))
               )`,
              [user.company_id, user.email, user.company_id, user.department]
            );

        const dashboard = await buildDashboardData(db, user);
        return sendJson(res, 200, {
          company: {
            id: user.company_id,
            name: user.company_name,
            code: user.company_code,
            scopeLabel: isMgr ? 'All Departments' : `${user.department} Department`,
            excludeWeekends: dashboard.excludeWeekends,
          },
          database: {
            engine: db.dialect,
            encryptedMailVault: 'AES-256-GCM',
            tenantIsolated: true,
            userCount: Number(userCountRow.cnt),
            leaveCount: Number(leaveCountRow.cnt),
            emailCount: Number(emailCountRow.cnt),
          },
          payroll: dashboard.payroll,
          holidays: dashboard.holidays,
          auditLogs: logs,
        });
      }

      // ─── COMPANY WEEKEND POLICY & HOLIDAYS ──────────────────────────
      if (pathname === '/api/company/policy' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        if (!['hr', 'manager'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only HR or Manager can update leave policy.' });
        }

        const body = await readJsonBody(req);
        const excludeWeekends = body.excludeWeekends ? 1 : 0;
        await db.execute('UPDATE companies SET exclude_weekends = ? WHERE id = ?', [excludeWeekends, user.company_id]);
        await recordAuditLog(db, {
          companyId: user.company_id,
          actor: user,
          action: 'policy_updated',
          targetType: 'company',
          targetId: user.company_id,
          details: `Weekend exclusion set to ${excludeWeekends ? 'ON (Sat/Sun excluded)' : 'OFF'}.`,
        });
        return sendJson(res, 200, { excludeWeekends: Boolean(excludeWeekends) });
      }

      if (pathname === '/api/holidays' && req.method === 'GET') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        const holidays = await db.queryAll(
          'SELECT id, holiday_date, name FROM holidays WHERE company_id = ? ORDER BY holiday_date ASC',
          [user.company_id]
        );
        return sendJson(res, 200, { holidays });
      }

      if (pathname === '/api/holidays' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        if (!['hr', 'manager'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only HR or Manager can add company holidays.' });
        }

        const body = await readJsonBody(req);
        const holidayDate = String(body.holidayDate || '').trim();
        const name = String(body.name || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(holidayDate)) {
          return sendJson(res, 400, { error: 'Valid holiday date (YYYY-MM-DD) is required.' });
        }
        if (!name || name.length < 2) {
          return sendJson(res, 400, { error: 'Holiday name is required.' });
        }

        const existing = await db.queryOne(
          'SELECT id FROM holidays WHERE company_id = ? AND holiday_date = ?',
          [user.company_id, holidayDate]
        );
        if (existing) {
          return sendJson(res, 409, { error: 'A holiday already exists on this date.' });
        }

        const resIns = await db.execute(
          'INSERT INTO holidays (company_id, holiday_date, name, created_at) VALUES (?, ?, ?, ?)',
          [user.company_id, holidayDate, name, new Date().toISOString()]
        );
        const holiday = await db.queryOne('SELECT id, holiday_date, name FROM holidays WHERE id = ?', [resIns.lastInsertRowid]);
        await recordAuditLog(db, {
          companyId: user.company_id,
          actor: user,
          action: 'holiday_added',
          targetType: 'holiday',
          targetId: holiday.id,
          details: `Added company holiday ${holiday.name} (${holiday.holiday_date}).`,
        });
        return sendJson(res, 201, { holiday });
      }

      const holidayDelMatch = pathname.match(/^\/api\/holidays\/(\d+)$/);
      if (holidayDelMatch && req.method === 'DELETE') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        if (!['hr', 'manager'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only HR or Manager can remove holidays.' });
        }

        const holId = Number(holidayDelMatch[1]);
        await db.execute('DELETE FROM holidays WHERE id = ? AND company_id = ?', [holId, user.company_id]);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/company/export' && req.method === 'GET') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        if (!['hr', 'manager'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only HR or Manager can export company data backups.' });
        }

        const isMgr = user.role === 'manager';
        const format = reqUrl.searchParams.get('format') === 'csv' ? 'csv' : 'json';
        const company = await db.queryOne('SELECT * FROM companies WHERE id = ?', [user.company_id]);
        const leaves = isMgr
          ? await db.queryAll('SELECT * FROM leaves WHERE company_id = ? ORDER BY id ASC', [user.company_id])
          : await db.queryAll(
              'SELECT * FROM leaves WHERE company_id = ? AND LOWER(department) = LOWER(?) ORDER BY id ASC',
              [user.company_id, user.department]
            );

        await recordAuditLog(db, {
          companyId: user.company_id,
          actor: user,
          action: 'data_exported',
          targetType: 'company',
          targetId: user.company_id,
          details: `Exported ${company.code} (${isMgr ? 'all departments' : user.department}) backup (${format.toUpperCase()}).`,
        });

        if (format === 'csv') {
          const csv = toCsv(leaves);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${company.code}-leaves-backup.csv"`,
            'Cache-Control': 'no-store',
          });
          return res.end(csv);
        }

        const users = isMgr
          ? await db.queryAll(
              'SELECT id, company_id, name, email, role, department, annual_leave_quota, created_at FROM users WHERE company_id = ? ORDER BY id ASC',
              [user.company_id]
            )
          : await db.queryAll(
              'SELECT id, company_id, name, email, role, department, annual_leave_quota, created_at FROM users WHERE company_id = ? AND LOWER(department) = LOWER(?) ORDER BY id ASC',
              [user.company_id, user.department]
            );
        const emails = isMgr
          ? await db.queryAll(
              'SELECT id, leave_id, to_email, to_name, to_role, subject, event_type, delivery_mode, created_at FROM emails WHERE company_id = ? ORDER BY id ASC',
              [user.company_id]
            )
          : await db.queryAll(
              `SELECT id, leave_id, to_email, to_name, to_role, subject, event_type, delivery_mode, created_at
               FROM emails
               WHERE company_id = ? AND leave_id IN (
                 SELECT id FROM leaves WHERE company_id = ? AND LOWER(department) = LOWER(?)
               )
               ORDER BY id ASC`,
              [user.company_id, user.company_id, user.department]
            );
        const auditLogs = isMgr
          ? await db.queryAll('SELECT * FROM audit_logs WHERE company_id = ? ORDER BY id ASC', [user.company_id])
          : await db.queryAll(
              'SELECT * FROM audit_logs WHERE company_id = ? AND (actor_id = ? OR LOWER(details) LIKE LOWER(?)) ORDER BY id ASC',
              [user.company_id, user.id, `%${user.department}%`]
            );

        const backupPayload = JSON.stringify({
          exportedAt: new Date().toISOString(),
          databaseEngine: db.dialect,
          scope: isMgr ? 'all-departments' : user.department,
          company,
          users,
          leaves,
          emails,
          auditLogs,
        }, null, 2);

        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${company.code}-backup.json"`,
          'Cache-Control': 'no-store',
        });
        return res.end(backupPayload);
      }

      // ─── ADD TEAM MEMBER (HR FOR OWN DEPT, MANAGER FOR ANY DEPT) ───
      if (pathname === '/api/team/members' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        if (!['hr', 'manager'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only HR or Manager can add team members.' });
        }

        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const requestedRole = String(body.role || 'employee').trim().toLowerCase();
        const role = user.role === 'hr' ? 'employee' : requestedRole;
        const department = user.role === 'hr'
          ? user.department
          : String(body.department || '').trim();
        const password = String(body.password || 'Password@123');
        const quota = Math.max(1, Math.min(365, Number(body.annualLeaveQuota || 24) || 24));

        if (!name || name.length < 2) {
          return sendJson(res, 400, { error: 'Please enter member full name (at least 2 characters).' });
        }
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return sendJson(res, 400, { error: 'Please enter a valid work email address.' });
        }
        if (!['employee', 'hr'].includes(role)) {
          return sendJson(res, 400, { error: 'Member role must be employee or hr.' });
        }
        if (!department || department.length < 2) {
          return sendJson(res, 400, { error: 'Please select a department for this member.' });
        }
        if (password.length < 6) {
          return sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
        }

        const existing = await db.queryOne('SELECT id FROM users WHERE LOWER(email) = LOWER(?)', [email]);
        if (existing) {
          return sendJson(res, 409, { error: 'An account with this email already exists.' });
        }

        const now = new Date().toISOString();
        const passwordHash = hashPassword(password);
        const resInsert = await db.execute(
          `INSERT INTO users (company_id, name, email, role, department, password_hash, annual_leave_quota, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [user.company_id, name, email, role, department, passwordHash, quota, now]
        );

        const member = await db.queryOne(
          'SELECT id, company_id, name, email, role, department, annual_leave_quota, created_at FROM users WHERE id = ?',
          [resInsert.lastInsertRowid]
        );

        await createNotification(db, {
          companyId: user.company_id,
          userId: member.id,
          title: `Added to ${user.company_name}`,
          message: `${user.name} (${user.role.toUpperCase()}) added you as ${role.toUpperCase()} in ${department} with ${quota} annual leave days.`,
          type: 'info',
        });

        await recordAuditLog(db, {
          companyId: user.company_id,
          actor: user,
          action: 'member_added',
          targetType: 'user',
          targetId: member.id,
          details: `${user.name} (${user.role}) added ${member.name} (${member.role}, ${member.department}, ${quota}d quota).`,
        });

        return sendJson(res, 201, { member });
      }

      // ─── DIRECTORY (COMPANY & ROLE-DEPARTMENT SCOPED) ───────────────
      if (pathname === '/api/directory' && req.method === 'GET') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });

        const { hrRecipients, managerRecipients } = await resolveApprovers(db, user);
        const allUsers = user.role === 'manager'
          ? await db.queryAll(
              `SELECT id, name, email, role, department
               FROM users
               WHERE company_id = ?
               ORDER BY CASE role WHEN 'manager' THEN 0 WHEN 'hr' THEN 1 ELSE 2 END, department ASC, name ASC`,
              [user.company_id]
            )
          : await db.queryAll(
              `SELECT id, name, email, role, department
               FROM users
               WHERE company_id = ? AND (LOWER(department) = LOWER(?) OR role = 'manager')
               ORDER BY CASE role WHEN 'manager' THEN 0 WHEN 'hr' THEN 1 ELSE 2 END, name ASC`,
              [user.company_id, user.department]
            );

        return sendJson(res, 200, {
          hrRecipients,
          managerRecipients,
          users: allUsers,
        });
      }

      // ─── DASHBOARD & ANALYTICS (COMPANY & DEPT SCOPED) ──────────────
      if (pathname === '/api/dashboard' && req.method === 'GET') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });

        const dashboard = await buildDashboardData(db, user, { scope: 'department' });

        const notifications = await db.queryAll(
          `SELECT * FROM notifications
           WHERE company_id = ? AND user_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT 30`,
          [user.company_id, user.id]
        );

        const emails = user.role === 'manager'
          ? await db.queryAll(
              'SELECT * FROM emails WHERE company_id = ? ORDER BY created_at DESC, id DESC LIMIT 40',
              [user.company_id]
            )
          : await db.queryAll(
              `SELECT * FROM emails
               WHERE company_id = ? AND (
                 LOWER(to_email) = LOWER(?)
                 OR leave_id IN (SELECT id FROM leaves WHERE company_id = ? AND user_id = ?)
                 OR (? = 'hr' AND leave_id IN (
                   SELECT id FROM leaves WHERE company_id = ? AND LOWER(department) = LOWER(?)
                 ))
               )
               ORDER BY created_at DESC, id DESC
               LIMIT 40`,
              [user.company_id, user.email, user.company_id, user.id, user.role, user.company_id, user.department]
            );

        const approvers = await resolveApprovers(db, user);
        const mailSettings = await getSanitizedMailSettings(db, user.company_id);

        return sendJson(res, 200, {
          user: sanitizeUser(user),
          company: {
            id: user.company_id,
            name: user.company_name,
            code: user.company_code,
            engine: db.dialect,
          },
          ...dashboard,
          notifications,
          unreadCount: notifications.filter((n) => !n.is_read).length,
          emails,
          approvers,
          mailSettings,
        });
      }

      // ─── APPLY FOR LEAVE ────────────────────────────────────────────
      if (pathname === '/api/leaves' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });

        if (!['employee', 'hr'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only Employees and HR apply for leave through this workflow.' });
        }

        const body = await readJsonBody(req);
        const reasonCategory = String(body.reasonCategory || '').trim();
        const reasonDetails = String(body.reasonDetails || '').trim();
        const startDate = String(body.startDate || '').trim();
        const endDate = String(body.endDate || '').trim();
        const dayMode = String(body.dayMode || 'full').trim().toLowerCase();

        if (!reasonCategory) {
          return sendJson(res, 400, { error: 'Please select a specific leave reason.' });
        }
        if (!startDate || !endDate) {
          return sendJson(res, 400, { error: 'Please select both start date and end date.' });
        }

        const companyRow = await db.queryOne('SELECT exclude_weekends FROM companies WHERE id = ?', [user.company_id]);
        const holidayRows = await db.queryAll('SELECT holiday_date FROM holidays WHERE company_id = ?', [user.company_id]);
        const duration = calculateLeaveDuration(startDate, endDate, {
          dayMode,
          excludeWeekends: companyRow ? Boolean(companyRow.exclude_weekends) : true,
          holidayDates: holidayRows.map((h) => h.holiday_date),
        });
        if (duration.error) {
          return sendJson(res, 400, { error: duration.error });
        }
        const days = duration.days;

        const { hrRecipients, managerRecipients } = await resolveApprovers(db, user);
        const needsPeerHr = user.role === 'employee' || hrRecipients.length > 0;
        const initialHrStatus = needsPeerHr ? 'pending' : 'approved';
        const initialHrReviewerId = needsPeerHr ? null : user.id;
        const initialHrReviewerName = needsPeerHr ? null : `${user.name} (HR Applicant)`;
        const initialHrActedAt = needsPeerHr ? null : new Date().toISOString();

        const now = new Date().toISOString();
        const insertRes = await db.execute(
          `INSERT INTO leaves (
            company_id, user_id, applicant_name, applicant_email, applicant_role, department,
            reason_category, reason_details, start_date, end_date, days, day_mode,
            hr_status, hr_reviewer_id, hr_reviewer_name, hr_acted_at,
            manager_status, overall_status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?)`,
          [
            user.company_id,
            user.id,
            user.name,
            user.email,
            user.role,
            user.department,
            reasonCategory,
            reasonDetails,
            startDate,
            endDate,
            days,
            duration.dayMode,
            initialHrStatus,
            initialHrReviewerId,
            initialHrReviewerName,
            initialHrActedAt,
            now,
            now,
          ]
        );

        const createdLeave = await db.queryOne('SELECT * FROM leaves WHERE id = ?', [insertRes.lastInsertRowid]);
        const appUrl = getAppUrl(req);
        const mailSummary = await dispatchSubmissionEmails(db, createdLeave, user, appUrl);

        for (const hr of hrRecipients) {
          await createNotification(db, {
            companyId: user.company_id,
            userId: hr.id,
            leaveId: createdLeave.id,
            title: 'New Leave Approval Request',
            message: `${user.name} (${user.department}) requested ${days} day(s) for ${reasonCategory} (${startDate} to ${endDate}).`,
            type: 'warning',
          });
        }
        for (const mgr of managerRecipients) {
          await createNotification(db, {
            companyId: user.company_id,
            userId: mgr.id,
            leaveId: createdLeave.id,
            title: 'New Leave Approval Request',
            message: `${user.name} (${user.role.toUpperCase()}, ${user.department}) requested ${days} day(s) for ${reasonCategory} (${startDate} to ${endDate}).`,
            type: 'warning',
          });
        }

        await recordAuditLog(db, {
          companyId: user.company_id,
          actor: user,
          action: 'leave_submitted',
          targetType: 'leave',
          targetId: createdLeave.id,
          details: `${user.name} requested ${days}d (${duration.dayMode}, ${reasonCategory}: ${startDate} to ${endDate}).`,
        });

        return sendJson(res, 201, {
          leave: createdLeave,
          durationMeta: duration,
          emailsSent: mailSummary.sent,
          notifiedHr: hrRecipients.map((u) => ({ name: u.name, email: u.email })),
          notifiedManagers: managerRecipients.map((u) => ({ name: u.name, email: u.email })),
        });
      }

      // ─── WITHDRAW / CANCEL LEAVE (BY APPLICANT) ─────────────────────
      const cancelMatch = pathname.match(/^\/api\/leaves\/(\d+)\/cancel$/);
      if (cancelMatch && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });

        const leaveId = Number(cancelMatch[1]);
        const leave = await db.queryOne('SELECT * FROM leaves WHERE id = ? AND company_id = ?', [leaveId, user.company_id]);
        if (!leave) {
          return sendJson(res, 404, { error: 'Leave request not found.' });
        }
        if (leave.user_id !== user.id) {
          return sendJson(res, 403, { error: 'You can only withdraw your own leave requests.' });
        }
        if (!['pending', 'approved'].includes(leave.overall_status)) {
          return sendJson(res, 409, { error: `Cannot cancel a leave that is already ${leave.overall_status}.` });
        }

        const today = new Date().toISOString().slice(0, 10);
        if (leave.overall_status === 'approved' && leave.start_date < today) {
          return sendJson(res, 409, { error: 'Cannot withdraw an approved leave whose start date has already passed.' });
        }

        const now = new Date().toISOString();
        await db.execute(
          `UPDATE leaves SET overall_status = 'cancelled', updated_at = ? WHERE id = ? AND company_id = ?`,
          [now, leave.id, user.company_id]
        );
        const updatedLeave = await db.queryOne('SELECT * FROM leaves WHERE id = ?', [leave.id]);

        const appUrl = getAppUrl(req);
        await dispatchCancellationEmails(db, updatedLeave, user, appUrl);
        const { hrRecipients, managerRecipients } = await resolveApprovers(db, user);
        for (const approver of [...hrRecipients, ...managerRecipients]) {
          await createNotification(db, {
            companyId: user.company_id,
            userId: approver.id,
            leaveId: updatedLeave.id,
            title: 'Leave Withdrawn',
            message: `${user.name} (${user.department}) cancelled Leave #${updatedLeave.id} (${updatedLeave.start_date} to ${updatedLeave.end_date}).`,
            type: 'info',
          });
        }
        await recordAuditLog(db, {
          companyId: user.company_id,
          actor: user,
          action: 'leave_cancelled',
          targetType: 'leave',
          targetId: updatedLeave.id,
          details: `${user.name} withdrew leave #${updatedLeave.id} (${updatedLeave.days}d).`,
        });

        return sendJson(res, 200, { leave: updatedLeave });
      }

      // ─── SEND REMINDERS FOR PENDING REQUESTS (BEFORE IGNORED) ───────
      if (pathname === '/api/leaves/send-reminders' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        if (!['hr', 'manager'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only HR or Manager can send pending leave reminders.' });
        }

        const pendingList = user.role === 'manager'
          ? await db.queryAll(
              `SELECT * FROM leaves WHERE company_id = ? AND overall_status = 'pending' ORDER BY start_date ASC`,
              [user.company_id]
            )
          : await db.queryAll(
              `SELECT * FROM leaves WHERE company_id = ? AND LOWER(department) = LOWER(?) AND overall_status = 'pending' ORDER BY start_date ASC`,
              [user.company_id, user.department]
            );

        const appUrl = getAppUrl(req);
        let remindersSent = 0;

        for (const leave of pendingList) {
          const applicant = await db.queryOne('SELECT * FROM users WHERE id = ?', [leave.user_id]);
          if (!applicant) continue;
          const { hrRecipients, managerRecipients } = await resolveApprovers(db, applicant);
          const targets = [];
          if (leave.hr_status === 'pending') targets.push(...hrRecipients);
          if (leave.manager_status === 'pending') targets.push(...managerRecipients);

          for (const target of targets) {
            await dispatchReminderEmail(db, leave, target, appUrl);
            await createNotification(db, {
              companyId: user.company_id,
              userId: target.id,
              leaveId: leave.id,
              title: 'Pending Approval Reminder',
              message: `Reminder: Leave #${leave.id} from ${leave.applicant_name} (${leave.start_date}) needs your action.`,
              type: 'warning',
            });
            remindersSent += 1;
          }
        }

        return sendJson(res, 200, { pendingCount: pendingList.length, remindersSent });
      }

      // ─── APPROVE / REJECT / IGNORE LEAVE ────────────────────────────
      const decisionMatch = pathname.match(/^\/api\/leaves\/(\d+)\/decision$/);
      if (decisionMatch && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });

        const leaveId = Number(decisionMatch[1]);
        const leave = await db.queryOne('SELECT * FROM leaves WHERE id = ?', [leaveId]);
        if (!leave) {
          return sendJson(res, 404, { error: 'Leave request not found.' });
        }

        const body = await readJsonBody(req);
        const result = await applyReviewerDecision(db, {
          leave,
          reviewer: user,
          decision: String(body.decision || ''),
          comment: String(body.comment || ''),
          appUrl: getAppUrl(req),
        });

        if (result.error) {
          return sendJson(res, result.status, { error: result.error });
        }

        return sendJson(res, 200, result);
      }

      // ─── CHECK / PROCESS IGNORED LEAVES PAST START DATE ─────────────
      if (pathname === '/api/leaves/check-ignored' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
        if (!['hr', 'manager'].includes(user.role)) {
          return sendJson(res, 403, { error: 'Only HR or Manager can run ignored-request checks.' });
        }

        const today = new Date().toISOString().slice(0, 10);
        const expiredPending = user.role === 'manager'
          ? await db.queryAll(
              `SELECT * FROM leaves
               WHERE company_id = ? AND overall_status = 'pending' AND start_date < ?`,
              [user.company_id, today]
            )
          : await db.queryAll(
              `SELECT * FROM leaves
               WHERE company_id = ? AND LOWER(department) = LOWER(?) AND overall_status = 'pending' AND start_date < ?`,
              [user.company_id, user.department, today]
            );

        const appUrl = getAppUrl(req);
        const processed = [];
        for (const leave of expiredPending) {
          const now = new Date().toISOString();
          const hrStatus = leave.hr_status === 'pending' ? 'ignored' : leave.hr_status;
          const mgrStatus = leave.manager_status === 'pending' ? 'ignored' : leave.manager_status;

          await db.execute(
            `UPDATE leaves
             SET hr_status = ?, manager_status = ?, overall_status = 'rejected', updated_at = ?
             WHERE id = ? AND company_id = ?`,
            [hrStatus, mgrStatus, now, leave.id, user.company_id]
          );

          const updated = await db.queryOne('SELECT * FROM leaves WHERE id = ?', [leave.id]);
          await createNotification(db, {
            companyId: user.company_id,
            userId: updated.user_id,
            leaveId: updated.id,
            title: 'Leave Rejected',
            message: `Your leave was rejected (${updated.reason_category}: ${updated.start_date} to ${updated.end_date}) because it was ignored past the start date.`,
            type: 'danger',
          });
          await dispatchOutcomeEmail(db, updated, 'rejected', 'Request remained unapproved/ignored past the start date.', appUrl);
          await recordAuditLog(db, {
            companyId: user.company_id,
            actor: user,
            action: 'leave_auto_ignored',
            targetType: 'leave',
            targetId: updated.id,
            details: `Leave #${updated.id} expired past start date (${updated.start_date}) without approval and was rejected.`,
          });
          processed.push(updated);
        }

        return sendJson(res, 200, { processedCount: processed.length, processed });
      }

      // ─── MARK NOTIFICATIONS READ ────────────────────────────────────
      if (pathname === '/api/notifications/read' && req.method === 'POST') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });

        const body = await readJsonBody(req);
        if (body.id) {
          await db.execute(
            'UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ? AND company_id = ?',
            [Number(body.id), user.id, user.company_id]
          );
        } else {
          await db.execute(
            'UPDATE notifications SET is_read = 1 WHERE user_id = ? AND company_id = ?',
            [user.id, user.company_id]
          );
        }
        return sendJson(res, 200, { ok: true });
      }

      // ─── EMAILS OUTBOX (COMPANY & DEPARTMENT SCOPED) ────────────────
      if (pathname === '/api/emails' && req.method === 'GET') {
        const user = await authenticate(req, db);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated' });

        const emails = user.role === 'manager'
          ? await db.queryAll(
              'SELECT * FROM emails WHERE company_id = ? ORDER BY created_at DESC, id DESC LIMIT 60',
              [user.company_id]
            )
          : await db.queryAll(
              `SELECT * FROM emails
               WHERE company_id = ? AND (
                 LOWER(to_email) = LOWER(?)
                 OR leave_id IN (SELECT id FROM leaves WHERE company_id = ? AND user_id = ?)
                 OR (? = 'hr' AND leave_id IN (
                   SELECT id FROM leaves WHERE company_id = ? AND LOWER(department) = LOWER(?)
                 ))
               )
               ORDER BY created_at DESC, id DESC
               LIMIT 60`,
              [user.company_id, user.email, user.company_id, user.id, user.role, user.company_id, user.department]
            );

        return sendJson(res, 200, { emails });
      }

      // ─── STATIC FILE SERVING ────────────────────────────────────────
      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'API endpoint not found' });
      }

      const safePath = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[/\\])+/, '');
      let filePath = path.join(PUBLIC_DIR, safePath);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(PUBLIC_DIR, 'index.html');
      }

      const ext = path.extname(filePath);
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const content = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      });
      res.end(content);
    } catch (err) {
      console.error('Server error:', err);
      sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  });

  if (dbPath) {
    server.on('close', async () => {
      try {
        const db = await dbPromise;
        await db.close();
      } catch {
        // already closed
      }
    });
  }

  return server;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(`LeavePulse Dashboard running at http://localhost:${port}`);
  });
}
