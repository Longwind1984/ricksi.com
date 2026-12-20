export function mergeAiActivity(claude = {}, codex = {}, extra = {}) {
  const days = {};
  const keys = new Set([
    ...Object.keys(claude.days || {}),
    ...Object.keys(codex.days || {}),
    ...Object.keys(extra.days || {}),
  ]);
  for (const day of keys) {
    const claudeMessages = Number(claude.days?.[day]?.msgs) || 0;
    const codexMessages = Number(codex.days?.[day]?.msgs) || 0;
    const extraSlot = extra.days?.[day] || {};
    const agyMessages = Number(extraSlot.antigravity ?? extraSlot.msgs) || 0;
    const otherMessages = Number(extraSlot.other) || 0;
    const rec = {
      total: claudeMessages + codexMessages + agyMessages + otherMessages,
      claude: claudeMessages,
      codex: codexMessages,
    };
    if (agyMessages > 0 || extra.hasAntigravity) rec.antigravity = agyMessages;
    if (otherMessages > 0) rec.other = otherMessages;
    days[day] = rec;
  }
  const result = {
    days,
    files: (Number(claude.files) || 0) + (Number(codex.files) || 0) + (Number(extra.files) || 0),
    claudeFiles: Number(claude.files) || 0,
    codexFiles: Number(codex.files) || 0,
  };
  if (extra.files != null) result.antigravityFiles = Number(extra.files) || 0;
  return result;
}

export function aiActivityFromTokenMonitor(tmActivityDays = {}) {
  const days = {};
  for (const [day, rec] of Object.entries(tmActivityDays || {})) {
    const by = rec?.bySource || {};
    const claude = Number(by.claude_code) || 0;
    const codex = Number(by.codex) || 0;
    const antigravity = Number(by.antigravity) || 0;
    let other = 0;
    for (const [k, v] of Object.entries(by)) {
      if (k !== 'claude_code' && k !== 'codex' && k !== 'antigravity') other += Number(v) || 0;
    }
    const total = Number(rec?.total) || (claude + codex + antigravity + other);
    if (total <= 0) continue;
    days[day] = { total, claude, codex, antigravity, other };
  }
  return {
    days,
    source: 'token_monitor',
    daysCovered: Object.keys(days).length,
  };
}
