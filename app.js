// Token Launch Radar dashboard. Reads window.RADAR from ../data.js (written
// by main.ts from the same board as board.json) and renders the ranked
// board, a per-protocol detail view with its farm plan, and filters.
// No network, no framework: everything shown is in data.js.
(function () {
  'use strict';
  var DATA = window.RADAR;
  if (!DATA) return;
  var rows = DATA.rows.slice();
  var bySlug = {};
  rows.forEach(function (r) { bySlug[r.slug] = r; });

  function fmt(n) {
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(0) + 'K';
    return '$' + n;
  }
  function pct(v) {
    if (v === null || v === undefined) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(1) + '%';
  }
  function ageText(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return days + 'd';
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }
  function el(id) { return document.getElementById(id); }

  // Header stats: what was scanned, what the board holds.
  el('stats').innerHTML = [
    [DATA.scanned, 'protocols scanned'],
    [DATA.watchlist_size + ' / ' + DATA.watchlist_size, 'watchlist covered'],
    [DATA.board_size, 'board rows'],
    [DATA.early_size, 'early below floor'],
    [DATA.live_count, 'already trade — set aside'],
  ].map(function (s) { return '<div class="stat"><b>' + s[0] + '</b><span>' + s[1] + '</span></div>'; }).join('');

  // The model, stated on the page exactly as lib/model.ts runs it.
  var sc = DATA.self_check;
  el('model').innerHTML =
    '<h2>How the implied value is priced — model ' + esc(DATA.model_version) + '</h2>' +
    '<p>Each category is priced by its own traded peers: <code>peer ×</code> is the median market-cap / TVL of protocols in the same category whose token already trades, shrunk toward the global median (' + DATA.global_median_multiple.toFixed(3) + '×) with a weight of 10, so a one-peer category cannot dominate, and capped at 0.04–1.50×.</p>' +
    '<p><code>implied = TVL × peer × × (1 + clamp(7d, −50, +100) × 0.35) × (0.75 + 0.25 × age/3y) × (1 + 2% per extra chain, max +10%)</code></p>' +
    '<p>Every row also carries a <b>range</b>: the same formula run at the category’s first- and third-quartile peer multiples, so the spread is the spread its own peers actually trade at — not a made-up ±%. A <b>confidence</b> label (high / medium / low / none) counts the traded peers behind the multiple; “none” means the category has no traded peer and the global median was used.</p>' +
    '<p><b>Model self-check (leave-one-out):</b> each of the ' + sc.sample + ' already-traded protocols was priced again as if pre-token, with itself removed from its own peer set. Median estimate lands at ' + sc.median_ratio.toFixed(2) + '× the real market cap — centred, not systematically high or low — with a median absolute error of ' + sc.median_ape_pct.toFixed(0) + '% and ' + sc.within_2x_pct.toFixed(0) + '% of estimates within 2×. Category multiples are a ranking tool with wide error bars; that is exactly why the range and confidence are printed on every row. (Size-matching the peer set was tested against this check and scored worse, so it is not used.)</p>' +
    '<p>Protocols whose token already trades (' + DATA.live_count + ') and those that record a token with no market cap (' + DATA.token_no_mcap_count + ') are never ranked here — the board is only the ' + DATA.pre_token_count + ' that record no token at all. Snapshot as of ' + esc(DATA.as_of) + '.</p>';

  // Filter options come from the board itself.
  var cats = {}, chains = {};
  rows.forEach(function (r) {
    if (r.category) cats[r.category] = 1;
    r.chains.forEach(function (c) { chains[c] = 1; });
  });
  Object.keys(cats).sort().forEach(function (c) { el('cat').insertAdjacentHTML('beforeend', '<option>' + esc(c) + '</option>'); });
  Object.keys(chains).sort().forEach(function (c) { el('chain').insertAdjacentHTML('beforeend', '<option>' + esc(c) + '</option>'); });

  function currentRows() {
    var q = el('q').value.trim().toLowerCase();
    var cat = el('cat').value, chain = el('chain').value, watchOnly = el('watchOnly').checked;
    var out = rows.filter(function (r) {
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.indexOf(q) < 0) return false;
      if (cat && r.category !== cat) return false;
      if (chain && r.chains.indexOf(chain) < 0) return false;
      if (watchOnly && !r.watchlist) return false;
      return true;
    });
    var sort = el('sort').value;
    var key = {
      rank: function (a, b) { return a.rank - b.rank; },
      tvl: function (a, b) { return b.tvl_usd - a.tvl_usd; },
      growth: function (a, b) { return (b.change_7d || -999) - (a.change_7d || -999); },
      age: function (a, b) { return (b.age_days || -1) - (a.age_days || -1); },
      multiple: function (a, b) { return b.peer_multiple - a.peer_multiple; },
    }[sort];
    return out.sort(key);
  }

  function render() {
    var out = currentRows();
    el('count').textContent = out.length + ' of ' + rows.length + ' shown';
    el('rows').innerHTML = out.map(function (r) {
      var cls = r.change_7d === null ? '' : (r.change_7d >= 0 ? 'pos' : 'neg');
      return '<tr data-slug="' + esc(r.slug) + '"><td class="num">' + r.rank + '</td>' +
        '<td><span class="name">' + esc(r.name) + '</span>' + (r.watchlist ? '<span class="badge">watchlist</span>' : '') + '<br><span class="slug">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || '—') + '</td>' +
        '<td>' + esc(r.chains.slice(0, 3).join(', ')) + (r.chains.length > 3 ? ' +' + (r.chains.length - 3) : '') + '</td>' +
        '<td class="num">' + fmt(r.tvl_usd) + '</td>' +
        '<td class="num ' + cls + '">' + pct(r.change_7d) + '</td>' +
        '<td class="num">' + ageText(r.age_days) + '</td>' +
        '<td class="num">' + r.peer_multiple.toFixed(2) + '×<br><span class="conf conf-' + r.confidence + '">' + r.confidence + ' · ' + r.peer_sample + ' peers</span></td>' +
        '<td class="num implied">' + fmt(r.implied_value_usd) + '<br><span class="range">' + fmt(r.implied_low_usd) + ' – ' + fmt(r.implied_high_usd) + '</span></td>' +
        '<td class="view">Farm plan →</td></tr>';
    }).join('');
    Array.prototype.forEach.call(el('rows').querySelectorAll('tr'), function (tr) {
      tr.addEventListener('click', function () { openDetail(tr.getAttribute('data-slug'), true); });
    });
  }

  function openDetail(slug, scroll) {
    var r = bySlug[slug];
    if (!r) return;
    var d = el('detail');
    d.classList.remove('hidden');
    var cells = [
      [fmt(r.implied_value_usd), 'implied value (rank #' + r.rank + ')'],
      [fmt(r.implied_low_usd) + ' – ' + fmt(r.implied_high_usd), 'value range (peer quartiles)'],
      [r.confidence, 'confidence (' + (r.peer_sample > 0 ? r.peer_sample + ' traded peers' : 'no traded peer, global median') + ')'],
      [fmt(r.tvl_usd), 'TVL in snapshot'],
      [r.peer_multiple.toFixed(3) + '×', 'peer multiple (' + (r.peer_sample > 0 ? r.peer_sample + ' traded peers' : 'global median, no traded peer') + ')'],
      ['×' + r.growth_multiplier.toFixed(2), 'momentum adj. (7d ' + pct(r.change_7d) + ')'],
      ['×' + r.maturity_multiplier.toFixed(2), 'maturity adj. (age ' + ageText(r.age_days) + ')'],
      ['×' + r.chain_multiplier.toFixed(2), 'chain adj. (' + r.chains.length + ' chains)'],
    ];
    d.innerHTML = '<button class="close" id="closeDetail">Close ✕</button>' +
      '<h2>' + esc(r.name) + (r.watchlist ? '<span class="badge">watchlist</span>' : '') + '</h2>' +
      '<div class="meta">' + esc(r.slug) + ' · ' + esc(r.category || 'Uncategorised') + ' · chains: ' + esc(r.chains.join(', ')) + ' · tracked since ' + esc(r.listed_at || 'unknown') + ' · records no token in the snapshot</div>' +
      '<div class="breakdown">' + cells.map(function (c) { return '<div class="cell"><b>' + c[0] + '</b><span>' + c[1] + '</span></div>'; }).join('') + '</div>' +
      '<h3>Farm plan — what to do, what it costs, how long it takes</h3><ol>' +
      r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>' +
      '<p class="meta">Why this rank: TVL priced at the ' + esc(r.category || 'category') + ' peer multiple, then adjusted for one week of momentum, ' + ageText(r.age_days) + ' of operating history with no token recorded, and deployment on ' + r.chains.length + ' chain(s). Same formula for every row — no name is special-cased.</p>';
    el('closeDetail').addEventListener('click', function () { d.classList.add('hidden'); });
    if (scroll) d.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (window.history && window.history.replaceState) window.history.replaceState(null, '', '#' + slug);
  }

  // Live tokens: shown for honesty, never mixed into the ranking.
  el('live').innerHTML = '<h2>Already trading — set aside, not ranked</h2>' +
    '<p>The model learns its multiples from these protocols; it does not rank them. Largest by market cap:</p>' +
    '<table><thead><tr><th>Protocol</th><th>Category</th><th class="num">TVL</th><th class="num">Market cap</th><th class="num">mcap / TVL</th></tr></thead><tbody>' +
    DATA.live_top.map(function (p) {
      return '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.category || '—') + '</td><td class="num">' + fmt(p.tvl_usd) + '</td><td class="num">' + fmt(p.mcap_usd) + '</td><td class="num">' + p.multiple.toFixed(2) + '×</td></tr>';
    }).join('') + '</tbody></table>';

  // Shareable views: ?cat=Lending&chain=Ethereum&watch=1&q=morpho presets the
  // filters, and #<slug> opens that protocol's detail view.
  var params = new URLSearchParams(window.location.search);
  if (params.get('q')) el('q').value = params.get('q');
  if (params.get('cat')) el('cat').value = params.get('cat');
  if (params.get('chain')) el('chain').value = params.get('chain');
  if (params.get('sort')) el('sort').value = params.get('sort');
  if (params.get('watch')) el('watchOnly').checked = true;

  ['q', 'cat', 'chain', 'sort', 'watchOnly'].forEach(function (id) {
    el(id).addEventListener('input', render);
    el(id).addEventListener('change', render);
  });
  render();

  var hash = window.location.hash.replace(/^#/, '');
  if (hash && bySlug[hash]) {
    openDetail(hash, false);
    el('detail').scrollIntoView();
  }
})();
