import nodemailer from 'nodemailer';
import { decryptSecret, encryptSecret } from './auth.js';

function escHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Load active SMTP configuration for a specific company (or env var fallback).
 */
export async function getRawMailConfig(db, companyId) {
  const row = await db.queryOne('SELECT * FROM mail_settings WHERE company_id = ?', [companyId]);
  if (row && row.enabled && row.host && row.smtp_user && row.pass) {
    return {
      provider: row.provider,
      host: row.host,
      port: Number(row.port || 587),
      secure: Boolean(row.secure),
      user: row.smtp_user,
      pass: decryptSecret(row.pass),
      fromEmail: row.from_email || row.smtp_user,
      fromName: row.from_name || 'LeavePulse Notifications',
      enabled: true,
      updatedAt: row.updated_at,
    };
  }

  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return {
      provider: process.env.SMTP_PROVIDER || 'custom',
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === 'true' || Number(process.env.SMTP_PORT) === 465,
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
      fromEmail: process.env.SMTP_FROM || process.env.SMTP_USER,
      fromName: process.env.SMTP_FROM_NAME || 'LeavePulse Notifications',
      enabled: true,
      updatedAt: null,
    };
  }

  return {
    provider: row?.provider || 'none',
    host: row?.host || '',
    port: Number(row?.port || 587),
    secure: Boolean(row?.secure),
    user: row?.smtp_user || '',
    pass: row?.pass ? decryptSecret(row.pass) : '',
    fromEmail: row?.from_email || row?.smtp_user || '',
    fromName: row?.from_name || 'LeavePulse Notifications',
    enabled: false,
    updatedAt: row?.updated_at || null,
  };
}

/**
 * Return sanitized mail configuration (never exposing passwords).
 */
export async function getSanitizedMailSettings(db, companyId) {
  const cfg = await getRawMailConfig(db, companyId);
  return {
    provider: cfg.provider,
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    user: cfg.user,
    fromEmail: cfg.fromEmail,
    fromName: cfg.fromName,
    enabled: cfg.enabled,
    hasPassword: Boolean(cfg.pass),
    encryptedAtRest: true,
    updatedAt: cfg.updatedAt,
  };
}

/**
 * Save company-scoped SMTP settings with AES-256-GCM password encryption.
 */
export async function saveMailSettings(db, companyId, input) {
  const existing = await db.queryOne('SELECT * FROM mail_settings WHERE company_id = ?', [companyId]);
  const provider = String(input.provider || 'custom').trim().toLowerCase();

  let host = String(input.host || '').trim();
  let port = Number(input.port || 587);
  let secure = Boolean(input.secure);

  if (provider === 'gmail') {
    host = 'smtp.gmail.com';
    port = Number(input.port || 587);
    secure = port === 465;
  } else if (provider === 'outlook') {
    host = 'smtp.office365.com';
    port = 587;
    secure = false;
  }

  const user = String(input.user || '').trim();
  const passInput = String(input.pass || '').trim();
  const encryptedPass = passInput ? encryptSecret(passInput) : (existing?.pass || '');
  const fromEmail = String(input.fromEmail || user || existing?.from_email || '').trim();
  const fromName = String(input.fromName || existing?.from_name || 'LeavePulse Notifications').trim();
  const enabled = input.enabled === false ? 0 : 1;
  const now = new Date().toISOString();

  if (enabled && (!host || !user || !encryptedPass)) {
    throw new Error('SMTP host, email/username, and password/app-password are required to connect mail.');
  }

  await db.execute(
    `INSERT INTO mail_settings (company_id, provider, host, port, secure, smtp_user, pass, from_email, from_name, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(company_id) DO UPDATE SET
       provider = excluded.provider,
       host = excluded.host,
       port = excluded.port,
       secure = excluded.secure,
       smtp_user = excluded.smtp_user,
       pass = excluded.pass,
       from_email = excluded.from_email,
       from_name = excluded.from_name,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
    [companyId, provider, host, port, secure ? 1 : 0, user, encryptedPass, fromEmail, fromName, enabled, now]
  );

  return getSanitizedMailSettings(db, companyId);
}

/**
 * Create a live Ethereal test SMTP inbox scoped to the company.
 */
export async function setupEtherealMail(db, companyId) {
  const testAccount = await nodemailer.createTestAccount();
  return saveMailSettings(db, companyId, {
    provider: 'ethereal',
    host: testAccount.smtp.host,
    port: testAccount.smtp.port,
    secure: testAccount.smtp.secure,
    user: testAccount.user,
    pass: testAccount.pass,
    fromEmail: testAccount.user,
    fromName: 'LeavePulse Mailer',
    enabled: true,
  });
}

function buildTransporter(cfg) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
  });
}

/**
 * Verify SMTP credentials and send a real test email.
 */
export async function testMailConnection(db, companyId, toEmail) {
  const cfg = await getRawMailConfig(db, companyId);
  if (!cfg.enabled || !cfg.host || !cfg.user || !cfg.pass) {
    throw new Error('Mail is not configured yet. Enter SMTP details or click 1-Click Connect Ethereal.');
  }

  const transporter = buildTransporter(cfg);
  await transporter.verify();

  const info = await transporter.sendMail({
    from: `"${cfg.fromName}" <${cfg.fromEmail}>`,
    to: toEmail,
    subject: 'LeavePulse Mail Connection Verified ✓',
    text: `Hello,\n\nYour company workspace is connected to ${cfg.provider.toUpperCase()} (${cfg.host}:${cfg.port}). Leave requests and approval notifications will be delivered automatically.\n`,
    html: renderEmailHtml({
      badge: 'MAIL CONNECTED',
      badgeColor: '#a3f522',
      title: 'LeavePulse Mail Connection Verified',
      intro: `Your company workspace is now connected to <strong>${escHtml(cfg.provider.toUpperCase())}</strong> (${escHtml(cfg.host)}:${cfg.port}).`,
      rows: [
        ['SMTP User', cfg.user],
        ['Recipient Test', toEmail],
        ['Status', 'Ready for Leave Requests & Approval Alerts'],
      ],
      footerNote: 'Both HR & Manager leave request notifications and final Approved/Rejected alerts will be dispatched through this mail connection.',
    }),
  });

  const previewUrl = nodemailer.getTestMessageUrl(info) || '';
  return {
    ok: true,
    provider: cfg.provider,
    messageId: info.messageId || '',
    previewUrl,
  };
}

/**
 * Resolve HR and Manager recipients strictly within the applicant's company.
 * HR recipients are strictly scoped to the applicant's belonging department.
 */
export async function resolveApprovers(db, applicant) {
  const deptHr = await db.queryAll(
    `SELECT id, name, email, role, department
     FROM users
     WHERE company_id = ? AND role = 'hr' AND LOWER(department) = LOWER(?) AND id != ?
     ORDER BY id ASC`,
    [applicant.company_id, applicant.department, applicant.id]
  );

  const managers = await db.queryAll(
    `SELECT id, name, email, role, department
     FROM users
     WHERE company_id = ? AND role = 'manager' AND id != ?
     ORDER BY CASE WHEN LOWER(department) = LOWER(?) THEN 0 ELSE 1 END, id ASC`,
    [applicant.company_id, applicant.id, applicant.department]
  );

  return {
    hrRecipients: deptHr,
    managerRecipients: managers,
  };
}

function renderEmailHtml({ badge, badgeColor = '#a3f522', title, intro, rows = [], ctaUrl = '', ctaLabel = '', footerNote = '' }) {
  const rowsHtml = rows
    .map(([k, v]) => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #232823;color:#8c968b;font-size:13px;width:155px">${escHtml(k)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #232823;color:#f3f6f2;font-size:13px;font-weight:600">${escHtml(v)}</td>
      </tr>
    `)
    .join('');

  return `
    <div style="background:#080a08;padding:28px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#f3f6f2">
      <div style="max-width:580px;margin:0 auto;background:#121512;border:1px solid #232823;border-radius:16px;overflow:hidden">
        <div style="padding:20px 24px;border-bottom:1px solid #232823;display:flex;justify-content:space-between;align-items:center">
          <strong style="font-size:16px;color:#f3f6f2">LeavePulse</strong>
          <span style="display:inline-block;background:${badgeColor};color:#090c08;font-size:11px;font-weight:800;padding:4px 10px;border-radius:999px;letter-spacing:0.5px">${escHtml(badge)}</span>
        </div>
        <div style="padding:22px 24px">
          <h2 style="margin:0 0 10px;font-size:19px;color:#f3f6f2">${escHtml(title)}</h2>
          <p style="margin:0 0 18px;font-size:14px;color:#cbd5c9;line-height:1.5">${intro}</p>
          <table style="width:100%;border-collapse:collapse;background:#0d100d;border:1px solid #232823;border-radius:10px;overflow:hidden">
            ${rowsHtml}
          </table>
          ${ctaUrl ? `
            <div style="margin-top:20px">
              <a href="${escHtml(ctaUrl)}" style="display:inline-block;background:#a3f522;color:#090c08;text-decoration:none;font-weight:700;font-size:13px;padding:11px 18px;border-radius:999px">${escHtml(ctaLabel || 'Open LeavePulse Dashboard')}</a>
            </div>
          ` : ''}
          ${footerNote ? `<p style="margin:18px 0 0;font-size:12px;color:#8c968b;line-height:1.5">${escHtml(footerNote)}</p>` : ''}
        </div>
      </div>
    </div>
  `;
}

/**
 * Send email via active company SMTP / Ethereal connection if configured, and record in Outbox.
 */
export async function sendAndLogEmail(db, {
  companyId,
  leaveId,
  toEmail,
  toName,
  toRole,
  ccEmails = '',
  subject,
  body,
  html = '',
  eventType,
}) {
  const now = new Date().toISOString();
  const cfg = await getRawMailConfig(db, companyId);

  let deliveryMode = 'outbox (mail not connected)';
  let messageId = '';
  let previewUrl = '';
  let deliveryError = '';

  if (cfg.enabled && cfg.host && cfg.user && cfg.pass) {
    try {
      const transporter = buildTransporter(cfg);
      const info = await transporter.sendMail({
        from: `"${cfg.fromName}" <${cfg.fromEmail}>`,
        to: toName ? `"${toName}" <${toEmail}>` : toEmail,
        subject,
        text: body,
        html: html || undefined,
      });
      messageId = info.messageId || '';
      previewUrl = nodemailer.getTestMessageUrl(info) || '';
      deliveryMode = cfg.provider === 'ethereal' || previewUrl
        ? 'ethereal (smtp sent)'
        : `smtp (${cfg.provider})`;
    } catch (err) {
      deliveryError = err.message || 'SMTP send failed';
      deliveryMode = 'outbox (smtp failed)';
    }
  }

  const res = await db.execute(
    `INSERT INTO emails (
      company_id, leave_id, to_email, to_name, to_role, cc_emails, subject, body,
      event_type, delivery_mode, message_id, preview_url, delivery_error, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      companyId, leaveId, toEmail, toName, toRole, ccEmails, subject, body,
      eventType, deliveryMode, messageId, previewUrl, deliveryError, now,
    ]
  );

  return {
    id: res.lastInsertRowid,
    company_id: companyId,
    leave_id: leaveId,
    to_email: toEmail,
    to_name: toName,
    to_role: toRole,
    cc_emails: ccEmails,
    subject,
    body,
    event_type: eventType,
    delivery_mode: deliveryMode,
    message_id: messageId,
    preview_url: previewUrl,
    delivery_error: deliveryError,
    created_at: now,
  };
}

/**
 * Compose and send all emails when an Employee or HR applies for leave.
 */
export async function dispatchSubmissionEmails(db, leave, applicant, appUrl = 'http://localhost:3000') {
  const { hrRecipients, managerRecipients } = await resolveApprovers(db, applicant);
  const sent = [];

  const hrListStr = hrRecipients.map((u) => u.email).join(', ') || 'No HR registered yet';
  const mgrListStr = managerRecipients.map((u) => u.email).join(', ') || 'No Manager registered yet';

  for (const hr of hrRecipients) {
    const subject = `[Leave Request #${leave.id}] ${applicant.name} (${applicant.department}) - ${leave.reason_category}`;
    const body = [
      `Hello ${hr.name} (HR - ${hr.department}),`,
      '',
      `${applicant.name} (${applicant.role.toUpperCase()}, ${applicant.department}) has submitted a leave request for your review.`,
      '',
      `• Leave ID: #${leave.id}`,
      `• Applicant Email: ${applicant.email}`,
      `• Reason: ${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`,
      `• Dates: ${leave.start_date} to ${leave.end_date} (${leave.days} day${leave.days > 1 ? 's' : ''})`,
      `• Manager Notified: ${mgrListStr}`,
      '',
      `Action Required: Open ${appUrl} to Approve or Reject/Ignore this leave request.`,
      `Final approval requires confirmation from both HR and Manager.`,
    ].join('\n');

    const html = renderEmailHtml({
      badge: 'HR REVIEW NEEDED',
      badgeColor: '#f59e0b',
      title: `Leave Request #${leave.id} from ${applicant.name}`,
      intro: `Hello <strong>${escHtml(hr.name)}</strong> (HR), ${escHtml(applicant.name)} (${escHtml(applicant.department)}) submitted a leave request for your review.`,
      rows: [
        ['Applicant', `${applicant.name} (${applicant.role.toUpperCase()})`],
        ['Applicant Email', applicant.email],
        ['Specific Reason', `${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`],
        ['Dates', `${leave.start_date} to ${leave.end_date} (${leave.days} day(s))`],
        ['Manager Routed', mgrListStr],
      ],
      ctaUrl: appUrl,
      ctaLabel: 'Review & Approve / Reject in Dashboard ↗',
      footerNote: 'Final approval requires confirmation from both HR and Manager.',
    });

    sent.push(await sendAndLogEmail(db, {
      companyId: applicant.company_id,
      leaveId: leave.id,
      toEmail: hr.email,
      toName: hr.name,
      toRole: 'hr',
      ccEmails: mgrListStr,
      subject,
      body,
      html,
      eventType: 'leave_submitted_hr',
    }));
  }

  for (const mgr of managerRecipients) {
    const subject = `[Leave Request #${leave.id}] ${applicant.name} (${applicant.department}) - ${leave.reason_category}`;
    const body = [
      `Hello ${mgr.name} (Manager),`,
      '',
      `${applicant.name} (${applicant.role.toUpperCase()}, ${applicant.department}) has submitted a leave request requiring Manager & HR confirmation.`,
      '',
      `• Leave ID: #${leave.id}`,
      `• Applicant Email: ${applicant.email}`,
      `• Reason: ${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`,
      `• Dates: ${leave.start_date} to ${leave.end_date} (${leave.days} day${leave.days > 1 ? 's' : ''})`,
      `• HR Notified: ${hrListStr}`,
      '',
      `Action Required: Open ${appUrl} to Approve or Reject/Ignore this request.`,
    ].join('\n');

    const html = renderEmailHtml({
      badge: 'MANAGER REVIEW',
      badgeColor: '#f59e0b',
      title: `Leave Request #${leave.id} from ${applicant.name}`,
      intro: `Hello <strong>${escHtml(mgr.name)}</strong> (Manager), ${escHtml(applicant.name)} (${escHtml(applicant.role.toUpperCase())}, ${escHtml(applicant.department)}) submitted a leave request.`,
      rows: [
        ['Applicant', `${applicant.name} (${applicant.role.toUpperCase()})`],
        ['Applicant Email', applicant.email],
        ['Specific Reason', `${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`],
        ['Dates', `${leave.start_date} to ${leave.end_date} (${leave.days} day(s))`],
        ['HR Routed', hrListStr],
      ],
      ctaUrl: appUrl,
      ctaLabel: 'Open LeavePulse to Confirm ↗',
      footerNote: 'Both HR and Manager confirmation are required before final leave approval.',
    });

    sent.push(await sendAndLogEmail(db, {
      companyId: applicant.company_id,
      leaveId: leave.id,
      toEmail: mgr.email,
      toName: mgr.name,
      toRole: 'manager',
      ccEmails: hrListStr,
      subject,
      body,
      html,
      eventType: 'leave_submitted_manager',
    }));
  }

  const applicantSubject = `[Confirmation] Leave Request #${leave.id} Submitted (${leave.start_date} to ${leave.end_date})`;
  const applicantBody = [
    `Hello ${applicant.name},`,
    '',
    `Your leave request (#${leave.id}) has been submitted successfully.`,
    '',
    `• Reason: ${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`,
    `• Dates: ${leave.start_date} to ${leave.end_date} (${leave.days} day${leave.days > 1 ? 's' : ''})`,
    `• Automatically Sent To HR: ${hrListStr}`,
    `• Automatically Sent To Manager: ${mgrListStr}`,
    '',
    `You will receive a website notification and email once both HR and Manager confirm, or if either rejects/ignores the request.`,
  ].join('\n');

  const applicantHtml = renderEmailHtml({
    badge: 'REQUEST SUBMITTED',
    badgeColor: '#a3f522',
    title: `Leave Request #${leave.id} Submitted`,
    intro: `Hello <strong>${escHtml(applicant.name)}</strong>, your leave request has been submitted and routed to HR and Manager.`,
    rows: [
      ['Specific Reason', `${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`],
      ['Dates', `${leave.start_date} to ${leave.end_date} (${leave.days} day(s))`],
      ['HR Notified', hrListStr],
      ['Manager Notified', mgrListStr],
    ],
    ctaUrl: appUrl,
    ctaLabel: 'Track Leave Status ↗',
    footerNote: 'You will receive an email and website alert as soon as HR and Manager complete their review.',
  });

  sent.push(await sendAndLogEmail(db, {
    companyId: applicant.company_id,
    leaveId: leave.id,
    toEmail: applicant.email,
    toName: applicant.name,
    toRole: applicant.role,
    ccEmails: [hrListStr, mgrListStr].filter(Boolean).join(', '),
    subject: applicantSubject,
    body: applicantBody,
    html: applicantHtml,
    eventType: 'leave_submitted_applicant',
  }));

  return { sent, hrRecipients, managerRecipients };
}

/**
 * Send final outcome email ("Your leave was approved" or "Your leave was rejected").
 */
export async function dispatchOutcomeEmail(db, leave, outcome, actorNote = '', appUrl = 'http://localhost:3000') {
  const isApproved = outcome === 'approved';
  const subject = isApproved
    ? `Your leave was approved (#${leave.id}: ${leave.start_date} to ${leave.end_date})`
    : `Your leave was rejected (#${leave.id}: ${leave.start_date} to ${leave.end_date})`;

  const body = isApproved
    ? [
        `Hello ${leave.applicant_name},`,
        '',
        `Good news! Your leave was approved.`,
        '',
        `• Leave ID: #${leave.id}`,
        `• Reason: ${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`,
        `• Dates: ${leave.start_date} to ${leave.end_date} (${leave.days} day${leave.days > 1 ? 's' : ''})`,
        `• HR Confirmation: ${leave.hr_status.toUpperCase()} (${leave.hr_reviewer_name || 'HR'})`,
        `• Manager Confirmation: ${leave.manager_status.toUpperCase()} (${leave.manager_reviewer_name || 'Manager'})`,
        '',
        `Your dashboard balance and notifications at ${appUrl} have been updated.`,
      ].join('\n')
    : [
        `Hello ${leave.applicant_name},`,
        '',
        `Your leave was rejected.`,
        '',
        `• Leave ID: #${leave.id}`,
        `• Reason: ${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`,
        `• Dates: ${leave.start_date} to ${leave.end_date} (${leave.days} day${leave.days > 1 ? 's' : ''})`,
        `• HR Decision: ${leave.hr_status.toUpperCase()}${leave.hr_reviewer_name ? ` by ${leave.hr_reviewer_name}` : ''}`,
        `• Manager Decision: ${leave.manager_status.toUpperCase()}${leave.manager_reviewer_name ? ` by ${leave.manager_reviewer_name}` : ''}`,
        actorNote ? `• Note: ${actorNote}` : '',
        '',
        `Because at least one required approver rejected or ignored the request, the leave cannot be approved.`,
      ].filter(Boolean).join('\n');

  const html = renderEmailHtml({
    badge: isApproved ? 'LEAVE APPROVED' : 'LEAVE REJECTED',
    badgeColor: isApproved ? '#a3f522' : '#ef4444',
    title: isApproved ? 'Your leave was approved!' : 'Your leave was rejected',
    intro: isApproved
      ? `Hello <strong>${escHtml(leave.applicant_name)}</strong>, both HR and Manager have confirmed your leave request.`
      : `Hello <strong>${escHtml(leave.applicant_name)}</strong>, your leave request was declined or ignored by an approver.`,
    rows: [
      ['Leave ID', `#${leave.id}`],
      ['Reason', `${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`],
      ['Dates', `${leave.start_date} to ${leave.end_date} (${leave.days} day(s))`],
      ['HR Decision', `${leave.hr_status.toUpperCase()}${leave.hr_reviewer_name ? ` (${leave.hr_reviewer_name})` : ''}`],
      ['Manager Decision', `${leave.manager_status.toUpperCase()}${leave.manager_reviewer_name ? ` (${leave.manager_reviewer_name})` : ''}`],
      ...(actorNote ? [['Reviewer Note', actorNote]] : []),
    ],
    ctaUrl: appUrl,
    ctaLabel: 'View on LeavePulse Website ↗',
  });

  return sendAndLogEmail(db, {
    companyId: leave.company_id,
    leaveId: leave.id,
    toEmail: leave.applicant_email,
    toName: leave.applicant_name,
    toRole: leave.applicant_role,
    subject,
    body,
    html,
    eventType: isApproved ? 'leave_approved' : 'leave_rejected',
  });
}

/**
 * Send reminder email to an approver (HR or Manager) who hasn't acted on a pending leave yet.
 */
export async function dispatchReminderEmail(db, leave, reviewer, appUrl = 'http://localhost:3000') {
  const subject = `[Action Reminder] Leave Request #${leave.id} from ${leave.applicant_name} (${leave.start_date})`;
  const body = [
    `Hello ${reviewer.name} (${reviewer.role.toUpperCase()}),`,
    '',
    `Reminder: Leave Request #${leave.id} is still awaiting your confirmation before ${leave.start_date}.`,
    '',
    `• Applicant: ${leave.applicant_name} (${leave.department})`,
    `• Reason: ${leave.reason_category}${leave.reason_details ? ` — ${leave.reason_details}` : ''}`,
    `• Dates: ${leave.start_date} to ${leave.end_date} (${leave.days} day(s))`,
    '',
    `Please open ${appUrl} to Approve or Reject/Ignore so this request is not marked as ignored.`,
  ].join('\n');

  const html = renderEmailHtml({
    badge: 'APPROVAL REMINDER',
    badgeColor: '#f59e0b',
    title: `Reminder: Leave #${leave.id} Needs Your Action`,
    intro: `Hello <strong>${escHtml(reviewer.name)}</strong>, please review <strong>${escHtml(leave.applicant_name)}</strong>'s pending request before it expires.`,
    rows: [
      ['Applicant', `${leave.applicant_name} (${leave.department})`],
      ['Reason', leave.reason_category],
      ['Dates', `${leave.start_date} to ${leave.end_date} (${leave.days} day(s))`],
    ],
    ctaUrl: appUrl,
    ctaLabel: 'Review Now in LeavePulse ↗',
  });

  return sendAndLogEmail(db, {
    companyId: leave.company_id,
    leaveId: leave.id,
    toEmail: reviewer.email,
    toName: reviewer.name,
    toRole: reviewer.role,
    subject,
    body,
    html,
    eventType: 'leave_reminder',
  });
}

/**
 * Notify HR & Manager when an applicant cancels/withdraws their leave request.
 */
export async function dispatchCancellationEmails(db, leave, applicant, appUrl = 'http://localhost:3000') {
  const { hrRecipients, managerRecipients } = await resolveApprovers(db, applicant);
  const targets = [...hrRecipients, ...managerRecipients];
  const sent = [];

  for (const target of targets) {
    const subject = `[Cancelled] Leave Request #${leave.id} withdrawn by ${applicant.name}`;
    const body = [
      `Hello ${target.name},`,
      '',
      `${applicant.name} (${applicant.department}) has withdrawn/cancelled Leave Request #${leave.id}.`,
      `• Reason: ${leave.reason_category}`,
      `• Dates: ${leave.start_date} to ${leave.end_date} (${leave.days} day(s))`,
      '',
      `No further action is required.`,
    ].join('\n');

    sent.push(await sendAndLogEmail(db, {
      companyId: applicant.company_id,
      leaveId: leave.id,
      toEmail: target.email,
      toName: target.name,
      toRole: target.role,
      subject,
      body,
      eventType: 'leave_cancelled',
    }));
  }
  return sent;
}

/**
 * Send password reset verification code via connected SMTP / Ethereal mail.
 */
export async function dispatchPasswordResetEmail(db, user, code) {
  const subject = 'LeavePulse Password Reset Code';
  const body = [
    `Hello ${user.name},`,
    '',
    `Use this 6-digit verification code to reset your LeavePulse password (valid for 15 minutes):`,
    '',
    `Reset Code: ${code}`,
    '',
    `If you did not request a password reset, you can safely ignore this email.`,
  ].join('\n');

  const html = renderEmailHtml({
    badge: 'PASSWORD RESET',
    badgeColor: '#a3f522',
    title: 'Reset Your LeavePulse Password',
    intro: `Hello <strong>${escHtml(user.name)}</strong>, enter the 6-digit code below within 15 minutes to set a new password.`,
    rows: [
      ['Account Email', user.email],
      ['Verification Code', code],
      ['Expires In', '15 minutes'],
    ],
    footerNote: 'If you did not request this reset, please ignore this email.',
  });

  const cfg = await getRawMailConfig(db, user.company_id);
  if (!cfg.enabled || !cfg.host || !cfg.user || !cfg.pass) {
    return { delivered: false, previewUrl: '', error: 'Mail server not connected for this company.' };
  }

  const transporter = buildTransporter(cfg);
  const info = await transporter.sendMail({
    from: `"${cfg.fromName}" <${cfg.fromEmail}>`,
    to: `"${user.name}" <${user.email}>`,
    subject,
    text: body,
    html,
  });
  return {
    delivered: true,
    previewUrl: nodemailer.getTestMessageUrl(info) || '',
    messageId: info.messageId || '',
  };
}
