// Polymarket series id  <->  Duel sport (found by title in /v4/sports)
export const SPORTS = [
  { id: 'cs2', label: 'Counter-Strike 2', series: 10310, duel: /^counter-strike/i },
  { id: 'dota2', label: 'Dota 2', series: 10309, duel: /^dota 2/i },
  { id: 'lol', label: 'League of Legends', series: 10311, duel: /^league of legends$/i },
  { id: 'val', label: 'Valorant', series: 10369, duel: /^valorant/i },
  { id: 'ow', label: 'Overwatch', series: 10430, duel: /^overwatch/i },
  { id: 'cod', label: 'Call of Duty', series: 10427, duel: /^call of duty/i },
  { id: 'r6', label: 'Rainbow Six', series: 10432, duel: /rainbow six/i },
  { id: 'rl', label: 'Rocket League', series: 10433, duel: /^rocket league/i },
  { id: 'hok', label: 'Honor of Kings', series: 10434, duel: /^honor of kings/i },
  { id: 'mlbb', label: 'Mobile Legends', series: 10426, duel: /^mobile legends/i },
  { id: 'wr', label: 'LoL: Wild Rift', series: 10429, duel: /wild rift/i },
  { id: 'sc2', label: 'StarCraft II', series: 10435, duel: /^starcraft/i },
  // classic sports: profile = how both sites settle the markets (see markets.js)
  { id: 'epl', label: 'Футбол: АПЛ', series: 10188, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'laliga', label: 'Футбол: Ла Лига', series: 10193, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'seriea', label: 'Футбол: Серия А', series: 10203, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'bund', label: 'Футбол: Бундеслига', series: 10194, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'ligue1', label: 'Футбол: Лига 1', series: 10195, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'ucl', label: 'Футбол: Лига чемпионов', series: 10204, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'uel', label: 'Футбол: Лига Европы', series: 10209, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'ere', label: 'Футбол: Эредивизи', series: 10286, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'por', label: 'Футбол: Португалия', series: 10330, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'tur', label: 'Футбол: Турция', series: 10292, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'mls', label: 'Футбол: MLS', series: 10189, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'bra', label: 'Футбол: Бразилия', series: 10359, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'arg', label: 'Футбол: Аргентина', series: 10312, duel: /^soccer$/i, profile: 'soccer' },
  { id: 'nba', label: 'Баскетбол: NBA', series: 10345, duel: /^basketball$/i, profile: 'basketball' },
  { id: 'euroleague', label: 'Баскетбол: Евролига', series: 10371, duel: /^basketball$/i, profile: 'basketball' },
  { id: 'nhl', label: 'Хоккей: NHL', series: 10346, duel: /^ice hockey$/i, profile: 'hockey' },
  { id: 'atp', label: 'Теннис: ATP', series: 10365, duel: /^tennis$/i, profile: 'tennis', risk: 'Теннис: если игрок снимется, Polymarket засчитает победу сопернику, а Duel может вернуть ставку — вилка станет односторонней' },
  { id: 'wta', label: 'Теннис: WTA', series: 10366, duel: /^tennis$/i, profile: 'tennis', risk: 'Теннис: если игрок снимется, Polymarket засчитает победу сопернику, а Duel может вернуть ставку — вилка станет односторонней' },
];
SPORTS.forEach(sp => { sp.profile ||= 'esports'; });

export function duelSportFor(sports, discipline) {
  const candidates = sports.filter(sport => discipline.duel.test(sport.title || ''));
  if (discipline.id === 'cs2') {
    const cs2 = candidates.find(sport => /^counter-strike\s*2\b/i.test(sport.title));
    if (cs2) return cs2;
  }
  return candidates.find(sport => sport.events > 0) ?? candidates[0];
}
