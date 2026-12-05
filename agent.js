// Token Launch Radar — agent decisions page. Reads window.AGENT_DECISIONS
// from agent-data.js (written by agent/run.ts) and renders the latest
// run's decisions with their reasons. No network, no framework.
(function () {
  'use strict';
  var DATA = window.AGENT_DECISIONS;
  if (!DATA) return;
  var rows = DATA.decisions.slice();

  function fmt(n) {
    if (n === null || n === undefined) return '—';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(0) + 'K';
    return '$' + Math.round(n);
  }
  function pct(v) {
    if (v === null || v === undefined) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(1) + '%';
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
  }
  function el(id) { return document.getElementById(id); }

  el('stats').innerHTML = [
    [DATA.counts.farm, 'farm'],
    [DATA.counts.watch, 'watch'],
    [DATA.counts.skip, 'skip'],
    [DATA.as_of, 'run date'],
  ].map(function (s) {
    return '<div class="stat"><b>' + esc(s[0]) + '</b><span>' + esc(s[1]) + '</span></div>';
  }).join('');

  el('meta').innerHTML =
    '<h2>Latest run — ' + esc(DATA.as_of) + '</h2>' +
    '<p>Fetched <code>' + DATA.fetched + '</code> protocols live from DefiLlama (' + DATA.scanned + ' at the $5M TVL floor plus the full watchlist); peer set is <code>' +
    DATA.live_peer_count + '</code> traded protocols. Model <code>' + esc(DATA.model_version) +
    '</code> (unchanged). Fees reported for <code>' + DATA.fees_coverage + ' / ' + DATA.watchlist_size +
    '</code> watchlist protocols' + (DATA.fees_available ? '' : ' — the fees fetch failed this run, so all fee fields are n/a') +
    '. Self-check on the live peer set: median APE <code>' + DATA.self_check.median_ape_pct +
    '%</code>, <code>' + DATA.self_check.within_2x_pct + '%</code> within 2x, median estimate/actual <code>' +
    DATA.self_check.median_ratio + '</code> (n=' + DATA.self_check.sample + ').</p>' +
    '<p>Farm means the launch is worth chasing now; watch means real value but thin evidence or soft momentum — re-price next run; skip means too small, unpriceable, or TVL leaving.</p>';

  var order = { farm: 0, watch: 1, skip: 2 };
  rows.sort(function (a, b) {
    return order[a.decision] - order[b.decision] || b.implied_value_usd - a.implied_value_usd;
  });

  el('rows').innerHTML = rows.map(function (d) {
    var badge = d.decision === 'farm'
      ? '<span class="badge" style="background:#12351f;color:#4ade80;border-color:#1f6b3a">FARM</span>'
      : d.decision === 'skip'
        ? '<span class="badge" style="background:#331414;color:#f87171;border-color:#6b1f1f">SKIP</span>'
        : '<span class="badge">WATCH</span>';
    var prev = d.prev_decision === null
      ? 'first run'
      : esc(d.prev_decision) + ' · ' + pct(d.implied_change_pct);
    var confCls = d.confidence === 'high' ? 'conf-high' : d.confidence === 'medium' ? 'conf-medium' : d.confidence === 'low' ? 'conf-low' : 'conf-none';
    return '<tr>' +
      '<td>' + badge + '</td>' +
      '<td><span class="name">' + esc(d.name) + '</span><br><span class="slug">' + esc(d.slug) + ' · ' + esc(d.category || 'Uncategorised') + '</span></td>' +
      '<td class="num"><span class="implied">' + fmt(d.implied_value_usd) + '</span><br><span class="range">' + fmt(d.implied_low_usd) + ' – ' + fmt(d.implied_high_usd) + '</span></td>' +
      '<td class="num">' + fmt(d.tvl_usd) + '</td>' +
      '<td class="num ' + (d.change_7d !== null && d.change_7d < 0 ? 'neg' : 'pos') + '">' + pct(d.change_7d) + '</td>' +
      '<td class="num">' + fmt(d.fees_24h_usd) + '</td>' +
      '<td><span class="conf ' + confCls + '">' + esc(d.confidence) + ' (' + d.peer_sample + ' peers)</span></td>' +
      '<td class="num">' + prev + '</td>' +
      '<td style="min-width:280px">' + esc(d.reason) + '</td>' +
      '</tr>';
  }).join('');
})();
