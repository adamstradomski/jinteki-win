// Checks a folder with the Trace 5 data (players.json and facts.<language>.json) before it is
// uploaded to R2. The data is not in this repo: see "Trace 5" in README.md.
//   node scripts/check-trace5-data.mjs <folder>
// Exit codes: 0 fine, 1 problems found (listed), 2 no folder given.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LANGUAGES } from '../public/trace-5/i18n.js';
import { normalize } from '../public/trace-5/game.js';
import { checkData } from '../public/trace-5/data.js';

const ORIGINAL = 'pl'; // the language the facts are written in; the others are translations

const numbers = (s) => (s.replace(/(\d)[ ,.\u00a0](?=\d{3}\b)/g, '$1').match(/\d+/g) ?? []).sort().join(' ');

// `facts` maps each language code to its facts.<language>.json. Returns a list of problems.
export function dataProblems(players, facts) {
  const problems = [];
  for (const [code, own] of Object.entries(facts)) {
    try {
      checkData(players, own);
    } catch (error) {
      problems.push(`${code}: ${error.message}`);
    }
  }
  if (problems.length) return problems;

  for (const p of players.players) if (!p.era) problems.push(`players.json: ${p.nick} has no era`);
  const nicks = players.players.map((p) => p.nick);
  const seen = new Set();
  for (const name of [...nicks, ...players.players.flatMap((p) => p.aliases), ...players.decoys]) {
    const key = normalize(name);
    if (!key || seen.has(key)) problems.push(`players.json: "${name}" is empty or repeated once normalized`);
    seen.add(key);
  }
  for (const [code, own] of Object.entries(facts)) {
    for (const extra of Object.keys(own).filter((n) => !nicks.includes(n))) problems.push(`${code}: "${extra}" is not in players.json`);
    for (const nick of nicks) {
      own[nick].forEach((fact, i) => {
        const where = `${code}: ${nick}, fact ${i + 1}`;
        if (fact.toLowerCase().split(/[^\p{L}\p{N}_.]+/u).includes(nick.toLowerCase())) problems.push(`${where} names the player`);
        if (numbers(fact) !== numbers(facts[ORIGINAL][nick][i])) problems.push(`${where} has other numbers than "${ORIGINAL}"`);
      });
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const folder = process.argv[2];
  if (!folder) {
    console.error('Usage: node scripts/check-trace5-data.mjs <folder>');
    process.exit(2);
  }
  let problems;
  try {
    const read = (name) => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
    const facts = Object.fromEntries(LANGUAGES.map((l) => [l.code, read(`facts.${l.code}.json`)]));
    const players = read('players.json');
    problems = dataProblems(players, facts);
    if (!problems.length) console.log(`OK: ${players.players.length} players in ${LANGUAGES.map((l) => l.code).join(', ')}`);
  } catch (error) {
    problems = [error.message];
  }
  for (const p of problems) console.error(p);
  process.exitCode = problems.length ? 1 : 0;
}
