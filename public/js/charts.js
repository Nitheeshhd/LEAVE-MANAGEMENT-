function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const STATUS_COLORS = {
  approved: '#a3f522',
  pending: '#f59e0b',
  rejected: '#ef4444',
};

/**
 * Render an SVG Segmented Donut Ring (Design #2 style) for leave status distribution.
 */
export function renderStatusDonut(container, byStatus) {
  const total = byStatus.reduce((sum, item) => sum + item.count, 0);
  if (!total) {
    container.innerHTML = '<div class="empty-state">No leave requests to chart yet.</div>';
    return;
  }

  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;

  const segments = byStatus
    .filter((s) => s.count > 0)
    .map((s) => {
      const fraction = s.count / total;
      const rawDash = fraction * circumference;
      const gap = byStatus.filter((x) => x.count > 0).length > 1 ? 4 : 0;
      const dash = Math.max(2, rawDash - gap);
      const circle = `
        <circle
          cx="74" cy="74" r="${radius}"
          fill="transparent"
          stroke="${STATUS_COLORS[s.key] || '#a3f522'}"
          stroke-width="18"
          stroke-linecap="round"
          stroke-dasharray="${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}"
          stroke-dashoffset="${(-offset).toFixed(2)}"
          transform="rotate(-90 74 74)"
        >
          <title>${esc(s.label)}: ${s.count} (${s.days} days)</title>
        </circle>`;
      offset += rawDash;
      return circle;
    })
    .join('');

  const legend = byStatus
    .map((s) => {
      const pct = Math.round((s.count / total) * 100);
      return `
        <div class="legend-row">
          <div class="legend-left">
            <span class="legend-dot" style="background:${STATUS_COLORS[s.key] || '#a3f522'}"></span>
            <span>${esc(s.label)}</span>
          </div>
          <strong>${s.count} <span style="color:#656e64;font-weight:500">(${pct}%)</span></strong>
        </div>
      `;
    })
    .join('');

  container.innerHTML = `
    <div class="donut-wrap">
      <svg width="148" height="148" viewBox="0 0 148 148" aria-label="Leave status donut chart">
        <circle cx="74" cy="74" r="${radius}" fill="transparent" stroke="#1e241e" stroke-width="18" />
        ${segments}
        <text x="74" y="70" text-anchor="middle" font-size="22" font-weight="800" fill="#f3f6f2">${total}</text>
        <text x="74" y="88" text-anchor="middle" font-size="10" font-weight="700" fill="#8c968b" letter-spacing="0.8">TOTAL</text>
      </svg>
      <div class="donut-legend">${legend}</div>
    </div>
  `;
}

/**
 * Render an SVG column chart with diagonal-hatched obsidian bars and a highlighted
 * electric-lime peak bar with floating pill badge (matching Design #2).
 */
export function renderMonthlyTrend(container, monthlyTrend, metric = 'requests') {
  if (!monthlyTrend || monthlyTrend.length === 0) {
    container.innerHTML = '<div class="empty-state">No monthly trend data yet.</div>';
    return;
  }

  const slice = monthlyTrend.slice(-8);
  const values = slice.map((m) => (metric === 'days' ? m.days : m.total));
  const maxVal = Math.max(1, ...values);
  const peakVal = Math.max(...values);

  const width = 440;
  const height = 196;
  const padLeft = 30;
  const padBottom = 30;
  const padTop = 28;
  const plotH = height - padTop - padBottom;
  const slotW = (width - padLeft - 10) / slice.length;
  const barW = Math.min(34, slotW * 0.56);

  const gridLines = [0, 0.5, 1].map((frac) => {
    const y = padTop + plotH * (1 - frac);
    const val = Math.round(maxVal * frac);
    return `
      <line x1="${padLeft}" y1="${y}" x2="${width - 6}" y2="${y}" stroke="#202520" stroke-dasharray="3 3" />
      <text x="${padLeft - 6}" y="${y + 4}" text-anchor="end" font-size="10" fill="#656e64">${val}</text>
    `;
  }).join('');

  let peakHighlighted = false;
  const bars = slice.map((m, idx) => {
    const val = metric === 'days' ? m.days : m.total;
    const isPeak = !peakHighlighted && val === peakVal && val > 0;
    if (isPeak) peakHighlighted = true;

    const x = padLeft + idx * slotW + (slotW - barW) / 2;
    const barH = Math.max(val > 0 ? 12 : 4, (val / maxVal) * plotH);
    const y = padTop + plotH - barH;
    const unitLabel = metric === 'days' ? `${val}d` : `${val}`;

    return `
      <g>
        <title>${esc(m.label)}: ${m.total} req (${m.approved} approved, ${m.pending} pending, ${m.rejected} rejected, ${m.days} days)</title>
        <rect
          x="${x}" y="${y}" width="${barW}" height="${barH}" rx="7"
          fill="${isPeak ? '#a3f522' : 'url(#hatchedBar)'}"
          stroke="${isPeak ? '#b4ff3b' : '#2d342c'}"
          stroke-width="1"
        />
        ${!isPeak && val > 0 ? `<rect x="${x + 4}" y="${y + 2}" width="${Math.max(6, barW - 8)}" height="3" rx="1.5" fill="#a3f522" opacity="0.85" />` : ''}
        ${isPeak ? `
          <rect x="${x + barW / 2 - 22}" y="${Math.max(2, y - 22)}" width="44" height="17" rx="8.5" fill="#a3f522" />
          <text x="${x + barW / 2}" y="${Math.max(14, y - 10)}" text-anchor="middle" font-size="9.5" font-weight="800" fill="#090c08">▲ ${unitLabel}</text>
        ` : `
          <text x="${x + barW / 2}" y="${Math.max(12, y - 5)}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#8c968b">${unitLabel}</text>
        `}
        <text x="${x + barW / 2}" y="${padTop + plotH + 18}" text-anchor="middle" font-size="10.5" fill="${isPeak ? '#a3f522' : '#8c968b'}" font-weight="${isPeak ? '700' : '600'}">${esc(m.label)}</text>
      </g>
    `;
  }).join('');

  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:auto;max-height:215px" aria-label="Monthly leave activity bar chart">
      <defs>
        <pattern id="hatchedBar" width="6" height="6" patternTransform="rotate(45 0 0)" patternUnits="userSpaceOnUse">
          <rect width="6" height="6" fill="#181c18" />
          <line x1="0" y1="0" x2="0" y2="6" stroke="#282f27" stroke-width="2.5" />
        </pattern>
      </defs>
      ${gridLines}
      ${bars}
    </svg>
  `;
}

/**
 * Render dark-theme horizontal stacked progress bars (used for Reasons & Department/Team).
 */
export function renderHorizontalBreakdown(container, items, { labelKey = 'reason', emptyText = 'No data available.' } = {}) {
  if (!items || items.length === 0) {
    container.innerHTML = `<div class="empty-state">${esc(emptyText)}</div>`;
    return;
  }

  const maxTotal = Math.max(1, ...items.map((i) => i.count ?? i.total ?? 0));

  container.innerHTML = `
    <div class="hbar-list">
      ${items.slice(0, 5).map((item) => {
        const total = item.count ?? item.total ?? 0;
        const pct = Math.round((total / maxTotal) * 100);
        const appW = total > 0 ? (item.approved / total) * pct : 0;
        const penW = total > 0 ? (item.pending / total) * pct : 0;
        const rejW = total > 0 ? (item.rejected / total) * pct : 0;

        return `
          <div class="hbar-item">
            <div class="hbar-top">
              <span>${esc(item[labelKey])}</span>
              <span>${total} req • ${item.days}d</span>
            </div>
            <div class="hbar-track" title="Approved: ${item.approved}, Pending: ${item.pending}, Rejected: ${item.rejected}">
              <div style="width:${appW}%;background:${STATUS_COLORS.approved}"></div>
              <div style="width:${penW}%;background:${STATUS_COLORS.pending}"></div>
              <div style="width:${rejW}%;background:${STATUS_COLORS.rejected}"></div>
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}
