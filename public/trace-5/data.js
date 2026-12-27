// Where the Trace 5 data comes from, and whether it can be played. No DOM access, so the tests can
// import it. The data names real players, so it is not in this repo: see "Trace 5" in README.md.

import { ERAS, FACTS } from './game.js';

export const DATA_BASE = 'https://data.jinteki.win/trace-5/';
export const LOCAL_DATA_BASE = 'data/'; // public/trace-5/data/, ignored by Git
export const TIMEOUT_MS = 15000;

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

// Local previews read the local copy; every deployed page reads R2.
export function dataBase(hostname, pageUrl) {
  return LOCAL_HOSTS.includes(hostname) ? new URL(LOCAL_DATA_BASE, pageUrl).href : DATA_BASE;
}

export async function fetchJson(url, { fetch = globalThis.fetch, fresh = false } = {}) {
  const response = await fetch(url, { cache: fresh ? 'reload' : 'default', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

const isText = (s) => typeof s === 'string' && s.trim() !== '';
const isTexts = (a) => Array.isArray(a) && a.every(isText);

// Throws unless the page can play with this players.json and facts.<language>.json.
export function checkData(players, facts) {
  if (!Array.isArray(players?.players) || !players.players.length) throw new Error('players.json: no players');
  if (!isTexts(players.decoys)) throw new Error('players.json: bad decoys');
  if (!isText(players.version)) throw new Error('players.json: no version');
  if (!isText(players.updated) || Number.isNaN(Date.parse(players.updated))) throw new Error('players.json: bad date');
  players.players.forEach((p, i) => {
    if (!isText(p?.nick) || !isTexts(p.aliases)) throw new Error(`players.json: bad player ${i + 1}`);
    // Optional, so that the page still works with data uploaded before eras were added.
    if (p.era !== undefined && !ERAS.includes(p.era)) throw new Error(`players.json: bad era of player ${i + 1}`);
    const own = facts && Object.hasOwn(facts, p.nick) ? facts[p.nick] : null;
    if (!isTexts(own) || own.length !== FACTS) throw new Error(`facts: player ${i + 1} doesn't have ${FACTS} facts`);
  });
}
