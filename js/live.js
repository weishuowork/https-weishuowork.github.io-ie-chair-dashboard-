/* IE Chair 監控中心 — live.js（V3 新增）：「⏱ 現場實作」頁
 * 兩種模式：📱 QR 掃碼（正式現場：各站手機掃 QR 計時、寫入 Supabase，本頁即時看板，見 liveqr.js）；
 * 🖥 單機計時（備援／練習）：一台平板或電腦直接記錄每站的開工／完工，
 * 即時顯示：各站狀態（作業中／等料／被擋）、站前 WIP、產出與目標、實際節拍、瓶頸，以及即時圖表。
 * 結束後一鍵送到分析儀表板（或匯出 CSV、可選擇同步寫入 Supabase）。
 *
 * 規則（與 QR 計時同口徑）：
 *   - 非起始站：站前 WIP = 上游完工數 − 本站開工數；WIP = 0 時不能開工（等料）。
 *   - WIP 上限：下游站前 WIP ≥ 上限時，上游不能開工（被下游擋住）。
 *   - 產品編號：每個起始站各自依序編號（TEST{n}-P001…；正式場為 P001…），下游依先進先出接手。
 * 快捷鍵：數字鍵 1~9 = 第 n 站 開工／完工。資料存在瀏覽器（重新整理不會遺失）。
 */
(function () {
  'use strict';
  var LS = 'ie_live_v2';
  var ROUNDS = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10', 'OFFICIAL'];
  var L = null, tick = null, lastSig = '', root = null;

  function $(id) { return document.getElementById(id); }
  function esc(s) { return window.IEData.escapeHTML(s); }
  function f1(v, d) { return (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d == null ? 1 : d); }
  function mmss(sec) { sec = Math.max(0, Math.floor(sec || 0)); var m = Math.floor(sec / 60), s = sec % 60; return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s; }
  function toast(m) { if (window.IEApp) window.IEApp.toast(m); }
  function lab(r) { return r === 'OFFICIAL' ? '正式' : r; }

  // 基準流程（G03・T1）：ST01~ST04 各自做一支椅腳 → ST05 把 4 支組合 → ST06 → ST07 → 終點
  var ALL_ST = ['ST01', 'ST02', 'ST03', 'ST04', 'ST05', 'ST06', 'ST07', 'ST08', 'ST09', 'ST10'];
  function baseline() {
    var names = { ST01: '組裝椅腳 1', ST02: '組裝椅腳 2', ST03: '組裝椅腳 3', ST04: '組裝椅腳 4', ST05: '4 支椅腳卡好', ST06: '鎖螺絲', ST07: '裝中間 H 桿' };
    return {
      stations: Object.keys(names).map(function (id) { return { id: id, name: names[id], limit: 0, init: 0 }; }),
      edges: [['ST01', 'ST05'], ['ST02', 'ST05'], ['ST03', 'ST05'], ['ST04', 'ST05'], ['ST05', 'ST06'], ['ST06', 'ST07'], ['ST07', null]].map(function (e) { return { from: e[0], to: e[1] }; })
    };
  }
  function blank() {
    var b = baseline();
    return { group: 'G03', round: 'T1', target: 4, cloud: false, running: false, stations: b.stations, edges: b.edges, events: [], active: {}, seq: {}, cloudErr: 0, undo: [] };
  }
  function load() {
    try { L = JSON.parse(localStorage.getItem(LS) || 'null'); } catch (e) { L = null; }
    if (!L || !L.stations) L = blank();
    // 舊版沒有流向（預設串聯）且沒有紀錄 → 改用基準流程
    if ((!L.edges || !L.edges.length) && !L.events.length) { var b = baseline(); L.stations = b.stations; L.edges = b.edges; L.group = 'G03'; }
  }
  function save() { try { localStorage.setItem(LS, JSON.stringify(L)); } catch (e) {} }
  function edges() {
    return L.edges || [];
  }
  function ups(id) { return edges().filter(function (e) { return e.to === id; }).map(function (e) { return e.from; }); }
  function downs(id) { return edges().filter(function (e) { return e.from === id && e.to; }).map(function (e) { return e.to; }); }

  /* ---------- 狀態推算 ---------- */
  function stats() {
    var o = {};
    L.stations.forEach(function (s) { o[s.id] = { fin: [], started: 0, prodN: 0, ctSum: 0, lastCT: 0, scrap: 0, rework: 0 }; });
    L.events.forEach(function (e) {
      var x = o[e.station_id]; if (!x) return;
      if (e.event_kind === 'PRODUCTION') { x.fin.push(e.product_id); x.started++; x.prodN++; x.ctSum += e.duration_sec; x.lastCT = e.duration_sec; }
      else if (e.event_kind === 'SCRAP') { x.started++; x.scrap++; }
      else if (e.event_kind === 'REWORK') x.rework++;
    });
    Object.keys(L.active).forEach(function (id) { if (o[id]) o[id].started++; });
    L.stations.forEach(function (s) {
      var x = o[s.id], u = ups(s.id);
      x.source = !u.length;
      x.wip = x.source ? null : Math.max(0, (+s.init || 0) + Math.min.apply(null, u.map(function (k) { return o[k] ? o[k].fin.length : 0; })) - x.started);
      x.avgCT = x.prodN ? x.ctSum / x.prodN : 0;
    });
    // 站前 WIP 不含正在做的那件：上游完工 − 本站開工（含進行中）
    L.stations.forEach(function (s) {
      var x = o[s.id];
      x.blockedBy = downs(s.id).filter(function (d) { var lim = (L.stations.filter(function (z) { return z.id === d; })[0] || {}).limit || 0; return lim > 0 && o[d].wip >= lim; });
      x.state = L.active[s.id] ? 'busy' : x.blockedBy.length ? 'blocked' : (!x.source && x.wip <= 0) ? 'starved' : 'ready';
    });
    return o;
  }
  function nextPid(s, o) {
    var u = ups(s.id);
    if (!u.length) { var n = (L.seq[s.id] || 0) + 1; return { pid: (L.round === 'OFFICIAL' ? 'P' : 'TEST' + L.round.slice(1) + '-P') + ('00' + n).slice(-3), n: n }; }
    // 先進先出：取第一個上游已完工、本站還沒開工的產品
    var x = o[s.id], list = o[u[0]].fin, k = x.started - (+s.init || 0);
    return { pid: k < 0 ? '初始備料 ' + (x.started + 1) : (list[k] || ('P?' + (x.started + 1))) };
  }

  /* ---------- 動作 ---------- */
  function ensureRunning() { if (!L.running) { L.running = true; renderSetupLock(); } }
  function addEvent(sid, kind, t0, t1, pid, reason) {
    var e = {
      id: 'live_' + L.group + '_' + L.round + '_' + sid + '_' + t0 + '_' + kind + '_' + Math.floor(Math.random() * 1e6),
      group_id: L.group, round_id: L.round, product_id: pid, station_id: sid,
      start_time: new Date(t0).toISOString(), finish_time: new Date(t1).toISOString(),
      duration_sec: Math.round((t1 - t0) / 10) / 100, event_kind: kind, reason: reason || ''
    };
    L.events.push(e); L.undo.push({ type: 'event', id: e.id, active: L.active[sid] ? JSON.parse(JSON.stringify(L.active[sid])) : null, sid: sid });
    if (L.cloud) pushCloud(e);
    return e;
  }
  function act(sid, what) {
    var s = L.stations.filter(function (z) { return z.id === sid; })[0]; if (!s) return;
    var o = stats(), x = o[sid], now = Date.now(), a = L.active[sid];
    if (what === 'toggle') what = a ? 'finish' : 'start';
    if (what === 'start') {
      if (a) return;
      if (x.state === 'starved') { beep(220); return toast(sid + ' 等料中：上游還沒有完成的件'); }
      if (x.state === 'blocked') { beep(220); return toast(sid + ' 被擋住：' + x.blockedBy.join('、') + ' 站前已達 WIP 上限'); }
      ensureRunning();
      var np = nextPid(s, o);
      if (np.n) L.seq[sid] = np.n;
      L.active[sid] = { pid: np.pid, t0: now };
      L.undo.push({ type: 'start', sid: sid, n: np.n });
      beep(660);
    } else if (!a) {
      return toast(sid + ' 尚未開工');
    } else if (what === 'finish') {
      addEvent(sid, 'PRODUCTION', a.t0, now, a.pid); delete L.active[sid]; beep(880);
    } else if (what === 'rework') {
      return dlg({ title: sid + ' 重工原因', input: '例如：螺絲滑牙', quick: ['螺絲滑牙', '孔位偏移', '零件刮傷', '組裝錯誤'] }, function (r1) {
        if (r1 == null) return;
        addEvent(sid, 'REWORK', a.t0, now, a.pid, r1 || '未註明'); L.active[sid] = { pid: a.pid, t0: now }; save(); renderBoard(true);
      });
    } else if (what === 'scrap') {
      return dlg({ title: sid + ' 報廢原因（這件不會往下游）', input: '例如：板材破裂', quick: ['板材破裂', '尺寸不符', '零件損壞'] }, function (r2) {
        if (r2 == null) return;
        addEvent(sid, 'SCRAP', a.t0, now, a.pid, r2 || '未註明'); delete L.active[sid]; save(); renderBoard(true);
      });
    } else if (what === 'cancel') {
      return dlg({ title: '取消 ' + sid + ' 這次開工？（不記錄）', ok: '取消這次開工' }, function (y) {
        if (y == null) return;
        delete L.active[sid]; if (!ups(sid).length && L.seq[sid]) L.seq[sid]--; save(); renderBoard(true);
      });
    }
    save(); renderBoard(true);
  }
  function alertAt(sid) {
    var now = Date.now();
    dlg({ title: sid + ' 異常／警示', input: '例如：缺料、工具壞了', quick: ['缺料', '工具異常', '需要支援'] }, function (r) {
      if (!r) return;
      ensureRunning(); addEvent(sid, 'ALERT', now, now, '', r); save(); renderBoard(true);
    });
  }
  function undo() {
    var u = L.undo.pop(); if (!u) return toast('沒有可復原的動作');
    if (u.type === 'start') { delete L.active[u.sid]; if (u.n) L.seq[u.sid] = u.n - 1; }
    else { L.events = L.events.filter(function (e) { return e.id !== u.id; }); if (u.active) L.active[u.sid] = u.active; }
    save(); renderBoard(true); toast('已復原上一個動作');
  }
  var actx = null;
  function beep(freq) {
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); var o = actx.createOscillator(), g = actx.createGain(); o.frequency.value = freq; g.gain.value = 0.06; o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + 0.08); } catch (e) {}
  }
  function pushCloud(e) {
    if (!window.IESB) return;
    var status = e.event_kind === 'PRODUCTION' ? 'COMPLETED' : e.event_kind + ':' + (e.reason || '');
    window.IESB.post('event', { group_id: e.group_id, product_id: e.product_id, station_id: e.station_id === 'ALL' ? '全線' : e.station_id, start_time: e.start_time, finish_time: e.finish_time, duration_sec: e.duration_sec, status: status })
      .catch(function (err) { L.cloudErr = (L.cloudErr || 0) + 1; save(); toast('雲端寫入失敗（資料仍存在本機）：' + (err && err.message || '')); });
  }

  /* ---------- 頁內對話框（取代 prompt／confirm，平板與嵌入頁面都能用） ---------- */
  function dlg(o, cb) {
    var host = document.fullscreenElement || document.getElementById('modalRoot') || document.body, w = document.createElement('div');
    w.className = 'lv-dlg-mask';
    w.innerHTML = '<div class="lv-dlg" role="dialog" aria-modal="true"><h3>' + esc(o.title) + '</h3>' + (o.text ? '<p class="muted">' + esc(o.text) + '</p>' : '') +
      (o.input != null ? '<input type="text" class="lv-dlg-in" placeholder="' + esc(o.input) + '">' + (o.quick ? '<div class="lv-dlg-q">' + o.quick.map(function (q) { return '<button type="button" class="combo" data-q="' + esc(q) + '">' + esc(q) + '</button>'; }).join('') + '</div>' : '') : '') +
      '<div class="row-btns"><button type="button" class="btn" data-x="0">返回</button><button type="button" class="btn primary" data-x="1">' + esc(o.ok || '確定') + '</button></div></div>';
    host.appendChild(w);
    var inp = w.querySelector('.lv-dlg-in');
    function done(ok) { w.remove(); cb(ok ? (inp ? inp.value.trim() : true) : null); }
    w.addEventListener('click', function (e) {
      var q = e.target.closest('[data-q]'); if (q) { inp.value = q.getAttribute('data-q'); return done(true); }
      var x = e.target.closest('[data-x]'); if (x) done(x.getAttribute('data-x') === '1'); else if (e.target === w) done(false);
    });
    w.addEventListener('keydown', function (e) { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
    setTimeout(function () { (inp || w.querySelector('[data-x="1"]')).focus(); }, 30);
  }

  /* ---------- 轉成分析資料 ---------- */
  function configObj() {
    return { stations: L.stations.map(function (s, i) { return { station_id: s.id, station_name: s.name, wip_limit: +s.limit || 0, init_wip: +s.init || 0, supply_mode: 'INFINITE' }; }), flow_edges: edges() };
  }
  function liveDataset() { var c = {}; c[L.group + '|' + L.round] = configObj(); return { configs: c, events: L.events.slice() }; }

  /* ---------- 畫面 ---------- */
  function skeleton() {
    root.innerHTML =
      '<div class="lv-mode" role="tablist"><button type="button" data-mode="qr">📱 QR 掃碼現場（正式，連雲端）</button><button type="button" data-mode="manual">🖥 單機計時（備援／練習）</button></div>' +
      '<div id="lvQrWrap"></div><div id="lvManual">' +
      '<section class="card live-setup" id="liveSetup"><div class="card-head"><h2>🛠️ 自訂工站前後流向關係（單機計時）</h2>' +
      '<div class="row-btns"><button id="lvTpl" class="btn small" type="button" title="ST01~ST04 各自做一支椅腳 → ST05 組合 → ST06 → ST07">套用 G03 基準流程</button>' +
      '<button id="lvFromDash" class="btn small" type="button">帶入儀表板目前組別的流程</button></div></div>' +
      '<div class="ctrl" style="margin-bottom:8px"><label class="field">組別 <input id="lvGroup" type="text" style="width:70px"></label>' +
      '<label class="field">場次 <select id="lvRound">' + ROUNDS.map(function (r) { return '<option value="' + r + '">' + lab(r) + '</option>'; }).join('') + '</select></label>' +
      '<label class="field">目標套數 <input id="lvTarget" type="number" min="0" style="width:64px"></label>' +
      '<label class="field" title="與 QR 計時相同格式寫入 js/config.js 的 Supabase"><input id="lvCloud" type="checkbox"> 同步寫入雲端資料庫</label></div>' +
      '<h3 class="lv-h3">① 工站流向</h3><div id="lvEdges" class="lv-edges"></div>' +
      '<div class="row-btns"><button id="lvAddEdge" class="btn small" type="button">＋ 新增一條流向</button></div>' +
      '<h3 class="lv-h3">② 各工站投料設定 <span class="muted small" id="lvFeedN"></span></h3><div id="lvFeed" class="lv-feed"></div>' +
      '<div class="lv-chips" id="lvChips"></div>' +
      '<p class="hint" id="lvSetupHint"></p><div class="row-btns" id="lvUnlockRow" hidden><button id="lvUnlock" class="btn small" type="button">🔓 清除這次紀錄並解鎖設定</button></div></section>' +

      '<section class="card live-board"><div class="card-head"><h2 id="lvTitle">產線即時看板</h2>' +
      '<div class="row-btns"><button id="lvUndo" class="btn small" type="button">↶ 復原</button><button id="lvBig" class="btn small" type="button">⛶ 大螢幕</button>' +
      '<button id="lvExport" class="btn small" type="button">匯出 CSV</button><button id="lvReset" class="btn small" type="button">清除重來</button>' +
      '<button id="lvSend" class="btn primary small" type="button">✔ 結束並送到分析</button></div></div>' +
      '<div id="lvKpi" class="kpi-grid"></div><div id="lvGoal" class="goalbar"></div>' +
      '<div id="lvStations" class="lv-stations"></div>' +
      '<p class="hint">鍵盤：數字鍵 <b>1～9</b> ＝第 n 站 開工／完工。飢餓缺料（黃）或滿載阻塞（紫）時無法開工，與 QR 計時同規則。</p></section>' +

      '<div class="grid-2"><section class="card"><div class="card-head"><h2>即時 WIP 時間軸</h2></div><div class="chart-box"><canvas id="lvCvWip"></canvas></div></section>' +
      '<section class="card"><div class="card-head"><h2>即時 CT／等待／稼動率</h2></div><div class="chart-box"><canvas id="lvCvCT"></canvas></div></section></div>' +
      '<section class="card"><div class="card-head"><h2>最近紀錄</h2><span class="muted small" id="lvCount"></span></div><div class="table-scroll" style="max-height:260px"><table class="tbl" id="lvLog"></table></div></section></div>';
    root.querySelector('.lv-mode').addEventListener('click', function (e) {
      var b = e.target.closest('[data-mode]'); if (!b) return; setMode(b.getAttribute('data-mode'));
    });

    $('lvUnlock').addEventListener('click', function () { doReset(false); });
    $('lvTpl').addEventListener('click', function () {
      if (L.running) return;
      var bl = baseline(); L.stations = bl.stations; L.edges = bl.edges; L.group = 'G03';
      save(); renderSetup(); renderBoard(true); toast('已套用 G03 基準流程：ST01~ST04 各做一支椅腳 → ST05 組合 → ST06 → ST07');
    });
    // 流向編輯
    $('lvEdges').addEventListener('change', function (e) {
      var el = e.target, i = +el.getAttribute('data-e'), f = el.getAttribute('data-f'); if (L.running || isNaN(i) || !f) return;
      L.edges[i][f] = el.value === 'END' ? null : el.value; syncStations();
    });
    $('lvEdges').addEventListener('click', function (e) {
      var b = e.target.closest('[data-del]'); if (!b || L.running) return;
      L.edges.splice(+b.getAttribute('data-del'), 1); syncStations();
    });
    $('lvAddEdge').addEventListener('click', function () {
      if (L.running) return;
      var used = stationIds(), next = ALL_ST.filter(function (x) { return used.indexOf(x) < 0; })[0] || 'ST01';
      L.edges.push({ from: next, to: null }); syncStations();
    });
    $('lvFeed').addEventListener('change', function (e) {
      var el = e.target, id = el.getAttribute('data-id'), k = el.getAttribute('data-k'); if (L.running || !id) return;
      var st = L.stations.filter(function (z) { return z.id === id; })[0]; if (!st) return;
      st[k] = k === 'name' ? (el.value.trim() || id) : Math.max(0, Math.round(+el.value || 0));
      save(); renderSetup(); renderBoard(true);
    });
    $('lvFromDash').addEventListener('click', function () {
      if (L.running) return;
      var S = window.IEApp && window.IEApp.state; if (!S || !S.analysis) return toast('儀表板目前沒有工站資料');
      var a = S.analysis;
      var order = a.stations.slice().sort(function (p, q) { return p.layer - q.layer || p.station_id.localeCompare(q.station_id); });
      L.stations = order.map(function (s) { return { id: s.station_id, name: s.station_name, limit: s.wip_limit || 0, init: s.init_wip || 0 }; });
      L.edges = []; a.stations.forEach(function (s) { if (!s.downstream.length) L.edges.push({ from: s.station_id, to: null }); s.downstream.forEach(function (d) { L.edges.push({ from: s.station_id, to: d }); }); });
      L.group = S.group;
      // 預設選這一組還沒用過的場次，避免和既有資料混在一起
      var used = window.IEData.listRounds(S.ds, S.group);
      L.round = ROUNDS.filter(function (r) { return used.indexOf(r) < 0; })[0] || L.round;
      save(); renderSetup(); renderBoard(true); toast('已帶入 ' + S.group + ' 的 ' + L.stations.length + ' 站，場次設為 ' + lab(L.round));
    });
    ['lvGroup', 'lvRound', 'lvTarget', 'lvCloud'].forEach(function (id) {
      $(id).addEventListener('change', function () {
        if (id === 'lvTarget') L.target = +$(id).value || 0;
        else if (id === 'lvCloud') L.cloud = $(id).checked;
        else if (!L.running) { L.group = ($('lvGroup').value || 'G01').trim().toUpperCase(); L.round = $('lvRound').value; }
        save(); renderSetup(); renderBoard(true);
      });
    });
    $('lvStations').addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]'); if (!b) return;
      var sid = b.getAttribute('data-sid'), w = b.getAttribute('data-act');
      if (w === 'alert') alertAt(sid); else act(sid, w);
    });
    $('lvUndo').addEventListener('click', undo);
    $('lvBig').addEventListener('click', function () {
      var el = $('view-live');
      if (document.fullscreenElement) document.exitFullscreen(); else if (el.requestFullscreen) el.requestFullscreen().catch(function () { el.classList.toggle('bigscreen'); }); else el.classList.toggle('bigscreen');
    });
    $('lvExport').addEventListener('click', function () {
      if (!L.events.length) return toast('還沒有紀錄');
      var csv = window.IEData.exportEventsCSV(L.events), blob = new Blob([csv], { type: 'text/csv;charset=utf-8' }), a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'live_' + L.group + '_' + L.round + '_' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '') + '.csv';
      document.body.appendChild(a); a.click(); setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(a.href); }, 200);
    });
    function doReset(force) {
      if (L.events.length && !force) return dlg({ title: '清除這次現場實作的 ' + L.events.length + ' 筆紀錄？', text: '建議先匯出 CSV 或送到分析。', ok: '清除' }, function (y) { if (y != null) doReset(true); });
      var keep = { group: L.group, round: L.round, target: L.target, cloud: L.cloud, stations: L.stations, edges: L.edges };
      L = blank(); Object.keys(keep).forEach(function (k) { L[k] = keep[k]; }); save(); renderSetup(); renderBoard(true);
    }
    $('lvReset').addEventListener('click', function () { doReset(false); });
    $('lvSend').addEventListener('click', function () {
      if (!L.events.length) return toast('還沒有紀錄');
      var nAct = Object.keys(L.active).length, S = window.IEApp.state;
      var exist = S && !S.isSample ? S.ds.events.filter(function (e) { return e.group_id === L.group && e.round_id === L.round; }).length : 0;
      var warn = [];
      if (nAct) warn.push('還有 ' + nAct + ' 站正在作業，未完工的不會計入。');
      if (exist) warn.push(L.group + '・' + lab(L.round) + ' 在分析資料中已經有 ' + exist + ' 筆紀錄，送出後會混在一起（建議改用沒用過的場次）。');
      if (warn.length) return dlg({ title: '確定結束並送到分析？', text: warn.join(' '), ok: '仍要送出' }, function (y) { if (y != null) sendNow(); });
      sendNow();
    });
    function sendNow() {
      var ds = liveDataset();
      window.IEApp.addEvents(ds.events, ds.configs, L.group, L.round);
      L.running = false; save(); renderSetupLock();
      if (window.IEViews) window.IEViews.show('dashboard', true);
      toast('已送到分析儀表板：' + L.group + '・' + lab(L.round));
    }
    document.addEventListener('keydown', function (e) {
      var v = $('view-live'); if (!v || v.hidden || mode() !== 'manual') return;
      if (/INPUT|TEXTAREA|SELECT/.test((e.target && e.target.tagName) || '')) return;
      var n = parseInt(e.key, 10);
      if (n >= 1 && n <= 9 && L.stations[n - 1]) { e.preventDefault(); act(L.stations[n - 1].id, 'toggle'); }
    });
  }

  function stationIds() {
    var ids = [];
    (L.edges || []).forEach(function (e) { [e.from, e.to].forEach(function (x) { if (x && ids.indexOf(x) < 0) ids.push(x); }); });
    return ids.sort();
  }
  // 流向改了 → 依流向重建上線工站清單（保留原本的名稱、備料、上限）
  function syncStations() {
    var old = {}; L.stations.forEach(function (s) { old[s.id] = s; });
    L.stations = stationIds().map(function (id) { return old[id] || { id: id, name: id, limit: 0, init: 0 }; });
    save(); renderSetup(); renderBoard(true);
  }
  function renderSetup() {
    $('lvGroup').value = L.group; $('lvRound').value = L.round; $('lvTarget').value = L.target || ''; $('lvCloud').checked = !!L.cloud;
    var dis = L.running ? ' disabled' : '';
    function opts(sel, withEnd) {
      return ALL_ST.map(function (x) { return '<option value="' + x + '"' + (x === sel ? ' selected' : '') + '>' + x + '</option>'; }).join('') +
        (withEnd ? '<option value="END"' + (sel == null ? ' selected' : '') + '>🏁 終點（成品出口）</option>' : '');
    }
    $('lvEdges').innerHTML = (L.edges || []).map(function (e, i) {
      var bad = e.to && e.to === e.from;
      return '<div class="lv-edge' + (bad ? ' bad' : '') + '"><select data-e="' + i + '" data-f="from"' + dis + '>' + opts(e.from) + '</select>' +
        '<span class="lv-send">➡️ 送往 ➡️</span><select data-e="' + i + '" data-f="to"' + dis + '>' + opts(e.to, true) + '</select>' +
        '<button type="button" class="btn small icon" data-del="' + i + '" title="刪除這條流向"' + dis + '>🗑️</button></div>';
    }).join('') || '<div class="muted small">還沒有流向，按「＋ 新增一條流向」或「套用 G03 基準流程」。</div>';
    $('lvFeedN').textContent = '共 ' + L.stations.length + ' 組上線工站';
    $('lvFeed').innerHTML = L.stations.map(function (s) {
      var u = ups(s.id), d = downs(s.id);
      var head = '<div class="lv-feed-h"><b>' + (u.length ? '🧩 ' : '🔧 ') + esc(s.id) + '</b> <input data-id="' + esc(s.id) + '" data-k="name" value="' + esc(s.name) + '" style="width:150px"' + dis + '> ' +
        (u.length ? '<span class="muted small">後續工站（前一站的半成品進入）需前置工站：<b>' + esc(u.join(' + ')) + '</b></span>'
          : '<span class="muted small">獨立工站：自己製作零件，完成後送往 <b>' + esc(d.length ? d.join('、') : '終點') + '</b></span>') + '</div>';
      var body = u.length ? '<div class="lv-feed-b"><label class="field">📦 站前半成品初始備料 <input data-id="' + esc(s.id) + '" data-k="init" type="number" min="0" value="' + (+s.init || 0) + '" style="width:60px"' + dis + '> 套</label>' +
        '<label class="field">🛑 本站半成品 WIP 上限 <input data-id="' + esc(s.id) + '" data-k="limit" type="number" min="0" value="' + (+s.limit || 0) + '" style="width:60px"' + dis + '>（0＝不限）</label></div>' : '';
      return '<div class="lv-feed-row' + (u.length ? '' : ' src') + '">' + head + body + '</div>';
    }).join('');
    $('lvChips').innerHTML = '<span class="muted small">場次代碼：' + esc(L.group + '-' + L.round) + '</span>' + (L.edges || []).map(function (e) { return '<span class="chip">' + esc(e.from) + ' → ' + (e.to ? esc(e.to) : '終點') + '</span>'; }).join('');
    renderSetupLock();
  }
  function renderSetupLock() {
    // 沒有任何紀錄、也沒有站在作業 → 不鎖定（避免之前按過開工又取消後一直鎖住）
    L.running = !!(L.events.length || Object.keys(L.active).length);
    if ($('lvUnlockRow')) $('lvUnlockRow').hidden = !L.running;
    Array.prototype.forEach.call(document.querySelectorAll('#lvEdges select,#lvEdges button,#lvFeed input'), function (el) { el.disabled = !!L.running; });
    ['lvGroup', 'lvRound', 'lvFromDash', 'lvTpl', 'lvAddEdge'].forEach(function (id) { if ($(id)) $(id).disabled = !!L.running; });
    if ($('lvSetupHint')) $('lvSetupHint').innerHTML = L.running ? '🔴 已有 ' + L.events.length + ' 筆計時紀錄，流向設定暫時鎖定（避免中途改流程造成數據錯亂）。要修改請先按「✔ 結束並送到分析」或下方「清除這次紀錄並解鎖設定」。' : '設定好流向後，按任一站「▶ 開工」即開始記錄，設定會鎖定。WIP 上限 0＝不限制。';
  }

  function renderBoard(full) {
    if (!$('lvStations')) return;
    if (full) renderSetupLock();
    var o = stats(), now = Date.now();
    var times = L.events.map(function (e) { return Date.parse(e.start_time); }).concat(Object.keys(L.active).map(function (k) { return L.active[k].t0; }));
    var t0 = times.length ? Math.min.apply(null, times) : 0, elapsed = t0 ? (now - t0) / 1000 : 0;
    var exits = L.stations.filter(function (s) { return !downs(s.id).length; });
    var out = exits.reduce(function (t, s) { return t + o[s.id].fin.length; }, 0);
    var wipTot = L.stations.reduce(function (t, s) { return t + (o[s.id].wip || 0); }, 0) + Object.keys(L.active).length;
    var bn = null; L.stations.forEach(function (s) { var x = o[s.id]; if (x.prodN && (!bn || x.avgCT > o[bn].avgCT)) bn = s.id; });
    $('lvTitle').textContent = '產線即時看板：' + L.group + '・' + lab(L.round) + (L.running ? '　🔴 記錄中' : '');
    $('lvKpi').innerHTML =
      k('info', '經過時間', mmss(elapsed), '') + k(L.target && out >= L.target ? 'ok' : 'info', '產出' + (L.target ? '／目標' : ''), out + (L.target ? ' / ' + L.target : ''), '套') +
      k('info', '實際節拍', out ? f1(elapsed / out) : '—', '秒/套') + k('warn', '在製品（含作業中）', wipTot, '件') +
      k('purple', '目前瓶頸', bn ? bn : '—', bn ? ' ' + f1(o[bn].avgCT) + 's' : '') + k('info', '紀錄筆數', L.events.length, '筆');
    var pct = L.target ? Math.min(100, out / L.target * 100) : 0;
    $('lvGoal').innerHTML = L.target ? '<div class="gbar big"><i style="width:' + pct + '%"></i></div><span class="muted small">達成 ' + f1(pct, 0) + '%' + (out && out < L.target ? '，以目前節拍約再 ' + mmss((L.target - out) * elapsed / out) : '') + '</span>' : '';

    // 工站順序圖（與「生產監控」的 WIP 即時看板同樣式）：依流程層級分欄，欄與欄之間以箭頭連接
    var LBL = { busy: '作業中', ready: '流暢正常', starved: '飢餓缺料', blocked: '滿載阻塞' };
    var layer = {}, guard = 0, changed = true;
    L.stations.forEach(function (s) { layer[s.id] = 0; });
    while (changed && guard++ < 50) {
      changed = false;
      edges().forEach(function (e) { if (e.to && layer[e.to] != null && layer[e.from] != null && layer[e.to] < layer[e.from] + 1) { layer[e.to] = layer[e.from] + 1; changed = true; } });
    }
    var cols = [];
    L.stations.forEach(function (s, i) { var l = layer[s.id] || 0; (cols[l] = cols[l] || []).push({ s: s, i: i }); });
    // 卡片樣式與「工站順序圖與在製品（WIP）即時看板」相同，下方多了計時與按鈕
    function card(s, i) {
      var x = o[s.id], a = L.active[s.id], lim = +s.limit || 0, u = ups(s.id), d = downs(s.id), merge = u.length > 1, unit = merge ? '套' : '件';
      var cls = a ? 'busy' : s.id === bn ? 'bn' : x.state === 'blocked' ? 'blocked' : x.state === 'starved' ? 'starved' : 'ok';
      var lines = [];
      if (x.source) lines.push('<span class="fb-i">📥</span> 原料/零件: 無限供應 (無WIP限制)');
      else lines.push('<span class="fb-i">📥</span> 半成品: ' + x.wip + unit + ' ➔ 可開工: ' + x.wip + unit + (lim ? '（上限 ' + lim + '）' : ''));
      var waitAfter = d.length ? Math.max(0, x.fin.length - Math.min.apply(null, d.map(function (k) { return o[k].started; }))) : null;
      if (d.length) lines.push('<span class="fb-i">📤</span> 累計完工: ' + x.prodN + ' 件 (站後待領: ' + waitAfter + ' 件)');
      else lines.push('<span class="fb-i">🏁</span> 總成品: ' + x.prodN + ' 件');
      if (s.id === bn) lines.push('<span class="fb-bn">🚨 瓶頸站 (CT: ' + f1(x.avgCT) + 's)</span>');
      if (a) lines.push('<span class="fb-i">⏱</span> 作業中 <b data-timer="' + esc(s.id) + '">' + mmss((now - a.t0) / 1000) + '</b>（' + esc(a.pid) + '）');
      else if (x.state === 'blocked') lines.push('<span class="fb-i">⛔</span> 下游 ' + esc(x.blockedBy.join('、')) + ' 已達 WIP 上限');
      return '<div class="fb-card lv-card ' + cls + '"><div class="fb-id"><span class="lv-key">' + (i + 1) + '</span> ' + esc(s.id) + '</div>' +
        lines.map(function (l) { return '<div class="fb-line">' + l + '</div>'; }).join('') +
        '<div class="fb-flow">⬅ ' + (u.length ? esc(u.join(', ')) : '起點') + '　➔ ' + (d.length ? esc(d.join(', ')) : '成品出口') + '</div>' +
        '<div class="lv-btns">' + (a
          ? '<button class="btn primary big" data-act="finish" data-sid="' + esc(s.id) + '">■ 完工</button><button class="btn small" data-act="rework" data-sid="' + esc(s.id) + '">↺ 重工</button><button class="btn small" data-act="scrap" data-sid="' + esc(s.id) + '">✕ 報廢</button><button class="btn small" data-act="cancel" data-sid="' + esc(s.id) + '">取消</button>'
          : '<button class="btn primary big" data-act="start" data-sid="' + esc(s.id) + '"' + (x.state === 'ready' ? '' : ' disabled') + '>▶ 開工</button>') +
        '<button class="btn small" data-act="alert" data-sid="' + esc(s.id) + '" title="記錄異常">⚠</button></div></div>';
    }
    var flows = edges().filter(function (e) { return e.to; }).map(function (e) { return esc(e.from) + ' ➔ ' + esc(e.to); });
    $('lvStations').innerHTML = '<div class="fb-legend"><span class="g">綠燈：流暢正常 (物料充足)</span><span class="y">黃燈：飢餓缺料 (站前為 0 件/套)</span><span class="p">紫燈：滿載阻塞 (站後待領達 WIP 上限)</span><span class="r">紅燈：瓶頸站 (該組 Cycle Time 最大值)</span><span class="b">藍：作業中</span></div>' +
      '<div class="fb-cols">' + cols.map(function (c, ci) {
        return (ci ? '<div class="fb-arrow">➔</div>' : '') + '<div class="fb-col">' + c.map(function (z) { return card(z.s, z.i); }).join('') + '</div>';
      }).join('') + '</div><div class="fb-foot">流向：' + flows.join('<span class="fb-sep">　｜　</span>') + '</div>';

    // 圖表與紀錄：只在資料變動時重畫
    var sig = L.events.length + '|' + Object.keys(L.active).join(',') + '|' + L.stations.length;
    if (full || sig !== lastSig) {
      lastSig = sig;
      $('lvCount').textContent = '共 ' + L.events.length + ' 筆' + (L.cloud ? '（同步雲端' + (L.cloudErr ? '，失敗 ' + L.cloudErr + ' 筆' : '') + '）' : '');
      var KL = { PRODUCTION: '完工', REWORK: '重工', SCRAP: '報廢', ALERT: '異常' };
      $('lvLog').innerHTML = '<thead><tr><th>時間</th><th>工站</th><th>產品</th><th>類型</th><th class="num">工時 s</th><th>原因</th></tr></thead><tbody>' +
        L.events.slice(-30).reverse().map(function (e) { return '<tr><td>' + new Date(e.finish_time).toLocaleTimeString('zh-TW', { hour12: false }) + '</td><td>' + esc(e.station_id) + '</td><td>' + esc(e.product_id) + '</td><td>' + KL[e.event_kind] + '</td><td class="num">' + f1(e.duration_sec) + '</td><td>' + esc(e.reason) + '</td></tr>'; }).join('') + '</tbody>';
      try {
        if (L.events.length && window.IECharts) {
          var an = window.IEData.analyze(liveDataset(), L.group, L.round);
          window.IECharts.renderWipTimeline($('lvCvWip'), an);
          window.IECharts.renderCTUtil($('lvCvCT'), an);
        }
      } catch (err) { console.error(err); }
    }
  }
  function k(cls, lbl, val, unit) { return '<div class="kpi ' + cls + '"><div class="lbl">' + lbl + '</div><div class="val">' + val + '<small>' + unit + '</small></div></div>'; }

  function mode() { try { return localStorage.getItem('ie_live_mode') || 'qr'; } catch (e) { return 'qr'; } }
  function setMode(m) {
    try { localStorage.setItem('ie_live_mode', m); } catch (e) {}
    applyMode();
  }
  function applyMode() {
    var m = mode();
    Array.prototype.forEach.call(root.querySelectorAll('.lv-mode [data-mode]'), function (b) { b.classList.toggle('on', b.getAttribute('data-mode') === m); });
    $('lvQrWrap').hidden = m !== 'qr'; $('lvManual').hidden = m === 'qr';
    if (m === 'qr') { if (window.IELiveQR) window.IELiveQR.render($('lvQrWrap')); }
    else renderBoard(true);
  }
  function render() {
    root = $('view-live'); if (!root) return;
    if (!L) load();
    if (!$('lvStations')) { skeleton(); renderSetup(); }
    applyMode();
    if (!tick) tick = setInterval(function () {
      var v = $('view-live'); if (!v || v.hidden || mode() !== 'manual') return;
      var now = Date.now();
      Object.keys(L.active).forEach(function (id) { var el = document.querySelector('[data-timer="' + id + '"]'); if (el) el.textContent = mmss((now - L.active[id].t0) / 1000); });
    }, 250);
    if (!render._slow) render._slow = setInterval(function () { var v = $('view-live'); if (v && !v.hidden && mode() === 'manual') renderBoard(false); }, 3000);
  }

  document.addEventListener('ie:view', function (e) { if (e.detail.view === 'live') setTimeout(render, 0); });
  document.addEventListener('ie:selection', function () { var v = $('view-live'); if (v && !v.hidden && root && mode() === 'qr' && window.IELiveQR) window.IELiveQR.render($('lvQrWrap')); });
  window.IELive = { render: render, state: function () { return L; } };
})();
