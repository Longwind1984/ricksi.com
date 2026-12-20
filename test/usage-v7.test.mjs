import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readTokenMonitorCalendar, readTokenMonitorHubRemoteDevices } from '../scripts/lib/token-monitor.mjs';
import { scanCodexLogs } from '../scripts/lib/codex-logs.mjs';
import { scanAntigravityLogs } from '../scripts/lib/antigravity-logs.mjs';
import { scanApiLedger } from '../scripts/lib/bailian-usage.mjs';
import { modelFamily } from '../scripts/lib/claude-logs.mjs';
import { aiActivityFromTokenMonitor } from '../scripts/lib/activity-policy.mjs';
import { buildDays14 } from '../src/lib/usage-chart.mjs';

const roots = [];
function makeTmp(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

test.afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

test('Token Monitor calendar reader maps clients, excludes Hermes Claude proxy, and detects staleness', () => {
  const dir = makeTmp('tm-cal-');
  const file = path.join(dir, 'daily-history-calendars.json');
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      activeCalendar: 'Asia/Shanghai',
      calendars: {
        'Asia/Shanghai': {
          days: {
            '2026-12-20': {
              date: '2026-12-20',
              observations: {
                a: { client: 'antigravity', modelId: 'gemini-4-neon', tokens: 5000, outputTokens: 200, cacheReadTokens: 4000, messages: 12 },
                b: { client: 'codex', modelId: 'gpt-6.3-astra', tokens: 3000, outputTokens: 100, cacheReadTokens: 2500, messages: 8 },
                c: { client: 'hermes', modelId: 'claude-opus-4-8', tokens: 9999, outputTokens: 500, cacheReadTokens: 8000, messages: 3 },
                d: { client: 'hermes', modelId: 'glm-5.2', tokens: 1000, outputTokens: 50, cacheReadTokens: 800, messages: 2 },
                e: { client: 'workbuddy', modelId: 'auto', tokens: 400, outputTokens: 20, cacheReadTokens: 0, messages: 1 },
              },
            },
          },
        },
      },
    })
  );

  const fresh = readTokenMonitorCalendar(file, { maxAgeHours: 36, nowMs: Date.now() });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.sources.antigravity['2026-12-20'].total, 5000);
  assert.equal(fresh.sources.codex['2026-12-20'].total, 3000);
  // Hermes claude-opus-4-8 必须被排除，仅保留 glm-5.2
  assert.equal(fresh.sources.hermes['2026-12-20'].total, 1000);
  assert.equal(fresh.sources.other_agents['2026-12-20'].total, 400);
  assert.equal(fresh.activityDays['2026-12-20'].total, 23);

  const act = aiActivityFromTokenMonitor(fresh.activityDays);
  assert.equal(act.days['2026-12-20'].antigravity, 12);
  assert.equal(act.days['2026-12-20'].codex, 8);
  assert.equal(act.days['2026-12-20'].other, 3);

  // 超过 36h 必须判 stale 触发降级
  const stale = readTokenMonitorCalendar(file, { maxAgeHours: 36, nowMs: Date.now() + 40 * 3_600_000 });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale');
});

test('Token Monitor Hub reader excludes local Air device and aggregates remote devices', () => {
  const dir = makeTmp('tm-hub-');
  const db = path.join(dir, 'hub-devices.sqlite');
  const localRow = JSON.stringify({ date: '2026-12-20', tokens: 1000, outputTokens: 50, cacheReadTokens: 800, messages: 5, perModel: { 'gemini-4-neon': { tokens: 1000 } } });
  const winRow = JSON.stringify({ date: '2026-12-20', tokens: 2500, outputTokens: 120, cacheReadTokens: 2000, messages: 9, perModel: { 'gpt-6.3-astra': { tokens: 2500 } } });
  execFileSync('sqlite3', [
    db,
    `CREATE TABLE hub_records(name TEXT, part TEXT, value TEXT);
     INSERT INTO hub_records VALUES ('["devices","rick-air-local"]','["history","daily",0]','${localRow}');
     INSERT INTO hub_records VALUES ('["devices","rick-win11"]','["history","daily",0]','${winRow}');`,
  ]);

  const res = readTokenMonitorHubRemoteDevices(db, { localDeviceId: 'rick-air-local' });
  assert.equal(res.ok, true);
  assert.equal(res.remoteDeviceCount, 1);
  assert.deepEqual(res.deviceKeys, ['rick-win11']);
  assert.equal(res.days['2026-12-20'].total, 2500);
  assert.equal(res.days['2026-12-20'].models['gpt-6.3-astra'].total, 2500);
});

test('Codex scanner excludes same-millisecond fork replay even after replayed turn_context and counts item_completed', async () => {
  const root = makeTmp('codex-v7-');
  const file = path.join(root, '2026', '08', '01', 'fork.jsonl');
  mkdirSync(path.dirname(file), { recursive: true });
  const records = [
    { timestamp: '2026-08-01T07:29:23.084Z', type: 'session_meta', payload: { id: 'child', forked_from_id: 'parent' } },
    { timestamp: '2026-08-01T07:29:23.084Z', type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    { timestamp: '2026-08-01T07:29:23.084Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 700_000, input_tokens: 690_000, cached_input_tokens: 650_000, output_tokens: 10_000, reasoning_output_tokens: 0 } } } },
    { timestamp: '2026-08-01T07:29:23.084Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage' } } },
    // 真正的子任务新增消耗（离开拷贝突发窗口）
    { timestamp: '2026-08-01T07:29:35.000Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage' } } },
    { timestamp: '2026-08-01T07:29:40.000Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage' } } },
    { timestamp: '2026-08-01T07:29:40.500Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 720_000, input_tokens: 708_000, cached_input_tokens: 665_000, output_tokens: 12_000, reasoning_output_tokens: 0 } } } },
  ];
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const res = await scanCodexLogs(root);
  const day = res.days['2026-08-01'];
  assert.equal(day.tokens, 20_000);
  assert.equal(day.out, 2_000);
  assert.equal(day.msgs, 2);
});

test('Antigravity fallback scanner deduplicates step_index and respects minMtimeMs', async () => {
  const brain = makeTmp('agy-v7-');
  const logA = path.join(brain, 'conv-a', '.system_generated', 'logs', 'transcript.jsonl');
  const logB = path.join(brain, 'conv-b', '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(logA), { recursive: true });
  mkdirSync(path.dirname(logB), { recursive: true });
  writeFileSync(
    logA,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-20T04:00:00Z' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-20T04:00:05Z', model: 'gemini-4-neon-xhigh', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 300 }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-20T04:00:05Z', model: 'gemini-4-neon-xhigh', input_tokens: 1000, cache_read_tokens: 4000, output_tokens: 300 }),
    ].join('\n') + '\n'
  );
  writeFileSync(
    logB,
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-10T04:00:05Z', model: 'gemini-4-hydrogen', input_tokens: 500, cache_read_tokens: 0, output_tokens: 50 }) + '\n'
  );
  const oldTime = new Date(Date.now() - 10 * 86_400_000);
  utimesSync(logB, oldTime, oldTime);

  const all = await scanAntigravityLogs(brain);
  assert.equal(all.days['2026-12-20'].tokens, 5300);
  assert.equal(all.days['2026-12-20'].cr, 4000);
  assert.equal(all.days['2026-12-20'].out, 300);
  assert.equal(all.days['2026-12-20'].msgs, 3);
  assert.equal(all.days['2026-12-10'].tokens, 550);

  const recent = await scanAntigravityLogs(brain, { minMtimeMs: Date.now() - 86_400_000 });
  assert.equal(recent.files, 1);
  assert.equal(recent.days['2026-12-10'], undefined);
});

test('Bailian ledger handles OpenAI prompt_tokens without double-counting cached_tokens and skips 80life duplicates', async () => {
  const dir = makeTmp('bailian-v7-');
  const ledger = path.join(dir, 'api-ledger.jsonl');
  writeFileSync(
    ledger,
    [
      JSON.stringify({ id: 'req-1', ts: '2026-12-20T06:00:00Z', provider: 'bailian', model: 'qwen4-35b-a3b', prompt_tokens: 4000, cached_tokens: 2800, completion_tokens: 300 }),
      JSON.stringify({ id: 'req-1', ts: '2026-12-20T06:00:00Z', provider: 'bailian', model: 'qwen4-35b-a3b', prompt_tokens: 4000, cached_tokens: 2800, completion_tokens: 300 }),
      JSON.stringify({ id: 'req-2', source: '80life-mediabrain', ts: '2026-12-20T07:00:00Z', model: 'qwen4-35b-a3b', prompt_tokens: 9999, completion_tokens: 999 }),
    ].join('\n') + '\n'
  );

  const days = await scanApiLedger(ledger);
  assert.equal(days['2026-12-20'].total, 4300);
  assert.equal(days['2026-12-20'].cr, 2800);
  assert.equal(days['2026-12-20'].out, 300);
});

test('modelFamily maps Gemini, Qwen, Doubao, and o-series models cleanly', () => {
  assert.equal(modelFamily('gemini-4-neon-xhigh'), 'Gemini');
  assert.equal(modelFamily('qwen4-35b-a3b'), 'Qwen');
  assert.equal(modelFamily('doubao-seed-2-1-pro'), 'Doubao');
  assert.equal(modelFamily('o3-mini'), 'Codex');
});

test('buildDays14 anchors on Beijing today_key regardless of UTC build clock', () => {
  const usage = {
    generated_at: '2026-12-20T13:30:00.000Z',
    today_key: '2026-12-20',
    series: {},
    sources: {
      antigravity: { series: { '2026-12-19': { total: 100_000_000 }, '2026-12-20': { total: 450_000_000 } } },
    },
  };
  // 模拟次日北京时间 09:00（UTC 01:00）触发静态重构建，今天列仍应锚定最新采集日 2026-12-20 而非掉回 0
  const days = buildDays14(usage, { now: new Date('2026-12-21T01:00:00.000Z') });
  assert.equal(days.length, 14);
  assert.equal(days[13].label, '今天');
  assert.equal(days[13].v, 450);
  assert.equal(days[12].label, '12/19');
  assert.equal(days[12].v, 100);
});
