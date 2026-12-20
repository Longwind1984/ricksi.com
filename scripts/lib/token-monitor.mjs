// 复用本机 Token Monitor.app 已聚合的日级用量缓存与多端 Hub 库（零全盘扫描开销）
//   主源：~/Library/Application Support/Token Monitor/daily-history-calendars.json（~290KB，<1ms 解析）
//   多端：~/Library/Application Support/Token Monitor/hub-devices.sqlite（其他设备同步至本机 Hub 时自动合入）
//   边界：① 仅在缓存文件存在且未过期（默认 ≤36h）时视为鲜活，否则由调用方自动降级为游标直扫；
//         ② Hermes 内的 claude-* 会话在旧代理期与 Claude Code 重叠，按模型前缀排除以保持去重口径一致；
//         ③ 绝不把 deviceId、IP、主机名或路径写入对外数据，仅输出聚合后的分源日序列。
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const CLIENT_MAP = {
  antigravity: 'antigravity',
  codex: 'codex',
  claude: 'claude_code',
  kimi: 'kimi_code',
  hermes: 'hermes',
  zcode: 'zcode',
  openclaw: 'openclaw',
};

export function mapTokenMonitorClient(client) {
  const key = String(client || '').trim().toLowerCase();
  return CLIENT_MAP[key] || 'other_agents';
}

function addObservation(targetDays, day, modelId, obs) {
  const total = Number(obs.tokens) || 0;
  const out = Number(obs.outputTokens) || 0;
  const cr = Number(obs.cacheReadTokens) || 0;
  const cw = Number(obs.cacheWriteTokens) || 0;
  const rz = Number(obs.reasoningTokens) || 0;
  const msgs = Number(obs.messages) || 0;
  // 全口径 total 已知；若未单列 uncached input，则反推非输出/缓存读/写部分作为估算 input（下界 0）
  const inp = Math.max(0, total - out - cr - cw);
  if (total <= 0 && msgs <= 0) return;

  const slot = (targetDays[day] ??= {
    total: 0,
    in: 0,
    out: 0,
    cw: 0,
    cr: 0,
    rz: 0,
    msgs: 0,
    models: {},
  });
  slot.total += total;
  slot.in += inp;
  slot.out += out;
  slot.cw += cw;
  slot.cr += cr;
  slot.rz += rz;
  slot.msgs += msgs;

  if (total > 0) {
    const name = modelId || 'unknown';
    const m = (slot.models[name] ??= { total: 0, in: 0, out: 0, cw: 0, cr: 0, rz: 0 });
    m.total += total;
    m.in += inp;
    m.out += out;
    m.cw += cw;
    m.cr += cr;
    m.rz += rz;
  }
}

export function readTokenMonitorCalendar(
  calendarPath,
  {
    calendarName = 'Asia/Shanghai',
    maxAgeHours = 36,
    nowMs = Date.now(),
    excludeHermesClaude = true,
  } = {}
) {
  if (!calendarPath || !fs.existsSync(calendarPath)) {
    return { ok: false, reason: 'missing', sources: {}, activityDays: {} };
  }

  let stat;
  try {
    stat = fs.statSync(calendarPath);
  } catch {
    return { ok: false, reason: 'stat_failed', sources: {}, activityDays: {} };
  }

  const ageHours = (nowMs - stat.mtimeMs) / 3_600_000;
  if (Number.isFinite(maxAgeHours) && ageHours > maxAgeHours) {
    return {
      ok: false,
      reason: 'stale',
      ageHours: Math.round(ageHours * 10) / 10,
      mtime: new Date(stat.mtimeMs).toISOString(),
      sources: {},
      activityDays: {},
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(calendarPath, 'utf8'));
  } catch {
    return { ok: false, reason: 'parse_failed', sources: {}, activityDays: {} };
  }

  const calendars = parsed?.calendars || {};
  const cal = calendars[calendarName] || calendars[parsed?.activeCalendar] || Object.values(calendars)[0];
  const rawDays = cal?.days;
  if (!rawDays || typeof rawDays !== 'object') {
    return { ok: false, reason: 'empty', sources: {}, activityDays: {} };
  }

  const sources = {};
  const activityDays = {};
  let observationCount = 0;

  for (const [day, rec] of Object.entries(rawDays)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    for (const obs of Object.values(rec?.observations || {})) {
      if (!obs || typeof obs !== 'object') continue;
      const rawClient = String(obs.client || '').trim().toLowerCase();
      const modelId = String(obs.modelId || 'unknown');
      // 去重：Hermes 早期经 localhost claude-proxy 调用 Claude 已计入 claude_code
      if (excludeHermesClaude && rawClient === 'hermes' && /^claude-/i.test(modelId)) continue;

      const sourceKey = mapTokenMonitorClient(rawClient);
      sources[sourceKey] ??= {};
      addObservation(sources[sourceKey], day, modelId, obs);
      observationCount++;

      const msgs = Number(obs.messages) || 0;
      if (msgs > 0) {
        const act = (activityDays[day] ??= { total: 0, bySource: {} });
        act.total += msgs;
        act.bySource[sourceKey] = (act.bySource[sourceKey] || 0) + msgs;
      }
    }
  }

  return {
    ok: true,
    reason: 'fresh',
    mtime: new Date(stat.mtimeMs).toISOString(),
    ageHours: Math.round(Math.max(0, ageHours) * 10) / 10,
    daysCount: Object.keys(rawDays).length,
    observationCount,
    sources,
    activityDays,
  };
}

export function readTokenMonitorLocalDeviceId(settingsPath) {
  if (!settingsPath || !fs.existsSync(settingsPath)) return null;
  try {
    const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    return typeof s.deviceId === 'string' && s.deviceId.trim() ? s.deviceId.trim() : null;
  } catch {
    return null;
  }
}

/* 读取 Token Monitor Hub 中除本机外的其他同步设备日序列。
   若尚未接入其他设备，返回 remoteDeviceCount=0、days={}，不产生任何网络开销。 */
export function readTokenMonitorHubRemoteDevices(hubDbPath, { localDeviceId = null } = {}) {
  if (!hubDbPath || !fs.existsSync(hubDbPath)) {
    return { ok: false, remoteDeviceCount: 0, deviceKeys: [], days: {} };
  }

  let rows;
  try {
    const out = execFileSync(
      'sqlite3',
      [
        hubDbPath,
        '-readonly',
        '-noheader',
        '-separator',
        '\t',
        '-cmd',
        '.timeout 2000',
        `SELECT name, value FROM hub_records WHERE name LIKE '["devices",%' AND part LIKE '["history","daily",%';`,
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
    rows = out.split('\n').filter(Boolean);
  } catch (e) {
    console.warn(`[usage] 读取 Token Monitor hub-devices 失败（跳过）：${e.message.split('\n')[0]}`);
    return { ok: false, remoteDeviceCount: 0, deviceKeys: [], days: {} };
  }

  const localNorm = localDeviceId ? localDeviceId.toLowerCase() : null;
  const remoteDevices = new Set();
  const days = {};

  for (const line of rows) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    let nameArr;
    let payload;
    try {
      nameArr = JSON.parse(line.slice(0, tab));
      payload = JSON.parse(line.slice(tab + 1));
    } catch {
      continue;
    }
    const devId = Array.isArray(nameArr) ? String(nameArr[1] || '') : '';
    if (!devId) continue;
    const devNorm = devId.toLowerCase();
    // 跳过本机 Air 设备（避免与 daily-history-calendars.json 重复）
    if (localNorm && devNorm === localNorm) continue;
    if (!localNorm && /macbook-air|air-local/.test(devNorm)) continue;

    remoteDevices.add(devNorm);
    const day = payload?.date;
    if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;

    const total = Number(payload.tokens) || 0;
    const out = Number(payload.outputTokens) || 0;
    const cr = Number(payload.cacheReadTokens) || 0;
    const cw = Number(payload.cacheWriteTokens) || 0;
    const msgs = Number(payload.messages) || 0;
    if (total <= 0 && msgs <= 0) continue;

    const slot = (days[day] ??= { total: 0, in: 0, out: 0, cw: 0, cr: 0, rz: 0, msgs: 0, models: {} });
    slot.total += total;
    slot.in += Math.max(0, total - out - cr - cw);
    slot.out += out;
    slot.cw += cw;
    slot.cr += cr;
    slot.msgs += msgs;

    for (const [model, mVal] of Object.entries(payload.perModel || {})) {
      const mt = Number(mVal?.tokens) || 0;
      if (mt <= 0) continue;
      const mSlot = (slot.models[model] ??= { total: 0, in: 0, out: 0, cw: 0, cr: 0, rz: 0 });
      const mo = Number(mVal?.outputTokens) || 0;
      const mcr = Number(mVal?.cacheReadTokens) || 0;
      const mcw = Number(mVal?.cacheWriteTokens) || 0;
      mSlot.total += mt;
      mSlot.in += Math.max(0, mt - mo - mcr - mcw);
      mSlot.out += mo;
      mSlot.cr += mcr;
      mSlot.cw += mcw;
    }
  }

  return {
    ok: true,
    remoteDeviceCount: remoteDevices.size,
    deviceKeys: [...remoteDevices],
    days,
  };
}
