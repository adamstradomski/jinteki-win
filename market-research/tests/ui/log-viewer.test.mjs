// Unit tests for the log viewer's DOM-free module (market-research/log-viewer/parse.js).
// Run: node --test market-research/tests/ui/
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadClassicScript, plain } from '../../../test/trace/load-parser.mjs';

const PARSE = new URL('../../log-viewer/parse.js', import.meta.url);
const touched = [];
const P = loadClassicScript(PARSE, touched).LogParse;

const line = (o) => JSON.stringify({ level: 'info', timestamp: '2026-09-27T04:00:00.000000Z', ...o });
const at = (sec) => `2026-09-27T04:00:${String(sec).padStart(2, '0')}.000000Z`;

test('parse.js touches no browser global', () => {
  P.summarize(P.parseText(line({ event: 'x' }), 'a.jsonl'));
  assert.deepEqual(touched, []);
});

test('every level has a rank and every rank is a level', () => {
  assert.deepEqual([...P.LEVELS].sort(), Object.keys(P.RANK).sort());
});

// ---------- file names ----------

test('a pulled log name gives the start time and command', () => {
  assert.deepEqual(plain(P.nameInfo('data/logs/2026-09-27/2026-09-27T040506Z-run-all.jsonl')),
    { started: Date.UTC(2026, 8, 27, 4, 5, 6), command: 'run-all' });
});

test('a gzipped name and a Windows path work too', () => {
  assert.equal(P.nameInfo('C:\\logs\\2026-09-27T040506Z-backfill-plan.jsonl.gz').command, 'backfill-plan');
});

for (const [why, name] of [
  ['trailing newline', '2026-09-27T040506Z-run-all.jsonl\n'],
  ['non-ASCII digit', '2026-09-27T04٠506Z-run-all.jsonl'],
  ['impossible date', '2026-02-30T040506Z-run-all.jsonl'],
  ['hour 24', '2026-09-27T240000Z-run-all.jsonl'],
  ['minute 60', '2026-09-27T046000Z-run-all.jsonl'],
  ['other name', 'backfill.log'],
]){
  test(`a name with ${why} gives nothing`, () => {
    assert.deepEqual(plain(P.nameInfo(name)), { started: null, command: null });
  });
}

// ---------- times ----------

test('structlog times keep milliseconds and drop microseconds', () => {
  assert.equal(P.parseTime('2026-09-27T04:00:00.123987Z'), Date.UTC(2026, 8, 27, 4, 0, 0, 123));
});

test('a time without a zone is UTC; an offset is applied', () => {
  assert.equal(P.parseTime('2026-09-27T04:00:00'), Date.UTC(2026, 8, 27, 4));
  assert.equal(P.parseTime('2026-09-27T06:00:00+02:00'), Date.UTC(2026, 8, 27, 4));
});

for (const bad of ['', 'yesterday', '2026-09-27', '2026-09-27T04:00:00Z\n', 12, null, undefined]){
  test(`time ${JSON.stringify(bad)} is null`, () => assert.equal(P.parseTime(bad), null));
}

test('an impossible date is null', () => {
  assert.equal(P.parseTime('2026-13-01T00:00:00Z'), null);
});

// ---------- lines ----------

test('CRLF, a BOM and blank lines are handled, line numbers stay those of the file', () => {
  const run = P.parseText('\uFEFF' + line({ event: 'a' }) + '\r\n\r\n' + line({ event: 'b' }) + '\r\n', 'x.jsonl');
  assert.deepEqual(plain(run.lines.map((l) => [l.i, l.event])), [[1, 'a'], [3, 'b']]);
});

for (const [why, raw] of [
  ['plain text', 'Phase 1: 120 requests'],
  ['a JSON array', '[1, 2]'],
  ['a JSON number', '42'],
  ['truncated JSON', '{"event": "a", "lev'],
  ['JSON null', 'null'],
]){
  test(`${why} is kept as a text line on its own`, () => {
    const run = P.parseText([line({ event: 'before' }), raw, line({ event: 'after' })].join('\n'));
    assert.deepEqual(plain(run.lines.map((l) => l.level)), ['info', 'text', 'info']);
    assert.equal(run.lines[1].raw, raw);
  });
}

test('levels are lower-cased; unknown or inherited names become info', () => {
  const run = P.parseText([
    line({ event: 'a', level: 'WARNING' }), line({ event: 'b', level: 'loud' }),
    line({ event: 'c', level: 'constructor' }), line({ event: 'd', level: 3 }),
  ].join('\n'));
  assert.deepEqual(plain(run.lines.map((l) => l.level)), ['warning', 'info', 'info', 'info']);
});

test('a line without an event says so; a non-string event is shown as JSON', () => {
  const run = P.parseText([line({}), line({ event: { a: 1 } })].join('\n'));
  assert.deepEqual(plain(run.lines.map((l) => l.event)), ['(no event)', '{"a":1}']);
});

test('fields leave out event, level and timestamp and keep non-ASCII text as it is', () => {
  const [l] = P.parseText(line({ event: 'x', name: 'Café “Worlds” – Ünïcode' })).lines;
  assert.deepEqual(plain(l.fields), { name: 'Café “Worlds” – Ünïcode' });
});

test('without a pulled name the command comes from run_summary and the start from the first line', () => {
  const run = P.parseText([line({ event: 'run_log', timestamp: at(1) }), line({ event: 'run_summary', command: 'compute', timestamp: at(9) })].join('\n'), 'docker.log');
  assert.equal(run.command, 'compute');
  assert.equal(run.started, Date.UTC(2026, 8, 27, 4, 0, 1));
});

test('a log with neither is an unknown command with no start', () => {
  const run = P.parseText('just text', 'notes.txt');
  assert.equal(run.command, 'unknown');
  assert.equal(run.started, null);
});

// ---------- summary ----------

const RUN = [
  line({ event: 'run_log', key: 'logs/2026-09-27/2026-09-27T040000Z-run-all.jsonl.gz', timestamp: at(0) }),
  line({ event: 'backfill_phase', phase: 1, since: '2026-06-01', timestamp: at(1) }),
  line({ event: 'http_retryable_status', level: 'warning', host_group: 'abr', status: 503, timestamp: at(2) }),
  line({ event: 'http_retryable_status', level: 'warning', host_group: 'abr', status: 503, timestamp: at(3) }),
  line({ event: 'circuit_breaker_tripped', level: 'error', host_group: 'abr', timestamp: at(30) }),
  line({ event: 'budget_exhausted', host_group: 'cobra', timestamp: at(31) }),
  line({ event: 'run_summary', command: 'run-all', exit_code: 2, requests: { abr: 5 }, timestamp: at(40) }),
].join('\n');

test('summary counts levels and finds the run summary, exit code and log key', () => {
  const s = P.summarize(P.parseText(RUN, '2026-09-27T040000Z-run-all.jsonl'));
  assert.equal(s.levels.info, 4);
  assert.equal(s.levels.warning, 2);
  assert.equal(s.levels.error, 1);
  assert.equal(s.exitCode, 2);
  assert.equal(s.finished, true);
  assert.equal(s.runLogKey, 'logs/2026-09-27/2026-09-27T040000Z-run-all.jsonl.gz');
  assert.equal(s.durationMs, 40000);
});

test('events are sorted by count and carry their worst level and time span', () => {
  const s = P.summarize(P.parseText(RUN));
  assert.deepEqual(plain(s.events[0]), {
    event: 'http_retryable_status', count: 2, level: 'warning',
    first: Date.UTC(2026, 8, 27, 4, 0, 2), last: Date.UTC(2026, 8, 27, 4, 0, 3),
  });
});

test('hosts count only warnings and errors, with retry statuses', () => {
  const s = P.summarize(P.parseText(RUN));
  assert.deepEqual(plain(s.hosts), [{ host: 'abr', warnings: 2, errors: 1, statuses: { 503: 2 } }]);
});

test('backfill phases are listed with their time', () => {
  const s = P.summarize(P.parseText(RUN));
  assert.deepEqual(plain(s.phases.map((p) => [p.phase, p.i])), [[1, 2]]);
});

test('a log without run_summary is unfinished with no exit code', () => {
  const s = P.summarize(P.parseText(line({ event: 'run_log' })));
  assert.equal(s.finished, false);
  assert.equal(s.exitCode, null);
});

test('a non-integer exit code is unknown', () => {
  const s = P.summarize(P.parseText(line({ event: 'run_summary', exit_code: '0' })));
  assert.equal(s.exitCode, null);
});

test('an empty log has no time span', () => {
  const s = P.summarize(P.parseText(''));
  assert.equal(s.durationMs, null);
  assert.deepEqual(plain(s.gaps), []);
});

// ---------- gaps ----------

test('gaps are the longest pauses first, at most n, untimed lines skipped', () => {
  const run = P.parseText([at(0), at(10), at(11), null, at(31)].map((t, k) =>
    t ? line({ event: `e${k}`, timestamp: t }) : 'text').join('\n'));
  const g = P.gaps(run.lines, 2);
  assert.deepEqual(plain(g.map((x) => [x.ms, x.before.event, x.after.event])), [[20000, 'e2', 'e4'], [10000, 'e0', 'e1']]);
});

test('pauses of zero are not gaps', () => {
  const run = P.parseText([line({ event: 'a' }), line({ event: 'b' })].join('\n'));
  assert.deepEqual(plain(P.gaps(run.lines, 5)), []);
});

// ---------- buckets ----------

test('lines exactly at the window ends land in the first and last bucket; outside ones are left out', () => {
  const t0 = Date.UTC(2026, 8, 27, 4);
  const lines = [
    { ts: t0 - 1, level: 'info' }, { ts: t0, level: 'info' }, { ts: t0 + 5000, level: 'error' },
    { ts: t0 + 10000, level: 'warning' }, { ts: t0 + 10001, level: 'info' }, { ts: null, level: 'text' },
  ];
  const b = P.buckets(lines, t0, t0 + 10000, 4);
  assert.deepEqual(plain(b.map((x) => x.total)), [1, 0, 1, 1]);
  assert.deepEqual(plain(b[3].levels), { warning: 1 });
});

// ---------- search ----------

const L = P.parseText([
  line({ event: 'item_fetch_failed', level: 'warning', key: 'cobra/t/4990', reason: 'HTTP 503', timestamp: at(5) }),
  line({ event: 'published', version: '2026-09-27', files: 12, nested: { host: 'abr' }, timestamp: at(9) }),
  'Café plan: 12 requests',
].join('\n')).lines;
const all = () => ({ levels: null, events: null, terms: [], from: null, to: null });
const hits = (f) => plain(L.filter((l) => P.matches(l, f)).map((l) => l.i));
const q = (s) => hits({ ...all(), terms: P.parseQuery(s) });

test('all words must appear, case-insensitively', () => {
  assert.deepEqual(q('COBRA 503'), [1]);
  assert.deepEqual(q('cobra published'), []);
});

test('key=value looks only in that field', () => {
  assert.deepEqual(q('reason=503'), [1]);
  assert.deepEqual(q('key=503'), []);
});

test('a dotted key looks inside objects; a missing key never matches', () => {
  assert.deepEqual(q('nested.host=abr'), [2]);
  assert.deepEqual(q('nested.port=1'), []);
});

test('event= and level= match the line itself', () => {
  assert.deepEqual(q('event=published'), [2]);
  assert.deepEqual(q('level=warn'), [1]);
});

test('-word leaves out lines with it', () => {
  assert.deepEqual(q('-cobra'), [2, 3]);
});

test('quotes keep spaces in one term', () => {
  assert.deepEqual(q('"HTTP 503"'), [1]);
  assert.deepEqual(q('"503 HTTP"'), []);
});

test('accented text is found as it is written', () => {
  assert.deepEqual(q('café'), [3]);
});

test('an empty query matches everything', () => {
  assert.deepEqual(q('   '), [1, 2, 3]);
  assert.deepEqual(plain(P.parseQuery('""')), []);
});

test('level and event sets filter; an empty event set means every event', () => {
  assert.deepEqual(hits({ ...all(), levels: new Set(['warning']) }), [1]);
  assert.deepEqual(hits({ ...all(), events: new Set(['published']) }), [2]);
  assert.deepEqual(hits({ ...all(), events: new Set() }), [1, 2, 3]);
});

test('a time window includes its ends and leaves out untimed lines', () => {
  const t = (s) => Date.UTC(2026, 8, 27, 4, 0, s);
  assert.deepEqual(hits({ ...all(), from: t(5), to: t(9) }), [1, 2]);
  assert.deepEqual(hits({ ...all(), from: t(6), to: t(9) }), [2]);
  assert.deepEqual(hits({ ...all(), from: t(5), to: t(8) }), [1]);
});

// ---------- formatting ----------

test('fieldText joins fields and cuts at the limit', () => {
  assert.equal(P.fieldText({ a: 1, b: 'x', c: [1] }), 'a=1  b=x  c=[1]');
  assert.equal(P.fieldText({ a: 'x'.repeat(8) }, 10), 'a=xxxxxxxx');
  assert.equal(P.fieldText({ a: 'x'.repeat(9) }, 10), 'a=xxxxxxx…');
});

for (const [ms, text] of [
  [null, '–'], [NaN, '–'], [0, '0 ms'], [999, '999 ms'], [1000, '1.0 s'], [59_940, '59.9 s'],
  [60_000, '1 min 00 s'], [3_599_000, '59 min 59 s'], [3_600_000, '1 h 00 min'], [-1500, '-1.5 s'],
]){
  test(`duration ${ms} is ${text}`, () => assert.equal(P.fmtDuration(ms), text));
}

test('times are UTC, long or short', () => {
  const t = Date.UTC(2026, 8, 27, 4, 5, 6, 7);
  assert.equal(P.fmtTime(t), '2026-09-27 04:05:06');
  assert.equal(P.fmtTime(t, true), '04:05:06.007');
  assert.equal(P.fmtTime(null), '');
});
