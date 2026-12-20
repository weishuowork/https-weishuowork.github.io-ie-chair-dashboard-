/* IE Chair 監控中心 — flowboard.js：「工站順序圖與在製品（WIP）即時看板」
 * 與生產監控頁同樣式：依流程層級分欄（例：ST01~ST04 → ST05 → ST06 → ST07），每站顯示
 * 原料／半成品、可開工、累計完工、站後待領，以燈號上色：綠＝流暢、黃＝飢餓缺料、紫＝滿載阻塞、紅＝瓶頸站（CT 最大）。
 * window.IEFlowBoard = { render(el, analysis) }
 */
(function () {
  'use strict';
  function esc(s) { return window.IEData.escapeHTML(s); }

  function counts(a) {
    var o = {};
    a.stations.forEach(function (s) { o[s.station_id] = { fin: 0, started: 0 }; });
    a.events.forEach(function (e) {
      var x = o[e.station_id]; if (!x) return;
      if (e.event_kind === 'PRODUCTION') { x.fin++; x.started++; }
      else if (e.event_kind === 'SCRAP') x.started++;
    });
    a.stations.forEach(function (s) {
      var x = o[s.station_id];
      x.source = !s.upstream.length;
      x.wip = x.source ? null : Math.max(0, (s.init_wip || 0) + Math.min.apply(null, s.upstream.map(function (u) { return o[u].fin; })) - x.started);
    });
    a.stations.forEach(function (s) {
      var x = o[s.station_id];
      x.blocked = s.downstream.some(function (d) { var ds = a.stations.filter(function (z) { return z.station_id === d; })[0]; return ds && ds.wip_limit > 0 && o[d].wip >= ds.wip_limit; });
      x.waitAfter = s.downstream.length ? Math.max(0, x.fin - Math.min.apply(null, s.downstream.map(function (d) { return o[d].started; }))) : null;
    });
    return o;
  }

  function render(el, a) {
    if (!el) return;
    if (!a || !a.stations || !a.stations.length) { el.innerHTML = '<div class="empty">尚無工站流程</div>'; return; }
    var o = counts(a), cols = [];
    a.stations.forEach(function (s) { var l = s.layer || 0; (cols[l] = cols[l] || []).push(s); });
    function card(s) {
      var x = o[s.station_id], merge = s.upstream.length > 1, unit = merge ? '套' : '件';
      var cls = s.isBottleneck ? 'bn' : x.blocked ? 'blocked' : (!x.source && x.wip <= 0) ? 'starved' : 'ok';
      var lines = [];
      if (x.source) lines.push('<span class="fb-i">📥</span> 原料/零件: 無限供應 (無WIP限制)');
      else lines.push('<span class="fb-i">📥</span> 半成品: ' + x.wip + unit + ' ➔ 可開工: ' + x.wip + unit + (s.wip_limit > 0 ? '（上限 ' + s.wip_limit + '）' : ''));
      if (s.downstream.length) lines.push('<span class="fb-i">📤</span> 累計完工: ' + x.fin + ' 件 (站後待領: ' + x.waitAfter + ' 件)');
      else lines.push('<span class="fb-i">🏁</span> 總成品: ' + x.fin + ' 件');
      if (s.isBottleneck) lines.push('<span class="fb-bn">🚨 瓶頸站 (CT: ' + (s.avgCT || 0).toFixed(1) + 's)</span>');
      return '<div class="fb-card ' + cls + '" title="' + esc(s.station_name) + '"><div class="fb-id">' + esc(s.station_id) + (s.station_name && s.station_name !== s.station_id ? ' <span class="fb-name">' + esc(s.station_name) + '</span>' : '') + '</div>' +
        lines.map(function (l) { return '<div class="fb-line">' + l + '</div>'; }).join('') +
        '<div class="fb-flow">⬅ ' + (s.upstream.length ? esc(s.upstream.join(', ')) : '起點') + '　➔ ' + (s.downstream.length ? esc(s.downstream.join(', ')) : '成品出口') + '</div></div>';
    }
    var flows = [];
    a.stations.forEach(function (s) { s.downstream.forEach(function (d) { flows.push(esc(s.station_id) + ' ➔ ' + esc(d)); }); });
    el.innerHTML =
      '<div class="fb-legend"><span class="g">綠燈：流暢正常 (物料充足)</span><span class="y">黃燈：飢餓缺料 (站前為 0 件/套)</span><span class="p">紫燈：滿載阻塞 (站後待領達 WIP 上限)</span><span class="r">紅燈：瓶頸站 (該組 Cycle Time 最大值)</span></div>' +
      '<div class="fb-cols">' + cols.map(function (c, i) { return (i ? '<div class="fb-arrow">➔</div>' : '') + '<div class="fb-col">' + (c || []).map(card).join('') + '</div>'; }).join('') + '</div>' +
      '<div class="fb-foot">流向：' + flows.join('<span class="fb-sep">　｜　</span>') + '</div>';
  }
  window.IEFlowBoard = { render: render };
})();
