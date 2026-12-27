// Trace 5 page: its texts in every language, its CSP, and no data in the repo.   node --test test/trace-5/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LANGUAGES, DEFAULT_LANGUAGE } from '../../public/trace-5/i18n.js';
import { ERAS } from '../../public/trace-5/game.js';
import { DATA_BASE } from '../../public/trace-5/data.js';

const PAGE = new URL('../../public/trace-5/', import.meta.url);
const text = (name) => fs.readFileSync(new URL(name, PAGE), 'utf8');
const ui = (code) => JSON.parse(text(`content/ui.${code}.json`));
const codes = LANGUAGES.map((l) => l.code);
const reference = ui(DEFAULT_LANGUAGE);

const placeholders = (s) => (s.match(/\{\w+\}/g) ?? []).sort();

test('content/ holds the texts of every listed language and nothing else (no players, no facts)', () => {
  assert.ok(codes.includes('en') && codes.includes('pl'));
  assert.deepEqual(fs.readdirSync(new URL('content/', PAGE)).sort(), codes.map((c) => `ui.${c}.json`).sort());
});

for (const code of codes) {
  test(`ui.${code}.json: every text, placeholder and plural form`, () => {
    const own = ui(code);
    assert.deepEqual(Object.keys(own).sort(), Object.keys(reference).sort());
    for (const [key, value] of Object.entries(own)) {
      if (typeof reference[key] === 'string') {
        assert.ok(typeof value === 'string' && value, key);
        assert.deepEqual(placeholders(value), placeholders(reference[key]), key);
      } else {
        const categories = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
        assert.deepEqual(Object.keys(value).sort(), [...categories].sort(), key);
        for (const form of Object.values(value)) assert.deepEqual(placeholders(form), ['{n}'], key);
      }
    }
  });
}

test('index.html: built-in texts match ui.en.json', () => {
  const html = text('index.html');
  const marked = [...html.matchAll(/data-i18n="(\w+)">([^<]*)</g)];
  assert.equal(marked.length, html.split('data-i18n="').length - 1);
  for (const [, key, value] of marked) {
    if (key === 'loadError' || key === 'retry') assert.match(value, / \/ /, `${key} is in both languages until the texts load`);
    else assert.equal(value, reference[key], key);
    assert.ok(key in reference, key);
  }
  assert.ok(html.includes(`<meta name="description" content="${reference.description}">`));
});

test('index.html: the CSP lets the page read its data on R2 and forbids inline code', () => {
  const html = text('index.html');
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  const connect = csp.split(';').map((d) => d.trim().split(/\s+/)).find(([name]) => name === 'connect-src');
  assert.deepEqual(connect.slice(1), ["'self'", DATA_BASE, 'https://cloudflareinsights.com']);
  assert.match(csp, /script-src 'self' https:\/\/static\.cloudflareinsights\.com;/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/);
  assert.doesNotMatch(html, /\s(style|on\w+)=/);
});

test('app.js: every text it asks for exists', () => {
  const source = text('app.js');
  const used = [...source.matchAll(/\b(?:t|say)\('(\w+)'/g), ...source.matchAll(/'(msg\w+)'/g)].map((m) => m[1]);
  assert.ok(used.length > 10);
  for (const id of ERAS) used.push(`era_${id}`, `years_${id}`);
  for (const key of used) assert.ok(key in reference, key);
});
