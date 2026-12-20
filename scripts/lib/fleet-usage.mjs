// 非阻塞多端增量探针（Win11 / Win11-WSL / MBP）
// 性能与安全约束：
//   1. 绝不唤醒休眠主机；单节点硬超时（默认 8s），离线立即跳过并沿用 usage.json 历史存档。
//   2. 尊重 Win11 Gaming Guard：仅在本地状态确认未处于游戏模式时才探测 win11/win11-wsl；
//      若目标设备已接入本机 Token Monitor Hub（hub-devices.sqlite），自动跳过 SSH 探测避免重复计数。
//   3. 远端全部采用 (path, mtime, size) 增量游标缓存，二次同步只读变更文件、回传 <5KB 聚合 JSON。
//   4. 绝不把 IP、主机名、用户名或远端路径写入对外数据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { mergeDayMaps } from './bailian-usage.mjs';

const POSIX_REMOTE_PY = String.raw`
import json, os, subprocess, sys, datetime
from pathlib import Path

CACHE = Path.home() / '.cache' / 'ricksi-usage-probe-v1.json'
TZ = datetime.timezone(datetime.timedelta(hours=8))

def day_of(ts):
    if not ts: return None
    try:
        if isinstance(ts, (int, float)):
            sec = ts / 1000.0 if ts > 1e12 else ts
            return datetime.datetime.fromtimestamp(sec, TZ).strftime('%Y-%m-%d')
        s = str(ts).replace('Z', '+00:00')
        return datetime.datetime.fromisoformat(s).astimezone(TZ).strftime('%Y-%m-%d')
    except Exception:
        return None

def parse_ms(ts):
    try:
        return int(datetime.datetime.fromisoformat(str(ts).replace('Z', '+00:00')).timestamp() * 1000)
    except Exception:
        return None

def add(days, day, model, total, inp=0, out=0, cr=0, cw=0, rz=0, msgs=0):
    if not day or (total <= 0 and msgs <= 0): return
    slot = days.setdefault(day, {'total':0,'in':0,'out':0,'cw':0,'cr':0,'rz':0,'msgs':0,'models':{}})
    slot['total'] += total; slot['in'] += inp; slot['out'] += out
    slot['cw'] += cw; slot['cr'] += cr; slot['rz'] += rz; slot['msgs'] += msgs
    if total > 0:
        m = slot['models'].setdefault(model or 'unknown', {'total':0,'in':0,'out':0,'cw':0,'cr':0,'rz':0})
        m['total'] += total; m['in'] += inp; m['out'] += out; m['cw'] += cw; m['cr'] += cr; m['rz'] += rz

def iter_lines(p):
    if p.endswith('.zst'):
        proc = subprocess.Popen(['zstdcat', p], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors='ignore')
        try:
            for line in proc.stdout:
                yield line
        finally:
            try: proc.kill()
            except Exception: pass
            proc.wait()
    else:
        with open(p, 'r', encoding='utf-8', errors='ignore') as f:
            for line in f:
                yield line

def parse_codex(p):
    days = {}
    model = 'codex-unknown'
    prev = [0,0,0,0,0]
    saw_tc = False; is_fork = False; meta_ms = None; left = False
    pre = []
    for line in iter_lines(p):
        if not line or line[0] != '{': continue
        try: r = json.loads(line)
        except Exception: continue
        t = r.get('type')
        ms = parse_ms(r.get('timestamp'))
        if t == 'session_meta' and meta_ms is None:
            meta_ms = ms
            if (r.get('payload') or {}).get('forked_from_id'): is_fork = True
            continue
        if is_fork and meta_ms is not None and ms is not None and abs(ms - meta_ms) > 2000:
            left = True
        if t == 'turn_context':
            pl = r.get('payload') or {}
            if pl.get('model'): model = pl['model']
            saw_tc = True; pre.clear(); continue
        if t != 'event_msg': continue
        pl = r.get('payload') or {}
        et = pl.get('type')
        if et == 'token_count':
            tu = ((pl.get('info') or {}).get('total_token_usage')) or None
            if not tu: continue
            cur = [int(tu.get(k) or 0) for k in ('total_tokens','input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens')]
            d = [c - b if c >= b else c for c, b in zip(cur, prev)]
            prev = cur
            if is_fork and not left and meta_ms is not None and ms is not None and abs(ms - meta_ms) <= 2000:
                continue
            day = day_of(r.get('timestamp'))
            if day and (d[0] > 0 or d[1] > 0 or d[3] > 0):
                if saw_tc: add(days, day, model, d[0], d[1], d[3], d[2], 0, d[4], 0)
                else: pre.append((day, model, d))
        elif et in ('user_message','agent_message') or (et == 'item_completed' and ((pl.get('item') or {}).get('type') in ('UserMessage','AgentMessage'))):
            if is_fork and not left and meta_ms is not None and ms is not None and abs(ms - meta_ms) <= 2000:
                continue
            day = day_of(r.get('timestamp'))
            if day: add(days, day, model, 0, 0, 0, 0, 0, 0, 1)
    if not saw_tc:
        for day, m, d in pre:
            add(days, day, m, d[0], d[1], d[3], d[2], 0, d[4], 0)
    return days

def parse_claude(p):
    days = {}
    seen = set()
    for line in iter_lines(p):
        if not line or line[0] != '{': continue
        try: r = json.loads(line)
        except Exception: continue
        day = day_of(r.get('timestamp'))
        if not day: continue
        rt = r.get('type')
        msg = r.get('message') or {}
        u = msg.get('usage')
        if rt == 'assistant' and isinstance(u, dict):
            dk = str(msg.get('id') or '') + str(r.get('requestId') or '')
            if len(dk) > 1:
                if dk in seen: continue
                seen.add(dk)
            inp = int(u.get('input_tokens') or 0)
            out = int(u.get('output_tokens') or 0)
            cw = int(u.get('cache_creation_input_tokens') or 0)
            cr = int(u.get('cache_read_input_tokens') or 0)
            m = str(msg.get('model') or 'unknown').removeprefix('claude-')
            add(days, day, m, inp+out+cw+cr, inp, out, cr, cw, 0, 1)
        elif rt == 'user':
            add(days, day, 'unknown', 0, 0, 0, 0, 0, 0, 1)
    return days

def parse_agy(p):
    days = {}
    seen = set()
    for line in iter_lines(p):
        if not line or line[0] != '{': continue
        try: r = json.loads(line)
        except Exception: continue
        day = day_of(r.get('created_at'))
        if not day: continue
        rt = r.get('type')
        msg_inc = 1 if rt in ('USER_INPUT','PLANNER_RESPONSE') else 0
        has_tok = any(r.get(k) is not None for k in ('input_tokens','output_tokens','cache_read_tokens'))
        if not has_tok:
            if msg_inc: add(days, day, 'gemini-unknown', 0, 0, 0, 0, 0, 0, msg_inc)
            continue
        si = r.get('step_index')
        if si is not None:
            if si in seen: continue
            seen.add(si)
        inp = int(r.get('input_tokens') or 0)
        cr = int(r.get('cache_read_tokens') or 0)
        cw = int(r.get('cache_write_tokens') or r.get('cache_creation_tokens') or 0)
        out = int(r.get('output_tokens') or 0)
        add(days, day, r.get('model') or 'gemini-unknown', inp+cr+cw+out, inp, out, cr, cw, 0, msg_inc)
    return days

try:
    cache = json.loads(CACHE.read_text('utf-8'))
except Exception:
    cache = {'files': {}}
files_cache = cache.get('files') if isinstance(cache.get('files'), dict) else {}

targets = []
home = Path.home()
for root, kind in ((home/'.codex'/'sessions', 'codex'), (home/'.claude'/'projects', 'claude')):
    if root.exists():
        for dp, _, fns in os.walk(root):
            for fn in fns:
                if (kind == 'codex' and (fn.endswith('.jsonl') or fn.endswith('.jsonl.zst'))) or (kind == 'claude' and fn.endswith('.jsonl')):
                    targets.append((kind, os.path.join(dp, fn)))
brain = home/'.gemini'/'antigravity'/'brain'
if brain.exists():
    for entry in os.scandir(brain):
        if entry.is_dir():
            lp = os.path.join(entry.path, '.system_generated', 'logs', 'transcript.jsonl')
            if os.path.isfile(lp):
                targets.append(('agy', lp))

alive = set()
parsed_now = 0
for kind, fp in targets:
    alive.add(fp)
    try: st = os.stat(fp)
    except Exception: continue
    rec = files_cache.get(fp)
    if rec and rec.get('m') == int(st.st_mtime) and rec.get('s') == int(st.st_size):
        continue
    try:
        d = parse_codex(fp) if kind == 'codex' else parse_claude(fp) if kind == 'claude' else parse_agy(fp)
        files_cache[fp] = {'m': int(st.st_mtime), 's': int(st.st_size), 'd': d}
        parsed_now += 1
    except Exception:
        continue

for fp in list(files_cache.keys()):
    if fp not in alive:
        del files_cache[fp]

try:
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    tmp = str(CACHE) + '.tmp'
    Path(tmp).write_text(json.dumps({'files': files_cache}, separators=(',',':')), encoding='utf-8')
    os.replace(tmp, CACHE)
except Exception:
    pass

merged = {}
for rec in files_cache.values():
    for day, slot in (rec.get('d') or {}).items():
        if slot.get('msgs'):
            add(merged, day, 'unknown', 0, 0, 0, 0, 0, 0, int(slot['msgs']))
        for m, mv in (slot.get('models') or {}).items():
            add(merged, day, m, int(mv.get('total') or 0), int(mv.get('in') or 0), int(mv.get('out') or 0), int(mv.get('cr') or 0), int(mv.get('cw') or 0), int(mv.get('rz') or 0), 0)

print(json.dumps({'files': len(targets), 'parsed': parsed_now, 'days': merged}, separators=(',',':')))
`;

const WIN11_REMOTE_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$tz = [TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time')
$cachePath = Join-Path $env:LOCALAPPDATA 'ricksi-usage-probe-v1.json'
$cache = @{}
if (Test-Path $cachePath) {
  try {
    $raw = Get-Content -LiteralPath $cachePath -Encoding UTF8 -Raw | ConvertFrom-Json
    if ($raw.files) {
      foreach ($p in $raw.files.PSObject.Properties) { $cache[$p.Name] = $p.Value }
    }
  } catch {}
}

$agyDays = @{}
$brain = Join-Path $env:USERPROFILE '.gemini\\antigravity\\brain'
$agyFiles = @()
if (Test-Path $brain) {
  Get-ChildItem -LiteralPath $brain -Directory | ForEach-Object {
    $lp = Join-Path $_.FullName '.system_generated\\logs\\transcript.jsonl'
    if (Test-Path -LiteralPath $lp) { $agyFiles += Get-Item -LiteralPath $lp }
  }
}

$parsed = 0
foreach ($fi in $agyFiles) {
  $fp = $fi.FullName
  $mt = [int64]$fi.LastWriteTimeUtc.Ticks
  $sz = [int64]$fi.Length
  if ($cache.ContainsKey($fp) -and $cache[$fp].m -eq $mt -and $cache[$fp].s -eq $sz) { continue }
  $dmap = @{}
  $seen = @{}
  foreach ($line in [System.IO.File]::ReadLines($fp, [System.Text.Encoding]::UTF8)) {
    if (-not $line -or $line[0] -ne '{') { continue }
    try { $r = $line | ConvertFrom-Json } catch { continue }
    if (-not $r.created_at) { continue }
    try {
      $dto = [DateTimeOffset]::Parse([string]$r.created_at)
      $day = [TimeZoneInfo]::ConvertTime($dto, $tz).ToString('yyyy-MM-dd')
    } catch { continue }
    $msgInc = if ($r.type -eq 'USER_INPUT' -or $r.type -eq 'PLANNER_RESPONSE') { 1 } else { 0 }
    $hasTok = ($null -ne $r.input_tokens) -or ($null -ne $r.output_tokens) -or ($null -ne $r.cache_read_tokens)
    if ($hasTok -and $null -ne $r.step_index) {
      $sk = [string]$r.step_index
      if ($seen.ContainsKey($sk)) { continue }
      $seen[$sk] = $true
    }
    $inp = if ($null -ne $r.input_tokens) { [int64]$r.input_tokens } else { 0 }
    $cr = if ($null -ne $r.cache_read_tokens) { [int64]$r.cache_read_tokens } else { 0 }
    $cw = if ($null -ne $r.cache_write_tokens) { [int64]$r.cache_write_tokens } else { 0 }
    $out = if ($null -ne $r.output_tokens) { [int64]$r.output_tokens } else { 0 }
    $tot = $inp + $cr + $cw + $out
    if ($tot -le 0 -and $msgInc -le 0) { continue }
    if (-not $dmap.ContainsKey($day)) { $dmap[$day] = @{ total=0; in=0; out=0; cr=0; cw=0; rz=0; msgs=0; models=@{} } }
    $slot = $dmap[$day]
    $slot.total += $tot; $slot.in += $inp; $slot.out += $out; $slot.cr += $cr; $slot.cw += $cw; $slot.msgs += $msgInc
    if ($tot -gt 0) {
      $m = if ($r.model) { [string]$r.model } else { 'gemini-unknown' }
      if (-not $slot.models.ContainsKey($m)) { $slot.models[$m] = @{ total=0; in=0; out=0; cr=0; cw=0; rz=0 } }
      $ms = $slot.models[$m]
      $ms.total += $tot; $ms.in += $inp; $ms.out += $out; $ms.cr += $cr; $ms.cw += $cw
    }
  }
  $cache[$fp] = @{ m=$mt; s=$sz; d=$dmap }
  $parsed++
}

$codexDb = Join-Path $env:USERPROFILE '.codex\\state_5.sqlite'
$codexGzB64 = $null
if (Test-Path -LiteralPath $codexDb) {
  $ci = Get-Item -LiteralPath $codexDb
  if ($ci.Length -le 20971520) {
    $bytes = [System.IO.File]::ReadAllBytes($codexDb)
    $ms = New-Object System.IO.MemoryStream
    $gz = New-Object System.IO.Compression.GZipStream($ms, [System.IO.Compression.CompressionMode]::Compress)
    $gz.Write($bytes, 0, $bytes.Length)
    $gz.Close()
    $codexGzB64 = [Convert]::ToBase64String($ms.ToArray())
  }
}

try {
  @{ files = $cache } | ConvertTo-Json -Depth 8 -Compress | Set-Content -LiteralPath $cachePath -Encoding UTF8
} catch {}

foreach ($kv in $cache.GetEnumerator()) {
  $dm = $kv.Value.d
  if (-not $dm) { continue }
  $iter = if ($dm -is [hashtable]) { $dm.GetEnumerator() } else { $dm.PSObject.Properties }
  foreach ($de in $iter) {
    $day = if ($dm -is [hashtable]) { $de.Key } else { $de.Name }
    $sv = $de.Value
    if (-not $agyDays.ContainsKey($day)) { $agyDays[$day] = @{ total=0; in=0; out=0; cr=0; cw=0; rz=0; msgs=0; models=@{} } }
    $dst = $agyDays[$day]
    $dst.total += [int64]$sv.total; $dst.in += [int64]$sv.in; $dst.out += [int64]$sv.out; $dst.cr += [int64]$sv.cr; $dst.cw += [int64]$sv.cw; $dst.msgs += [int64]$sv.msgs
    if ($sv.models) {
      $miter = if ($sv.models -is [hashtable]) { $sv.models.GetEnumerator() } else { $sv.models.PSObject.Properties }
      foreach ($me in $miter) {
        $mn = if ($sv.models -is [hashtable]) { $me.Key } else { $me.Name }
        $mv = $me.Value
        if (-not $dst.models.ContainsKey($mn)) { $dst.models[$mn] = @{ total=0; in=0; out=0; cr=0; cw=0; rz=0 } }
        $dmv = $dst.models[$mn]
        $dmv.total += [int64]$mv.total; $dmv.in += [int64]$mv.in; $dmv.out += [int64]$mv.out; $dmv.cr += [int64]$mv.cr; $dmv.cw += [int64]$mv.cw
      }
    }
  }
}

$wslRunning = [bool](Get-Process -Name 'vmmemWSL' -ErrorAction SilentlyContinue)
@{ agyFiles = $agyFiles.Count; parsed = $parsed; days = $agyDays; codexDbGzB64 = $codexGzB64; wslRunning = $wslRunning } | ConvertTo-Json -Depth 8 -Compress
`;

function parseCodexStateSqliteBuffer(buf) {
  const days = {};
  if (!buf || !buf.length) return days;
  const tmpFile = path.join(os.tmpdir(), `ricksi-win11-codex-${process.pid}-${Date.now()}.sqlite`);
  try {
    fs.writeFileSync(tmpFile, buf, { mode: 0o600 });
    const out = execFileSync(
      'sqlite3',
      [
        `file:${tmpFile}?mode=ro&immutable=1`,
        '-noheader',
        '-separator',
        '\t',
        `SELECT date(created_at, 'unixepoch', 'localtime') d, COALESCE(NULLIF(model,''), 'codex-unknown'), SUM(COALESCE(tokens_used, 0))
         FROM threads
         WHERE tokens_used > 0
         GROUP BY d, COALESCE(NULLIF(model,''), 'codex-unknown');`,
      ],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
    );
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [day, model, totStr] = line.split('\t');
      const total = Number(totStr) || 0;
      if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || total <= 0) continue;
      const slot = (days[day] ??= { total: 0, in: 0, out: 0, cw: 0, cr: 0, rz: 0, msgs: 0, models: {} });
      slot.total += total;
      slot.in += total;
      const m = (slot.models[model] ??= { total: 0, in: 0, out: 0, cw: 0, cr: 0, rz: 0 });
      m.total += total;
      m.in += total;
    }
  } catch (e) {
    console.warn(`[usage] 解析 Win11 Codex SQLite 失败（跳过）：${e.message.split('\n')[0]}`);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
  return days;
}

function isHubCovered(nodeKey, hubDeviceKeys = []) {
  const keys = hubDeviceKeys.map((k) => String(k).toLowerCase());
  if (nodeKey === 'win11' || nodeKey === 'win11-wsl') {
    return keys.some((k) => /win11|windows|desktop-/.test(k));
  }
  if (nodeKey === 'mbp') {
    return keys.some((k) => /mbp|macbook-pro/.test(k));
  }
  return false;
}

function isWin11GamingActive(fleetBin) {
  // 快速查本地状态文件（若存在），不阻塞等待离线 win11-wsl
  const candidates = [
    path.join(os.homedir(), '.augusto', 'fleet_state.json'),
    path.join(os.homedir(), 'Documents', '50PersonalProjects', 'augusto-v2', 'data', 'fleet_state.json'),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const st = fs.statSync(p);
      // 仅相信 10 分钟内的缓存态
      if (Date.now() - st.mtimeMs > 600_000) continue;
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (data?.gaming?.active === true) return true;
    } catch { /* ignore */ }
  }
  return false;
}

function probePosixNode(fleetBin, nodeName, timeoutSec = 8) {
  const b64 = Buffer.from(POSIX_REMOTE_PY, 'utf8').toString('base64');
  const cmd = `python3 -c "import base64; exec(base64.b64decode('${b64}').decode())"`;
  try {
    const out = execFileSync(fleetBin, ['exec', nodeName, '--timeout', String(timeoutSec), cmd], {
      encoding: 'utf8',
      timeout: (timeoutSec + 4) * 1000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const jsonLine = out.split('\n').reverse().find((l) => l.trim().startsWith('{'));
    if (!jsonLine) return { ok: false, reason: 'empty_output', days: {} };
    const parsed = JSON.parse(jsonLine);
    return {
      ok: true,
      files: parsed.files || 0,
      parsed: parsed.parsed || 0,
      days: parsed.days || {},
    };
  } catch (e) {
    return { ok: false, reason: 'offline_or_timeout', message: e.message.split('\n')[0], days: {} };
  }
}

function probeWin11Node(fleetBin, timeoutSec = 10) {
  try {
    const out = execFileSync(fleetBin, ['exec', 'win11', '--timeout', String(timeoutSec), WIN11_REMOTE_PS], {
      encoding: 'utf8',
      timeout: (timeoutSec + 4) * 1000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const jsonLine = out.split('\n').reverse().find((l) => l.trim().startsWith('{'));
    if (!jsonLine) return { ok: false, reason: 'empty_output', days: {} };
    const parsed = JSON.parse(jsonLine);
    let codexDays = {};
    if (parsed.codexDbGzB64) {
      const gz = Buffer.from(parsed.codexDbGzB64, 'base64');
      codexDays = parseCodexStateSqliteBuffer(zlib.gunzipSync(gz));
    }
    const merged = mergeDayMaps(parsed.days || {}, codexDays);
    // 保留 agy 的消息数
    for (const [d, slot] of Object.entries(parsed.days || {})) {
      if (slot?.msgs && merged[d]) merged[d].msgs = (merged[d].msgs || 0) + Number(slot.msgs);
    }
    return {
      ok: true,
      files: parsed.agyFiles || 0,
      parsed: parsed.parsed || 0,
      wslRunning: Boolean(parsed.wslRunning),
      days: merged,
    };
  } catch (e) {
    return { ok: false, reason: 'offline_or_timeout', message: e.message.split('\n')[0], days: {} };
  }
}

export function scanFleetUsage(cfg = {}, { hubDeviceKeys = [] } = {}) {
  const fleetBin = cfg.fleetBin;
  const result = {
    win11: { ok: false, skipped: true, reason: 'disabled', days: {} },
    mbp: { ok: false, skipped: true, reason: 'disabled', days: {} },
  };
  if (process.env.SKIP_FLEET_USAGE === '1' || !fleetBin || !fs.existsSync(fleetBin)) {
    return result;
  }

  const timeoutSec = Number(cfg.timeoutSec) || 8;

  // Win11（原生 + WSL，若已接入 Token Monitor Hub 或正在打游戏则跳过）
  if (isHubCovered('win11', hubDeviceKeys)) {
    result.win11 = { ok: true, skipped: true, reason: 'covered_by_hub', days: {} };
  } else if (isWin11GamingActive(fleetBin)) {
    result.win11 = { ok: false, skipped: true, reason: 'gaming_guard', days: {} };
  } else {
    const winNative = probeWin11Node(fleetBin, Math.max(timeoutSec, 10));
    // 仅当 Win11 在线且 vmmemWSL 正在运行时才探测 win11-wsl，避免每次干等离线虚拟机超时
    const shouldProbeWsl = Boolean(cfg.probeWsl && winNative.ok && winNative.wslRunning);
    const winWsl = shouldProbeWsl ? probePosixNode(fleetBin, 'win11-wsl', Math.min(timeoutSec, 6)) : { ok: false, days: {} };
    const mergedWin = mergeDayMaps(winNative.days, winWsl.days);
    result.win11 = {
      ok: winNative.ok || winWsl.ok,
      skipped: false,
      nativeOk: winNative.ok,
      wslOk: winWsl.ok,
      days: mergedWin,
    };
  }

  // MBP（轻量 POSIX 增量探针；若已接入 Token Monitor Hub 则跳过）
  if (isHubCovered('mbp', hubDeviceKeys)) {
    result.mbp = { ok: true, skipped: true, reason: 'covered_by_hub', days: {} };
  } else if (cfg.probeMbp !== false) {
    result.mbp = { ...probePosixNode(fleetBin, 'mbp', timeoutSec), skipped: false };
  }

  return result;
}
