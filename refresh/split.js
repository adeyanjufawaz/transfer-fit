// Splits data.json into small files the site loads in stages:
//   data/core.json            meta, clubs and the home-page picks (loads first)
//   data/players.json         every player without the heavy history fields
//   data/details/<CODE>.json  history, transfers and competition splits, per league, loaded when a player is opened
// Run after refresh.js: node refresh/split.js .
const fs = require('fs'), path = require('path');
const root = process.argv[2] || '.';
const D = JSON.parse(fs.readFileSync(path.join(root, 'data.json'), 'utf8'));
const LCODE = { 'Premier League': 'PL', 'La Liga': 'PD', 'Bundesliga': 'BL1', 'Serie A': 'SA', 'Ligue 1': 'FL1', 'Primeira Liga': 'PPL', 'Eredivisie': 'DED' };
const DETAIL = ['marketValueHistory', 'transfers', 'previousSeasons', 'transfermarktUrl', 'joinedFrom'];

function rising(players) {
  const out = [];
  for (const p of players) {
    const h = p.marketValueHistory, ls = p.lastSeason;
    if (p.age == null || p.age > 21 || !h || h.length < 2 || !ls || !(ls.minutes >= 900)) continue;
    const a = h[h.length - 2], b = h[h.length - 1];
    if (!(b.value > a.value)) continue;
    const rise = b.value - a.value, pct = rise / Math.max(a.value, 1);
    out.push({ id: p.id, from: a, to: b, rise, s: rise * 0.6 + Math.min(pct, 3) * 10 + ls.minutes / 600 });
  }
  return out.sort((x, y) => y.s - x.s).slice(0, 12).map(({ s, ...x }) => x);
}
function underrated(players) {
  const r = [];
  for (const p of players) {
    const ls = p.lastSeason;
    if (!(p.marketValue > 0 && p.marketValue <= 25 && p.rating != null && ls && ls.minutes >= 1500 && p.age >= 19 && p.age <= 28)) continue;
    const ga = ((ls.goals || 0) + (ls.assists || 0)) / ls.minutes * 90, def = p.position === 'GK' || p.position === 'CB';
    r.push({ id: p.id, pos: p.position, ga: Math.round(ga * 100) / 100, def, s: (p.rating - (57.5 + 5.47 * Math.log(p.marketValue))) + (def ? 0 : ga * 4) + (ls.leagueMinutesShare || 0) * 2 });
  }
  r.sort((a, b) => b.s - a.s);
  const cnt = {}, out = [];
  for (const x of r) { if ((cnt[x.pos] || 0) >= 2) continue; cnt[x.pos] = (cnt[x.pos] || 0) + 1; const { s, pos, ...y } = x; out.push(y); if (out.length === 12) break; }
  return out;
}

const lite = [], details = {};
for (const p of D.players) {
  const q = { ...p }, d = {};
  for (const k of DETAIL) if (q[k] != null) { d[k] = q[k]; delete q[k]; }
  if (q.lastSeason && q.lastSeason.byCompetition) { q.lastSeason = { ...q.lastSeason }; d.byCompetition = q.lastSeason.byCompetition; delete q.lastSeason.byCompetition; }
  lite.push(q);
  const code = LCODE[p.league] || 'OTHER';
  (details[code] = details[code] || {})[p.id] = d;
}
const ris = rising(D.players), und = underrated(D.players);
const ids = new Set([...ris, ...und].map(x => x.id));
const featuredPlayers = D.players.filter(p => ids.has(p.id)).map(p => { const q = { ...p }; delete q.transfers; delete q.previousSeasons; return q; });
const core = { meta: { ...D.meta, leagueCodes: LCODE, playerCount: D.players.length }, clubs: D.clubs, featured: { rising: ris, underrated: und, players: featuredPlayers } };

fs.mkdirSync(path.join(root, 'data', 'details'), { recursive: true });
const w = (f, o) => { fs.writeFileSync(path.join(root, 'data', f), JSON.stringify(o)); console.log('wrote data/' + f, (fs.statSync(path.join(root, 'data', f)).size / 1024).toFixed(0) + ' KB'); };
w('core.json', core);
w('players.json', lite);
for (const [code, d] of Object.entries(details)) w('details/' + code + '.json', d);
