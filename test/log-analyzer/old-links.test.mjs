// The Log Analyzer lived at / and then, as Trace, at /trace/. Links to both must keep working.
//   node --test test/log-analyzer/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const PUBLIC = new URL('../../public/', import.meta.url);

test('_redirects sends /trace and everything under it to /log-analyzer/, and leaves /trace-5/ alone', () => {
  const rules = fs.readFileSync(new URL('_redirects', PUBLIC), 'utf8').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/));
  assert.deepEqual(rules, [['/trace', '/log-analyzer/', '301'], ['/trace/*', '/log-analyzer/:splat', '301']]);
  assert.ok(fs.existsSync(new URL('log-analyzer/index.html', PUBLIC)));
  assert.ok(fs.existsSync(new URL('trace-5/index.html', PUBLIC)));
});

test('home.js forwards #log= links on the landing page with the log intact, and nothing else', () => {
  const source = fs.readFileSync(new URL('home.js', PUBLIC), 'utf8');
  const visit = (hash, protocol = 'https:') => {
    let target = null;
    vm.runInNewContext(source, { location: { hash, protocol, replace: (url) => { target = url; } } });
    return target;
  };
  assert.equal(visit('#log=gz.abc-_1'), 'log-analyzer/#log=gz.abc-_1');
  assert.equal(visit('#log=raw.x', 'file:'), 'log-analyzer/index.html#log=raw.x');
  assert.equal(visit(''), null);
  assert.equal(visit('#other'), null);
});
