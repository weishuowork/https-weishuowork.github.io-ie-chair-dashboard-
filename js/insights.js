/* IE Chair 監控中心 — insights.js（V3 新增）：「🔬 進階分析」頁
 * 使用 IEMetrics 的結果畫圖：自動發現、目標達成、時間分配、CT 分佈、學習曲線、流程時間、場次比較、計算方式。
 * 組別／場次跟著上方控制列（IEApp.state）。
 */
(function () {
  'use strict';
  var M = function () { return window.IEMetrics; };
  var PAL = ['#2563eb', '#f97316', '#10b981', '#ec4899', '#8b5cf6', '#eab308', '#14b8a6', '#ef4444', '#6366f1', '#84cc16'];
  var COL = { busy: '#2563eb', starved: '#f59e0b', blocked: '#dc2626', idle: '#94a3b8' };
  var charts = {};
  var root;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return window.IEData.escapeHTML(s); }
  function f1(v, d) { return (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d == null ? 1 : d); }
  function mmss(sec) { sec = Math.round(sec || 0); var m = Math.floor(sec / 60), s = sec % 60; return m + ':' + (s < 10 ? '0' : '') + s; }
  function lab(r) { return r === 'OFFICIAL' ? '正式' : r; }
  function css(v, d) { var x = getComputedStyle(document.documentElement).getPropertyValue(v).trim(); return x || d; }

  function chart(id, cfg) {
    var cv = $(id); if (!cv || typeof Chart === 'undefined') return;
    if (charts[id]) { charts[id].destroy(); }
    Chart.defaults.color = css('--muted', '#64748b');
    cfg.options = cfg.options || {};
    cfg.options.maintainAspectRatio = false;
    cfg.options.animation = false;
    charts[id] = new Chart(cv.getContext('2d'), cfg);
  }

  function kpi(cls, lbl, val, unit, sub, bar) {
    return '<div class="kpi ' + cls + '"><div class="lbl">' + lbl + '</div><div class="val">' + val + (unit ? '<small>' + unit + '</small>' : '') + '</div>' +
      (bar != null ? '<div class="gbar"><i style="width:' + Math.max(0, Math.min(100, bar)) + '%"></i></div>' : '') +
      (sub ? '<div class="sub">' + sub + '</div>' : '') + '</div>';
  }
  function judge(v, target, higherBetter) {
    if (v == null || !isFinite(v) || !target) return 'info';
    return (higherBetter ? v >= target : v <= target) ? 'ok' : 'bad';
  }

  function skeleton() {
    root.innerHTML =
      '<section class="card ins-head"><div class="card-head"><h2 id="insTitle">🔬 進階分析</h2>' +
      '<form id="goalForm" class="goal-form" autocomplete="off">' +
      '<label class="field">目標套數 <input id="gSets" type="number" min="0" step="1" style="width:70px"></label>' +
      '<label class="field">預計時間（分） <input id="gMin" type="number" min="0" step="1" style="width:70px"></label>' +
      '<label class="field">線平衡目標 % <input id="gLb" type="number" min="0" max="100" style="width:64px"></label>' +
      '<label class="field">稼動目標 % <input id="gUt" type="number" min="0" max="100" style="width:64px"></label>' +
      '<button class="btn small primary" type="submit">儲存目標</button></form></div>' +
      '<p class="hint">目標節拍＝預計時間 ÷ 目標套數。這些目標只存在這台電腦的瀏覽器，用來替指標上色（綠＝達標、紅＝未達標）。</p></section>' +
      '<section id="insKpi" class="kpi-grid"></section>' +
      '<section class="card findings-card"><div class="card-head"><h2>🧠 我們發現什麼（依資料自動判讀）</h2><span class="muted small">報告「(2) 你發現什麼」可從這裡出發，再用下方圖表佐證</span></div><div id="insFind" class="findings"></div></section>' +
      '<div class="grid-2">' +
      '<section class="card"><div class="card-head"><h2>各站時間都花在哪裡？</h2><span class="muted small">作業中／等料／被下游擋住／有料未開工</span></div><div class="chart-box"><canvas id="cvBreak"></canvas></div><p class="hint">等料＝上游還沒做完；被擋＝下游站前已達 WIP 上限；有料未開工＝換手、找料或人員空檔。</p></section>' +
      '<section class="card"><div class="card-head"><h2>CT 分佈（穩定度）</h2><span class="muted small">細線 P5–P95、粗條 P25–P75、白線中位數、● 平均</span></div><div class="chart-box"><canvas id="cvDist"></canvas></div><p class="hint">條越長＝時間越不穩定。瓶頸站若又不穩定，最值得先改善。</p></section>' +
      '</div><div class="grid-2">' +
      '<section class="card"><div class="card-head"><h2>學習曲線：每一件的 CT</h2><span class="muted small">橫軸＝該站第幾件</span></div><div class="chart-box"><canvas id="cvLearn"></canvas></div><p class="hint" id="learnHint"></p></section>' +
      '<section class="card"><div class="card-head"><h2>每套椅子的流程時間 FT</h2><span class="muted small">開工 → 出口站完工</span></div><div class="chart-box"><canvas id="cvFT"></canvas></div><p class="hint" id="ftHint"></p></section>' +
      '</div>' +
      '<section class="card"><div class="card-head"><h2>場次比較（同一組）</h2><span class="muted small">點列可切換場次</span></div>' +
      '<div class="grid-2 tight"><div class="table-scroll"><table class="tbl" id="cmpTable"></table></div><div class="chart-box"><canvas id="cvCmp"></canvas></div></div></section>' +
      '<section class="card"><div class="card-head"><h2>各站 CT 統計</h2></div><div class="table-scroll"><table class="tbl" id="statTable"></table></div></section>' +
      '<section class="card"><details><summary><b>📐 計算方式說明</b>（報告「(3) 你能解釋嗎？」可直接引用）</summary><dl class="formulas" id="insFormulas"></dl></details></section>';
    $('goalForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var S = window.IEApp.state, set = M().settings();
      var key = S.group + '|' + S.round;
      set.goals[key] = { sets: +$('gSets').value || 0, minutes: +$('gMin').value || 0 };
      set.lbTarget = +$('gLb').value || 85; set.utilTarget = +$('gUt').value || 65;
      M().saveSettings(set); render(); window.IEApp.toast('已儲存目標');
    });
    $('cmpTable').addEventListener('click', function (e) {
      var tr = e.target.closest('tr[data-r]'); if (tr) window.IEApp.select(window.IEApp.state.group, tr.getAttribute('data-r'));
    });
    $('insFormulas').innerHTML = M().FORMULAS.map(function (f) { return '<dt>' + esc(f[0]) + '</dt><dd>' + esc(f[1]) + '</dd>'; }).join('');
  }

  function render() {
    root = $('view-insights'); if (!root || root.hidden) return;
    if (!$('insKpi')) skeleton();
    var S = window.IEApp && window.IEApp.state;
    if (!S || !S.analysis) { $('insKpi').innerHTML = '<div class="empty">尚無資料。<button class="btn primary" type="button" data-open-import>📥 匯入 CSV</button></div>'; $('insFind').innerHTML = ''; return; }
    var m, rounds;
    try { m = M().compute(S.ds, S.group, S.round, S.analysis); rounds = M().compareRounds(S.ds, S.group); }
    catch (e) { console.error(e); $('insKpi').innerHTML = '<div class="err-card">進階分析失敗：' + esc(e.message) + '</div>'; return; }
    var k = S.analysis.kpi, set = M().settings(), goal = set.goals[S.group + '|' + S.round] || {};
    $('insTitle').textContent = '🔬 進階分析：' + S.group + '・' + lab(S.round);
    $('gSets').value = goal.sets || ''; $('gMin').value = goal.minutes || ''; $('gLb').value = set.lbTarget; $('gUt').value = set.utilTarget;

    // KPI（含門檻燈號）
    var littleOk = m.measuredL > 0 ? Math.abs(m.littleL - m.measuredL) <= 0.1 * m.measuredL + 0.05 : null;
    $('insKpi').innerHTML =
      kpi(m.goal.sets ? (m.output >= m.goal.sets ? 'ok' : 'warn') : 'info', '產出' + (m.goal.sets ? '／目標' : ''), m.output + (m.goal.sets ? ' / ' + m.goal.sets : ''), '套',
        m.goal.sets ? '達成 ' + f1(m.goal.achievedPct, 0) + '%' + (m.goal.remaining ? '，約再 ' + mmss(m.goal.etaSec) : '') : '在上方設定目標套數', m.goal.sets ? m.goal.achievedPct : null) +
      kpi('info', '產出率', f1(m.thPerHr), '套/小時', '有效生產時間 ' + mmss(m.effSpanSec) + (m.gaps.length ? '（已扣空窗 ' + mmss(m.gapSec) + '）' : '')) +
      kpi(judge(m.taktEff, m.targets.ct, false), '實際節拍', f1(m.taktEff), '秒/套', m.targets.ct ? '目標 ≤ ' + f1(m.targets.ct) + ' 秒' : '瓶頸 CT ' + f1(k.bottleneckCT) + ' 秒') +
      kpi(judge(k.lineBalance, m.targets.lb, true), '線平衡率', f1(k.lineBalance), '%', '目標 ≥ ' + m.targets.lb + '%', k.lineBalance) +
      kpi(judge(k.lineUtilization, m.targets.util, true), '全線稼動率', f1(k.lineUtilization), '%', '目標 ≥ ' + m.targets.util + '%', k.lineUtilization) +
      kpi('info', '平均流程時間 FT', m.avgFT ? mmss(m.avgFT) : '—', '', m.products.length + ' 套可追蹤') +
      kpi(m.flowEff && m.flowEff < 40 ? 'warn' : 'info', '流程效率', f1(m.flowEff, 0), '%', 'Σ加工 ÷ FT') +
      kpi(littleOk == null ? 'info' : littleOk ? 'ok' : 'warn', "Little's Law 檢核", f1(m.littleL, 2), '件', 'TH×FT；實測系統內 ' + f1(m.measuredL, 2) + ' 件');

    // 發現
    var fs = M().findings(m, rounds);
    $('insFind').innerHTML = fs.map(function (x) {
      return '<div class="finding ' + x.level + '"><div class="f-icon">' + x.icon + '</div><div><div class="f-title">' + esc(x.title) + (x.tag ? ' <span class="f-tag">' + esc(x.tag) + '</span>' : '') + '</div><div class="f-detail">' + esc(x.detail) + '</div></div></div>';
    }).join('');

    var st = m.stations.filter(function (s) { return s.n > 0 || s.busy > 0; });
    var labels = st.map(function (s) { return s.station_id + (s.isBottleneck ? ' 🐢' : ''); });

    // 時間分配
    chart('cvBreak', {
      type: 'bar',
      data: { labels: labels, datasets: [
        { label: '作業中', data: st.map(function (s) { return +s.busyPct.toFixed(1); }), backgroundColor: COL.busy },
        { label: '等料', data: st.map(function (s) { return +s.starvedPct.toFixed(1); }), backgroundColor: COL.starved },
        { label: '被下游擋住', data: st.map(function (s) { return +s.blockedPct.toFixed(1); }), backgroundColor: COL.blocked },
        { label: '有料未開工', data: st.map(function (s) { return +s.idlePct.toFixed(1); }), backgroundColor: COL.idle }
      ] },
      options: { indexAxis: 'y', scales: { x: { stacked: true, max: 100, ticks: { callback: function (v) { return v + '%'; } } }, y: { stacked: true } },
        plugins: { tooltip: { callbacks: { label: function (c) { return c.dataset.label + '：' + c.raw + '%'; } } } } }
    });

    // CT 分佈（浮動長條）
    var stc = m.stations.filter(function (s) { return s.n > 0; });
    chart('cvDist', {
      type: 'bar',
      data: { labels: stc.map(function (s) { return s.station_id + (s.isBottleneck ? ' 🐢' : ''); }), datasets: [
        { label: 'P5–P95', data: stc.map(function (s) { return [s.p5, s.p95]; }), backgroundColor: 'rgba(37,99,235,.18)', barPercentage: 0.25, grouped: false, order: 3 },
        { label: 'P25–P75', data: stc.map(function (s) { return [s.p25, s.p75]; }), backgroundColor: stc.map(function (s) { return s.isBottleneck ? 'rgba(124,58,237,.75)' : 'rgba(37,99,235,.65)'; }), barPercentage: 0.6, grouped: false, order: 2 },
        { label: '中位數', type: 'scatter', data: stc.map(function (s, i) { return { x: i, y: s.p50 }; }), pointStyle: 'line', pointRadius: 14, borderColor: '#fff', borderWidth: 3, order: 1 },
        { label: '平均', type: 'scatter', data: stc.map(function (s, i) { return { x: i, y: s.mean }; }), pointRadius: 5, backgroundColor: '#f97316', order: 0 }
      ] },
      options: { scales: { y: { title: { display: true, text: '秒' }, beginAtZero: true } },
        plugins: { tooltip: { callbacks: { label: function (c) {
          var s = stc[c.dataIndex];
          return c.datasetIndex < 2 ? 'P5 ' + f1(s.p5) + '／P25 ' + f1(s.p25) + '／中位 ' + f1(s.p50) + '／P75 ' + f1(s.p75) + '／P95 ' + f1(s.p95) : c.dataset.label + ' ' + f1(c.raw.y) + ' 秒（95% CI ' + f1(s.ciLo) + '–' + f1(s.ciHi) + '）';
        } } } } }
    });

    // 學習曲線
    var maxN = Math.max.apply(null, stc.map(function (s) { return s.cts.length; }).concat([1]));
    var xs = []; for (var i = 1; i <= maxN; i++) xs.push(i);
    chart('cvLearn', {
      type: 'line',
      data: { labels: xs, datasets: stc.map(function (s, j) { return { label: s.station_id, data: s.cts.map(function (v) { return +v.toFixed(1); }), borderColor: PAL[j % PAL.length], backgroundColor: PAL[j % PAL.length], tension: 0.25, pointRadius: 2, borderWidth: s.isBottleneck ? 3 : 1.5 }; }) },
      options: { scales: { y: { title: { display: true, text: 'CT 秒' } }, x: { title: { display: true, text: '第幾件' } } }, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10 } } } }
    });
    var lr = stc.filter(function (s) { return s.firstHalf && s.secondHalf; }).map(function (s) { return s.station_id + ' ' + f1(s.firstHalf, 0) + '→' + f1(s.secondHalf, 0) + 's'; });
    $('learnHint').textContent = lr.length ? '前半段 → 後半段平均：' + lr.join('、') : '每站至少 4 件才比較前後半段。';

    // 流程時間
    chart('cvFT', {
      type: 'bar',
      data: { labels: m.products.map(function (p) { return p.pid; }), datasets: [
        { label: 'FT（秒）', data: m.products.map(function (p) { return +p.ft.toFixed(1); }), backgroundColor: 'rgba(16,185,129,.7)' },
        { label: '平均', type: 'line', data: m.products.map(function () { return +m.avgFT.toFixed(1); }), borderColor: '#f97316', borderDash: [6, 4], pointRadius: 0 },
        { label: 'Σ加工時間', type: 'line', data: m.products.map(function () { return +m.sumCT.toFixed(1); }), borderColor: '#2563eb', borderDash: [2, 3], pointRadius: 0 }
      ] },
      options: { scales: { y: { title: { display: true, text: '秒' }, beginAtZero: true } }, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10 } } } }
    });
    $('ftHint').textContent = m.products.length ? 'FT 越往後越長＝在製品越積越多（排隊變長）；藍虛線是純加工時間，與 FT 的差距就是等待。' : '產品編號無法跨站對應，無法計算 FT。';

    // 場次比較
    $('cmpTable').innerHTML = '<thead><tr><th>場次</th><th class="num">產出</th><th class="num">產出率<br>套/時</th><th class="num">節拍 s</th><th>瓶頸</th><th class="num">瓶頸CT</th><th class="num">線平衡</th><th class="num">稼動</th><th class="num">平均FT</th><th class="num">不良率</th></tr></thead><tbody>' +
      rounds.map(function (r) {
        return '<tr data-r="' + esc(r.round) + '" class="' + (r.round === S.round ? 'cur' : '') + '" style="cursor:pointer"><td>' + lab(r.round) + (r.gaps ? ' <span title="含空窗">⚠</span>' : '') + '</td><td class="num">' + r.output + '</td><td class="num">' + f1(r.thPerHr) + '</td><td class="num">' + f1(r.takt) + '</td><td>' + esc(r.bottleneck) + '</td><td class="num">' + f1(r.bnCT) + '</td><td class="num">' + f1(r.lb, 0) + '%</td><td class="num">' + f1(r.util, 0) + '%</td><td class="num">' + (r.avgFT ? mmss(r.avgFT) : '—') + '</td><td class="num">' + f1(r.defect) + '%</td></tr>';
      }).join('') + '</tbody>';
    chart('cvCmp', {
      type: 'bar',
      data: { labels: rounds.map(function (r) { return lab(r.round); }), datasets: [
        { label: '產出率（套/時）', data: rounds.map(function (r) { return +r.thPerHr.toFixed(2); }), backgroundColor: rounds.map(function (r) { return r.round === S.round ? '#7c3aed' : 'rgba(37,99,235,.7)'; }), yAxisID: 'y' },
        { label: '瓶頸 CT（秒）', type: 'line', data: rounds.map(function (r) { return +(r.bnCT || 0).toFixed(1); }), borderColor: '#f97316', backgroundColor: '#f97316', yAxisID: 'y1' },
        { label: '線平衡（%）', type: 'line', data: rounds.map(function (r) { return +(r.lb || 0).toFixed(1); }), borderColor: '#10b981', backgroundColor: '#10b981', borderDash: [5, 4], yAxisID: 'y1' }
      ] },
      options: { scales: { y: { beginAtZero: true, title: { display: true, text: '套/時' } }, y1: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false } } }, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10 } } } }
    });

    // 統計表
    $('statTable').innerHTML = '<thead><tr><th>工站</th><th class="num">件數</th><th class="num">平均</th><th class="num">標準差</th><th class="num">CV</th><th class="num">P5</th><th class="num">中位數</th><th class="num">P95</th><th class="num">平均 95% CI</th><th class="num">趨勢 秒/件</th><th class="num">作業中</th><th class="num">等料</th><th class="num">被擋</th></tr></thead><tbody>' +
      m.stations.map(function (s) {
        return '<tr' + (s.isBottleneck ? ' class="bn"' : '') + '><td>' + esc(s.station_id) + ' ' + esc(s.name !== s.station_id ? s.name : '') + (s.isBottleneck ? ' <span class="tag">瓶頸</span>' : '') + '</td><td class="num">' + s.n + '</td><td class="num">' + f1(s.mean) + '</td><td class="num">' + f1(s.sd) + '</td><td class="num' + (s.cv >= 0.3 ? ' warn-txt' : '') + '">' + f1(s.cv, 2) + '</td><td class="num">' + f1(s.p5) + '</td><td class="num">' + f1(s.p50) + '</td><td class="num">' + f1(s.p95) + '</td><td class="num">' + f1(s.ciLo) + '–' + f1(s.ciHi) + '</td><td class="num">' + (s.slope >= 0 ? '+' : '') + f1(s.slope, 2) + '</td><td class="num">' + f1(s.busyPct, 0) + '%</td><td class="num">' + f1(s.starvedPct, 0) + '%</td><td class="num">' + f1(s.blockedPct, 0) + '%</td></tr>';
      }).join('') + '</tbody>';
  }

  document.addEventListener('ie:view', function (e) { if (e.detail.view === 'insights') setTimeout(render, 0); });
  document.addEventListener('ie:selection', function () { var v = $('view-insights'); if (v && !v.hidden) render(); });
  window.IEInsights = { render: render };
})();
