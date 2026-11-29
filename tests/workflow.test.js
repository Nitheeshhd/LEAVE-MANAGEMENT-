import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { closeDb, getDb } from '../src/db.js';
import { createAppServer } from '../src/server.js';

function createTestApp() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leavepulse-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  process.env.SKIP_SEED = '1';
  const server = createAppServer({ dbPath });
  return { server, dbPath, tmpDir };
}

function invokeServer(server, pathname, { method = 'GET', body, token } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
    req.url = pathname;
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    if (token) {
      req.headers.authorization = `Bearer ${token}`;
    }

    const chunks = [];
    const resHeaders = {};
    const res = new EventEmitter();
    res.statusCode = 200;
    res.setHeader = (k, v) => {
      resHeaders[k.toLowerCase()] = v;
    };
    res.writeHead = (code, headers = {}) => {
      res.statusCode = code;
      for (const [k, v] of Object.entries(headers)) {
        resHeaders[k.toLowerCase()] = v;
      }
    };
    res.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    res.end = (chunk) => {
      if (chunk) res.write(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      const contentType = resHeaders['content-type'] || '';
      const data = contentType.includes('application/json') && raw ? JSON.parse(raw) : raw;
      resolve({ status: res.statusCode, headers: resHeaders, data });
    };
    res.on('error', reject);

    server.emit('request', req, res);
  });
}

test('Multi-Company Isolation, Encrypted Mail Vault, Audit Export & Full Leave Approval Workflow', async () => {
  const { server, dbPath, tmpDir } = createTestApp();

  try {
    // 1. Company A ("Acme Corp") Sign up Manager (no department required for company owner/manager), HR, and Employee
    const mgrSignup = await invokeServer(server, '/api/auth/signup', {
      method: 'POST',
      body: {
        companyName: 'Acme Corp',
        role: 'manager',
        name: 'Maya Manager',
        email: 'maya.mgr@acme.com',
        password: 'SecretPassword1',
      },
    });
    assert.equal(mgrSignup.status, 201);
    assert.equal(mgrSignup.data.user.company_code, 'acme-corp');
    assert.equal(mgrSignup.data.user.department, 'All Departments');
    const mgrToken = mgrSignup.data.token;

    const hrSignup = await invokeServer(server, '/api/auth/signup', {
      method: 'POST',
      body: {
        companyName: 'Acme Corp',
        role: 'hr',
        department: 'Engineering',
        name: 'Hari HR',
        email: 'hari.hr@acme.com',
        password: 'SecretPassword1',
      },
    });
    assert.equal(hrSignup.status, 201);
    const hrToken = hrSignup.data.token;

    const empSignup = await invokeServer(server, '/api/auth/signup', {
      method: 'POST',
      body: {
        companyName: 'Acme Corp',
        role: 'employee',
        department: 'Engineering',
        name: 'Esha Employee',
        email: 'esha.emp@acme.com',
        password: 'SecretPassword1',
      },
    });
    assert.equal(empSignup.status, 201);
    const empToken = empSignup.data.token;

    // 2. Company B ("Beta Labs") Sign up independent Manager & Employee
    const betaMgrSignup = await invokeServer(server, '/api/auth/signup', {
      method: 'POST',
      body: {
        companyName: 'Beta Labs',
        role: 'manager',
        department: 'Product',
        name: 'Ben BetaMgr',
        email: 'ben@betalabs.com',
        password: 'SecretPassword1',
      },
    });
    assert.equal(betaMgrSignup.status, 201);
    assert.equal(betaMgrSignup.data.user.company_code, 'beta-labs');
    const betaMgrToken = betaMgrSignup.data.token;

    // 3. Employee in Acme Corp applies for leave -> auto-writes emails ONLY to Acme HR & Manager
    const applyRes = await invokeServer(server, '/api/leaves', {
      method: 'POST',
      token: empToken,
      body: {
        reasonCategory: 'Sick Leave',
        reasonDetails: 'High fever recovery',
        startDate: '2026-12-10',
        endDate: '2026-12-11',
      },
    });
    assert.equal(applyRes.status, 201);
    assert.equal(applyRes.data.leave.days, 2);

    const sentEmails = applyRes.data.emailsSent;
    assert.equal(sentEmails.length, 3);
    assert.ok(sentEmails.some((e) => e.to_email === 'hari.hr@acme.com'));
    assert.ok(sentEmails.some((e) => e.to_email === 'maya.mgr@acme.com'));
    assert.ok(sentEmails.some((e) => e.to_email === 'esha.emp@acme.com'));
    assert.ok(!sentEmails.some((e) => e.to_email === 'ben@betalabs.com'));

    const leaveId = applyRes.data.leave.id;

    // 4. Cross-company isolation: Beta Labs Manager cannot see or approve Acme Corp's leave!
    const betaDash = await invokeServer(server, '/api/dashboard', { token: betaMgrToken });
    assert.equal(betaDash.status, 200);
    assert.equal(betaDash.data.leaves.length, 0);
    assert.equal(betaDash.data.orgDirectory.length, 1);

    const crossApprove = await invokeServer(server, `/api/leaves/${leaveId}/decision`, {
      method: 'POST',
      token: betaMgrToken,
      body: { decision: 'approve' },
    });
    assert.equal(crossApprove.status, 403);

    // 5. Acme HR approves -> still pending until Acme Manager confirms!
    const hrApprove = await invokeServer(server, `/api/leaves/${leaveId}/decision`, {
      method: 'POST',
      token: hrToken,
      body: { decision: 'approve', comment: 'HR approved' },
    });
    assert.equal(hrApprove.status, 200);
    assert.equal(hrApprove.data.leave.overall_status, 'pending');

    // 6. Acme Manager approves -> overall_status becomes 'approved' + Notification & Email sent!
    const mgrApprove = await invokeServer(server, `/api/leaves/${leaveId}/decision`, {
      method: 'POST',
      token: mgrToken,
      body: { decision: 'approve', comment: 'Manager approved' },
    });
    assert.equal(mgrApprove.status, 200);
    assert.equal(mgrApprove.data.leave.overall_status, 'approved');
    assert.match(mgrApprove.data.notification.message, /Your leave was approved/i);
    assert.match(mgrApprove.data.email.subject, /Your leave was approved/i);

    const empDash2 = await invokeServer(server, '/api/dashboard', { token: empToken });
    assert.equal(empDash2.data.ownBalance.pendingCount, 0);
    assert.equal(empDash2.data.ownBalance.takenDays, 2);

    // 7. Second leave: HR ignores it -> immediately rejected + "Your leave was rejected"
    const apply2 = await invokeServer(server, '/api/leaves', {
      method: 'POST',
      token: empToken,
      body: {
        reasonCategory: 'Casual Leave',
        reasonDetails: 'Short trip',
        startDate: '2026-12-20',
        endDate: '2026-12-21',
      },
    });
    const leaveId2 = apply2.data.leave.id;

    const hrIgnore = await invokeServer(server, `/api/leaves/${leaveId2}/decision`, {
      method: 'POST',
      token: hrToken,
      body: { decision: 'ignore', comment: 'Insufficient notice' },
    });
    assert.equal(hrIgnore.status, 200);
    assert.equal(hrIgnore.data.leave.hr_status, 'ignored');
    assert.equal(hrIgnore.data.leave.overall_status, 'rejected');
    assert.match(hrIgnore.data.notification.message, /Your leave was rejected/i);

    // 8. HR applies for own leave -> HR sees team & own; Manager sees all Acme requests
    const hrApply = await invokeServer(server, '/api/leaves', {
      method: 'POST',
      token: hrToken,
      body: {
        reasonCategory: 'Annual / Vacation',
        reasonDetails: 'HR year-end break',
        startDate: '2026-12-24',
        endDate: '2026-12-25',
      },
    });
    assert.equal(hrApply.status, 201);

    const hrDash = await invokeServer(server, '/api/dashboard', { token: hrToken });
    assert.equal(hrDash.data.leaves.length, 2);
    assert.equal(hrDash.data.ownLeaves.length, 1);

    const mgrDash = await invokeServer(server, '/api/dashboard', { token: mgrToken });
    assert.equal(mgrDash.data.leaves.length, 3);

    // 9. Verify check-ignored automatically rejects overdue pending leaves past start_date
    const pastApply = await invokeServer(server, '/api/leaves', {
      method: 'POST',
      token: empToken,
      body: {
        reasonCategory: 'Other',
        reasonDetails: 'Overdue unapproved test',
        startDate: '2025-01-10',
        endDate: '2025-01-11',
      },
    });
    assert.equal(pastApply.status, 201);

    const expireRes = await invokeServer(server, '/api/leaves/check-ignored', {
      method: 'POST',
      token: mgrToken,
      body: {},
    });
    assert.equal(expireRes.status, 200);
    assert.equal(expireRes.data.processedCount, 1);
    assert.equal(expireRes.data.processed[0].overall_status, 'rejected');

    // 10. Verify Mail Settings encrypts SMTP password at rest (AES-256-GCM) & isolates by company
    const mailSave = await invokeServer(server, '/api/mail/settings', {
      method: 'POST',
      token: mgrToken,
      body: {
        provider: 'gmail',
        port: 587,
        user: 'alerts@acme.com',
        pass: 'super-secret-app-pw',
        fromEmail: 'alerts@acme.com',
      },
    });
    assert.equal(mailSave.status, 200);
    assert.equal(mailSave.data.settings.hasPassword, true);
    assert.equal(mailSave.data.settings.encryptedAtRest, true);
    assert.equal(mailSave.data.settings.pass, undefined);

    // Check raw DB row to confirm password is AES-256-GCM encrypted, NOT plaintext
    const db = await getDb(dbPath);
    const rawMailRow = await db.queryOne('SELECT pass FROM mail_settings WHERE company_id = ?', [mgrSignup.data.user.company_id]);
    assert.ok(rawMailRow.pass.startsWith('enc:v1:'));
    assert.notEqual(rawMailRow.pass, 'super-secret-app-pw');
    await db.close();

    const mailDisable = await invokeServer(server, '/api/mail/settings', {
      method: 'POST',
      token: mgrToken,
      body: {
        provider: 'gmail',
        port: 587,
        user: 'alerts@acme.com',
        fromEmail: 'alerts@acme.com',
        enabled: false,
      },
    });
    assert.equal(mailDisable.status, 200);

    // Beta Labs manager still has mail unconfigured
    const betaMail = await invokeServer(server, '/api/mail/settings', { token: betaMgrToken });
    assert.equal(betaMail.data.settings.enabled, false);

    // 11. Verify Company Audit & Export Backup APIs
    const auditRes = await invokeServer(server, '/api/company/audit', { token: mgrToken });
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.data.database.engine, 'sqlite');
    assert.equal(auditRes.data.database.encryptedMailVault, 'AES-256-GCM');
    assert.ok(auditRes.data.auditLogs.length >= 5);

    const exportJson = await invokeServer(server, '/api/company/export?format=json', { token: mgrToken });
    assert.equal(exportJson.status, 200);
    assert.equal(exportJson.data.company.code, 'acme-corp');
    assert.equal(exportJson.data.users.length, 3);
    assert.equal(exportJson.data.leaves.length, 4);

    const exportCsv = await invokeServer(server, '/api/company/export?format=csv', { token: mgrToken });
    assert.equal(exportCsv.status, 200);
    assert.match(exportCsv.data, /applicant_email/);
    assert.match(exportCsv.data, /esha\.emp@acme\.com/);

    // 12. Verify 4+ departments within the same company (Engineering, Operations, Design, Marketing)
    // HR strictly sees & approves ONLY their belonging department, while Manager sees all departments!
    const opsHrSignup = await invokeServer(server, '/api/auth/signup', {
      method: 'POST',
      body: {
        companyName: 'Acme Corp',
        role: 'hr',
        department: 'Operations',
        name: 'Om OpsHR',
        email: 'ops.hr@acme.com',
        password: 'SecretPassword1',
      },
    });
    assert.equal(opsHrSignup.status, 201);
    const opsHrToken = opsHrSignup.data.token;

    const opsEmpSignup = await invokeServer(server, '/api/auth/signup', {
      method: 'POST',
      body: {
        companyName: 'Acme Corp',
        role: 'employee',
        department: 'Operations',
        name: 'Ovi OpsEmp',
        email: 'ovi.emp@acme.com',
        password: 'SecretPassword1',
      },
    });
    assert.equal(opsEmpSignup.status, 201);
    const opsEmpToken = opsEmpSignup.data.token;

    const designEmpSignup = await invokeServer(server, '/api/auth/signup', {
      method: 'POST',
      body: {
        companyName: 'Acme Corp',
        role: 'employee',
        department: 'Design',
        name: 'Dia DesignEmp',
        email: 'dia.emp@acme.com',
        password: 'SecretPassword1',
      },
    });
    assert.equal(designEmpSignup.status, 201);

    const mktEmpSignup = await invokeServer(server, '/api/auth/signup', {
      method: 'POST',
      body: {
        companyName: 'Acme Corp',
        role: 'employee',
        department: 'Marketing',
        name: 'Mina MktEmp',
        email: 'mina.emp@acme.com',
        password: 'SecretPassword1',
      },
    });
    assert.equal(mktEmpSignup.status, 201);

    // Operations employee applies -> emails go ONLY to Operations HR & Manager (NOT Engineering HR!)
    const opsLeave = await invokeServer(server, '/api/leaves', {
      method: 'POST',
      token: opsEmpToken,
      body: {
        reasonCategory: 'Sick Leave',
        reasonDetails: 'Operations dept leave',
        startDate: '2026-12-28',
        endDate: '2026-12-29',
      },
    });
    assert.equal(opsLeave.status, 201);
    const opsLeaveEmails = opsLeave.data.emailsSent;
    assert.ok(opsLeaveEmails.some((e) => e.to_email === 'ops.hr@acme.com'));
    assert.ok(opsLeaveEmails.some((e) => e.to_email === 'maya.mgr@acme.com'));
    assert.ok(!opsLeaveEmails.some((e) => e.to_email === 'hari.hr@acme.com'));

    // Engineering HR cannot see or act on Operations employee's leave!
    const engHrDashAfter = await invokeServer(server, '/api/dashboard', { token: hrToken });
    assert.ok(engHrDashAfter.data.leaves.every((l) => l.department === 'Engineering'));
    assert.ok(!engHrDashAfter.data.emails.some((e) => e.to_email === 'ops.hr@acme.com'));

    const crossDeptDecision = await invokeServer(server, `/api/leaves/${opsLeave.data.leave.id}/decision`, {
      method: 'POST',
      token: hrToken,
      body: { decision: 'approve' },
    });
    assert.equal(crossDeptDecision.status, 403);

    // Operations HR sees ONLY Operations leave (1) and NOT Engineering leaves
    const opsHrDash = await invokeServer(server, '/api/dashboard', { token: opsHrToken });
    assert.equal(opsHrDash.data.leaves.length, 1);
    assert.equal(opsHrDash.data.leaves[0].department, 'Operations');

    // Design employee applies when Design has no HR yet -> does NOT leak to Engineering/Operations HR!
    const designLeave = await invokeServer(server, '/api/leaves', {
      method: 'POST',
      token: designEmpSignup.data.token,
      body: {
        reasonCategory: 'Casual Leave',
        reasonDetails: 'Design break',
        startDate: '2026-12-30',
        endDate: '2026-12-30',
      },
    });
    assert.equal(designLeave.status, 201);
    assert.ok(!designLeave.data.emailsSent.some((e) => e.to_email === 'hari.hr@acme.com'));
    assert.ok(!designLeave.data.emailsSent.some((e) => e.to_email === 'ops.hr@acme.com'));

    // Manager sees ALL departments (Engineering + Operations + Design) & per-member balances
    const mgrDashAllDepts = await invokeServer(server, '/api/dashboard', { token: mgrToken });
    const deptsSeen = new Set(mgrDashAllDepts.data.leaves.map((l) => l.department));
    assert.ok(deptsSeen.has('Engineering'));
    assert.ok(deptsSeen.has('Operations'));
    assert.ok(deptsSeen.has('Design'));
    assert.equal(mgrDashAllDepts.data.groupMemberCount, 6); // 2 HRs + 4 Employees in Acme Corp

    // 13. HR adds a new member directly to their belonging department & sees updated group count + balances
    const hrAddMember = await invokeServer(server, '/api/team/members', {
      method: 'POST',
      token: hrToken,
      body: {
        name: 'Neel NewEmp',
        email: 'neel.emp@acme.com',
        role: 'hr', // Should be forced to 'employee' in HR's department (Engineering)
        department: 'Marketing', // Should be locked to HR's belonging department (Engineering)
        password: 'SecretPassword1',
        annualLeaveQuota: 20,
      },
    });
    assert.equal(hrAddMember.status, 201);
    assert.equal(hrAddMember.data.member.role, 'employee');
    assert.equal(hrAddMember.data.member.department, 'Engineering');
    assert.equal(hrAddMember.data.member.annual_leave_quota, 20);

    const engHrWithMembers = await invokeServer(server, '/api/dashboard', { token: hrToken });
    assert.equal(engHrWithMembers.data.groupMemberCount, 2); // Esha + Neel in Engineering
    const eshaStats = engHrWithMembers.data.groupMembers.find((m) => m.email === 'esha.emp@acme.com');
    const neelStats = engHrWithMembers.data.groupMembers.find((m) => m.email === 'neel.emp@acme.com');
    assert.equal(eshaStats.takenDays, 2);
    assert.equal(eshaStats.remainingDays, 22);
    assert.equal(neelStats.takenDays, 0);
    assert.equal(neelStats.remainingDays, 20);

    // 14. Working Days (Weekend + Holiday Exclusion), Half-Day, Overlap Conflict, Withdraw, Reminders & Payroll
    const neelLogin = await invokeServer(server, '/api/auth/login', {
      method: 'POST',
      body: { email: 'neel.emp@acme.com', password: 'SecretPassword1' },
    });
    assert.equal(neelLogin.status, 200);
    const neelToken = neelLogin.data.token;

    // Add company holiday on 2026-12-11 (Friday) -> Esha already has approved leave on 2026-12-10..2026-12-11
    const addHol = await invokeServer(server, '/api/holidays', {
      method: 'POST',
      token: mgrToken,
      body: { holidayDate: '2026-12-11', name: 'Founder Day' },
    });
    assert.equal(addHol.status, 201);

    // Neel applies 2026-12-10 (Thu) to 2026-12-13 (Sun): Sat/Sun excluded + 12-11 holiday excluded = 1 working day!
    // Also overlaps Esha's approved leave on 2026-12-10..2026-12-11!
    const neelOverlapLeave = await invokeServer(server, '/api/leaves', {
      method: 'POST',
      token: neelToken,
      body: {
        reasonCategory: 'Casual Leave',
        reasonDetails: 'Long weekend check',
        startDate: '2026-12-10',
        endDate: '2026-12-13',
      },
    });
    assert.equal(neelOverlapLeave.status, 201);
    assert.equal(neelOverlapLeave.data.leave.days, 1);
    assert.equal(neelOverlapLeave.data.durationMeta.skippedWeekends, 2);
    assert.equal(neelOverlapLeave.data.durationMeta.skippedHolidays, 1);

    // Check Engineering HR sees overlap warning on Neel's request
    const hrOverlapCheck = await invokeServer(server, '/api/dashboard', { token: hrToken });
    const neelCard = hrOverlapCheck.data.leaves.find((l) => l.id === neelOverlapLeave.data.leave.id);
    assert.equal(neelCard.overlapCount, 1);
    assert.equal(neelCard.overlaps[0].applicant_name, 'Esha Employee');

    // Half-day leave (0.5d)
    const halfDayApply = await invokeServer(server, '/api/leaves', {
      method: 'POST',
      token: neelToken,
      body: {
        reasonCategory: 'Medical / Wellness',
        reasonDetails: 'Morning clinic visit',
        startDate: '2026-12-14',
        endDate: '2026-12-14',
        dayMode: 'first_half',
      },
    });
    assert.equal(halfDayApply.status, 201);
    assert.equal(halfDayApply.data.leave.days, 0.5);
    assert.equal(halfDayApply.data.leave.day_mode, 'first_half');

    // Withdraw / cancel Neel's half-day leave
    const cancelRes = await invokeServer(server, `/api/leaves/${halfDayApply.data.leave.id}/cancel`, {
      method: 'POST',
      token: neelToken,
      body: {},
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.data.leave.overall_status, 'cancelled');

    // Send reminders for pending requests
    const remRes = await invokeServer(server, '/api/leaves/send-reminders', {
      method: 'POST',
      token: mgrToken,
      body: {},
    });
    assert.equal(remRes.status, 200);
    assert.ok(remRes.data.remindersSent >= 1);

    // Check Payroll summary in /api/company/audit
    const payrollAudit = await invokeServer(server, '/api/company/audit', { token: mgrToken });
    assert.equal(payrollAudit.status, 200);
    assert.ok(payrollAudit.data.payroll.totalPaidDays >= 2);
    assert.equal(payrollAudit.data.holidays.length, 1);

    // Forgot-password gracefully requires mail connection when SMTP isn't configured
    const forgotRes = await invokeServer(server, '/api/auth/forgot-password', {
      method: 'POST',
      body: { email: 'neel.emp@acme.com' },
    });
    assert.equal(forgotRes.status, 400);

    // 15. Verify static frontend HTML is served
    const htmlRes = await invokeServer(server, '/');
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.data, /LeavePulse/);
  } finally {
    server.close();
    await closeDb();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup lock
    }
  }
});
