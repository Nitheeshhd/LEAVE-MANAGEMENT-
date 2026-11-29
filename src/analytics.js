import { attachOverlapConflicts, attachUrgencyFlags, buildPayrollSummary } from './leave-utils.js';

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Compute status counts, day totals, reason breakdown, department breakdown,
 * role breakdown, and monthly trends for an arbitrary array of leave rows.
 */
export function summarizeLeaves(leaves) {
  let pendingCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;
  let cancelledCount = 0;
  let pendingDays = 0;
  let approvedDays = 0;
  let rejectedDays = 0;
  let awaitingHrCount = 0;
  let awaitingManagerCount = 0;

  const byReasonMap = new Map();
  const byDepartmentMap = new Map();
  const byRoleMap = new Map([
    ['employee', { role: 'Employee', total: 0, approved: 0, pending: 0, rejected: 0, days: 0 }],
    ['hr', { role: 'HR', total: 0, approved: 0, pending: 0, rejected: 0, days: 0 }],
  ]);
  const byMonthMap = new Map();
  const byEmployeeMap = new Map();

  for (const l of leaves) {
    const daysNum = Number(l.days || 0);
    if (l.overall_status === 'cancelled') {
      cancelledCount += 1;
      continue;
    }

    if (l.overall_status === 'pending') {
      pendingCount += 1;
      pendingDays += daysNum;
      if (l.hr_status === 'pending') awaitingHrCount += 1;
      if (l.manager_status === 'pending') awaitingManagerCount += 1;
    } else if (l.overall_status === 'approved') {
      approvedCount += 1;
      approvedDays += daysNum;
    } else {
      rejectedCount += 1;
      rejectedDays += daysNum;
    }

    const reasonEntry = byReasonMap.get(l.reason_category) || {
      reason: l.reason_category,
      count: 0,
      days: 0,
      approved: 0,
      pending: 0,
      rejected: 0,
    };
    reasonEntry.count += 1;
    reasonEntry.days = Number((reasonEntry.days + daysNum).toFixed(1));
    reasonEntry[l.overall_status] += 1;
    byReasonMap.set(l.reason_category, reasonEntry);

    const deptEntry = byDepartmentMap.get(l.department) || {
      department: l.department,
      total: 0,
      approved: 0,
      pending: 0,
      rejected: 0,
      days: 0,
    };
    deptEntry.total += 1;
    deptEntry.days = Number((deptEntry.days + daysNum).toFixed(1));
    deptEntry[l.overall_status] += 1;
    byDepartmentMap.set(l.department, deptEntry);

    const roleKey = l.applicant_role === 'hr' ? 'hr' : 'employee';
    const roleEntry = byRoleMap.get(roleKey);
    roleEntry.total += 1;
    roleEntry.days = Number((roleEntry.days + daysNum).toFixed(1));
    roleEntry[l.overall_status] += 1;

    const ym = (l.start_date || l.created_at || '').slice(0, 7);
    if (ym && ym.length === 7) {
      const [yearStr, monthStr] = ym.split('-');
      const mIdx = Math.max(0, Math.min(11, Number(monthStr) - 1));
      const label = `${MONTH_LABELS[mIdx]} ${yearStr.slice(2)}`;
      const mEntry = byMonthMap.get(ym) || {
        ym,
        label,
        total: 0,
        approved: 0,
        pending: 0,
        rejected: 0,
        days: 0,
      };
      mEntry.total += 1;
      mEntry.days = Number((mEntry.days + daysNum).toFixed(1));
      mEntry[l.overall_status] += 1;
      byMonthMap.set(ym, mEntry);
    }

    const empKey = `${l.user_id}`;
    const empEntry = byEmployeeMap.get(empKey) || {
      userId: l.user_id,
      name: l.applicant_name,
      email: l.applicant_email,
      role: l.applicant_role,
      department: l.department,
      total: 0,
      approved: 0,
      pending: 0,
      rejected: 0,
      approvedDays: 0,
    };
    empEntry.total += 1;
    empEntry[l.overall_status] += 1;
    if (l.overall_status === 'approved') {
      empEntry.approvedDays = Number((empEntry.approvedDays + daysNum).toFixed(1));
    }
    byEmployeeMap.set(empKey, empEntry);
  }

  const totalRequests = pendingCount + approvedCount + rejectedCount;
  const decided = approvedCount + rejectedCount;
  const approvalRate = decided > 0 ? Math.round((approvedCount / decided) * 100) : 0;

  return {
    totals: {
      totalRequests,
      pendingCount,
      approvedCount,
      rejectedCount,
      cancelledCount,
      pendingDays: Number(pendingDays.toFixed(1)),
      approvedDays: Number(approvedDays.toFixed(1)),
      rejectedDays: Number(rejectedDays.toFixed(1)),
      awaitingHrCount,
      awaitingManagerCount,
      approvalRate,
    },
    byStatus: [
      { key: 'approved', label: 'Approved', count: approvedCount, days: Number(approvedDays.toFixed(1)) },
      { key: 'pending', label: 'Pending', count: pendingCount, days: Number(pendingDays.toFixed(1)) },
      { key: 'rejected', label: 'Rejected / Ignored', count: rejectedCount, days: Number(rejectedDays.toFixed(1)) },
    ],
    byReason: Array.from(byReasonMap.values()).sort((a, b) => b.count - a.count),
    byDepartment: Array.from(byDepartmentMap.values()).sort((a, b) => b.total - a.total),
    byRole: Array.from(byRoleMap.values()),
    monthlyTrend: Array.from(byMonthMap.values()).sort((a, b) => a.ym.localeCompare(b.ym)),
    byEmployee: Array.from(byEmployeeMap.values()).sort((a, b) => b.total - a.total),
  };
}

function buildMemberStats(members, leaves) {
  const statsByUser = new Map();
  for (const m of members) {
    const quota = Number(m.annual_leave_quota || 24);
    statsByUser.set(m.id, {
      id: m.id,
      name: m.name,
      email: m.email,
      role: m.role,
      department: m.department,
      annualQuota: quota,
      totalRequests: 0,
      approvedCount: 0,
      pendingCount: 0,
      rejectedCount: 0,
      takenDays: 0,
      pendingDays: 0,
      rejectedDays: 0,
      remainingDays: quota,
      created_at: m.created_at,
    });
  }

  for (const l of leaves) {
    const entry = statsByUser.get(l.user_id);
    if (!entry || l.overall_status === 'cancelled') continue;
    const daysNum = Number(l.days || 0);
    entry.totalRequests += 1;
    if (l.overall_status === 'approved') {
      entry.approvedCount += 1;
      entry.takenDays = Number((entry.takenDays + daysNum).toFixed(1));
    } else if (l.overall_status === 'pending') {
      entry.pendingCount += 1;
      entry.pendingDays = Number((entry.pendingDays + daysNum).toFixed(1));
    } else {
      entry.rejectedCount += 1;
      entry.rejectedDays = Number((entry.rejectedDays + daysNum).toFixed(1));
    }
    entry.remainingDays = Number(Math.max(0, entry.annualQuota - entry.takenDays).toFixed(1));
  }

  return Array.from(statsByUser.values());
}

/**
 * Build the role-tailored dashboard payload strictly scoped to user.company_id.
 */
export async function buildDashboardData(db, user) {
  const companyRow = await db.queryOne(
    'SELECT id, name, code, exclude_weekends FROM companies WHERE id = ?',
    [user.company_id]
  );
  const excludeWeekends = companyRow ? Boolean(companyRow.exclude_weekends) : true;
  const holidays = await db.queryAll(
    'SELECT id, holiday_date, name FROM holidays WHERE company_id = ? ORDER BY holiday_date ASC',
    [user.company_id]
  );

  const rawOwnLeaves = await db.queryAll(
    `SELECT * FROM leaves
     WHERE company_id = ? AND user_id = ?
     ORDER BY created_at DESC, id DESC`,
    [user.company_id, user.id]
  );

  const ownSummary = summarizeLeaves(rawOwnLeaves);
  const quota = Number(user.annual_leave_quota || 24);
  const ownBalance = {
    annualQuota: quota,
    takenDays: ownSummary.totals.approvedDays,
    pendingDays: ownSummary.totals.pendingDays,
    remainingDays: Number(Math.max(0, quota - ownSummary.totals.approvedDays).toFixed(1)),
    pendingCount: ownSummary.totals.pendingCount,
    approvedCount: ownSummary.totals.approvedCount,
    rejectedCount: ownSummary.totals.rejectedCount,
  };

  if (user.role === 'employee') {
    const deptActiveLeaves = await db.queryAll(
      `SELECT id, user_id, applicant_name, department, start_date, end_date, days, day_mode, overall_status
       FROM leaves
       WHERE company_id = ? AND LOWER(department) = LOWER(?) AND overall_status IN ('pending', 'approved')
       ORDER BY start_date ASC`,
      [user.company_id, user.department]
    );
    const enrichedOwn = attachUrgencyFlags(attachOverlapConflicts([
      ...rawOwnLeaves,
      ...deptActiveLeaves.filter((d) => d.user_id !== user.id),
    ])).filter((l) => l.user_id === user.id);

    return {
      roleView: 'employee',
      excludeWeekends,
      holidays,
      ownBalance,
      analytics: ownSummary,
      leaves: enrichedOwn,
      ownLeaves: enrichedOwn,
      calendarLeaves: deptActiveLeaves,
    };
  }

  if (user.role === 'hr') {
    const rawTeamLeaves = await db.queryAll(
      `SELECT * FROM leaves
       WHERE company_id = ? AND LOWER(department) = LOWER(?) AND user_id != ?
       ORDER BY
         CASE WHEN overall_status = 'pending' AND hr_status = 'pending' THEN 0 ELSE 1 END,
         created_at DESC, id DESC`,
      [user.company_id, user.department, user.id]
    );
    const allDeptLeaves = [...rawTeamLeaves, ...rawOwnLeaves];
    const withOverlapsAll = attachUrgencyFlags(attachOverlapConflicts(allDeptLeaves));
    const teamLeaves = withOverlapsAll.filter((l) => l.user_id !== user.id);
    const ownLeaves = withOverlapsAll.filter((l) => l.user_id === user.id);

    const deptSummary = summarizeLeaves(teamLeaves);
    const pendingHrAction = teamLeaves.filter(
      (l) => l.overall_status === 'pending' && l.hr_status === 'pending'
    ).length;

    const teamEmployees = await db.queryAll(
      `SELECT id, name, email, role, department, annual_leave_quota, created_at
       FROM users
       WHERE company_id = ? AND LOWER(department) = LOWER(?) AND id != ?
       ORDER BY name ASC`,
      [user.company_id, user.department, user.id]
    );
    const groupMembers = buildMemberStats(teamEmployees, teamLeaves);
    const payroll = buildPayrollSummary(groupMembers, teamLeaves);

    return {
      roleView: 'hr',
      scope: 'department',
      excludeWeekends,
      holidays,
      ownBalance,
      ownAnalytics: ownSummary,
      ownLeaves,
      analytics: {
        ...deptSummary,
        pendingHrAction,
      },
      leaves: teamLeaves,
      teamEmployees,
      groupMembers,
      groupMemberCount: groupMembers.length,
      payroll,
      calendarLeaves: withOverlapsAll.filter((l) => l.overall_status === 'pending' || l.overall_status === 'approved'),
    };
  }

  const rawAllLeaves = await db.queryAll(
    `SELECT * FROM leaves
     WHERE company_id = ?
     ORDER BY
       CASE WHEN overall_status = 'pending' AND manager_status = 'pending' THEN 0 ELSE 1 END,
       created_at DESC, id DESC`,
    [user.company_id]
  );
  const allLeaves = attachUrgencyFlags(attachOverlapConflicts(rawAllLeaves));

  const orgSummary = summarizeLeaves(allLeaves);
  const pendingManagerAction = allLeaves.filter(
    (l) => l.overall_status === 'pending' && l.manager_status === 'pending'
  ).length;

  const orgDirectory = await db.queryAll(
    `SELECT id, name, email, role, department, annual_leave_quota, created_at
     FROM users
     WHERE company_id = ?
     ORDER BY CASE role WHEN 'manager' THEN 0 WHEN 'hr' THEN 1 ELSE 2 END, department ASC, name ASC`,
    [user.company_id]
  );
  const groupMembers = buildMemberStats(
    orgDirectory.filter((u) => u.role === 'hr' || u.role === 'employee'),
    allLeaves
  );
  const payroll = buildPayrollSummary(groupMembers, allLeaves);

  return {
    roleView: 'manager',
    excludeWeekends,
    holidays,
    ownBalance,
    ownLeaves: rawOwnLeaves,
    analytics: {
      ...orgSummary,
      pendingManagerAction,
    },
    leaves: allLeaves,
    orgDirectory,
    groupMembers,
    groupMemberCount: groupMembers.length,
    payroll,
    calendarLeaves: allLeaves.filter((l) => l.overall_status === 'pending' || l.overall_status === 'approved'),
  };
}
