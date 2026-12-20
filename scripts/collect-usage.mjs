// Token 用量采集 · 口径 v7（2026-12-20）
// 方法全文见 docs/token-estimation.md。主数 cumulative = 全设备全 harness 合计：
//   A 主通道（Air 本机）：优先直读 Token Monitor.app 聚合缓存（288KB JSON，<1ms），
//     一次覆盖 Antigravity / Codex / Kimi / Hermes / ZCode / WorkBuddy 等；缓存缺失或过期（>36h）时
//     自动降级为游标增量直扫（claude-logs / codex-logs 含 .zst 与 fork 去重 / antigravity-logs / agent-usage）。
//   B 历史底仓：Claude Code 5–8 月本地实测已固化在 usage.json（单调不回退合并）；
//     起用期估算（2026-05-01 ~ 实测首日前一天）自动跳过 MBP 已有硬日志的日期避免重复；
//     claude.ai 网页端粗估继续冻结于 2026-07-21。
//   C 多端节点（Win11 / Win11-WSL / MBP）：优先复用 Token Monitor Hub（hub-devices.sqlite）；
//     未接入 Hub 的节点通过 Home Fleet 非阻塞增量探针采集（离线或 Gaming Guard 激活时静默沿用存档）。
//   D 百炼 API（DashScope）与其他脚本直调：只读 80Life MediaBrain SQLite（仅 source='qwen'，
//     避免与 agy 补标的 Gemini 重复）+ 统一本地追加账本（~/.local/share/llm-usage/api-ledger.jsonl）。
//   E 历史校准（v6→v7）：v6 中 Codex 7–8 月因 fork 同毫秒拷贝父 turn_context 造成 20x 虚高（36.1B），
//     v7 首次运行时用去重全历史重算 Codex（~10.8B），并把 v6 旧累计留档于 method.v6_archive。
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.mjs';
import { readJson, writeJson, dayKey, addDays, fmtCompact, WEEKDAY_CN } from './lib/util.mjs';
import { scanClaudeLogs, modelShare } from './lib/claude-logs.mjs';
import { scanCodexLogs } from './lib/codex-logs.mjs';
import { scanAntigravityLogs } from './lib/antigravity-logs.mjs';
import { scanAgentUsage, scanTraeCoverage } from './lib/agent-usage.mjs';
import {
  readTokenMonitorCalendar,
  readTokenMonitorHubRemoteDevices,
  readTokenMonitorLocalDeviceId,
} from './lib/token-monitor.mjs';
import { scanBailianAndApiUsage } from './lib/bailian-usage.mjs';
import { scanFleetUsage } from './lib/fleet-usage.mjs';
import { estimateWebUsage, foldSourceSeries } from './lib/usage-policy.mjs';

const OUT = path.join(CONFIG.dataDir, 'usage.json');
const ACTIVITY = path.join(CONFIG.dataDir, 'activity.json');

/* ---------- 估算参数（全部可调；出处/依据见 docs/token-estimation.md） ---------- */
const EST = {
  codeStart: '2026-05-01',
  web: {
    since: '2025-07-01',
    phases: [
      { from: '2025-07-01', to: '2025-12-31', convsPerDay: 8, tokensPerConv: 15_000 },
      { from: '2026-01-01', to: '2026-07-21', convsPerDay: 15, tokensPerConv: 22_000, longformPerWeek: 2, longformTokens: 500_000 },
    ],
  },
};

const prev = readJson(OUT, { series: {} });
const activity = readJson(ACTIVITY);
const prevVersion = Number(prev.method?.version) || 0;
const prevSources = prev.sources || {};
const isV7Upgrade = prevVersion < 7;

/* ---------- 1. 主通道：Token Monitor 聚合缓存 + Hub 远端设备 ---------- */
const tm = readTokenMonitorCalendar(CONFIG.tokenMonitor?.calendar, {
  calendarName: CONFIG.tokenMonitor?.calendarName || 'Asia/Shanghai',
  maxAgeHours: CONFIG.tokenMonitor?.maxAgeHours ?? 36,
});
const localDeviceId = readTokenMonitorLocalDeviceId(CONFIG.tokenMonitor?.settings);
const tmHub = readTokenMonitorHubRemoteDevices(CONFIG.tokenMonitor?.hubDb, { localDeviceId });

let freshClaude = {};
let freshCodex = {};
let freshAntigravity = {};
let freshZcode = {};
let freshHermes = {};
let freshKimi = {};
let freshOpenclaw = {};
let freshOtherAgents = {};
let traeCoverage = prevSources.trae || {};
let traeWorkCnCoverage = prevSources.trae_work_cn || {};
let collectorMode = 'token_monitor';

if (tm.ok) {
  freshClaude = tm.sources.claude_code || {};
  freshCodex = tm.sources.codex || {};
  freshAntigravity = tm.sources.antigravity || {};
  freshZcode = tm.sources.zcode || {};
  freshHermes = tm.sources.hermes || {};
  freshKimi = tm.sources.kimi_code || {};
  freshOpenclaw = tm.sources.openclaw || {};
  freshOtherAgents = tm.sources.other_agents || {};
  // Trae 仅覆盖监测；目录未变更且已有历史监测快照时直接复用，省去 2s 重复正则扫旧日志
  const prevGenMs = Date.parse(prev.generated_at || '') || 0;
  const dirChanged = (dir) => {
    if (!dir || !fs.existsSync(dir)) return false;
    try { return fs.statSync(dir).mtimeMs > prevGenMs; } catch { return true; }
  };
  traeCoverage =
    prevSources.trae?.status && !dirChanged(CONFIG.agentUsage?.traeLogs)
      ? prevSources.trae
      : await scanTraeCoverage(CONFIG.agentUsage?.traeLogs);
  traeWorkCnCoverage =
    prevSources.trae_work_cn?.status && !dirChanged(CONFIG.agentUsage?.traeWorkCnLogs)
      ? prevSources.trae_work_cn
      : await scanTraeCoverage(CONFIG.agentUsage?.traeWorkCnLogs);
} else {
  // 降级直扫：首次 v7 升级时全量校准 Codex/Antigravity；常规同步按近 72h mtime 增量扫描控负载
  collectorMode = `direct_fallback(${tm.reason})`;
  const incrementalMinMtime = isV7Upgrade ? 0 : Date.now() - 72 * 3_600_000;
  const claude = await scanClaudeLogs(CONFIG.claudeProjects);
  const codex = await scanCodexLogs(CONFIG.codexSessions, {
    includeZst: true,
    minMtimeMs: incrementalMinMtime,
  });
  const agy = await scanAntigravityLogs(CONFIG.antigravityBrain, {
    minMtimeMs: incrementalMinMtime,
  });
  const agent = await scanAgentUsage(CONFIG.agentUsage);
  freshClaude = claude.days;
  freshCodex = codex.days;
  freshAntigravity = agy.days;
  freshZcode = agent.zcode;
  freshHermes = agent.hermes;
  freshKimi = agent.kimi_code;
  freshOpenclaw = agent.openclaw;
  traeCoverage = agent.trae;
  traeWorkCnCoverage = agent.trae_work_cn;
}

/* ---------- 2. 百炼 API + Home Fleet 多端增量 ---------- */
const freshBailian = await scanBailianAndApiUsage(CONFIG.bailianUsage);
const fleet = scanFleetUsage(CONFIG.fleetUsage, { hubDeviceKeys: tmHub.deviceKeys });

/* ---------- 3. 分源序列合并（真实日不回退；v6→v7 首次切换时重算 Codex 清洗 fork 虚高） ---------- */
const series = {};
for (const [day, v] of Object.entries(prev.series || {})) {
  if (!v.estimated) series[day] = v;
}
for (const [day, v] of Object.entries(freshClaude)) {
  const freshTotal = Number(v.total ?? v.tokens) || 0;
  const prevTotal = Number(series[day]?.total) || 0;
  // 单调保护：Token Monitor 仅存 11/17 后可见日志，不能用残留小文件覆盖已固化的 5–8 月历史日
  if (freshTotal > 0 && (!series[day] || freshTotal > prevTotal)) {
    series[day] = { total: freshTotal, models: v.models };
  }
}

// Codex：v6→v7 升级且拿到完整去重历史时，直接替换被 fork 污染的 v6 序列；之后恢复增量不回退
const codexBase = isV7Upgrade && Object.keys(freshCodex).length > 0 ? {} : prevSources.codex?.series;
const codexSeries = foldSourceSeries(codexBase, freshCodex);
const antigravitySeries = foldSourceSeries(prevSources.antigravity?.series, freshAntigravity);
const bailianSeries = foldSourceSeries(prevSources.bailian_api?.series, freshBailian);
const win11Series = foldSourceSeries(prevSources.remote_win11?.series, fleet.win11.days);
const mbpSeries = foldSourceSeries(prevSources.remote_mbp?.series, fleet.mbp.days);
const hubRemoteSeries = foldSourceSeries(prevSources.remote_hub?.series, tmHub.days);
const zcodeSeries = foldSourceSeries(prevSources.zcode?.series, freshZcode);
const hermesSeries = foldSourceSeries(prevSources.hermes?.series, freshHermes);
const kimiSeries = foldSourceSeries(prevSources.kimi_code?.series, freshKimi);
const openclawSeries = foldSourceSeries(prevSources.openclaw?.series, freshOpenclaw);
const otherAgentsSeries = foldSourceSeries(prevSources.other_agents?.series, freshOtherAgents);

/* ---------- 4. B 段：Claude Code 起用期估算（跳过 MBP 已有硬日志的日期防重复） ---------- */
let backfilled = 0;
const realDays = Object.entries(series).filter(([, v]) => !v.estimated && v.total > 0);
const firstRealDay = realDays.map(([k]) => k).sort()[0];
if (activity?.days && firstRealDay && realDays.length >= 5) {
  const actOf = (k) => {
    const a = activity.days[k];
    return a ? (a.git || 0) * 30 + (a.notes || 0) * 10 + (a.ai || 0) : 0;
  };
  const med = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };
  const medTok = med(realDays.map(([, v]) => v.total));
  const medAct = med(realDays.map(([k]) => actOf(k)).filter((x) => x > 0));
  if (medTok > 0 && medAct > 0) {
    for (let d = new Date(EST.codeStart); dayKey(d) < firstRealDay; d = addDays(d, 1)) {
      const k = dayKey(d);
      if (series[k] || mbpSeries[k]?.total > 0) continue;
      const act = actOf(k);
      if (act <= 0) continue;
      const v = Math.round(Math.min(medTok * (act / medAct), medTok * 1.2));
      if (v > 0) {
        series[k] = { total: v, estimated: true };
        backfilled++;
      }
    }
  }
}

/* ---------- 5. C 段：网页端粗估（迁移日 2026-07-21 起冻结） ---------- */
const web = estimateWebUsage(EST.web.phases);

const agentSeriesList = [
  antigravitySeries,
  codexSeries,
  bailianSeries,
  win11Series,
  mbpSeries,
  hubRemoteSeries,
  zcodeSeries,
  hermesSeries,
  kimiSeries,
  openclawSeries,
  otherAgentsSeries,
];
const sumSeries = (s) => Object.values(s).reduce((a, v) => a + (v.total || 0), 0);
const cumulativeCode = Object.values(series).reduce((s, v) => s + (v.total || 0), 0);
const cumulativeAntigravity = sumSeries(antigravitySeries);
const cumulativeCodex = sumSeries(codexSeries);
const cumulativeBailian = sumSeries(bailianSeries);
const cumulativeWin11 = sumSeries(win11Series);
const cumulativeMbp = sumSeries(mbpSeries);
const cumulativeHubRemote = sumSeries(hubRemoteSeries);
const cumulativeRemote = cumulativeWin11 + cumulativeMbp + cumulativeHubRemote;
const cumulativeZcode = sumSeries(zcodeSeries);
const cumulativeHermes = sumSeries(hermesSeries);
const cumulativeKimi = sumSeries(kimiSeries);
const cumulativeOpenclaw = sumSeries(openclawSeries);
const cumulativeOtherAgents = sumSeries(otherAgentsSeries);
const cumulativeAgents = agentSeriesList.reduce((a, s) => a + sumSeries(s), 0);
const cumulative = cumulativeCode + cumulativeAgents + web.total;

const unmeasurableSource = (label, coverage = {}) => ({
  label,
  tokens: null,
  compact: '不可计量',
  measurable: false,
  status: coverage.status || 'source_missing',
  events: Number(coverage.events) || 0,
  first_seen: coverage.first_seen || null,
  last_seen: coverage.last_seen || null,
  excluded_from_total: true,
  note: '已纳入监测 · 暂无可验证 token',
});

/* ---------- 6. 展示聚合（全设备全 harness 合计） ---------- */
const now = new Date();
const todayKey = dayKey(now);
let todayOut = 0;
let todayCr = 0;
for (const t of Object.values(series[todayKey]?.models || {})) {
  todayOut += t.out || 0;
  todayCr += t.cr || 0;
}
for (const s of agentSeriesList) {
  const d = s[todayKey];
  if (d) {
    todayOut += d.out || 0;
    todayCr += d.cr || 0;
  }
}
const perDayGrand = (k) => (series[k]?.total || 0) + agentSeriesList.reduce((a, s) => a + (s[k]?.total || 0), 0);
const today = perDayGrand(todayKey);
const todayCacheShare = today ? Math.round((todayCr / today) * 100) : 0;

let week = 0;
for (let i = 0; i < 7; i++) week += perDayGrand(dayKey(addDays(now, -i)));

const days7 = [];
for (let i = 6; i >= 0; i--) {
  const d = addDays(now, -i);
  days7.push({
    d: i === 0 ? '今天' : WEEKDAY_CN[d.getDay()],
    v: Math.round((perDayGrand(dayKey(d)) / 1e6) * 100) / 100,
  });
}

/* 模型占比：全源合并（Claude 仅真实日 + 各分源全序列） */
const familyDays = {};
let fi = 0;
for (const v of Object.values(series)) {
  if (!v.estimated && v.models) familyDays['c' + fi++] = { models: v.models };
}
for (const s of agentSeriesList) {
  for (const [k, v] of Object.entries(s)) {
    familyDays['a' + fi++ + k] = {
      models: Object.fromEntries(Object.entries(v.models || {}).map(([m, t]) => [m, { total: t }])),
    };
  }
}
const models = modelShare(familyDays);

const estimatedTotal = Object.values(series)
  .filter((v) => v.estimated)
  .reduce((s, v) => s + v.total, 0);

const v1Cumulative = prevVersion >= 2 ? prev.method?.v1_cumulative : prev.cumulative || null;
const v6Archive =
  prevVersion >= 7
    ? prev.method?.v6_archive
    : prevVersion >= 5
      ? {
          cumulative: prev.cumulative || null,
          codex: prev.cumulative_codex || null,
          recalibrated_at: todayKey,
          reason: '修复 Codex 7–8 月 fork 同毫秒回放父历史造成的重复计数，并补齐 Antigravity、百炼 API 与多端节点',
        }
      : null;

const sources = {
  antigravity: {
    label: 'Antigravity',
    tokens: cumulativeAntigravity,
    compact: fmtCompact(cumulativeAntigravity),
    days: Object.keys(antigravitySeries).length,
    series: antigravitySeries,
  },
  codex: {
    label: 'Codex',
    tokens: cumulativeCodex,
    compact: fmtCompact(cumulativeCodex),
    days: Object.keys(codexSeries).length,
    series: codexSeries,
  },
  claude_code: {
    label: 'Claude Code',
    tokens: cumulativeCode,
    compact: fmtCompact(cumulativeCode),
  },
  bailian_api: {
    label: '百炼 API',
    tokens: cumulativeBailian,
    compact: fmtCompact(cumulativeBailian),
    days: Object.keys(bailianSeries).length,
    series: bailianSeries,
  },
  remote_win11: {
    label: 'Win11',
    tokens: cumulativeWin11,
    compact: fmtCompact(cumulativeWin11),
    days: Object.keys(win11Series).length,
    series: win11Series,
  },
  remote_mbp: {
    label: 'MBP',
    tokens: cumulativeMbp,
    compact: fmtCompact(cumulativeMbp),
    days: Object.keys(mbpSeries).length,
    series: mbpSeries,
  },
  ...(cumulativeHubRemote > 0
    ? {
        remote_hub: {
          label: '多端 Hub',
          tokens: cumulativeHubRemote,
          compact: fmtCompact(cumulativeHubRemote),
          days: Object.keys(hubRemoteSeries).length,
          series: hubRemoteSeries,
        },
      }
    : {}),
  zcode: {
    label: 'ZCode',
    tokens: cumulativeZcode,
    compact: fmtCompact(cumulativeZcode),
    days: Object.keys(zcodeSeries).length,
    series: zcodeSeries,
  },
  hermes: {
    label: 'Hermes',
    tokens: cumulativeHermes,
    compact: fmtCompact(cumulativeHermes),
    days: Object.keys(hermesSeries).length,
    series: hermesSeries,
  },
  kimi_code: {
    label: 'Kimi',
    tokens: cumulativeKimi,
    compact: fmtCompact(cumulativeKimi),
    days: Object.keys(kimiSeries).length,
    series: kimiSeries,
  },
  openclaw: {
    label: 'OpenClaw',
    tokens: cumulativeOpenclaw,
    compact: fmtCompact(cumulativeOpenclaw),
    days: Object.keys(openclawSeries).length,
    series: openclawSeries,
  },
  ...(cumulativeOtherAgents > 0
    ? {
        other_agents: {
          label: '其他 Agent',
          tokens: cumulativeOtherAgents,
          compact: fmtCompact(cumulativeOtherAgents),
          days: Object.keys(otherAgentsSeries).length,
          series: otherAgentsSeries,
        },
      }
    : {}),
  trae: unmeasurableSource('Trae', traeCoverage),
  trae_work_cn: unmeasurableSource('Trae Work CN', traeWorkCnCoverage),
  web: {
    label: 'claude.ai 网页',
    tokens: web.total,
    compact: fmtCompact(web.total),
    estimated: true,
  },
};

const out = {
  generated_at: now.toISOString(),
  today_key: todayKey,
  today,
  today_out: todayOut,
  today_cache_share: todayCacheShare,
  week: fmtCompact(week),
  cumulative: fmtCompact(cumulative),
  cumulative_antigravity: fmtCompact(cumulativeAntigravity),
  cumulative_code: fmtCompact(cumulativeCode),
  cumulative_codex: fmtCompact(cumulativeCodex),
  cumulative_bailian: fmtCompact(cumulativeBailian),
  cumulative_remote: fmtCompact(cumulativeRemote),
  cumulative_zcode: fmtCompact(cumulativeZcode),
  cumulative_hermes: fmtCompact(cumulativeHermes),
  cumulative_kimi_code: fmtCompact(cumulativeKimi),
  cumulative_openclaw: fmtCompact(cumulativeOpenclaw),
  cumulative_web: fmtCompact(web.total),
  models: models.length ? models : [['Gemini', 100]],
  days7,
  series,
  sources,
  method: {
    version: 7,
    collector_mode: collectorMode,
    migration_date: '2026-07-21',
    real_window: `${firstRealDay || '—'} 起（全设备本地日志 + API 账本，含输入/输出/缓存读写全口径）`,
    real_days: realDays.length,
    estimated_days: backfilled,
    estimated_share: cumulativeCode ? Math.round((estimatedTotal / cumulativeCode) * 100) + '%' : '0%',
    harness_split: {
      antigravity: fmtCompact(cumulativeAntigravity),
      codex: fmtCompact(cumulativeCodex),
      claude_code: fmtCompact(cumulativeCode),
      remote_fleet: fmtCompact(cumulativeRemote),
      bailian_api: fmtCompact(cumulativeBailian),
      kimi_code: fmtCompact(cumulativeKimi),
      hermes: fmtCompact(cumulativeHermes),
      zcode: fmtCompact(cumulativeZcode),
      openclaw: fmtCompact(cumulativeOpenclaw),
      ...(cumulativeOtherAgents > 0 ? { other_agents: fmtCompact(cumulativeOtherAgents) } : {}),
      trae: '不可计量（排除于累计）',
      trae_work_cn: '不可计量（排除于累计）',
      web: fmtCompact(web.total),
      note:
        'Air 本机 Agent 用量优先复用 Token Monitor 聚合缓存（缺失或过期 >36h 自动降级为游标增量直扫）；' +
        'Claude Code 5–8 月历史沿用仓库存档单调合并；多端节点（Win11 / MBP）离线或游戏时静默沿用存档；' +
        '百炼 API 汇总 80Life 标注库（仅 Qwen，排除已进 Antigravity 的 Gemini 补标）与本地追加账本。全口径含缓存读写。',
    },
    web_estimate: {
      total: fmtCompact(web.total),
      since: EST.web.since,
      basis: '无日志依据的参数化粗估（日均对话数 × 单对话均量 + 长文共创），参数见 docs/token-estimation.md',
      breakdown: web.breakdown,
    },
    v1_cumulative: v1Cumulative,
    v6_archive: v6Archive,
    note:
      'v7 口径（2026-12-20）：接入 Antigravity、阿里云百炼 API 与 Win11/MBP 多端节点；' +
      'Air 端复用本机 Token Monitor 日级聚合缓存实现毫秒级采集，并支持 .jsonl.zst 与 fork 同毫秒回放去重，一次性修正 v6 阶段 Codex 7–8 月历史虚高（旧数留档于 v6_archive）。',
  },
};

writeJson(OUT, out);
console.log(
  `[usage] mode=${collectorMode} 今日(${todayKey})=${fmtCompact(today)}（输出 ${fmtCompact(todayOut)} · 缓存读 ${todayCacheShare}%） 周=${out.week}` +
    `\n[usage] 累计=${out.cumulative} = Antigravity ${fmtCompact(cumulativeAntigravity)} + Codex ${fmtCompact(cumulativeCodex)} + Claude Code ${fmtCompact(cumulativeCode)}` +
    ` + 多端 ${fmtCompact(cumulativeRemote)}（Win11 ${fmtCompact(cumulativeWin11)} / MBP ${fmtCompact(cumulativeMbp)}）` +
    ` + 百炼 ${fmtCompact(cumulativeBailian)} + Kimi ${fmtCompact(cumulativeKimi)} + Hermes ${fmtCompact(cumulativeHermes)} + ZCode ${fmtCompact(cumulativeZcode)}` +
    ` + 网页粗估 ${fmtCompact(web.total)}` +
    `\n[usage] 模型=${JSON.stringify(out.models)} → ${OUT}`
);
