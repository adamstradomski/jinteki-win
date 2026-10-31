// Market Research log viewer: reading and summarising run logs. No DOM access; exposes
// globalThis.LogParse so it loads as a classic script (the page also works opened as a file) and in
// Node's tests (market-research/tests/ui/log-viewer.test.mjs).
//
// A run log is JSON lines written by structlog: every line has `event`, `level` and `timestamp`
// (ISO UTC) plus the event's own fields. Lines that are not a JSON object (a `docker logs` copy
// also holds the plain text a command prints) are kept as level "text".
(function(){
  'use strict';

  const LEVELS = ['debug', 'info', 'warning', 'error', 'critical', 'text'];
  const RANK = { debug: 0, text: 1, info: 2, warning: 3, error: 4, critical: 5 };
  // `<day>T<hhmmss>Z-<command>.jsonl`, optionally `.gz`, as `market-research logs pull` names them.
  const NAME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})Z-([a-z0-9-]+)\.jsonl(?:\.gz)?$/;
  const TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/;
  const OWN_KEYS = new Set(['event', 'level', 'timestamp']);

  // The start time (ms since epoch) and command a log's file name gives, or nulls.
  function nameInfo(fileName){
    const base = String(fileName).split(/[\\/]/).pop();
    const m = NAME_RE.exec(base);
    if (!m) return { started: null, command: null };
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const d = new Date(t);
    if (d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || +m[4] > 23 || +m[5] > 59 || +m[6] > 59){
      return { started: null, command: null };
    }
    return { started: t, command: m[7] };
  }

  // ISO time to ms since epoch, or null. Microseconds are cut to milliseconds.
  function parseTime(value){
    if (typeof value !== 'string') return null;
    const m = TS_RE.exec(value);
    if (!m) return null;
    const frac = (m[2] || '').slice(0, 3).padEnd(3, '0');
    const t = Date.parse(`${m[1]}.${frac}${m[3] || 'Z'}`);
    return Number.isFinite(t) ? t : null;
  }

  function toLine(raw, i){
    let obj = null;
    const s = raw.trim();
    if (s.startsWith('{')){
      try { obj = JSON.parse(s); } catch { obj = null; }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)){
      return { i, ts: null, level: 'text', event: '(text)', fields: {}, raw, json: false };
    }
    const level = typeof obj.level === 'string' && Object.hasOwn(RANK, obj.level.toLowerCase()) ? obj.level.toLowerCase() : 'info';
    const event = typeof obj.event === 'string' ? obj.event : (obj.event == null ? '(no event)' : JSON.stringify(obj.event));
    const fields = {};
    for (const k of Object.keys(obj)) if (!OWN_KEYS.has(k)) fields[k] = obj[k];
    return { i, ts: parseTime(obj.timestamp), level, event, fields, raw, json: true };
  }

  // One run from a log's text. `fileName` may carry the start time and command.
  function parseText(text, fileName = ''){
    const body = String(text).replace(/^﻿/, '');
    const lines = [];
    let n = 0;
    for (const raw of body.split(/\r?\n/)){
      n += 1;
      if (raw.trim() === '') continue;
      lines.push(toLine(raw, n));
    }
    const info = nameInfo(fileName);
    const summaryLine = findLast(lines, (l) => l.event === 'run_summary');
    const command = info.command || (summaryLine && typeof summaryLine.fields.command === 'string' ? summaryLine.fields.command : null);
    const first = firstTime(lines);
    return {
      name: String(fileName).split(/[\\/]/).pop() || 'log',
      path: String(fileName),
      command: command || 'unknown',
      started: info.started != null ? info.started : first,
      lines,
    };
  }

  function findLast(arr, pred){
    for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return arr[i];
    return null;
  }

  function firstTime(lines){
    for (const l of lines) if (l.ts != null) return l.ts;
    return null;
  }

  function lastTime(lines){
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i].ts != null) return lines[i].ts;
    return null;
  }

  // Everything the run view shows above the log lines.
  function summarize(run){
    const lines = run.lines;
    const levels = Object.fromEntries(LEVELS.map((l) => [l, 0]));
    const events = new Map();
    const hosts = new Map();
    for (const l of lines){
      levels[l.level] += 1;
      let e = events.get(l.event);
      if (!e){ e = { event: l.event, count: 0, level: l.level, first: l.ts, last: l.ts }; events.set(l.event, e); }
      e.count += 1;
      if (RANK[l.level] > RANK[e.level]) e.level = l.level;
      if (l.ts != null){
        if (e.first == null || l.ts < e.first) e.first = l.ts;
        if (e.last == null || l.ts > e.last) e.last = l.ts;
      }
      const g = l.fields.host_group;
      if (typeof g === 'string' && RANK[l.level] >= RANK.warning){
        let h = hosts.get(g);
        if (!h){ h = { host: g, warnings: 0, errors: 0, statuses: {} }; hosts.set(g, h); }
        if (RANK[l.level] >= RANK.error) h.errors += 1; else h.warnings += 1;
        if (l.fields.status != null) h.statuses[l.fields.status] = (h.statuses[l.fields.status] || 0) + 1;
      }
    }
    const first = firstTime(lines);
    const last = lastTime(lines);
    const summaryLine = findLast(lines, (l) => l.event === 'run_summary');
    const runLog = lines.find((l) => l.event === 'run_log');
    const summary = summaryLine ? summaryLine.fields : null;
    const exitCode = summary && Number.isInteger(summary.exit_code) ? summary.exit_code : null;
    return {
      first, last,
      durationMs: first != null && last != null ? last - first : null,
      levels,
      events: [...events.values()].sort((a, b) => b.count - a.count || a.event.localeCompare(b.event)),
      hosts: [...hosts.values()].sort((a, b) => a.host.localeCompare(b.host)),
      summary,
      runLogKey: runLog && typeof runLog.fields.key === 'string' ? runLog.fields.key : null,
      exitCode,
      // A run with no run_summary crashed or is still going (a backfill uploads after every phase).
      finished: summaryLine != null,
      gaps: gaps(lines, 5),
      phases: lines.filter((l) => l.event === 'backfill_phase')
        .map((l) => ({ phase: l.fields.phase, since: l.fields.since, ts: l.ts, i: l.i })),
    };
  }

  // The `n` longest pauses between two timed lines, longest first: where a slow run spent its time.
  function gaps(lines, n){
    const out = [];
    let prev = null;
    for (const l of lines){
      if (l.ts == null) continue;
      if (prev) out.push({ ms: l.ts - prev.ts, before: prev, after: l });
      prev = l;
    }
    return out.sort((a, b) => b.ms - a.ms || a.after.i - b.after.i).slice(0, n).filter((g) => g.ms > 0);
  }

  // Counts per level in `count` equal time slices from `from` to `to` (lines without a time skipped).
  function buckets(lines, from, to, count){
    const out = [];
    const span = Math.max(1, to - from);
    for (let k = 0; k < count; k++){
      out.push({ from: from + span * k / count, to: from + span * (k + 1) / count, total: 0, levels: {} });
    }
    for (const l of lines){
      if (l.ts == null || l.ts < from || l.ts > to) continue;
      const k = Math.min(count - 1, Math.floor((l.ts - from) / span * count));
      const b = out[k];
      b.total += 1;
      b.levels[l.level] = (b.levels[l.level] || 0) + 1;
    }
    return out;
  }

  // A search: words must all appear in the line (case-insensitive); `key=value` must appear in that
  // field's value; `-word` must not appear. Quotes keep spaces in one term.
  function parseQuery(q){
    const terms = [];
    const re = /(-?)(?:([A-Za-z_][\w.]*)=)?(?:"([^"]*)"|(\S+))/g;
    let m;
    while ((m = re.exec(String(q || ''))) !== null){
      const value = (m[3] != null ? m[3] : m[4]).toLowerCase();
      if (value === '' && !m[2]) continue;
      terms.push({ negate: m[1] === '-', key: m[2] || null, value });
    }
    return terms;
  }

  function fieldValue(fields, key){
    let v = fields;
    for (const part of key.split('.')){
      if (v == null || typeof v !== 'object' || !(part in v)) return undefined;
      v = v[part];
    }
    return v;
  }

  function show(v){
    return typeof v === 'string' ? v : JSON.stringify(v);
  }

  // Whether a line passes the filter: { levels: Set|null, events: Set|null, terms, from, to }.
  function matches(line, f){
    if (f.levels && !f.levels.has(line.level)) return false;
    if (f.events && f.events.size && !f.events.has(line.event)) return false;
    if (f.from != null && (line.ts == null || line.ts < f.from)) return false;
    if (f.to != null && (line.ts == null || line.ts > f.to)) return false;
    for (const t of f.terms || []){
      let hit;
      if (t.key){
        const v = t.key === 'event' ? line.event : t.key === 'level' ? line.level : fieldValue(line.fields, t.key);
        hit = v !== undefined && show(v).toLowerCase().includes(t.value);
      } else {
        hit = line.raw.toLowerCase().includes(t.value);
      }
      if (hit === t.negate) return false;
    }
    return true;
  }

  // The event's fields as one short `key=value …` line for the log table.
  function fieldText(fields, max = 400){
    let s = '';
    for (const k of Object.keys(fields)){
      const v = fields[k];
      s += (s ? '  ' : '') + k + '=' + show(v);
      if (s.length > max) return s.slice(0, max - 1) + '…';
    }
    return s;
  }

  function fmtDuration(ms){
    if (ms == null || !Number.isFinite(ms)) return '–';
    if (ms < 0) return '-' + fmtDuration(-ms);
    if (ms < 1000) return `${Math.round(ms)} ms`;
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(1)} s`;
    const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = Math.floor(s % 60);
    return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min ${String(sec).padStart(2, '0')} s`;
  }

  // UTC time as `YYYY-MM-DD HH:MM:SS`, or `HH:MM:SS.mmm` with `short`.
  function fmtTime(ms, short = false){
    if (ms == null) return '';
    const iso = new Date(ms).toISOString();
    return short ? iso.slice(11, 23) : iso.slice(0, 19).replace('T', ' ');
  }

  globalThis.LogParse = {
    LEVELS, RANK, nameInfo, parseTime, parseText, summarize, gaps, buckets, parseQuery, matches,
    fieldText, fmtDuration, fmtTime,
  };
})();
