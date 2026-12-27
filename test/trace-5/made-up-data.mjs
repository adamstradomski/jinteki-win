// Made-up players for the Trace 5 tests. The real data names real people and must never be in this
// repo, not even as an example: see "Trace 5" in README.md.
export const players = {
  version: '0.1',
  updated: '2020-01-31',
  players: [
    { nick: 'Żółta Łódka', aliases: [], era: 'pioneers' },
    { nick: 'mop', aliases: ['mopsik77'], era: 'newwave' },
    { nick: 'Pan_Kapeć', aliases: ['kapec'], era: 'pioneers' },
  ],
  decoys: ['Mopeda'],
};

const facts = (texts) => Object.fromEntries(players.players.map((p, i) => [p.nick, texts(i + 1)]));
export const pl = facts((n) => [`Zmyślony fakt ${n}.`, 'Ma 10 000 spinaczy.', 'Lubi zupę.', 'Śpi do 11.', 'Mieszka na Księżycu.']);
export const en = facts((n) => [`Made-up fact ${n}.`, 'Owns 10,000 paper clips.', 'Likes soup.', 'Sleeps until 11.', 'Lives on the Moon.']);
