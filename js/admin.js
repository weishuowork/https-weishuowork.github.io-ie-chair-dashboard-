/* 管理中心 · window.IEAdmin
 * 雲端行為與原版完全一致：同一組資料表（station_wip / station_flow / event / production_run / wip_timeline）、
 * 同樣的魔術字串（SYSTEM_MODE / GROUP_MODE / GROUP_CONFIG / *_LIMIT / *_RAW）、同樣的編碼、PIN 預設 1688 存 localStorage、15 分鐘自動上鎖。
 * 所有雲端存取一律經 window.IESB。
 */
(function () {
  'use strict';

  var PIN_KEY = 'ie_chair_admin_pin', DEFAULT_PIN = '1688';
  var CFG_KEY = 'ie_chair_cloud_group_cfg';
  // 本站自有頁面：qrcode.html（工站 QR 桌牌）、timer.html（掃碼計時）、index.html（監控中心）
  var AUTO_LOCK_MS = 15 * 60 * 1000;
  var IDLE_PAUSE_MS = 600 * 1000;

  var unlocked = false, lockTimer = null, listeners = [];
  var S = {
    group: null, round: null,        // 目前操作對象（group 可為 'ALL'）與檢視場次（T1..T10 | OFFICIAL）
    mode: null, modeErr: null,       // 目前對象的系統模式狀態
    pendingTestRound: null,          // 下拉已選尚未按「確認」的測試次數
    runs: null, runsErr: null, busy: '', token: 0
  };
  var groupCfg = null;

  function SB() { return window.IESB; }
  function esc(s) { return window.IEData && IEData.escapeHTML ? IEData.escapeHTML(s) : String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function $(id) { return document.getElementById(id); }
  function eq(s) { return encodeURIComponent(s); }
  function pad2(n) { return 'G' + String(n).padStart(2, '0'); }
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function lsJson(k, d) { try { return JSON.parse(localStorage.getItem(k) || 'null') || d; } catch (e) { return d; } }
  function syncCloud() { try { if (window.IEApp && IEApp.syncCloud) IEApp.syncCloud(); } catch (e) {} }

  /* ================= 組別設定 ================= */
  function buildGroupConfigObj(maxN, taStart, taEnd) {
    var m = Math.min(99, Math.max(1, parseInt(maxN, 10) || 50));
    var ts = Math.min(m, Math.max(1, parseInt(taStart, 10) || 23));
    var te = Math.min(m, Math.max(ts, parseInt(taEnd, 10) || 25));
    var taGroups = [], sections = [];
    for (var i = ts; i <= te; i++) taGroups.push(pad2(i));
    if (ts > 1) sections.push({ id: 'CLASS_B', label: '乙班', from: 1, to: ts - 1 });
    sections.push({ id: 'TA', label: 'TA組', from: ts, to: te });
    if (te < m) sections.push({ id: 'CLASS_A', label: '甲班', from: te + 1, to: m });
    return { maxGroupNumber: m, taStart: ts, taEnd: te, taGroups: taGroups, classSections: sections };
  }
  function initLocalGroupConfig() {
    var saved = lsJson(CFG_KEY, null);
    groupCfg = saved ? buildGroupConfigObj(saved.maxGroupNumber, saved.taStart, saved.taEnd) : buildGroupConfigObj(50, 23, 25);
  }
  function getGroupList() {
    var out = [];
    for (var i = 1; i <= groupCfg.maxGroupNumber; i++) out.push(pad2(i));
    return out;
  }
  function getGroupSectionLabel(gid) {
    var n = parseInt(String(gid).replace(/\D/g, ''), 10);
    var sec = (groupCfg.classSections || []).filter(function (s) { return n >= s.from && n <= s.to; })[0];
    return sec ? sec.label : '';
  }
  async function syncGroupConfigFromCloud() {
    try {
      var rows = await SB().get('station_wip?group_id=eq.SYSTEM&station_id=eq.GROUP_CONFIG&select=input_wip,output_wip&limit=1');
      if (Array.isArray(rows) && rows.length > 0) {
        var maxN = parseInt(rows[0].input_wip, 10) || 50;
        var outCode = parseInt(rows[0].output_wip, 10) || 2325;
        var taS = Math.floor(outCode / 100) || 23, taE = (outCode % 100) || 25;
        groupCfg = buildGroupConfigObj(maxN, taS, taE);
        lsSet(CFG_KEY, JSON.stringify(groupCfg));
        fire('groups');
        render();
      }
    } catch (e) {}
  }
  function fire(type) {
    try { document.dispatchEvent(new CustomEvent('ie:admin', { detail: { type: type, unlocked: unlocked } })); } catch (e) {}
  }

  /* ================= 場次與 key 工具 ================= */
  function roundToVR(round, isLiveRound) {
    if (round === 'OFFICIAL') return { mode: 'OFFICIAL', round: null, label: '🏆 正式實作 (評分)', isLive: isLiveRound === 'OFFICIAL' };
    var r = Math.min(10, Math.max(1, parseInt(String(round || 'T1').replace(/\D/g, ''), 10) || 1));
    return { mode: 'TEST', round: r, label: '🧪 第 ' + r + ' 次測試', isLive: isLiveRound === 'T' + r };
  }
  function curVR() { return roundToVR(S.round, S.mode ? S.mode.round : null); }
  function flowKeyFor(group, vr) {
    if (!group || group === 'ALL') return group;
    if (vr.mode === 'OFFICIAL') return group + '-OFFICIAL';
    return group + '-T' + Math.min(10, Math.max(1, parseInt(vr.round, 10) || 1));
  }
  function isTestPid(pid) { return String(pid || '').trim().toUpperCase().indexOf('TEST') === 0; }
  function testRoundOfPid(pid) {
    var s = String(pid || '').trim().toUpperCase(), m = s.match(/^TEST(\d+)-/);
    if (m) return parseInt(m[1], 10);
    if (s.indexOf('TEST-') === 0) return 1;
    return null;
  }
  function isEventInRound(r, vr) {
    if (!r) return false;
    var t = isTestPid(r.product_id);
    if (vr.mode === 'OFFICIAL') return !t;
    if (!t) return false;
    return (testRoundOfPid(r.product_id) || 1) === vr.round;
  }

  /* ================= 系統模式編碼 ================= */
  function encodeSystemModeInput(mode, round) {
    return mode === 1 ? 1 : (100 + Math.min(10, Math.max(1, parseInt(round, 10) || 1)));
  }
  function decodeSystemModeInput(val, fallbackRound) {
    var n = parseInt(val, 10) || 0;
    if (n === 1) return { mode: 1, round: fallbackRound || 1 };
    if (n >= 101 && n <= 110) return { mode: 0, round: n - 100 };
    return { mode: 0, round: 1 };
  }
  function encodeSystemCooldownOutput(startCd, finishCd) {
    var s = Math.min(5, Math.max(1, parseInt(startCd, 10) || 3));
    var f = Math.min(5, Math.max(1, parseInt(finishCd, 10) || 4));
    return s * 100 + f;
  }
  function decodeSystemCooldownOutput(val, fallbackFinish) {
    var n = parseInt(val, 10) || 304, rem = n % 10000;
    if (rem >= 100) {
      return { startCd: Math.min(5, Math.max(1, Math.floor(rem / 100))), finishCd: Math.min(5, Math.max(1, rem % 100)), maxWip: 0 };
    }
    return { startCd: Math.min(5, Math.max(1, rem || 3)), finishCd: fallbackFinish || 4, maxWip: 0 };
  }

  /* 讀取該組目前模式：優先 GROUP_MODE，無則回退 SYSTEM_MODE */
  async function getSystemMode(group) {
    var grp = group && group !== 'ALL' ? group : 'ALL';
    var path = grp !== 'ALL'
      ? 'station_wip?or=(and(group_id.eq.' + eq(grp) + ',station_id.eq.GROUP_MODE),station_id.eq.SYSTEM_MODE)'
      : 'station_wip?station_id=eq.SYSTEM_MODE';
    var rows = await SB().get(path);
    var target = null;
    if (Array.isArray(rows) && rows.length) {
      target = grp !== 'ALL'
        ? (rows.filter(function (r) { return r.group_id === grp && r.station_id === 'GROUP_MODE'; })[0] || rows.filter(function (r) { return r.station_id === 'SYSTEM_MODE'; })[0])
        : rows.filter(function (r) { return r.station_id === 'SYSTEM_MODE'; })[0];
    }
    var localRound = parseInt(lsGet(grp !== 'ALL' ? 'ie_chair_test_round_' + grp : 'ie_chair_test_round', lsGet('ie_chair_test_round', '1')), 10) || 1;
    var localFin = parseInt(lsGet('ie_chair_finish_cooldown_sec', '4'), 10) || 4;
    var mode = 0, tr = localRound, scd = parseInt(lsGet('ie_chair_cooldown_sec', '3'), 10) || 3, fcd = localFin;
    if (target) {
      var dm = decodeSystemModeInput(target.input_wip, localRound);
      mode = dm.mode; tr = dm.round;
      var dc = decodeSystemCooldownOutput(target.output_wip, localFin);
      scd = dc.startCd; fcd = dc.finishCd;
      lsSet('ie_chair_system_mode', String(mode)); lsSet('ie_chair_test_round', String(tr));
      lsSet('ie_chair_cooldown_sec', String(scd)); lsSet('ie_chair_finish_cooldown_sec', String(fcd));
      if (grp !== 'ALL') { lsSet('ie_chair_system_mode_' + grp, String(mode)); lsSet('ie_chair_test_round_' + grp, String(tr)); }
    }
    return {
      group: grp, found: !!target, mode: mode, testRound: tr, startCd: scd, finishCd: fcd,
      round: mode === 1 ? 'OFFICIAL' : 'T' + tr, source: target ? target.station_id : null
    };
  }

  /* 雲端寫入：單組寫 GROUP_MODE；ALL 寫 SYSTEM_MODE */
  async function upsertSystemModeCloud(modeVal, roundVal, startCdVal, finishCdVal, targetGroup) {
    var inVal = encodeSystemModeInput(modeVal, roundVal);
    var outVal = encodeSystemCooldownOutput(startCdVal, finishCdVal);
    var grp = targetGroup || S.group || 'ALL';
    if (grp && grp !== 'ALL') {
      lsSet('ie_chair_system_mode_' + grp, String(modeVal));
      lsSet('ie_chair_test_round_' + grp, String(roundVal));
      var ex = await SB().get('station_wip?group_id=eq.' + eq(grp) + '&station_id=eq.GROUP_MODE&select=id');
      if (Array.isArray(ex) && ex.length > 0) {
        await SB().patch('station_wip?group_id=eq.' + eq(grp) + '&station_id=eq.GROUP_MODE',
          { input_wip: inVal, output_wip: outVal, updated_at: new Date().toISOString() });
      } else {
        await SB().post('station_wip', { group_id: grp, station_id: 'GROUP_MODE', input_wip: inVal, output_wip: outVal });
      }
      return;
    }
    var ex2 = await SB().get('station_wip?station_id=eq.SYSTEM_MODE&select=id');
    if (Array.isArray(ex2) && ex2.length > 0) {
      await SB().patch('station_wip?station_id=eq.SYSTEM_MODE',
        { group_id: 'SYSTEM', input_wip: inVal, output_wip: outVal, updated_at: new Date().toISOString() });
    } else {
      await SB().post('station_wip', { group_id: 'SYSTEM', station_id: 'SYSTEM_MODE', input_wip: inVal, output_wip: outVal });
    }
  }

  async function upsertCloudWipRecord(targetGrp, stId, inVal, outVal, keepExistingOut) {
    if (!targetGrp || !stId) return;
    try {
      var ex = await SB().get('station_wip?group_id=eq.' + eq(targetGrp) + '&station_id=eq.' + eq(stId) + '&select=id,input_wip,output_wip');
      if (Array.isArray(ex) && ex.length > 0) {
        await SB().patch('station_wip?id=eq.' + ex[0].id, {
          input_wip: inVal, output_wip: keepExistingOut ? (ex[0].output_wip || 0) : outVal, updated_at: new Date().toISOString()
        });
      } else {
        await SB().post('station_wip', { group_id: targetGrp, station_id: stId, input_wip: inVal, output_wip: outVal });
      }
    } catch (e) { console.warn('station_wip 寫入略過', targetGrp, stId, e); }
  }

  /* ================= 流程繼承 ================= */
  var flowCache = {};
  function setExplicitlyClearedFlowFlag(flowKey, isCleared) {
    if (!flowKey) return;
    try {
      var map = lsJson('ie_chair_explicitly_cleared_flows', {});
      if (isCleared) map[flowKey] = true; else delete map[flowKey];
      lsSet('ie_chair_explicitly_cleared_flows', JSON.stringify(map));
    } catch (e) {}
  }
  function isExplicitlyClearedFlow(flowKey) { return !!lsJson('ie_chair_explicitly_cleared_flows', {})[flowKey]; }
  function dedupeFlowRows(rows) {
    if (!Array.isArray(rows)) return [];
    var seen = {}, out = [];
    rows.forEach(function (r) {
      var st = (r && r.station_id ? String(r.station_id) : '').trim();
      if (!st) return;
      var nxt = (r.next_station_id ? String(r.next_station_id) : '').trim() || null;
      var k = st + '__' + (nxt || '');
      if (seen[k]) return;
      seen[k] = 1;
      var o = {}; Object.keys(r).forEach(function (x) { o[x] = r[x]; });
      o.station_id = st; o.station_name = (r.station_name ? String(r.station_name).trim() : st) || st; o.next_station_id = nxt;
      out.push(o);
    });
    return out;
  }
  async function resolveFlows(group, vr, currentTestRound) {
    var flowKey = flowKeyFor(group, vr), all = [];
    try { all = await SB().get('station_flow?or=(group_id.eq.' + eq(group) + ',group_id.like.' + eq(group) + '-*)&order=station_id.asc') || []; } catch (e) {}
    var byKey = {};
    all.forEach(function (row) {
      var k = (row.group_id || '').trim(); if (!k) return;
      (byKey[k] = byKey[k] || []).push(row);
    });
    Object.keys(byKey).forEach(function (k) { byKey[k] = dedupeFlowRows(byKey[k]); flowCache[k] = byKey[k]; });
    if (byKey[flowKey] && byKey[flowKey].length) setExplicitlyClearedFlowFlag(flowKey, false);
    else if (isExplicitlyClearedFlow(flowKey)) return [];
    if (vr.isLive && flowKey !== group && byKey[group] && byKey[group].length && !(byKey[flowKey] && byKey[flowKey].length)) {
      var mig = dedupeFlowRows(byKey[group]).map(function (i) { return { group_id: flowKey, station_id: i.station_id, station_name: i.station_name || i.station_id, next_station_id: i.next_station_id || null }; });
      byKey[flowKey] = mig; flowCache[flowKey] = mig;
    }
    var keys = [flowKey], r;
    if (vr.mode === 'TEST' && vr.round > 1) { for (r = vr.round - 1; r >= 1; r--) keys.push(group + '-T' + r); }
    else if (vr.mode === 'OFFICIAL') { for (r = currentTestRound || 1; r >= 1; r--) keys.push(group + '-T' + r); }
    if (keys.indexOf(group) < 0) keys.push(group);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (byKey[key] && byKey[key].length) { flowCache[flowKey] = byKey[key]; return byKey[key]; }
      var raw = lsGet('ie_chair_flow_backup_' + key, null);
      if (raw) { try { var lf = JSON.parse(raw); if (Array.isArray(lf) && lf.length) { flowCache[flowKey] = lf; return lf; } } catch (e) {} }
    }
    return [];
  }

  /* ================= 重置 WIP ================= */
  async function resetGroupWipForNewRound(group, vr, testRoundHint) {
    if (!group || group === 'ALL') return;
    vr = vr || curVR();
    var flowKey = flowKeyFor(group, vr);
    if (!flowKey) return;
    try {
      // 1. 確保 station_flow 同時具備場次 flowKey 與基準 group 的最新流程
      var baseFlow = [];
      try {
        var exist = await SB().get('station_flow?group_id=eq.' + eq(flowKey) + '&select=id');
        var resolved = await resolveFlows(group, vr, testRoundHint);
        baseFlow = dedupeFlowRows(flowCache[flowKey] || resolved || []);
        if ((!Array.isArray(exist) || exist.length === 0) && baseFlow.length > 0) {
          var payload = baseFlow.map(function (i) { return { group_id: flowKey, station_id: i.station_id, station_name: i.station_name || i.station_id, next_station_id: i.next_station_id || null }; });
          lsSet('ie_chair_flow_backup_' + flowKey, JSON.stringify(payload));
          await SB().post('station_flow', payload);
        }
        if (flowKey !== group && baseFlow.length > 0) {
          await SB().del('station_flow?group_id=eq.' + eq(group));
          await SB().post('station_flow', baseFlow.map(function (i) { return { group_id: group, station_id: i.station_id, station_name: i.station_name || i.station_id, next_station_id: i.next_station_id || null }; }));
        }
      } catch (e) { console.warn('流程同步略過', e); }

      // 2. 重置 station_wip 庫存
      var keys = flowKey !== group ? [flowKey, group] : [flowKey], k, j;
      for (j = 0; j < keys.length; j++) {
        await SB().patch('station_wip?group_id=eq.' + eq(keys[j]) + '&station_id=not.in.(SYSTEM_MODE,GROUP_MODE)&station_id=not.like.*_LIMIT',
          { input_wip: 0, output_wip: 0, updated_at: new Date().toISOString() });
      }
      var allRaw = lsJson('ie_chair_group_station_raw', {});
      var groupRaw = (flowKey && allRaw[flowKey]) ? allRaw[flowKey] : (allRaw[group] || {});
      for (j = 0; j < keys.length; j++) {
        var tk = keys[j], names = Object.keys(groupRaw);
        for (k = 0; k < names.length; k++) {
          var stKey = names[k], cfg = groupRaw[stKey];
          if (!cfg) continue;
          var initSub = (!cfg.isRoot && cfg.subInit !== undefined && cfg.subInit !== null) ? Math.max(0, parseInt(cfg.subInit, 10) || 0) : 0;
          await upsertCloudWipRecord(tk, stKey, initSub, 0, false);
          if (!cfg.isRoot && cfg.maxWip !== undefined && cfg.maxWip !== null) {
            await upsertCloudWipRecord(tk, stKey + '_LIMIT', Math.max(0, parseInt(cfg.maxWip, 10) || 0), 0, false);
          }
          if (cfg.hasRaw) await upsertCloudWipRecord(tk, stKey + '_RAW', Math.max(0, parseInt(cfg.rawInit, 10) || 0), 0, false);
        }
      }
    } catch (e) { console.warn('resetGroupWipForNewRound', e); }
  }

  /* ================= 刪除 ================= */
  async function deleteGroupRoundEvents(group, vr) {
    if (!group || group === 'ALL') return;
    vr = vr || curVR();
    if (vr.mode === 'OFFICIAL') {
      await SB().del('event?group_id=eq.' + eq(group) + '&product_id=not.ilike.TEST*');
    } else {
      var n = Math.min(10, Math.max(1, parseInt(vr.round, 10) || 1));
      if (n === 1) await SB().del('event?group_id=eq.' + eq(group) + '&or=(product_id.ilike.TEST1-*,product_id.ilike.TEST-*)');
      else await SB().del('event?group_id=eq.' + eq(group) + '&product_id=ilike.TEST' + n + '-*');
    }
    var flowKey = flowKeyFor(group, vr);
    try {
      await SB().del('wip_timeline?group_id=eq.' + eq(group) + '&flow_key=eq.' + eq(flowKey));
      await SB().del('production_run?group_id=eq.' + eq(group) + '&flow_key=eq.' + eq(flowKey));
    } catch (e) {}
  }

  async function deleteGroupFlowsFromCloudAndLocal(group, vr, deleteAllRounds) {
    if (!group || group === 'ALL') return;
    vr = vr || curVR();
    var flowKey = flowKeyFor(group, vr);
    if (deleteAllRounds) {
      await SB().del('station_flow?or=(group_id.eq.' + eq(group) + ',group_id.like.' + eq(group) + '-*)');
      try { await SB().del('station_wip?or=(group_id.eq.' + eq(group) + ',group_id.like.' + eq(group) + '-*)&station_id=not.in.(SYSTEM_MODE,GROUP_MODE)'); } catch (e) {}
      Object.keys(flowCache).forEach(function (k) { if (k === group || k.indexOf(group + '-') === 0) delete flowCache[k]; });
      try {
        var rm = [], i;
        for (i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && (k === 'ie_chair_flow_backup_' + group || k.indexOf('ie_chair_flow_backup_' + group + '-') === 0)) rm.push(k);
        }
        rm.forEach(function (x) { localStorage.removeItem(x); });
        var allRaw = lsJson('ie_chair_group_station_raw', {});
        Object.keys(allRaw).forEach(function (x) { if (x === group || x.indexOf(group + '-') === 0) delete allRaw[x]; });
        lsSet('ie_chair_group_station_raw', JSON.stringify(allRaw));
        var cleared = lsJson('ie_chair_explicitly_cleared_flows', {});
        Object.keys(cleared).forEach(function (x) { if (x === group || x.indexOf(group + '-') === 0) delete cleared[x]; });
        lsSet('ie_chair_explicitly_cleared_flows', JSON.stringify(cleared));
      } catch (e) {}
    } else {
      var delKeys = (vr.isLive && flowKey && flowKey !== group) ? [flowKey, group] : [flowKey];
      for (var d = 0; d < delKeys.length; d++) {
        var dk = delKeys[d];
        await SB().del('station_flow?group_id=eq.' + eq(dk));
        try { await SB().del('station_wip?group_id=eq.' + eq(dk) + '&station_id=not.in.(SYSTEM_MODE,GROUP_MODE)'); } catch (e) {}
        delete flowCache[dk];
        try { localStorage.removeItem('ie_chair_flow_backup_' + dk); } catch (e) {}
      }
      try {
        var raw = lsJson('ie_chair_group_station_raw', {});
        delKeys.forEach(function (x) { delete raw[x]; });
        lsSet('ie_chair_group_station_raw', JSON.stringify(raw));
      } catch (e) {}
      setExplicitlyClearedFlowFlag(flowKey, true);
    }
  }

  async function deleteEvent(id) {
    if (!requireUnlocked()) return false;
    resetAutoLock();
    if (!confirm('確定要刪除 ID: ' + id + ' 嗎？')) return false;
    var row = null, realId = String(id);
    try {
      var r = await SB().get('event?id=eq.' + eq(realId) + '&select=id,group_id,product_id');
      if (r && r[0]) row = r[0];
    } catch (e) {}
    if (!row && /^e\d/.test(realId)) {
      try {
        var r2 = await SB().get('event?id=eq.' + eq(realId.slice(1)) + '&select=id,group_id,product_id');
        if (r2 && r2[0]) { row = r2[0]; realId = realId.slice(1); }
      } catch (e) {}
    }
    try {
      await SB().del('event?id=eq.' + eq(realId));
    } catch (e) { alert('刪除失敗：' + e.message); return false; }
    if (row && row.group_id) {
      var t = isTestPid(row.product_id);
      var fk = t ? row.group_id + '-T' + (testRoundOfPid(row.product_id) || 1) : row.group_id + '-OFFICIAL';
      try {
        await SB().del('wip_timeline?group_id=eq.' + eq(row.group_id) + '&flow_key=eq.' + eq(fk));
        await SB().del('production_run?group_id=eq.' + eq(row.group_id) + '&flow_key=eq.' + eq(fk));
      } catch (e) {}
    }
    syncCloud();
    return true;
  }

  /* ================= 權限 ================= */
  function getAdminPin() { return lsGet(PIN_KEY, DEFAULT_PIN) || DEFAULT_PIN; }
  function isUnlocked() { return unlocked; }
  function onChange(cb) { if (typeof cb === 'function') listeners.push(cb); }
  function requireUnlocked() {
    if (unlocked) return true;
    alert('⚠️ 權限不足：此操作僅限管理員！\n請先到「管理中心」解鎖並輸入管理員密碼。');
    return false;
  }
  function resetAutoLock() {
    if (lockTimer) clearTimeout(lockTimer);
    lockTimer = null;
    if (unlocked) {
      lockTimer = setTimeout(function () {
        lockAdmin();
        alert('⏱️ 管理員已閒置超過 15 分鐘，已自動切換回【現場看板唯讀模式】！');
      }, AUTO_LOCK_MS);
    }
  }
  function updateAdminUI() {
    var b = $('adminBadge'); if (b) b.hidden = !unlocked;
    listeners.slice().forEach(function (cb) { try { cb(unlocked); } catch (e) {} });
    fire('lock');
    render();
  }
  function unlockAdmin() {
    var pin = prompt('🔐 請輸入管理員密碼（預設密碼為 1688）：');
    if (pin === null) return;
    if (pin.trim() === getAdminPin()) {
      unlocked = true; updateAdminUI(); resetAutoLock();
      alert('✓ 管理員權限已解鎖！現已開放工站流程順序自訂、紀錄刪除與重置功能。');
    } else alert('❌ 密碼錯誤，存取已被拒絕！');
  }
  function lockAdmin() {
    unlocked = false;
    if (lockTimer) clearTimeout(lockTimer);
    lockTimer = null;
    updateAdminUI();
  }
  function toggleAdmin() { if (unlocked) lockAdmin(); else unlockAdmin(); }
  function changeAdminPin() {
    if (!unlocked) { alert('請先解鎖管理員模式！'); return; }
    var oldPin = prompt('請輸入目前的管理員密碼：');
    if (oldPin === null) return;
    if (oldPin.trim() !== getAdminPin()) { alert('❌ 舊密碼不正確！'); return; }
    var np = prompt('請輸入新的管理員密碼 (至少 4 碼)：');
    if (!np || np.trim().length < 4) { alert('密碼長度至少需 4 碼！'); return; }
    var cp = prompt('請再次確認輸入新的管理員密碼：');
    if (np.trim() !== (cp ? cp.trim() : '')) { alert('兩次輸入的密碼不一致！'); return; }
    lsSet(PIN_KEY, np.trim());
    alert('✓ 管理員密碼修改成功！新密碼已生效，請妥善保存。');
  }
  function guardAdmin(msg) {
    if (unlocked) { resetAutoLock(); return true; }
    alert(msg || '⚠️ 權限不足：此操作僅限管理員！請先解鎖管理員。');
    return false;
  }

  /* ================= 模式 / 冷卻 ================= */
  function onTestRoundSelectChange(val) {
    var p = parseInt(val, 10);
    if (!isNaN(p) && p >= 1 && p <= 10) {
      S.pendingTestRound = p;
      S.round = 'T' + p;       // 同步檢視場次
      render();
    }
  }
  function scopeLabel() { return (S.group && S.group !== 'ALL') ? '本組【' + S.group + '】' : '全班預設'; }
  function curMode() { return S.mode || { mode: 0, testRound: 1, startCd: 3, finishCd: 4, round: 'T1' }; }

  async function confirmTestRound() {
    if (!guardAdmin('⚠️ 權限不足：「第幾次測試」僅限管理員調整！\n請先解鎖管理員。')) { render(); return; }
    var m = curMode();
    var sel = $('adTestRound');
    var raw = S.pendingTestRound !== null ? S.pendingTestRound : (sel ? parseInt(sel.value, 10) : m.testRound);
    var n = Math.min(10, Math.max(1, raw || 1));
    var group = S.group, sl = scopeLabel();
    var ok = confirm('🧪 確定要將' + sl + '切換並確認為【第 ' + n + ' 次測試】嗎？\n\n• 確認後，' + sl + '的各工站手機與 QR Code 頁面將同步切換至「第 ' + n + ' 次測試 (TEST' + n + '-P01...)」，其他組別的測試進度完全不受影響！\n• ' + sl + '在製品庫存將自動歸零並恢復初始備料，讓第 ' + n + ' 次測試從 0 開始計時（先前各次測試的歷史紀錄均完整保留）！');
    if (!ok) { S.pendingTestRound = null; render(); return; }
    await runBusy('切換測試次數中…', async function () {
      lsSet('ie_chair_system_mode', '0'); lsSet('ie_chair_test_round', String(n));
      if (group && group !== 'ALL') { lsSet('ie_chair_system_mode_' + group, '0'); lsSet('ie_chair_test_round_' + group, String(n)); }
      await upsertSystemModeCloud(0, n, m.startCd, m.finishCd, group);
      if (group !== 'ALL') await resetGroupWipForNewRound(group, roundToVR('T' + n, 'T' + n), n);
      await upsertSystemModeCloud(0, n, m.startCd, m.finishCd, group);
      S.pendingTestRound = null; S.round = 'T' + n;
      alert('✓ 已將' + sl + '確認切換為【🧪 第 ' + n + ' 次測試】！（其他組別進度獨立不受影響）');
    });
  }

  async function changeSystemMode(newMode) {
    if (!guardAdmin('⚠️ 權限不足：切換實作模式或調整第幾次測試需管理員權限！\n請先解鎖管理員。')) return;
    var m = curMode(), group = S.group, sl = scopeLabel();
    var testRound = m.testRound;
    await runBusy('切換模式中…', async function () {
      if (newMode === 1) {
        var ok = confirm('⚠️ 即將把' + sl + '切換至【🏆 正式實作評分模式】！\n\n' + sl + '各工站手機將同步切入正式計分實作（其他組別進度不受影響）。\n建議點擊「確定」自動將當前在製品庫存歸零並恢復初始備料起跑（測試數據將完整保留）；點擊「取消」保留目前在庫。');
        if (ok && group !== 'ALL') await resetGroupWipForNewRound(group, roundToVR('OFFICIAL', 'OFFICIAL'), testRound);
      } else {
        var sel = $('adTestRound');
        var raw = S.pendingTestRound !== null ? S.pendingTestRound : (sel ? parseInt(sel.value, 10) : testRound);
        testRound = Math.min(10, Math.max(1, raw || testRound));
        S.pendingTestRound = null;
      }
      lsSet('ie_chair_system_mode', String(newMode)); lsSet('ie_chair_test_round', String(testRound));
      if (group && group !== 'ALL') { lsSet('ie_chair_system_mode_' + group, String(newMode)); lsSet('ie_chair_test_round_' + group, String(testRound)); }
      await upsertSystemModeCloud(newMode, testRound, m.startCd, m.finishCd, group);
      S.round = newMode === 1 ? 'OFFICIAL' : 'T' + testRound;
      alert('✓ 已將' + sl + '切換為【' + (newMode === 1 ? '🏆 正式實作 (評分)' : '🧪 測試練習 (第 ' + testRound + ' 次測試)') + '】！');
    });
  }

  async function changeSystemCooldown() {
    if (!guardAdmin('⚠️ 權限不足：防呆與冷卻時間僅限管理員修改！')) { render(); return; }
    var a = $('adCdStart'), b = $('adCdFinish'), m = curMode();
    var s = Math.min(5, Math.max(1, parseInt(a ? a.value : '3', 10) || 3));
    var f = Math.min(5, Math.max(1, parseInt(b ? b.value : '4', 10) || 4));
    lsSet('ie_chair_cooldown_sec', String(s)); lsSet('ie_chair_finish_cooldown_sec', String(f));
    try { localStorage.removeItem('ie_chair_max_wip'); } catch (e) {}
    await runBusy('更新冷卻秒數中…', async function () {
      await upsertSystemModeCloud(m.mode, m.testRound, s, f, S.group);
    });
  }

  /* ================= 組別設定 / 連結 ================= */
  function modalRoot() { return $('modalRoot'); }
  function closeModal() { var r = modalRoot(); if (r) { var m = r.querySelector('.ad-mask'); if (m) m.remove(); } }
  function openModal(html) {
    closeModal();
    var r = modalRoot(); if (!r) return null;
    var d = document.createElement('div');
    d.className = 'ad-mask';
    d.innerHTML = '<div class="ad-modal" role="dialog" aria-modal="true">' + html + '</div>';
    d.addEventListener('mousedown', function (e) { if (e.target === d) closeModal(); });
    r.appendChild(d);
    return d;
  }

  function openGroupConfigModal() {
    if (!guardAdmin()) return;
    var c = groupCfg;
    var d = openModal(
      '<h3>⚙️ 組別設定</h3><p class="muted small">調整最大組別數與 TA 區隔組別，儲存後同步到雲端（station_wip：SYSTEM / GROUP_CONFIG），其他頁面重新整理後自動同步。</p>' +
      '<div class="ad-grid3">' +
      '<label class="field block">總組數 (1~99)<input type="number" id="adCfgMax" min="1" max="99" value="' + c.maxGroupNumber + '"></label>' +
      '<label class="field block">TA 起始組<input type="number" id="adCfgTaS" min="1" max="99" value="' + c.taStart + '"></label>' +
      '<label class="field block">TA 結束組<input type="number" id="adCfgTaE" min="1" max="99" value="' + c.taEnd + '"></label></div>' +
      '<div class="summary" id="adCfgHint"></div>' +
      '<div class="ad-actions"><button type="button" class="btn" data-ad="modal-close">取消</button><button type="button" class="btn primary" data-ad="cfg-save">☁️ 儲存並同步雲端</button></div>');
    if (!d) return;
    var upd = function () {
      var m = Math.min(99, Math.max(1, parseInt($('adCfgMax').value, 10) || 50));
      var ts = Math.min(m, Math.max(1, parseInt($('adCfgTaS').value, 10) || 23));
      var te = Math.min(m, Math.max(ts, parseInt($('adCfgTaE').value, 10) || 25));
      $('adCfgHint').textContent = '乙班：' + (ts > 1 ? 'G01 ~ ' + pad2(ts - 1) : '無') + ' ｜ TA組：' + pad2(ts) + ' ~ ' + pad2(te) + ' ｜ 甲班：' + (te < m ? pad2(te + 1) + ' ~ ' + pad2(m) : '無') + '（共 ' + m + ' 組）';
    };
    ['adCfgMax', 'adCfgTaS', 'adCfgTaE'].forEach(function (id) { $(id).addEventListener('input', upd); });
    upd();
  }

  async function saveGroupConfigToCloud() {
    if (!guardAdmin()) return;
    var maxN = Math.min(99, Math.max(1, parseInt($('adCfgMax').value, 10) || 50));
    var taS = Math.min(maxN, Math.max(1, parseInt($('adCfgTaS').value, 10) || 23));
    var taE = Math.min(maxN, Math.max(taS, parseInt($('adCfgTaE').value, 10) || 25));
    var outCode = taS * 100 + taE;
    groupCfg = buildGroupConfigObj(maxN, taS, taE);
    lsSet(CFG_KEY, JSON.stringify(groupCfg));
    try {
      await upsertCloudWipRecordStrict('SYSTEM', 'GROUP_CONFIG', maxN, outCode);
      closeModal();
      alert('☁️ 已儲存至雲端資料庫！\n\n目前總組數：' + maxN + ' 組（G01 ~ G' + String(maxN).padStart(2, '0') + '）\nTA 區隔組：G' + String(taS).padStart(2, '0') + ' ~ G' + String(taE).padStart(2, '0') + '\n\n其他電腦的監控看板、QR 桌牌與計時頁重新整理後就會自動同步！');
    } catch (err) {
      closeModal();
      alert('已套用至本機畫面，但雲端寫入失敗：' + err.message);
    }
    fire('groups'); render(); syncCloud();
  }
  async function upsertCloudWipRecordStrict(g, st, i, o) {
    var ex = await SB().get('station_wip?group_id=eq.' + eq(g) + '&station_id=eq.' + eq(st) + '&select=id,input_wip,output_wip');
    if (Array.isArray(ex) && ex.length > 0) await SB().patch('station_wip?id=eq.' + ex[0].id, { input_wip: i, output_wip: o, updated_at: new Date().toISOString() });
    else await SB().post('station_wip', { group_id: g, station_id: st, input_wip: i, output_wip: o });
  }

  function getSiteDirBaseUrl() { return location.href.split('#')[0].split('?')[0].replace(/[^/]*$/, ''); }
  function ownBoardUrl(g) {
    var u = location.href.split('#')[0].split('?')[0];
    return u + '?group=' + encodeURIComponent(g) + '&lock=1';
  }
  function openGroupLinksModal() {
    if (!guardAdmin()) return;
    var base = getSiteDirBaseUrl(), rows = getGroupList().map(function (g) {
      var sec = getGroupSectionLabel(g), badge = sec ? g + ' (' + sec + ')' : g;
      var screenUrl = ownBoardUrl(g);
      var qrUrl = base + 'qrcode.html?group=' + g + '&lock=1';
      return '<div class="ad-linkrow"><span class="badge lock">' + esc(badge) + '</span>' +
        '<input type="text" readonly value="' + esc(screenUrl) + '" onclick="this.select()">' +
        '<button type="button" class="btn small" data-ad="copy-url" data-url="' + esc(screenUrl) + '" data-g="' + esc(g) + '">📋 複製看板網址</button>' +
        '<a class="btn small" href="' + esc(qrUrl) + '" target="_blank" rel="noopener">🖨️ ' + esc(g) + ' QR頁 ❯</a></div>';
    }).join('');
    openModal('<h3>🔗 各組專屬網址清單</h3><p class="muted small">🌐 網站根目錄：<code>' + esc(base) + '</code>（監控看板、QR 桌牌、掃碼計時皆為本站頁面）</p>' +
      '<div class="ad-linklist">' + rows + '</div>' +
      '<div class="ad-actions"><button type="button" class="btn" data-ad="copy-all">📋 一鍵複製全部網址</button><button type="button" class="btn primary" data-ad="modal-close">關閉</button></div>');
  }
  function copyText(text, okMsg) {
    var done = function () { alert(okMsg); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { prompt('請手動複製：', text); });
    else prompt('請手動複製：', text);
  }
  function copyAllGroupLinks() {
    var base = getSiteDirBaseUrl(), ids = getGroupList();
    var lines = ['【IE Chair 各組專屬監控網址 (內附該組 QR 桌牌連結)】'];
    ids.forEach(function (g) {
      var sec = getGroupSectionLabel(g);
      lines.push(g + (sec ? ' (' + sec + ')' : '') + ' 專屬看板：' + ownBoardUrl(g));
    });
    copyText(lines.join('\n'), '✓ 已複製 ' + ids[0] + ' ~ ' + ids[ids.length - 1] + ' 全部 ' + ids.length + ' 組專屬網址清單！可直接貼上至 Line 群組或教學平台。');
  }

  function bindCurrentGroupUrl() {
    var grp = S.group;
    if (!grp || grp === 'ALL') { alert('請先選擇單一組別（如 G01 ~ G20）再執行組別鎖定！'); return; }
    lsSet('ie_chair_selected_group', grp);
    alert('🔒 已將此頁面與網址永久綁定為【' + grp + '】專屬看板！\n\n綁定後即使解鎖管理員權限，依然無法切換至其他組別，徹底防止誤改或誤刪別組資料。');
    try {
      var p = new URLSearchParams();
      p.set('group', grp); p.set('lock', '1'); p.set('view', 'admin');
      location.href = location.pathname + '?' + p.toString();
    } catch (e) {}
  }

  /* ================= 清空 / 刪除整組 ================= */
  async function deleteRoundAll() {
    if (!guardAdmin('⚠️ 權限不足：現場看板模式下禁止執行清空重置操作！請先解鎖管理員。')) return;
    var group = S.group;
    if (!group || group === 'ALL') { alert('請先選擇特定的單一組別（例如 G02）再執行清空！'); return; }
    var vr = curVR();
    if (!confirm('⚠️ 確定要清空【' + group + '】在【' + vr.label + '】的所有計時紀錄，並將本組工站庫存歸零重置嗎？\n\n💡 系統保護：本次操作「只會刪除 ' + group + ' 於 ' + vr.label + '」的數據，其他測試場次（如第 1~10 次測試的其他場次）與別組的歷史數據均 100% 完整保留！')) return;
    var alsoFlow = confirm('🛠️ 是否要一併刪除【' + group + ' - ' + vr.label + '】的工站順序流程圖？\n\n• 點擊「確定」：連同流程圖一起刪除，畫面回到「尚未設定工站順序流程」初始狀態。\n• 點擊「取消」：保留現有流程圖，僅清空計時紀錄與重置庫存。');
    await runBusy('正在清空【' + group + ' - ' + vr.label + '】與重置中…', async function () {
      var m = curMode();
      await deleteGroupRoundEvents(group, vr);
      if (alsoFlow) await deleteGroupFlowsFromCloudAndLocal(group, vr, false);
      else await resetGroupWipForNewRound(group, vr, m.testRound);
      await upsertSystemModeCloud(m.mode, m.testRound, m.startCd, m.finishCd, group);
      alert(alsoFlow
        ? '✓ 【' + group + '】在【' + vr.label + '】的生產紀錄與工站順序流程圖皆已清空！（其他場次數據完整保留）'
        : '✓ 【' + group + '】在【' + vr.label + '】的生產紀錄已清空，庫存已歸零重置！（流程圖與其他場次數據均完整保留）');
    }, '清空重置失敗：');
  }

  async function deleteEntireGroup() {
    if (!guardAdmin('⚠️ 權限不足：現場看板模式下禁止執行刪除操作！請先解鎖管理員。')) return;
    var group = S.group;
    if (!group || group === 'ALL') { alert('請先選擇特定的單一組別（例如 G01 ~ G20）再執行整組刪除！'); return; }
    if (!confirm('🚨 確定要徹底刪除【' + group + '】在「所有測試場次 (第 1~10 次測試) 與正式實作」的全部計時紀錄，並將本組工站庫存歸零重置嗎？\n\n⚠️ 注意：此操作會將【' + group + '】的所有場次歷史紀錄一次清空，但不會影響其他組別！')) return;
    var alsoAll = confirm('🛠️ 是否要一併刪除【' + group + '】所有場次的工站順序流程圖？\n\n• 點擊「確定」：連同全部流程圖一起徹底刪除，畫面回到「尚未設定工站順序流程」全新狀態。\n• 點擊「取消」：保留現有流程圖，僅清空全部計時紀錄與重置庫存。');
    await runBusy('正在徹底刪除【' + group + '】全部場次數據中…', async function () {
      var m = curMode(), vr = curVR();
      await SB().del('event?group_id=eq.' + eq(group));
      try {
        await SB().del('wip_timeline?group_id=eq.' + eq(group));
        await SB().del('production_run?group_id=eq.' + eq(group));
      } catch (e) {}
      if (alsoAll) await deleteGroupFlowsFromCloudAndLocal(group, vr, true);
      else await resetGroupWipForNewRound(group, vr, m.testRound);
      await upsertSystemModeCloud(m.mode, m.testRound, m.startCd, m.finishCd, group);
      alert(alsoAll
        ? '✓ 已徹底清空【' + group + '】全部場次的計時數據與所有工站順序流程圖，已恢復為全新空白狀態！'
        : '✓ 已徹底清空【' + group + '】所有測試場次與正式實作的全部計時數據，並將庫存歸零重置！（已保留原流程圖）');
    }, '刪除整組數據失敗：');
  }

  /* ================= Run 管理（歷史 WIP 重建 / 結束場次） ================= */
  function splitToTaiwanDateAndTime(iso) {
    if (!iso) return { date: '', clock: '', clockSec: '' };
    var d = new Date(iso);
    if (isNaN(d.getTime())) return { date: '', clock: '', clockSec: '' };
    var s = new Date(d.getTime() + 8 * 3600 * 1000).toISOString();
    return { date: s.slice(0, 10), clock: s.slice(11, 23), clockSec: s.slice(11, 19) };
  }
  function resolveFlowSnapshotForHistorical(group, flowKey, roundEvents) {
    var flow = flowCache[flowKey] || flowCache[group] || [];
    if (!Array.isArray(flow) || !flow.length) {
      try { var raw = lsGet('ie_chair_flow_backup_' + flowKey, null) || lsGet('ie_chair_flow_backup_' + group, null); if (raw) flow = JSON.parse(raw) || []; } catch (e) {}
    }
    if (Array.isArray(flow) && flow.length) {
      return dedupeFlowRows(flow).map(function (f) {
        return { station_id: (f.station_id || '').trim(), station_name: f.station_name || f.station_id, next_station_id: f.next_station_id ? f.next_station_id.trim() : null, line_type: f.line_type || 'MAIN' };
      });
    }
    var seen = {};
    roundEvents.forEach(function (e) { var s = (e.station_id || '').trim(); if (s) seen[s] = 1; });
    var act = Object.keys(seen).sort();
    if (act.indexOf('ST01') >= 0 && act.indexOf('ST05') >= 0 && act.indexOf('ST07') >= 0) {
      return [['ST01', 'ST05'], ['ST02', 'ST05'], ['ST03', 'ST06'], ['ST04', 'ST06'], ['ST05', 'ST07'], ['ST06', 'ST07'], ['ST07', 'ST08'], ['ST08', 'ST09'], ['ST09', null]]
        .map(function (p) { return { station_id: p[0], station_name: p[0], next_station_id: p[1], line_type: 'MAIN' }; });
    }
    return act.map(function (st, i) { return { station_id: st, station_name: st, next_station_id: i < act.length - 1 ? act[i + 1] : null, line_type: 'MAIN' }; });
  }

  async function patchEventsBatched(items) {
    for (var i = 0; i < items.length; i += 10) {
      await Promise.all(items.slice(i, i + 10).map(function (it) {
        return SB().patch('event?id=eq.' + eq(it.id), it.body).catch(function () {});
      }));
    }
  }

  async function reconstructAndImportHistoricalWip(group, vr, flowKey, canWriteToDb, forceImport, allEvents) {
    var roundEvents = (allEvents || []).filter(function (r) { return r.group_id === group && isEventInRound(r, vr) && r.start_time; })
      .sort(function (a, b) { return Date.parse(a.start_time) - Date.parse(b.start_time); });
    if (!roundEvents.length) return null;
    var snapshot = resolveFlowSnapshotForHistorical(group, flowKey, roundEvents);
    var startMs = roundEvents.map(function (e) { return Date.parse(e.start_time); }).filter(isFinite);
    var endMs = roundEvents.map(function (e) { return Date.parse(e.finish_time || e.start_time); }).filter(isFinite);
    var minStart = Math.min.apply(null, startMs), maxEnd = Math.max.apply(null, endMs);
    var startedIso = new Date(minStart).toISOString(), endedIso = new Date(maxEnd).toISOString();
    var deltas = [], nextMap = {}, predsMap = {};
    snapshot.forEach(function (f) {
      if (f.line_type === 'REWORK') return;
      if (f.station_id && f.next_station_id) {
        (nextMap[f.station_id] = nextMap[f.station_id] || []).push(f.next_station_id);
        (predsMap[f.next_station_id] = predsMap[f.next_station_id] || []).push(f.station_id);
      }
    });
    var allRaw = lsJson('ie_chair_group_station_raw', {});
    var groupRaw = allRaw[flowKey] || allRaw[group] || {};
    Object.keys(predsMap).forEach(function (st) {
      var subInit = Number((groupRaw[st] && groupRaw[st].subInit) || 0);
      var first = roundEvents.filter(function (e) { return (e.station_id || '').trim() === st && e.start_time; })[0];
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
      if (subInit > 0) {
        predsMap[st].forEach(function (p) {
          deltas.push({ t: minStart - 1000, event_time: new Date(minStart - 1000).toISOString(), buffer_id: p + '_' + st, station_id: st, action: 'INIT', delta: subInit, event_id: null });
        });
      }
    });
    roundEvents.forEach(function (ev) {
      var st = (ev.station_id || '').trim(); if (!st) return;
      if (ev.start_time && predsMap[st] && predsMap[st].length) {
        var t = Date.parse(ev.start_time);
        if (isFinite(t)) predsMap[st].forEach(function (p) {
          deltas.push({ t: t, event_time: new Date(t).toISOString(), buffer_id: p + '_' + st, station_id: st, action: 'START_CONSUME', delta: -1, event_id: ev.id || null });
        });
      }
      var su = String(ev.status || '').toUpperCase();
      if (ev.finish_time && su !== 'SCRAP' && su !== 'NG' && nextMap[st] && nextMap[st].length) {
        var t2 = Date.parse(ev.finish_time);
        if (isFinite(t2)) nextMap[st].forEach(function (nx) {
          deltas.push({ t: t2, event_time: new Date(t2).toISOString(), buffer_id: st + '_' + nx, station_id: st, action: 'FINISH_PRODUCE', delta: 1, event_id: ev.id || null });
        });
      }
    });
    deltas.sort(function (a, b) { return a.t - b.t || (b.delta - a.delta); });
    var bal = {};
    var changes = deltas.map(function (d, idx) {
      var cur = bal[d.buffer_id] || 0, after = Math.max(0, cur + d.delta);
      bal[d.buffer_id] = after;
      var sp = splitToTaiwanDateAndTime(d.event_time);
      return { id: idx + 1, group_id: group, flow_key: flowKey, buffer_id: d.buffer_id, station_id: d.station_id, action: d.action, delta: after - cur, wip_after: after, event_id: d.event_id, event_date: sp.date, event_clock: sp.clock, event_time: d.event_time };
    });
    var run = { id: 'hist-' + flowKey, group_id: group, flow_key: flowKey, status: vr.isLive ? 'ACTIVE' : 'CLOSED', flow_snapshot: snapshot, created_at: startedIso, started_at: startedIso, ended_at: endedIso, is_historical_reconstructed: true };

    if (canWriteToDb) {
      // A. 補齊 event 表的台灣日期時間欄位
      var patches = [];
      roundEvents.forEach(function (ev) {
        if (!ev.id) return;
        if (ev.start_date && (ev.finish_date || !ev.finish_time)) return;
        var a = splitToTaiwanDateAndTime(ev.start_time), b = splitToTaiwanDateAndTime(ev.finish_time);
        var body = { start_date: ev.start_date || a.date || null, start_clock: ev.start_clock || a.clock || null, finish_date: ev.finish_date || b.date || null, finish_clock: ev.finish_clock || b.clock || null };
        ev.start_date = body.start_date; ev.start_clock = body.start_clock; ev.finish_date = body.finish_date; ev.finish_clock = body.finish_clock;
        patches.push({ id: ev.id, body: body });
      });
      await patchEventsBatched(patches);
      try {
        if (forceImport) await SB().del('production_run?group_id=eq.' + eq(group) + '&flow_key=eq.' + eq(flowKey));
        var ins = await SB().post('production_run', [{ group_id: group, flow_key: flowKey, status: 'CLOSED', flow_snapshot: snapshot, created_at: startedIso, started_at: startedIso, ended_at: endedIso }], { prefer: 'return=representation' });
        if (ins && ins[0] && ins[0].id) {
          run = ins[0]; run.is_auto_imported = true;
          if (changes.length) {
            var payload = changes.map(function (c) {
              var parts = String(c.buffer_id || '').split('_');
              return { run_id: run.id, group_id: c.group_id, flow_key: c.flow_key, buffer_id: c.buffer_id, from_station: parts[0] || c.station_id, to_station: parts[1] || null, station_id: c.station_id, event_type: c.action, action: c.action, delta_wip: c.delta, delta: c.delta, wip_after: c.wip_after, source_event_id: c.event_id, event_id: c.event_id, event_date: c.event_date, event_clock: c.event_clock, event_time: c.event_time };
            });
            for (var i = 0; i < payload.length; i += 500) {
              var slice = payload.slice(i, i + 500);
              try { await SB().post('wip_timeline', slice); }
              catch (e) {
                // 相容精簡版 wip_timeline 資料表
                await SB().post('wip_timeline', slice.map(function (it) {
                  return { run_id: it.run_id, group_id: it.group_id, flow_key: it.flow_key, buffer_id: it.buffer_id, from_station: it.from_station, to_station: it.to_station, event_type: it.event_type, delta_wip: it.delta_wip, wip_after: it.wip_after, event_time: it.event_time, event_date: it.event_date, event_clock: it.event_clock, source_event_id: it.source_event_id };
                }));
              }
            }
          }
          var p2 = [];
          roundEvents.forEach(function (ev) {
            if (!ev.id) return;
            if (ev.run_id === run.id && ev.start_date && (ev.finish_date || !ev.finish_time)) return;
            var a = splitToTaiwanDateAndTime(ev.start_time), b = splitToTaiwanDateAndTime(ev.finish_time);
            var body = { run_id: run.id, start_date: ev.start_date || a.date || null, start_clock: ev.start_clock || a.clock || null, finish_date: ev.finish_date || b.date || null, finish_clock: ev.finish_clock || b.clock || null };
            ev.run_id = run.id; ev.start_date = body.start_date; ev.start_clock = body.start_clock; ev.finish_date = body.finish_date; ev.finish_clock = body.finish_clock;
            p2.push({ id: ev.id, body: body });
          });
          await patchEventsBatched(p2);
        }
      } catch (dbErr) { console.warn('自動匯入歷史 WIP 至資料庫略過', dbErr); }
    }
    return { run: run, changes: changes, events: roundEvents };
  }

  async function manualBackfillCurrentRun() {
    if (!guardAdmin('⚠️ 權限不足：重建並寫入 WIP 時間軸僅限管理員！請先解鎖管理員。')) return;
    var group = S.group;
    if (!group || group === 'ALL') { alert('請先選擇特定的單一組別再重建 WIP 表！'); return; }
    var vr = curVR(), flowKey = flowKeyFor(group, vr);
    await runBusy('正在由【' + group + ' - ' + vr.label + '】的歷史 Event 紀錄重建並匯入 WIP 時間軸…', async function () {
      var tableExists = true;
      try { await SB().get('production_run?group_id=eq.' + eq(group) + '&limit=1'); } catch (e) { tableExists = false; }
      var events = await SB().getAll('event', 'group_id=eq.' + eq(group) + '&select=*');
      await resolveFlows(group, vr, curMode().testRound);
      var built = await reconstructAndImportHistoricalWip(group, vr, flowKey, tableExists, true, events);
      if (!built) { alert('【' + group + ' - ' + vr.label + '】目前沒有任何歷史 Event 打卡紀錄可供匯入！'); return; }
      alert('✓ 已成功從歷史 Event 紀錄（共 ' + built.events.length + ' 筆加工事件）重建 ' + built.changes.length + ' 筆 WIP 變動軌跡並完成繪圖！' +
        (built.run.is_auto_imported ? '\n（並已同步寫入 Supabase 的 production_run 與 wip_timeline 資料表）' : '\n（目前為前端即時相容繪圖；若已在 Supabase 執行 SQL 建立新表，會自動寫入資料庫）'));
    }, '重建 WIP 失敗：');
  }

  async function loadRuns() {
    var group = S.group;
    if (!group || group === 'ALL') { S.runs = null; S.runsErr = null; return; }
    var fk = flowKeyFor(group, curVR());
    try {
      S.runs = await SB().get('production_run?group_id=eq.' + eq(group) + '&flow_key=eq.' + eq(fk) + '&order=created_at.desc&limit=5') || [];
      S.runsErr = null;
    } catch (e) { S.runs = null; S.runsErr = e.message; }
  }
  async function closeSelectedRun() {
    if (!guardAdmin()) return;
    var act = (S.runs || []).filter(function (r) { return r.status === 'ACTIVE'; })[0];
    if (!act) { alert('此組、此場次目前沒有進行中（ACTIVE）的 Run。'); return; }
    if (!confirm('確定結束本次生產觀察？結束後須重置本場次才可以重新開工。')) return;
    await runBusy('結束場次中…', async function () {
      await SB().rpc('ie_close_run', { p_run_id: act.id });
    }, '結束場次失敗：');
  }

  /* ================= UI ================= */
  async function runBusy(msg, fn, errPrefix) {
    if (S.busy) return;
    S.busy = msg; render();
    try { await fn(); }
    catch (e) { alert((errPrefix || '操作失敗：') + (e && e.message ? e.message : e)); }
    finally {
      S.busy = '';
      await refreshStatus();
      syncCloud();
    }
  }

  async function refreshStatus() {
    var tk = ++S.token;
    S.modeErr = null;
    try { var m = await getSystemMode(S.group); if (tk === S.token) S.mode = m; }
    catch (e) { if (tk === S.token) { S.mode = null; S.modeErr = e.message; } }
    if (tk !== S.token) return;
    await loadRuns();
    if (tk === S.token) render();
  }

  function appSel() {
    var st = (window.IEApp && IEApp.state) || {};
    return { group: st.group || null, round: st.round || null, locked: !!st.locked };
  }
  function syncFromApp(force) {
    var a = appSel(), changed = false;
    if (a.locked && a.group) { if (S.group !== a.group) { S.group = a.group; changed = true; } }
    else if (force || !S.group) { if (a.group && S.group !== a.group) { S.group = a.group; changed = true; } }
    if (force || !S.round) { if (a.round && S.round !== a.round) { S.round = a.round; changed = true; } }
    if (!S.group) { S.group = getGroupList()[0]; changed = true; }
    if (!S.round) { S.round = 'T1'; changed = true; }
    return changed;
  }

  function modeLabel(m) { return m.mode === 1 ? '🏆 正式實作 (評分)' : '🧪 第 ' + m.testRound + ' 次測試（TEST' + m.testRound + '-P01…）'; }

  function render() {
    var root = $('view-admin'); if (!root) return;
    var locked = appSel().locked;
    var groups = getGroupList();
    if (S.group && S.group !== 'ALL' && groups.indexOf(S.group) < 0) groups = groups.concat([S.group]);
    var m = S.mode, vr = curVR(), grp = S.group;
    var scope = (grp && grp !== 'ALL')
      ? '<span class="badge lock">🎯 僅影響 ' + esc(grp) + '</span>' : '<span class="badge sample">🌐 影響全班預設 (ALL)</span>';
    var gOpts = '<option value="ALL"' + (grp === 'ALL' ? ' selected' : '') + '>ALL 全班</option>' + groups.map(function (g) {
      var sec = getGroupSectionLabel(g);
      return '<option value="' + esc(g) + '"' + (g === grp ? ' selected' : '') + '>' + esc(g + (sec ? '（' + sec + '）' : '')) + '</option>';
    }).join('');
    var rOpts = [].concat(['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10']).map(function (r) {
      return '<option value="' + r + '"' + (r === S.round ? ' selected' : '') + '>第 ' + r.slice(1) + ' 次測試 (' + r + ')</option>';
    }).join('') + '<option value="OFFICIAL"' + (S.round === 'OFFICIAL' ? ' selected' : '') + '>正式實作 (OFFICIAL)</option>';
    var dis = S.busy ? ' disabled' : '';

    var h = '';
    // 1. 權限 + 對象
    h += '<section class="card main-card"><div class="card-head"><h2>🛡 管理中心</h2><div class="ctrl">' +
      '<button type="button" class="btn ' + (unlocked ? '' : 'primary') + '" data-ad="toggle">' + (unlocked ? '🔓 管理員已授權（點擊鎖定）' : '🔒 現場看板模式（點擊解鎖管理）') + '</button>' +
      (unlocked && !locked ? '<button type="button" class="btn" data-ad="pin">⚙️ 改密碼</button>' : '') + '</div></div>' +
      '<div class="ctrl ad-target"><label class="field">操作組別<select id="adGroup" data-ad-sel="group"' + (locked ? ' disabled' : '') + dis + '>' + gOpts + '</select></label>' +
      '<label class="field">檢視／操作場次<select id="adRound" data-ad-sel="round"' + dis + '>' + rOpts + '</select></label>' + scope +
      (locked ? '<span class="badge lock">🔒 網址已鎖定組別</span>' : '') + '</div>' +
      '<p class="hint">場次影響：清空紀錄、重置庫存、自訂流程圖、重建 WIP 表、結束 Run。系統模式與冷卻秒數的目標則是上方所選組別（ALL＝全班預設 SYSTEM_MODE）。' + (S.busy ? ' <b class="ad-busy">⏳ ' + esc(S.busy) + '</b>' : '') + '</p></section>';

    // 2. 模式 / 冷卻
    h += '<section class="card"><div class="card-head"><h2>⚙️ 系統模式與防呆</h2></div>';
    if (S.modeErr) h += '<div class="err-card">讀取雲端模式失敗：' + esc(S.modeErr) + '</div>';
    else if (!m) h += '<div class="empty">讀取雲端模式中…</div>';
    else {
      h += '<div class="banner"><span class="pillbox">目前模式 <b>' + esc(modeLabel(m)) + '</b></span>' +
        '<span class="pillbox">🛡️ 開工防呆 <b>' + m.startCd + ' 秒</b></span><span class="pillbox">⏳ 完工冷卻 <b>' + m.finishCd + ' 秒</b></span>' +
        '<span class="pillbox muted small">來源：' + (m.found ? esc(m.source === 'GROUP_MODE' ? m.group + ' 專屬 GROUP_MODE' : '全班 SYSTEM_MODE') : '尚未設定（顯示預設值）') + '</span></div>';
    }
    if (!unlocked) {
      h += '<p class="hint">🔒 僅管理員可調整模式與冷卻秒數；請先解鎖。</p>';
    } else {
      var tr = S.pendingTestRound !== null ? S.pendingTestRound : (m ? m.testRound : 1);
      var cd = m ? m.startCd : 3, fcd = m ? m.finishCd : 4;
      var secOpts = function (v) { return [1, 2, 3, 4, 5].map(function (n) { return '<option value="' + n + '"' + (n === v ? ' selected' : '') + '>' + n + ' 秒</option>'; }).join(''); };
      var trOpts = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(function (n) { return '<option value="' + n + '"' + (n === tr ? ' selected' : '') + '>第 ' + n + ' 次測試</option>'; }).join('');
      h += '<div class="ctrl ad-modebar"><div class="seg">' +
        '<button type="button" data-ad="mode-test" class="' + (m && m.mode === 0 ? 'active' : '') + '"' + dis + '>🧪 測試練習</button>' +
        '<button type="button" data-ad="mode-official" class="' + (m && m.mode === 1 ? 'active' : '') + '"' + dis + '>🏆 正式實作</button></div>' +
        '<label class="field">測試次數<select id="adTestRound" data-ad-sel="testround"' + dis + '>' + trOpts + '</select></label>' +
        '<button type="button" class="btn primary" data-ad="confirm-round"' + dis + '>✅ 確認</button>' +
        '<span class="ad-sep"></span>' +
        '<label class="field">🛡️ 開工防呆<select id="adCdStart" data-ad-sel="cd"' + dis + '>' + secOpts(cd) + '</select></label>' +
        '<label class="field">⏳ 完工冷卻／起始間隔<select id="adCdFinish" data-ad-sel="cd"' + dis + '>' + secOpts(fcd) + '</select></label></div>' +
        '<p class="hint">按「正式實作」會詢問是否把在製品庫存歸零；「確認」會切換到所選測試次數並將該組庫存歸零（先前各次測試紀錄均保留）。</p>';
    }
    h += '</section>';

    if (!unlocked) {
      h += '<section class="card"><div class="empty">🔒 其餘管理功能（組別設定、網址清單、流程圖編輯、刪除與 WIP 重建）需先解鎖管理員。</div></section>';
      root.innerHTML = h; return;
    }

    // 3. 組別與連結
    h += '<section class="card"><div class="card-head"><h2>🧩 組別與流程</h2></div><div class="row-btns">' +
      (locked ? '' : '<button type="button" class="btn" data-ad="group-links">🔗 各組專屬網址清單</button><button type="button" class="btn" data-ad="group-config">⚙️ 組別設定</button>') +
      '<button type="button" class="btn" data-ad="bind-url">📌 鎖定此組別網址（?group=' + esc(grp === 'ALL' ? 'Gxx' : grp) + '&amp;lock=1）</button>' +
      '<button type="button" class="btn" data-ad="flow-edit">🛠️ 自訂本組【' + esc(vr.label) + '】工站順序</button></div>' +
      '<p class="hint">目前組數：' + groupCfg.maxGroupNumber + ' 組；TA 組 ' + pad2(groupCfg.taStart) + ' ~ ' + pad2(groupCfg.taEnd) + '。</p></section>';

    // 4. Run 管理
    var runHtml = '';
    if (!grp || grp === 'ALL') runHtml = '<div class="empty">請先選擇單一組別。</div>';
    else if (S.runsErr) runHtml = '<div class="muted small">讀取 production_run 失敗（資料表可能尚未建立）：' + esc(S.runsErr) + '</div>';
    else if (!S.runs) runHtml = '<div class="empty">讀取中…</div>';
    else if (!S.runs.length) runHtml = '<div class="muted small">此組、此場次尚無 production_run 紀錄。可按「由歷史 Event 重建 WIP 表」建立。</div>';
    else runHtml = '<div class="table-scroll"><table class="tbl"><thead><tr><th>狀態</th><th>flow_key</th><th>開始</th><th>結束</th></tr></thead><tbody>' +
      S.runs.map(function (r) {
        return '<tr><td>' + esc(r.status) + '</td><td>' + esc(r.flow_key) + '</td><td>' + esc(r.started_at ? new Date(r.started_at).toLocaleString('zh-TW', { hour12: false }) : '—') + '</td><td>' + esc(r.ended_at ? new Date(r.ended_at).toLocaleString('zh-TW', { hour12: false }) : '—') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
    var hasActive = (S.runs || []).some(function (r) { return r.status === 'ACTIVE'; });
    h += '<section class="card"><div class="card-head"><h2>📈 Run／WIP 時間軸管理</h2></div>' + runHtml +
      '<div class="row-btns"><button type="button" class="btn" data-ad="backfill"' + dis + '>📥 由歷史 Event 匯入／重建 WIP 表</button>' +
      '<button type="button" class="btn" data-ad="close-run"' + (hasActive && !S.busy ? '' : ' disabled') + '>⏹ 結束本場次 Run</button></div>' +
      '<p class="hint">重建會刪除並重寫該場次的 production_run 與 wip_timeline，並回填 event 的日期時間欄位。</p></section>';

    // 5. 危險區
    h += '<section class="card ad-danger"><div class="card-head"><h2>🗑️ 危險操作</h2></div><div class="row-btns">' +
      '<button type="button" class="btn ad-btn-danger" data-ad="del-round"' + dis + '>🗑️ 清空本組【' + esc(vr.label) + '】紀錄與庫存</button>' +
      '<button type="button" class="btn ad-btn-danger strong" data-ad="del-group"' + dis + '>💥 刪除' + (grp && grp !== 'ALL' ? '【' + esc(grp) + '】' : '本組') + '全部場次數據</button></div>' +
      '<p class="hint">單筆事件刪除請至儀表板的事件明細表（管理員模式下顯示刪除鈕）。所有刪除會直接寫入全班共用資料庫，操作前請再三確認。</p></section>';
    root.innerHTML = h;
  }

  function onClick(e) {
    var b = e.target.closest('[data-ad]'); if (!b || b.disabled) return;
    var a = b.getAttribute('data-ad');
    switch (a) {
      case 'toggle': toggleAdmin(); break;
      case 'pin': changeAdminPin(); break;
      case 'mode-test': changeSystemMode(0); break;
      case 'mode-official': changeSystemMode(1); break;
      case 'confirm-round': confirmTestRound(); break;
      case 'group-links': openGroupLinksModal(); break;
      case 'group-config': openGroupConfigModal(); break;
      case 'bind-url': bindCurrentGroupUrl(); break;
      case 'flow-edit':
        if (!guardAdmin()) break;
        if (!S.group || S.group === 'ALL') { alert('請先選擇特定的單一組別再自訂工站順序！'); break; }
        if (window.IEFlow && IEFlow.open) IEFlow.open(S.group, S.round); else alert('工站拓撲編輯器尚未載入。');
        break;
      case 'backfill': manualBackfillCurrentRun(); break;
      case 'close-run': closeSelectedRun(); break;
      case 'del-round': deleteRoundAll(); break;
      case 'del-group': deleteEntireGroup(); break;
      case 'modal-close': closeModal(); break;
      case 'cfg-save': saveGroupConfigToCloud(); break;
      case 'copy-all': copyAllGroupLinks(); break;
      case 'copy-url': copyText(b.getAttribute('data-url'), '✓ 已複製【' + b.getAttribute('data-g') + '】專屬' + '監控看板' + '網址！'); break;
    }
  }
  function onChangeEvt(e) {
    var t = e.target, k = t && t.getAttribute && t.getAttribute('data-ad-sel'); if (!k) return;
    if (k === 'group') { S.group = t.value; S.mode = null; S.runs = null; S.pendingTestRound = null; render(); refreshStatus(); }
    else if (k === 'round') { S.round = t.value; var mm = t.value.match(/^T(\d+)$/); S.pendingTestRound = mm ? parseInt(mm[1], 10) : null; render(); loadRuns().then(render); }
    else if (k === 'testround') onTestRoundSelectChange(t.value);
    else if (k === 'cd') changeSystemCooldown();
  }

  function init() {
    initLocalGroupConfig();
    if (!document.querySelector('link[href="css/admin.css"]')) {
      var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = 'css/admin.css'; document.head.appendChild(l);
    }
    var root = $('view-admin');
    if (root) { root.addEventListener('click', onClick); root.addEventListener('change', onChangeEvt); }
    var mr = modalRoot(); if (mr) mr.addEventListener('click', onClick);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });
    document.addEventListener('ie:selection', function () {
      var a = appSel(), ch = false;
      if (a.group && a.group !== S.group && S.group !== 'ALL') { S.group = a.group; ch = true; }
      if (a.round && a.round !== S.round) { S.round = a.round; ch = true; }
      if (ch) { S.mode = null; S.pendingTestRound = null; render(); refreshStatus(); }
    });
    document.addEventListener('ie:view', function (e) { if (e.detail && e.detail.view === 'admin') { syncFromApp(false); render(); refreshStatus(); } });
    syncFromApp(true);
    updateBadge();
    render();
    refreshStatus();
    syncGroupConfigFromCloud();
  }
  function updateBadge() { var b = $('adminBadge'); if (b) b.hidden = !unlocked; }

  window.IEAdmin = {
    isUnlocked: isUnlocked,
    onChange: onChange,
    requireUnlocked: requireUnlocked,
    deleteEvent: deleteEvent,
    getSystemMode: getSystemMode,
    getGroupList: getGroupList,
    getGroupSectionLabel: getGroupSectionLabel,
    getGroupConfig: function () { return groupCfg; },
    getSiteDirBaseUrl: getSiteDirBaseUrl,
    resetAutoLock: resetAutoLock,
    lock: lockAdmin,
    unlock: unlockAdmin,
    // 供 flowEditor 等模組重用
    resetGroupWipForNewRound: resetGroupWipForNewRound,
    deleteGroupFlowsFromCloudAndLocal: deleteGroupFlowsFromCloudAndLocal,
    deleteGroupRoundEvents: deleteGroupRoundEvents,
    upsertSystemModeCloud: upsertSystemModeCloud,
    getFlowKeyForRound: function (group, round) { return flowKeyFor(group, roundToVR(round)); },
    refresh: function () { syncFromApp(true); render(); refreshStatus(); }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
