(function () {
  'use strict';
  var D = function () { return window.IEData; };
  var C = function () { return window.IECharts; };
  var LS_DATA = 'ie_fusion_dataset_v1', LS_THEME = 'ie_fusion_theme_v2';
  var ROUNDS = ['T1','T2','T3','T4','T5','T6','T7','T8','T9','T10','OFFICIAL'];
  var STATE_LABEL = { blocked:'下游阻塞', starved:'等料中', bottleneck:'瓶頸', low:'稼動偏低', ok:'順暢', idle:'待命' };
  var FALLBACK_COLORS = { blocked:'#dc2626', starved:'#f59e0b', bottleneck:'#7c3aed', low:'#0ea5e9', ok:'#16a34a', idle:'#94a3b8' };
  var KINDS = ['PRODUCTION','REWORK','SCRAP','ALERT'];
  var EVENT_CAP = 200;

  var S = {
    ds: null, isSample: false, group: null, round: null, locked: false,
    analysis: null, tab: 'limit', sort: { key: 'station_id', dir: 1 },
    f: { stations: {}, kinds: {}, q: '', from: '', to: '' },
    dismissed: {}, updatedAt: null, theme: 'light',
    source: 'sample', cloud: { busy: false, err: null, at: null, sig: '', timer: null, info: null }
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) { return D().escapeHTML(s == null ? '' : String(s)); }
  function num(v, d) { return (v == null || isNaN(v)) ? '—' : Number(v).toFixed(d == null ? 1 : d); }
  function stateColor(st) { var sc = (C() && C().STATE_COLORS) || {}; return sc[st] || FALLBACK_COLORS[st] || '#94a3b8'; }
  function fmtDur(sec) {
    if (sec == null || isNaN(sec)) return '—';
    sec = Math.round(sec);
    if (sec < 60) return sec + ' 秒';
    var m = Math.floor(sec / 60), s = sec % 60;
    if (m < 60) return m + ' 分 ' + s + ' 秒';
    return Math.floor(m / 60) + ' 時 ' + (m % 60) + ' 分';
  }
  function guard(name, boxId, fn) {
    try { fn(); }
    catch (e) {
      console.error(name, e);
      var box = $(boxId);
      if (box) {
        var card = document.createElement('div');
        card.className = 'err-card';
        card.textContent = '「' + name + '」繪製失敗：' + (e && e.message ? e.message : e);
        if (box.tagName === 'CANVAS') { box.parentNode.appendChild(card); } else { box.innerHTML = ''; box.appendChild(card); }
      }
    }
  }
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, 2600);
  }

  /* ---------- theme ---------- */
  function applyTheme(t) {
    S.theme = t; document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem(LS_THEME, t); } catch (e) {}
    try { if (C() && C().setTheme) C().setTheme(t); } catch (e) {}
  }
  function initTheme() {
    var t = null;
    try { t = localStorage.getItem(LS_THEME); } catch (e) {}
    if (t !== 'light' && t !== 'dark') t = 'light'; // [HOOK] 預設亮色系；不跟隨系統深色模式，使用者可用 ◐ 切換
    applyTheme(t);
  }

  /* ---------- dataset persistence ---------- */
  function loadStored() {
    try {
      var raw = localStorage.getItem(LS_DATA);
      if (!raw) return null;
      var ds = JSON.parse(raw);
      return ds && ds.events && ds.events.length ? ds : null;
    } catch (e) { return null; }
  }
  function saveStored() {
    try { localStorage.setItem(LS_DATA, JSON.stringify(S.ds)); return true; }
    catch (e) { toast('資料過大，無法存入瀏覽器（僅本次有效）'); return false; }
  }

  /* ---------- URL state ---------- */
  function readURL() {
    var p = new URLSearchParams(location.search);
    return { group: p.get('group'), round: p.get('round'), lock: p.get('lock') === '1' };
  }
  function writeURL() {
    try {
      var p = new URLSearchParams();
      if (S.group) p.set('group', S.group);
      if (S.round) p.set('round', S.round);
      if (S.locked) p.set('lock', '1');
      var cur = new URLSearchParams(location.search); ['view', 'dryrun'].forEach(function (k) { var v = cur.get(k); if (v) p.set(k, v); }); // 保留頁面參數
      history.replaceState(null, '', location.pathname + '?' + p.toString());
    } catch (e) {}
  }

  /* ---------- selection ---------- */
  function ensureSelection(pref) {
    var groups = D().listGroups(S.ds);
    if (!groups.length) { S.group = null; S.round = null; return; }
    // [HOOK] 預設開啟基準組 G03・T1（正確的組裝方式），沒有時才用第一組
    var DEF_G = 'G03', DEF_R = 'T1';
    if (pref && pref.group && groups.indexOf(pref.group) >= 0) S.group = pref.group;
    else if (groups.indexOf(S.group) < 0) S.group = groups.indexOf(DEF_G) >= 0 ? DEF_G : groups[0];
    var rounds = D().listRounds(S.ds, S.group);
    if (pref && pref.round && rounds.indexOf(pref.round) >= 0) S.round = pref.round;
    else if (rounds.indexOf(S.round) < 0) S.round = rounds.indexOf(DEF_R) >= 0 ? DEF_R : (rounds[0] || null);
  }

  function renderControls() {
    guard('控制列', 'roundSeg', function () {
      var groups = D().listGroups(S.ds);
      var gs = $('groupSelect');
      gs.innerHTML = groups.map(function (g) { return '<option value="' + esc(g) + '"' + (g === S.group ? ' selected' : '') + '>' + esc(g) + '</option>'; }).join('');
      gs.disabled = S.locked;
      var have = S.group ? D().listRounds(S.ds, S.group) : [];
      $('roundSeg').innerHTML = ROUNDS.map(function (r) {
        var ex = have.indexOf(r) >= 0;
        return '<button type="button" role="tab" data-round="' + r + '"' + ((ex && !S.locked) ? '' : ' disabled') + (r === S.round ? ' class="active" aria-selected="true"' : '') + '>' + (r === 'OFFICIAL' ? '正式' : r) + '</button>';
      }).join('');
      var lb = $('lockBtn');
      lb.setAttribute('aria-pressed', String(S.locked));
      lb.textContent = S.locked ? '🔒 已鎖定' : '🔓 鎖定';
      $('lockBadge').hidden = !S.locked;
      $('sampleBadge').hidden = !S.isSample;
      $('sampleBadge').textContent = window.IE_G03_SNAPSHOT ? '離線：顯示 G03 實測資料快照' : '目前為範例資料';
    });
  }

  /* ---------- analysis + render ---------- */
  function refresh() {
    var y = window.scrollY;
    ensureSelection();
    renderControls();
    writeURL();
    S.analysis = null;
    try {
      if (S.group && S.round) S.analysis = D().analyze(S.ds, S.group, S.round);
    } catch (e) {
      console.error(e);
      ['banner', 'kpiGrid'].forEach(function (id) { $(id).innerHTML = '<div class="err-card">分析失敗：' + esc(e.message) + '</div>'; });
    }
    S.updatedAt = new Date();
    $('lastUpdated').textContent = S.updatedAt.toLocaleTimeString('zh-TW', { hour12: false });
    if (S.analysis) renderAll();
    else { $('kpiGrid').innerHTML = '<div class="empty">' + (S.source === 'cloud' && S.cloud.busy ? '☁ 正在從雲端載入資料…' : '尚無資料。<button class="btn primary" type="button" data-open-import>📥 匯入 CSV</button> 或在資料面板載入範例。') + '</div>'; }
    renderImportReport();
    renderDataSummary();
    updateExportName();
    window.scrollTo(0, y);
    // 通知其他頁面模組（生產監控／管理中心）目前組別與場次
    try { document.dispatchEvent(new CustomEvent('ie:selection', { detail: { group: S.group, round: S.round, source: S.source } })); } catch (e) {}
  }

  function renderAll() {
    guard('橫幅', 'banner', renderBanner);
    guard('KPI', 'kpiGrid', renderKPI);
    renderWipActive();
    guard('拓撲', 'topoBox', renderTopo);
    guard('站別表', 'stationTable', renderStationTable);
    guard('CT/等待/稼動率圖', 'cvCTUtil', function () { C().renderCTUtil($('cvCTUtil'), S.analysis); });
    guard('事件篩選', 'fStations', renderFilterChips);
    guard('事件明細', 'eventTable', renderEvents);
  }

  function alertKey(x) { return x.station_id + '|' + x.finish_time + '|' + x.reason; }

  function renderBanner() {
    var a = S.analysis, k = a.kpi, h = '';
    var bn = k.bottleneck ? stationName(k.bottleneck) : '—';
    h += '<span class="pillbox">瓶頸 <b style="color:var(--purple)">' + esc(bn) + '</b>' + (k.bottleneckCT != null ? ' · CT ' + num(k.bottleneckCT) + ' 秒' : '') + '</span>';
    h += '<span class="pillbox">穩態間隔 <b>' + (k.steadyIntervalSec != null ? num(k.steadyIntervalSec) + ' 秒' : '—') + '</b>' + (k.taktSec != null ? ' · Takt ' + num(k.taktSec) + ' 秒' : '') + '</span>';
    var al = (a.alerts || []).filter(function (x) { return !S.dismissed[alertKey(x)]; });
    al = al.slice().sort(function (p, q) { return String(q.finish_time).localeCompare(String(p.finish_time)); }); // 最新在前
    var MAX_CHIPS = 4; // [HOOK] 橫幅最多顯示幾則警示
    al.slice(0, MAX_CHIPS).forEach(function (x) {
      var d = new Date(x.finish_time), hm = isNaN(d) ? '' : ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ' ';
      h += '<span class="chip-alert" title="' + esc(x.finish_time) + '">⚠ ' + esc(hm) + esc(stationName(x.station_id)) + '：' + esc(x.reason || 'ALERT') + '<button type="button" data-dismiss="' + esc(alertKey(x)) + '" aria-label="關閉">×</button></span>';
    });
    if (al.length > MAX_CHIPS) h += '<span class="muted small">另有 ' + (al.length - MAX_CHIPS) + ' 則較早警示（見下方事件明細）</span>';
    if (al.length) h += '<button type="button" class="btn small" data-dismiss-all="1">全部關閉</button>';
    $('banner').innerHTML = h;
  }

  function stationName(id) {
    var st = (S.analysis && S.analysis.stations || []).filter(function (s) { return s.station_id === id; })[0];
    return st && st.station_name && st.station_name !== id ? st.station_name + '(' + id + ')' : id;
  }

  function kpiCard(cls, lbl, val, unit, sub) {
    return '<div class="kpi ' + cls + '"><div class="lbl">' + lbl + '</div><div class="val">' + val + (unit ? '<small>' + unit + '</small>' : '') + '</div><div class="sub">' + sub + '</div></div>';
  }
  function pct(v) { return v == null ? null : v; } // data.js 一律回傳 0–100
  function renderKPI() {
    var k = S.analysis.kpi, h = '', cfg = D().CONFIG || {};
    var lowU = cfg.lowUtilPct || 50;
    h += kpiCard('info', '總 WIP', k.totalWip == null ? '—' : k.totalWip, '件', '全線在製品');
    h += kpiCard('purple', '瓶頸站', k.bottleneck ? esc(stationName(k.bottleneck).replace(/\(.*\)/, '')) : '—', '', k.bottleneck ? esc(k.bottleneck) + ' · CT ' + num(k.bottleneckCT) + ' 秒' : '尚無資料');
    h += kpiCard(k.overLimitCount > 0 ? 'bad' : 'ok', '超標站數', k.overLimitCount == null ? '—' : k.overLimitCount, '站', k.overLimitCount > 0 ? 'WIP 超過上限' : '皆在上限內');
    h += kpiCard('info', '推估前置時間', k.leadTimeSec == null ? '—' : fmtDur(k.leadTimeSec), '', 'Little\'s Law 近似');
    var u = k.lineUtilization;
    h += kpiCard(u == null ? 'info' : (u < lowU ? 'warn' : 'ok'), '全線稼動率', num(u), u == null ? '' : '%', '線平衡率 ' + (k.lineBalance == null ? '—' : num(pct(k.lineBalance), 0) + '%'));
    var dp = pct(k.defectRate);
    h += kpiCard(dp == null ? 'info' : (dp > 10 ? 'bad' : dp > 5 ? 'warn' : 'ok'), '不良/重工率', num(dp), dp == null ? '' : '%', '重工 ' + num(pct(k.reworkRate)) + '% · 報廢 ' + num(pct(k.scrapRate)) + '%');
    h += kpiCard('ok', '產出組數', k.outputSets == null ? '—' : k.outputSets, '組', '跨度 ' + fmtDur(k.spanSec));
    h += kpiCard('info', 'Takt', k.taktSec == null ? '—' : num(k.taktSec), k.taktSec == null ? '' : '秒', '事件 ' + (k.eventCount || 0) + ' 筆');
    $('kpiGrid').innerHTML = h;
  }

  function renderWipActive() {
    var t = S.tab;
    var map = { limit: ['cvWipLimit', 'renderWipVsLimit', 'WIP vs 上限'], timeline: ['cvWipTimeline', 'renderWipTimeline', 'WIP 階梯時間軸'], inout: ['cvInOut', 'renderInOut', 'In/Out 累積'] };
    var m = map[t];
    Array.prototype.forEach.call(document.querySelectorAll('#wipTabs .tab'), function (b) { b.classList.toggle('active', b.getAttribute('data-tab') === t); });
    Array.prototype.forEach.call(document.querySelectorAll('#wipBody .pane'), function (p) { p.hidden = p.getAttribute('data-pane') !== t; });
    var old = $('wipBody').querySelector('.err-card'); if (old) old.parentNode.removeChild(old);
    if (!S.analysis) return;
    guard(m[2], m[0], function () { C()[m[1]]($(m[0]), S.analysis); });
    var hints = {
      limit: '長條為目前 WIP，虛線為上限；超標站以紅色標示。',
      timeline: '空窗超過 ' + ((D().CONFIG || {}).gapThresholdSec || 600) + ' 秒者折疊顯示。',
      inout: '累積投入（來源站開工）與累積產出（出口站完工）的差即全線 WIP。'
    };
    $('wipHint').textContent = hints[t];
  }

  function renderTopo() {
    // 改用「工站順序圖與在製品（WIP）即時看板」樣式（js/flowboard.js），與生產監控頁一致
    $('legend').innerHTML = '';
    if (window.IEFlowBoard) window.IEFlowBoard.render($('topoBox'), S.analysis);
    else C().renderTopology($('topoBox'), S.analysis);
  }

  var COLS = [
    ['station_name', '站別', false], ['avgCT', 'CT 平均', true], ['minCT', '最小', true], ['maxCT', '最大', true],
    ['avgWait', '等待', true], ['utilization', '稼動率', true], ['wipNow', 'WIP/上限', true], ['state', '狀態', false]
  ];
  function renderStationTable() {
    var rows = S.analysis.stations.slice(), k = S.sort.key, dir = S.sort.dir;
    rows.sort(function (a, b) {
      var x = a[k], y = b[k];
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir;
    });
    var lowU = (D().CONFIG || {}).lowUtilPct || 50;
    var h = '<thead><tr>' + COLS.map(function (c) {
      var ar = S.sort.key === c[0] ? (S.sort.dir > 0 ? ' ▲' : ' ▼') : '';
      return '<th class="sortable' + (c[2] ? ' num' : '') + '" data-sort="' + c[0] + '">' + c[1] + ar + '</th>';
    }).join('') + '</tr></thead><tbody>';
    rows.forEach(function (s) {
      var u = s.utilization, col = u == null ? '#94a3b8' : (u < lowU ? 'var(--info)' : 'var(--ok)');
      var lim = s.wip_limit > 0 ? s.wip_limit : '∞';
      var wip = s.wipNow == null ? (s.supply_mode === 'INFINITE' ? '無限供應' : '—') : s.wipNow + ' / ' + lim;
      h += '<tr' + (s.overLimit ? ' class="over"' : '') + '><td><b>' + esc(s.station_name || s.station_id) + '</b>' + (s.station_name && s.station_name !== s.station_id ? ' <span class="muted small">' + esc(s.station_id) + '</span>' : '') + '</td>' +
        '<td class="num">' + num(s.avgCT) + '</td><td class="num">' + num(s.minCT) + '</td><td class="num">' + num(s.maxCT) + '</td>' +
        '<td class="num">' + num(s.avgWait) + '</td>' +
        '<td class="num"><span class="ubar"><i style="width:' + Math.max(0, Math.min(100, u || 0)) + '%;background:' + col + '"></i></span>' + num(u, 0) + '%</td>' +
        '<td class="num">' + esc(wip) + (s.overLimit ? ' ⚠' : '') + '</td>' +
        '<td><span class="spill" style="background:' + stateColor(s.state) + '">' + esc(STATE_LABEL[s.state] || s.state) + '</span></td></tr>';
    });
    $('stationTable').innerHTML = h + '</tbody>';
  }

  /* ---------- events ---------- */
  function renderFilterChips() {
    var a = S.analysis;
    $('fStations').innerHTML = a.stations.map(function (s) {
      return '<button type="button" class="chip' + (S.f.stations[s.station_id] ? ' on' : '') + '" data-st="' + esc(s.station_id) + '">' + esc(s.station_name) + '</button>';
    }).join('');
    $('fKinds').innerHTML = KINDS.map(function (k) {
      return '<button type="button" class="chip' + (S.f.kinds[k] ? ' on' : '') + '" data-kind="' + k + '">' + k + '</button>';
    }).join('');
  }
  function timeOf(s) { var t = Date.parse(s); return isNaN(t) ? null : t; }
  function fmtTime(s) {
    var t = Date.parse(s); if (isNaN(t)) return s || '';
    return new Date(t).toLocaleString('zh-TW', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function renderEvents() {
    if (!S.analysis) return;
    var a = S.analysis, f = S.f;
    var stSel = Object.keys(f.stations).filter(function (k) { return f.stations[k]; });
    var kSel = Object.keys(f.kinds).filter(function (k) { return f.kinds[k]; });
    var q = f.q.trim().toLowerCase();
    var from = f.from ? Date.parse(f.from) : null, to = f.to ? Date.parse(f.to) : null;
    var names = {}; a.stations.forEach(function (s) { names[s.station_id] = s.station_name; });
    var list = (a.events || []).filter(function (e) {
      if (stSel.length && stSel.indexOf(e.station_id) < 0) return false;
      if (kSel.length && kSel.indexOf(e.event_kind) < 0) return false;
      if (q && (String(e.product_id || '') + ' ' + String(e.reason || '')).toLowerCase().indexOf(q) < 0) return false;
      var t = timeOf(e.start_time);
      if (from != null && (t == null || t < from)) return false;
      if (to != null && (t == null || t > to)) return false;
      return true;
    }).sort(function (x, y) { return (timeOf(x.start_time) || 0) - (timeOf(y.start_time) || 0); });
    var shown = list.slice(0, EVENT_CAP);
    $('eventCount').textContent = '符合 ' + list.length + ' / 共 ' + (a.events || []).length + ' 筆' + (list.length > EVENT_CAP ? '（僅顯示前 ' + EVENT_CAP + ' 筆，請縮小篩選）' : '');
    var h = '<thead><tr><th>開始</th><th>完工</th><th>產品</th><th>站別</th><th>類型</th><th class="num">時長(秒)</th><th>原因</th></tr></thead><tbody>';
    if (!shown.length) h += '<tr><td colspan="7" class="empty">沒有符合條件的事件</td></tr>';
    shown.forEach(function (e) {
      h += '<tr><td>' + esc(fmtTime(e.start_time)) + '</td><td>' + esc(fmtTime(e.finish_time)) + '</td><td>' + esc(e.product_id) + '</td><td>' + esc(names[e.station_id] || e.station_id) + '</td><td><span class="kind ' + esc(e.event_kind) + '">' + esc(e.event_kind) + '</span></td><td class="num">' + num(e.duration_sec) + '</td><td>' + esc(e.reason || '') + '</td></tr>';
    });
    $('eventTable').innerHTML = h + '</tbody>';
  }

  /* ---------- data panel ---------- */
  function renderDataSummary() {
    guard('資料摘要', 'dataSummary', function () {
      var ds = S.ds, groups = D().listGroups(ds);
      var srcLbl = { cloud: '雲端 Supabase', sample: '範例資料', 'import': '匯入資料' }[S.source] || '匯入資料';
      $('dataSummary').innerHTML = '來源：<b>' + srcLbl + '</b><br>事件 <b>' + ds.events.length + '</b> 筆 · 組別 <b>' + groups.length + '</b>（' + esc(groups.join('、')) + '）';
    });
  }
  function openDrawer(open) {
    $('dataPanel').classList.toggle('open', open);
    $('dataPanel').setAttribute('aria-hidden', String(!open));
    $('drawerMask').hidden = !open;
  }
  function setDataset(ds, isSample) {
    S.ds = ds; S.isSample = isSample;
    if (isSample) S.importReport = null;
    S.source = isSample ? 'sample' : 'import';
    stopCloudPoll(); renderCloudUI();
    if (!isSample) saveStored();
    else { try { localStorage.removeItem(LS_DATA); } catch (e) {} }
    S.dismissed = {};
    refresh();
  }
  function showImport(res) {
    var h = '';
    if (res.added != null) h += '<div class="ok">成功匯入 ' + res.added + ' 筆事件，已切換到儀表板。</div>';
    if (res.errors && res.errors.length && !res.issues) {
      h += '<div>' + res.errors.length + ' 則錯誤／警告：</div><ul>' + res.errors.slice(0, 100).map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>';
    }
    if (res.issues && res.issues.length) h += issuesHTML(res.issues);
    $('importResult').innerHTML = h;
  }
  // 資料檢核清單：分「已自動修正」「已略過」兩類，說明原因
  function issuesHTML(issues) {
    var fixed = issues.filter(function (x) { return x.level === 'fixed'; });
    var skipped = issues.filter(function (x) { return x.level === 'skipped'; });
    var h = '<div class="dq">';
    if (fixed.length) h += '<details><summary>🔧 已自動修正 <b>' + fixed.length + '</b> 列（仍有匯入）</summary><ul>' + fixed.map(function (x) { return '<li>第 ' + x.line + ' 列：' + esc(x.msg) + '</li>'; }).join('') + '</ul></details>';
    if (skipped.length) h += '<details><summary>⏭ 已略過 <b>' + skipped.length + '</b> 列（無法判斷是哪一站或時間）</summary><ul>' + skipped.map(function (x) { return '<li>第 ' + x.line + ' 列：' + esc(x.msg) + '</li>'; }).join('') + '</ul></details>';
    return h + '</div>';
  }
  // 匯入後顯示在儀表板最上方的報告（不用再打開右上角面板）
  function renderImportReport() {
    var box = $('importReport'); if (!box) return;
    var rep = S.importReport;
    if (!rep) { box.hidden = true; box.innerHTML = ''; return; }
    var chips = rep.combos.map(function (c) {
      var on = c.group === S.group && c.round === S.round;
      return '<button type="button" class="combo' + (on ? ' on' : '') + '" data-g="' + esc(c.group) + '" data-r="' + esc(c.round) + '">' + esc(c.group) + '・' + (c.round === 'OFFICIAL' ? '正式' : esc(c.round)) + ' <small>' + c.n + ' 筆</small></button>';
    }).join('');
    var fixed = rep.issues.filter(function (x) { return x.level === 'fixed'; }).length;
    var skipped = rep.issues.filter(function (x) { return x.level === 'skipped'; }).length;
    box.innerHTML = '<div class="ir-head"><div><b>✅ 已匯入 ' + rep.added + ' 筆事件</b>' +
      '<span class="muted small">（' + esc(rep.fileName || '貼上資料') + '）· 資料檢核：自動修正 ' + fixed + ' 列、略過 ' + skipped + ' 列</span></div>' +
      '<div class="row-btns"><button type="button" class="btn small" data-go="insights">🔬 看進階分析</button><button type="button" class="btn small" data-go="sim">🧪 What-if 模擬</button><button type="button" class="btn small icon" data-close="1" aria-label="關閉匯入報告">✕</button></div></div>' +
      '<div class="ir-combos"><span class="muted small">資料中的組別／場次（點選切換）：</span>' + chips + '</div>' +
      (rep.issues.length ? issuesHTML(rep.issues) : '');
    box.hidden = false;
  }
  function importText(text, fileName) {
    try {
      var p = D().parseTable(text);
      var r = D().rowsToEvents(p.rows);
      var errors = (p.errors || []).concat(r.errors || []);
      var issues = (p.errors || []).map(function (m) { return { line: 0, level: 'skipped', code: 'parse', msg: m }; }).concat(r.issues || []);
      if (!r.events.length) { showImport({ errors: errors.length ? errors : ['沒有可匯入的事件列'] }); return; }
      var modeEl = document.querySelector('input[name="importMode"]:checked');
      var merge = modeEl && modeEl.value === 'merge';
      // 預設「取代」：避免匯入的資料混進雲端或範例資料，看不出來
      var base = (merge && !S.isSample) ? S.ds : { configs: {}, events: [] };
      // 統計匯入資料中的 組別×場次，自動選事件最多的那一組顯示
      var cnt = {};
      r.events.forEach(function (e) { var k = e.group_id + '|' + e.round_id; cnt[k] = (cnt[k] || 0) + 1; });
      var combos = Object.keys(cnt).map(function (k) { var p2 = k.split('|'); return { group: p2[0], round: p2[1], n: cnt[k] }; })
        .sort(function (a, b) { return a.group.localeCompare(b.group) || D().utils.roundSortKey(a.round) - D().utils.roundSortKey(b.round); });
      var best = combos.slice().sort(function (a, b) { return b.n - a.n; })[0];
      if (S.locked) { S.locked = false; }
      S.group = best.group; S.round = best.round;
      S.importReport = { added: r.events.length, issues: issues, combos: combos, fileName: fileName };
      setDataset(D().mergeEvents(base, r.events), false);
      showImport({ added: r.events.length, errors: errors, issues: issues });
      openDrawer(false);
      if (window.IEViews && window.IEViews.current() !== 'dashboard') window.IEViews.show('dashboard', true);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      toast('匯入完成：顯示 ' + best.group + '・' + (best.round === 'OFFICIAL' ? '正式' : best.round));
    } catch (e) { console.error(e); showImport({ errors: ['匯入失敗：' + e.message] }); }
  }
  function readFile(file) {
    var rd = new FileReader();
    rd.onload = function () { importText(String(rd.result).replace(/^\uFEFF/, ''), file.name); };
    rd.onerror = function () { showImport({ errors: ['檔案讀取失敗'] }); };
    rd.readAsText(file, 'utf-8');
  }

  /* ---------- export ---------- */
  function baseName() { return (S.group || 'NA') + '_' + (S.round || 'NA'); }
  function updateExportName() { $('expName').textContent = '檔名前綴：' + baseName(); }
  function download(name, text, mime) {
    var blob = new Blob([text], { type: mime });
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 200);
  }
  function doExport(kind) {
    if (!S.analysis) { toast('尚無資料可匯出'); return; }
    try {
      if (kind === 'events') download(baseName() + '_events.csv', D().exportEventsCSV(S.analysis.events), 'text/csv;charset=utf-8');
      else if (kind === 'wip') download(baseName() + '_wip_timeline.csv', D().exportWipCSV(S.analysis), 'text/csv;charset=utf-8');
      else download(baseName() + '_relay3.json', D().exportRelayJSON(S.ds, S.group, S.round, S.analysis), 'application/json');
    } catch (e) { toast('匯出失敗：' + e.message); }
  }

  /* ---------- binding ---------- */
  function rerenderCharts() {
    if (!S.analysis) return;
    renderWipActive();
    guard('拓撲', 'topoBox', renderTopo);
    guard('CT/等待/稼動率圖', 'cvCTUtil', function () { C().renderCTUtil($('cvCTUtil'), S.analysis); });
  }
  function bind() {
    $('groupSelect').addEventListener('change', function (e) { if (S.locked) return; S.group = e.target.value; S.round = null; refresh(); });
    $('roundSeg').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-round]'); if (!b || b.disabled || S.locked) return;
      S.round = b.getAttribute('data-round'); refresh();
    });
    $('lockBtn').addEventListener('click', function () { S.locked = !S.locked; renderControls(); writeURL(); });
    $('refreshBtn').addEventListener('click', function () {
      if (S.source === 'cloud') syncCloud(true); else { refresh(); toast('已更新'); }
    });
    $('cloudConnect').addEventListener('click', function () {
      var cfg = { url: $('cloudUrl').value.trim(), key: $('cloudKey').value.trim(), pollSec: Math.max(0, Number($('cloudPoll').value) || 0), enabled: true };
      if (!/^https:\/\/[^/]+$/.test(cfg.url.replace(/\/+$/, ''))) { setCloudErr('URL 格式應為 https://xxxx.supabase.co'); return; }
      if (!cfg.key) { setCloudErr('請填入 key'); return; }
      W().saveSettings(cfg); S.cloud.sig = ''; syncCloud(true, true);
    });
    $('cloudReset').addEventListener('click', function () {
      var d = W().DEFAULTS; W().saveSettings({ url: d.url, key: d.key, pollSec: d.pollSec, enabled: true });
      fillCloudForm(); toast('已還原預設連線');
    });
    $('themeBtn').addEventListener('click', function () { applyTheme(S.theme === 'dark' ? 'light' : 'dark'); rerenderCharts(); });
    $('dataBtn').addEventListener('click', function () { openDrawer(true); });
    if ($('importQuick')) $('importQuick').addEventListener('click', function () { openDrawer(true); setTimeout(function () { var z = $('dropZone'); if (z) z.focus(); }, 260); });
    $('importReport').addEventListener('click', function (e) {
      var c = e.target.closest('.combo');
      if (c) { select(c.getAttribute('data-g'), c.getAttribute('data-r')); return; }
      var g = e.target.closest('[data-go]');
      if (g && window.IEViews) { window.IEViews.show(g.getAttribute('data-go'), true); window.scrollTo(0, 0); return; }
      if (e.target.closest('[data-close]')) { S.importReport = null; renderImportReport(); }
    });
    document.addEventListener('click', function (e) {
      var b = e.target.closest('[data-open-import]'); if (b) openDrawer(true);
    });
    $('dataClose').addEventListener('click', function () { openDrawer(false); });
    $('drawerMask').addEventListener('click', function () { openDrawer(false); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') openDrawer(false); });
    $('wipTabs').addEventListener('click', function (e) {
      var b = e.target.closest('.tab'); if (!b) return;
      S.tab = b.getAttribute('data-tab'); renderWipActive();
    });
    $('banner').addEventListener('click', function (e) {
      var d = e.target.closest('[data-dismiss]'), all = e.target.closest('[data-dismiss-all]');
      if (d) { S.dismissed[d.getAttribute('data-dismiss')] = 1; guard('橫幅', 'banner', renderBanner); }
      if (all) { (S.analysis.alerts || []).forEach(function (x) { S.dismissed[alertKey(x)] = 1; }); guard('橫幅', 'banner', renderBanner); }
    });
    $('stationTable').addEventListener('click', function (e) {
      var th = e.target.closest('th[data-sort]'); if (!th) return;
      var k = th.getAttribute('data-sort');
      S.sort = { key: k, dir: S.sort.key === k ? -S.sort.dir : 1 };
      guard('站別表', 'stationTable', renderStationTable);
    });
    $('eventFilters').addEventListener('click', function (e) {
      var s = e.target.closest('[data-st]'), k = e.target.closest('[data-kind]');
      if (s) { var id = s.getAttribute('data-st'); S.f.stations[id] = !S.f.stations[id]; s.classList.toggle('on', !!S.f.stations[id]); guard('事件明細', 'eventTable', renderEvents); }
      if (k) { var kk = k.getAttribute('data-kind'); S.f.kinds[kk] = !S.f.kinds[kk]; k.classList.toggle('on', !!S.f.kinds[kk]); guard('事件明細', 'eventTable', renderEvents); }
    });
    var deb;
    $('fSearch').addEventListener('input', function (e) { S.f.q = e.target.value; clearTimeout(deb); deb = setTimeout(function () { guard('事件明細', 'eventTable', renderEvents); }, 150); });
    $('fFrom').addEventListener('change', function (e) { S.f.from = e.target.value; guard('事件明細', 'eventTable', renderEvents); });
    $('fTo').addEventListener('change', function (e) { S.f.to = e.target.value; guard('事件明細', 'eventTable', renderEvents); });
    $('fReset').addEventListener('click', function () {
      S.f = { stations: {}, kinds: {}, q: '', from: '', to: '' };
      $('fSearch').value = ''; $('fFrom').value = ''; $('fTo').value = '';
      guard('事件篩選', 'fStations', renderFilterChips); guard('事件明細', 'eventTable', renderEvents);
    });
    $('expEvents').addEventListener('click', function () { doExport('events'); });
    $('expWip').addEventListener('click', function () { doExport('wip'); });
    $('expRelay').addEventListener('click', function () { doExport('relay'); });
    $('loadSample').addEventListener('click', function () { setDataset(D().generateSample(), true); showImport({ errors: [] }); toast('已載入範例資料'); });
    $('clearData').addEventListener('click', function () { setDataset(D().generateSample(), true); toast('已清除並還原範例'); });
    $('importBtn').addEventListener('click', function () {
      var t = $('pasteArea').value; if (!t.trim()) { showImport({ errors: ['請先貼上內容'] }); return; }
      importText(t);
    });
    $('fileInput').addEventListener('change', function (e) { if (e.target.files[0]) readFile(e.target.files[0]); e.target.value = ''; });
    var dz = $('dropZone');
    ['dragenter', 'dragover'].forEach(function (n) { dz.addEventListener(n, function (e) { e.preventDefault(); dz.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (n) { dz.addEventListener(n, function (e) { e.preventDefault(); dz.classList.remove('over'); }); });
    dz.addEventListener('drop', function (e) { var f = e.dataTransfer && e.dataTransfer.files[0]; if (f) readFile(f); });
  }

  // 離線時的備用資料：優先用 G03 實測快照（js/g03snapshot.js），沒有才用程式產生的範例
  function fallbackDS() {
    var snap = window.IE_G03_SNAPSHOT;
    if (snap) {
      try {
        var r = D().rowsToEvents(D().parseTable(snap.csv).rows);
        return { configs: JSON.parse(JSON.stringify(snap.configs)), events: r.events };
      } catch (e) { console.error(e); }
    }
    return D().generateSample();
  }
  function init() {
    initTheme();
    bind();
    var url = readURL();
    S.locked = url.lock;
    var stored = loadStored();
    var useCloud = W() && W().getSettings().enabled && !stored;
    if (stored) { S.ds = stored; S.isSample = false; S.source = 'import'; }
    else if (useCloud) { S.ds = { configs: {}, events: [] }; S.isSample = false; S.source = 'cloud'; }
    else { S.ds = fallbackDS(); S.isSample = true; S.source = 'sample'; }
    S.pendingURL = url;
    ensureSelection(url);
    fillCloudForm();
    refresh();
    if (useCloud) syncCloud(false, true);
  }

  /* ---------- 雲端（Supabase 唯讀）---------- */
  function W() { return window.IECloud; }
  function fillCloudForm() {
    if (!W()) return;
    var s = W().getSettings();
    $('cloudUrl').value = s.url; $('cloudKey').value = s.key; $('cloudPoll').value = s.pollSec;
    renderCloudUI();
  }
  function stopCloudPoll() { if (S.cloud.timer) { clearInterval(S.cloud.timer); S.cloud.timer = null; } }
  function startCloudPoll() {
    stopCloudPoll();
    var sec = W().getSettings().pollSec;
    if (sec > 0) S.cloud.timer = setInterval(function () { if (!document.hidden) syncCloud(false); }, sec * 1000);
  }
  function setCloudErr(msg) { S.cloud.err = msg; renderCloudUI(); }
  function renderCloudUI() {
    var b = $('cloudBadge'), st = $('cloudStatus'), c = S.cloud;
    var on = S.source === 'cloud';
    b.hidden = !on;
    b.className = 'badge cloud' + (c.busy ? ' busy' : '') + (c.err ? ' err' : '');
    b.textContent = c.err ? '☁ 雲端連線失敗' : (c.busy && !c.at ? '☁ 連線中…' : '☁ 雲端同步' + (c.at ? ' · ' + c.at.toLocaleTimeString('zh-TW', { hour12: false }) : ''));
    if (!st) return;
    var h = '';
    if (c.err) h += '<div class="bad">✕ ' + esc(c.err) + '</div>';
    if (c.info) h += '<div class="ok">✓ 上次同步 ' + esc(c.at.toLocaleTimeString('zh-TW', { hour12: false })) + '：事件 ' + c.info.raw.events + ' 筆、拓撲 ' + c.info.raw.flows + ' 列、WIP 設定 ' + c.info.raw.wips + ' 列（' + c.info.ms + ' ms）</div>';
    if (c.info && c.info.errors.length) h += '<div class="bad">' + c.info.errors.length + ' 筆資料格式異常已略過</div>';
    if (on && S.cloud.timer) h += '<div class="muted">每 ' + W().getSettings().pollSec + ' 秒自動同步（分頁在背景時暫停）</div>';
    if (!on) h += '<div class="muted">目前使用離線資料；按「連線並同步」切換回雲端。</div>';
    st.innerHTML = h;
  }
  // 防閃爍：資料簽章沒變就不重繪
  function dsSignature(ds) {
    var ev = ds.events, last = '';
    for (var i = 0; i < ev.length; i++) if (ev[i].finish_time > last) last = ev[i].finish_time;
    return ev.length + '|' + last + '|' + JSON.stringify(ds.configs).length;
  }
  function syncCloud(manual, first) {
    if (!W() || S.cloud.busy) return;
    S.cloud.busy = true; S.cloud.err = null; renderCloudUI();
    W().fetchDataset().then(function (res) {
      S.cloud.busy = false; S.cloud.at = new Date(); S.cloud.info = res;
      var sig = dsSignature(res.ds), changed = sig !== S.cloud.sig || S.source !== 'cloud';
      S.cloud.sig = sig;
      if (changed) {
        try { localStorage.removeItem(LS_DATA); } catch (e) {}
        S.ds = res.ds; S.isSample = false; S.source = 'cloud'; S.importReport = null;
        if (first && S.pendingURL) ensureSelection(S.pendingURL);
        refresh();
      } else { $('lastUpdated').textContent = S.cloud.at.toLocaleTimeString('zh-TW', { hour12: false }); }
      if (first || !S.cloud.timer) startCloudPoll();
      renderCloudUI();
      if (manual) toast(changed ? '已從雲端同步最新資料' : '雲端資料無變動');
    }).catch(function (e) {
      console.error(e);
      S.cloud.busy = false; S.cloud.err = (e && e.message) || '連線失敗';
      if (first && !S.ds.events.length) {   // 第一次就失敗：退回範例資料，畫面不留白
        S.ds = fallbackDS(); S.isSample = true; S.source = 'sample';
        refresh(); toast(window.IE_G03_SNAPSHOT ? '雲端連線失敗，改顯示 G03 實測資料快照' : '雲端連線失敗，已改用範例資料');
      } else if (manual) toast('雲端同步失敗：' + S.cloud.err);
      renderCloudUI();
    });
  }

  function select(g, r) {
    if (S.locked) { toast('已鎖定組別場次，請先解除鎖定'); return; }
    S.group = g; S.round = r; refresh();
  }
  window.IEApp = {
    init: init, refresh: refresh, state: S, syncCloud: function () { syncCloud(false); },
    select: select, setDataset: setDataset, openDrawer: openDrawer, toast: toast,
    // 給其他頁面：把一批事件（例如現場實作）放進分析資料並切過去
    addEvents: function (events, configs, g, r) {
      var base = S.isSample ? { configs: {}, events: [] } : S.ds;
      var ds = D().mergeEvents(base, events);
      if (configs) Object.keys(configs).forEach(function (k) { ds.configs[k] = configs[k]; });
      S.group = g; S.round = r; S.locked = false;
      setDataset(ds, false);
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
