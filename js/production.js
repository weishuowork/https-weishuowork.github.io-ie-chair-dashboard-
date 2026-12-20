/* 生產監控頁（監控／分析／匯出）
 * window.IEProduction = { render() }
 * 全程唯讀：只透過 window.IESB 發 GET；刪除單筆紀錄一律交給 window.IEAdmin.deleteEvent(id)。
 * 計算口徑：CT、等待（600 秒門檻）、稼動率、Takt、WIP／Starved 與 Relay JSON 3.0 匯出。
 */
(function () {
  'use strict';

  var QR_PAGE = 'qrcode.html'; // 本站工站 QR 桌牌頁
  var POLL_MS = 6000;
  var IE_IDLE_PAUSE_LIMIT_MS = 600 * 1000;

  var S = {
    inited: false, group: '', lastSelRound: null,
    tableFilter: 'ALL', testRoundFilter: 'ALL_TEST',
    systemMode: 0, testRound: 1, cooldownStart: 3, cooldownFinish: 4,
    events: [], wm: null, lastGroup: null, poll: 0, busy: null, again: false, timer: null,
    sigData: '', sigFlow: '', sigWip: '',
    flowCache: {}, flowsNow: [], bottleneck: null, maxCycle: 0, activityTakt: null,
    runs: [], runSel: '', tlCache: {},
    dispRun: null, dispEvents: [], dispChanges: [], wipAnalysis: null,
    flowView: null, statusText: '', hs: {}
  };

  /* ---------- 小工具 ---------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function enc(s) { return encodeURIComponent(s); }
  function $(id) { return document.getElementById('pr-' + id); }
  function root() { return document.getElementById('view-production'); }
  function isActive() { var r = root(); return !!r && !r.hidden; }
  function setHTML(el, html) { if (!el) return; if (el.__h !== html) { el.__h = html; el.innerHTML = html; } }
  function setText(el, t) { if (el && el.textContent !== t) el.textContent = t; }
  function isAdminOn() { try { return !!(window.IEAdmin && window.IEAdmin.isUnlocked && window.IEAdmin.isUnlocked()); } catch (e) { return false; } }
  function ieSeconds(ms) { return (ms / 1000).toFixed(1); }
  function download(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }
  function injectCss() {
    if (document.querySelector('link[data-ie-production]')) return;
    var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'css/production.css'; l.setAttribute('data-ie-production', '1');
    document.head.appendChild(l);
  }

  /* ---------- 場次判斷 ---------- */
  function isTestProductId(pid) { return (pid || '').trim().toUpperCase().startsWith('TEST'); }
  function getTestRoundFromProductId(pid) {
    var s = (pid || '').trim().toUpperCase();
    var m = s.match(/^TEST(\d+)-/);
    if (m) return parseInt(m[1], 10);
    if (s.startsWith('TEST-')) return 1;
    return null;
  }
  function decodeSystemModeInput(val) {
    var n = parseInt(val, 10) || 0;
    if (n === 1) return { mode: 1, round: S.testRound };
    if (n >= 101 && n <= 110) return { mode: 0, round: n - 100 };
    return { mode: 0, round: 1 };
  }
  function decodeSystemCooldownOutput(val) {
    var n = parseInt(val, 10) || 304, rem = n % 10000;
    if (rem >= 100) return { startCd: Math.min(5, Math.max(1, Math.floor(rem / 100))), finishCd: Math.min(5, Math.max(1, rem % 100)) };
    return { startCd: Math.min(5, Math.max(1, rem || 3)), finishCd: S.cooldownFinish || 4 };
  }
  function getEffectiveViewRound() {
    if (S.tableFilter === 'OFFICIAL') return { mode: 'OFFICIAL', round: null, label: '🏆 正式實作 (評分)', isLive: S.systemMode === 1 };
    if (S.tableFilter === 'TEST' && S.testRoundFilter !== 'ALL_TEST') {
      var r = parseInt(S.testRoundFilter, 10) || 1;
      return { mode: 'TEST', round: r, label: '🧪 第 ' + r + ' 次測試', isLive: (S.systemMode === 0 && S.testRound === r) };
    }
    if (S.systemMode === 1) return { mode: 'OFFICIAL', round: null, label: '🏆 正式實作 (評分)', isLive: true };
    return { mode: 'TEST', round: S.testRound, label: '🧪 第 ' + S.testRound + ' 次測試', isLive: true };
  }
  function isEventInViewRound(r, vr) {
    if (!r || r.status !== 'COMPLETED') return false;
    var isT = isTestProductId(r.product_id);
    if (vr.mode === 'OFFICIAL') return !isT;
    if (!isT) return false;
    return (getTestRoundFromProductId(r.product_id) || 1) === vr.round;
  }
  function isEventInTargetRoundAllStatus(r, vr) {
    if (!r) return false;
    var isT = isTestProductId(r.product_id);
    if (vr.mode === 'OFFICIAL') return !isT;
    if (!isT) return false;
    return (getTestRoundFromProductId(r.product_id) || 1) === vr.round;
  }
  function getFlowKeyForRound(group, vr) {
    if (!group || group === 'ALL') return group;
    vr = vr || getEffectiveViewRound();
    if (vr.mode === 'OFFICIAL') return group + '-OFFICIAL';
    return group + '-T' + Math.min(10, Math.max(1, parseInt(vr.round, 10) || 1));
  }

  /* ---------- 本機設定（只讀；與 QR 頁共用 localStorage） ---------- */
  function lsJson(k, d) { try { return JSON.parse(localStorage.getItem(k) || 'null') || d; } catch (e) { return d; } }
  function getStationPart(group, station) {
    try {
      var all = lsJson('ie_chair_group_station_parts', {});
      if (group && all[group] && all[group][station]) return all[group][station];
      var flat = lsJson('ie_chair_station_parts', {});
      if (flat[station]) return flat[station];
      var old = localStorage.getItem('ie_chair_locked_part_no');
      if (station === 'ST01' && old) return old;
    } catch (e) {}
    return '';
  }
  function getStationRaw(group, station, vr) {
    try {
      var all = lsJson('ie_chair_group_station_raw', {});
      var fk = getFlowKeyForRound(group, vr);
      if (fk && all[fk] && all[fk][station]) return all[fk][station];
      if (group && all[group] && all[group][station]) return all[group][station];
    } catch (e) {}
    return { hasRaw: false, rawName: '', rawInit: '' };
  }
  function setExplicitlyClearedFlowFlag(fk, on) {
    if (!fk) return;
    try {
      var m = lsJson('ie_chair_explicitly_cleared_flows', {});
      if (on) m[fk] = true; else delete m[fk];
      localStorage.setItem('ie_chair_explicitly_cleared_flows', JSON.stringify(m));
    } catch (e) {}
  }
  function isExplicitlyClearedFlow(fk) { return !!(fk && lsJson('ie_chair_explicitly_cleared_flows', {})[fk]); }

  /* ---------- 流程讀取（唯讀，繼承規則 fetchAndResolveFlowsForRound） ---------- */
  function dedupeFlowRows(rows) {
    if (!Array.isArray(rows)) return [];
    var seen = {}, out = [];
    rows.forEach(function (r) {
      var st = (r && r.station_id ? String(r.station_id) : '').trim();
      if (!st) return;
      var nxt = (r && r.next_station_id ? String(r.next_station_id) : '').trim() || null;
      var key = st + '__' + (nxt || '');
      if (seen[key]) return;
      seen[key] = 1;
      var o = {}; Object.keys(r).forEach(function (k) { o[k] = r[k]; });
      o.station_id = st; o.station_name = (r.station_name ? String(r.station_name).trim() : st) || st; o.next_station_id = nxt;
      out.push(o);
    });
    return out;
  }
  async function fetchAndResolveFlowsForRound(group, vr) {
    vr = vr || getEffectiveViewRound();
    var flowKey = getFlowKeyForRound(group, vr);
    var all = [];
    try {
      var json = await window.IESB.get('station_flow?or=(group_id.eq.' + enc(group) + ',group_id.like.' + enc(group) + '-*)&order=station_id.asc');
      if (Array.isArray(json)) all = json;
    } catch (e) {}
    var byKey = {};
    all.forEach(function (row) {
      var k = (row.group_id || '').trim(); if (!k) return;
      (byKey[k] = byKey[k] || []).push(row);
    });
    Object.keys(byKey).forEach(function (k) { byKey[k] = dedupeFlowRows(byKey[k]); S.flowCache[k] = byKey[k]; });
    if (byKey[flowKey] && byKey[flowKey].length > 0) setExplicitlyClearedFlowFlag(flowKey, false);
    else if (isExplicitlyClearedFlow(flowKey)) return [];
    if (vr.isLive && flowKey && flowKey !== group && byKey[group] && byKey[group].length > 0 && (!byKey[flowKey] || !byKey[flowKey].length)) {
      var mig = dedupeFlowRows(byKey[group]).map(function (it) {
        return { group_id: flowKey, station_id: it.station_id, station_name: it.station_name || it.station_id, next_station_id: it.next_station_id || null };
      });
      byKey[flowKey] = mig; S.flowCache[flowKey] = mig;
    }
    var cands = [flowKey];
    if (vr.mode === 'TEST' && vr.round > 1) { for (var r = vr.round - 1; r >= 1; r--) cands.push(group + '-T' + r); }
    else if (vr.mode === 'OFFICIAL') { for (var q = S.testRound; q >= 1; q--) cands.push(group + '-T' + q); }
    if (cands.indexOf(group) < 0) cands.push(group);
    for (var i = 0; i < cands.length; i++) {
      var key = cands[i];
      if (byKey[key] && byKey[key].length > 0) { S.flowCache[flowKey] = byKey[key]; return byKey[key]; }
      var raw = localStorage.getItem('ie_chair_flow_backup_' + key);
      if (raw) {
        try { var lf = JSON.parse(raw); if (Array.isArray(lf) && lf.length > 0) { S.flowCache[flowKey] = lf; return lf; } } catch (e) {}
      }
    }
    return [];
  }
  function getStationFlowInfoForEvent(row) {
    var st = (row && row.station_id ? row.station_id : '').trim();
    var grp = (row && row.group_id ? row.group_id : '').trim();
    if (!st || !grp) return { flowKey: grp, nextText: '', html: esc(st), csvFlow: st };
    var isT = isTestProductId(row.product_id);
    var rRound = isT ? (getTestRoundFromProductId(row.product_id) || 1) : null;
    var flowKey = isT ? grp + '-T' + rRound : grp + '-OFFICIAL';
    var cache = S.flowCache, flows = cache[flowKey];
    if (!Array.isArray(flows) || !flows.length) {
      var raw = localStorage.getItem('ie_chair_flow_backup_' + flowKey);
      if (raw) { try { flows = JSON.parse(raw); } catch (e) {} }
    }
    if ((!Array.isArray(flows) || !flows.length) && isT && rRound > 1) {
      for (var r = rRound - 1; r >= 1; r--) { var k = grp + '-T' + r; if (Array.isArray(cache[k]) && cache[k].length) { flows = cache[k]; break; } }
    }
    if (!Array.isArray(flows) || !flows.length) {
      flows = cache[grp] || [];
      if (!flows.length) { var b = localStorage.getItem('ie_chair_flow_backup_' + grp); if (b) { try { flows = JSON.parse(b) || []; } catch (e) {} } }
    }
    if (!Array.isArray(flows) || !flows.length) return { flowKey: flowKey, nextText: '', html: '<b>' + esc(st) + '</b>', csvFlow: st };
    var preds = flows.filter(function (f) { return (f.next_station_id || '').trim() === st; });
    var succs = flows.filter(function (f) { return (f.station_id || '').trim() === st; }).map(function (f) { return (f.next_station_id || '').trim(); }).filter(Boolean);
    var isRoot = preds.length === 0, isTerm = succs.length === 0, badge, csvFlow = st;
    if (isRoot && !isTerm) { badge = '<span class="pr-tag pr-tag-info">🏁起點 ➔ ' + esc(succs.join('/')) + '</span>'; csvFlow = st + '(起點)->' + succs.join('/'); }
    else if (isTerm) { badge = '<span class="pr-tag pr-tag-purple">🏁終點站</span>'; csvFlow = st + '(終點)'; }
    else { badge = '<span class="pr-tag">➔ ' + esc(succs.join('/')) + '</span>'; csvFlow = st + '->' + succs.join('/'); }
    return { flowKey: flowKey, nextText: succs.join('/'), html: '<b>' + esc(st) + '</b>' + badge, csvFlow: csvFlow };
  }

  /* ---------- 台灣時間拆解 ---------- */
  function splitToTaiwanDateAndTime(iso) {
    if (!iso) return { date: '', clock: '', clockSec: '' };
    var d = new Date(iso);
    if (isNaN(d.getTime())) return { date: '', clock: '', clockSec: '' };
    var s = new Date(d.getTime() + 8 * 3600 * 1000).toISOString();
    return { date: s.slice(0, 10), clock: s.slice(11, 23), clockSec: s.slice(11, 19) };
  }

  /* ================= 骨架 ================= */
  function buildSkeleton() {
    var opts = '<option value="AUTO">🎯 自動跟隨目前場次</option><option value="OFFICIAL">🏆 檢視：正式實作 (評分)</option>';
    var fopts = '<option value="ALL_TEST">🔍 測試場次：全部測試 (1~10次)</option>';
    for (var i = 1; i <= 10; i++) { opts += '<option value="' + i + '">🧪 檢視：第 ' + i + ' 次測試</option>'; fopts += '<option value="' + i + '">🧪 僅看：第 ' + i + ' 次測試</option>'; }
    root().innerHTML =
      '<section class="card pr-head" id="pr-headCard">' +
        '<div class="card-head"><h2>生產監控 <span class="pr-groupbadge" id="pr-groupBadge">【--】</span></h2>' +
          '<div class="pr-actions">' +
            '<span class="pr-status" id="pr-status">尚未載入</span>' +
            '<button class="btn small" type="button" data-act="reload">立即重新整理</button>' +
            '<button class="btn small" type="button" id="pr-downloadBtn" data-act="csv" disabled>⬇ 事件 CSV</button>' +
            '<button class="btn small" type="button" id="pr-downloadJsonBtn" data-act="json" disabled>⬇ Relay JSON 3.0</button>' +
            '<a class="btn small pr-qr" id="pr-qr" href="' + QR_PAGE + '" target="_blank" rel="noopener" hidden>🖨 前往 QR Code 頁</a>' +
          '</div></div>' +
        '<div class="pr-row">' +
          '<span class="pr-pill" id="pr-modeInfo">系統場次：讀取中…</span>' +
          '<label class="pr-viewround">👁 檢視場次 <select id="pr-viewRoundSelect" data-chg="viewround">' + opts + '</select></label>' +
          '<span class="pr-tag pr-tag-live" id="pr-viewRoundTag">目前場次</span>' +
          '<span class="muted small">本頁唯讀；切換模式／編輯流程／刪除請至「管理中心」。</span>' +
        '</div></section>' +

      '<section class="card" id="pr-flowCard">' +
        '<div class="card-head"><h2>1. 工站順序圖與在製品 (WIP) 即時看板</h2></div>' +
        '<div class="pr-legend">' +
          '<span><i class="pr-dot pr-ok"></i>綠燈：流暢正常 (物料充足)</span>' +
          '<span><i class="pr-dot pr-starved"></i>黃燈：飢餓缺料 (站前為 0 件/套)</span>' +
          '<span><i class="pr-dot pr-blocked"></i>紫燈：滿載阻塞 (站後待領達 WIP 上限)</span>' +
          '<span><i class="pr-dot pr-bn"></i>紅燈：瓶頸站 (該組 Cycle Time 最大值)</span></div>' +
        '<div id="pr-flowchart" class="pr-flowchart"><div class="empty">載入流程圖中…</div></div></section>' +

      '<section class="card" id="pr-statCard">' +
        '<div class="card-head"><h2>2. 統計摘要與產線 Cycle Time 分析（依工站）</h2>' +
          '<span class="pr-pill">🎯 產線瓶頸判定：<b>該組平均 Cycle Time 之最大值</b></span></div>' +
        '<p class="muted small">本次生產活動 Cycle Time = 該次生產活動總耗時（首件開工至末件完工）÷ 共產出成品組數。等待時間 = 站內換件閒置 + 下游等料飢餓時間。稼動率 = 作業時間 ÷（作業時間 + 等待時間）。</p>' +
        '<div id="pr-takt"></div>' +
        '<div id="pr-bnBanner" class="pr-bnbanner" hidden></div>' +
        '<div class="table-scroll"><table class="tbl" id="pr-statTable"></table></div></section>' +

      '<section class="card" id="pr-wipCard">' +
        '<div class="card-head"><h2>WIP / Starved 時間軸分析（無限 Buffer）</h2>' +
          '<div class="pr-actions"><label class="field">資料來源 <select id="pr-runSelect" data-chg="run"><option value="">即時由 Event 推算（預設）</option></select></label>' +
          '<button class="btn small" type="button" data-act="reloadRuns">重新讀取 Run 清單</button></div></div>' +
        '<p id="pr-wipStatus" class="muted small">尚未建立本場次 WIP 事件紀錄</p>' +
        '<div class="kpi-grid pr-kpis">' +
          '<div class="kpi info"><div class="lbl">平均站間 WIP（時間加權）</div><div class="val" id="pr-avgWip">--</div></div>' +
          '<div class="kpi purple"><div class="lbl">全線最高同時 WIP</div><div class="val" id="pr-maxWip">--</div></div>' +
          '<div class="kpi warn"><div class="lbl">全線各站累計缺料時間</div><div class="val" id="pr-starvedTotal">--</div></div>' +
          '<div class="kpi warn"><div class="lbl">平均每次 Starved</div><div class="val" id="pr-starvedAvg">--</div></div></div>' +
        '<div class="pr-row pr-wipctl">' +
          '<label class="field">WIP 階梯圖 <select id="pr-wipBufferSelect" data-chg="wipchart"><option value="TOTAL">全線合計</option></select></label>' +
          '<label class="field">橫軸顯示 <select id="pr-wipXAxisMode" data-chg="wipchart">' +
            '<option value="BOTH" selected>⏱ 開工經過秒數 ＋ 實際時間（推薦教學用）</option>' +
            '<option value="ELAPSED">⏱ 僅顯示開工經過秒數</option>' +
            '<option value="CLOCK">🕒 僅顯示實際時鐘時間 (HH:MM:SS)</option></select></label>' +
          '<button class="btn small" type="button" data-act="wipcsv">匯出 WIP CSV</button>' +
          '<span class="muted small pr-hinttip">💡 游標移到圖上圓點可查看詳細座標與觸發工站</span></div>' +
        '<div id="pr-wipChart" class="pr-wipchart"><span class="muted small">等待實際加工事件</span></div>' +
        '<h3 class="pr-h3">各 Buffer 平均與最大 WIP</h3>' +
        '<div class="table-scroll"><table class="tbl" id="pr-bufferStats"></table></div>' +
        '<h3 class="pr-h3">各站 Starved / 齊套待開工</h3>' +
        '<p class="muted small">Starved 依「未加工且必要前置料不足」推算；統計僅計首件開始前及完成的兩次加工間隔，未結束的末段另作即時狀態，不混入平均值。Ready 至下一次 Start 的時間不一定全是實際搬料。</p>' +
        '<div class="table-scroll"><table class="tbl" id="pr-starvedStats"></table></div>' +
        '<h3 class="pr-h3">線外 Rework 時間／成本</h3>' +
        '<div class="pr-rework"><span id="pr-reworkSummary">尚無重工紀錄</span>' +
          '<label class="field">假設人工成本（元／小時）<input id="pr-reworkRate" type="number" min="0" step="1" value="0" data-chg="rework" style="width:96px"></label>' +
          '<strong id="pr-reworkCost">估計成本：0.00 元</strong></div>' +
        '<p class="muted small">站間 WIP 不含工作站內正在加工件數、不含 INIT 初始齊套庫存與 RAW 原料庫存；Rework 只統計額外加工時間及估計人工成本，不直接增減主線 WIP。每次觀測由第一筆 Start 到結束時刻定義。</p>' +
      '</section>' +

      '<section class="card" id="pr-logCard">' +
        '<div class="card-head"><h2>3. 詳細生產歷程數據 (Event Log)</h2>' +
          '<div class="pr-actions"><span class="muted small">數據篩選</span>' +
            '<button class="btn small" type="button" data-act="filter" data-v="ALL" id="pr-fAll">全部 (<span id="pr-cAll">0</span>)</button>' +
            '<button class="btn small" type="button" data-act="filter" data-v="OFFICIAL" id="pr-fOff">🏆 僅看正式 (<span id="pr-cOff">0</span>)</button>' +
            '<button class="btn small" type="button" data-act="filter" data-v="TEST" id="pr-fTest">🧪 僅看測試 (<span id="pr-cTest">0</span>)</button>' +
            '<select id="pr-filterTestRound" data-chg="testround" title="選擇檢視特定第幾次測試的統計與明細">' + fopts + '</select></div></div>' +
        '<div class="table-scroll tall-scroll"><table class="tbl" id="pr-dataTable"></table></div></section>';
  }

  /* ================= 統計（showStats） ================= */
  function computeStats(data) {
    var vr = getEffectiveViewRound();
    var rows = data.filter(function (r) { return isEventInViewRound(r, vr); });
    var starts = rows.map(function (r) { return new Date(r.start_time).getTime(); }).filter(function (t) { return !isNaN(t); });
    var lineStart = starts.length ? Math.min.apply(null, starts) : null;
    var byStation = {};
    rows.forEach(function (r) { var st = r.station_id == null ? '(未知)' : r.station_id; (byStation[st] = byStation[st] || []).push(r); });
    var keys = Object.keys(byStation).sort(function (a, b) { return a.localeCompare(b); });
    var stats = {};
    keys.forEach(function (st) {
      var evs = byStation[st].slice().sort(function (a, b) { return new Date(a.start_time) - new Date(b.start_time); });
      var runSum = 0, waitSum = 0;
      evs.forEach(function (r, idx) {
        runSum += Number(r.duration_sec) || 0;
        if (idx === 0) {
          var cs = new Date(r.start_time).getTime();
          if (lineStart !== null && !isNaN(cs)) { var pw = (cs - lineStart) / 1000; if (pw > 0 && pw < 600) waitSum += pw; }
        } else {
          var pf = new Date(evs[idx - 1].finish_time).getTime(), cs2 = new Date(r.start_time).getTime();
          if (!isNaN(pf) && !isNaN(cs2)) { var gap = (cs2 - pf) / 1000; if (gap > 0 && gap < 600) waitSum += gap; }
        }
      });
      stats[st] = { qty: evs.length, runSum: runSum, waitSum: waitSum };
    });
    var maxAvg = 0, bn = null;
    keys.forEach(function (st) {
      var s = stats[st]; s.avgCycle = s.qty > 0 ? s.runSum / s.qty : 0;
      if (s.qty > 0 && s.avgCycle > maxAvg) { maxAvg = s.avgCycle; bn = st; }
    });
    S.bottleneck = bn; S.maxCycle = maxAvg;

    var curGroup = S.group, takt = { empty: rows.length === 0, label: vr.label };
    var activityTaktSec = null, outSets = 0, totalSec = 0;
    if (rows.length > 0) {
      var curFlowKey = getFlowKeyForRound(curGroup, vr);
      var gf = S.flowCache[curFlowKey] || S.flowCache[curGroup] || [];
      if (!gf.length && curGroup) {
        try { var br = localStorage.getItem('ie_chair_flow_backup_' + curFlowKey) || localStorage.getItem('ie_chair_flow_backup_' + curGroup); if (br) gf = JSON.parse(br) || []; } catch (e) {}
      }
      var finalSt = null;
      if (Array.isArray(gf) && gf.length) {
        var all = {};
        gf.forEach(function (f) { if (f.station_id) all[f.station_id.trim()] = 1; if (f.next_station_id) all[f.next_station_id.trim()] = 1; });
        var terms = Object.keys(all).filter(function (st) {
          return !gf.some(function (f) { return (f.station_id || '').trim() === st && (f.next_station_id || '').trim() !== ''; });
        });
        if (terms.length) { terms.sort(function (a, b) { return a.localeCompare(b); }); finalSt = terms[terms.length - 1]; }
      }
      if (!finalSt && keys.length) finalSt = keys[keys.length - 1];
      var runSt = {};
      rows.forEach(function (r) { var st = (r.station_id || '').trim(); (runSt[st] = runSt[st] || []).push(r); });
      var runKeys = Object.keys(runSt).sort(function (a, b) { return a.localeCompare(b); });
      var outSrc = finalSt, isTerm = true;
      if (finalSt && runSt[finalSt] && runSt[finalSt].length) outSets = runSt[finalSt].length;
      else if (runKeys.length) { outSrc = runKeys[runKeys.length - 1]; outSets = runSt[outSrc].length; isTerm = (outSrc === finalSt); }
      var rs = rows.map(function (r) { return new Date(r.start_time).getTime(); }).filter(function (t) { return !isNaN(t); });
      var rf = rows.map(function (r) { return new Date(r.finish_time).getTime(); }).filter(function (t) { return !isNaN(t); });
      var minS = rs.length ? Math.min.apply(null, rs) : null, maxF = rf.length ? Math.max.apply(null, rf) : null;
      if (minS !== null && maxF !== null && maxF >= minS) totalSec = (maxF - minS) / 1000;
      else totalSec = rows.reduce(function (a, r) { return a + (Number(r.duration_sec) || 0); }, 0);
      if (outSets > 0 && totalSec > 0) activityTaktSec = totalSec / outSets;
      var steady = null, oe = (outSrc && runSt[outSrc]) ? runSt[outSrc] : [];
      if (oe.length >= 2) {
        var of = oe.map(function (r) { return new Date(r.finish_time).getTime(); }).filter(function (t) { return !isNaN(t); }).sort(function (a, b) { return a - b; });
        if (of.length >= 2) steady = ((of[of.length - 1] - of[0]) / 1000) / (of.length - 1);
      }
      takt = { empty: false, label: vr.label, outSets: outSets, outSrc: outSrc, finalSt: finalSt, isTerm: isTerm, totalSec: totalSec, minS: minS, maxF: maxF, taktSec: activityTaktSec, steady: steady };
    }
    S.activityTakt = { roundLabel: rows.length ? vr.label : '', outputSets: outSets, totalSec: totalSec, taktSec: activityTaktSec };
    return { vr: vr, keys: keys, stats: stats, bn: bn, maxAvg: maxAvg, takt: takt, curGroup: curGroup };
  }

  function renderStats(data) {
    var m = computeStats(data), t = m.takt, vr = m.vr;
    // bottleneck banner
    var bb = $('bnBanner');
    if (bb) {
      if (m.bn && m.maxAvg > 0) {
        bb.hidden = false;
        setHTML(bb, '🚨 本組產線瓶頸站：<b>' + esc(m.bn) + '</b>（平均 Cycle Time：<b>' + m.maxAvg.toFixed(1) + ' 秒</b>，為全組最大值，限制整條線之最大產出率）');
      } else bb.hidden = true;
    }
    // takt banner
    var h = '<div class="pr-takt"><div class="pr-takt-h"><span class="pr-takt-t">⏱ 本次生產活動 Cycle Time 計算分析</span>' +
      '<span class="pr-tag pr-tag-info">' + (t.empty ? '檢視場次：' + esc(t.label) + '（尚無完工紀錄）' : '計算場次：' + esc(t.label)) + '</span>' +
      '<span class="muted small">📐 公式：Cycle Time = 該次活動總生產時間 ÷ 共產出組數</span></div><div class="pr-takt-grid">';
    if (t.empty) {
      h += tcard('📦 共產出組數 (總成品數)', '0 組', '等待終點工站產出成品') +
        tcard('⏳ 該次生產活動總耗時', '0.0 秒', '首件開工 ➔ 末件完工') +
        tcard('🎯 本次生產活動 Cycle Time', '-- 秒 / 組', '完成作業後自動依「總耗時 ÷ 產出組數」計算', true) +
        tcard('⚖ 與瓶頸站比較', '--', '等待工站完工紀錄寫入...') +
        tcard('📈 穩態產出間隔', '--', '💡 開始掃碼生產後將即時自動換算');
    } else {
      var mins = Math.floor(t.totalSec / 60), secs = (t.totalSec % 60).toFixed(1);
      var sub = t.isTerm ? '🏁 終點站 <b>' + esc(t.outSrc || '-') + '</b> 實際產出組數'
        : '⏳ 終點站 (' + esc(t.finalSt) + ') 尚未完工，暫以 <b>' + esc(t.outSrc) + '</b> (' + t.outSets + '組) 試算';
      var range = (t.minS && t.maxF) ? new Date(t.minS).toLocaleTimeString() + ' ➔ ' + new Date(t.maxF).toLocaleTimeString() : '首件開工 ➔ 末件完工';
      var tv = t.taktSec !== null ? t.taktSec.toFixed(1) + ' 秒 / 組' : '-- 秒 / 組';
      var tf = t.taktSec !== null ? t.totalSec.toFixed(1) + ' 秒 ÷ ' + t.outSets + ' 組 = 平均每 ' + t.taktSec.toFixed(1) + ' 秒產出 1 組' : '等待產出第 1 組成品...';
      var vb = '--';
      if (t.taktSec !== null && m.maxAvg > 0) {
        var diff = (t.taktSec - m.maxAvg).toFixed(1);
        vb = '瓶頸站 <b>' + esc(m.bn) + '</b> CT：<b class="pr-red">' + m.maxAvg.toFixed(1) + 's</b><br>Cycle Time 含傳遞/首件分攤：<b>' + (Number(diff) >= 0 ? '+' + diff : diff) + 's</b>';
      }
      var st = t.steady !== null ? '排除首件暖線之穩態產出間隔（第 1~' + t.outSets + ' 組）：<b>' + t.steady.toFixed(1) + ' 秒/組</b>' : '💡 完成 2 組以上成品後，將同時顯示穩態產出間隔';
      h += tcardH('📦 共產出組數 (總成品數)', t.outSets + ' 組', sub) +
        tcardH('⏳ 該次生產活動總耗時', t.totalSec.toFixed(1) + ' 秒 <small>(' + mins + '分' + secs + '秒)</small>', esc(range)) +
        tcardH('🎯 本次生產活動 Cycle Time', esc(tv), esc(tf), true) +
        tcardH('⚖ 與瓶頸站比較', '', vb) +
        tcardH('📈 穩態產出間隔', '', st);
    }
    h += '</div></div>';
    setHTML($('takt'), h);

    // stats table
    var tb = '<thead><tr><th>Station</th><th>生產料號</th><th class="num">筆數</th><th class="num">平均 Cycle Time (秒)</th><th>與本次 Cycle Time 比較</th><th class="num">總作業時間 (秒)</th><th class="num">平均等待時間 (秒)</th><th class="num">總等待時間 (秒)</th><th class="num">稼動率 (%)</th></tr></thead><tbody>';
    var totalQty = 0, totalRun = 0, totalWait = 0, taktSec = t.taktSec === undefined ? null : t.taktSec;
    m.keys.forEach(function (station) {
      var s = m.stats[station], avgWait = s.qty > 0 ? s.waitSum / s.qty : 0, denom = s.runSum + s.waitSum;
      var util = denom > 0 ? (s.runSum / denom) * 100 : 0;
      totalQty += s.qty; totalRun += s.runSum; totalWait += s.waitSum;
      var isBn = (station === m.bn && m.maxAvg > 0);
      var partNo = getStationPart(m.curGroup, station), rc = getStationRaw(m.curGroup, station, vr);
      var part = partNo ? '<b class="pr-blue">' + esc(partNo) + '</b>' : '<span class="muted">-</span>';
      if (rc.hasRaw && rc.rawName) part += '<br><span class="pr-amber small">📦 含' + esc(rc.rawName) + '</span>';
      var cmp = '<span class="muted">-</span>';
      if (taktSec !== null && taktSec > 0 && s.avgCycle > 0) {
        var pct = ((s.avgCycle / taktSec) * 100).toFixed(0), delta = (s.avgCycle - taktSec).toFixed(1);
        var sign = Number(delta) > 0 ? '+' + delta + 's' : delta + 's';
        cmp = '<b class="' + (Number(delta) > 0 ? 'pr-red' : 'pr-sky') + '">佔 Cycle Time ' + pct + '%</b> <span class="muted small">(' + sign + ')</span>';
      }
      tb += '<tr' + (isBn ? ' class="pr-bnrow"' : '') + '><td>' + esc(station) + (isBn ? ' <span class="pr-bnbadge">🚨 瓶頸站 (Max CT)</span>' : '') + '</td><td>' + part + '</td>' +
        '<td class="num">' + s.qty + '</td><td class="num' + (isBn ? ' pr-red pr-big' : '') + '">' + s.avgCycle.toFixed(1) + '</td><td>' + cmp + '</td>' +
        '<td class="num">' + s.runSum.toFixed(1) + '</td><td class="num">' + avgWait.toFixed(1) + '</td><td class="num">' + s.waitSum.toFixed(1) + '</td><td class="num">' + util.toFixed(1) + '</td></tr>';
    });
    if (m.keys.length) {
      var sumAvg = m.keys.reduce(function (a, k) { return a + m.stats[k].avgCycle; }, 0);
      var ow = totalQty > 0 ? (totalWait / totalQty).toFixed(1) : '0.0', td = totalRun + totalWait;
      var ou = td > 0 ? ((totalRun / td) * 100).toFixed(1) : '0.0';
      var tc = taktSec !== null
        ? '<div class="pr-cyan"><b>⏱ Cycle Time: ' + taktSec.toFixed(1) + ' 秒/組</b></div><div class="muted small">(' + t.totalSec.toFixed(1) + 's ÷ ' + t.outSets + '組)</div>'
        : '<span class="muted">-</span>';
      tb += '<tr class="pr-totalrow"><td><b class="pr-blue">🎯 全組產線整體 (Line Total)</b></td><td class="muted">全線合計</td><td class="num">' + totalQty + '</td>' +
        '<td class="num"><b>' + sumAvg.toFixed(1) + '</b> 秒 <span class="muted small">(平均 ' + (sumAvg / m.keys.length).toFixed(1) + 's)</span></td><td>' + tc + '</td>' +
        '<td class="num">' + totalRun.toFixed(1) + '</td><td class="num">' + ow + '</td><td class="num">' + totalWait.toFixed(1) + '</td><td class="num"><b class="pr-teal">' + ou + '%</b></td></tr>';
    } else tb += '<tr><td colspan="9" class="empty">此檢視場次尚無完工紀錄</td></tr>';
    tb += '</tbody>';
    setHTML($('statTable'), tb);

    function tcard(l, v, s, hi) { return tcardH(l, esc(v), esc(s), hi); }
    function tcardH(l, v, s, hi) {
      return '<div class="pr-tcard' + (hi ? ' pr-tcard-hi' : '') + '"><div class="pr-tl">' + l + '</div>' + (v !== '' ? '<div class="pr-tv">' + v + '</div>' : '') + '<div class="pr-ts">' + s + '</div></div>';
    }
  }

  /* ================= Event Log（showTable） ================= */
  function renderTable(data) {
    var safe = Array.isArray(data) ? data : [];
    var off = safe.filter(function (r) { return !isTestProductId(r.product_id); }).length;
    setText($('cAll'), String(safe.length)); setText($('cOff'), String(off)); setText($('cTest'), String(safe.length - off));
    var filtered = safe;
    if (S.tableFilter === 'OFFICIAL') filtered = safe.filter(function (r) { return !isTestProductId(r.product_id); });
    else if (S.tableFilter === 'TEST') filtered = safe.filter(function (r) {
      if (!isTestProductId(r.product_id)) return false;
      if (S.testRoundFilter !== 'ALL_TEST') return getTestRoundFromProductId(r.product_id) === parseInt(S.testRoundFilter, 10);
      return true;
    });
    var admin = isAdminOn();
    var h = '<thead><tr><th>No.</th><th>Group</th><th>Product</th><th>Station</th><th>工站料號</th><th>開工齊套數</th><th>日期</th><th>開始時間</th><th>結束時間</th><th class="num">作業秒數</th><th class="num">完工累計</th><th>狀態</th>' + (admin ? '<th>操作</th>' : '') + '</tr></thead><tbody>';
    var out = [];
    filtered.forEach(function (row, idx) {
      var partNo = getStationPart(row.group_id, row.station_id), fi = getStationFlowInfoForEvent(row);
      var wd = row.wip_before_start, wdH;
      if (wd === 9999 || wd >= 999) wdH = '<b class="pr-green">充足 (起點)</b>';
      else if (wd === 0) wdH = '<b class="pr-red">0 套 (缺料)</b>';
      else if (wd !== null && wd !== undefined) wdH = '<b>' + esc(wd) + ' 套</b>';
      else wdH = '<span class="muted">-</span>';
      var ss = splitToTaiwanDateAndTime(row.start_time), fs = splitToTaiwanDateAndTime(row.finish_time);
      var isT = isTestProductId(row.product_id), tr = getTestRoundFromProductId(row.product_id);
      var prod = isT ? '<span class="pr-tag pr-tag-purple">🧪第' + (tr || 1) + '次測試</span> <b>' + esc(row.product_id || '-') + '</b>'
        : '<span class="pr-tag pr-tag-ok">🏆正式</span> <b>' + esc(row.product_id || '-') + '</b>';
      out.push('<tr><td><span class="pr-idx" title="完整 UUID: ' + esc(row.id) + '">#' + (idx + 1) + '</span></td><td>' + esc(row.group_id) + '</td><td>' + prod + '</td><td>' + fi.html + '</td>' +
        '<td>' + (partNo ? '<b class="pr-blue">' + esc(partNo) + '</b>' : '-') + '</td><td>' + wdH + '</td>' +
        '<td>' + esc(row.start_date || ss.date || fs.date || '-') + '</td><td>' + esc(row.start_clock || ss.clock || '') + '</td><td>' + esc(row.finish_clock || fs.clock || '') + '</td>' +
        '<td class="num">' + ((row.duration_sec !== null && row.duration_sec !== undefined) ? Number(row.duration_sec).toFixed(1) : '-') + '</td>' +
        '<td class="num">' + esc(row.wip_after_finish == null ? '-' : row.wip_after_finish) + '</td><td>' + esc(row.status == null ? '' : row.status) + '</td>' +
        (admin ? '<td><button class="btn small pr-del" type="button" data-act="del" data-id="' + esc(row.id) + '">刪除</button></td>' : '') + '</tr>');
    });
    if (!out.length) out.push('<tr><td colspan="' + (admin ? 13 : 12) + '" class="empty">尚無事件紀錄</td></tr>');
    setHTML($('dataTable'), h + out.join('') + '</tbody>');
    // filter button UI
    ['All:ALL', 'Off:OFFICIAL', 'Test:TEST'].forEach(function (p) {
      var kv = p.split(':'), b = $('f' + kv[0]); if (b) b.classList.toggle('pr-on', S.tableFilter === kv[1]);
    });
    var sel = $('filterTestRound'); if (sel && sel.value !== S.testRoundFilter) sel.value = S.testRoundFilter;
  }

  /* ================= 流程圖（renderFlowDiagram） ================= */
  async function renderFlowDiagram(group, force) {
    var box = $('flowchart'), vr = getEffectiveViewRound(), flowKey = getFlowKeyForRound(group, vr);
    var res = await Promise.all([
      fetchAndResolveFlowsForRound(group, vr),
      window.IESB.get('station_wip?group_id=in.(' + enc(group) + ',' + enc(flowKey) + ')').catch(function () { return []; })
    ]);
    var flows = res[0], wips = Array.isArray(res[1]) ? res[1] : [];
    if (Array.isArray(flows) && flows.length) {
      S.flowCache[flowKey] = flows; S.flowCache[group] = flows; S.flowsNow = flows;
      try { localStorage.setItem('ie_chair_flow_backup_' + flowKey, JSON.stringify(flows)); if (vr.isLive) localStorage.setItem('ie_chair_flow_backup_' + group, JSON.stringify(flows)); } catch (e) {}
    } else S.flowsNow = [];
    if (!Array.isArray(flows) || !flows.length) {
      var es = 'EMPTY__' + group + '__' + vr.label;
      if (!force && S.sigFlow === es) return false;
      S.sigFlow = es;
      setHTML(box, '<div class="empty">本組（' + esc(group) + '）於【' + esc(vr.label) + '】尚未設定工站順序流程。<br><span class="muted small">請至「管理中心」自訂工站順序。</span></div>');
      return true;
    }
    var roundOut = {};
    S.events.filter(function (r) { return (r.group_id || '').trim() === group && isEventInViewRound(r, vr); })
      .forEach(function (r) { var st = (r.station_id || '').trim(); if (st) roundOut[st] = (roundOut[st] || 0) + 1; });
    var baseWips = wips.filter(function (w) { return (w.group_id || '').trim() === group && w.station_id !== 'SYSTEM_MODE' && w.station_id !== 'GROUP_MODE'; });
    var roundWips = wips.filter(function (w) { return (w.group_id || '').trim() === flowKey; });
    var wipMap = {};
    baseWips.concat(roundWips).forEach(function (w) { var k = (w.station_id || '').trim(); wipMap[k] = { inWip: w.input_wip || 0, outWip: roundOut[k] || 0 }; });
    var stationSet = [];
    function addSt(s) { if (s && stationSet.indexOf(s) < 0) stationSet.push(s); }
    flows.forEach(function (f) { if (f.station_id) addSt(f.station_id.trim()); if (f.next_station_id) addSt(f.next_station_id.trim()); });
    stationSet.forEach(function (id) {
      if (id === 'SYSTEM_MODE' || id === 'GROUP_MODE') return;
      if (!wipMap[id]) wipMap[id] = { inWip: 0, outWip: roundOut[id] || 0 }; else wipMap[id].outWip = roundOut[id] || 0;
    });
    function resolveLimit(t) {
      if (wipMap[t + '_LIMIT'] !== undefined) return Math.max(0, parseInt(wipMap[t + '_LIMIT'].inWip, 10) || 0);
      var tc = getStationRaw(group, t, vr);
      if (tc && tc.maxWip !== undefined && tc.maxWip !== null && tc.maxWip !== '') return Math.max(0, parseInt(tc.maxWip, 10) || 0);
      return 0;
    }
    var nodes = [];
    stationSet.forEach(function (stId) {
      if (stId === 'SYSTEM_MODE' || stId === 'GROUP_MODE') return;
      var w = wipMap[stId] || { inWip: 0, outWip: 0 }, rawCfg = getStationRaw(group, stId, vr);
      var hasRaw = !!rawCfg.hasRaw, rawName = rawCfg.rawName || '';
      var preds = flows.filter(function (f) { return (f.next_station_id || '').trim() === stId; }).map(function (f) { return (f.station_id || '').trim(); });
      var succs = flows.filter(function (f) { return (f.station_id || '').trim() === stId; }).map(function (f) { return (f.next_station_id || '').trim(); }).filter(Boolean);
      var isRoot = preds.length === 0, isMerge = preds.length > 1, inQty = 0, feederKit = 0;
      var hasCfgSub = (!isRoot && rawCfg.subInit !== undefined && rawCfg.subInit !== null);
      var cfgSub = hasCfgSub ? Math.max(0, parseInt(rawCfg.subInit, 10) || 0) : 0;
      var manualAdded = (!vr.isLive) ? cfgSub : ((!isRoot && w.outWip === 0 && hasCfgSub) ? cfgSub : Math.max(w.inWip || 0, cfgSub));
      var remManual = Math.max(0, manualAdded - w.outWip), feederConsumed = Math.max(0, w.outWip - manualAdded);
      var totalSub = remManual, rawStock = 0;
      if (isRoot) { inQty = 9999; totalSub = 9999; }
      else {
        var minAvail = 999999;
        preds.forEach(function (p) { var po = (wipMap[p] && wipMap[p].outWip) || 0, av = Math.max(0, po - feederConsumed); if (av < minAvail) minAvail = av; });
        feederKit = minAvail === 999999 ? 0 : minAvail;
        totalSub = feederKit + remManual;
        if (hasRaw && rawName) {
          var initRaw = (rawCfg.rawInit !== undefined && rawCfg.rawInit !== '') ? (parseInt(rawCfg.rawInit, 10) || 0) : 10;
          rawStock = vr.isLive ? ((wipMap[stId + '_RAW'] && wipMap[stId + '_RAW'].inWip !== undefined) ? wipMap[stId + '_RAW'].inWip : initRaw) : Math.max(0, initRaw - w.outWip);
          inQty = Math.min(totalSub, rawStock);
        } else inQty = totalSub;
      }
      var myLimit = isRoot ? 0 : resolveLimit(stId), isFinal = succs.length === 0;
      var curOut = w.outWip, effLim = 0, blockedBy = '', isBlocked = false;
      if (!isFinal) {
        var maxBuf = 0, chosen = 0;
        succs.forEach(function (s) {
          var sw = wipMap[s] || { inWip: 0, outWip: 0 }, sr = getStationRaw(group, s, vr);
          var shas = (sr.subInit !== undefined && sr.subInit !== null), scfg = shas ? Math.max(0, parseInt(sr.subInit, 10) || 0) : 0;
          var sMan = (sw.outWip === 0 && shas) ? scfg : Math.max(sw.inWip || 0, scfg);
          var sFC = Math.max(0, (sw.outWip || 0) - sMan), sRem = Math.max(0, sMan - (sw.outWip || 0));
          var sBuf = Math.max(0, w.outWip - sFC) + sRem, sLim = resolveLimit(s);
          if (sBuf >= maxBuf) { maxBuf = sBuf; chosen = sLim; } else if (chosen === 0 && sLim > 0) chosen = sLim;
          if (sLim > 0 && sBuf >= sLim && !blockedBy) { isBlocked = true; blockedBy = s; curOut = sBuf; effLim = sLim; }
        });
        if (!isBlocked) { curOut = maxBuf; effLim = chosen; blockedBy = succs[0] || ''; }
      }
      var unit = isMerge ? '套' : '件';
      var limStr = myLimit > 0 ? '/' + myLimit + unit + (totalSub >= myLimit ? '(🛑滿)' : '') : unit;
      var inText;
      if (isRoot) inText = '📥 原料/零件: 無限供應 (無WIP限制)';
      else if (hasRaw) inText = rawName ? '📥 半成品: ' + totalSub + limStr + ' ｜ ' + rawName + ': ' + rawStock + '顆(零件不限) ➔ 可開工: ' + inQty + '套' : '📥 半成品: ' + totalSub + limStr + ' ➔ 可開工: ' + inQty + '套';
      else inText = '📥 半成品: ' + totalSub + limStr + ' ➔ 可開工: ' + inQty + unit;
      var outText;
      if (isFinal) outText = '🏁 總成品: ' + w.outWip + ' 件';
      else if (effLim > 0) outText = '📤 累計完工: ' + w.outWip + ' 件 (送往' + blockedBy + '待領: ' + curOut + '/' + effLim + ' 件' + (isBlocked ? ' 🛑已滿' : '') + ')';
      else outText = '📤 累計完工: ' + w.outWip + ' 件 (站後待領: ' + curOut + ' 件)';
      var isBn = (stId === S.bottleneck && S.maxCycle > 0), cls;
      if (isBn) cls = 'bn'; else if (isBlocked) cls = 'blocked'; else if (isRoot) cls = 'ok'; else if (inQty === 0) cls = 'starved'; else cls = 'ok';
      nodes.push({ id: stId, part: getStationPart(group, stId), rawName: (hasRaw && rawName) ? rawName : '', inText: inText, outText: outText, preds: preds, succs: succs,
        blocked: isBlocked ? '🛑 滿載阻塞 (下游' + blockedBy + '半成品已達上限 ' + effLim + ' 件)' : '',
        bn: isBn ? '🚨 瓶頸站 (CT: ' + S.maxCycle.toFixed(1) + 's)' : '', cls: cls });
    });
    var sig = group + '__' + flowKey + '__' + JSON.stringify(nodes);
    if (!force && sig === S.sigFlow) return false;
    S.sigFlow = sig;
    // 分層（最長路徑）
    var layer = {}, ids = nodes.map(function (n) { return n.id; });
    ids.forEach(function (id) { layer[id] = 0; });
    for (var it = 0; it < ids.length; it++) {
      var ch = false;
      flows.forEach(function (f) {
        var a = (f.station_id || '').trim(), b = (f.next_station_id || '').trim();
        if (a && b && layer[a] !== undefined && layer[b] !== undefined && layer[b] < layer[a] + 1 && layer[a] + 1 < ids.length) { layer[b] = layer[a] + 1; ch = true; }
      });
      if (!ch) break;
    }
    var cols = [];
    nodes.forEach(function (n) { (cols[layer[n.id]] = cols[layer[n.id]] || []).push(n); });
    var html = '<div class="pr-flow">';
    cols.forEach(function (col, ci) {
      if (!col) return;
      if (ci > 0) html += '<div class="pr-arrow">➔</div>';
      html += '<div class="pr-col">' + col.map(function (n) {
        return '<div class="pr-node pr-n-' + n.cls + '"><div class="pr-nh"><b>' + esc(n.id) + '</b>' + (n.part ? ' <span class="pr-blue small">🏷 料號: ' + esc(n.part) + '</span>' : '') + '</div>' +
          (n.rawName ? '<div class="pr-amber small">📦 配件: ' + esc(n.rawName) + '</div>' : '') +
          '<div class="pr-nl">' + esc(n.inText) + '</div><div class="pr-nl">' + esc(n.outText) + '</div>' +
          (n.blocked ? '<div class="pr-nl pr-purple"><b>' + esc(n.blocked) + '</b></div>' : '') +
          (n.bn ? '<div class="pr-nl pr-red"><b>' + esc(n.bn) + '</b></div>' : '') +
          '<div class="pr-ne muted small">' + (n.preds.length ? '⬅ ' + esc(n.preds.join(', ')) : '⬅ 起點') + '　' + (n.succs.length ? '➔ ' + esc(n.succs.join(', ')) : '➔ 成品出口') + '</div></div>';
      }).join('') + '</div>';
    });
    var seen = {}, edges = [];
    flows.forEach(function (f) { var a = (f.station_id || '').trim(), b = (f.next_station_id || '').trim(); if (a && b && !seen[a + '>' + b]) { seen[a + '>' + b] = 1; edges.push(esc(a) + ' ➔ ' + esc(b)); } });
    html += '</div><div class="pr-edges muted small">流向：' + (edges.join('　｜　') || '（無連線）') + '</div>';
    setHTML(box, html);
    return true;
  }

  /* ================= WIP / Starved ================= */
  function ieResolveFlowSnapshotForHistorical(group, flowKey, roundEvents) {
    var cache = S.flowCache, flow = cache[flowKey] || cache[group] || [];
    if (!Array.isArray(flow) || !flow.length) {
      try { var raw = localStorage.getItem('ie_chair_flow_backup_' + flowKey) || localStorage.getItem('ie_chair_flow_backup_' + group); if (raw) flow = JSON.parse(raw) || []; } catch (e) {}
    }
    if (Array.isArray(flow) && flow.length) {
      return dedupeFlowRows(flow).map(function (f) {
        return { station_id: (f.station_id || '').trim(), station_name: f.station_name || f.station_id, next_station_id: f.next_station_id ? f.next_station_id.trim() : null, line_type: f.line_type || 'MAIN' };
      });
    }
    var act = Object.keys(roundEvents.reduce(function (m, e) { var s = (e.station_id || '').trim(); if (s) m[s] = 1; return m; }, {})).sort();
    if (act.indexOf('ST01') >= 0 && act.indexOf('ST05') >= 0 && act.indexOf('ST07') >= 0) {
      return [['ST01', 'ST05'], ['ST02', 'ST05'], ['ST03', 'ST06'], ['ST04', 'ST06'], ['ST05', 'ST07'], ['ST06', 'ST07'], ['ST07', 'ST08'], ['ST08', 'ST09'], ['ST09', null]]
        .map(function (p) { return { station_id: p[0], station_name: p[0], next_station_id: p[1], line_type: 'MAIN' }; });
    }
    return act.map(function (st, i) { return { station_id: st, station_name: st, next_station_id: i < act.length - 1 ? act[i + 1] : null, line_type: 'MAIN' }; });
  }

  // 唯讀版 ieReconstructAndImportHistoricalWip（canWriteToDb 恆為 false：不寫任何資料）
  function reconstructHistoricalWip(group, vr, flowKey) {
    var roundEvents = S.events.filter(function (r) { return r.group_id === group && isEventInTargetRoundAllStatus(r, vr) && r.start_time; })
      .sort(function (a, b) { return Date.parse(a.start_time) - Date.parse(b.start_time); });
    if (!roundEvents.length) return null;
    var flowSnapshot = ieResolveFlowSnapshotForHistorical(group, flowKey, roundEvents);
    var sts = roundEvents.map(function (e) { return Date.parse(e.start_time); }).filter(isFinite);
    var ens = roundEvents.map(function (e) { return Date.parse(e.finish_time || e.start_time); }).filter(isFinite);
    var minStartMs = Math.min.apply(null, sts), maxEndMs = Math.max.apply(null, ens);
    var rawDeltas = [], nextMap = {}, predsMap = {};
    flowSnapshot.forEach(function (f) {
      if (f.line_type === 'REWORK') return;
      var u = f.station_id, v = f.next_station_id;
      if (u && v) { (nextMap[u] = nextMap[u] || []).push(v); (predsMap[v] = predsMap[v] || []).push(u); }
    });
    var allRaw = lsJson('ie_chair_group_station_raw', {}), groupRaw = allRaw[flowKey] || allRaw[group] || {};
    Object.keys(predsMap).forEach(function (st) {
      var subInit = Number(groupRaw[st] && groupRaw[st].subInit || 0);
      var first = roundEvents.find(function (e) { return (e.station_id || '').trim() === st && e.start_time; });
      if (first && first.wip_before_start != null) {
        var wb = Number(first.wip_before_start);
        if (isFinite(wb) && wb > 0 && wb < 900) {
          var fsm = Date.parse(first.start_time);
          var minDone = Math.min.apply(null, predsMap[st].map(function (p) {
            return roundEvents.filter(function (e) { return (e.station_id || '').trim() === p && e.finish_time && Date.parse(e.finish_time) <= fsm; }).length;
          }));
          var inferred = Math.max(0, wb - (isFinite(minDone) ? minDone : 0));
          if (inferred > subInit) subInit = inferred;
        }
      }
      if (subInit > 0) predsMap[st].forEach(function (p) {
        rawDeltas.push({ t: minStartMs - 1000, event_time: new Date(minStartMs - 1000).toISOString(), buffer_id: p + '_' + st, station_id: st, action: 'INIT', delta: subInit, event_id: null });
      });
    });
    roundEvents.forEach(function (ev) {
      var st = (ev.station_id || '').trim(); if (!st) return;
      if (ev.start_time && predsMap[st] && predsMap[st].length) {
        var t = Date.parse(ev.start_time);
        if (isFinite(t)) predsMap[st].forEach(function (p) { rawDeltas.push({ t: t, event_time: new Date(t).toISOString(), buffer_id: p + '_' + st, station_id: st, action: 'START_CONSUME', delta: -1, event_id: ev.id || null }); });
      }
      var su = String(ev.status || '').toUpperCase();
      if (ev.finish_time && su !== 'SCRAP' && su !== 'NG' && nextMap[st] && nextMap[st].length) {
        var t2 = Date.parse(ev.finish_time);
        if (isFinite(t2)) nextMap[st].forEach(function (n) { rawDeltas.push({ t: t2, event_time: new Date(t2).toISOString(), buffer_id: st + '_' + n, station_id: st, action: 'FINISH_PRODUCE', delta: 1, event_id: ev.id || null }); });
      }
    });
    rawDeltas.sort(function (a, b) { return a.t - b.t || (b.delta - a.delta); });
    var bal = {};
    var changes = rawDeltas.map(function (d, idx) {
      var cur = bal[d.buffer_id] || 0, after = Math.max(0, cur + d.delta); bal[d.buffer_id] = after;
      var sp = splitToTaiwanDateAndTime(d.event_time);
      return { id: idx + 1, group_id: group, flow_key: flowKey, buffer_id: d.buffer_id, station_id: d.station_id, action: d.action, delta: after - cur, wip_after: after, event_id: d.event_id, event_date: sp.date, event_clock: sp.clock, event_time: d.event_time };
    });
    var run = { id: 'hist-' + flowKey, group_id: group, flow_key: flowKey, status: vr.isLive ? 'ACTIVE' : 'CLOSED', flow_snapshot: flowSnapshot,
      created_at: new Date(minStartMs).toISOString(), started_at: new Date(minStartMs).toISOString(), ended_at: new Date(maxEndMs).toISOString(), is_historical_reconstructed: true };
    return { run: run, changes: changes, events: roundEvents };
  }

  function ieBufferIds(flow) {
    var seen = {}, out = [];
    flow.filter(function (f) { return f.next_station_id && f.line_type !== 'REWORK'; }).forEach(function (f) { var id = f.station_id + '_' + f.next_station_id; if (!seen[id]) { seen[id] = 1; out.push(id); } });
    return out;
  }

  function ieComputeAnalysis(run, changes, events) {
    var flow = Array.isArray(run.flow_snapshot) ? run.flow_snapshot : [];
    var edges = ieBufferIds(flow);
    var start = Date.parse(run.started_at || run.created_at);
    var end = run.ended_at ? Date.parse(run.ended_at) : Date.now();
    var valid = isFinite(start) && end >= start && !!run.started_at;
    var byId = {}, balance = {}, areas = {}, maxima = {}, history = {};
    var edgeSet = {}; edges.forEach(function (id) { edgeSet[id] = 1; balance[id] = 0; areas[id] = 0; maxima[id] = 0; history[id] = []; });
    var cs = changes.slice().sort(function (a, b) { return Date.parse(a.event_time) - Date.parse(b.event_time) || a.id - b.id; });
    cs.filter(function (x) { return Date.parse(x.event_time) < start; }).forEach(function (x) { byId[x.buffer_id] = x.wip_after; if (edgeSet[x.buffer_id]) balance[x.buffer_id] = x.wip_after; });
    function sumBal() { return Object.keys(balance).reduce(function (a, k) { return a + balance[k]; }, 0); }
    var total = sumBal(), totalArea = 0, maxTotal = total, last = start, activeMs = 0;
    var totalHistory = [{ t: start, y: total }];
    edges.forEach(function (id) { maxima[id] = balance[id]; history[id].push({ t: start, y: balance[id] }); });
    var index = 0;
    while (index < cs.length && Date.parse(cs[index].event_time) < start) index++;
    while (valid && index < cs.length) {
      var t = Date.parse(cs[index].event_time);
      if (t > end) break;
      var rawDt = Math.max(0, t - last), dt = rawDt > IE_IDLE_PAUSE_LIMIT_MS ? 0 : rawDt;
      activeMs += dt;
      edges.forEach(function (id) { areas[id] += balance[id] * dt; });
      totalArea += total * dt;
      while (index < cs.length && Date.parse(cs[index].event_time) === t) {
        var ev = cs[index++]; byId[ev.buffer_id] = ev.wip_after; if (edgeSet[ev.buffer_id]) balance[ev.buffer_id] = ev.wip_after;
      }
      total = sumBal();
      edges.forEach(function (id) { maxima[id] = Math.max(maxima[id], balance[id]); history[id].push({ t: t, y: balance[id] }); });
      maxTotal = Math.max(maxTotal, total); totalHistory.push({ t: t, y: total }); last = t;
    }
    var rawRest = Math.max(0, end - last), rest = rawRest > IE_IDLE_PAUSE_LIMIT_MS ? 0 : rawRest;
    activeMs += rest;
    edges.forEach(function (id) { areas[id] += balance[id] * rest; history[id].push({ t: end, y: balance[id] }); });
    totalArea += total * rest; totalHistory.push({ t: end, y: total });
    var T = Math.max(1, activeMs);
    var stSeen = {}, stations = [];
    flow.filter(function (f) { return f.line_type !== 'REWORK'; }).forEach(function (f) { [f.station_id, f.next_station_id].forEach(function (s) { if (s && !stSeen[s]) { stSeen[s] = 1; stations.push(s); } }); });
    var starved = [], starvedTotal = 0, starvedN = 0, readyTotal = 0;
    stations.forEach(function (st) {
      var presS = {}, pres = [];
      flow.filter(function (f) { return f.next_station_id === st && f.line_type !== 'REWORK'; }).forEach(function (f) { if (!presS[f.station_id]) { presS[f.station_id] = 1; pres.push(f.station_id); } });
      if (!pres.length) return;
      var stationEvents = events.filter(function (e) { return e.station_id === st && e.start_time; }).sort(function (a, b) { return Date.parse(a.start_time) - Date.parse(b.start_time); });
      var hasRaw = cs.some(function (c) { return c.buffer_id === 'RAW_' + st; });
      var tracked = ['INIT_' + st].concat(pres.map(function (p) { return p + '_' + st; })).concat(hasRaw ? ['RAW_' + st] : []);
      var predEvents = events.filter(function (e) { return pres.indexOf(e.station_id) >= 0 && e.start_time; });
      var predEarliest = predEvents.length ? Math.min.apply(null, predEvents.map(function (e) { return Date.parse(e.start_time); }).filter(isFinite)) : start;
      var gapList = [], gapStart = Math.max(start, predEarliest);
      stationEvents.forEach(function (ev) {
        var s = Date.parse(ev.start_time);
        if (s > gapStart && s <= end) gapList.push([gapStart, s]);
        if (ev.finish_time) gapStart = Math.max(s, Date.parse(ev.finish_time)); else gapStart = Infinity;
      });
      var starveMs = 0, readyMs = 0, count = 0;
      gapList.forEach(function (g) {
        var a = g[0], b = g[1], cur = {};
        tracked.forEach(function (k) { cur[k] = 0; });
        cs.forEach(function (c) { if (Date.parse(c.event_time) <= a && tracked.indexOf(c.buffer_id) >= 0) cur[c.buffer_id] = c.wip_after; });
        var ready = function () { return (cur['INIT_' + st] > 0 || pres.every(function (p) { return cur[p + '_' + st] > 0; })) && (!hasRaw || cur['RAW_' + st] > 0); };
        var previous = a, isMissing = !ready(), episodeAcc = 0;
        var scoped = cs.filter(function (c) { return tracked.indexOf(c.buffer_id) >= 0 && Date.parse(c.event_time) > a && Date.parse(c.event_time) < b; });
        for (var k = 0; k < scoped.length;) {
          var tt = Date.parse(scoped[k].event_time);
          var segDt = (tt - previous) > IE_IDLE_PAUSE_LIMIT_MS ? 0 : Math.max(0, tt - previous);
          if (isMissing) { starveMs += segDt; episodeAcc += segDt; } else readyMs += segDt;
          while (k < scoped.length && Date.parse(scoped[k].event_time) === tt) { var ch = scoped[k++]; cur[ch.buffer_id] = ch.wip_after; }
          var nowMissing = !ready();
          if (isMissing && !nowMissing) { if (episodeAcc > 0) count++; episodeAcc = 0; }
          else if (!isMissing && nowMissing) episodeAcc = 0;
          isMissing = nowMissing; previous = tt;
        }
        var tail = (b - previous) > IE_IDLE_PAUSE_LIMIT_MS ? 0 : Math.max(0, b - previous);
        if (isMissing) { starveMs += tail; episodeAcc += tail; if (episodeAcc > 0) count++; } else readyMs += tail;
      });
      starvedTotal += starveMs; starvedN += count; readyTotal += readyMs;
      starved.push({ station: st, count: count, totalMs: starveMs, avgMs: count ? starveMs / count : 0, readyMs: readyMs });
    });
    var perBuffer = edges.map(function (id) { return { id: id, current: balance[id], avg: valid ? areas[id] / T : 0, max: maxima[id] }; });
    return { start: start, end: end, valid: valid, perBuffer: perBuffer, avgTotal: valid ? totalArea / T : 0, maxTotal: maxTotal, lastBuffers: byId, totalHistory: totalHistory, history: history, starved: starved, starvedTotal: starvedTotal, starvedN: starvedN, readyTotal: readyTotal };
  }

  /* production_run 選擇（唯讀） */
  async function loadRuns() {
    var sel = $('runSelect'); if (!sel || !S.group) return;
    try {
      var rows = await window.IESB.get('production_run?group_id=eq.' + enc(S.group) + '&select=*&order=created_at.desc&limit=100');
      S.runs = Array.isArray(rows) ? rows : [];
    } catch (e) { S.runs = []; }
    var h = '<option value="">即時由 Event 推算（預設）</option>' + S.runs.map(function (r) {
      return '<option value="' + esc(r.id) + '">雲端 Run：' + esc(r.flow_key || r.id) + '｜' + esc(r.status || '') + '｜' + esc(r.started_at ? new Date(r.started_at).toLocaleString() : '尚未開始') + '</option>';
    }).join('');
    setHTML(sel, h);
    if (S.runSel && !S.runs.some(function (r) { return String(r.id) === S.runSel; })) S.runSel = '';
    sel.value = S.runSel;
  }
  async function getCloudRunBundle(runId, force) {
    var run = S.runs.find(function (r) { return String(r.id) === String(runId); });
    if (!run) return null;
    var c = S.tlCache[runId];
    if (!c || force || run.status === 'ACTIVE') {
      var rows = [];
      try { rows = await window.IESB.getAll('wip_timeline', 'run_id=eq.' + enc(runId) + '&order=event_time.asc'); } catch (e) { rows = []; }
      var changes = rows.map(function (t) {
        return { id: 0, group_id: t.group_id, flow_key: t.flow_key || run.flow_key, buffer_id: t.buffer_id, station_id: t.station_id || t.from_station, action: t.action || t.event_type,
          delta: t.delta != null ? t.delta : t.delta_wip, wip_after: t.wip_after, event_id: t.event_id || t.source_event_id, event_date: t.event_date, event_clock: t.event_clock, event_time: t.event_time };
      }).sort(function (a, b) { return Date.parse(a.event_time) - Date.parse(b.event_time); });
      changes.forEach(function (x, i) { x.id = i + 1; });
      c = S.tlCache[runId] = { changes: changes };
    }
    var fk = run.flow_key || '', vr;
    if (/-OFFICIAL$/.test(fk)) vr = { mode: 'OFFICIAL', round: null };
    else { var mm = fk.match(/-T(\d+)$/); vr = { mode: 'TEST', round: mm ? parseInt(mm[1], 10) : 1 }; }
    var events = S.events.filter(function (r) { return r.group_id === S.group && isEventInTargetRoundAllStatus(r, vr) && r.start_time; })
      .sort(function (a, b) { return Date.parse(a.start_time) - Date.parse(b.start_time); });
    return { run: run, changes: c.changes, events: events };
  }

  async function ieUpdateWipDashboard(group, vr, force) {
    var status = $('wipStatus'), flowKey = getFlowKeyForRound(group, vr);
    try {
      var built = null;
      if (S.runSel) built = await getCloudRunBundle(S.runSel, force);
      else if (S.events.some(function (r) { return r.group_id === group && isEventInTargetRoundAllStatus(r, vr) && r.start_time; })) built = reconstructHistoricalWip(group, vr, flowKey);
      if (!built) {
        S.dispRun = null; S.wipAnalysis = null; S.dispChanges = []; S.dispEvents = [];
        setText(status, '此組、此場次尚無打卡紀錄或尚未建立 WIP 追蹤；第一支手機開啟後將建立場次，第一個 Start 開始觀察。');
        ['avgWip', 'maxWip', 'starvedTotal', 'starvedAvg'].forEach(function (id) { setText($(id), '--'); });
        setHTML($('bufferStats'), ''); setHTML($('starvedStats'), ''); setHTML($('wipChart'), '<span class="muted small">尚無 WIP 事件</span>');
        return;
      }
      var run = built.run;
      if (!S.dispRun || S.dispRun.id !== run.id) { var bs = $('wipBufferSelect'); if (bs) bs.value = 'TOTAL'; }
      S.dispRun = run; S.dispChanges = built.changes; S.dispEvents = built.events;
      var rateEl = $('reworkRate'), saved = localStorage.getItem('ie_rework_rate_' + group);
      if (rateEl && saved !== null && rateEl.dataset.group !== group) rateEl.value = saved;
      if (rateEl) rateEl.dataset.group = group;
      ieUpdateReworkCost();
      var a = ieComputeAnalysis(run, built.changes, built.events); S.wipAnalysis = a;
      var fmt = function (n) { return Number(n || 0).toFixed(2); };
      setText($('avgWip'), a.valid ? fmt(a.avgTotal) + ' 件' : '--');
      setText($('maxWip'), a.valid ? a.maxTotal + ' 件' : '--');
      setText($('starvedTotal'), ieSeconds(a.starvedTotal) + ' 秒');
      setText($('starvedAvg'), ieSeconds(a.starvedN ? a.starvedTotal / a.starvedN : 0) + ' 秒');
      var src = run.is_historical_reconstructed ? '📊 由歷史 Event 自動推算繪圖' : '☁ 雲端 production_run（' + (run.status || '') + '）';
      setText(status, '場次 ' + run.flow_key + '｜' + src + '｜' + (run.started_at ? '起點 ' + new Date(run.started_at).toLocaleString() + '｜' : '尚未開始掃碼｜') +
        (run.ended_at ? '終點 ' + new Date(run.ended_at).toLocaleString() : '分析至目前時刻') + '｜WIP 事件 ' + built.changes.length + ' 筆（加工紀錄 ' + built.events.length + ' 筆）');
      var bt = '<thead><tr><th>Buffer</th><th class="num">目前 WIP</th><th class="num">平均 WIP</th><th class="num">最大 WIP</th></tr></thead><tbody>' +
        (a.perBuffer.map(function (r) { return '<tr><td>' + esc(r.id) + '</td><td class="num">' + r.current + '</td><td class="num">' + fmt(r.avg) + '</td><td class="num">' + r.max + '</td></tr>'; }).join('') || '<tr><td colspan="4" class="empty">無 Buffer</td></tr>') + '</tbody>';
      setHTML($('bufferStats'), bt);
      var st = '<thead><tr><th>工站</th><th class="num">Starved 次數</th><th class="num">累計 Starved 秒</th><th class="num">平均每次秒數</th><th class="num">累計 Ready 秒</th></tr></thead><tbody>' +
        (a.starved.map(function (r) { return '<tr><td>' + esc(r.station) + '</td><td class="num">' + r.count + '</td><td class="num">' + ieSeconds(r.totalMs) + '</td><td class="num">' + ieSeconds(r.avgMs) + '</td><td class="num">' + ieSeconds(r.readyMs) + '</td></tr>'; }).join('') || '<tr><td colspan="5" class="empty">無資料</td></tr>') + '</tbody>';
      setHTML($('starvedStats'), st);
      var sel = $('wipBufferSelect'), prior = sel.value;
      var oh = '<option value="TOTAL">全線合計</option>' + a.perBuffer.map(function (x) { return '<option value="' + esc(x.id) + '">' + esc(x.id) + '</option>'; }).join('');
      if (sel.__h !== oh) { sel.__h = oh; sel.innerHTML = oh; }
      sel.value = Array.prototype.some.call(sel.options, function (o) { return o.value === prior; }) ? prior : 'TOTAL';
      ieDrawSelectedWipChart();
    } catch (e) { setText(status, 'WIP 分析失敗：' + e.message); console.error(e); }
  }

  function ieFormatClockShort(ms) {
    var d = new Date(ms), p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function ieFormatElapsedLabel(sec) {
    var s = Math.max(0, Math.round(sec));
    if (s < 60) return '+' + s + 's';
    var m = Math.floor(s / 60), r = s % 60;
    return r > 0 ? '+' + s + 's (' + m + 'm' + r + 's)' : '+' + s + 's (' + m + 'm)';
  }

  function ieBuildCompressedTimeMapper(startMs, endMs, allTimesMs) {
    var PAUSE = IE_IDLE_PAUSE_LIMIT_MS, VIS = 15000;
    var uniq = {}; [startMs, endMs].concat(allTimesMs.filter(function (t) { return isFinite(t) && t >= startMs && t <= endMs; })).forEach(function (t) { uniq[t] = 1; });
    var sorted = Object.keys(uniq).map(Number).sort(function (a, b) { return a - b; });
    var anchors = [{ real: sorted[0], virt: 0, active: 0, isBreakAfter: false, breakSec: 0 }], virtAcc = 0, activeAcc = 0, breaks = [];
    for (var i = 1; i < sorted.length; i++) {
      var dt = Math.max(0, sorted[i] - sorted[i - 1]);
      if (dt > PAUSE) {
        anchors[anchors.length - 1].isBreakAfter = true; anchors[anchors.length - 1].breakSec = Math.round(dt / 1000);
        breaks.push({ fromReal: sorted[i - 1], toReal: sorted[i], virtMid: virtAcc + VIS / 2, breakSec: Math.round(dt / 1000) });
        virtAcc += VIS;
      } else { virtAcc += dt; activeAcc += dt; }
      anchors.push({ real: sorted[i], virt: virtAcc, active: activeAcc, isBreakAfter: false, breakSec: 0 });
    }
    var totalVirtMs = Math.max(1, virtAcc), totalActiveMs = Math.max(1, activeAcc);
    function toVirt(t) {
      if (t <= anchors[0].real) return 0;
      if (t >= anchors[anchors.length - 1].real) return totalVirtMs;
      for (var i = 0; i < anchors.length - 1; i++) {
        var a0 = anchors[i], a1 = anchors[i + 1];
        if (t >= a0.real && t <= a1.real) return a0.virt + ((t - a0.real) / Math.max(1, a1.real - a0.real)) * (a1.virt - a0.virt);
      }
      return totalVirtMs;
    }
    function toActiveSec(t) {
      if (t <= anchors[0].real) return 0;
      if (t >= anchors[anchors.length - 1].real) return totalActiveMs / 1000;
      for (var i = 0; i < anchors.length - 1; i++) {
        var a0 = anchors[i], a1 = anchors[i + 1];
        if (t >= a0.real && t <= a1.real) {
          if (a0.isBreakAfter) return a0.active / 1000;
          return (a0.active + ((t - a0.real) / Math.max(1, a1.real - a0.real)) * (a1.active - a0.active)) / 1000;
        }
      }
      return totalActiveMs / 1000;
    }
    function fromVirtRatio(ratio) {
      var tv = Math.max(0, Math.min(1, ratio)) * totalVirtMs;
      for (var i = 0; i < anchors.length - 1; i++) {
        var a0 = anchors[i], a1 = anchors[i + 1];
        if (tv >= a0.virt && tv <= a1.virt) {
          var r = (tv - a0.virt) / Math.max(1, a1.virt - a0.virt);
          return { realMs: a0.real + r * (a1.real - a0.real), activeSec: a0.isBreakAfter ? a0.active / 1000 : (a0.active + r * (a1.active - a0.active)) / 1000 };
        }
      }
      var l = anchors[anchors.length - 1]; return { realMs: l.real, activeSec: l.active / 1000 };
    }
    return { totalVirtMs: totalVirtMs, totalActiveMs: totalActiveMs, breaks: breaks, toVirt: toVirt, toActiveSec: toActiveSec, fromVirtRatio: fromVirtRatio };
  }

  function ieDrawSelectedWipChart() {
    var target = $('wipChart'), a = S.wipAnalysis;
    if (!target) return;
    if (!a || !a.valid) { target.textContent = '等待首筆開工事件'; target.__h = null; return; }
    var buffer = $('wipBufferSelect').value, mode = ($('wipXAxisMode') || {}).value || 'BOTH';
    var records = buffer === 'TOTAL' ? a.totalHistory : (a.history[buffer] || []);
    if (!records.length) { target.textContent = '此 Buffer 尚無 WIP 變化紀錄'; target.__h = null; return; }
    var max = Math.max.apply(null, [1].concat(records.map(function (r) { return r.y; })));
    var bf = a.perBuffer.find(function (b) { return b.id === buffer; });
    var avgVal = buffer === 'TOTAL' ? Number(a.avgTotal || 0) : Number((bf && bf.avg) || 0);
    var W = 860, H = 320, padL = 64, padR = 36, padT = 28, padB = 64, plotW = W - padL - padR, plotH = H - padT - padB, baseY = padT + plotH;
    var allMs = records.map(function (r) { return r.t; })
      .concat((S.dispChanges || []).map(function (c) { return Date.parse(c.event_time); }).filter(isFinite));
    (S.dispEvents || []).forEach(function (e) { [Date.parse(e.start_time), Date.parse(e.finish_time)].forEach(function (t) { if (isFinite(t)) allMs.push(t); }); });
    var mapper = ieBuildCompressedTimeMapper(a.start, a.end, allMs);
    var x = function (t) { return padL + Math.max(0, Math.min(1, mapper.toVirt(t) / mapper.totalVirtMs)) * plotW; };
    var y = function (v) { return baseY - plotH * (Math.max(0, v) / max); };
    var yStep = max <= 10 ? 1 : (max <= 25 ? 2 : (max <= 50 ? 5 : Math.ceil(max / 10))), yTicks = [];
    for (var v = 0; v <= max; v += yStep) yTicks.push(v);
    if (yTicks[yTicks.length - 1] !== max) yTicks.push(max);
    var yGrid = yTicks.map(function (v) {
      var py = y(v).toFixed(1), z = v === 0;
      return '<line x1="' + padL + '" y1="' + py + '" x2="' + (padL + plotW) + '" y2="' + py + '" stroke="' + (z ? '#64748b' : '#e2e8f0') + '" stroke-width="' + (z ? 1.5 : 1) + '"' + (z ? '' : ' stroke-dasharray="4 3"') + '/>' +
        '<text x="' + (padL - 10) + '" y="' + (Number(py) + 4).toFixed(1) + '" text-anchor="end" font-size="12" font-weight="600" fill="#334155">' + v + ' 件</text>';
    }).join('');
    var xTicks = [];
    for (var i = 0; i <= 6; i++) { var mp = mapper.fromVirtRatio(i / 6); xTicks.push({ tMs: mp.realMs, el: mp.activeSec, px: padL + plotW * (i / 6) }); }
    var xGrid = xTicks.map(function (tk, idx) {
      var px = tk.px.toFixed(1), edge = (idx === 0 || idx === xTicks.length - 1), anc = idx === 0 ? 'start' : (idx === xTicks.length - 1 ? 'end' : 'middle');
      var elS = idx === 0 ? '0s (起點)' : ieFormatElapsedLabel(tk.el), ck = ieFormatClockShort(tk.tMs), lab;
      if (mode === 'ELAPSED') lab = '<text x="' + px + '" y="' + (baseY + 22) + '" text-anchor="' + anc + '" font-size="12" font-weight="700" fill="#0f766e">' + esc(elS) + '</text>';
      else if (mode === 'CLOCK') lab = '<text x="' + px + '" y="' + (baseY + 22) + '" text-anchor="' + anc + '" font-size="12" font-weight="600" fill="#334155">' + ck + '</text>';
      else lab = '<text x="' + px + '" y="' + (baseY + 20) + '" text-anchor="' + anc + '" font-size="12" font-weight="700" fill="#0f766e">' + esc(elS) + '</text><text x="' + px + '" y="' + (baseY + 37) + '" text-anchor="' + anc + '" font-size="11" fill="#64748b">' + ck + '</text>';
      return '<line x1="' + px + '" y1="' + padT + '" x2="' + px + '" y2="' + baseY + '" stroke="' + (edge ? '#94a3b8' : '#f1f5f9') + '" stroke-width="1"/><line x1="' + px + '" y1="' + baseY + '" x2="' + px + '" y2="' + (baseY + 5) + '" stroke="#64748b" stroke-width="1.5"/>' + lab;
    }).join('');
    var breakLines = mapper.breaks.map(function (b) {
      var bp = (padL + (b.virtMid / mapper.totalVirtMs) * plotW).toFixed(1), bm = Math.round(b.breakSec / 60);
      var bl = bm >= 60 ? '⏸已折疊跨天休假(' + (bm / 60).toFixed(1) + 'h)' : '⏸已折疊空窗(' + bm + 'm)';
      return '<line x1="' + bp + '" y1="' + padT + '" x2="' + bp + '" y2="' + baseY + '" stroke="#a855f7" stroke-width="1.5" stroke-dasharray="4 3"/>' +
        '<rect x="' + (Number(bp) - 58).toFixed(1) + '" y="' + (padT + 2) + '" width="116" height="16" rx="4" fill="#faf5ff" stroke="#d8b4fe"/>' +
        '<text x="' + bp + '" y="' + (padT + 13) + '" text-anchor="middle" font-size="10" font-weight="700" fill="#7e22ce">' + esc(bl) + '</text>';
    }).join('');
    var pts = [], area = ['M ' + x(records[0].t).toFixed(1) + ' ' + baseY.toFixed(1)];
    records.forEach(function (p, i) {
      var px = x(p.t).toFixed(1), py = y(p.y).toFixed(1);
      if (i === 0) { pts.push('M ' + px + ' ' + py); area.push('L ' + px + ' ' + py); return; }
      pts.push('H ' + px + ' V ' + py); area.push('H ' + px + ' V ' + py);
    });
    area.push('L ' + x(records[records.length - 1].t).toFixed(1) + ' ' + baseY.toFixed(1) + ' Z');
    var avgLine = '';
    if (avgVal > 0 && avgVal <= max) {
      var ap = y(avgVal).toFixed(1);
      avgLine = '<line x1="' + padL + '" y1="' + ap + '" x2="' + (padL + plotW) + '" y2="' + ap + '" stroke="#f59e0b" stroke-width="1.8" stroke-dasharray="6 4"/>' +
        '<rect x="' + (padL + plotW - 128) + '" y="' + (Number(ap) - 18).toFixed(1) + '" width="124" height="17" rx="4" fill="#fffbeb" stroke="#fcd34d"/>' +
        '<text x="' + (padL + plotW - 66) + '" y="' + (Number(ap) - 6).toFixed(1) + '" text-anchor="middle" font-size="11" font-weight="700" fill="#b45309">平均 WIP: ' + avgVal.toFixed(2) + ' 件</text>';
    }
    var byTime = {};
    (S.dispChanges || []).forEach(function (ch) {
      if (buffer !== 'TOTAL' && ch.buffer_id !== buffer) return;
      var t = Date.parse(ch.event_time); if (!isFinite(t)) return;
      var lab = ch.action === 'FINISH_PRODUCE' ? ch.station_id + ' 完工送出 (+' + ch.delta + ' ➔ ' + ch.buffer_id + ')'
        : (ch.action === 'START_CONSUME' ? ch.station_id + ' 開工領用 (' + ch.delta + ' 自 ' + ch.buffer_id + ')' : ch.buffer_id + ' 初始備料 (+' + ch.delta + ')');
      (byTime[t] = byTime[t] || []); if (byTime[t].indexOf(lab) < 0) byTime[t].push(lab);
    });
    var extra = {};
    (S.dispEvents || []).forEach(function (ev) {
      var st = (ev.station_id || '').trim(), pid = ev.product_id || '';
      if (buffer !== 'TOTAL') { var uv = buffer.split('_'); if (st !== uv[0] && st !== uv[1]) return; }
      [['start_time', '開工'], ['finish_time', '完工']].forEach(function (p) {
        if (!ev[p[0]]) return;
        var t = Date.parse(ev[p[0]]);
        if (isFinite(t) && t >= a.start && t <= a.end) {
          extra[t] = 1; byTime[t] = byTime[t] || [];
          if (!byTime[t].some(function (s) { return s.indexOf(st + ' ' + p[1]) >= 0; })) byTime[t].push(st + ' ' + p[1] + ' (' + pid + ')');
        }
      });
    });
    var baseKeys = {}; records.forEach(function (r) { baseKeys[r.t] = 1; });
    var extraOnly = Object.keys(extra).map(Number).filter(function (t) { return !baseKeys[t]; }).sort(function (p, q) { return p - q; });
    var plotRecs = [], eIdx = 0, curY = records[0] ? records[0].y : 0;
    for (var ri = 0; ri < records.length; ri++) {
      var r = records[ri];
      while (eIdx < extraOnly.length && extraOnly[eIdx] < r.t) plotRecs.push({ t: extraOnly[eIdx++], y: curY });
      curY = r.y;
      plotRecs.push({ t: r.t, y: r.y, isInitPoint: (ri === 0 && ri + 1 < records.length && records[ri + 1].t === r.t) });
    }
    while (eIdx < extraOnly.length) plotRecs.push({ t: extraOnly[eIdx++], y: curY });
    var dots = plotRecs.map(function (p, i) {
      var px = x(p.t).toFixed(1), py = y(p.y).toFixed(1), el = mapper.toActiveSec(p.t).toFixed(1), clk = new Date(p.t).toLocaleString();
      var nextT = i < plotRecs.length - 1 ? plotRecs[i + 1].t : p.t, rh = Math.max(0, nextT - p.t);
      var hold = (rh > IE_IDLE_PAUSE_LIMIT_MS ? 0 : rh / 1000).toFixed(1), peak = (p.y === max && max > 0);
      var reasons = p.isInitPoint ? '場次初始預設 WIP（前置工站數 × 可開工套數 = ' + p.y + ' 件）'
        : ((byTime[p.t] || []).slice(0, 5).join('；') || (i === 0 ? '場次觀測起點' : (i === plotRecs.length - 1 ? '場次觀測終點' : '狀態延續')));
      return '<g class="pr-dotg" data-px="' + px + '" data-py="' + py + '" data-elapsed="' + el + '" data-clock="' + esc(clk) + '" data-wip="' + p.y + '" data-hold="' + hold + '" data-peak="' + (peak ? 1 : 0) + '" data-reason="' + esc(reasons) + '">' +
        '<circle cx="' + px + '" cy="' + py + '" r="12" fill="transparent"/><circle class="pr-dot-c" cx="' + px + '" cy="' + py + '" r="' + (peak ? 5.5 : 4) + '" fill="' + (peak ? '#dc2626' : '#0d9488') + '" stroke="#fff" stroke-width="1.8"/></g>';
    }).join('');
    var pauseHint = mapper.breaks.length ? '｜已自動折疊 ' + mapper.breaks.length + ' 段跨天/中場空窗' : '';
    var svg = '<svg id="pr-wipSvg" viewBox="0 0 ' + W + ' ' + H + '" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="' + esc(buffer) + ' WIP 階梯時間圖">' +
      '<defs><linearGradient id="pr-wipGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#14b8a6" stop-opacity="0.26"/><stop offset="100%" stop-color="#14b8a6" stop-opacity="0.03"/></linearGradient></defs>' +
      yGrid + xGrid + '<line x1="' + padL + '" y1="' + padT + '" x2="' + padL + '" y2="' + baseY + '" stroke="#64748b" stroke-width="1.5"/>' +
      '<path d="' + area.join(' ') + '" fill="url(#pr-wipGrad)"/>' + avgLine + breakLines +
      '<path d="' + pts.join(' ') + '" fill="none" stroke="#0d9488" stroke-width="2.6" stroke-linejoin="round"/>' +
      '<line id="pr-wipVLine" x1="0" y1="' + padT + '" x2="0" y2="' + baseY + '" stroke="#0f172a" stroke-width="1" stroke-dasharray="3 3" style="display:none;pointer-events:none"/>' + dots +
      '<text x="' + (padL - 46) + '" y="' + (padT - 10) + '" font-size="12" font-weight="700" fill="#334155">▲ 在製品數量 (WIP 件數)</text>' +
      '<text x="' + (padL + plotW / 2) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="12" font-weight="700" fill="#475569">生產活動有效時間軸（有效作業歷時 ' + (mapper.totalActiveMs / 1000).toFixed(1) + ' 秒' + pauseHint + '） ➔</text></svg>' +
      '<div id="pr-wipTip" class="pr-tip" style="display:none"></div>';
    target.innerHTML = svg; target.__h = null;
    var tip = $('wipTip'), vLine = $('wipVLine'), svgEl = $('wipSvg');
    target.querySelectorAll('.pr-dotg').forEach(function (g) {
      g.addEventListener('mouseenter', function () {
        var d = g.dataset, px = Number(d.px), py = Number(d.py), dot = g.querySelector('.pr-dot-c');
        if (dot) dot.setAttribute('r', '7');
        vLine.setAttribute('x1', px); vLine.setAttribute('x2', px); vLine.style.display = 'block';
        tip.innerHTML = '<div class="pr-tip-h">📍 座標點 (X: +' + esc(d.elapsed) + 's, Y: ' + esc(d.wip) + ' 件)' + (d.peak === '1' ? ' <span class="pr-tip-peak">🔥 最高峰</span>' : '') + '</div>' +
          '<div>⏱ <b>開工經過時間：</b>+' + esc(d.elapsed) + ' 秒</div><div>🕒 <b>實際打卡時刻：</b>' + esc(d.clock) + '</div>' +
          '<div>📦 <b>當下在製品數：</b><b class="pr-tip-y">' + esc(d.wip) + ' 件</b>（維持 ' + esc(d.hold) + ' 秒）</div>' +
          '<div class="pr-tip-r">🔧 <b>事件：</b>' + esc(d.reason) + '</div>';
        tip.style.display = 'block';
        var sr = svgEl.getBoundingClientRect(), wr = target.getBoundingClientRect();
        var cx = (sr.left - wr.left) + px * (sr.width / W) + target.scrollLeft, cy = (sr.top - wr.top) + py * (sr.height / H);
        var tw = tip.offsetWidth || 240, th = tip.offsetHeight || 120, left = cx + 14;
        if (left + tw > target.scrollLeft + target.clientWidth - 10) left = cx - tw - 14;
        tip.style.left = Math.max(8, left) + 'px'; tip.style.top = Math.max(8, cy - th - 10) + 'px';
      });
      g.addEventListener('mouseleave', function () {
        var dot = g.querySelector('.pr-dot-c'); if (dot) dot.setAttribute('r', g.dataset.peak === '1' ? '5.5' : '4');
        vLine.style.display = 'none'; tip.style.display = 'none';
      });
    });
  }

  function ieUpdateReworkCost() {
    var rateEl = $('reworkRate'), run = S.dispRun, group = run && run.group_id;
    if (!group || !rateEl) return;
    var rate = Math.max(0, Number(rateEl.value) || 0);
    try { localStorage.setItem('ie_rework_rate_' + group, String(rate)); } catch (e) {}
    var rw = {}; (run.flow_snapshot || []).filter(function (f) { return f.line_type === 'REWORK'; }).forEach(function (f) { rw[f.station_id] = 1; });
    var done = S.dispEvents.filter(function (ev) { return ev.status === 'COMPLETED' && rw[ev.station_id]; });
    var total = done.reduce(function (a, ev) { return a + (Number(ev.duration_sec) || 0); }, 0);
    setText($('reworkSummary'), '重工完成 ' + done.length + ' 件｜累計 ' + total.toFixed(1) + ' 秒｜平均 ' + (done.length ? (total / done.length).toFixed(1) : '0.0') + ' 秒／件');
    setText($('reworkCost'), '估計成本：' + (total / 3600 * rate).toFixed(2) + ' 元');
  }

  function ieExportWipCsv() {
    if (!S.dispRun || !S.dispChanges.length) { alert('沒有可匯出的 WIP 事件'); return; }
    var cols = ['run_id', 'group_id', 'flow_key', 'buffer_id', 'station_id', 'action', 'delta', 'wip_after', 'event_id', 'event_date', 'event_clock', 'event_time'];
    var q = function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; };
    var lines = [cols.join(',')].concat(S.dispChanges.map(function (r) {
      var sp = splitToTaiwanDateAndTime(r.event_time), o = {}; Object.keys(r).forEach(function (k) { o[k] = r[k]; });
      o.run_id = S.dispRun.id; o.event_date = r.event_date || sp.date; o.event_clock = r.event_clock || sp.clock;
      return cols.map(function (c) { return q(o[c]); }).join(',');
    }));
    download(new Blob(['\uFEFF', lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }), 'WIP_' + S.dispRun.flow_key + '_' + String(S.dispRun.id).slice(0, 8) + '.csv');
  }

  /* ================= 匯出 ================= */
  function exportCsv() {
    if (!S.events.length) return;
    var cols = ['id', 'group_id', 'round_flow_id', 'product_id', 'station_id', 'station_flow', 'part_no', 'wip_before_start', 'start_date', 'start_clock', 'finish_date', 'finish_clock', 'start_time', 'finish_time', 'duration_sec', 'wip_after_finish', 'status'];
    var qv = function (v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    var out = [cols.join(',')];
    S.events.forEach(function (row) {
      var part = getStationPart(row.group_id, row.station_id), fi = getStationFlowInfoForEvent(row);
      var ss = splitToTaiwanDateAndTime(row.start_time), fs = splitToTaiwanDateAndTime(row.finish_time);
      out.push([row.id, row.group_id, '"' + (fi.flowKey || '') + '"', qv(row.product_id), qv(row.station_id), '"' + (fi.csvFlow || row.station_id || '') + '"', '"' + (part || '') + '"',
        row.wip_before_start == null ? '' : row.wip_before_start, row.start_date || ss.date, row.start_clock || ss.clock, row.finish_date || fs.date, row.finish_clock || fs.clock,
        row.start_time == null ? '' : row.start_time, row.finish_time == null ? '' : row.finish_time, row.duration_sec == null ? '' : row.duration_sec, row.wip_after_finish == null ? '' : row.wip_after_finish, qv(row.status)].join(','));
    });
    var t = S.activityTakt;
    if (t && t.taktSec !== null) {
      out.push(''); out.push('【本次生產活動 Cycle Time 統計摘要】');
      out.push('計算場次,共產出成品組數(組),該次活動總耗時(秒),本次活動 Cycle Time(秒/組)');
      out.push('"' + t.roundLabel + '",' + t.outputSets + ',' + t.totalSec.toFixed(1) + ',' + t.taktSec.toFixed(1));
    }
    download(new Blob(['\uFEFF' + out.join('\n')], { type: 'text/csv;charset=utf-8;' }), 'ie_chair_data_' + S.group + '.csv');
  }

  async function exportJson() {
    if (!S.events.length) return;
    var btn = $('downloadJsonBtn'), orig = btn.textContent;
    btn.disabled = true; btn.textContent = '⏳ 打包 JSON 3.0 中...';
    var toTw = function (iso) {
      if (!iso) return null;
      if (typeof iso === 'string' && /\+08:00$/.test(iso)) return iso;
      var d = new Date(iso); if (isNaN(d.getTime())) return iso;
      return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
    };
    var cleanLine = function (v) { return String(v || 'MAIN').replace(/::[a-zA-Z0-9_]+/g, '').replace(/['"]/g, '').trim().toUpperCase() || 'MAIN'; };
    var runName = function (code) {
      var zh = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
      if (String(code).endsWith('-OFFICIAL')) return '正式生產實驗';
      var m = String(code).match(/-T(\d+)$/);
      if (m) { var n = parseInt(m[1], 10); return '第' + (n >= 1 && n <= 10 ? zh[n] : n) + '次實驗'; }
      return '生產實驗';
    };
    var isUuid = function (v) { return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(v.trim()); };
    var g = S.group, SB = window.IESB;
    try {
      var safe = function (p) { return p.catch(function () { return []; }); };
      var res = await Promise.all([
        safe(SB.get('station_flow?or=(group_id.eq.' + enc(g) + ',group_id.like.' + enc(g) + '-*)&order=station_id.asc')),
        safe(SB.get('station_wip?or=(group_id.eq.' + enc(g) + ',group_id.like.' + enc(g) + '-*)&select=id,group_id,station_id,input_wip,output_wip,updated_at&limit=2000')),
        safe(SB.get('production_run?group_id=eq.' + enc(g) + '&select=*&order=created_at.asc&limit=500')),
        safe(SB.get('wip_timeline?group_id=eq.' + enc(g) + '&select=*&order=id.asc&limit=3000'))
      ]);
      var rawFlows = Array.isArray(res[0]) ? res[0] : [], rawWips = Array.isArray(res[1]) ? res[1] : [], rawRuns = Array.isArray(res[2]) ? res[2] : [], dbTl = Array.isArray(res[3]) ? res[3] : [];
      var dbRunByCode = {}, dbRunCodeByUuid = {};
      rawRuns.forEach(function (r) { var c = String(r.flow_key || r.run_code || '').trim(); if (c) { dbRunByCode[c] = r; if (r.id) dbRunCodeByUuid[String(r.id)] = c; } });
      var rounds = {};
      var ta1 = S.events.slice().sort(function (a, b) { return Date.parse(a.start_time || 0) - Date.parse(b.start_time || 0); }).map(function (row) {
        var grp = (row.group_id || '').trim().split('-')[0], isT = isTestProductId(row.product_id), rr = isT ? (getTestRoundFromProductId(row.product_id) || 1) : null;
        var code = isT ? grp + '-T' + rr : grp + '-OFFICIAL';
        if (!rounds[code]) rounds[code] = { group: grp, flowKey: code, viewRound: !isT ? { mode: 'OFFICIAL', round: null, label: '正式實作', isLive: false } : { mode: 'TEST', round: rr, label: '第 ' + rr + ' 次測試', isLive: false } };
        var rb = row.wip_before_start, inf = rb === 9999 || (typeof rb === 'number' && rb >= 9000);
        var cb = (rb == null || inf) ? null : Number(rb), ca = row.wip_after_finish == null ? null : Number(row.wip_after_finish), dr = dbRunByCode[code];
        return { id: String(row.id || ''), group_id: grp, run_id: code, run_code: code, run_uuid: isUuid(row.run_id) ? row.run_id : ((dr && dr.id) || null),
          product_id: row.product_id || '', station_id: (row.station_id || '').trim(), start_time: toTw(row.start_time), finish_time: toTw(row.finish_time),
          duration_sec: row.duration_sec != null ? Number(row.duration_sec) : null, status: row.status || 'COMPLETED', supply_mode: inf ? 'INFINITE' : 'BUFFER', wip_before_start: cb, wip_after_finish: ca };
      });
      var ta4Map = {};
      Object.keys(rounds).forEach(function (code) {
        var info = rounds[code], be = ta1.filter(function (e) { return e.run_id === code; });
        var sl = be.map(function (e) { return Date.parse(e.start_time); }).filter(isFinite), el = be.map(function (e) { return Date.parse(e.finish_time || e.start_time); }).filter(isFinite);
        var dr = dbRunByCode[code];
        var sMs = sl.length ? Math.min.apply(null, sl) : (dr && dr.started_at ? Date.parse(dr.started_at) : null);
        var eMs = el.length ? Math.max.apply(null, el) : (dr && dr.ended_at ? Date.parse(dr.ended_at) : null);
        var dur = (sMs !== null && eMs !== null && eMs >= sMs) ? Number(((eMs - sMs) / 1000).toFixed(1)) : null;
        var allDone = be.length > 0 && be.every(function (e) { return e.status === 'COMPLETED'; });
        var withUuid = be.find(function (e) { return e.run_uuid; });
        ta4Map[code] = { run_id: code, run_code: code, run_uuid: (dr && dr.id) || (withUuid && withUuid.run_uuid) || null, group_id: info.group, run_name: runName(code),
          started_at: sMs !== null ? toTw(new Date(sMs).toISOString()) : toTw((dr && dr.started_at) || null), ended_at: eMs !== null ? toTw(new Date(eMs).toISOString()) : toTw((dr && dr.ended_at) || null),
          duration_sec: dur, status: allDone ? 'CLOSED' : ((dr && dr.status) || 'ACTIVE') };
      });
      var ta4 = Object.keys(ta4Map).map(function (k) { return ta4Map[k]; }).sort(function (a, b) { return a.group_id.localeCompare(b.group_id) || a.run_id.localeCompare(b.run_id); });
      var suffixed = {}; rawWips.map(function (w) { return String(w.group_id || '').trim(); }).filter(function (x) { return x.indexOf('-') >= 0; }).forEach(function (x) { suffixed[x.split('-')[0]] = 1; });
      var latestRun = {}; ta4.forEach(function (r) { latestRun[r.group_id] = r.run_id; });
      var ta2 = [], seenW = {};
      rawWips.forEach(function (w, idx) {
        var gid = String(w.group_id || '').trim(); if (!gid) return;
        var has = gid.indexOf('-') >= 0, base = gid.split('-')[0];
        if (!has && suffixed[base]) return;
        var code = has ? gid : (latestRun[base] || base + '-T1'), st = String(w.station_id || '').trim(), dk = code + '__' + st;
        if (seenW[dk]) return; seenW[dk] = 1;
        var ri = w.input_wip, inf = ri === 9999 || (typeof ri === 'number' && ri >= 9000);
        ta2.push({ id: String(w.id != null ? w.id : 'W' + (idx + 1)), group_id: base, run_id: code, run_code: code, station_id: st, supply_mode: inf ? 'INFINITE' : 'BUFFER',
          input_wip: (ri == null || inf) ? null : Number(ri), output_wip: w.output_wip == null ? 0 : Number(w.output_wip), updated_at: toTw(w.updated_at) });
      });
      ta2.sort(function (a, b) { return a.run_id.localeCompare(b.run_id) || a.station_id.localeCompare(b.station_id); });
      var flowsByKey = {}; rawFlows.forEach(function (f) { var k = String(f.group_id || '').trim(); if (k) (flowsByKey[k] = flowsByKey[k] || []).push(f); });
      var targets = {}; Object.keys(rounds).forEach(function (k) { targets[k] = 1; }); Object.keys(flowsByKey).forEach(function (k) { if (k.indexOf('-') >= 0) targets[k] = 1; });
      var ta3 = [];
      var buildRows = function (base, code, src) {
        var edge = {}, outNon = {};
        src.forEach(function (s) {
          var st = String(s.station_id || '').trim(), nx = s.next_station_id ? String(s.next_station_id).trim() : null; if (!st) return;
          if (nx) outNon[st] = 1;
          var ek = st + '__' + (nx || 'NULL');
          if (!edge[ek]) edge[ek] = { group_id: base, run_id: code, run_code: code, station_id: st, station_name: String(s.station_name || st).trim() || st, line_type: cleanLine(s.line_type), next_station_id: nx };
        });
        var rr = [], from = {}, to = {};
        Object.keys(edge).forEach(function (k) {
          var it = edge[k]; if (it.next_station_id === null && outNon[it.station_id]) return;
          rr.push(it); from[it.station_id] = 1; if (it.next_station_id) to[it.next_station_id] = 1;
        });
        Object.keys(to).forEach(function (sink) { if (!from[sink]) rr.push({ group_id: base, run_id: code, run_code: code, station_id: sink, station_name: sink, line_type: 'MAIN', next_station_id: null }); });
        rr.sort(function (a, b) { return a.station_id.localeCompare(b.station_id) || String(a.next_station_id || '').localeCompare(String(b.next_station_id || '')); });
        return rr;
      };
      Object.keys(targets).sort().forEach(function (code) {
        var base = code.split('-')[0]; if (base !== g) return;
        var src = flowsByKey[code]; if (!src || !src.length) src = flowsByKey[base];
        if ((!src || !src.length) && rounds[code]) {
          var info = rounds[code], re = S.events.filter(function (e) { return e.group_id === info.group && isEventInTargetRoundAllStatus(e, info.viewRound); });
          src = ieResolveFlowSnapshotForHistorical(info.group, info.flowKey, re);
        }
        if (src && src.length) ta3 = ta3.concat(buildRows(base, code, src));
      });
      var existing = {}; dbTl.forEach(function (x) { existing[String(x.flow_key || dbRunCodeByUuid[String(x.run_id || '')] || '').trim()] = 1; });
      var merged = dbTl.slice();
      Object.keys(rounds).forEach(function (code) {
        if (existing[code]) return;
        var info = rounds[code], built = reconstructHistoricalWip(info.group, info.viewRound, info.flowKey);
        if (built && built.changes.length) built.changes.forEach(function (c) {
          var p = String(c.buffer_id || '').split('_');
          merged.push({ id: c.id, run_id: null, group_id: c.group_id, flow_key: c.flow_key || code, buffer_id: c.buffer_id, from_station: p[0] || c.station_id, to_station: p[1] || null,
            event_type: c.action, delta_wip: c.delta, wip_after: c.wip_after, event_time: c.event_time, source_event_id: c.event_id || null });
        });
      });
      var ta5 = merged.map(function (t, idx) {
        var p = String(t.buffer_id || '').split('_'), base = String(t.group_id || '').trim().split('-')[0];
        var code = String(t.flow_key || t.run_code || dbRunCodeByUuid[String(t.run_id || '')] || latestRun[base] || base + '-T1').trim();
        return { id: String(t.id != null ? t.id : 'B' + (idx + 1)), group_id: base, run_id: code, run_code: code, run_uuid: isUuid(t.run_id) ? t.run_id : ((ta4Map[code] && ta4Map[code].run_uuid) || null),
          buffer_id: t.buffer_id || null, from_station: t.from_station || p[0] || null, to_station: t.to_station || p[1] || null, event_time: toTw(t.event_time),
          event_type: t.event_type || t.action || 'START_CONSUME', delta_wip: Number(t.delta_wip != null ? t.delta_wip : (t.delta != null ? t.delta : 0)), wip_after: Number(t.wip_after != null ? t.wip_after : 0), source_event_id: t.source_event_id || t.event_id || null };
      });
      var gset = {}; ta1.concat(ta3, ta4).forEach(function (r) { if (r.group_id) gset[r.group_id] = 1; });
      var ids = Object.keys(gset).sort();
      var payload = { metadata: { relay_schema_version: '3.0', timezone: 'Asia/Taipei', exported_at: toTw(new Date().toISOString()), group_count: ids.length, group_ids: ids },
        ta1_events: ta1, ta2_station_wip: ta2, ta3_station_flow: ta3, ta4_production_run: ta4, ta5_wip_timeline: ta5 };
      download(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8;' }), 'relay_db_' + g + '.json');
    } catch (err) { alert('匯出 JSON 失敗：' + err.message); }
    finally { btn.disabled = S.events.length === 0; btn.textContent = orig; }
  }

  /* ================= UI 狀態 ================= */
  function updateFlowViewRoundUI() {
    var sel = $('viewRoundSelect'), tag = $('viewRoundTag'), vr = getEffectiveViewRound();
    if (sel) sel.value = S.tableFilter === 'OFFICIAL' ? 'OFFICIAL' : (S.tableFilter === 'TEST' && S.testRoundFilter !== 'ALL_TEST' ? String(S.testRoundFilter) : 'AUTO');
    if (tag) {
      tag.textContent = vr.isLive ? '🟢 目前進行中：' + vr.label : '📁 歷史封存成績：' + vr.label + '（不受後續場次影響）';
      tag.className = 'pr-tag ' + (vr.isLive ? 'pr-tag-ok' : 'pr-tag-warn');
    }
    var mi = $('modeInfo');
    if (mi) setText(mi, '系統場次：' + (S.systemMode === 1 ? '🏆 正式實作' : '🧪 第 ' + S.testRound + ' 次測試') + '｜開工防呆 ' + S.cooldownStart + ' 秒｜完工冷卻 ' + S.cooldownFinish + ' 秒');
    var qr = $('qr');
    if (qr) {
      if (S.group) {
        var rp = vr.mode === 'OFFICIAL' ? 'OFFICIAL' : String(vr.round || S.testRound);
        qr.href = QR_PAGE + '?group=' + enc(S.group) + '&round=' + enc(rp); qr.hidden = false;
        qr.textContent = '🖨 前往【' + S.group + ' - ' + vr.label + '】QR Code 桌牌與料號設定 ❯';
      } else qr.hidden = true;
    }
    setText($('groupBadge'), '【' + (S.group || '--') + '】');
  }

  function setStatus(t) { setText($('status'), t); }

  /* ================= 載入（loadAll） ================= */
  function loadAll(force) {
    if (!S.inited || !isActive()) return Promise.resolve();
    if (S.busy) { S.again = S.again || force === true; return S.busy; }
    S.busy = doLoad(force === true).catch(function (err) { setStatus('同步異常：' + err.message); })
      .then(function () { S.busy = null; if (S.again) { S.again = false; return loadAll(true); } });
    return S.busy;
  }

  async function doLoad(isForced) {
    var group = S.group;
    if (!group) { setStatus('請先於上方選擇組別'); return; }
    if (isForced) { S.sigData = ''; S.sigFlow = ''; S.sigWip = ''; }
    S.poll += 1;
    var inc = !isForced && group === S.lastGroup && S.events.length > 0 && !!S.wm && (S.poll % 8 !== 0);
    var base = 'select=*&order=start_time.asc&group_id=eq.' + enc(group), rows;
    if (inc) rows = await window.IESB.get('event?' + base + '&finish_time=gt.' + enc(S.wm));
    else rows = await window.IESB.getAll('event', base);
    if (group !== S.group) return; // 期間已切換組別
    rows = Array.isArray(rows) ? rows : [];
    if (inc) {
      if (rows.length) {
        var map = new Map();
        S.events.forEach(function (r) { map.set(r.id || r.group_id + '_' + r.station_id + '_' + r.start_time, r); });
        rows.forEach(function (r) { map.set(r.id || r.group_id + '_' + r.station_id + '_' + r.start_time, r); });
        S.events = Array.from(map.values());
      }
    } else { S.events = rows; S.lastGroup = group; }
    S.events.sort(function (a, b) {
      return new Date(a.start_time || a.finish_time || a.created_at || 0).getTime() - new Date(b.start_time || b.finish_time || b.created_at || 0).getTime();
    });
    var maxMs = -1, maxIso = null;
    S.events.forEach(function (r) { var ft = r.finish_time || r.start_time, ms = ft ? Date.parse(ft) : NaN; if (isFinite(ms) && ms > maxMs) { maxMs = ms; maxIso = ft; } });
    S.wm = maxIso;
    try {
      var q = 'station_wip?or=(and(group_id.eq.' + enc(group) + ',station_id.eq.GROUP_MODE),station_id.eq.SYSTEM_MODE)';
      var mr = await window.IESB.get(q);
      if (group !== S.group) return;
      if (Array.isArray(mr) && mr.length) {
        var tr = mr.find(function (r) { return r.group_id === group && r.station_id === 'GROUP_MODE'; }) || mr.find(function (r) { return r.station_id === 'SYSTEM_MODE'; });
        if (tr) {
          var dm = decodeSystemModeInput(tr.input_wip); S.systemMode = dm.mode; S.testRound = dm.round;
          var dc = decodeSystemCooldownOutput(tr.output_wip); S.cooldownStart = dc.startCd; S.cooldownFinish = dc.finishCd;
        }
      }
    } catch (e) {}
    updateFlowViewRoundUI();
    var eventsSig = S.events.map(function (r) { return [r.id, r.group_id, r.station_id, r.product_id, r.status, r.duration_sec, r.finish_time, r.wip_before_start, r.wip_after_finish].join(':'); }).join('|');
    var sig = [group, S.systemMode, S.testRound, S.tableFilter, S.testRoundFilter, isAdminOn() ? 1 : 0, eventsSig, localStorage.getItem('ie_chair_group_station_parts') || '', localStorage.getItem('ie_chair_group_station_raw') || ''].join('__');
    var changed = isForced || sig !== S.sigData;
    if (changed) {
      S.sigData = sig;
      // 先流程（取得最新 flow cache）再統計，確保終點站判定正確；瓶頸站再回填流程圖
      var fl = await fetchAndResolveFlowsForRound(group, getEffectiveViewRound());
      if (fl && fl.length) S.flowsNow = fl;
      renderStats(S.events); renderTable(S.events);
    }
    var flowChanged = await renderFlowDiagram(group, isForced);
    if (flowChanged && !changed) { /* 流程圖有變動時，統計與流程皆已最新 */ }
    var wipSig = sig + '__' + S.runSel + '__' + (S.dispRun ? 1 : 0);
    if (changed || flowChanged || isForced || wipSig !== S.sigWip) { S.sigWip = wipSig; await ieUpdateWipDashboard(group, getEffectiveViewRound(), isForced); }
    $('downloadBtn').disabled = S.events.length === 0;
    $('downloadJsonBtn').disabled = S.events.length === 0;
    var now = new Date().toLocaleTimeString();
    setStatus((changed || flowChanged) ? '最後更新：' + now + ' (' + S.events.length + ' 筆)' : '最後檢查：' + now + ' (' + S.events.length + ' 筆｜無新變動)');
  }

  function refreshAfterFilter() {
    updateFlowViewRoundUI();
    renderStats(S.events); renderTable(S.events);
    S.sigWip = '';
    if (S.group) { renderFlowDiagram(S.group, true).then(function () { renderStats(S.events); return ieUpdateWipDashboard(S.group, getEffectiveViewRound(), false); }); }
  }
  function setTableFilter(f) {
    S.tableFilter = f;
    if (f !== 'TEST') S.testRoundFilter = 'ALL_TEST';
    refreshAfterFilter();
  }
  function setTestRoundTableFilter(v) {
    S.testRoundFilter = v || 'ALL_TEST';
    if (S.testRoundFilter !== 'ALL_TEST') S.tableFilter = 'TEST';
    refreshAfterFilter();
  }
  function onFlowViewRoundChange(v) {
    if (v === 'AUTO') setTableFilter('ALL');
    else if (v === 'OFFICIAL') setTableFilter('OFFICIAL');
    else setTestRoundTableFilter(String(v));
  }

  /* ================= 輪詢／選擇 ================= */
  function startTimer() {
    if (S.timer) return;
    S.timer = setInterval(function () { if (document.hidden || !isActive()) return; loadAll(false); }, POLL_MS);
  }
  function stopTimer() { if (S.timer) { clearInterval(S.timer); S.timer = null; } }

  function resetForGroup(group) {
    S.group = group; S.events = []; S.wm = null; S.lastGroup = null; S.poll = 0;
    S.tableFilter = 'ALL'; S.testRoundFilter = 'ALL_TEST'; S.systemMode = 0; S.testRound = 1;
    S.runSel = ''; S.runs = []; S.tlCache = {}; S.dispRun = null; S.wipAnalysis = null; S.dispChanges = []; S.dispEvents = [];
    S.sigData = ''; S.sigFlow = ''; S.sigWip = ''; S.flowCache = {}; S.flowsNow = [];
    if (S.inited) { var rs = $('runSelect'); if (rs) { rs.__h = null; rs.innerHTML = '<option value="">即時由 Event 推算（預設）</option>'; } }
  }
  function onSelection(detail) {
    var st = window.IEApp && window.IEApp.state ? window.IEApp.state : {};
    var group = (detail && detail.group) || st.group || '', round = (detail && detail.round) || st.round || null;
    var gChanged = group !== S.group;
    if (gChanged) { resetForGroup(group); S.lastSelRound = round; }
    else if (round && round !== S.lastSelRound) {
      S.lastSelRound = round;
      if (S.inited) {
        if (round === 'OFFICIAL') { S.tableFilter = 'OFFICIAL'; S.testRoundFilter = 'ALL_TEST'; }
        else { var m = String(round).match(/^T(\d+)$/); if (m) { S.tableFilter = 'TEST'; S.testRoundFilter = String(parseInt(m[1], 10)); } }
        gChanged = true;
      }
    }
    if (gChanged && isActive() && S.inited) { updateFlowViewRoundUI(); loadAll(true); loadRuns(); }
  }

  function activate() {
    injectCss();
    if (!S.inited) {
      buildSkeleton(); S.inited = true; bind();
      var st = window.IEApp && window.IEApp.state ? window.IEApp.state : {};
      S.group = st.group || ''; S.lastSelRound = st.round || null;
    }
    updateFlowViewRoundUI();
    startTimer();
    loadAll(true); loadRuns();
  }
  function deactivate() { stopTimer(); }

  function bind() {
    var r = root();
    r.addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]'); if (!b) return;
      var act = b.getAttribute('data-act');
      if (act === 'reload') loadAll(true);
      else if (act === 'csv') exportCsv();
      else if (act === 'json') exportJson();
      else if (act === 'wipcsv') ieExportWipCsv();
      else if (act === 'filter') setTableFilter(b.getAttribute('data-v'));
      else if (act === 'reloadRuns') loadRuns().then(function () { S.sigWip = ''; return ieUpdateWipDashboard(S.group, getEffectiveViewRound(), true); });
      else if (act === 'del') {
        var id = b.getAttribute('data-id');
        if (!(window.IEAdmin && typeof window.IEAdmin.deleteEvent === 'function' && isAdminOn())) { alert('權限不足：請先於「管理中心」解鎖管理員。'); return; }
        Promise.resolve(window.IEAdmin.deleteEvent(id)).then(function () { loadAll(true); }).catch(function (er) { alert('刪除失敗：' + (er && er.message || er)); });
      }
    });
    r.addEventListener('change', function (e) {
      var c = e.target.getAttribute && e.target.getAttribute('data-chg'); if (!c) return;
      if (c === 'viewround') onFlowViewRoundChange(e.target.value);
      else if (c === 'testround') setTestRoundTableFilter(e.target.value);
      else if (c === 'wipchart') ieDrawSelectedWipChart();
      else if (c === 'rework') ieUpdateReworkCost();
      else if (c === 'run') { S.runSel = e.target.value; S.sigWip = ''; ieUpdateWipDashboard(S.group, getEffectiveViewRound(), true); }
    });
    if (window.IEAdmin && typeof window.IEAdmin.onChange === 'function') {
      try { window.IEAdmin.onChange(function () { if (S.inited && isActive()) renderTable(S.events); }); } catch (e) {}
    }
  }

  document.addEventListener('ie:view', function (e) { if (e.detail && e.detail.view === 'production') activate(); else deactivate(); });
  document.addEventListener('ie:selection', function (e) { onSelection(e.detail); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && isActive()) loadAll(false); });
  window.addEventListener('focus', function () { if (isActive()) loadAll(false); });
  window.addEventListener('storage', function (e) {
    if (isActive() && e.key && (e.key.indexOf('ie_chair_group_station_') === 0 || e.key.indexOf('ie_chair_flow_backup_') === 0)) loadAll(false);
  });
  document.addEventListener('DOMContentLoaded', function () { if (isActive()) activate(); });

  window.IEProduction = { render: function () { if (isActive()) activate(); else if (S.inited) { /* 不可見時不抓資料 */ } } };
})();
