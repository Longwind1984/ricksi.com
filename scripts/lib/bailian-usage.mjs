// 读取阿里云百炼（DashScope）与其他脚本直调 API 的本地 Token 用量（口径 v7）
// 平台边界：百炼 sk-... API Key 无汇总用量查询接口；此处合并两类本地确定性来源：
//   1. 既有结构化库：80Life MediaBrain SQLite（annotations 表，仅取 source='qwen' 的百炼调用；
//      source='gemini' 经本机 agy CLI 发起，已计入 Antigravity，严禁重复计入）。
//      校验事实：DashScope OpenAI 兼容接口的 prompt_tokens 已包含 cached_tokens，
//      因此全口径 total = prompt_tokens + completion_tokens，cached_tokens 仅作缓存读注脚、不重复相加。
//   2. 统一本地 API 账本：~/.local/share/llm-usage/api-ledger.jsonl（追加式 JSONL，供后续百炼 /
//      DeepSeek / 方舟 / Win11 本地 Qwen 等批处理脚本统一记账）。
import fs from 'node:fs';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { dayKey } from './util.mjs';

function addBucket(days, day, model, { total, inp, out, cr, cw, rz }) {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || total <= 0) return;
  const slot = (days[day] ??= { total: 0, in: 0, out: 0, cw: 0, cr: 0, rz: 0, models: {} });
  const name = model || 'qwen-unknown';
  const m = (slot.models[name] ??= { total: 0, in: 0, out: 0, cw: 0, cr: 0, rz: 0 });
  m.total += total;
  m.in += inp;
  m.out += out;
  m.cw += cw;
  m.cr += cr;
  m.rz += rz;
  slot.total += total;
  slot.in += inp;
  slot.out += out;
  slot.cw += cw;
  slot.cr += cr;
  slot.rz += rz;
}

export function scanMediabrainBailian(dbPath) {
  const days = {};
  if (!dbPath || !fs.existsSync(dbPath)) return days;
  let out;
  try {
    out = execFileSync(
      'sqlite3',
      [
        dbPath,
        '-readonly',
        '-noheader',
        '-separator',
        '\t',
        '-cmd',
        '.timeout 2000',
        `SELECT date(created_at, 'localtime') d, model,
                SUM(COALESCE(prompt_tokens, 0)),
                SUM(COALESCE(cached_tokens, 0)),
                SUM(COALESCE(cache_creation_tokens, 0)),
                SUM(COALESCE(completion_tokens, 0))
         FROM annotations
         WHERE source = 'qwen'
           AND model IS NOT NULL
           AND model NOT LIKE '%fallback%'
         GROUP BY d, model;`,
      ],
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    );
  } catch (e) {
    console.warn(`[usage] 读取 80Life 百炼标注表失败（跳过）：${e.message.split('\n')[0]}`);
    return days;
  }

  for (const line of out.split('\n')) {
    if (!line) continue;
    const [day, model, promptTok, cachedTok, cacheCreateTok, completionTok] = line.split('\t');
    const prompt = Number(promptTok) || 0;
    const cr = Number(cachedTok) || 0;
    const cw = Number(cacheCreateTok) || 0;
    const outTok = Number(completionTok) || 0;
    // OpenAI / DashScope 口径：prompt_tokens 已包含 cached_tokens，不再重复相加
    const total = prompt + outTok;
    addBucket(days, day, model, { total, inp: prompt, out: outTok, cr, cw, rz: 0 });
  }
  return days;
}

export async function scanApiLedger(ledgerPath, { skipSources = new Set(['80life-mediabrain']) } = {}) {
  const days = {};
  if (!ledgerPath || !fs.existsSync(ledgerPath)) return days;

  let stream;
  try {
    stream = fs.createReadStream(ledgerPath, 'utf8');
  } catch {
    return days;
  }

  const seen = new Set();
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || line[0] !== '{') continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.source && skipSources.has(String(rec.source))) continue;
    const dedupeId = rec.id || rec.request_id;
    if (dedupeId) {
      if (seen.has(dedupeId)) continue;
      seen.add(dedupeId);
    }

    const rawTs = rec.ts ?? rec.timestamp ?? rec.created_at;
    const dt = typeof rawTs === 'number' ? new Date(rawTs) : new Date(rawTs);
    if (!Number.isFinite(dt.getTime())) continue;
    const day = dayKey(dt);

    const outTok = Number(rec.output_tokens ?? rec.completion_tokens) || 0;
    const cr = Number(rec.cached_tokens ?? rec.cache_read_tokens ?? rec.cache_read_input_tokens) || 0;
    const cw = Number(rec.cache_creation_tokens ?? rec.cache_write_tokens ?? rec.cache_creation_input_tokens) || 0;
    const rz = Number(rec.reasoning_tokens) || 0;

    let inp;
    let total;
    if (rec.total_tokens != null) {
      total = Number(rec.total_tokens) || 0;
      inp = Number(rec.prompt_tokens ?? rec.input_tokens) || Math.max(0, total - outTok - cw);
    } else if (rec.prompt_tokens != null) {
      // OpenAI / DashScope 风格：prompt_tokens 已含 cached_tokens
      inp = Number(rec.prompt_tokens) || 0;
      total = inp + outTok;
    } else {
      // Anthropic / 拆分子项风格：input_tokens 不含 cache_read/cache_write
      inp = Number(rec.input_tokens) || 0;
      total = inp + cr + cw + outTok + rz;
    }

    const model = String(rec.model || rec.provider || 'api-unknown');
    addBucket(days, day, model, { total, inp, out: outTok, cr, cw, rz });
  }
  return days;
}

export function mergeDayMaps(...maps) {
  const merged = {};
  for (const map of maps) {
    for (const [day, slot] of Object.entries(map || {})) {
      for (const [model, m] of Object.entries(slot.models || {})) {
        addBucket(merged, day, model, {
          total: Number(m.total) || 0,
          inp: Number(m.in) || 0,
          out: Number(m.out) || 0,
          cr: Number(m.cr) || 0,
          cw: Number(m.cw) || 0,
          rz: Number(m.rz) || 0,
        });
      }
    }
  }
  return merged;
}

export async function scanBailianAndApiUsage(cfg = {}) {
  const mediabrain = scanMediabrainBailian(cfg.mediabrainDb);
  const ledger = await scanApiLedger(cfg.apiLedger, {
    skipSources: new Set(cfg.mediabrainDb && fs.existsSync(cfg.mediabrainDb) ? ['80life-mediabrain'] : []),
  });
  return mergeDayMaps(mediabrain, ledger);
}
