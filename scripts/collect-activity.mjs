// 多源活动采集：本地 git 全历史 + Obsidian 笔记时间线 + 全 harness AI 会话 + GitHub（可选）
// 产出 data/activity.json —— 仓库即存档：每次运行与既有数据合并，历史只增不减。
// v7 性能优化：AI 会话数优先复用本机 Token Monitor 日级聚合缓存（<1ms），自动涵盖 Antigravity / Codex / Claude 等；
// 缓存不可用时降级为直扫（codex-logs 已兼容新版 item_completed 消息事件 + antigravity-logs）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CONFIG } from './config.mjs';
import { readJson, writeJson, walk, dayKey, buildWeeks, currentStreak } from './lib/util.mjs';
import { scanClaudeLogs } from './lib/claude-logs.mjs';
import { scanCodexLogs } from './lib/codex-logs.mjs';
import { scanAntigravityLogs } from './lib/antigravity-logs.mjs';
import { readTokenMonitorCalendar } from './lib/token-monitor.mjs';
import { mergeAiActivity, aiActivityFromTokenMonitor } from './lib/activity-policy.mjs';

const OUT = path.join(CONFIG.dataDir, 'activity.json');
const REPO_EXCLUDE = new Set(CONFIG.repoExclude || []);

/* ---------- 1. 本地 git 仓库 ---------- */
function findRepos() {
  const repos = new Set();
  for (const root of CONFIG.repoRoots) {
    const maxDepth = CONFIG.repoScanDepth[root] ?? CONFIG.defaultScanDepth;
    scanForGit(root, 0, maxDepth, repos);
  }
  for (const extra of CONFIG.extraRepos || []) {
    try {
      if (fs.statSync(path.join(extra, '.git')).isDirectory() && !REPO_EXCLUDE.has(path.basename(extra))) {
        repos.add(extra);
      }
    } catch { /* 目录不存在或非独立主仓，跳过 */ }
  }
  return [...repos];
}
function scanForGit(dir, depth, maxDepth, repos) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (REPO_EXCLUDE.has(path.basename(dir))) return;
  // .git 必须是目录（worktree 的 .git 是文件 → 排除，避免与主仓重复计数）
  if (entries.some((e) => e.name === '.git' && e.isDirectory())) {
    repos.add(dir);
    return; // 不往仓库内部继续扫
  }
  if (depth >= maxDepth) return;
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
    if (REPO_EXCLUDE.has(e.name)) continue;
    scanForGit(path.join(dir, e.name), depth + 1, maxDepth, repos);
  }
}

function gitCommitsByDay(repos) {
  const days = {};
  let total = 0;
  for (const repo of repos) {
    try {
      const out = execFileSync('git', ['log', '--all', '--pretty=%ad', '--date=short'], {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      });
      for (const line of out.split('\n')) {
        if (!line) continue;
        days[line] = (days[line] || 0) + 1;
        total++;
      }
    } catch {
      /* 空仓或非常规仓库，跳过 */
    }
  }
  return { days, total };
}

/* ---------- 2. Obsidian 笔记创建时间线 ---------- */
function vaultNotesByDay() {
  const days = {};
  let total = 0;
  let icloudPlaceholders = 0;
  for (const f of walk(CONFIG.vault, { exclude: CONFIG.vaultActivityExclude })) {
    const base = path.basename(f);
    if (base.endsWith('.icloud')) {
      if (!base.includes('.md')) continue;
      icloudPlaceholders++;
    } else if (!base.endsWith('.md')) continue;
    try {
      const st = fs.statSync(f);
      const created = st.birthtime && st.birthtime.getTime() > 0 ? st.birthtime : st.mtime;
      const k = dayKey(created);
      days[k] = (days[k] || 0) + 1;
      total++;
    } catch {
      /* skip */
    }
  }
  return { days, total, icloudPlaceholders };
}

/* ---------- 3. AI 会话活跃度（优先复用 Token Monitor，降级直扫） ---------- */
const tm = readTokenMonitorCalendar(CONFIG.tokenMonitor?.calendar, {
  calendarName: CONFIG.tokenMonitor?.calendarName || 'Asia/Shanghai',
  maxAgeHours: CONFIG.tokenMonitor?.maxAgeHours ?? 36,
});

let ai;
let aiMeta;
if (tm.ok) {
  ai = aiActivityFromTokenMonitor(tm.activityDays);
  aiMeta = {
    mode: 'token_monitor',
    daysCovered: ai.daysCovered,
  };
} else {
  const minMtimeMs = Date.now() - 72 * 3_600_000;
  const claude = await scanClaudeLogs(CONFIG.claudeProjects);
  const codex = await scanCodexLogs(CONFIG.codexSessions, { includeZst: true, minMtimeMs });
  const agy = await scanAntigravityLogs(CONFIG.antigravityBrain, { minMtimeMs });
  ai = mergeAiActivity(claude, codex, { ...agy, hasAntigravity: true });
  aiMeta = {
    mode: `direct_fallback(${tm.reason})`,
    files: ai.files,
    daysCovered: Object.keys(ai.days).length,
    claude: { files: ai.claudeFiles, daysCovered: Object.keys(claude.days).length },
    codex: { files: ai.codexFiles, daysCovered: Object.keys(codex.days).length },
    antigravity: { files: ai.antigravityFiles || 0, daysCovered: Object.keys(agy.days).length },
  };
}

/* ---------- main ---------- */
const repos = findRepos();
const git = gitCommitsByDay(repos);
const notes = vaultNotesByDay();
const prev = readJson(OUT, { days: {} });

/* 合并：历史存档（prev）打底，本次扫描覆盖能看到的日期。
   AI 维度若历史存档有值而新扫描（如 TM 仅覆盖 11/17 后 Claude）为 0，则保留历史更大值避免丢失 5–8 月 Claude 活跃。 */
const days = { ...prev.days };
const allKeys = new Set([
  ...Object.keys(git.days),
  ...Object.keys(notes.days),
  ...Object.keys(ai.days),
]);
for (const k of allKeys) {
  const prevRec = prev.days?.[k];
  const freshAi = ai.days[k];
  const prevAiTotal = Number(prevRec?.ai) || 0;
  const freshAiTotal = Number(freshAi?.total) || 0;

  let aiTotal = freshAiTotal;
  let aiSplit = {
    claude: freshAi?.claude || 0,
    codex: freshAi?.codex || 0,
    ...(freshAi?.antigravity ? { antigravity: freshAi.antigravity } : {}),
    ...(freshAi?.other ? { other: freshAi.other } : {}),
  };

  // 若历史存档的 Claude 活跃因本地日志清理已不在新扫描里，保留历史 Claude 与更大总量
  const prevClaude = Number(prevRec?.ai_split?.claude) || 0;
  if (prevClaude > aiSplit.claude && k < '2026-11-17') {
    aiSplit.claude = prevClaude;
    aiTotal = Math.max(aiTotal, aiSplit.claude + aiSplit.codex + (aiSplit.antigravity || 0) + (aiSplit.other || 0));
  } else if (!freshAi && prevAiTotal > 0) {
    aiTotal = prevAiTotal;
    aiSplit = prevRec.ai_split || { claude: 0, codex: 0 };
  }

  days[k] = {
    git: git.days[k] || 0,
    notes: notes.days[k] || 0,
    ai: aiTotal,
    ai_split: aiSplit,
    gh: prevRec?.gh || 0,
  };
}

const totalOf = (rec) => (rec ? (rec.git || 0) + (rec.notes || 0) + (rec.ai || 0) + (rec.gh || 0) : 0);

const out = {
  generated_at: new Date().toISOString(),
  days,
  weeks: buildWeeks(days, CONFIG.heatmapWeeks, totalOf),
  coding: {
    commits: git.total,
    streak: currentStreak(days, totalOf),
    repos: repos.length,
  },
  sources: {
    git: { repos: repos.length, commits: git.total, repoList: repos.map((r) => path.basename(r)).sort() },
    notes: { total: notes.total, icloudPlaceholders: notes.icloudPlaceholders },
    ai: aiMeta,
    gh: prev.sources?.gh || { note: '由 GitHub Actions fetch-github.mjs 填充' },
  },
};

writeJson(OUT, out);
console.log(
  `[activity] repos=${repos.length} commits=${git.total} notes=${notes.total}` +
    ` aiMode=${aiMeta.mode} aiDays=${aiMeta.daysCovered}` +
    ` streak=${out.coding.streak} → ${OUT}`
);
if (notes.icloudPlaceholders) {
  console.warn(`[activity] ⚠ ${notes.icloudPlaceholders} 个 iCloud 未下载占位文件（仅影响计数精度）`);
}
