// 工作台近 14 日趋势数据构造（时区安全：固定锚定采集数据的北京时间日期，不受构建机 UTC 时区影响）

function beijingDayKey(iso, fallbackDate = new Date()) {
  const dt = iso ? new Date(iso) : fallbackDate;
  if (!Number.isFinite(dt.getTime())) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(dt)
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function shiftDayKey(key, offsetDays) {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return { key: `${yy}-${mm}-${dd}`, month: dt.getUTCMonth() + 1, day: dt.getUTCDate() };
}

export function buildDays14(usage, { daysCount = 14, now = new Date() } = {}) {
  const series = usage?.series || {};
  const agentSeries = Object.values(usage?.sources || {})
    .filter((s) => s?.series)
    .map((s) => s.series);

  const anchorKey =
    (typeof usage?.today_key === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(usage.today_key)
      ? usage.today_key
      : null) ||
    beijingDayKey(usage?.generated_at, now) ||
    beijingDayKey(null, now);

  const out = [];
  for (let i = daysCount - 1; i >= 0; i--) {
    const { key, month, day } = shiftDayKey(anchorKey, -i);
    const rec = series[key];
    const total = (rec?.total || 0) + agentSeries.reduce((a, s) => a + (s[key]?.total || 0), 0);
    out.push({
      label: i === 0 ? '今天' : `${month}/${day}`,
      v: Math.round((total / 1e6) * 100) / 100,
      estimated: !!rec?.estimated,
    });
  }
  return out;
}
