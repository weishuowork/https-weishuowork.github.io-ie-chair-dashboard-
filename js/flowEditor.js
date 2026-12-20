/* 工站拓撲編輯器（openFlowModal / saveCustomFlow 等）
 * window.IEFlow = { open(group, roundKey), resolveFlow(group, roundKey), ... }
 * 全部雲端存取透過 IESB；所有寫入需 IEAdmin.isUnlocked()。
 */
(function () {
  'use strict';
  var ALL_STATIONS = ['ST01', 'ST02', 'ST03', 'ST04', 'ST05', 'ST06', 'ST07', 'ST08', 'ST09', 'ST10'];
  var LS_RAW = 'ie_chair_group_station_raw', LS_CLEARED = 'ie_chair_explicitly_cleared_flows';
  var V = { viewKey: null, token: 0, ctx: null, saving: false };
  var cachedGroupFlows = {};

  function esc(s) { return window.IEData && IEData.escapeHTML ? IEData.escapeHTML(s) : String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function $(id) { return document.getElementById(id); }
  function appState() { return (window.IEApp && IEApp.state) || {}; }
  function curGroup() { return appState().group; }
  function unlocked() { return !!(window.IEAdmin && IEAdmin.isUnlocked && IEAdmin.isUnlocked()); }
  function needUnlock() {
    if (unlocked()) return true;
    if (window.IEAdmin && IEAdmin.requireUnlocked) return IEAdmin.requireUnlocked();
    alert('⚠️ 權限不足：修改工站順序需管理員權限！請先到「管理」頁解鎖。');
    return false;
  }
  function injectCss() {
    if (document.querySelector('link[data-flow-css]')) return;
    var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'css/flow.css'; l.setAttribute('data-flow-css', '1');
    document.head.appendChild(l);
  }

  // ---------- 場次 / flowKey ----------
  function getSys(group) {
    if (window.IEAdmin && IEAdmin.getSystemMode) return Promise.resolve(IEAdmin.getSystemMode(group)).catch(function () { return null; });
    return Promise.resolve(null);
  }
  // 解析檢視場次：roundKey 'T1'..'T10' | 'OFFICIAL' | 'AUTO'（目前系統進行中場次）
  function viewRoundOf(group, roundKey, sys) {
    var rk = String(roundKey || '').toUpperCase();
    var sysRound = sys && sys.round ? String(sys.round).toUpperCase() : null;
    if (rk === 'AUTO' || !rk) rk = sysRound || 'T1';
    var isLive = sysRound === rk;
    if (rk === 'OFFICIAL') return { mode: 'OFFICIAL', round: null, key: 'OFFICIAL', label: '🏆 正式實作 (評分)', isLive: isLive };
    var n = Math.min(10, Math.max(1, parseInt(rk.replace(/\D/g, ''), 10) || 1));
    return { mode: 'TEST', round: n, key: 'T' + n, label: '🧪 第 ' + n + ' 次測試', isLive: isLive };
  }
  function getFlowKeyForRound(group, vr) {
    if (!group || group === 'ALL') return group;
    return vr.mode === 'OFFICIAL' ? group + '-OFFICIAL' : group + '-T' + Math.min(10, Math.max(1, parseInt(vr.round, 10) || 1));
  }
  function isTestProductId(pid) { return String(pid || '').trim().toUpperCase().indexOf('TEST') === 0; }
  function getTestRoundFromProductId(pid) {
    var s = String(pid || '').trim().toUpperCase(), m = s.match(/^TEST(\d+)-/);
    if (m) return parseInt(m[1], 10);
    if (s.indexOf('TEST-') === 0) return 1;
    return null;
  }
  function getFlowKeyForEvent(row) {
    if (!row || !row.group_id) return '';
    var g = String(row.group_id).trim();
    if (!isTestProductId(row.product_id)) return g + '-OFFICIAL';
    return g + '-T' + (getTestRoundFromProductId(row.product_id) || 1);
  }

  // ---------- localStorage 輔助 ----------
  function lsJSON(k, d) { try { return JSON.parse(localStorage.getItem(k) || 'null') || d; } catch (e) { return d; } }
  function setExplicitlyClearedFlowFlag(flowKey, isCleared) {
    if (!flowKey) return;
    try {
      var map = lsJSON(LS_CLEARED, {});
      if (isCleared) map[flowKey] = true; else delete map[flowKey];
      localStorage.setItem(LS_CLEARED, JSON.stringify(map));
    } catch (e) {}
  }
  function isExplicitlyClearedFlow(flowKey) { return !!flowKey && !!lsJSON(LS_CLEARED, {})[flowKey]; }
  function getStationPart(group, station) {
    try {
      var all = lsJSON('ie_chair_group_station_parts', {});
      if (group && all[group] && all[group][station]) return all[group][station];
      var flat = lsJSON('ie_chair_station_parts', {});
      if (flat[station]) return flat[station];
      var old = localStorage.getItem('ie_chair_locked_part_no');
      if (station === 'ST01' && old) return old;
    } catch (e) {}
    return '';
  }
  function getStationRaw(group, station, roundKey, sys) {
    try {
      var all = lsJSON(LS_RAW, {});
      var fk = getFlowKeyForRound(group, viewRoundOf(group, roundKey, sys));
      if (fk && all[fk] && all[fk][station]) return all[fk][station];
      if (group && all[group] && all[group][station]) return all[group][station];
    } catch (e) {}
    return { hasRaw: false, rawName: '', rawInit: '' };
  }
  // wipMap 例：{ ST03_LIMIT:{inWip:3} }；優先雲端 _LIMIT，其次本機 maxWip，最後 defaultMax
  function resolveStationSemiFinishedLimit(group, st, roundKey, wipMap, defaultMax) {
    wipMap = wipMap || {};
    if (wipMap[st + '_LIMIT'] !== undefined) return Math.max(0, parseInt(wipMap[st + '_LIMIT'].inWip, 10) || 0);
    var c = getStationRaw(group, st, roundKey);
    if (c && c.maxWip !== undefined && c.maxWip !== null && c.maxWip !== '') return Math.max(0, parseInt(c.maxWip, 10) || 0);
    return defaultMax || 0;
  }
  (function cleanLegacyRawDefaults() {
    try {
      if (!localStorage.getItem('ie_chair_raw_clean_v3')) {
        var all = lsJSON(LS_RAW, {});
        Object.keys(all).forEach(function (g) {
          if (all[g] && typeof all[g] === 'object') Object.keys(all[g]).forEach(function (st) {
            if (all[g][st] && typeof all[g][st] === 'object') { all[g][st].hasRaw = false; all[g][st].rawName = ''; all[g][st].rawInit = ''; }
          });
        });
        localStorage.setItem(LS_RAW, JSON.stringify(all));
        localStorage.setItem('ie_chair_raw_clean_v3', '1');
      }
    } catch (e) {}
  })();

  // ---------- 流程資料 ----------
  function dedupeFlowRows(rows) {
    if (!Array.isArray(rows)) return [];
    var seen = {}, out = [];
    rows.forEach(function (r) {
      var st = (r && r.station_id ? String(r.station_id) : '').trim();
      if (!st) return;
      var nxt = (r && r.next_station_id ? String(r.next_station_id) : '').trim() || null;
      var key = st + '__' + (nxt || '') + '__' + (r.line_type === 'REWORK' ? 'R' : '');
      if (seen[key]) return;
      seen[key] = 1;
      var o = {}; Object.keys(r).forEach(function (k) { o[k] = r[k]; });
      o.station_id = st; o.station_name = (r.station_name ? String(r.station_name).trim() : st) || st; o.next_station_id = nxt;
      out.push(o);
    });
    return out;
  }

  // 原版 fetchAndResolveFlowsForRound 的繼承規則；回傳 {rows, source, flowKey, vr}
  function resolveInternal(group, roundKey) {
    return getSys(group).then(function (sys) {
      var vr = viewRoundOf(group, roundKey, sys), flowKey = getFlowKeyForRound(group, vr);
      return IESB.get('station_flow?or=(group_id.eq.' + encodeURIComponent(group) + ',group_id.like.' + encodeURIComponent(group) + '-*)&order=station_id.asc')
        .catch(function () { return []; })
        .then(function (json) {
          var all = Array.isArray(json) ? json : [], byKey = {};
          all.forEach(function (row) {
            var k = (row.group_id || '').trim(); if (!k) return;
            (byKey[k] = byKey[k] || []).push(row);
          });
          Object.keys(byKey).forEach(function (k) { byKey[k] = dedupeFlowRows(byKey[k]); cachedGroupFlows[k] = byKey[k]; });

          if (byKey[flowKey] && byKey[flowKey].length > 0) setExplicitlyClearedFlowFlag(flowKey, false);
          else if (isExplicitlyClearedFlow(flowKey)) return { rows: [], source: null, flowKey: flowKey, vr: vr, cleared: true };

          if (vr.isLive && flowKey && flowKey !== group && byKey[group] && byKey[group].length > 0 && (!byKey[flowKey] || !byKey[flowKey].length)) {
            var mig = dedupeFlowRows(byKey[group]).map(function (it) {
              return { group_id: flowKey, station_id: it.station_id, station_name: it.station_name || it.station_id, next_station_id: it.next_station_id || null, line_type: it.line_type };
            });
            byKey[flowKey] = mig; cachedGroupFlows[flowKey] = mig;
          }
          var cand = [flowKey];
          var curT = sys && /^T(\d+)$/i.test(sys.round || '') ? parseInt(String(sys.round).slice(1), 10) : 10;
          if (vr.mode === 'TEST' && vr.round > 1) for (var r = vr.round - 1; r >= 1; r--) cand.push(group + '-T' + r);
          else if (vr.mode === 'OFFICIAL') for (var q = curT; q >= 1; q--) cand.push(group + '-T' + q);
          if (cand.indexOf(group) < 0) cand.push(group);
          for (var i = 0; i < cand.length; i++) {
            var key = cand[i];
            if (byKey[key] && byKey[key].length > 0) { cachedGroupFlows[flowKey] = byKey[key]; return { rows: byKey[key], source: key, flowKey: flowKey, vr: vr }; }
            var raw = localStorage.getItem('ie_chair_flow_backup_' + key);
            if (raw) {
              try {
                var lf = JSON.parse(raw);
                if (Array.isArray(lf) && lf.length > 0) { cachedGroupFlows[flowKey] = lf; return { rows: lf, source: key + '（本機備份）', flowKey: flowKey, vr: vr }; }
              } catch (e) {}
            }
          }
          return { rows: [], source: null, flowKey: flowKey, vr: vr };
        });
    });
  }
  function fetchAndResolveFlowsForRound(group, roundKey) { return resolveInternal(group, roundKey).then(function (x) { return x.rows; }); }

  function upsertCloudWipRecord(targetGrp, stId, inVal, outVal, keepExistingOut) {
    if (!targetGrp || !stId) return Promise.resolve();
    var q = 'station_wip?group_id=eq.' + encodeURIComponent(targetGrp) + '&station_id=eq.' + encodeURIComponent(stId) + '&select=id,input_wip,output_wip';
    return IESB.get(q).then(function (ex) {
      if (Array.isArray(ex) && ex.length > 0) {
        return IESB.patch('station_wip?id=eq.' + ex[0].id, { input_wip: inVal, output_wip: keepExistingOut ? (ex[0].output_wip || 0) : outVal, updated_at: new Date().toISOString() });
      }
      return IESB.post('station_wip', { group_id: targetGrp, station_id: stId, input_wip: inVal, output_wip: outVal });
    }).catch(function () {});
  }

  // 精準刪除該組該場次 event / wip_timeline / production_run
  function deleteGroupRoundEvents(group, vr) {
    var g = encodeURIComponent(group), p;
    if (vr.mode === 'OFFICIAL') p = IESB.del('event?group_id=eq.' + g + '&product_id=not.ilike.TEST*');
    else if (vr.round === 1) p = IESB.del('event?group_id=eq.' + g + '&or=(product_id.ilike.TEST1-*,product_id.ilike.TEST-*)');
    else p = IESB.del('event?group_id=eq.' + g + '&product_id=ilike.TEST' + vr.round + '-*');
    var fk = encodeURIComponent(getFlowKeyForRound(group, vr));
    return p.then(function () {
      return IESB.del('wip_timeline?group_id=eq.' + g + '&flow_key=eq.' + fk).catch(function () {});
    }).then(function () {
      return IESB.del('production_run?group_id=eq.' + g + '&flow_key=eq.' + fk).catch(function () {});
    });
  }

  // ---------- Modal ----------
  function stationsFromModal() {
    var set = {};
    document.querySelectorAll('#flowRowsContainer .flow-row').forEach(function (r) {
      var f = (r.querySelector('.from-st').value || '').trim(), t = (r.querySelector('.to-st').value || '').trim();
      if (f) set[f] = 1;
      if (t) set[t] = 1;
    });
    var ordered = ALL_STATIONS.filter(function (s) { return set[s]; });
    Object.keys(set).forEach(function (s) { if (ordered.indexOf(s) < 0) ordered.push(s); });
    return ordered.length ? ordered : ALL_STATIONS.slice();
  }
  // 只含正常流向（REWORK 不算前置站， ieBufferIds）
  function modalPairs() {
    var out = [];
    document.querySelectorAll('#flowRowsContainer .flow-row').forEach(function (r) {
      var f = (r.querySelector('.from-st').value || '').trim(), t = (r.querySelector('.to-st').value || '').trim();
      var lt = r.querySelector('.lt-sel').value;
      if (f && t && lt !== 'REWORK') out.push({ from: f, to: t });
    });
    return out;
  }

  function refreshModalRawConfigs() {
    var box = $('modalRawConfigContainer'); if (!box || !V.ctx) return;
    var group = V.ctx.group, flowKey = V.ctx.flowKey, pairs = modalPairs();
    var tmp = {};
    box.querySelectorAll('.modal-sub-init').forEach(function (i) { (tmp[i.dataset.station] = tmp[i.dataset.station] || {}).subInit = i.value !== '' ? parseInt(i.value, 10) : 0; });
    box.querySelectorAll('.modal-max-wip').forEach(function (i) { (tmp[i.dataset.station] = tmp[i.dataset.station] || {}).maxWip = i.value !== '' ? parseInt(i.value, 10) : 0; });
    box.querySelectorAll('.modal-raw-check').forEach(function (c) {
      var st = c.dataset.station, o = tmp[st] = tmp[st] || {};
      var n = $('modalRawName_' + st), v = $('modalRawInit_' + st);
      o.hasRaw = c.checked; o.rawName = n ? n.value : ''; o.rawInit = v && v.value !== '' ? parseInt(v.value, 10) : undefined;
    });
    var allRaw = lsJSON(LS_RAW, {}), groupRaw = allRaw[flowKey] || allRaw[group] || {};
    var active = stationsFromModal();
    var badge = $('modalStationCountBadge'); if (badge) badge.textContent = '共 ' + active.length + ' 組上線工站';
    box.innerHTML = '';
    active.forEach(function (st) {
      var preds = pairs.filter(function (p) { return p.to === st; }).map(function (p) { return p.from; });
      var isRoot = preds.length === 0, cfg = tmp[st] || groupRaw[st] || {};
      var hasRaw = cfg.hasRaw === true;
      var rawName = hasRaw && cfg.rawName != null ? String(cfg.rawName) : '';
      var rawInit = hasRaw && cfg.rawInit != null && cfg.rawInit !== '' && !isNaN(cfg.rawInit) ? cfg.rawInit : '';
      var div = document.createElement('div');
      if (isRoot) {
        div.className = 'raw-card root';
        div.innerHTML = '<div><b>🏁 ' + esc(st) + ' 起始工站</b> <span class="badge" style="color:#15803d;border-color:#86efac">🟢 原料/零件直接進入（無前置半成品，不適用 WIP 上限）</span></div><span class="badge" style="color:#14532d;border-color:#86efac">原料無限 ∞</span>';
      } else {
        var sub = cfg.subInit != null ? Math.max(0, parseInt(cfg.subInit, 10) || 0) : 0;
        var mx = cfg.maxWip != null ? Math.max(0, parseInt(cfg.maxWip, 10) || 0) : 0;
        var opts = [0, 1, 2, 3, 4, 5, 6, 8, 10].map(function (v) { return '<option value="' + v + '"' + (mx === v ? ' selected' : '') + '>' + (v === 0 ? '無限制 (∞)' : v + ' 套 (滿載阻擋)') + '</option>'; }).join('');
        div.className = 'raw-card next';
        div.innerHTML =
          '<div class="raw-head"><span>🧩 ' + esc(st) + ' 後續工站（前一站是半成品進入）</span><span class="raw-need">需前置工站：' + esc(preds.join(' + ')) + '</span></div>' +
          '<div class="raw-line"><b>📦 站前半成品初始備料：</b><input type="number" id="modalSubInit_' + esc(st) + '" class="modal-sub-init" data-station="' + esc(st) + '" value="' + sub + '" min="0"> 套' +
          '<b style="margin-left:8px">🛑 本站半成品 WIP 上限：</b><select id="modalMaxWip_' + esc(st) + '" class="modal-max-wip" data-station="' + esc(st) + '">' + opts + '</select></div>' +
          '<label class="field"><input type="checkbox" id="modalRawCheck_' + esc(st) + '" class="modal-raw-check" data-station="' + esc(st) + '"' + (hasRaw ? ' checked' : '') + '> ＋ 附加站前專屬零件（選填，如螺絲料盒；零件進入不受 WIP 上限限制）</label>' +
          '<div class="raw-box' + (hasRaw ? ' on' : '') + '" id="modalRawBox_' + esc(st) + '"><b>零件名稱:</b><input type="text" id="modalRawName_' + esc(st) + '" value="' + esc(rawName) + '"><b>備料:</b><input type="number" id="modalRawInit_' + esc(st) + '" min="0" value="' + esc(rawInit) + '"> 顆</div>';
        var chk = div.querySelector('.modal-raw-check'), rb = div.querySelector('.raw-box');
        chk.onchange = function () {
          rb.classList.toggle('on', chk.checked);
          rb.querySelector('input[type=text]').value = ''; rb.querySelector('input[type=number]').value = '';
        };
      }
      box.appendChild(div);
    });
  }

  function addFlowRow(fromSt, toSt, triggerRefresh, lineType) {
    fromSt = fromSt || 'ST01'; toSt = toSt || '';
    var c = $('flowRowsContainer'); if (!c) return;
    function opts(sel, blank) {
      var list = ALL_STATIONS.slice(); if (sel && list.indexOf(sel) < 0) list.push(sel);
      return (blank ? '<option value="">-- 無(產線終點) --</option>' : '') + list.map(function (s) { return '<option value="' + esc(s) + '"' + (s === sel ? ' selected' : '') + '>' + esc(s) + '</option>'; }).join('');
    }
    var row = document.createElement('div'); row.className = 'flow-row';
    row.innerHTML = '<select class="from-st">' + opts(fromSt, false) + '</select><span class="arrow">➡️ 送往 ➡️</span><select class="to-st">' + opts(toSt, true) + '</select>' +
      '<select class="lt-sel" title="連線類型"><option value="MAIN">正常流向 (MAIN)</option><option value="REWORK"' + (lineType === 'REWORK' ? ' selected' : '') + '>重工回流 (REWORK)</option></select>' +
      '<button type="button" class="btn small del-flow-btn">🗑️</button>';
    c.appendChild(row);
    row.querySelector('.from-st').onchange = refreshModalRawConfigs;
    row.querySelector('.to-st').onchange = refreshModalRawConfigs;
    row.querySelector('.lt-sel').onchange = refreshModalRawConfigs;
    row.querySelector('.del-flow-btn').onclick = function () { row.remove(); refreshModalRawConfigs(); };
    if (triggerRefresh !== false) refreshModalRawConfigs();
  }
  function presetStandardFlow(triggerRefresh) {
    var c = $('flowRowsContainer'); c.innerHTML = '';
    ALL_STATIONS.forEach(function (cur, i) { addFlowRow(cur, i < ALL_STATIONS.length - 1 ? ALL_STATIONS[i + 1] : '', false); });
    if (triggerRefresh !== false) refreshModalRawConfigs();
  }

  function closeFlowModal() { var r = $('modalRoot'); var o = r && r.querySelector('.flow-overlay'); if (o) o.remove(); V.ctx = null; }

  function openFlowModal(group, roundKey) {
    group = group || curGroup();
    if (!needUnlock()) return Promise.resolve();
    if (!group || group === 'ALL') { alert('請先選擇特定的單一組別（例如 G02）再自訂工站流程！'); return Promise.resolve(); }
    injectCss();
    var rk = roundKey || V.viewKey || appState().round || 'AUTO';
    return getSys(group).then(function (sys) {
      var vr = viewRoundOf(group, rk, sys), flowKey = getFlowKeyForRound(group, vr);
      closeFlowModal();
      V.ctx = { group: group, vr: vr, flowKey: flowKey };
      var ov = document.createElement('div'); ov.className = 'flow-overlay';
      ov.innerHTML = '<div class="flow-modal" role="dialog" aria-modal="true"><h3 id="flowModalTitle">🛠️ 自訂【' + esc(group) + ' - ' + esc(vr.label) + '】工站前後流向關係</h3>' +
        '<div class="flow-sub"><span class="badge" id="flowModalRoundBadge">場次代碼：' + esc(flowKey) + '</span><span>（只影響本場次，其他場次流程圖不受影響）</span></div>' +
        '<div class="flow-sec">① 工站流向</div><div id="flowRowsContainer"><div class="muted">載入現有順序...</div></div>' +
        '<div class="flow-actions"><button type="button" class="btn small" id="flowAddRowBtn">＋ 新增一條流向</button><button type="button" class="btn small" id="flowPresetBtn">套用標準串聯 ST01→ST10</button></div>' +
        '<div class="flow-sec">② 各工站投料設定 <span class="badge" id="modalStationCountBadge"></span></div><div id="modalRawConfigContainer"></div>' +
        '<div class="flow-foot"><button type="button" class="btn" id="flowCancelBtn">取消</button><button type="button" class="btn primary" id="flowSaveBtn">💾 儲存流程</button></div></div>';
      $('modalRoot').appendChild(ov);
      ov.addEventListener('mousedown', function (e) { if (e.target === ov) closeFlowModal(); });
      $('flowAddRowBtn').onclick = function () { addFlowRow('ST01', '', true); };
      $('flowPresetBtn').onclick = function () { presetStandardFlow(true); };
      $('flowCancelBtn').onclick = closeFlowModal;
      $('flowSaveBtn').onclick = saveCustomFlow;
      return fetchAndResolveFlowsForRound(group, vr.key).then(function (raw) {
        if (!V.ctx) return;
        var data = dedupeFlowRows(raw), c = $('flowRowsContainer'); c.innerHTML = '';
        if (data.length) data.forEach(function (it) { addFlowRow(it.station_id, it.next_station_id, false, it.line_type); });
        else presetStandardFlow(false);
        refreshModalRawConfigs();
      });
    });
  }

  function saveCustomFlow() {
    if (V.saving || !V.ctx) return Promise.resolve();
    if (!needUnlock()) return Promise.resolve();
    var ctx = V.ctx, group = ctx.group, vr = ctx.vr, flowKey = ctx.flowKey;
    var rows = document.querySelectorAll('#flowRowsContainer .flow-row');
    if (!rows.length) { alert('請至少設定一個工站！'); return Promise.resolve(); }
    V.saving = true;
    var payload = [], basePayload = [], fromSet = {}, toSet = {}, seen = {};
    rows.forEach(function (r) {
      var from = (r.querySelector('.from-st').value || '').trim(), to = (r.querySelector('.to-st').value || '').trim() || null;
      var lt = r.querySelector('.lt-sel').value === 'REWORK' ? 'REWORK' : 'MAIN';
      if (!from) return;
      var pk = from + '__' + (to || '') + '__' + lt; if (seen[pk]) return; seen[pk] = 1;
      fromSet[from] = 1; if (to && lt !== 'REWORK') toSet[to] = 1;
      payload.push({ group_id: flowKey, station_id: from, station_name: from, line_type: lt, next_station_id: to });
      basePayload.push({ group_id: group, station_id: from, station_name: from, line_type: lt, next_station_id: to });
    });
    // 補齊最終站 (next_station_id: null)
    Object.keys(toSet).forEach(function (sink) {
      if (!fromSet[sink]) {
        payload.push({ group_id: flowKey, station_id: sink, station_name: sink, line_type: 'MAIN', next_station_id: null });
        basePayload.push({ group_id: group, station_id: sink, station_name: sink, line_type: 'MAIN', next_station_id: null });
      }
    });
    function predsOf(st) { return payload.filter(function (p) { return p.line_type !== 'REWORK' && (p.next_station_id || '') === st; }).map(function (p) { return p.station_id; }); }

    var allRaw = lsJSON(LS_RAW, {}), newRaw = {}, active = stationsFromModal();
    active.forEach(function (st) {
      var isRoot = predsOf(st).length === 0, sub = 0, mx = 0;
      if (!isRoot) {
        var si = $('modalSubInit_' + st), ps = si && si.value !== '' ? parseInt(si.value, 10) : 0; sub = !isNaN(ps) && ps >= 0 ? ps : 0;
        var ms = $('modalMaxWip_' + st), pm = ms && ms.value !== '' ? parseInt(ms.value, 10) : 0; mx = !isNaN(pm) && pm >= 0 ? pm : 0;
      }
      var chk = $('modalRawCheck_' + st), hasRaw = chk ? chk.checked : false;
      var ni = $('modalRawName_' + st), ii = $('modalRawInit_' + st);
      var ris = hasRaw && ii ? ii.value.trim() : '';
      newRaw[st] = { isRoot: isRoot, subInit: isRoot ? 0 : sub, maxWip: isRoot ? 0 : mx, hasRaw: hasRaw,
        rawName: hasRaw && ni ? ni.value.trim() : '', rawInit: ris !== '' ? (parseInt(ris, 10) || 0) : '' };
    });
    allRaw[flowKey] = newRaw;
    if (vr.isLive) allRaw[group] = newRaw;
    localStorage.setItem(LS_RAW, JSON.stringify(allRaw));

    setExplicitlyClearedFlowFlag(flowKey, false);
    localStorage.setItem('ie_chair_flow_backup_' + flowKey, JSON.stringify(payload));
    if (vr.isLive) localStorage.setItem('ie_chair_flow_backup_' + group, JSON.stringify(payload));

    var combined = flowKey !== group && vr.isLive ? payload.concat(basePayload) : payload;
    var clearOld = false;
    return IESB.del('station_flow?group_id=eq.' + encodeURIComponent(flowKey)).then(function () {
      return flowKey !== group ? IESB.del('station_flow?group_id=eq.' + encodeURIComponent(group)) : null;
    }).then(function () {
      return IESB.post('station_flow', combined).catch(function () {
        // 相容未建立 line_type 欄位的舊版資料庫
        return IESB.post('station_flow', combined.map(function (o) { var c = {}; Object.keys(o).forEach(function (k) { if (k !== 'line_type') c[k] = o[k]; }); return c; }));
      });
    }).then(function () {
      closeFlowModal();
      clearOld = confirm('✓ 【' + group + ' - ' + vr.label + '】的專屬流程圖已成功儲存！（其他場次的流程圖不受影響）\n\n💡 建議：是否要一併清空【' + group + '】在【' + vr.label + '】的舊紀錄與庫存，以全新狀態開始計時？\n（點擊「確定」僅重置本場次紀錄；點擊「取消」保留目前紀錄）');
      return clearOld ? deleteGroupRoundEvents(group, vr).catch(function () {}) : null;
    }).then(function () {
      // 同時寫入場次專屬代號與基準組別的 station_wip 快照（初始備料 / _LIMIT / _RAW）
      var keys = flowKey !== group && vr.isLive ? [flowKey, group] : [flowKey];
      var chain = Promise.resolve();
      keys.forEach(function (tk) {
        active.forEach(function (st) {
          var isRoot = predsOf(st).length === 0, cfg = newRaw[st] || {};
          chain = chain.then(function () { return upsertCloudWipRecord(tk, st, isRoot ? 0 : (cfg.subInit || 0), 0, !clearOld); });
          if (!isRoot) chain = chain.then(function () { return upsertCloudWipRecord(tk, st + '_LIMIT', cfg.maxWip || 0, 0, false); });
          if (cfg.hasRaw) chain = chain.then(function () { return upsertCloudWipRecord(tk, st + '_RAW', cfg.rawInit || 0, 0, false); });
        });
      });
      return chain.catch(function (e) { console.warn('同步 station_wip 發生警告：', e); });
    }).then(function () {
      if (window.IEApp && IEApp.syncCloud) IEApp.syncCloud();
      renderCard();
    }).catch(function (err) {
      alert('儲存失敗：' + err.message + '\n（但已為您留存本地備份，請檢查網路連線後再次點擊儲存）');
    }).then(function () { V.saving = false; });
  }

  function getEffectiveRoundKey() { return V.viewKey || appState().round || 'AUTO'; }

  // ---------- 管理頁卡片 ----------
  function ensureCard() {
    var view = $('view-admin'); if (!view) return null;
    var sec = $('flowAdminCard');
    if (!sec) { sec = document.createElement('section'); sec.id = 'flowAdminCard'; sec.className = 'card'; }
    if (sec.parentNode !== view) view.appendChild(sec);
    return sec;
  }
  function updateFlowViewRoundUI(vr) {
    var tag = $('flowViewRoundStatusTag'), btn = $('editFlowInCardBtn');
    if (tag) {
      tag.className = 'flow-tag ' + (vr.isLive ? 'live' : 'hist');
      tag.textContent = vr.isLive ? '🟢 目前進行中：' + vr.label : '📁 歷史封存成績：' + vr.label + '（不受後續場次影響）';
    }
    if (btn) { btn.textContent = '✏️ 修改【' + vr.label + '】順序圖'; btn.style.display = unlocked() ? '' : 'none'; }
  }
  function onFlowViewRoundChange(val) { V.viewKey = val; renderCard(); }

  function renderCard() {
    var sec = ensureCard(); if (!sec) return;
    injectCss();
    var group = curGroup(), my = ++V.token;
    var rk = getEffectiveRoundKey();
    var opts = ['AUTO'];
    for (var i = 1; i <= 10; i++) opts.push('T' + i);
    opts.push('OFFICIAL');
    var selVal = opts.indexOf(rk) >= 0 ? rk : 'AUTO';
    sec.innerHTML = '<div class="card-head"><h2>🧭 工站拓撲設定</h2><span class="muted small">組別 ' + esc(group || '-') + '</span></div>' +
      '<div class="flow-toolbar"><label class="field">檢視場次 <select id="flowViewRoundSelect">' +
      opts.map(function (o) { return '<option value="' + o + '"' + (o === selVal ? ' selected' : '') + '>' + (o === 'AUTO' ? '自動（進行中場次）' : o === 'OFFICIAL' ? '🏆 正式實作' : '🧪 第 ' + o.slice(1) + ' 次測試') + '</option>'; }).join('') +
      '</select></label><span class="flow-tag" id="flowViewRoundStatusTag"></span><button type="button" class="btn primary small" id="editFlowInCardBtn" style="display:none">✏️ 修改順序圖</button></div>' +
      '<div id="flowCardBody" class="muted">載入中…</div>';
    $('flowViewRoundSelect').onchange = function () { onFlowViewRoundChange(this.value); };
    $('editFlowInCardBtn').onclick = function () { openFlowModal(curGroup(), getEffectiveRoundKey()); };
    if (!group || group === 'ALL') { $('flowCardBody').textContent = '請先在上方選擇單一組別。'; return; }
    resolveInternal(group, rk).then(function (res) {
      if (my !== V.token) return;
      updateFlowViewRoundUI(res.vr);
      var body = $('flowCardBody'); if (!body) return;
      var rows = dedupeFlowRows(res.rows);
      if (!rows.length) { body.className = 'flow-empty'; body.textContent = '尚未設定工站順序流程'; return; }
      body.className = '';
      var raw = lsJSON(LS_RAW, {}), cfg = raw[res.flowKey] || raw[group] || {};
      var chips = rows.map(function (r) {
        return '<span class="flow-chip' + (r.line_type === 'REWORK' ? ' rework' : '') + '">' + esc(r.station_id) + ' → ' + esc(r.next_station_id || '終點') + (r.line_type === 'REWORK' ? '（重工回流）' : '') + '</span>';
      }).join('');
      var stRows = Object.keys(cfg).sort().map(function (st) {
        var c = cfg[st] || {};
        return '<tr><td>' + esc(st) + '</td><td>' + (c.isRoot ? '起始（∞）' : esc(c.subInit || 0) + ' 套') + '</td><td>' + (c.isRoot ? '—' : (c.maxWip ? esc(c.maxWip) + ' 套' : '無限制')) + '</td><td>' + (c.hasRaw ? esc(c.rawName || '零件') + ' × ' + esc(c.rawInit || 0) : '—') + '</td></tr>';
      }).join('');
      body.innerHTML = '<div class="small muted">場次代碼：' + esc(res.flowKey) + (res.source && res.source !== res.flowKey ? '（繼承自 ' + esc(res.source) + '）' : '') + '</div>' +
        '<div class="flow-edges">' + chips + '</div>' +
        (stRows ? '<table class="tbl"><thead><tr><th>工站</th><th>初始備料</th><th>WIP 上限</th><th>專屬零件</th></tr></thead><tbody>' + stRows + '</tbody></table>' : '');
    }).catch(function (e) { var b = $('flowCardBody'); if (b) b.textContent = '讀取失敗：' + e.message; });
  }

  function init() {
    injectCss();
    ensureCard();
    document.addEventListener('ie:selection', function (e) {
      V.viewKey = e.detail && e.detail.round ? e.detail.round : null;
      if (V.ctx) closeFlowModal();
      renderCard();
    });
    document.addEventListener('ie:view', function (e) { if (e.detail && e.detail.view === 'admin') renderCard(); });
    if (window.IEAdmin && IEAdmin.onChange) IEAdmin.onChange(function () { renderCard(); });
    var view = $('view-admin');
    if (view && window.MutationObserver) new MutationObserver(function () { var s = $('flowAdminCard'); if (!s || s.parentNode !== view) renderCard(); }).observe(view, { childList: true });
    if (view && !view.hidden) renderCard();
  }

  window.IEFlow = {
    open: function (group, roundKey) { return openFlowModal(group, roundKey); },
    resolveFlow: fetchAndResolveFlowsForRound,
    openFlowModal: openFlowModal, closeFlowModal: closeFlowModal, addFlowRow: addFlowRow,
    getStationsFromFlowModal: stationsFromModal, dedupeFlowRows: dedupeFlowRows, saveCustomFlow: saveCustomFlow,
    presetStandardFlow: presetStandardFlow, refreshModalRawConfigs: refreshModalRawConfigs,
    getStationRaw: getStationRaw, getStationPart: getStationPart, resolveStationSemiFinishedLimit: resolveStationSemiFinishedLimit,
    upsertCloudWipRecord: upsertCloudWipRecord, fetchAndResolveFlowsForRound: fetchAndResolveFlowsForRound,
    getFlowKeyForRound: function (g, rk, sys) { return getFlowKeyForRound(g, viewRoundOf(g, rk, sys)); },
    getFlowKeyForEvent: getFlowKeyForEvent, isExplicitlyClearedFlow: isExplicitlyClearedFlow,
    setExplicitlyClearedFlowFlag: setExplicitlyClearedFlowFlag, onFlowViewRoundChange: onFlowViewRoundChange,
    updateFlowViewRoundUI: updateFlowViewRoundUI, render: renderCard
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
