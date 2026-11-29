import { renderHorizontalBreakdown, renderMonthlyTrend, renderStatusDonut } from './charts.js';

const state = {
  user: null,
  dashboard: null,
  activeNav: 'overview',
  hrScope: 'department',
  monthlyMetric: 'requests',
  statusFilter: 'all',
  searchQuery: '',
  pendingDecision: null,
  calendarYear: new Date().getFullYear(),
  calendarMonth: new Date().getMonth(),
  knownNotificationIds: new Set(),
  hasLoadedInitialNotifs: false,
  pollTimer: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatDate(isoStr) {
  if (!isoStr) return '';
  return new Date(isoStr).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function showToast(message, type = 'info') {
  const container = $('#toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 5200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    credentials: 'same-origin',
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// ─── AUTHENTICATION ─────────────────────────────────────────────────
function setupAuthHandlers() {
  $$('[data-auth-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.authTab;
      $$('[data-auth-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      $('#signup-form').classList.toggle('hidden', tab !== 'signup');
      $('#login-form').classList.toggle('hidden', tab !== 'login');
      $('#forgot-password-form').classList.add('hidden');
      $('#auth-error').classList.add('hidden');
    });
  });

  $('#open-forgot-btn')?.addEventListener('click', () => {
    $('#login-form').classList.add('hidden');
    $('#forgot-password-form').classList.remove('hidden');
    $('#forgot-alert').classList.add('hidden');
    $('#forgot-step-code').classList.add('hidden');
    $('#confirm-reset-btn').classList.add('hidden');
    $('#send-reset-code-btn').classList.remove('hidden');
    $('#forgot-email').value = $('#login-email').value || '';
  });

  $('#back-to-login-btn')?.addEventListener('click', () => {
    $('#forgot-password-form').classList.add('hidden');
    $('#login-form').classList.remove('hidden');
  });

  $('#send-reset-code-btn')?.addEventListener('click', async () => {
    const email = $('#forgot-email').value.trim();
    const alertEl = $('#forgot-alert');
    alertEl.classList.add('hidden');
    try {
      const res = await api('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      alertEl.className = 'alert alert-success';
      alertEl.innerHTML = `${esc(res.message)} ${res.previewUrl ? `<a class="preview-link" href="${esc(res.previewUrl)}" target="_blank" rel="noopener noreferrer">Open Code Email ↗</a>` : ''}`;
      alertEl.classList.remove('hidden');
      $('#forgot-step-code').classList.remove('hidden');
      $('#confirm-reset-btn').classList.remove('hidden');
    } catch (err) {
      alertEl.className = 'alert alert-danger';
      alertEl.textContent = err.message;
      alertEl.classList.remove('hidden');
    }
  });

  $('#forgot-password-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const alertEl = $('#forgot-alert');
    try {
      const res = await api('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({
          email: $('#forgot-email').value.trim(),
          code: $('#reset-code').value.trim(),
          newPassword: $('#reset-new-password').value,
        }),
      });
      showToast(res.message, 'success');
      $('#forgot-password-form').classList.add('hidden');
      $('#login-form').classList.remove('hidden');
      $('#login-email').value = $('#forgot-email').value.trim();
    } catch (err) {
      alertEl.className = 'alert alert-danger';
      alertEl.textContent = err.message;
      alertEl.classList.remove('hidden');
    }
  });

  const updateSignupRoleFields = (role) => {
    const isManager = role === 'manager';
    $('#signup-department-group')?.classList.toggle('hidden', isManager);
    $('#signup-name-dept-row')?.classList.toggle('single-col', isManager);
    const deptSelect = $('#signup-department');
    if (deptSelect) {
      deptSelect.required = !isManager;
    }
  };

  $$('#signup-role-selector .role-option').forEach((option) => {
    option.addEventListener('click', () => {
      $$('#signup-role-selector .role-option').forEach((o) => o.classList.remove('active'));
      option.classList.add('active');
      const radio = option.querySelector('input');
      radio.checked = true;
      updateSignupRoleFields(radio.value);
    });
  });

  updateSignupRoleFields(document.querySelector('#signup-role-selector input:checked')?.value || 'employee');

  $('#signup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const errorEl = $('#auth-error');
    errorEl.classList.add('hidden');

    const payload = {
      companyName: form.companyName.value,
      role: form.role.value,
      department: form.role.value === 'manager' ? 'All Departments' : form.department.value,
      name: form.name.value,
      email: form.email.value,
      password: form.password.value,
    };

    try {
      await api('/api/auth/signup', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      showToast(`Account created as ${payload.role.toUpperCase()}!`, 'success');
      await loadDashboard();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
    }
  });

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const errorEl = $('#auth-error');
    errorEl.classList.add('hidden');

    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: form.email.value,
          password: form.password.value,
        }),
      });
      await loadDashboard();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.classList.remove('hidden');
    }
  });

  $$('[data-demo-email]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const email = btn.dataset.demoEmail;
      $('#login-email').value = email;
      $('#login-password').value = 'Password@123';
      try {
        await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email, password: 'Password@123' }),
        });
        await loadDashboard();
      } catch (err) {
        $('#auth-error').textContent = err.message;
        $('#auth-error').classList.remove('hidden');
      }
    });
  });
}

// ─── DASHBOARD LOADING & NAVIGATION ─────────────────────────────────
async function loadDashboard({ silent = false } = {}) {
  try {
    const data = await api(`/api/dashboard?scope=${encodeURIComponent(state.hrScope)}`);
    const userChanged = !state.user || state.user.id !== data.user.id;
    state.user = data.user;
    state.dashboard = data;

    if (userChanged) {
      state.knownNotificationIds = new Set((data.notifications || []).map((n) => n.id));
      state.hasLoadedInitialNotifs = true;
    } else if (state.hasLoadedInitialNotifs) {
      for (const n of data.notifications || []) {
        if (!state.knownNotificationIds.has(n.id)) {
          state.knownNotificationIds.add(n.id);
          if (!n.is_read) {
            const toastType = n.type === 'danger' ? 'danger' : n.type === 'success' ? 'success' : 'info';
            showToast(`${n.title}: ${n.message}`, toastType);
          }
        }
      }
    }

    $('#auth-view').classList.add('hidden');
    $('#app-view').classList.remove('hidden');

    renderChrome();
    if (
      (state.activeNav === 'directory' && state.user.role === 'employee') ||
      (state.activeNav === 'own' && state.user.role !== 'hr') ||
      (state.activeNav === 'company' && state.user.role === 'employee')
    ) {
      switchNav('overview');
    }
    renderAllPanels();
    startNotificationPolling();
  } catch {
    if (silent) return;
    stopNotificationPolling();
    state.user = null;
    state.dashboard = null;
    $('#app-view').classList.add('hidden');
    $('#auth-view').classList.remove('hidden');
  }
}

function startNotificationPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(() => {
    if (state.user && !document.hidden) {
      loadDashboard({ silent: true });
    }
  }, 5000);
}

function stopNotificationPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function renderChrome() {
  const { user, unreadCount, emails, analytics, mailSettings, company } = state.dashboard;

  $('#user-avatar').textContent = user.name.slice(0, 2).toUpperCase();
  $('#sidebar-user-name').textContent = user.name;
  $('#sidebar-user-role').textContent = `${user.role.toUpperCase()} • ${user.department}`;
  $('#sidebar-user-email').textContent = user.email;

  const mailConnected = Boolean(mailSettings?.enabled);
  $('#mail-status-dot').classList.toggle('connected', mailConnected);
  $('#mail-connect-label').textContent = mailConnected
    ? `Mail: ${mailSettings.provider.toUpperCase()}`
    : 'Connect Mail';

  const canApply = user.role === 'employee' || user.role === 'hr';
  $('#apply-leave-btn').classList.toggle('hidden', !canApply);
  const deptBadge = $('#hr-dept-badge');
  deptBadge.classList.toggle('hidden', user.role === 'manager');
  deptBadge.textContent = `Dept: ${user.department}`;
  $('#send-reminders-btn').classList.toggle('hidden', user.role === 'employee');
  $('#check-ignored-btn').classList.toggle('hidden', user.role === 'employee');

  $('#nav-own-leaves').classList.toggle('hidden', user.role !== 'hr');
  $('#pill-own-leaves').classList.toggle('hidden', user.role !== 'hr');

  $('#nav-directory').classList.toggle('hidden', user.role === 'employee');
  $('#pill-directory').classList.toggle('hidden', user.role === 'employee');
  $('#nav-team-badge').textContent = state.dashboard.groupMemberCount ?? 0;

  $('#nav-company').classList.toggle('hidden', user.role === 'employee');
  $('#pill-company').classList.toggle('hidden', user.role === 'employee');

  const pendingActionCount = user.role === 'hr'
    ? analytics.pendingHrAction
    : user.role === 'manager'
      ? analytics.pendingManagerAction
      : analytics.totals.pendingCount;

  const pendingBadge = $('#nav-pending-badge');
  pendingBadge.textContent = pendingActionCount;
  pendingBadge.classList.toggle('hidden', pendingActionCount === 0);

  $('#nav-email-badge').textContent = emails.length;

  const notifBadge = $('#notif-badge');
  notifBadge.textContent = unreadCount;
  notifBadge.classList.toggle('hidden', unreadCount === 0);

  const compLabel = company ? `${company.name} (${company.code})` : '';
  if (user.role === 'employee') {
    $('#page-title').textContent = 'Overview';
    $('#page-subtitle').textContent = `${compLabel} • Employee Leave Insights (${user.department} Dept)`;
  } else if (user.role === 'hr') {
    $('#page-title').textContent = 'HR Overview';
    $('#page-subtitle').textContent = `${compLabel} • ${user.department} Department HR & Own Leaves`;
  } else {
    $('#page-title').textContent = 'Manager Overview';
    $('#page-subtitle').textContent = `${compLabel} • Full org leave telemetry across all departments`;
  }
}

function switchNav(navKey, statusFilter = null) {
  state.activeNav = navKey;
  if (statusFilter) {
    state.statusFilter = statusFilter;
    $$('#status-filters .filter-pill').forEach((p) => p.classList.toggle('active', p.dataset.status === statusFilter));
  }
  $$('.rail-btn[data-nav]').forEach((item) => item.classList.toggle('active', item.dataset.nav === navKey));
  $$('.pill-nav-btn[data-nav-pill]').forEach((item) => item.classList.toggle('active', item.dataset.navPill === navKey));
  $$('.tab-panel').forEach((panel) => panel.classList.add('hidden'));
  $(`#panel-${navKey}`).classList.remove('hidden');
  if (navKey === 'requests') {
    renderRequestsPanel();
  }
}

function renderAllPanels() {
  renderOverview();
  renderRequestsPanel();
  renderCalendarPanel();
  if (state.user.role === 'hr') {
    renderOwnLeavesPanel();
  }
  renderEmailsPanel();
  if (state.user.role !== 'employee') {
    renderDirectoryPanel();
    renderCompanyDataPanel();
  }
  renderNotificationsDrawer();
}

function renderCalendarPanel() {
  const year = state.calendarYear;
  const month = state.calendarMonth;
  const firstDay = new Date(Date.UTC(year, month, 1));
  const monthName = firstDay.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  $('#calendar-month-title').textContent = `${monthName} — Leave & Holiday Calendar`;

  const leaves = state.dashboard?.calendarLeaves || [];
  const holidays = state.dashboard?.holidays || [];
  const holidayMap = new Map(holidays.map((h) => [h.holiday_date, h.name]));
  const todayIso = new Date().toISOString().slice(0, 10);

  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const startDow = firstDay.getUTCDay(); // 0=Sun

  const dowLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    .map((d) => `<div class="cal-dow">${d}</div>`)
    .join('');

  const cells = [];
  for (let i = 0; i < startDow; i += 1) {
    cells.push('<div class="cal-cell empty"></div>');
  }

  for (let day = 1; day <= daysInMonth; day += 1) {
    const mm = String(month + 1).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const iso = `${year}-${mm}-${dd}`;
    const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
    const isWeekend = dow === 0 || dow === 6;
    const holidayName = holidayMap.get(iso);
    const dayLeaves = leaves.filter((l) => l.start_date <= iso && l.end_date >= iso);

    const classes = ['cal-cell'];
    if (isWeekend) classes.push('weekend');
    if (holidayName) classes.push('holiday');
    if (iso === todayIso) classes.push('today');

    const pills = [
      ...(holidayName ? [`<div class="cal-pill holiday-pill" title="${esc(holidayName)}">★ ${esc(holidayName)}</div>`] : []),
      ...dayLeaves.slice(0, 3).map((l) => {
        const halfTag = l.day_mode && l.day_mode !== 'full' ? ' (½)' : '';
        return `<div class="cal-pill ${esc(l.overall_status)}" title="${esc(l.applicant_name)} (${esc(l.department)}) - ${esc(l.overall_status)}">${esc(l.applicant_name.split(' ')[0])}${halfTag}</div>`;
      }),
      ...(dayLeaves.length > 3 ? [`<div class="card-meta">+${dayLeaves.length - 3} more</div>`] : []),
    ].join('');

    cells.push(`
      <div class="${classes.join(' ')}">
        <div class="cal-day-num"><span>${day}</span></div>
        ${pills}
      </div>
    `);
  }

  $('#calendar-grid').innerHTML = dowLabels + cells.join('');
}

async function renderCompanyDataPanel() {
  try {
    const data = await api('/api/company/audit');
    const { company, payroll, holidays, auditLogs } = data;
    const p = payroll || { totalPaidDays: 0, totalUnpaidDays: 0, totalHalfDayCount: 0, rows: [] };

    $('#company-data-summary').innerHTML = [
      renderKpiCard({
        label: 'Paid Leave Days Used',
        value: `${p.totalPaidDays}d`,
        delta: `${company.scopeLabel}`,
        deltaType: 'positive',
        sub: 'Within employee annual leave quotas',
        jumpNav: 'company',
      }),
      renderKpiCard({
        label: 'Unpaid / LOP Days',
        value: `${p.totalUnpaidDays}d`,
        delta: p.totalUnpaidDays > 0 ? 'Over Quota' : '0 excess',
        deltaType: p.totalUnpaidDays > 0 ? 'negative' : 'positive',
        sub: 'Loss-of-pay days exceeding quota',
        jumpNav: 'company',
      }),
      renderKpiCard({
        label: 'Half-Day Leaves',
        value: p.totalHalfDayCount,
        delta: '0.5d requests',
        deltaType: 'positive',
        sub: 'Approved first/second half leaves',
        jumpNav: 'company',
      }),
      renderKpiCard({
        label: 'Company Holidays',
        value: (holidays || []).length,
        delta: company.excludeWeekends ? 'Weekends Excluded' : 'Weekends Included',
        deltaType: 'positive',
        sub: 'Excluded from leave day deductions',
        jumpNav: 'company',
      }),
    ].join('');

    const wkBtn = $('#toggle-weekends-btn');
    if (wkBtn) {
      wkBtn.textContent = company.excludeWeekends ? 'ON (Excluded)' : 'OFF';
      wkBtn.className = `btn btn-sm ${company.excludeWeekends ? 'btn-primary' : 'btn-outline'}`;
    }

    const holList = $('#holidays-list');
    if (holList) {
      holList.innerHTML = !holidays || holidays.length === 0
        ? '<div class="empty-state" style="padding:14px">No company holidays added yet.</div>'
        : holidays.map((h) => `
            <div class="holiday-row">
              <span><strong>${esc(h.holiday_date)}</strong> — ${esc(h.name)}</span>
              <button type="button" class="btn btn-ghost btn-sm" data-del-holiday="${h.id}" title="Remove holiday">✕</button>
            </div>
          `).join('');
      holList.querySelectorAll('[data-del-holiday]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await api(`/api/holidays/${btn.dataset.delHoliday}`, { method: 'DELETE' });
          showToast('Holiday removed.', 'info');
          await loadDashboard();
        });
      });
    }

    $('#payroll-table-wrap').innerHTML = p.rows.length === 0
      ? '<div class="empty-state">No team members to summarize yet.</div>'
      : `
        <table>
          <thead>
            <tr>
              <th>Member</th>
              <th>Dept</th>
              <th>Quota</th>
              <th>Paid Used</th>
              <th>Unpaid (LOP)</th>
              <th>Half-Days</th>
            </tr>
          </thead>
          <tbody>
            ${p.rows.map((r) => `
              <tr>
                <td><strong>${esc(r.name)}</strong></td>
                <td>${esc(r.department)}</td>
                <td>${r.annualQuota}d</td>
                <td>${r.paidDays}d</td>
                <td>${r.unpaidDays > 0 ? `<span class="badge badge-rejected">${r.unpaidDays}d LOP</span>` : '0d'}</td>
                <td>${r.halfDayCount}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;

    $('#audit-table-wrap').innerHTML = auditLogs.length === 0
      ? '<div class="empty-state">No audit events recorded yet.</div>'
      : `
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Actor</th>
              <th>Action</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            ${auditLogs.map((log) => `
              <tr>
                <td>${esc(formatDate(log.created_at))}</td>
                <td><strong>${esc(log.actor_name)}</strong> <span class="badge badge-role">${esc(log.actor_role)}</span></td>
                <td><span class="badge badge-approved">${esc(log.action)}</span></td>
                <td>${esc(log.details)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
  } catch (err) {
    $('#audit-table-wrap').innerHTML = `<div class="empty-state">${esc(err.message)}</div>`;
  }
}

function renderKpiCard({ label, value, delta, deltaType = 'positive', sub, jumpStatus = 'all', jumpNav = 'requests' }) {
  return `
    <div class="kpi-card">
      <div class="kpi-top">
        <span class="kpi-label">${esc(label)}</span>
        <button type="button" class="circle-arrow-btn kpi-jump-btn" data-jump-nav="${esc(jumpNav)}" data-jump-status="${esc(jumpStatus)}" title="Open details">↗</button>
      </div>
      <div class="kpi-main">
        <span class="kpi-value">${esc(value)}</span>
        ${delta ? `<span class="delta-pill ${esc(deltaType)}">${esc(delta)}</span>` : ''}
      </div>
      <div class="kpi-sub">${esc(sub)}</div>
    </div>
  `;
}

function renderLedgerRow(label, value, color = '#a3f522', pill = '') {
  return `
    <div class="ledger-item">
      <div class="ledger-item-left">
        <span class="ledger-label"><span class="ledger-dot" style="background:${color}"></span>${esc(label)}</span>
        <span class="ledger-val">${esc(value)}</span>
      </div>
      ${pill ? `<span class="delta-pill positive">${esc(pill)}</span>` : ''}
    </div>
  `;
}

function renderOverview() {
  const { user, dashboard } = state;
  const { analytics, ownBalance, approvers, leaves } = dashboard;
  const t = analytics.totals;

  // Row 1: 4 KPI Bento Cards
  if (user.role === 'employee') {
    $('#kpi-grid').innerHTML = [
      renderKpiCard({
        label: 'Pending Leaves',
        value: ownBalance.pendingCount,
        delta: `${ownBalance.pendingDays}d queued`,
        deltaType: 'warning',
        sub: 'Awaiting HR & Manager confirmation',
        jumpStatus: 'pending',
      }),
      renderKpiCard({
        label: 'Leaves Taken',
        value: `${ownBalance.takenDays}d`,
        delta: `${ownBalance.approvedCount} approved`,
        deltaType: 'positive',
        sub: 'Confirmed by both HR & Manager',
        jumpStatus: 'approved',
      }),
      renderKpiCard({
        label: 'Rejected / Ignored',
        value: ownBalance.rejectedCount,
        delta: ownBalance.rejectedCount > 0 ? 'Actioned' : '0 declined',
        deltaType: ownBalance.rejectedCount > 0 ? 'negative' : 'positive',
        sub: 'Declined or ignored requests',
        jumpStatus: 'rejected',
      }),
      renderKpiCard({
        label: 'Remaining Balance',
        value: `${ownBalance.remainingDays}d`,
        delta: `of ${ownBalance.annualQuota}d`,
        deltaType: 'positive',
        sub: `${Math.round((ownBalance.remainingDays / ownBalance.annualQuota) * 100)}% annual quota left`,
        jumpStatus: 'all',
      }),
    ].join('');

    const hrList = approvers.hrRecipients.map((h) => `${h.name} (${h.email})`).join(', ') || 'No HR registered';
    const mgrList = approvers.managerRecipients.map((m) => `${m.name} (${m.email})`).join(', ') || 'No Manager registered';
    $('#role-banner').innerHTML = `
      <div>
        <strong>Auto-Email Routing Active:</strong> New leave requests automatically email <strong>HR</strong> (${esc(hrList)}) &amp; <strong>Manager</strong> (${esc(mgrList)}).
      </div>
    `;
  } else if (user.role === 'hr') {
    $('#kpi-grid').innerHTML = [
      renderKpiCard({
        label: 'Pending HR Review',
        value: analytics.pendingHrAction,
        delta: `${t.pendingCount} team pending`,
        deltaType: 'warning',
        sub: 'Employee requests needing your decision',
        jumpStatus: 'pending',
      }),
      renderKpiCard({
        label: 'Team Approved',
        value: t.approvedCount,
        delta: `${t.approvedDays}d taken`,
        deltaType: 'positive',
        sub: `${t.approvalRate}% team approval rate`,
        jumpStatus: 'approved',
      }),
      renderKpiCard({
        label: 'Team Rejected',
        value: t.rejectedCount,
        delta: `${t.rejectedDays}d declined`,
        deltaType: 'negative',
        sub: 'Rejected or ignored requests',
        jumpStatus: 'rejected',
      }),
      renderKpiCard({
        label: 'My Own HR Leaves',
        value: `${ownBalance.takenDays}d`,
        delta: `${ownBalance.pendingCount} pending`,
        deltaType: 'positive',
        sub: `${ownBalance.remainingDays}d left of ${ownBalance.annualQuota}d quota`,
        jumpNav: 'own',
      }),
    ].join('');

    $('#role-banner').innerHTML = `
      <div>
        <strong>HR Dual Scope:</strong> Managing <strong>${dashboard.groupMemberCount ?? 0}</strong> member(s) in <strong>${esc(user.department)}</strong> AND your own HR leaves.
      </div>
      <div class="action-group">
        <button type="button" class="btn btn-outline btn-sm" id="banner-team-btn">Group Members (${dashboard.groupMemberCount ?? 0}) ↗</button>
        <button type="button" class="btn btn-outline btn-sm" id="banner-my-leaves-btn">My Leaves (${dashboard.ownLeaves.length}) ↗</button>
      </div>
    `;
    $('#banner-team-btn').addEventListener('click', () => switchNav('directory'));
    $('#banner-my-leaves-btn').addEventListener('click', () => switchNav('own'));
  } else {
    const hrCount = analytics.byRole.find((r) => r.role === 'HR')?.total || 0;
    const empCount = analytics.byRole.find((r) => r.role === 'Employee')?.total || 0;
    $('#kpi-grid').innerHTML = [
      renderKpiCard({
        label: 'Pending Manager',
        value: analytics.pendingManagerAction,
        delta: `${t.awaitingHrCount} awaiting HR`,
        deltaType: 'warning',
        sub: 'Requests needing final confirmation',
        jumpStatus: 'pending',
      }),
      renderKpiCard({
        label: 'All Org Leaves',
        value: t.totalRequests,
        delta: `${empCount} Emp • ${hrCount} HR`,
        deltaType: 'positive',
        sub: 'Complete Employee & HR visibility',
        jumpStatus: 'all',
      }),
      renderKpiCard({
        label: 'Approved Leaves',
        value: t.approvedCount,
        delta: `${t.approvalRate}% rate`,
        deltaType: 'positive',
        sub: `${t.approvedDays} total days confirmed`,
        jumpStatus: 'approved',
      }),
      renderKpiCard({
        label: 'Rejected / Ignored',
        value: t.rejectedCount,
        delta: `${t.rejectedDays}d declined`,
        deltaType: 'negative',
        sub: 'Declined by HR or Manager',
        jumpStatus: 'rejected',
      }),
    ].join('');

    $('#role-banner').innerHTML = `
      <div>
        <strong>Manager Org Visibility:</strong> Overseeing <strong>${dashboard.groupMemberCount ?? 0}</strong> member(s) across all departments (HR &amp; Employees).
      </div>
      <button type="button" class="btn btn-outline btn-sm" id="banner-mgr-team-btn">View Team Balances (${dashboard.groupMemberCount ?? 0}) ↗</button>
    `;
    $('#banner-mgr-team-btn').addEventListener('click', () => switchNav('directory'));
  }

  // Bind KPI jump arrows
  $$('.kpi-jump-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchNav(btn.dataset.jumpNav || 'requests', btn.dataset.jumpStatus || 'all');
    });
  });

  // Row 2 Left: Signal / Approval Ledger
  const ledgerRows = [
    ...(user.role !== 'employee' ? [renderLedgerRow('Members in Group', `${dashboard.groupMemberCount ?? 0} people`, '#a3f522')] : []),
    renderLedgerRow('Approval Rate', `${t.approvalRate}%`, '#a3f522', `${t.approvedCount} ok`),
    renderLedgerRow('Awaiting HR Step', `${t.awaitingHrCount} req`, '#f59e0b'),
    renderLedgerRow('Awaiting Manager Step', `${t.awaitingManagerCount} req`, '#f59e0b'),
    renderLedgerRow('Approved Days Taken', `${t.approvedDays} days`, '#a3f522'),
  ];
  if (user.role === 'employee') {
    ledgerRows.push(renderLedgerRow('Rejected / Ignored', `${t.rejectedCount} req`, '#ef4444'));
  }
  $('#signal-ledger').innerHTML = ledgerRows.join('');

  // Row 2 Center: Monthly Activity Bar Chart
  const totalMetricVal = state.monthlyMetric === 'days'
    ? `${t.approvedDays + t.pendingDays + t.rejectedDays} days`
    : `${t.totalRequests} requests`;
  $('#monthly-total-stat').textContent = totalMetricVal;
  $('#monthly-rate-pill').textContent = `▲ ${t.approvalRate}% approved`;
  renderMonthlyTrend($('#chart-monthly'), analytics.monthlyTrend, state.monthlyMetric);

  // Row 2 Right: Segmented Donut Ring
  renderStatusDonut($('#chart-status'), analytics.byStatus);

  // Row 3 Left: Signature Electric-Lime Insights Hero Card
  const topReason = analytics.byReason[0]?.reason || 'Sick Leave';
  const filledSegments = Math.max(1, Math.min(8, Math.round((t.approvalRate / 100) * 8) || 4));
  let insightHeadline = '';
  if (user.role === 'employee') {
    insightHeadline = `You have <span class="insights-highlight">${ownBalance.remainingDays}d</span> remaining balance, with <span class="insights-highlight">${ownBalance.pendingCount}</span> pending request(s) routed to HR &amp; Manager.`;
  } else if (user.role === 'hr') {
    insightHeadline = `<span class="insights-highlight">${analytics.pendingHrAction}</span> employee request(s) need HR review. Most frequent reason: <strong>${esc(topReason)}</strong>.`;
  } else {
    insightHeadline = `<span class="insights-highlight">${t.approvalRate}%</span> org approval rate across all HR &amp; Employee leaves, with <span class="insights-highlight">${analytics.pendingManagerAction}</span> awaiting your sign-off.`;
  }

  $('#insights-hero-card').innerHTML = `
    <span class="insights-pill">✦ Insights</span>
    <div class="insights-copy">${insightHeadline}</div>
    <div class="insights-meter" aria-hidden="true">
      ${Array.from({ length: 8 }, (_, i) => `<span class="meter-seg ${i < filledSegments ? 'filled' : ''}"></span>`).join('')}
    </div>
  `;

  // Row 3 Center: Specific Reason Breakdown
  renderHorizontalBreakdown($('#chart-reason'), analytics.byReason, {
    labelKey: 'reason',
    emptyText: 'No leave reasons recorded yet.',
  });

  // Row 3 Right: Role-tailored breakdown
  if (user.role === 'employee') {
    $('#breakdown-title').textContent = 'Approval Stage Summary';
    $('#breakdown-meta').textContent = 'HR vs Manager pipeline';
    const stageData = [
      {
        stage: 'Both HR & Manager Confirmed',
        total: t.approvedCount,
        approved: t.approvedCount,
        pending: 0,
        rejected: 0,
        days: t.approvedDays,
      },
      {
        stage: 'Awaiting HR Confirmation',
        total: t.awaitingHrCount,
        approved: 0,
        pending: t.awaitingHrCount,
        rejected: 0,
        days: leaves.filter((l) => l.overall_status === 'pending' && l.hr_status === 'pending').reduce((s, l) => s + l.days, 0),
      },
      {
        stage: 'Awaiting Manager Confirmation',
        total: t.awaitingManagerCount,
        approved: 0,
        pending: t.awaitingManagerCount,
        rejected: 0,
        days: leaves.filter((l) => l.overall_status === 'pending' && l.manager_status === 'pending').reduce((s, l) => s + l.days, 0),
      },
    ];
    renderHorizontalBreakdown($('#chart-breakdown'), stageData, { labelKey: 'stage' });
  } else if (user.role === 'hr') {
    $('#breakdown-title').textContent = 'Employee Breakdown';
    $('#breakdown-meta').textContent = 'Requests & approved days';
    const empData = analytics.byEmployee.map((e) => ({
      name: `${e.name} (${e.department})`,
      total: e.total,
      approved: e.approved,
      pending: e.pending,
      rejected: e.rejected,
      days: e.approvedDays,
    }));
    renderHorizontalBreakdown($('#chart-breakdown'), empData, {
      labelKey: 'name',
      emptyText: 'No employee leave requests in this scope.',
    });
  } else {
    $('#breakdown-title').textContent = 'Department Breakdown';
    $('#breakdown-meta').textContent = 'All HR & Employee departments';
    renderHorizontalBreakdown($('#chart-breakdown'), analytics.byDepartment, {
      labelKey: 'department',
      emptyText: 'No department leave data yet.',
    });
  }

  $('#recent-title').textContent = user.role === 'employee'
    ? 'My Recent Leave Requests'
    : user.role === 'hr'
      ? 'Recent Employee Leave Requests'
      : 'Recent Organization Leave Requests (HR & Employees)';

  renderLeaveCards($('#recent-leaves-list'), leaves.slice(0, 5));
}

function renderRequestsPanel() {
  const { leaves } = state.dashboard;
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = leaves.filter((l) => {
    if (state.statusFilter !== 'all' && l.overall_status !== state.statusFilter) {
      return false;
    }
    if (q) {
      const hay = `${l.applicant_name} ${l.applicant_email} ${l.department} ${l.reason_category} ${l.reason_details} ${l.applicant_role}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  renderLeaveCards($('#all-leaves-list'), filtered);
}

function renderOwnLeavesPanel() {
  const { ownBalance, ownLeaves } = state.dashboard;
  $('#own-kpi-grid').innerHTML = [
    renderKpiCard({
      label: 'My Pending Leaves',
      value: ownBalance.pendingCount,
      delta: `${ownBalance.pendingDays}d`,
      deltaType: 'warning',
      sub: 'Awaiting peer HR / Manager confirmation',
      jumpNav: 'own',
    }),
    renderKpiCard({
      label: 'My Approved Taken',
      value: `${ownBalance.takenDays}d`,
      delta: `${ownBalance.approvedCount} approved`,
      deltaType: 'positive',
      sub: 'Confirmed leaves taken',
      jumpNav: 'own',
    }),
    renderKpiCard({
      label: 'My Rejected Leaves',
      value: ownBalance.rejectedCount,
      deltaType: 'negative',
      sub: 'Declined / ignored requests',
      jumpNav: 'own',
    }),
    renderKpiCard({
      label: 'Remaining Balance',
      value: `${ownBalance.remainingDays}d`,
      delta: `of ${ownBalance.annualQuota}d`,
      deltaType: 'positive',
      sub: 'Annual HR leave balance',
      jumpNav: 'own',
    }),
  ].join('');

  renderLeaveCards($('#own-leaves-list'), ownLeaves);
}

function renderLeaveCards(container, leaves) {
  if (!leaves || leaves.length === 0) {
    container.innerHTML = '<div class="empty-state">No leave requests match this view.</div>';
    return;
  }

  const currentUser = state.user;

  container.innerHTML = leaves.map((l) => {
    const canHrAct = currentUser.role === 'hr'
      && l.user_id !== currentUser.id
      && l.overall_status === 'pending'
      && l.hr_status === 'pending';

    const canMgrAct = currentUser.role === 'manager'
      && l.user_id !== currentUser.id
      && l.overall_status === 'pending'
      && l.manager_status === 'pending';

    const showActions = canHrAct || canMgrAct;
    const todayIso = new Date().toISOString().slice(0, 10);
    const canCancel = l.user_id === currentUser.id
      && (l.overall_status === 'pending' || (l.overall_status === 'approved' && l.start_date >= todayIso));
    const dayModeText = l.day_mode === 'first_half'
      ? ' • First Half'
      : l.day_mode === 'second_half'
        ? ' • Second Half'
        : '';

    return `
      <article class="leave-card">
        <div class="leave-card-top">
          <div>
            <div class="leave-applicant">
              <span class="leave-title">#${l.id} • ${esc(l.applicant_name)}</span>
              <span class="badge badge-role">${esc(l.applicant_role)}</span>
              ${l.isUrgent ? `<span class="badge urgent-badge">⏰ Starts Soon</span>` : ''}
              <span class="leave-meta">${esc(l.department)} • ${esc(l.applicant_email)}</span>
            </div>
            <div class="leave-meta" style="margin-top:4px">
              Applied ${formatDate(l.created_at)}
            </div>
          </div>
          <span class="badge badge-${esc(l.overall_status)}">${esc(l.overall_status)}</span>
        </div>

        ${l.overlapCount > 0 ? `
          <div class="overlap-banner">
            ⚠ ${l.overlapCount} ${esc(l.department)} Dept Overlap(s): ${esc(l.overlaps.map((o) => `${o.applicant_name} (${o.start_date}→${o.end_date})`).join(', '))}
          </div>
        ` : ''}

        <div class="leave-details">
          <div>
            <strong>Reason:</strong> ${esc(l.reason_category)}
            ${l.reason_details ? `<span style="color:#8c968b"> — ${esc(l.reason_details)}</span>` : ''}
          </div>
          <div>
            <strong>Dates:</strong> ${esc(l.start_date)} → ${esc(l.end_date)} (${l.days} day${l.days === 1 ? '' : 's'}${dayModeText})
          </div>
        </div>

        <div class="pipeline-row">
          <div class="pipeline-steps">
            <span class="step-chip ${esc(l.hr_status)}">
              HR: ${esc(l.hr_status.toUpperCase())}${l.hr_reviewer_name ? ` (${esc(l.hr_reviewer_name)})` : ''}
            </span>
            <span style="color:#656e64">→</span>
            <span class="step-chip ${esc(l.manager_status)}">
              Manager: ${esc(l.manager_status.toUpperCase())}${l.manager_reviewer_name ? ` (${esc(l.manager_reviewer_name)})` : ''}
            </span>
          </div>

          <div class="action-group">
            ${showActions ? `
              <button type="button" class="btn btn-success btn-sm" data-decide="approve" data-id="${l.id}">Approve</button>
              <button type="button" class="btn btn-danger btn-sm" data-decide="reject" data-id="${l.id}">Reject</button>
              <button type="button" class="btn btn-warning btn-sm" data-decide="ignore" data-id="${l.id}">Ignore</button>
            ` : ''}
            ${canCancel ? `
              <button type="button" class="btn btn-outline btn-sm" data-cancel="${l.id}">Withdraw</button>
            ` : ''}
          </div>
        </div>
      </article>
    `;
  }).join('');

  container.querySelectorAll('[data-decide]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const leaveId = Number(btn.dataset.id);
      const decision = btn.dataset.decide;
      openDecisionModal(leaveId, decision);
    });
  });

  container.querySelectorAll('[data-cancel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const leaveId = Number(btn.dataset.cancel);
      try {
        await api(`/api/leaves/${leaveId}/cancel`, { method: 'POST', body: '{}' });
        showToast(`Leave #${leaveId} withdrawn and HR/Manager notified.`, 'info');
        await loadDashboard();
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });
  });
}

function renderEmailsPanel() {
  const { emails, mailSettings } = state.dashboard;
  const banner = $('#mail-connection-banner');
  if (mailSettings?.enabled) {
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div>
        <strong>Real Mail Connected (${esc(mailSettings.provider.toUpperCase())}):</strong>
        Sending live emails via <code>${esc(mailSettings.host)}:${mailSettings.port}</code> as <strong>${esc(mailSettings.fromEmail)}</strong>.
      </div>
    `;
  } else {
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div>
        <strong>Mail Server Not Connected Yet:</strong> Emails are currently logged in this Outbox only. Connect Gmail, Outlook, SMTP, or 1-click Ethereal Test Mail to send real emails.
      </div>
      <button type="button" class="btn btn-primary btn-sm" id="banner-connect-mail-btn">Connect Mail Now ↗</button>
    `;
    $('#banner-connect-mail-btn')?.addEventListener('click', openMailModal);
  }

  const container = $('#emails-list');
  if (!emails || emails.length === 0) {
    container.innerHTML = '<div class="empty-state">No emails have been generated yet.</div>';
    return;
  }

  container.innerHTML = emails.map((mail) => {
    const isSent = mail.delivery_mode.includes('smtp') || mail.delivery_mode.includes('ethereal');
    const badgeClass = isSent ? 'badge-approved' : 'badge-pending';
    return `
      <div class="email-card">
        <div class="email-card-head">
          <span class="email-subject">${esc(mail.subject)}</span>
          <div class="email-actions">
            ${mail.preview_url ? `<a class="preview-link" href="${esc(mail.preview_url)}" target="_blank" rel="noopener noreferrer">Open Sent Email ↗</a>` : ''}
            <span class="badge ${badgeClass}">${esc(mail.delivery_mode)}</span>
          </div>
        </div>
        <div class="email-meta">
          <strong>To:</strong> ${esc(mail.to_name)} &lt;${esc(mail.to_email)}&gt; (${esc(mail.to_role.toUpperCase())})
          ${mail.cc_emails ? ` • <strong>Routed With:</strong> ${esc(mail.cc_emails)}` : ''}
          • ${formatDate(mail.created_at)}
          ${mail.delivery_error ? ` • <span style="color:#f87171">Error: ${esc(mail.delivery_error)}</span>` : ''}
        </div>
        <pre class="email-body">${esc(mail.body)}</pre>
      </div>
    `;
  }).join('');
}

function renderDirectoryPanel() {
  const members = state.dashboard.groupMembers || [];
  const user = state.user;

  const totalTaken = members.reduce((s, m) => s + m.takenDays, 0);
  const totalQuota = members.reduce((s, m) => s + m.annualQuota, 0);
  const totalPendingReqs = members.reduce((s, m) => s + m.pendingCount, 0);
  const totalPendingDays = members.reduce((s, m) => s + m.pendingDays, 0);
  const totalRemaining = members.reduce((s, m) => s + m.remainingDays, 0);

  $('#team-kpi-grid').innerHTML = [
    renderKpiCard({
      label: 'Members in Group',
      value: members.length,
      delta: user.role === 'hr' ? `${user.department} Dept` : 'All Depts',
      deltaType: 'positive',
      sub: user.role === 'hr' ? `Employees under ${user.department} HR` : 'All HR & Employees in company',
      jumpNav: 'directory',
    }),
    renderKpiCard({
      label: 'Total Leaves Taken',
      value: `${totalTaken}d`,
      delta: `out of ${totalQuota}d`,
      deltaType: 'positive',
      sub: 'Combined approved days used',
      jumpStatus: 'approved',
    }),
    renderKpiCard({
      label: 'Pending Leaves',
      value: totalPendingReqs,
      delta: `${totalPendingDays}d queued`,
      deltaType: 'warning',
      sub: 'Requests currently awaiting confirmation',
      jumpStatus: 'pending',
    }),
    renderKpiCard({
      label: 'Remaining Out Of Quota',
      value: `${totalRemaining}d`,
      delta: totalQuota > 0 ? `${Math.round((totalRemaining / totalQuota) * 100)}% left` : '0%',
      deltaType: 'positive',
      sub: 'Available leave days across group',
      jumpNav: 'directory',
    }),
  ].join('');

  $('#team-panel-title').textContent = user.role === 'hr'
    ? `${user.department} Department Members (${members.length})`
    : `Organization Members — HR & Employees (${members.length})`;
  $('#team-panel-subtitle').textContent = user.role === 'hr'
    ? `Each person in ${user.department}: total leaves taken, pending leaves, and remaining out of quota`
    : 'Every HR & Employee across all departments with taken, pending, and remaining leave balances';

  if (members.length === 0) {
    $('#directory-table-wrap').innerHTML = '<div class="empty-state">No members in this group yet. Click "+ Add Member" to add one.</div>';
    return;
  }

  $('#directory-table-wrap').innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Member</th>
          <th>Role &amp; Dept</th>
          <th>Total Leaves (Taken / Out Of)</th>
          <th>Pending Leaves</th>
          <th>Rejected</th>
          <th>Remaining Balance</th>
        </tr>
      </thead>
      <tbody>
        ${members.map((m) => {
          const usedPct = m.annualQuota > 0 ? Math.min(100, Math.round((m.takenDays / m.annualQuota) * 100)) : 0;
          return `
            <tr>
              <td>
                <strong>${esc(m.name)}</strong>
                <div class="card-meta">${esc(m.email)}</div>
              </td>
              <td>
                <span class="badge badge-role">${esc(m.role)}</span>
                <div class="card-meta" style="margin-top:3px">${esc(m.department)}</div>
              </td>
              <td style="min-width:170px">
                <div style="display:flex;justify-content:space-between;font-size:0.82rem;margin-bottom:4px">
                  <strong>${m.takenDays} / ${m.annualQuota} days</strong>
                  <span style="color:#8c968b">${m.approvedCount} req</span>
                </div>
                <div class="hbar-track">
                  <div style="width:${usedPct}%;background:#a3f522"></div>
                </div>
              </td>
              <td>
                ${m.pendingCount > 0
                  ? `<span class="badge badge-pending">${m.pendingCount} pending (${m.pendingDays}d)</span>`
                  : `<span class="card-meta">0 pending</span>`}
              </td>
              <td>${m.rejectedCount}</td>
              <td>
                <strong style="color:#a3f522">${m.remainingDays}d left</strong>
                <div class="card-meta">of ${m.annualQuota}d</div>
              </td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;
}

function renderNotificationsDrawer() {
  const { notifications } = state.dashboard;
  const container = $('#notifications-list');
  if (!notifications || notifications.length === 0) {
    container.innerHTML = '<div class="empty-state">You have no notifications yet.</div>';
    return;
  }

  container.innerHTML = notifications.map((n) => `
    <div class="notif-item ${esc(n.type)} ${n.is_read ? '' : 'unread'}" data-notif-id="${n.id}">
      <div class="notif-title">${esc(n.title)} ${n.is_read ? '' : '• <span style="color:#a3f522">NEW</span>'}</div>
      <div class="notif-msg">${esc(n.message)}</div>
      <div class="notif-time">${formatDate(n.created_at)}</div>
    </div>
  `).join('');

  container.querySelectorAll('[data-notif-id]').forEach((item) => {
    item.addEventListener('click', async () => {
      await api('/api/notifications/read', {
        method: 'POST',
        body: JSON.stringify({ id: Number(item.dataset.notifId) }),
      });
      await loadDashboard();
    });
  });
}

// ─── MODALS: APPLY LEAVE & REVIEW DECISION ──────────────────────────
function updateDurationAndRoutingPreview() {
  const dayMode = $('#leave-day-mode')?.value || 'full';
  const start = $('#leave-start-date').value;
  if (dayMode !== 'full' && start) {
    $('#leave-end-date').value = start;
  }
  const end = $('#leave-end-date').value;
  const preview = $('#leave-duration-preview');

  if (!start || !end) {
    preview.textContent = 'Select start and end dates to calculate leave duration';
  } else {
    const s = new Date(`${start}T00:00:00Z`);
    const e = new Date(`${end}T00:00:00Z`);
    if (e < s) {
      preview.textContent = 'End date must be on or after start date';
    } else {
      const excludeWeekends = state.dashboard?.excludeWeekends ?? true;
      const holidaySet = new Set((state.dashboard?.holidays || []).map((h) => h.holiday_date));
      let workingDays = 0;
      let skippedWeekends = 0;
      let skippedHolidays = 0;
      const cursor = new Date(s);
      while (cursor <= e) {
        const iso = cursor.toISOString().slice(0, 10);
        const dow = cursor.getUTCDay();
        if (excludeWeekends && (dow === 0 || dow === 6)) {
          skippedWeekends += 1;
        } else if (holidaySet.has(iso)) {
          skippedHolidays += 1;
        } else {
          workingDays += 1;
        }
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }

      if (workingDays === 0) {
        preview.textContent = '0 working days (selected dates are all weekends/holidays)';
      } else if (dayMode !== 'full') {
        const label = dayMode === 'first_half' ? 'First Half' : 'Second Half';
        preview.textContent = `Working Duration: 0.5 day (${label} on ${start})`;
      } else {
        const notes = [];
        if (skippedWeekends > 0) notes.push(`${skippedWeekends} weekend day(s) excluded`);
        if (skippedHolidays > 0) notes.push(`${skippedHolidays} holiday(s) excluded`);
        preview.textContent = `Working Duration: ${workingDays} day${workingDays > 1 ? 's' : ''}${notes.length ? ` (${notes.join(', ')})` : ''}`;
      }
    }
  }

  if (state.dashboard?.approvers) {
    const { hrRecipients, managerRecipients } = state.dashboard.approvers;
    const hrStr = hrRecipients.map((u) => `${u.name} <${u.email}>`).join(', ')
      || `No HR registered in ${state.user.department} yet`;
    const mgrStr = managerRecipients.map((u) => `${u.name} <${u.email}>`).join(', ') || 'None registered yet';
    $('#routing-targets').innerHTML = `
      <div>• <strong>${esc(state.user.department)} HR Mail:</strong> ${esc(hrStr)}</div>
      <div>• <strong>Manager Mail:</strong> ${esc(mgrStr)}</div>
      <div>• <strong>Confirmation Copy:</strong> ${esc(state.user.email)}</div>
    `;
  }
}

function openApplyModal() {
  $('#apply-error').classList.add('hidden');
  $('#apply-leave-form').reset();
  $('#leave-day-mode').value = 'full';
  syncCustomSelect($('#leave-reason-category'));
  syncCustomSelect($('#leave-day-mode'));
  const today = new Date().toISOString().slice(0, 10);
  $('#leave-start-date').value = today;
  $('#leave-end-date').value = today;
  updateDurationAndRoutingPreview();
  $('#apply-modal').classList.remove('hidden');
}

function openDecisionModal(leaveId, decision) {
  state.pendingDecision = { leaveId, decision };
  const label = decision === 'approve'
    ? 'Approve Leave Request'
    : decision === 'ignore'
      ? 'Ignore Leave Request (Marks as Rejected)'
      : 'Reject Leave Request';
  $('#decision-modal-title').textContent = `${label} #${leaveId}`;
  $('#decision-modal-subtitle').textContent = decision === 'approve'
    ? 'When both HR and Manager confirm, the applicant receives an approval email & website notification.'
    : 'Rejecting or ignoring immediately marks the leave as Rejected and notifies the applicant.';
  $('#decision-comment').value = '';
  const confirmBtn = $('#confirm-decision-btn');
  confirmBtn.className = `btn ${decision === 'approve' ? 'btn-success' : decision === 'ignore' ? 'btn-warning' : 'btn-danger'}`;
  confirmBtn.textContent = decision === 'approve' ? 'Confirm Approval' : decision === 'ignore' ? 'Confirm Ignore → Reject' : 'Confirm Rejection';
  $('#decision-modal').classList.remove('hidden');
}

function openMailModal() {
  const alertEl = $('#mail-modal-alert');
  alertEl.classList.add('hidden');
  const s = state.dashboard?.mailSettings;
  $('#mail-provider').value = s?.provider && s.provider !== 'none' ? s.provider : 'gmail';
  syncCustomSelect($('#mail-provider'));
  $('#mail-host').value = s?.host || 'smtp.gmail.com';
  $('#mail-port').value = s?.port || 587;
  $('#mail-user').value = s?.user || '';
  $('#mail-pass').value = '';
  $('#mail-from-email').value = s?.fromEmail || s?.user || '';
  $('#mail-test-to').value = state.user?.email || '';
  $('#mail-modal').classList.remove('hidden');
}

function showMailModalAlert(msg, isSuccess = false) {
  const el = $('#mail-modal-alert');
  el.className = `alert ${isSuccess ? 'alert-success' : 'alert-danger'}`;
  el.innerHTML = msg;
  el.classList.remove('hidden');
}

function collectMailPayload() {
  const provider = $('#mail-provider').value;
  const port = Number($('#mail-port').value || 587);
  return {
    provider,
    host: $('#mail-host').value,
    port,
    secure: port === 465,
    user: $('#mail-user').value,
    pass: $('#mail-pass').value,
    fromEmail: $('#mail-from-email').value || $('#mail-user').value,
    enabled: true,
  };
}

function setupMailHandlers() {
  $('#mail-connect-btn').addEventListener('click', openMailModal);
  $('#outbox-connect-mail-btn').addEventListener('click', openMailModal);
  $('#close-mail-modal').addEventListener('click', () => $('#mail-modal').classList.add('hidden'));
  $('#cancel-mail-modal').addEventListener('click', () => $('#mail-modal').classList.add('hidden'));

  $('#mail-provider').addEventListener('change', (e) => {
    const val = e.target.value;
    if (val === 'gmail') {
      $('#mail-host').value = 'smtp.gmail.com';
      $('#mail-port').value = 587;
    } else if (val === 'outlook') {
      $('#mail-host').value = 'smtp.office365.com';
      $('#mail-port').value = 587;
    }
  });

  $('#setup-ethereal-btn').addEventListener('click', async () => {
    const btn = $('#setup-ethereal-btn');
    btn.disabled = true;
    btn.textContent = 'Connecting...';
    try {
      const res = await api('/api/mail/ethereal', { method: 'POST', body: '{}' });
      const testRes = await api('/api/mail/test', {
        method: 'POST',
        body: JSON.stringify({ toEmail: $('#mail-test-to').value || state.user.email }),
      });
      await loadDashboard();
      $('#mail-host').value = res.settings.host;
      $('#mail-port').value = res.settings.port;
      $('#mail-user').value = res.settings.user;
      $('#mail-from-email').value = res.settings.fromEmail;
      $('#mail-provider').value = 'ethereal';
      syncCustomSelect($('#mail-provider'));
      showMailModalAlert(
        `Ethereal live SMTP connected &amp; test email delivered! ${testRes.previewUrl ? `<a class="preview-link" href="${esc(testRes.previewUrl)}" target="_blank" rel="noopener noreferrer">View Test Email ↗</a>` : ''}`,
        true
      );
      showToast('Ethereal live SMTP connected! Real emails will now send automatically.', 'success');
    } catch (err) {
      showMailModalAlert(esc(err.message), false);
    } finally {
      btn.disabled = false;
      btn.textContent = '1-Click Connect Ethereal';
    }
  });

  $('#save-only-mail-btn').addEventListener('click', async () => {
    try {
      await api('/api/mail/settings', {
        method: 'POST',
        body: JSON.stringify(collectMailPayload()),
      });
      await loadDashboard();
      showMailModalAlert('Mail settings saved! Use Save & Send Test Mail to verify live SMTP.', true);
      showToast('Mail connection settings saved.', 'success');
    } catch (err) {
      showMailModalAlert(esc(err.message), false);
    }
  });

  $('#mail-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('#save-test-mail-btn');
    btn.disabled = true;
    try {
      await api('/api/mail/settings', {
        method: 'POST',
        body: JSON.stringify(collectMailPayload()),
      });
      const testRes = await api('/api/mail/test', {
        method: 'POST',
        body: JSON.stringify({ toEmail: $('#mail-test-to').value || state.user.email }),
      });
      await loadDashboard();
      showMailModalAlert(
        `Connected &amp; test email sent via ${esc(testRes.provider.toUpperCase())}! ${testRes.previewUrl ? `<a class="preview-link" href="${esc(testRes.previewUrl)}" target="_blank" rel="noopener noreferrer">Open Preview ↗</a>` : ''}`,
        true
      );
      showToast('SMTP verified & test email sent!', 'success');
    } catch (err) {
      showMailModalAlert(esc(err.message), false);
    } finally {
      btn.disabled = false;
    }
  });
}

function setupDashboardHandlers() {
  $$('.rail-btn[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => switchNav(btn.dataset.nav));
  });
  $$('.pill-nav-btn[data-nav-pill]').forEach((btn) => {
    btn.addEventListener('click', () => switchNav(btn.dataset.navPill));
  });

  $('#view-all-requests-btn').addEventListener('click', () => switchNav('requests'));
  $('#recent-view-all-btn').addEventListener('click', () => switchNav('requests'));
  $('#ledger-quick-btn').addEventListener('click', () => switchNav('requests', 'pending'));

  $$('#monthly-metric-tabs .mini-seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.monthlyMetric = btn.dataset.metric;
      $$('#monthly-metric-tabs .mini-seg').forEach((b) => b.classList.toggle('active', b === btn));
      renderOverview();
    });
  });

  $$('#status-filters .filter-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      state.statusFilter = pill.dataset.status;
      $$('#status-filters .filter-pill').forEach((p) => p.classList.toggle('active', p === pill));
      renderRequestsPanel();
    });
  });

  $('#leave-search').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderRequestsPanel();
  });

  $('#apply-leave-btn').addEventListener('click', openApplyModal);
  $('#own-apply-btn').addEventListener('click', openApplyModal);
  $('#close-apply-modal').addEventListener('click', () => $('#apply-modal').classList.add('hidden'));
  $('#cancel-apply-modal').addEventListener('click', () => $('#apply-modal').classList.add('hidden'));
  $('#leave-start-date').addEventListener('change', updateDurationAndRoutingPreview);
  $('#leave-end-date').addEventListener('change', updateDurationAndRoutingPreview);
  $('#leave-day-mode')?.addEventListener('change', updateDurationAndRoutingPreview);

  $('#cal-prev-btn')?.addEventListener('click', () => {
    if (state.calendarMonth === 0) {
      state.calendarMonth = 11;
      state.calendarYear -= 1;
    } else {
      state.calendarMonth -= 1;
    }
    renderCalendarPanel();
  });
  $('#cal-next-btn')?.addEventListener('click', () => {
    if (state.calendarMonth === 11) {
      state.calendarMonth = 0;
      state.calendarYear += 1;
    } else {
      state.calendarMonth += 1;
    }
    renderCalendarPanel();
  });
  $('#cal-today-btn')?.addEventListener('click', () => {
    const now = new Date();
    state.calendarYear = now.getFullYear();
    state.calendarMonth = now.getMonth();
    renderCalendarPanel();
  });

  $('#toggle-weekends-btn')?.addEventListener('click', async () => {
    const nextVal = !(state.dashboard?.excludeWeekends ?? true);
    await api('/api/company/policy', {
      method: 'POST',
      body: JSON.stringify({ excludeWeekends: nextVal }),
    });
    showToast(`Weekend exclusion turned ${nextVal ? 'ON' : 'OFF'}.`, 'info');
    await loadDashboard();
  });

  $('#add-holiday-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/holidays', {
        method: 'POST',
        body: JSON.stringify({
          holidayDate: $('#holiday-date').value,
          name: $('#holiday-name').value.trim(),
        }),
      });
      $('#add-holiday-form').reset();
      showToast('Company holiday added!', 'success');
      await loadDashboard();
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  $('#send-reminders-btn')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/leaves/send-reminders', { method: 'POST', body: '{}' });
      showToast(`Sent ${res.remindersSent} reminder(s) across ${res.pendingCount} pending leave(s).`, 'success');
      await loadDashboard();
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  $('#apply-leave-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#apply-error');
    errEl.classList.add('hidden');
    const form = e.currentTarget;

    try {
      const res = await api('/api/leaves', {
        method: 'POST',
        body: JSON.stringify({
          reasonCategory: form.reasonCategory.value,
          dayMode: form.dayMode.value,
          reasonDetails: form.reasonDetails.value,
          startDate: form.startDate.value,
          endDate: form.endDate.value,
        }),
      });
      $('#apply-modal').classList.add('hidden');
      const liveSentCount = (res.emailsSent || []).filter(
        (m) => m.delivery_mode.includes('smtp') || m.delivery_mode.includes('ethereal')
      ).length;
      const mailNote = liveSentCount > 0
        ? `Sent ${liveSentCount} live email(s) + website notifications!`
        : `Logged ${res.emailsSent.length} email(s) in Outbox + website alerts (connect Mail for inbox delivery).`;
      showToast(`Leave #${res.leave.id} submitted! ${mailNote}`, 'success');
      await loadDashboard();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('#close-decision-modal').addEventListener('click', () => $('#decision-modal').classList.add('hidden'));
  $('#cancel-decision-modal').addEventListener('click', () => $('#decision-modal').classList.add('hidden'));

  $('#decision-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.pendingDecision) return;
    const { leaveId, decision } = state.pendingDecision;
    const comment = $('#decision-comment').value;

    try {
      const res = await api(`/api/leaves/${leaveId}/decision`, {
        method: 'POST',
        body: JSON.stringify({ decision, comment }),
      });
      $('#decision-modal').classList.add('hidden');
      const status = res.leave.overall_status;
      if (status === 'approved') {
        showToast(`Leave #${leaveId} approved! Applicant notified via email & website.`, 'success');
      } else if (status === 'rejected') {
        showToast(`Leave #${leaveId} rejected. Applicant notified via email & website.`, 'danger');
      } else {
        showToast(`Confirmation recorded for Leave #${leaveId}. Awaiting second approver.`, 'info');
      }
      await loadDashboard();
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  $('#check-ignored-btn').addEventListener('click', async () => {
    try {
      const res = await api('/api/leaves/check-ignored', { method: 'POST', body: '{}' });
      if (res.processedCount > 0) {
        showToast(`Marked ${res.processedCount} overdue pending request(s) as ignored → rejected.`, 'danger');
        await loadDashboard();
      } else {
        showToast('No overdue pending requests found past their start date.', 'info');
      }
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  $('#notif-toggle-btn').addEventListener('click', () => $('#notif-drawer').classList.toggle('hidden'));
  $('#close-notif-drawer').addEventListener('click', () => $('#notif-drawer').classList.add('hidden'));
  $('#mark-all-read-btn').addEventListener('click', async () => {
    await api('/api/notifications/read', { method: 'POST', body: '{}' });
    await loadDashboard();
  });

  $('#logout-btn').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    stopNotificationPolling();
    state.user = null;
    state.dashboard = null;
    state.knownNotificationIds = new Set();
    state.hasLoadedInitialNotifs = false;
    state.statusFilter = 'all';
    state.searchQuery = '';
    switchNav('overview');
    $('#notif-drawer').classList.add('hidden');
    $('#app-view').classList.add('hidden');
    $('#auth-view').classList.remove('hidden');
  });
}

function syncCustomSelect(selectEl) {
  if (!selectEl || !selectEl._lpSync) return;
  selectEl._lpSync();
}

function setupCustomSelects() {
  const closeAll = (exceptWrap = null) => {
    $$('.lp-select-wrap.open').forEach((w) => {
      if (w !== exceptWrap) {
        w.classList.remove('open');
        w.querySelector('.lp-select-trigger')?.setAttribute('aria-expanded', 'false');
      }
    });
  };

  $$('select').forEach((select) => {
    if (select.dataset.lpEnhanced === '1') return;
    select.dataset.lpEnhanced = '1';

    const wrap = document.createElement('div');
    wrap.className = 'lp-select-wrap';
    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);
    select.classList.add('lp-native-select');

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'lp-select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');

    const labelSpan = document.createElement('span');
    labelSpan.className = 'lp-select-label';
    const caret = document.createElement('span');
    caret.className = 'lp-select-caret';
    caret.textContent = '▼';
    trigger.append(labelSpan, caret);

    const menu = document.createElement('div');
    menu.className = 'lp-select-menu';
    menu.setAttribute('role', 'listbox');

    wrap.append(trigger, menu);

    const sync = () => {
      const selectedOpt = select.options[select.selectedIndex] || select.options[0];
      labelSpan.textContent = selectedOpt ? selectedOpt.textContent : '';
      labelSpan.style.color = selectedOpt && selectedOpt.value === '' ? 'var(--text-subtle)' : 'var(--text)';

      menu.innerHTML = '';
      Array.from(select.options).forEach((opt) => {
        if (opt.value === '' && opt.disabled) return;
        const item = document.createElement('button');
        item.type = 'button';
        item.className = `lp-select-option${opt.value === select.value ? ' selected' : ''}`;
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', opt.value === select.value ? 'true' : 'false');
        item.innerHTML = `<span>${esc(opt.textContent)}</span>${opt.value === select.value ? '<span class="lp-select-check">✓</span>' : ''}`;
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          select.value = opt.value;
          sync();
          select.dispatchEvent(new Event('change', { bubbles: true }));
          closeAll();
          trigger.focus();
        });
        menu.appendChild(item);
      });
    };

    select._lpSync = sync;
    select.addEventListener('change', sync);
    sync();

    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = !wrap.classList.contains('open');
      closeAll(wrap);
      wrap.classList.toggle('open', willOpen);
      trigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
  });

  document.addEventListener('click', () => closeAll());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAll();
  });
}

function openAddMemberModal() {
  const errEl = $('#add-member-error');
  errEl.classList.add('hidden');
  $('#add-member-form').reset();
  const isHr = state.user?.role === 'hr';
  $('#member-role-dept-row').classList.toggle('hidden', isHr);
  if (isHr) {
    $('#member-role').value = 'employee';
    $('#member-department').value = state.user.department;
    $('#add-member-subtitle').textContent = `Adding a new Employee directly to ${state.user.department} Department.`;
  } else {
    $('#member-role').value = 'employee';
    $('#member-department').value = 'Engineering';
    $('#add-member-subtitle').textContent = 'Add a new HR or Employee to any department in your company.';
  }
  syncCustomSelect($('#member-role'));
  syncCustomSelect($('#member-department'));
  $('#member-quota').value = 24;
  $('#member-password').value = 'Password@123';
  $('#add-member-modal').classList.remove('hidden');
}

function setupAddMemberHandlers() {
  $('#open-add-member-btn')?.addEventListener('click', openAddMemberModal);
  $('#close-add-member-modal')?.addEventListener('click', () => $('#add-member-modal').classList.add('hidden'));
  $('#cancel-add-member-modal')?.addEventListener('click', () => $('#add-member-modal').classList.add('hidden'));

  $('#add-member-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#add-member-error');
    errEl.classList.add('hidden');
    const form = e.currentTarget;
    const isHr = state.user?.role === 'hr';

    try {
      const res = await api('/api/team/members', {
        method: 'POST',
        body: JSON.stringify({
          role: isHr ? 'employee' : form.role.value,
          department: isHr ? state.user.department : form.department.value,
          name: form.name.value,
          email: form.email.value,
          password: form.password.value,
          annualLeaveQuota: Number(form.annualLeaveQuota.value || 24),
        }),
      });
      $('#add-member-modal').classList.add('hidden');
      showToast(`Added ${res.member.name} (${res.member.department}) to your group!`, 'success');
      await loadDashboard();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
}

setupCustomSelects();
setupAuthHandlers();
setupMailHandlers();
setupAddMemberHandlers();
setupDashboardHandlers();
loadDashboard();
