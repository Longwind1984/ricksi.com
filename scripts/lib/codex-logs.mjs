// 扫描 ~/.codex/sessions/**/*.{jsonl,jsonl.zst} —— Codex Desktop / CLI rollout 日志。
// Token 事件携带“本 rollout 累计值”，必须按相邻累计快照做增量，不能逐条相加。
// cached_input_tokens / reasoning_output_tokens 是 input / output 的诊断子集，不重复加入 total。
// 去重（v7 修复）：7–8 月 fork/subagent rollout 在创建瞬间会把父会话的 turn_context 与全部历史 token_count
// 以与 session_meta 相同的毫秒时间戳一并拷入子文件。除首个 turn_context 之前的预热回放外，
// 对带 forked_from_id 的文件，把与 session_meta 处于同一拷贝突发窗口（≤2s）内的 token_count
// 同样只当继承基线，不计为子 rollout 新增消耗。
import fs from 'node:fs';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { walk, dayKey } from './util.mjs';

const USAGE_FIELDS = [
  'total_tokens',
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
];

function usageDelta(current, previous, field) {
  const now = Number(current?.[field]) || 0;
  const before = Number(previous?.[field]) || 0;
  return now >= before ? now - before : now;
}

function validDay(timestamp) {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? dayKey(date) : null;
}

function daySlot(byDay, day) {
  return (byDay[day] ??= {
    msgs: 0,
    sessions: new Set(),
    tokens: 0,
    in: 0,
    out: 0,
    cr: 0,
    rz: 0,
    models: {},
  });
}

function addTokenDelta(slot, model, delta) {
  const total = delta.total_tokens;
  if (total === 0 && delta.input_tokens === 0 && delta.output_tokens === 0) return;
  const name = model || 'codex-unknown';
  const usage = (slot.models[name] ??= { in: 0, out: 0, cr: 0, rz: 0, total: 0 });
  usage.in += delta.input_tokens;
  usage.out += delta.output_tokens;
  usage.cr += delta.cached_input_tokens;
  usage.rz += delta.reasoning_output_tokens;
  usage.total += total;
  slot.in += delta.input_tokens;
  slot.out += delta.output_tokens;
  slot.cr += delta.cached_input_tokens;
  slot.rz += delta.reasoning_output_tokens;
  slot.tokens += total;
}

async function* readRolloutLines(file) {
  if (file.endsWith('.zst')) {
    let child;
    try {
      child = spawn('zstdcat', [file], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return;
    }
    let failed = false;
    child.once('error', () => { failed = true; });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (failed) break;
        yield line;
      }
    } catch {
      /* 解压流失败时静默跳过 */
    } finally {
      rl.close();
      if (!child.killed && child.exitCode === null) child.kill();
    }
    return;
  }

  let stream;
  try {
    stream = fs.createReadStream(file, 'utf8');
  } catch {
    return;
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) yield line;
}

export async function scanCodexFiles(files) {
  const byDay = {};
  let parsedLines = 0;

  for (const file of [...files].sort()) {
    let activeModel = 'codex-unknown';
    let previousUsage = Object.fromEntries(USAGE_FIELDS.map((field) => [field, 0]));
    let sawTurnContext = false;
    let isFork = false;
    let metaMs = null;
    let leftReplayBurst = false;
    const preTurnDeltas = [];

    for await (const line of readRolloutLines(file)) {
      if (!line || line[0] !== '{') continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      parsedLines++;

      const recordMs = Date.parse(record.timestamp);
      if (record.type === 'session_meta' && metaMs === null) {
        if (Number.isFinite(recordMs)) metaMs = recordMs;
        if (record.payload?.forked_from_id) isFork = true;
        continue;
      }

      if (isFork && metaMs !== null && Number.isFinite(recordMs) && Math.abs(recordMs - metaMs) > 2000) {
        leftReplayBurst = true;
      }

      if (record.type === 'turn_context') {
        if (record.payload?.model) activeModel = record.payload.model;
        // Forked/subagent rollouts replay their parent's history before their own
        // first turn_context. Those token snapshots establish the inherited
        // counter baseline; only later deltas belong to this rollout.
        sawTurnContext = true;
        preTurnDeltas.length = 0;
        continue;
      }

      const eventType = record.type === 'event_msg' ? record.payload?.type : null;
      if (eventType === 'token_count' && record.payload?.info?.total_token_usage) {
        const currentUsage = record.payload.info.total_token_usage;
        const delta = Object.fromEntries(
          USAGE_FIELDS.map((field) => [field, usageDelta(currentUsage, previousUsage, field)])
        );
        previousUsage = Object.fromEntries(
          USAGE_FIELDS.map((field) => [field, Number(currentUsage[field]) || 0])
        );
        // Fork 创建瞬间批量拷贝的父历史（与 session_meta 相差 ≤2s）：只推进 baseline，不计入子任务新增
        if (isFork && !leftReplayBurst && metaMs !== null && Number.isFinite(recordMs) && Math.abs(recordMs - metaMs) <= 2000) {
          continue;
        }
        const day = validDay(record.timestamp);
        if (day) {
          if (sawTurnContext) {
            addTokenDelta(daySlot(byDay, day), activeModel, delta);
          } else {
            preTurnDeltas.push({ day, model: activeModel, delta });
          }
        }
        continue;
      }

      const isCollabMsg =
        eventType === 'user_message' ||
        eventType === 'agent_message' ||
        (eventType === 'item_completed' &&
          (record.payload?.item?.type === 'UserMessage' || record.payload?.item?.type === 'AgentMessage'));
      if (isCollabMsg) {
        if (isFork && !leftReplayBurst && metaMs !== null && Number.isFinite(recordMs) && Math.abs(recordMs - metaMs) <= 2000) {
          continue;
        }
        const day = validDay(record.timestamp);
        if (!day) continue;
        const slot = daySlot(byDay, day);
        slot.msgs++;
        slot.sessions.add(file);
      }
    }

    // Some legacy rollout files contain token_count records but no
    // turn_context. With no replay boundary to prove inheritance, preserve the
    // previous behavior and count those records as codex-unknown.
    if (!sawTurnContext) {
      for (const { day, model, delta } of preTurnDeltas) {
        addTokenDelta(daySlot(byDay, day), model, delta);
      }
    }
  }

  const days = {};
  for (const [day, slot] of Object.entries(byDay)) {
    days[day] = {
      msgs: slot.msgs,
      sessions: slot.sessions.size,
      tokens: slot.tokens,
      in: slot.in,
      out: slot.out,
      cr: slot.cr,
      rz: slot.rz,
      models: slot.models,
    };
  }
  return { days, files: files.length, parsedLines };
}

export async function scanCodexLogs(sessionsDir, { includeZst = true, minMtimeMs = 0 } = {}) {
  const files = [...walk(sessionsDir)].filter((file) => {
    const okExt = file.endsWith('.jsonl') || (includeZst && file.endsWith('.jsonl.zst'));
    if (!okExt) return false;
    if (minMtimeMs > 0) {
      try {
        return fs.statSync(file).mtimeMs >= minMtimeMs;
      } catch {
        return false;
      }
    }
    return true;
  });
  return scanCodexFiles(files);
}
