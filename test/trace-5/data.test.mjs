// Trace 5 data source and data checks, with made-up players.   node --test test/trace-5/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_BASE, checkData, dataBase, fetchJson } from '../../public/trace-5/data.js';
import { dataProblems } from '../../scripts/check-trace5-data.mjs';
import { en, pl, players } from './made-up-data.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/check-trace5-data.mjs', import.meta.url));
const changed = (value, change) => { const copy = structuredClone(value); change(copy); return copy; };

test('data comes from R2, and only on this computer from the local folder', () => {
  for (const host of ['jinteki.win', 'test.example.workers.dev', 'localhost.example.com']) {
    assert.equal(dataBase(host, `https://${host}/trace-5/app.js`), DATA_BASE);
  }
  assert.equal(dataBase('localhost', 'http://localhost:3000/trace-5/app.js'), 'http://localhost:3000/trace-5/data/');
  assert.equal(dataBase('127.0.0.1', 'http://127.0.0.1/trace-5/app.js'), 'http://127.0.0.1/trace-5/data/');
});

test('fetchJson: returns the data, and fails on an HTTP error, a network error and text that is not JSON', async () => {
  const reply = (body, status = 200) => async () => new Response(body, { status });
  assert.deepEqual(await fetchJson('x', { fetch: reply('{"a":1}') }), { a: 1 });
  await assert.rejects(fetchJson('x', { fetch: reply('no', 404) }), /HTTP 404/);
  await assert.rejects(fetchJson('x', { fetch: reply('<html>') }), SyntaxError);
  await assert.rejects(fetchJson('x', { fetch: async () => { throw new TypeError('offline'); } }), /offline/);
});

test('fetchJson: a retry skips the browser cache, and every request has a time limit', async () => {
  const seen = [];
  const fetch = async (url, options) => { seen.push(options); return new Response('{}'); };
  await fetchJson('x', { fetch });
  await fetchJson('x', { fetch, fresh: true });
  assert.deepEqual(seen.map((o) => o.cache), ['default', 'reload']);
  assert.ok(seen.every((o) => o.signal instanceof AbortSignal));
});

test('checkData accepts complete data and refuses anything the page could not play with', () => {
  checkData(players, pl);
  checkData(players, en);
  checkData(changed(players, (p) => { delete p.players[0].era; }), pl); // data from before eras
  for (const bad of [null, {}, { ...players, players: [] }, { ...players, decoys: undefined }, { ...players, updated: 'soon' },
    { ...players, version: undefined }, changed(players, (p) => { delete p.players[0].aliases; }), changed(players, (p) => { p.players[0].era = 'x'; })]) {
    assert.throws(() => checkData(bad, pl), /players\.json/);
  }
  for (const bad of [null, {}, changed(pl, (f) => { f.mop.pop(); }), changed(pl, (f) => { f.mop[2] = ''; }), changed(pl, (f) => { delete f.mop; })]) {
    assert.throws(() => checkData(players, bad), /facts/);
  }
});

test('dataProblems: finds translation slips, repeated names and facts naming the player', () => {
  assert.deepEqual(dataProblems(players, { en, pl }), []);
  const problem = (p, facts, pattern) => assert.match(dataProblems(p, facts).join('\n'), pattern);
  problem(players, { en: changed(en, (f) => { f.mop[3] = 'Sleeps until 12.'; }), pl }, /en: mop, fact 4 has other numbers/);
  problem(players, { en: changed(en, (f) => { f.mop[2] = 'Mop likes soup.'; }), pl }, /en: mop, fact 3 names the player/);
  problem(players, { en: { ...en, ghost: en.mop }, pl }, /"ghost" is not in players\.json/);
  problem(changed(players, (p) => { p.decoys.push('M.O.P.'); }), { en, pl }, /"M\.O\.P\." is empty or repeated/);
  problem(changed(players, (p) => { delete p.players[1].era; }), { en, pl }, /mop has no era/);
  problem(players, { en: {}, pl }, /^en: facts/);
});

test('check-trace5-data.mjs: exit codes for good, bad and missing data', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  assert.equal(run().status, 2);
  assert.equal(run(dir).status, 1);
  write('players.json', players);
  write('facts.en.json', en);
  write('facts.pl.json', pl);
  const good = run(dir);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /OK: 3 players/);
  write('facts.en.json', {});
  assert.equal(run(dir).status, 1);
});
