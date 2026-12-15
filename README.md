# Transfer-fit model (v2: real data)

This client-side model ranks transfer targets for 132 clubs across 7 leagues, using this season's real squads. The page needs no server and no API key. Only the daily refresh job needs a key.

| File | What it is |
|---|---|
| `data.json` / `data.js` | Generated data. `data.js` sets `window.TRANSFER_DATA` for pages opened straight from disk. About 5 MB, or about 0.7 MB gzipped (GitHub Pages serves it gzipped). |
| `scoring.js` | Scoring engine. Exposes `window.TransferFit`, or use `require` in Node. |
| `refresh/refresh.js` | Daily refresh: `FOOTBALL_DATA_KEY=… node refresh/refresh.js [outDir]`. Node 18+, no packages. |
| `refresh/club-profiles.json` | Hand-set extras per club: search aliases, playing style, curated transfer budget, preferred age range. |
| `.github/workflows/refresh-data.yml` | Runs the refresh every day at 06:00 Lagos time and commits the new data. Needs a `FOOTBALL_DATA_KEY` repo secret. |

## Where the data comes from

| Source | Gives | Freshness |
|---|---|---|
| [football-data.org](https://www.football-data.org) free plan | Current squads, coach, crest, club colours for the Premier League, La Liga, Bundesliga, Serie A, Ligue 1, Primeira Liga and Eredivisie | Live, 2026/27. One run uses 7 requests (the limit is 10 a minute). |
| [Transfermarkt open dataset](https://github.com/dcaribou/transfermarkt-datasets) | Market values, contracts, detailed positions, transfer dates, 2025/26 appearances, goals, assists and minutes | Frozen at 6 July 2026. Its updates are paused. |

The two are joined on date of birth plus name. In the current build, 84% of squad players match. Unmatched players (mostly academy kids) count toward squad depth but are never recommended. Players who moved after July 2026 are marked `dataQuality: "moved-after-snapshot"`. They keep their June 2026 value, their contract is unknown, and they count as recent signings.

The API-Football free plan was not used because it only serves the 2022 to 2024 seasons.

**Limits of free data:** there are no tackles, passes or other per-90 event stats, no wages and no injuries. A player's `rating` (40 to 95) comes from market value, adjusted for age and minutes played. It is not a scouting grade. Club `style` is hand-set for 19 clubs in `club-profiles.json` and is for display only. It is not scored.

## Usage

```html
<script src="data.js"></script>
<script src="scoring.js"></script>
<script>
  TransferFit.init(TRANSFER_DATA);               // required: lets the engine look up selling clubs
  const club = TRANSFER_DATA.clubs.find(c => c.id === 'arsenal');
  const top = TransferFit.rankTargets(club, TRANSFER_DATA.players, { limit: 20, positions: ['ST'] });
</script>
```

## Data shape (`meta.version: 2`)

```ts
type Position = 'GK' | 'CB' | 'FB' | 'DM' | 'CM' | 'AM' | 'W' | 'ST';

interface Data {
  meta: { version: 2; updatedAt: string /* ISO */; season: number; seasonLabel: string /* '2026/27' */;
          statsSeason: string /* '2025/26' */; currency: 'EUR'; marketValueUnit: 'million EUR';
          positions: Position[]; slots: Record<Position, number>; leagues: string[];
          sources: { name: string; use: string; url: string }[]; notes: string };
  clubs: Club[];
  players: Player[];
}

interface Club {
  id: string;                 // 'arsenal', 'man-united', 'barca', 'psg' (slug of the short name)
  name: string;               // short name, e.g. 'Man United'
  fullName: string; tla: string; aliases: string[];
  league: string; leagueCode: string; country: string;
  manager: string | null; crest: string | null /* image URL */; clubColors: string | null /* 'Red / White' */;
  squadSize: number; averageAge: number; squadValue: number /* €m */; valueRank: number /* 1 = richest */;
  squadLevel: number;         // average rating of the starters, same scale as Player.rating
  transferBudget: number;     // €m
  budgetSource: string;       // 'curated' or 'estimated (12% of squad value)'
  preferredAgeRange: [number, number];
  style: { possession: number; pressing: number; counter: number; direct: number } | null;  // display only
  needs: Record<Position, number>;        // 0 = well covered, 1 = urgent; derived from the squad
  needReasons: Record<Position, string>;  // e.g. "starter Bruno Fernandes is 32; Bruno Fernandes's contract ends in June 2027"
  depth: Record<Position, string[]>;      // player ids at that position, best first
  weakestStarter: Record<Position, { id: string; name: string; rating: number } | null>;
}

interface Player {
  id: string;                 // 'tm<transfermarkt id>' or 'fd<football-data id>'
  name: string; birthDate: string | null; age: number | null; nationality: string | null;
  clubId: string; club: string; league: string;
  position: Position; side: 'L' | 'R' | null; secondaryPositions: Position[];
  detailedPosition: string;   // 'Right Winger', 'Defensive Midfield', ...
  preferredFoot: string | null; heightCm: number | null;
  marketValue: number | null; // €m (Transfermarkt, June 2026)
  contractUntil: string | null;   // 'YYYY-MM-DD'
  joinedClub: string | null; joinedClubEstimated: boolean; joinedFrom: string | null;
  rating: number | null;      // 40-95, see above
  lastSeason: { season: string; apps: number; minutes: number; goals: number; assists: number;
                yellowCards: number; redCards: number; cleanSheets?: number /* keepers: 60+ min, side conceded 0 */;
                leagueMinutesShare: number /* 0-1 */; goalsPer90: number | null; assistsPer90: number | null;
                byCompetition: Partial<Record<'league' | 'cups' | 'europe' | 'national',
                                { apps: number; minutes: number; goals: number; assists: number }>> } | null;
  previousSeasons: { season: string; apps: number; minutes: number; goals: number; assists: number }[];  // up to 2, newest first
  marketValueHistory: { date: string; value: number /* €m */ }[];  // up to 8 points, oldest first
  peakValue: number | null;   // €m
  transfers: { date: string; from: string; to: string; fee: number | null /* €m; 0 = free or loan */ }[];  // last 3, newest first, youth moves skipped
  internationalCaps: number | null; imageUrl: string | null; transfermarktUrl: string | null;
  dataQuality: 'full' | 'moved-after-snapshot' | 'squad-only';
}
```

## API (`TransferFit`)

- `init(data)`: call once before ranking.
- `rankTargets(club, players, opts)` returns the best targets, highest score first. It skips the club's own players, players with no value, and anyone who joined their club in the last 12 months (`includeUnavailable: true` shows them). `opts`: `limit`, `positions` (matches main or secondary position), `affordableOnly`, `minScore`, `maxAge`, `weights`, `today`.
- `rankClubs(player, clubs, opts)` returns the clubs a player suits best.
- `scorePlayer(club, player, opts)` returns one result.
- Helpers and constants: `estimatedFee`, `playerAge`, `positionRating`, `label(score)`, `DEFAULT_WEIGHTS`, `WEIGHT_LABELS`, `POSITION_NAMES`, `LABEL_BANDS`.

Each result:

```ts
{ playerId, clubId, player | club,
  score: number,                  // 0-100
  label: 'Excellent fit' | 'Strong fit' | 'Possible fit' | 'Weak fit',   // 80 / 65 / 50 bands
  uncappedScore: number, capped: null | 'noNeed' | 'overBudget' | 'recentSigning',
  breakdown: { need, upgrade, availability, budget, age, form },  // each 0-100
  fitPosition: Position, fitPositionName: string, secondaryFit: boolean,
  rating, age, estimatedFee /* €m */, budgetShare /* % of budget */, affordable, available,
  riskFlags: ('recentSigning' | 'contractEnding' | 'contractShort' | 'eliteSeller' | 'biggerSeller')[],
  pros: string[], cons: string[] }
```

When `capped` is set, scale the breakdown bars by `score / uncappedScore`.

## How the score works

| Part | Weight | Logic |
|---|---|---|
| Squad need | 30% | Comes from the club's real squad at that position. It counts empty starting places, a weakest starter more than 2 points below the squad level, starters aged 31+, starters whose contract ends this season, and thin cover. A secondary position counts at 75%. |
| Upgrade on starter | 25% | Player rating vs the club's current weakest starter at that position. Zero at 4 below, with diminishing returns up to 8 above. |
| Availability | 15% | Joined in the last 12 months: excluded. Contract ending this summer: high. Selling club richer than the buyer: reduced (strongly for the 12 richest clubs). |
| Fee vs budget | 15% | Fee as a share of budget: full marks up to 30%, zero at 150%. The fee is market value × contract factor (0.35 / 0.65 / 0.85 / 1), × 1.15 for age 23 or under, × 1.15 when the seller is a top-12 club, capped by `releaseClause` if set. |
| Age | 10% | Full marks in the preferred range, minus 20% per year outside it. |
| Playing time | 5% | Share of league minutes last season. |

The weighted 0-1 total is raised to the power 1.6 to spread the scores out. Across all club and player pairs, the median is 35, 13% score 65 or more and 3.6% score 80 or more. Caps: a position the club doesn't need is capped at 25, a fee 150% or more of the budget at 35, and a recent signing at 30.
