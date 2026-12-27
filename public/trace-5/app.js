// Trace 5 page: loads the texts and the data, draws the game and wires the controls.
// Rules are in game.js, languages in i18n.js, the page's texts in content/; the players and their
// facts come from R2 (data.js).

import { checkData, dataBase, fetchJson } from './data.js';
import { LANGUAGES, isLanguage, pickLanguage, translator } from './i18n.js';
import {
  FACTS, createRoster, guess, isGame, isOver, newGame, nextPlayer, resultGroups, shareText, skip, total,
} from './game.js';

const GAME_KEY = 'jw-trace5';
const LANGUAGE_KEY = 'jw-lang';
const $ = (id) => document.getElementById(id);

const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private mode: play without saving */ } };

let data; // players.json
let roster;
let game;
let facts; // facts.<language>.json
let t;
let message = null; // { key, params, bad }: kept as a key so that it follows the language
let copyKey = 'copy';
let retry;

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

const save = () => write(GAME_KEY, JSON.stringify(game));

// ---------- Language ----------

const uiCache = new Map();
async function loadUi(code, fresh) {
  if (!uiCache.has(code)) uiCache.set(code, await fetchJson(new URL(`content/ui.${code}.json`, import.meta.url).href, { fresh }));
  return uiCache.get(code);
}

const factsCache = new Map();
async function loadFacts(code, fresh) {
  if (factsCache.has(code)) return factsCache.get(code);
  const base = dataBase(location.hostname, import.meta.url);
  const [players, newFacts] = await Promise.all([
    data ?? fetchJson(`${base}players.json`, { fresh }),
    fetchJson(`${base}facts.${code}.json`, { fresh }),
  ]);
  checkData(data ?? players, newFacts);
  data ??= players;
  factsCache.set(code, newFacts);
  return newFacts;
}

function applyTexts(code, ui) {
  t = translator(ui, code);
  document.documentElement.lang = code;
  document.querySelector('meta[name="description"]').content = t('description');
  for (const n of document.querySelectorAll('[data-i18n]')) n.textContent = t(n.dataset.i18n);
  $('guess').placeholder = t('guessPlaceholder');
  $('names').setAttribute('aria-label', t('namesLabel'));
  $('language-switcher').setAttribute('aria-label', t('languageLabel'));
  for (const b of $('language-switcher').children) b.setAttribute('aria-pressed', String(b.lang === code));
}

function rememberLanguage(code) {
  write(LANGUAGE_KEY, code);
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) {
    url.searchParams.set('lang', code);
    history.replaceState(null, '', url);
  }
}

// Shows the page in this language, starting or resuming the game the first time. If something can't
// be loaded, a game on screen stays as it was, and "Try again" repeats the call.
let wanted = 0;
async function openLanguage(code, { chosen = false, fresh = false } = {}) {
  const request = ++wanted;
  retry = () => openLanguage(code, { chosen, fresh: true });
  $('retry').disabled = true;
  try {
    const ui = await loadUi(code, fresh);
    if (request !== wanted) return; // another language was clicked meanwhile
    if (!game) applyTexts(code, ui); // so that a failure below is reported in this language
    const newFacts = await loadFacts(code, fresh);
    if (request !== wanted) return;
    if (!game) {
      roster = createRoster(data);
      game = savedGame() ?? newGame(roster.nicks);
      wireControls();
    }
    facts = newFacts;
    applyTexts(code, ui);
    const updated = new Intl.DateTimeFormat(code, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(data.updated));
    $('version').textContent = t('footerVersion', { version: data.version, date: updated });
    if (chosen) rememberLanguage(code);
    $('load-error').hidden = true;
    draw();
    $('game').hidden = false;
  } catch (error) {
    if (request !== wanted) return;
    console.error(error);
    $('load-error').hidden = false;
  } finally {
    if (request === wanted) $('retry').disabled = false;
  }
}

function mountLanguageSwitcher() {
  const box = $('language-switcher');
  box.classList.add('theme-switcher'); // the design system's segmented control
  box.setAttribute('role', 'group');
  for (const l of LANGUAGES) {
    const b = el('button', '', l.label);
    b.type = 'button';
    b.lang = l.code;
    b.title = l.name;
    b.addEventListener('click', () => openLanguage(l.code, { chosen: true }));
    box.append(b);
  }
}

// ---------- Drawing ----------

function drawFacts(flipFrom) {
  const open = game.done !== null;
  const items = facts[game.queue[game.index]].map((text, i) => {
    const known = i < game.known;
    const up = known || open;
    const li = el('li', up ? 'up' : 'down');
    if (up && !known) li.classList.add('free');
    if (!open && i === game.known - 1) li.classList.add('now');
    if (up && flipFrom !== null && i >= flipFrom) li.classList.add('flip');
    const points = el('span', 't5-points', String(FACTS - i));
    points.append(el('small', '', t('pointsShort')));
    const body = el('p', '', up ? text : undefined);
    if (!up) {
      const hidden = el('span');
      hidden.setAttribute('role', 'img');
      hidden.setAttribute('aria-label', t('factHidden'));
      body.append(hidden);
    }
    li.append(points, body);
    return li;
  });
  $('facts').replaceChildren(...items);
}

function drawNames() {
  const text = $('guess').value;
  const picked = roster.exact(text);
  $('names').replaceChildren(...(picked ? roster.names : roster.matching(text)).map((nick) => {
    const b = el('button', 'btn chip', nick);
    b.type = 'button';
    b.dataset.nick = nick;
    b.setAttribute('aria-pressed', String(nick === picked));
    b.disabled = game.wrong.includes(nick);
    return b;
  }));
}

function drawMessage() {
  $('message').textContent = message ? t(message.key, message.params) : '';
  $('message').classList.toggle('bad', Boolean(message?.bad));
}

function resultRow({ name, points, decoy }) {
  const li = el('li', decoy ? 'decoy' : '');
  li.append(el('b', '', name));
  if (decoy) {
    li.append(el('span', 't5-got', t('decoy')));
    return li;
  }
  const pips = el('span', 't5-pips');
  pips.setAttribute('aria-hidden', 'true'); // the text next to it says the same
  for (let k = 1; k <= FACTS; k++) pips.append(el('i', k <= points ? 'on' : ''));
  li.append(pips, el('span', 't5-got', t('points', { n: points })));
  return li;
}

function drawResult() {
  const max = game.queue.length * FACTS;
  $('result-total').textContent = `${total(game)} / ${max}`;
  $('result-summary').textContent = t('resultSummary', {
    hits: game.points.filter(Boolean).length,
    total: game.queue.length,
    first: game.points.filter((p) => p === FACTS).length,
  });
  $('copy').textContent = t(copyKey);
  $('result-eras').replaceChildren(...resultGroups(game, roster).map(({ id, points, max, rows }) => {
    const group = el('section', 't5-era');
    if (id) {
      const head = el('div', 't5-era-head');
      const track = el('div', 'meter-track');
      const fill = el('div', 'meter-fill');
      fill.style.width = `${max ? (points / max) * 100 : 0}%`;
      track.append(fill);
      head.append(el('h3', '', t(`era_${id}`)), el('span', 't5-years', t(`years_${id}`)), el('span', 't5-got', `${points} / ${max}`), track);
      group.append(head);
    }
    const list = el('ul', 't5-results');
    list.append(...rows.filter((r) => r.decoy || r.points !== null).map(resultRow));
    group.append(list);
    return group;
  }));
}

// flipFrom: index of the first fact to animate, or null for none.
function draw(flipFrom = null) {
  const over = isOver(game);
  $('play').hidden = over;
  $('result').hidden = !over;
  $('score').textContent = String(total(game));
  $('position').textContent = `${Math.min(game.index + 1, game.queue.length)}/${game.queue.length}`;
  $('progress').style.width = `${(game.points.length / game.queue.length) * 100}%`;
  if (over) return drawResult();

  const open = game.done !== null;
  drawFacts(flipFrom);
  drawMessage();
  $('ask').hidden = open;
  $('answer').hidden = !open;
  $('skip').textContent = t(game.known < FACTS ? 'skipFact' : 'skipAnswer');
  if (open) {
    $('nick').textContent = game.queue[game.index];
    $('verdict').textContent = game.done
      ? t('verdictHit', { points: t('points', { n: game.done }) })
      : t('verdictMiss');
    $('next').textContent = t(game.index + 1 < game.queue.length ? 'nextPlayer' : 'showResult');
  } else {
    drawNames();
  }
}

// ---------- Playing ----------

function say(key, params, bad = false) {
  message = key ? { key, params, bad } : null;
  drawMessage();
}

// Redraws after a guess or a skip that changed the game.
function afterMove(knownBefore, key, params, bad) {
  $('guess').value = '';
  const open = game.done !== null;
  message = open ? null : { key, params, bad };
  save();
  draw(knownBefore);
  if (open) {
    $('next').focus({ preventScroll: true });
    $('answer').scrollIntoView({ block: 'nearest' });
  } else {
    // On a phone the message is below the facts: show both, or just the new fact if they don't fit.
    $('message').scrollIntoView({ block: 'nearest' });
    $('facts').children[game.known - 1].scrollIntoView({ block: 'nearest' });
  }
}

function submitGuess(event) {
  event.preventDefault();
  const knownBefore = game.known;
  const { result, nick } = guess(game, roster, $('guess').value);
  if (result === 'empty') return say('msgEmpty');
  if (result === 'several') return say('msgSeveral');
  if (result === 'unknown') return say('msgUnknown');
  if (result === 'repeated') return say('msgRepeated', { nick });
  $('guess').blur();
  afterMove(knownBefore, 'msgWrong', { nick }, true);
}

function wireControls() {
  $('ask').addEventListener('submit', submitGuess);
  $('skip').addEventListener('click', () => {
    const knownBefore = game.known;
    skip(game);
    afterMove(knownBefore, 'msgSkipped');
  });
  $('guess').addEventListener('input', () => { say(null); drawNames(); });
  $('names').addEventListener('click', (event) => {
    const picked = event.target.closest('button');
    if (!picked) return;
    $('guess').value = picked.dataset.nick;
    say(null);
    // Not redrawn: that would scroll the list back to the top and drop the focus.
    for (const b of $('names').children) b.setAttribute('aria-pressed', String(b === picked));
  });
  $('next').addEventListener('click', () => {
    nextPlayer(game);
    copyKey = 'copy';
    save();
    draw(0);
    scrollTo({ top: 0 });
  });
  $('new-game').addEventListener('click', () => {
    game = newGame(roster.nicks);
    $('guess').value = '';
    message = null;
    copyKey = 'copy';
    save();
    draw();
    scrollTo({ top: 0 });
  });
  $('copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(shareText(game, roster, (id) => t(`era_${id}`)));
      copyKey = 'copied';
    } catch {
      copyKey = 'copyBlocked';
    }
    $('copy').textContent = t(copyKey);
  });
}

// ---------- Start ----------

function savedGame() {
  try {
    const saved = JSON.parse(read(GAME_KEY));
    return isGame(saved, roster.nicks) ? saved : null;
  } catch {
    return null;
  }
}

const savedLanguage = read(LANGUAGE_KEY);
mountLanguageSwitcher();
$('retry').addEventListener('click', () => retry());
openLanguage(pickLanguage({
  search: location.search,
  saved: isLanguage(savedLanguage) ? savedLanguage : null,
  preferred: navigator.languages ?? [],
}));
