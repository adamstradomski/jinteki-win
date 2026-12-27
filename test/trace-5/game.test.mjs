// Trace 5 rules and language choice.   node --test test/trace-5/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FACTS, createRoster, guess, isGame, isOver, newGame, nextPlayer, resultGroups, shareText, skip, total,
} from '../../public/trace-5/game.js';
import { pickLanguage, translator } from '../../public/trace-5/i18n.js';
import { players } from './made-up-data.mjs';

const roster = createRoster(players);
const gameOf = (...queue) => ({ ...newGame(roster.nicks), queue });

test('a nickname matches regardless of case, accents, punctuation and alias', () => {
  for (const [text, nick] of [['zolta lodka', 'Żółta Łódka'], ['PAN kapec', 'Pan_Kapeć'], ['kapeć', 'Pan_Kapeć'], ['Mopsik77', 'mop'], ['mop', 'mop']]) {
    assert.equal(roster.exact(text), nick, text);
  }
  assert.equal(roster.exact('nobody'), null);
  assert.deepEqual(roster.names, ['mop', 'Mopeda', 'Pan_Kapeć', 'Żółta Łódka']);
});

test('a new game has every player once, never a decoy', () => {
  const g = newGame(roster.nicks);
  assert.deepEqual([...g.queue].sort(), [...roster.nicks].sort());
  assert.ok(isGame(g, roster.nicks));
});

test('a hit scores 5 points after the first fact and one less for each further one', () => {
  for (let known = 1; known <= FACTS; known++) {
    const g = gameOf('mop');
    for (let i = 1; i < known; i++) skip(g);
    assert.equal(guess(g, roster, 'mop').result, 'hit');
    assert.equal(g.done, FACTS + 1 - known);
  }
});

test('a wrong guess reveals a fact, and one after the last fact scores 0', () => {
  const g = gameOf('mop', 'Pan_Kapeć');
  assert.deepEqual(guess(g, roster, 'zolt'), { result: 'wrong', nick: 'Żółta Łódka' });
  assert.equal(g.known, 2);
  assert.equal(guess(g, roster, 'Żółta Łódka').result, 'repeated');
  assert.equal(g.known, 2);
  while (g.known < FACTS) skip(g);
  assert.equal(g.done, null);
  assert.equal(guess(g, roster, 'Mopeda').result, 'wrong');
  assert.equal(g.done, 0);
  assert.deepEqual(g.points, [0]);
});

test('empty, ambiguous and unknown texts cost nothing', () => {
  const g = gameOf('Pan_Kapeć');
  const before = structuredClone(g);
  assert.equal(guess(g, roster, ' - ').result, 'empty');
  assert.equal(guess(g, roster, 'mo').result, 'several');
  assert.equal(guess(g, roster, 'xyz').result, 'unknown');
  assert.deepEqual(g, before);
});

test('a whole game: next player, total, end and the text to share', () => {
  const g = gameOf('mop', 'Pan_Kapeć');
  guess(g, roster, 'mop');
  assert.ok(isGame(g, roster.nicks));
  nextPlayer(g);
  assert.ok(!isOver(g));
  skip(g);
  guess(g, roster, 'kapec');
  nextPlayer(g);
  assert.ok(isOver(g));
  assert.ok(isGame(g, roster.nicks));
  assert.equal(total(g), 9);
});

test('the result is per era, alphabetical whatever the order of the game, with decoys in the last era', () => {
  const points = { mop: 5, Pan_Kapeć: 0, 'Żółta Łódka': 3 };
  for (const queue of [['mop', 'Pan_Kapeć', 'Żółta Łódka'], ['Żółta Łódka', 'mop', 'Pan_Kapeć']]) {
    const g = { ...gameOf(...queue), index: 3, points: queue.map((n) => points[n]) };
    assert.deepEqual(resultGroups(g, roster), [
      { id: 'pioneers', points: 3, max: 10, rows: [
        { name: 'Pan_Kapeć', points: 0, decoy: false },
        { name: 'Żółta Łódka', points: 3, decoy: false },
      ] },
      { id: 'newwave', points: 5, max: 5, rows: [
        { name: 'mop', points: 5, decoy: false },
        { name: 'Mopeda', points: null, decoy: true },
      ] },
    ]);
    // The copied text doesn't tell the decoy from a missed player
    assert.equal(shareText(g, roster, (id) => id.toUpperCase()),
      'Trace 5 8/15\n\nPIONEERS 3/10\n▯▯▯▯▯\n▮▮▮▯▯\n\nNEWWAVE 5/5\n▮▮▮▮▮\n▯▯▯▯▯');
  }
  // A player added after the game was saved
  const older = { ...gameOf('mop'), index: 1, points: [5] };
  assert.deepEqual(resultGroups(older, roster)[0].rows.at(-1), { name: 'Żółta Łódka', points: null, decoy: false });
});

test('the result is one alphabetical group when a player has no era', () => {
  const g = { ...gameOf('mop', 'Pan_Kapeć', 'Żółta Łódka'), index: 3, points: [5, 0, 3] };
  const old = createRoster({ ...players, players: players.players.map(({ era, ...p }) => p) });
  const groups = resultGroups(g, old);
  assert.deepEqual(groups.map(({ id, points, max }) => ({ id, points, max })), [{ id: null, points: 8, max: 15 }]);
  assert.deepEqual(groups[0].rows.map((r) => r.name), old.names);
  assert.equal(shareText(g, old), 'Trace 5 8/15\n\n▮▮▮▮▮\n▯▯▯▯▯\n▯▯▯▯▯\n▮▮▮▯▯');
});

test('a damaged saved game, or one with a removed player, is not resumed', () => {
  const g = gameOf('mop');
  for (const bad of [null, {}, { ...g, queue: [] }, { ...g, queue: ['gone'] }, { ...g, known: 6 }, { ...g, index: 1 }, { ...g, points: [9], done: 9 }]) {
    assert.equal(isGame(bad, roster.nicks), false);
  }
});

test('language: address, then saved choice, then browser, then English', () => {
  assert.equal(pickLanguage({ search: '?lang=en', saved: 'pl', preferred: ['pl'] }), 'en');
  assert.equal(pickLanguage({ search: '?lang=xx', saved: 'pl', preferred: ['en'] }), 'pl');
  assert.equal(pickLanguage({ preferred: ['de-DE', 'pl-PL', 'en'] }), 'pl');
  assert.equal(pickLanguage({ preferred: ['de'] }), 'en');
  assert.equal(pickLanguage(), 'en');
});

test('texts: placeholders and Polish plurals', () => {
  const t = translator({ hi: 'To nie {nick}.', points: { one: '{n} punkt', few: '{n} punkty', many: '{n} punktów', other: '{n} punktu' } }, 'pl');
  assert.equal(t('hi', { nick: '$& mop' }), 'To nie $& mop.');
  assert.deepEqual([0, 1, 2, 5].map((n) => t('points', { n })), ['0 punktów', '1 punkt', '2 punkty', '5 punktów']);
  assert.throws(() => t('missing'));
});
