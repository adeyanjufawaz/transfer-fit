/*
 * Transfer-fit scoring model, version 2. Plain JavaScript, no dependencies, runs in the browser.
 *
 * Browser:  <script src="data.js"></script><script src="scoring.js"></script>
 *           TransferFit.init(TRANSFER_DATA);
 *           const top = TransferFit.rankTargets(club, TRANSFER_DATA.players, { limit: 20 });
 * Node:     const TransferFit = require('./scoring.js'); TransferFit.init(require('./data.json'));
 *
 * Scores are 0-100 and spread out on purpose: about 50 is an ordinary fit, 65+ is strong,
 * 80+ is rare. Each result has a breakdown of six parts and plain-English pros and cons.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TransferFit = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULT_WEIGHTS = { need: 0.30, upgrade: 0.25, availability: 0.15, budget: 0.15, age: 0.10, form: 0.05 };
  var WEIGHT_LABELS = { need: 'Squad need', upgrade: 'Upgrade on starter', availability: 'Availability', budget: 'Fee vs budget', age: 'Age profile', form: 'Playing time' };
  var POSITION_NAMES = { GK: 'Goalkeeper', CB: 'Centre-back', FB: 'Full-back', DM: 'Holding midfielder', CM: 'Central midfielder', AM: 'Attacking midfielder', W: 'Winger', ST: 'Striker' };
  var SPREAD = 1.6; // the raw 0-1 score is raised to this power to spread scores out
  var LABEL_BANDS = [[80, 'Excellent fit'], [65, 'Strong fit'], [50, 'Possible fit'], [0, 'Weak fit']];

  var state = { clubsById: {}, today: null };

  function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
  function round(x) { return Math.round(x * 10) / 10; }
  function today(opts) { return (opts && opts.today) ? new Date(opts.today) : (state.today || new Date()); }
  function yearsUntil(date, opts) { return date ? (new Date(date) - today(opts)) / (365.25 * 864e5) : null; }
  function monthsSince(date, opts) { return date ? (today(opts) - new Date(date)) / (30.44 * 864e5) : null; }
  function money(m) { return '€' + (m >= 10 ? Math.round(m) : round(m)) + 'm'; }

  /** Load the data once so the engine can look up selling clubs. Call before ranking. */
  function init(data, opts) {
    state.clubsById = {};
    (data.clubs || []).forEach(function (c) { state.clubsById[c.id] = c; });
    state.today = opts && opts.today ? new Date(opts.today) : null;
    return api;
  }

  function playerAge(player, opts) {
    if (!player.birthDate) return player.age;
    var d = new Date(player.birthDate), t = today(opts);
    var a = t.getFullYear() - d.getFullYear();
    if (t.getMonth() < d.getMonth() || (t.getMonth() === d.getMonth() && t.getDate() < d.getDate())) a--;
    return a;
  }

  function positionRating(player) { return player.rating; }

  function label(score) {
    for (var i = 0; i < LABEL_BANDS.length; i++) if (score >= LABEL_BANDS[i][0]) return LABEL_BANDS[i][1];
  }

  /**
   * Estimated fee in €m. Short contracts cut the price; young players and players at the
   * richest clubs cost more; an optional player.releaseClause caps it.
   */
  function estimatedFee(player, opts) {
    var v = player.marketValue || 0;
    var y = yearsUntil(player.contractUntil, opts);
    var f = y == null ? 1 : y <= 0.6 ? 0.35 : y <= 1.6 ? 0.65 : y <= 2.6 ? 0.85 : 1;
    if (playerAge(player, opts) <= 23) f *= 1.15;
    var seller = state.clubsById[player.clubId];
    if (seller && seller.valueRank <= 12) f *= 1.15;
    var fee = v * f;
    if (player.releaseClause) fee = Math.min(fee, player.releaseClause);
    return fee;
  }

  // ----- the six parts, each 0-1 -----

  function needPart(club, player) {
    var best = { score: club.needs[player.position] || 0, position: player.position, secondary: false };
    (player.secondaryPositions || []).forEach(function (pos) {
      var s = (club.needs[pos] || 0) * 0.75;
      if (s > best.score) best = { score: s, position: pos, secondary: true };
    });
    return best;
  }

  function upgradePart(club, player, position) {
    var starter = club.weakestStarter && club.weakestStarter[position];
    var target = starter ? starter.rating : club.squadLevel - 4;
    var diff = player.rating - target;
    // Below the current starter fades to zero at -4; above it, diminishing returns up to +8.
    var score = diff <= -4 ? 0 : diff <= 0 ? (diff + 4) / 4 * 0.35 : 0.35 + 0.65 * Math.min(1, Math.log(1 + diff) / Math.log(9));
    return { score: score, diff: diff, starter: starter };
  }

  function availabilityPart(club, player, opts) {
    var flags = [], score = 0.75;
    var since = monthsSince(player.joinedClub, opts);
    var recent = since != null && since < 12;
    if (recent) { score = 0.05; flags.push('recentSigning'); }
    var y = yearsUntil(player.contractUntil, opts);
    if (y != null && y <= 0.6) { score = recent ? 0.3 : 1; flags.push('contractEnding'); }
    else if (y != null && y <= 1.6) { score = Math.min(1, score + 0.15); flags.push('contractShort'); }
    var seller = state.clubsById[player.clubId];
    if (seller && seller.valueRank && club.valueRank && seller.valueRank < club.valueRank) {
      var elite = seller.valueRank <= 12;
      score *= elite ? 0.45 : 0.75; flags.push(elite ? 'eliteSeller' : 'biggerSeller');
    }
    return { score: clamp(score, 0, 1), flags: flags, available: !recent };
  }

  function budgetPart(club, player, opts) {
    var fee = estimatedFee(player, opts);
    var share = club.transferBudget ? fee / club.transferBudget : 2;
    // Full marks up to 30% of the budget, sliding to zero at 150%.
    return { score: clamp(1 - (share - 0.3) / 1.2, 0, 1), fee: fee, share: share, affordable: share <= 1 };
  }

  function agePart(club, player, opts) {
    var age = playerAge(player, opts), r = club.preferredAgeRange || [19, 29];
    var outside = age < r[0] ? r[0] - age : age > r[1] ? age - r[1] : 0;
    return { score: clamp(1 - 0.2 * outside, 0, 1), age: age };
  }

  function formPart(player) {
    var share = player.lastSeason ? player.lastSeason.leagueMinutesShare || 0 : 0;
    return { score: clamp(share / 0.7, 0, 1), share: share };
  }

  // ----- reasons -----

  function buildReasons(club, player, p) {
    var pros = [], cons = [];
    var posName = POSITION_NAMES[p.need.position].toLowerCase();
    if (p.need.score >= 0.5) pros.push('Fills a real need at ' + posName + (club.needReasons ? ' (' + club.needReasons[p.need.position] + ')' : ''));
    else if (p.need.score === 0) cons.push(club.name + ' are well covered at ' + posName);
    else if (p.need.score < 0.25) cons.push('Only a small need at ' + posName);

    var u = p.upgrade;
    if (u.starter && u.diff >= 1) pros.push('Rated ' + Math.round(player.rating) + ', ' + Math.round(u.diff) + ' above current starter ' + u.starter.name);
    else if (u.starter && u.diff < -1) cons.push('Rated below current starter ' + u.starter.name + ' (' + Math.round(player.rating) + ' vs ' + Math.round(u.starter.rating) + ')');

    var f = p.availability.flags;
    if (f.indexOf('recentSigning') > -1) cons.push('Joined ' + player.club + ' less than a year ago');
    if (f.indexOf('contractEnding') > -1) pros.push('Contract ends this summer, so a cut-price or pre-contract deal is possible');
    else if (f.indexOf('contractShort') > -1) pros.push('Contract ends in ' + String(player.contractUntil).slice(0, 4) + ', which lowers the price');
    if (f.indexOf('eliteSeller') > -1) cons.push(player.club + ' rarely sell to smaller clubs');
    else if (f.indexOf('biggerSeller') > -1) cons.push(player.club + ' have the bigger squad, so may not sell');

    var b = p.budget;
    if (!b.affordable) cons.push('Estimated fee ' + money(b.fee) + ' is over the ' + money(club.transferBudget) + ' budget');
    else if (b.share <= 0.3) pros.push('Estimated fee ' + money(b.fee) + ' leaves most of the budget free');

    if (p.age.score < 1) cons.push('Age ' + p.age.age + ' is outside the preferred ' + club.preferredAgeRange.join('-') + ' range');
    if (player.lastSeason && p.form.share < 0.25) cons.push('Played under a quarter of league minutes in ' + player.lastSeason.season);
    else if (player.lastSeason && p.form.share >= 0.8) pros.push('Regular starter in ' + player.lastSeason.season);
    return { pros: pros, cons: cons };
  }

  /** Score how well one player suits one club. opts: { weights, today } */
  function scorePlayer(club, player, opts) {
    opts = opts || {};
    var weights = Object.assign({}, DEFAULT_WEIGHTS, opts.weights);
    var need = needPart(club, player);
    var parts = {
      need: need,
      upgrade: upgradePart(club, player, need.position),
      availability: availabilityPart(club, player, opts),
      budget: budgetPart(club, player, opts),
      age: agePart(club, player, opts),
      form: formPart(player)
    };
    var total = 0, wSum = 0, breakdown = {};
    Object.keys(weights).forEach(function (k) {
      total += weights[k] * parts[k].score;
      wSum += weights[k];
      breakdown[k] = round(parts[k].score * 100);
    });
    var raw = total / wSum;
    var score = 100 * Math.pow(raw, SPREAD);
    var uncapped = score, capped = null;
    if (need.score === 0) { score = Math.min(score, 25); capped = 'noNeed'; }
    if (parts.budget.score === 0) { score = Math.min(score, 35); capped = capped || 'overBudget'; }
    if (!parts.availability.available) { score = Math.min(score, 30); capped = capped || 'recentSigning'; }
    var reasons = buildReasons(club, player, parts);
    return {
      playerId: player.id,
      clubId: club.id,
      score: round(score),
      label: label(score),
      uncappedScore: round(uncapped),   // scale breakdown bars by score / uncappedScore when capped
      capped: capped,
      breakdown: breakdown,
      fitPosition: need.position,
      fitPositionName: POSITION_NAMES[need.position],
      secondaryFit: need.secondary,
      rating: player.rating,
      age: parts.age.age,
      estimatedFee: round(parts.budget.fee),
      budgetShare: round(parts.budget.share * 100),
      affordable: parts.budget.affordable,
      available: parts.availability.available,
      riskFlags: parts.availability.flags,
      pros: reasons.pros,
      cons: reasons.cons
    };
  }

  function scoreable(p) { return p.rating != null && p.marketValue != null; }

  // Adds one reason that sets a player apart from the others in the top 10.
  function addStandouts(results) {
    if (results.length < 3) return;
    var top = results.slice(0, 10);
    function pick(cmp) { return top.slice().sort(cmp)[0]; }
    var cheapest = pick(function (a, b) { return a.estimatedFee - b.estimatedFee; });
    var youngest = pick(function (a, b) { return a.age - b.age; });
    var best = pick(function (a, b) { return b.rating - a.rating; });
    cheapest.pros.unshift('Cheapest of the top 10');
    if (youngest !== cheapest) youngest.pros.unshift('Youngest of the top 10');
    if (best !== cheapest && best !== youngest) best.pros.unshift('Highest-rated of the top 10');
  }

  /**
   * Best transfer targets for a club, highest score first. Skips the club's own players,
   * players without a market value, and (unless includeUnavailable) anyone who joined their
   * club in the last 12 months.
   * opts: { limit, positions: ['ST','W'] (matches main or secondary position), affordableOnly,
   *         minScore, maxAge, includeUnavailable, weights, today }
   */
  function rankTargets(club, players, opts) {
    opts = opts || {};
    var posFilter = opts.positions && opts.positions.length ? opts.positions : null;
    var filteredClub = club;
    if (posFilter) {
      filteredClub = Object.assign({}, club, { needs: {} });
      posFilter.forEach(function (x) { filteredClub.needs[x] = club.needs[x]; });
    }
    var results = players
      .filter(function (p) {
        if (p.clubId === club.id || !scoreable(p)) return false;
        if (!posFilter) return true;
        return [p.position].concat(p.secondaryPositions || []).some(function (x) { return posFilter.indexOf(x) > -1; });
      })
      .map(function (p) { return Object.assign({ player: p }, scorePlayer(filteredClub, p, opts)); })
      .filter(function (r) {
        if (!opts.includeUnavailable && !r.available) return false;
        if (opts.affordableOnly && !r.affordable) return false;
        if (opts.maxAge && r.age > opts.maxAge) return false;
        if (opts.minScore != null && r.score < opts.minScore) return false;
        return true;
      })
      .sort(function (a, b) { return b.score - a.score; });
    if (opts.limit) results = results.slice(0, opts.limit);
    addStandouts(results);
    return results;
  }

  /** Clubs a player suits best, highest score first. opts as scorePlayer, plus limit. */
  function rankClubs(player, clubs, opts) {
    opts = opts || {};
    var results = clubs
      .filter(function (c) { return c.id !== player.clubId; })
      .map(function (c) { return Object.assign({ club: c }, scorePlayer(c, player, opts)); })
      .sort(function (a, b) { return b.score - a.score; });
    return opts.limit ? results.slice(0, opts.limit) : results;
  }

  var api = {
    init: init,
    scorePlayer: scorePlayer,
    rankTargets: rankTargets,
    rankClubs: rankClubs,
    positionRating: positionRating,
    estimatedFee: estimatedFee,
    playerAge: playerAge,
    label: label,
    DEFAULT_WEIGHTS: DEFAULT_WEIGHTS,
    WEIGHT_LABELS: WEIGHT_LABELS,
    POSITION_NAMES: POSITION_NAMES,
    LABEL_BANDS: LABEL_BANDS
  };
  return api;
});
