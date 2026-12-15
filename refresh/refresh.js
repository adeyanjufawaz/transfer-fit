#!/usr/bin/env node
/*
 * Daily data refresh for the transfer-fit site. Node 18+, no npm packages.
 *
 *   FOOTBALL_DATA_KEY=xxxx node refresh/refresh.js [outDir]
 *
 * Sources (both free):
 *  - football-data.org v4: current-season squads, coach, crest and colours for 7 leagues
 *    (7 requests a run; the free plan allows 10 a minute). Needs a free key in FOOTBALL_DATA_KEY.
 *  - Transfermarkt open dataset (github.com/dcaribou/transfermarkt-datasets): market values,
 *    contracts, detailed positions, transfer history and last season's appearances.
 *    It stopped updating on 6 July 2026, so values and stats are from 2025/26.
 *
 * Writes outDir/data.json and outDir/data.js (default: the folder above this script).
 * Downloads are cached in CACHE_DIR (default refresh/.cache): football-data for 20 hours,
 * Transfermarkt for 7 days.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');

const OUT_DIR = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const CACHE_DIR = path.resolve(process.env.CACHE_DIR || path.join(__dirname, '.cache'));
const FD_KEY = process.env.FOOTBALL_DATA_KEY;
const TM_BASE = 'https://pub-e682421888d945d684bcae8890b0ec20.r2.dev/data';
const TODAY = process.env.REFRESH_DATE ? new Date(process.env.REFRESH_DATE) : new Date();

// football-data competition code -> Transfermarkt league id, display name, league games per club
const LEAGUES = {
  PL:  { tm: 'GB1', name: 'Premier League', country: 'England', games: 38 },
  PD:  { tm: 'ES1', name: 'La Liga', country: 'Spain', games: 38 },
  BL1: { tm: 'L1',  name: 'Bundesliga', country: 'Germany', games: 34 },
  SA:  { tm: 'IT1', name: 'Serie A', country: 'Italy', games: 38 },
  FL1: { tm: 'FR1', name: 'Ligue 1', country: 'France', games: 34 },
  PPL: { tm: 'PO1', name: 'Primeira Liga', country: 'Portugal', games: 34 },
  DED: { tm: 'NL1', name: 'Eredivisie', country: 'Netherlands', games: 34 }
};
const TM_LEAGUE_GAMES = Object.fromEntries(Object.values(LEAGUES).map(l => [l.tm, l.games]));

// Slots a club needs filled at each position (formation-neutral 4-3-3 / 4-2-3-1 blend).
const SLOTS = { GK: 1, CB: 2, FB: 2, DM: 1, CM: 2, AM: 1, W: 2, ST: 1 };
const SUB_POSITION = {
  'Goalkeeper': ['GK'], 'Centre-Back': ['CB'], 'Left-Back': ['FB', 'L'], 'Right-Back': ['FB', 'R'],
  'Defensive Midfield': ['DM'], 'Central Midfield': ['CM'], 'Attacking Midfield': ['AM'],
  'Left Midfield': ['W', 'L'], 'Right Midfield': ['W', 'R'], 'Left Winger': ['W', 'L'],
  'Right Winger': ['W', 'R'], 'Centre-Forward': ['ST'], 'Second Striker': ['ST']
};
const SECONDARY = { GK: [], CB: [], FB: [], DM: ['CM'], CM: ['DM', 'AM'], AM: ['CM', 'W'], W: ['AM'], ST: [] };
const FD_POSITION = { Goalkeeper: 'GK', Defence: 'CB', Midfield: 'CM', Offence: 'ST' };

// ---------- helpers ----------
const log = (...a) => console.log('[refresh]', ...a);
const norm = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ø/g, 'o').replace(/ß/g, 'ss')
  .replace(/ł/g, 'l').replace(/đ/g, 'd').toLowerCase().replace(/[^a-z ]+/g, ' ').trim();
const tokens = s => norm(s).split(/\s+/).filter(t => t.length > 1);
const slug = s => norm(s).replace(/\s+/g, '-');
const round1 = x => Math.round(x * 10) / 10;
const round2 = x => Math.round(x * 100) / 100;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const ageOn = (dob, when) => {
  const d = new Date(dob); let a = when.getFullYear() - d.getFullYear();
  if (when.getMonth() < d.getMonth() || (when.getMonth() === d.getMonth() && when.getDate() < d.getDate())) a--;
  return a;
};
const yearsUntil = date => date ? (new Date(date) - TODAY) / (365.25 * 864e5) : null;

function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// Streams a gzipped CSV and calls onRow(object). Handles quoted fields that span lines.
async function readCsvGz(file, onRow) {
  const rl = readline.createInterface({ input: fs.createReadStream(file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let header = null; let pending = '';
  for await (const raw of rl) {
    const line = pending ? pending + '\n' + raw : raw;
    if ((line.match(/"/g) || []).length % 2) { pending = line; continue; }
    pending = '';
    const cells = parseCsvLine(line);
    if (!header) { header = cells; continue; }
    const row = {};
    for (let i = 0; i < header.length; i++) row[header[i]] = cells[i];
    onRow(row);
  }
}

async function fetchCached(url, file, maxAgeHours, headers) {
  const p = path.join(CACHE_DIR, file);
  if (fs.existsSync(p) && (Date.now() - fs.statSync(p).mtimeMs) / 36e5 < maxAgeHours) return p;
  log('downloading', url.replace(/\?.*/, ''));
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300));
  fs.writeFileSync(p, Buffer.from(await res.arrayBuffer()));
  return p;
}

// ---------- 1. load sources ----------
async function loadFootballData() {
  if (!FD_KEY) throw new Error('Set FOOTBALL_DATA_KEY (free key from https://www.football-data.org/client/register).');
  const out = {};
  for (const code of Object.keys(LEAGUES)) {
    const p = path.join(CACHE_DIR, `fd-${code}.json`);
    const fresh = fs.existsSync(p) && (Date.now() - fs.statSync(p).mtimeMs) / 36e5 < 20;
    if (!fresh) await new Promise(r => setTimeout(r, 6500)); // stay under 10 requests a minute
    await fetchCached(`https://api.football-data.org/v4/competitions/${code}/teams`, `fd-${code}.json`, 20, { 'X-Auth-Token': FD_KEY });
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!d.teams) throw new Error(`football-data ${code}: ${d.message || 'no teams'}`);
    out[code] = d;
  }
  return out;
}

async function loadTransfermarkt() {
  const files = {};
  for (const t of ['players', 'clubs', 'transfers', 'appearances', 'games', 'player_valuations']) {
    files[t] = await fetchCached(`${TM_BASE}/${t}.csv.gz`, `tm-${t}.csv.gz`, 24 * 7);
  }
  const players = new Map(); const byDob = new Map();
  await readCsvGz(files.players, r => {
    if (Number(r.last_season) < 2024) return;
    const dob = (r.date_of_birth || '').slice(0, 10);
    const p = {
      tmId: r.player_id, name: r.name, dob, nationality: r.country_of_citizenship,
      subPosition: r.sub_position, foot: r.foot, height: Number(r.height_in_cm) || null,
      contract: (r.contract_expiration_date || '').slice(0, 10) || null,
      value: r.market_value_in_eur ? Number(r.market_value_in_eur) / 1e6 : null,
      peak: r.highest_market_value_in_eur ? Number(r.highest_market_value_in_eur) / 1e6 : null,
      tmClubId: r.current_club_id, tmClubName: r.current_club_name, caps: Number(r.international_caps) || 0,
      image: r.image_url, url: r.url
    };
    players.set(p.tmId, p);
    if (dob) { if (!byDob.has(dob)) byDob.set(dob, []); byDob.get(dob).push(p); }
  });
  const clubs = new Map();
  await readCsvGz(files.clubs, r => clubs.set(r.club_id, { name: r.name, coach: r.coach_name }));

  // Transfers: the latest move into the current club, and the last 3 moves of any kind.
  const joined = new Map(); const moves = new Map();
  await readCsvGz(files.transfers, r => {
    const p = players.get(r.player_id); if (!p) return;
    if (!r.transfer_date || new Date(r.transfer_date) > TODAY) return;
    const date = r.transfer_date.slice(0, 10);
    const fee = r.transfer_fee === '' ? null : round2(Number(r.transfer_fee) / 1e6);
    // Skip moves between a club's own youth and reserve sides.
    const internal = /\b(U\d\d|Youth|Yth\.|Academy|B|II)$/i.test(r.from_club_name) || /\b(U\d\d|Youth|Yth\.|Academy|B|II)$/i.test(r.to_club_name);
    if (!moves.has(r.player_id)) moves.set(r.player_id, []);
    if (!internal) moves.get(r.player_id).push({ date, from: r.from_club_name, to: r.to_club_name, fee });
    if (r.to_club_id !== p.tmClubId) return;
    const prev = joined.get(r.player_id);
    if (!prev || date > prev.date) joined.set(r.player_id, { date, from: r.from_club_name, fee });
  });
  for (const [id, list] of moves) moves.set(id, list.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 3));

  // Market value history, thinned to at most 8 evenly spaced points (always keeping the latest).
  const valuations = new Map();
  await readCsvGz(files.player_valuations, r => {
    if (!players.has(r.player_id)) return;
    if (!valuations.has(r.player_id)) valuations.set(r.player_id, []);
    valuations.get(r.player_id).push({ date: r.date.slice(0, 10), value: round2(Number(r.market_value_in_eur) / 1e6) });
  });
  for (const [id, list] of valuations) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    if (list.length > 8) {
      const step = (list.length - 1) / 7;
      valuations.set(id, Array.from({ length: 8 }, (_, i) => list[Math.round(i * step)]));
    }
  }

  // Last full season (July to June before the current season) plus the two before it.
  const seasonEnd = TODAY.getMonth() >= 6 ? TODAY.getFullYear() : TODAY.getFullYear() - 1;
  const lastStart = seasonEnd - 1, firstStart = seasonEnd - 3;
  const from = `${firstStart}-07-01`, to = `${seasonEnd}-06-30`;
  const COMP_GROUP = { domestic_league: 'league', domestic_cup: 'cups', domestic_super_cup: 'cups', other: 'cups', international_cup: 'europe', national_team_competition: 'national' };
  const games = new Map();
  await readCsvGz(files.games, r => {
    if (r.date < `${lastStart}-07-01` || r.date > to) return;
    games.set(r.game_id, { group: COMP_GROUP[r.competition_type] || 'cups', home: r.home_club_id, hg: Number(r.home_club_goals), ag: Number(r.away_club_goals) });
  });
  const seasonOf = date => { const y = Number(date.slice(0, 4)); return Number(date.slice(5, 7)) >= 7 ? y : y - 1; };
  const blank = () => ({ apps: 0, minutes: 0, goals: 0, assists: 0 });
  const stats = new Map(), previous = new Map();
  await readCsvGz(files.appearances, r => {
    if (r.date < from || r.date > to) return;
    const p = players.get(r.player_id); if (!p) return;
    const m = Number(r.minutes_played) || 0, g = Number(r.goals) || 0, a = Number(r.assists) || 0;
    const season = seasonOf(r.date);
    if (season < lastStart) {
      if (!previous.has(r.player_id)) previous.set(r.player_id, {});
      const ps = previous.get(r.player_id);
      const x = ps[season] || (ps[season] = blank());
      x.apps++; x.minutes += m; x.goals += g; x.assists += a;
      return;
    }
    let s = stats.get(r.player_id);
    if (!s) stats.set(r.player_id, s = Object.assign(blank(), { yellowCards: 0, redCards: 0, leagueMinutes: 0, leagueGames: 0, byCompetition: {}, cleanSheets: p.subPosition === 'Goalkeeper' ? 0 : undefined }));
    s.apps++; s.minutes += m; s.goals += g; s.assists += a;
    s.yellowCards += Number(r.yellow_cards) || 0; s.redCards += Number(r.red_cards) || 0;
    if (TM_LEAGUE_GAMES[r.competition_id]) { s.leagueMinutes += m; s.leagueGames = TM_LEAGUE_GAMES[r.competition_id]; }
    const game = games.get(r.game_id);
    const group = game ? game.group : (TM_LEAGUE_GAMES[r.competition_id] ? 'league' : 'cups');
    const c = s.byCompetition[group] || (s.byCompetition[group] = blank());
    c.apps++; c.minutes += m; c.goals += g; c.assists += a;
    // Clean sheet: a keeper who played 60+ minutes in a game where their side conceded nothing.
    if (s.cleanSheets !== undefined && game && m >= 60) {
      const conceded = r.player_club_id === game.home ? game.ag : game.hg;
      if (conceded === 0) s.cleanSheets++;
    }
  });
  return { players, byDob, clubs, joined, moves, valuations, stats, previous, firstStart, lastStart,
    statsSeason: `${lastStart}/${String(seasonEnd).slice(2)}` };
}

// ---------- 2. match football-data squads to Transfermarkt players ----------
function matchPlayer(fdp, tm) {
  const cands = tm.byDob.get(fdp.dateOfBirth) || [];
  if (!cands.length) return null;
  const ft = new Set(tokens(fdp.name));
  let best = null, bestScore = 0;
  for (const c of cands) {
    const ct = tokens(c.name);
    const overlap = ct.filter(t => ft.has(t)).length;
    const s = overlap / Math.max(1, Math.min(ct.length, ft.size));
    if (s > bestScore) { bestScore = s; best = c; }
  }
  // Same birth date plus a shared name token (or a single candidate) is a match.
  if (bestScore > 0) return best;
  return cands.length === 1 && ft.size === 1 ? cands[0] : null;
}

// Rating 40-95, mainly from market value, adjusted for age (young players are valued on
// potential, older players are discounted) and for whether they actually played last season.
function rating(p, age, s) {
  if (p.value == null) return null;
  let r = 50 + 8 * Math.log(1 + p.value);
  if (age <= 21) r -= (22 - age) * 1.5;
  if (age >= 29) r += (age - 28) * 1.2;
  if (s && s.leagueGames) {
    const share = s.leagueMinutes / (s.leagueGames * 90);
    if (share < 0.2 && age > 22) r -= 2;
    if (share > 0.75) r += 1;
  }
  return round1(clamp(r, 40, 95));
}

function buildPlayer(fdp, tmp, team, club, tm) {
  const fdClubChanged = tmp && club.tmClubId && tmp.tmClubId !== club.tmClubId;
  const [pos, side] = tmp && SUB_POSITION[tmp.subPosition] ? SUB_POSITION[tmp.subPosition] : [FD_POSITION[fdp.position] || 'CM'];
  const s = tmp && tm.stats.get(tmp.tmId);
  const dob = fdp.dateOfBirth || (tmp && tmp.dob);
  const age = dob ? ageOn(dob, TODAY) : null;
  let joinedClub = null, joinedEstimated = false, joinedFrom = null;
  if (fdClubChanged) { joinedClub = `${TODAY.getMonth() >= 6 ? TODAY.getFullYear() : TODAY.getFullYear() - 1}-07-01`; joinedEstimated = true; joinedFrom = tmp.tmClubName; }
  else if (tmp && tm.joined.get(tmp.tmId)) { const j = tm.joined.get(tmp.tmId); joinedClub = j.date; joinedFrom = j.from; }
  const share = s && s.leagueGames ? s.leagueMinutes / (s.leagueGames * 90) : 0;
  return {
    id: tmp ? `tm${tmp.tmId}` : `fd${fdp.id}`,
    name: fdp.name,
    birthDate: dob || null,
    age,
    nationality: fdp.nationality || (tmp && tmp.nationality) || null,
    clubId: club.id,
    club: club.name,
    league: club.league,
    position: pos,
    side: side || null,
    secondaryPositions: SECONDARY[pos],
    detailedPosition: tmp ? tmp.subPosition : fdp.position,
    preferredFoot: tmp && tmp.foot || null,
    heightCm: tmp ? tmp.height : null,
    marketValue: tmp && tmp.value != null ? round1(tmp.value) : null,
    contractUntil: fdClubChanged ? null : (tmp && tmp.contract) || null,
    joinedClub, joinedClubEstimated: joinedEstimated, joinedFrom,
    rating: tmp ? rating(tmp, age, s) : null,
    lastSeason: s ? {
      season: tm.statsSeason, apps: s.apps, minutes: s.minutes, goals: s.goals, assists: s.assists,
      yellowCards: s.yellowCards, redCards: s.redCards,
      cleanSheets: s.cleanSheets,
      leagueMinutesShare: round2(share),
      goalsPer90: s.minutes >= 450 ? round2(s.goals / s.minutes * 90) : null,
      assistsPer90: s.minutes >= 450 ? round2(s.assists / s.minutes * 90) : null,
      byCompetition: s.byCompetition
    } : null,
    previousSeasons: tmp && tm.previous.get(tmp.tmId) ? Object.entries(tm.previous.get(tmp.tmId))
      .sort((a, b) => b[0] - a[0])
      .map(([y, x]) => Object.assign({ season: `${y}/${String(Number(y) + 1).slice(2)}` }, x)) : [],
    marketValueHistory: tmp ? tm.valuations.get(tmp.tmId) || [] : [],
    peakValue: tmp && tmp.peak != null ? round1(tmp.peak) : null,
    transfers: tmp ? tm.moves.get(tmp.tmId) || [] : [],
    internationalCaps: tmp ? tmp.caps : null,
    imageUrl: tmp && tmp.image && !/default\.jpg/.test(tmp.image) ? tmp.image : null,
    transfermarktUrl: tmp ? tmp.url : null,
    dataQuality: !tmp ? 'squad-only' : fdClubChanged ? 'moved-after-snapshot' : 'full'
  };
}

// ---------- 3. derive club needs from the squad ----------
const POS_NAME = { GK: 'goalkeeper', CB: 'centre-back', FB: 'full-back', DM: 'holding midfielder', CM: 'central midfielder', AM: 'attacking midfielder', W: 'winger', ST: 'striker' };

function analyseSquad(club, squad) {
  const rated = squad.filter(p => p.rating != null);
  const byPos = {};
  for (const pos of Object.keys(SLOTS)) byPos[pos] = rated.filter(p => p.position === pos).sort((a, b) => b.rating - a.rating);
  const starters = Object.keys(SLOTS).flatMap(pos => byPos[pos].slice(0, SLOTS[pos]));
  const squadLevel = starters.length ? round1(starters.reduce((s, p) => s + p.rating, 0) / starters.length) : 60;
  const seasonEndYear = TODAY.getMonth() >= 6 ? TODAY.getFullYear() + 1 : TODAY.getFullYear();
  const needs = {}, needReasons = {}, depth = {}, weakestStarter = {};
  for (const pos of Object.keys(SLOTS)) {
    const list = byPos[pos], slots = SLOTS[pos];
    const st = list.slice(0, slots), backups = list.slice(slots);
    depth[pos] = list.map(p => p.id);
    const parts = []; const reasons = [];
    if (st.length < slots) {
      parts.push(1); reasons.push(`only ${st.length} senior ${POS_NAME[pos]}${st.length === 1 ? '' : 's'} for ${slots} places`);
    }
    const weakest = st.length ? st[st.length - 1] : null;
    weakestStarter[pos] = weakest ? { id: weakest.id, name: weakest.name, rating: weakest.rating } : null;
    if (weakest) {
      const gap = squadLevel - weakest.rating;
      if (gap > 2) { parts.push(clamp((gap - 2) / 8, 0, 1)); reasons.push(`starter ${weakest.name} is rated ${Math.round(weakest.rating)} against a squad level of ${Math.round(squadLevel)}`); }
    }
    for (const p of st) {
      const ending = p.contractUntil && Number(p.contractUntil.slice(0, 4)) <= seasonEndYear;
      if (p.age >= 32) { parts.push(0.45); reasons.push(`starter ${p.name} is ${p.age}`); }
      else if (p.age >= 31) { parts.push(0.15); reasons.push(`starter ${p.name} is ${p.age}`); }
      if (ending) { parts.push(0.4); reasons.push(`${p.name}'s contract ends in June ${p.contractUntil.slice(0, 4)}`); }
    }
    const coverGap = slots - backups.length;
    if (coverGap > 0 && st.length >= slots) { parts.push(0.25 * coverGap / slots); reasons.push(`thin cover: ${backups.length} backup${backups.length === 1 ? '' : 's'}`); }
    const need = 1 - parts.reduce((acc, x) => acc * (1 - x), 1);
    needs[pos] = round2(need);
    needReasons[pos] = reasons.length ? reasons.join('; ') : 'well covered';
  }
  return { squadLevel, needs, needReasons, depth, weakestStarter };
}

// ---------- 4. main ----------
async function main() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const [fd, tm] = await Promise.all([loadFootballData(), loadTransfermarkt()]);
  log(`Transfermarkt: ${tm.players.size} players, stats season ${tm.statsSeason}`);
  const profiles = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'club-profiles.json'), 'utf8')); } catch (e) { return {}; } })();

  const clubs = [], players = [];
  let matched = 0, total = 0;
  for (const [code, d] of Object.entries(fd)) {
    const L = LEAGUES[code];
    for (const team of d.teams) {
      const pairs = team.squad.map(p => [p, matchPlayer(p, tm)]);
      // Transfermarkt club = the most common current club among the matched players.
      const counts = {};
      for (const [, t] of pairs) if (t) counts[t.tmClubId] = (counts[t.tmClubId] || 0) + 1;
      const tmClubId = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || null;
      const id = slug(team.shortName || team.name);
      const club = {
        id, name: team.shortName || team.name, fullName: team.name, tla: team.tla,
        league: L.name, leagueCode: code, country: L.country,
        manager: team.coach && team.coach.name || null,
        crest: team.crest || null, clubColors: team.clubColors || null,
        tmClubId
      };
      const squad = pairs.map(([p, t]) => buildPlayer(p, t, team, club, tm));
      matched += pairs.filter(x => x[1]).length; total += pairs.length;
      const a = analyseSquad(club, squad);
      const squadValue = squad.reduce((s, p) => s + (p.marketValue || 0), 0);
      const ages = squad.filter(p => p.age).map(p => p.age);
      const prof = profiles[id] || {};
      Object.assign(club, {
        aliases: prof.aliases || [],
        squadSize: squad.length,
        averageAge: ages.length ? round1(ages.reduce((s, x) => s + x, 0) / ages.length) : null,
        squadValue: Math.round(squadValue),
        squadLevel: a.squadLevel,
        transferBudget: prof.transferBudget != null ? prof.transferBudget : clamp(Math.round(squadValue * 0.12 / 5) * 5, 5, 200),
        budgetSource: prof.transferBudget != null ? 'curated' : 'estimated (12% of squad value)',
        preferredAgeRange: prof.preferredAgeRange || [19, 29],
        style: prof.style || null,
        needs: a.needs, needReasons: a.needReasons, depth: a.depth, weakestStarter: a.weakestStarter
      });
      delete club.tmClubId;
      clubs.push(club);
      players.push(...squad);
    }
  }
  // Seller strength: rank clubs by squad value (1 = richest).
  clubs.slice().sort((a, b) => b.squadValue - a.squadValue).forEach((c, i) => { c.valueRank = i + 1; });

  const data = {
    meta: {
      version: 2,
      updatedAt: TODAY.toISOString(),
      season: TODAY.getMonth() >= 6 ? TODAY.getFullYear() : TODAY.getFullYear() - 1,
      seasonLabel: (() => { const y = TODAY.getMonth() >= 6 ? TODAY.getFullYear() : TODAY.getFullYear() - 1; return `${y}/${String(y + 1).slice(2)}`; })(),
      statsSeason: tm.statsSeason,
      currency: 'EUR', marketValueUnit: 'million EUR',
      positions: Object.keys(SLOTS), slots: SLOTS,
      leagues: Object.values(LEAGUES).map(l => l.name),
      sources: [
        { name: 'football-data.org', use: 'current squads, coaches, crests', url: 'https://www.football-data.org' },
        { name: 'Transfermarkt open dataset', use: 'market values, contracts, positions, transfers, last-season stats (frozen at 6 July 2026)', url: 'https://github.com/dcaribou/transfermarkt-datasets' }
      ],
      notes: 'Ratings are derived from market value, age and minutes, not scouting. Players marked moved-after-snapshot joined their club after July 2026, so their contract is unknown.'
    },
    clubs, players
  };
  fs.writeFileSync(path.join(OUT_DIR, 'data.json'), JSON.stringify(data));
  fs.writeFileSync(path.join(OUT_DIR, 'data.js'), '// Generated by refresh/refresh.js. Same content as data.json.\nwindow.TRANSFER_DATA = ' + JSON.stringify(data) + ';\n');
  log(`wrote ${clubs.length} clubs, ${players.length} players (${matched}/${total} matched to Transfermarkt) to ${OUT_DIR}`);
}

main().catch(e => { console.error('[refresh] failed:', e.message); process.exit(1); });
