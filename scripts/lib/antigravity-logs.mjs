// 扫描本机 Antigravity 会话日志（降级直扫通道；正常优先复用 Token Monitor 聚合结果）
// 路径：~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl
// 性能优化：只按一层目录直拼目标日志路径，绝不递归遍历 brain/ 下数十 GB 的截图/产物文件；
//           支持 minMtimeMs 增量过滤，仅读取最近变动的会话。
// 口径校验：经相邻 step 对账，Antigravity 的 input_tokens（未命中缓存输入）与 cache_read_tokens 互斥，
//           全口径 total = input_tokens + cache_read_tokens + output_tokens + cache_write_tokens。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { dayKey } from './util.mjs';

export async function scanAntigravityFiles(files) {
  const byDay = {};
  let parsedLines = 0;

  for (const file of files) {
    let stream;
    try {
      stream = fs.createReadStream(file, 'utf8');
    } catch {
      continue;
    }

    const seenSteps = new Set();
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line || line[0] !== '{') continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      parsedLines++;

      const dt = new Date(rec.created_at);
      if (!Number.isFinite(dt.getTime())) continue;
      const day = dayKey(dt);

      const isUserMsg = rec.type === 'USER_INPUT';
      const isModelResp = rec.type === 'PLANNER_RESPONSE';
      const hasTokens =
        rec.input_tokens != null || rec.output_tokens != null || rec.cache_read_tokens != null;

      if (!isUserMsg && !isModelResp && !hasTokens) continue;

      const slot = (byDay[day] ??= {
        msgs: 0,
        sessions: new Set(),
        tokens: 0,
        in: 0,
        out: 0,
        cw: 0,
        cr: 0,
        rz: 0,
        models: {},
      });
      slot.sessions.add(file);

      if (isUserMsg || isModelResp) slot.msgs++;

      if (!hasTokens) continue;
      if (rec.step_index != null) {
        if (seenSteps.has(rec.step_index)) continue;
        seenSteps.add(rec.step_index);
      }

      const inp = Number(rec.input_tokens) || 0;
      const cr = Number(rec.cache_read_tokens) || 0;
      const cw = Number(rec.cache_write_tokens ?? rec.cache_creation_tokens) || 0;
      const out = Number(rec.output_tokens) || 0;
      const total = inp + cr + cw + out;
      if (total <= 0) continue;

      const model = rec.model || 'gemini-unknown';
      const m = (slot.models[model] ??= { in: 0, out: 0, cw: 0, cr: 0, rz: 0, total: 0 });
      m.in += inp;
      m.out += out;
      m.cw += cw;
      m.cr += cr;
      m.total += total;

      slot.in += inp;
      slot.out += out;
      slot.cw += cw;
      slot.cr += cr;
      slot.tokens += total;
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
      cw: slot.cw,
      cr: slot.cr,
      rz: slot.rz,
      models: slot.models,
    };
  }
  return { days, files: files.length, parsedLines };
}

export async function scanAntigravityLogs(brainDir, { minMtimeMs = 0 } = {}) {
  if (!brainDir || !fs.existsSync(brainDir)) {
    return { days: {}, files: 0, parsedLines: 0 };
  }
  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return { days: {}, files: 0, parsedLines: 0 };
  }

  const files = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const logPath = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = fs.statSync(logPath);
      if (!st.isFile()) continue;
      if (minMtimeMs > 0 && st.mtimeMs < minMtimeMs) continue;
      files.push(logPath);
    } catch {
      /* 无日志目录，跳过 */
    }
  }
  return scanAntigravityFiles(files);
}
