/**
 * Calculate working leave days between startDateStr and endDateStr (YYYY-MM-DD),
 * supporting full days, half-days (0.5), weekend exclusion, and company holidays.
 */
export function calculateLeaveDuration(
  startDateStr,
  endDateStr,
  { dayMode = 'full', excludeWeekends = true, holidayDates = [] } = {}
) {
  const start = new Date(`${startDateStr}T00:00:00Z`);
  const end = new Date(`${endDateStr}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    return { error: 'Invalid date format. Use YYYY-MM-DD.' };
  }
  if (end < start) {
    return { error: 'End date must be on or after the start date.' };
  }

  const normalizedMode = ['full', 'first_half', 'second_half'].includes(dayMode) ? dayMode : 'full';
  if (normalizedMode !== 'full' && startDateStr !== endDateStr) {
    return { error: 'Half-day leave must have the same start date and end date.' };
  }

  const holidaySet = new Set(holidayDates);
  let totalCalendarDays = 0;
  let workingDays = 0;
  let skippedWeekends = 0;
  let skippedHolidays = 0;

  const cursor = new Date(start);
  while (cursor <= end) {
    totalCalendarDays += 1;
    const iso = cursor.toISOString().slice(0, 10);
    const dow = cursor.getUTCDay(); // 0 = Sun, 6 = Sat
    const isWeekend = excludeWeekends && (dow === 0 || dow === 6);
    const isHoliday = holidaySet.has(iso);

    if (isWeekend) {
      skippedWeekends += 1;
    } else if (isHoliday) {
      skippedHolidays += 1;
    } else {
      workingDays += 1;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  if (workingDays === 0) {
    return {
      error: 'Selected dates fall entirely on weekends or company holidays (0 working days).',
    };
  }

  const finalDays = normalizedMode === 'full' ? workingDays : 0.5;
  return {
    dayMode: normalizedMode,
    days: finalDays,
    totalCalendarDays,
    workingDays: finalDays,
    skippedWeekends,
    skippedHolidays,
  };
}

/**
 * Detect same-department pending/approved leave overlaps for each leave request.
 */
export function attachOverlapConflicts(leaves) {
  const activeLeaves = leaves.filter(
    (l) => l.overall_status === 'pending' || l.overall_status === 'approved'
  );

  return leaves.map((leave) => {
    if (leave.overall_status === 'rejected' || leave.overall_status === 'cancelled') {
      return { ...leave, overlaps: [], overlapCount: 0 };
    }

    const overlaps = activeLeaves
      .filter(
        (other) =>
          other.id !== leave.id &&
          other.user_id !== leave.user_id &&
          other.department.toLowerCase() === leave.department.toLowerCase() &&
          other.start_date <= leave.end_date &&
          other.end_date >= leave.start_date
      )
      .map((other) => ({
        id: other.id,
        applicant_name: other.applicant_name,
        department: other.department,
        start_date: other.start_date,
        end_date: other.end_date,
        overall_status: other.overall_status,
      }));

    return {
      ...leave,
      overlaps,
      overlapCount: overlaps.length,
    };
  });
}

/**
 * Flag pending requests starting within 48 hours so approvers see urgent SLA alerts.
 */
export function attachUrgencyFlags(leaves, nowDate = new Date()) {
  const todayIso = nowDate.toISOString().slice(0, 10);
  const plus48h = new Date(nowDate.getTime() + 48 * 3600 * 1000).toISOString().slice(0, 10);

  return leaves.map((leave) => {
    const isUrgent =
      leave.overall_status === 'pending' &&
      leave.start_date >= todayIso &&
      leave.start_date <= plus48h;
    return { ...leave, isUrgent };
  });
}

/**
 * Compute paid vs. unpaid (over-quota LOP) payroll leave summary for team members.
 */
export function buildPayrollSummary(members, leaves) {
  let totalPaidDays = 0;
  let totalUnpaidDays = 0;
  let totalHalfDayCount = 0;

  const halfDayByUser = new Map();
  for (const l of leaves) {
    if (l.overall_status === 'approved' && (l.day_mode === 'first_half' || l.day_mode === 'second_half' || Number(l.days) === 0.5)) {
      halfDayByUser.set(l.user_id, (halfDayByUser.get(l.user_id) || 0) + 1);
      totalHalfDayCount += 1;
    }
  }

  const rows = members.map((m) => {
    const paidDays = Math.min(m.takenDays, m.annualQuota);
    const unpaidDays = Math.max(0, Number((m.takenDays - m.annualQuota).toFixed(1)));
    totalPaidDays += paidDays;
    totalUnpaidDays += unpaidDays;
    return {
      id: m.id,
      name: m.name,
      email: m.email,
      role: m.role,
      department: m.department,
      annualQuota: m.annualQuota,
      takenDays: m.takenDays,
      paidDays: Number(paidDays.toFixed(1)),
      unpaidDays,
      halfDayCount: halfDayByUser.get(m.id) || 0,
      remainingDays: m.remainingDays,
    };
  });

  return {
    totalPaidDays: Number(totalPaidDays.toFixed(1)),
    totalUnpaidDays: Number(totalUnpaidDays.toFixed(1)),
    totalHalfDayCount,
    rows,
  };
}
