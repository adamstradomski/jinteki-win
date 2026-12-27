// Trace 5 rules. No DOM access, so the tests can import it.
// The state is plain JSON, saved in localStorage; it holds nicknames, never texts, so changing the
// language doesn't disturb a game: { queue, index, known, wrong, done, points }.

export const FACTS = 5;

// When players joined the scene, oldest first: `era` in players.json is one of these ids. Their names
// and years are era_<id> and years_<id> in content/.
export const ERAS = ['pioneers', 'twilight', 'newwave'];

export const normalize = (s) => s.toLowerCase().replace(/ł/g, 'l').normalize('NFD').replace(/[^a-z0-9]/g, '');

// `data` is players.json.
export function createRoster({ players, decoys }) {
  const nicks = players.map((p) => p.nick);
  const names = [...nicks, ...decoys].sort((a, b) => (normalize(a) < normalize(b) ? -1 : 1));
  const exact = new Map(names.map((n) => [normalize(n), n]));
  for (const p of players) for (const alias of p.aliases) exact.set(normalize(alias), p.nick);
  return {
    nicks,
    names,
    eraOf: new Map(players.map((p) => [p.nick, p.era])),
    // The nickname this text stands for (letter case, accents and punctuation don't matter), or null.
    exact: (text) => exact.get(normalize(text)) ?? null,
    matching: (text) => names.filter((n) => normalize(n).includes(normalize(text))),
  };
}

export function newGame(nicks, random = Math.random) {
  const queue = [...nicks];
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [queue[i], queue[j]] = [queue[j], queue[i]];
  }
  return { queue, index: 0, known: 1, wrong: [], done: null, points: [] };
}

// Whether a saved game can be resumed with the current players.
export function isGame(s, nicks) {
  return Boolean(s) && Array.isArray(s.queue) && s.queue.length > 0 && s.queue.every((n) => nicks.includes(n))
    && Number.isInteger(s.index) && s.index >= 0 && s.index <= s.queue.length
    && Number.isInteger(s.known) && s.known >= 1 && s.known <= FACTS
    && Array.isArray(s.wrong)
    && (s.done === null || Number.isInteger(s.done))
    && Array.isArray(s.points) && s.points.length === s.index + (s.done === null ? 0 : 1)
    && s.points.every((p) => Number.isInteger(p) && p >= 0 && p <= FACTS);
}

export const isOver = (s) => s.index >= s.queue.length;
export const total = (s) => s.points.reduce((a, b) => a + b, 0);

function finish(s, points) {
  s.done = points;
  s.points.push(points);
}

// Reveals the next fact, or ends the round with 0 points when all are already revealed.
export function skip(s) {
  if (s.known === FACTS) finish(s, 0);
  else s.known++;
}

// Returns what happened: 'empty', 'several', 'unknown', 'repeated', 'hit' or 'wrong'.
// Only 'hit' and 'wrong' change the state.
export function guess(s, roster, text) {
  if (!normalize(text)) return { result: 'empty' };
  const matching = roster.matching(text);
  const nick = roster.exact(text) ?? (matching.length === 1 ? matching[0] : null);
  if (!nick) return { result: matching.length ? 'several' : 'unknown' };
  if (s.wrong.includes(nick)) return { result: 'repeated', nick };
  if (nick === s.queue[s.index]) {
    finish(s, FACTS + 1 - s.known);
    return { result: 'hit', nick };
  }
  s.wrong.push(nick);
  skip(s);
  return { result: 'wrong', nick };
}

export function nextPlayer(s) {
  s.index++;
  s.known = 1;
  s.wrong = [];
  s.done = null;
}

// The result per era, [{ id, points, max, rows }], with rows [{ name, points }] in the alphabetical
// order of roster.names, so that players can compare theirs although each game has its own order.
// Decoys are listed in the last era as if missed, with 0 points that don't count towards max, so that
// a result can be shown or read aloud without telling who is in the quiz. `points` is null for a
// player added since the game. When a player has no era, as in data uploaded before eras were added,
// everyone is in one group with a null id.
export function resultGroups(s, roster) {
  const got = new Map(s.queue.map((nick, i) => [nick, s.points[i]]));
  const hasEras = roster.nicks.every((nick) => ERAS.includes(roster.eraOf.get(nick)));
  const groups = (hasEras ? ERAS : [null]).map((id) => ({ id, points: 0, max: 0, rows: [] }));
  for (const name of roster.names) {
    const decoy = !roster.nicks.includes(name);
    const group = decoy || !hasEras ? groups.at(-1) : groups.find((g) => g.id === roster.eraOf.get(name));
    const points = decoy ? 0 : got.get(name) ?? null;
    group.rows.push({ name, points });
    if (decoy || points === null) continue;
    group.points += points;
    group.max += FACTS;
  }
  return groups.filter((g) => g.rows.length);
}

// The total, then for each era its points and one row per name. `eraName` returns the name for an era id.
export function shareText(s, roster, eraName) {
  const parts = resultGroups(s, roster).map(({ id, points, max, rows }) => [
    ...(id ? [`${eraName(id)} ${points}/${max}`] : []),
    ...rows.map((r) => '▮'.repeat(r.points ?? 0) + '▯'.repeat(FACTS - (r.points ?? 0))),
  ].join('\n'));
  return [`Trace 5 ${total(s)}/${s.queue.length * FACTS}`, ...parts].join('\n\n');
}
