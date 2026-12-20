/* 工站 QR Code 桌牌產生器（資料庫一律透過 window.IESB；QR 指向本站同目錄 timer.html） */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function hasDb() { return !!(window.IESB && window.IESB.url() && window.IESB.key()); }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function jget(k, d) { try { var r = lsGet(k); return r ? JSON.parse(r) : d; } catch (e) { return d; } }

  // 計時頁網址：本站同目錄 timer.html
  var TIMER_BASE = new URL('timer.html', location.href);
  TIMER_BASE.search = ''; TIMER_BASE.hash = '';
  var FIXED_BASE_URL = TIMER_BASE.href;
  $('baseUrl').value = FIXED_BASE_URL;
  if (!hasDb()) $('dbNotice').hidden = false;

  var ALL_STATIONS = ['ST01', 'ST02', 'ST03', 'ST04', 'ST05', 'ST06', 'ST07'];
  var STATIONS = ALL_STATIONS.slice();
  var CLOUD_GROUP_CFG_CACHE_KEY = 'ie_chair_cloud_group_cfg';

  /* ---------- 組別設定 (GROUP_CONFIG) ---------- */
  function buildGroupConfigObj(maxN, taS, taE) {
    var safeMax = Math.max(1, Math.min(99, parseInt(maxN, 10) || 50));
    var safeTaS = Math.max(1, Math.min(safeMax, parseInt(taS, 10) || 23));
    var safeTaE = Math.max(safeTaS, Math.min(safeMax, parseInt(taE, 10) || 25));
    var secs = [];
    if (safeTaS > 1) secs.push({ id: 'CLASS_B', label: '乙班', from: 1, to: safeTaS - 1 });
    secs.push({ id: 'TA', label: 'TA組', from: safeTaS, to: safeTaE });
    if (safeTaE < safeMax) secs.push({ id: 'CLASS_A', label: '甲班', from: safeTaE + 1, to: safeMax });
    return { maxGroupNumber: safeMax, taStart: safeTaS, taEnd: safeTaE, classSections: secs };
  }
  var cached = jget(CLOUD_GROUP_CFG_CACHE_KEY, null);
  var SYS_CFG = buildGroupConfigObj(cached && cached.maxGroupNumber || 50, cached && cached.taStart || 23, cached && cached.taEnd || 25);
  function getAllGroupIds() {
    var a = [];
    for (var i = 1; i <= SYS_CFG.maxGroupNumber; i++) a.push('G' + String(i).padStart(2, '0'));
    return a;
  }
  function sectionLabel(gid) {
    var n = parseInt(String(gid).replace(/\D/g, ''), 10);
    var s = SYS_CFG.classSections.find(function (x) { return n >= x.from && n <= x.to; });
    return s ? s.label : '';
  }
  function populateGroupSelect(sel, def) {
    var prev = sel.value, ids = getAllGroupIds();
    sel.innerHTML = ids.map(function (g) {
      var s = sectionLabel(g);
      return '<option value="' + esc(g) + '">' + esc(s ? g + '（' + s + '）' : g) + '</option>';
    }).join('');
    sel.value = (prev && ids.indexOf(prev) >= 0) ? prev : (def && ids.indexOf(def) >= 0 ? def : ids[0]);
  }
  var GROUPS = getAllGroupIds();

  function syncGroupConfigFromCloud() {
    if (!hasDb()) return Promise.resolve();
    return window.IESB.get('station_wip?group_id=eq.SYSTEM&station_id=eq.GROUP_CONFIG&select=input_wip,output_wip&limit=1').then(function (rows) {
      if (!Array.isArray(rows) || !rows.length) return;
      var maxN = parseInt(rows[0].input_wip, 10), packed = parseInt(rows[0].output_wip, 10);
      if (!isFinite(maxN) || maxN < 1 || maxN > 99) return;
      var taS = isFinite(packed) && packed >= 101 ? Math.floor(packed / 100) : 23;
      var taE = isFinite(packed) && packed >= 101 ? packed % 100 : 25;
      var next = buildGroupConfigObj(maxN, taS, taE);
      var changed = SYS_CFG.maxGroupNumber !== next.maxGroupNumber || SYS_CFG.taStart !== next.taStart || SYS_CFG.taEnd !== next.taEnd;
      SYS_CFG = next; GROUPS = getAllGroupIds();
      lsSet(CLOUD_GROUP_CFG_CACHE_KEY, JSON.stringify({ maxGroupNumber: next.maxGroupNumber, taStart: next.taStart, taEnd: next.taEnd }));
      if (changed) {
        var keep = qrUrlLockedGroup || groupSelect.value || activeGroup || 'G02';
        populateGroupSelect(groupSelect, keep);
        if (GROUPS.indexOf(keep) >= 0) groupSelect.value = keep;
      }
    }).catch(function () {});
  }

  /* ---------- 元素與 URL 參數 ---------- */
  var groupSelect = $('groupSelect'), stationSelect = $('stationSelect');
  var currentGroupLabel = $('currentGroupLabel'), stationCountInfo = $('stationCountInfo');
  var lockBtn = $('lockPartBtn'), lockBadge = $('lockStatusBadge'), lockHint = $('lockHintText');
  var qrViewRoundSelect = $('qrViewRoundSelect'), backBtn = $('backBtn');
  var qrUrlLockedGroup = null;
  populateGroupSelect(groupSelect, 'G02');

  var urlParams = new URLSearchParams(location.search);
  var paramGroup = (urlParams.get('group') || '').trim().toUpperCase();
  var paramRound = (urlParams.get('round') || '').trim().toUpperCase();
  var paramLock = (urlParams.get('lock') || '').trim();
  var savedGroup = lsGet('ie_chair_selected_group');

  if (paramGroup && GROUPS.indexOf(paramGroup) >= 0) {
    groupSelect.value = paramGroup;
    lsSet('ie_chair_selected_group', paramGroup);
    if (paramLock !== '0') {
      qrUrlLockedGroup = paramGroup;
      groupSelect.disabled = true;
      $('groupSelectLabel').innerHTML = '組別 (Group) <span class="small accent">已綁定專屬組別 ' + esc(paramGroup) + '</span>';
      $('copyToAllGroupsBtn').hidden = true;
    }
  } else if (savedGroup && GROUPS.indexOf(savedGroup) >= 0) {
    groupSelect.value = savedGroup;
  }
  var activeGroup = groupSelect.value || 'G02';
  var qrCurrentSystemMode = 'TEST';
  var qrCurrentTestRound = parseInt(lsGet('ie_chair_test_round') || '1', 10) || 1;
  if (lsGet('ie_chair_system_mode') === '1') qrCurrentSystemMode = 'OFFICIAL';

  var qrViewRoundOverride = 'AUTO';
  if (paramRound === 'OFFICIAL' || (/^\d+$/.test(paramRound) && +paramRound >= 1 && +paramRound <= 10)) {
    qrViewRoundOverride = paramRound;
    qrViewRoundSelect.value = paramRound;
  }

  /* ---------- 場次 / 模式 ---------- */
  function getEffectiveQrRound() {
    if (qrViewRoundOverride === 'OFFICIAL') {
      return { mode: 'OFFICIAL', round: qrCurrentTestRound, label: '正式實作 (評分)', isLive: qrCurrentSystemMode === 'OFFICIAL' };
    }
    if (qrViewRoundOverride !== 'AUTO') {
      var r = Math.min(10, Math.max(1, parseInt(qrViewRoundOverride, 10) || 1));
      return { mode: 'TEST', round: r, label: '第 ' + r + ' 次測試', isLive: qrCurrentSystemMode === 'TEST' && qrCurrentTestRound === r };
    }
    return {
      mode: qrCurrentSystemMode, round: qrCurrentTestRound,
      label: qrCurrentSystemMode === 'OFFICIAL' ? '正式實作 (評分)' : '第 ' + qrCurrentTestRound + ' 次測試', isLive: true
    };
  }
  function getCurrentQrFlowKey(group) {
    var e = getEffectiveQrRound();
    return e.mode === 'OFFICIAL' ? group + '-OFFICIAL' : group + '-T' + e.round;
  }
  function decodeQrSystemModeInput(val) {
    var n = parseInt(val, 10) || 0;
    if (n === 1) return { mode: 'OFFICIAL', round: qrCurrentTestRound };
    if (n >= 101 && n <= 110) return { mode: 'TEST', round: n - 100 };
    return { mode: 'TEST', round: 1 };
  }
  function getQrModeTagText() {
    var e = getEffectiveQrRound();
    return e.mode === 'OFFICIAL' ? '正式實作 (評分) ｜ Table 編號: P01、P02...' : '第 ' + e.round + ' 次測試 ｜ Table 編號: TEST' + e.round + '-P01...';
  }
  function updateQrModeBannerUI() {
    var banner = $('qrSystemModeBanner'), badge = $('qrModeBadgeText');
    var off = qrCurrentSystemMode === 'OFFICIAL';
    banner.classList.toggle('official', off); banner.classList.toggle('test', !off);
    badge.classList.toggle('official', off);
    badge.innerHTML = off
      ? '正式實作 (評分) <span class="small">(Table 產品編號：P01、P02...)</span>'
      : '第 ' + qrCurrentTestRound + ' 次測試 <span class="small">(Table 產品編號：TEST' + qrCurrentTestRound + '-P01、TEST' + qrCurrentTestRound + '-P02...)</span>';
    var eff = getEffectiveQrRound();
    document.querySelectorAll('.qr-card-mode-tag, #qrSingleModeNote').forEach(function (el) {
      el.textContent = getQrModeTagText();
      el.classList.toggle('official', eff.mode === 'OFFICIAL');
    });
  }

  qrViewRoundSelect.addEventListener('change', async function () {
    qrViewRoundOverride = this.value || 'AUTO';
    updateQrModeBannerUI();
    await renderCurrentGroup();
  });

  var hasCompletedInitialModeSync = false;
  async function syncQrSystemMode() {
    try {
      var grp = groupSelect.value || activeGroup || 'G02';
      var prevMode = qrCurrentSystemMode, prevRound = qrCurrentTestRound;
      var localMode = lsGet('ie_chair_system_mode_' + grp); if (localMode == null) localMode = lsGet('ie_chair_system_mode');
      var localRound = parseInt(lsGet('ie_chair_test_round_' + grp) || lsGet('ie_chair_test_round') || '1', 10) || 1;
      if (localMode === '1') qrCurrentSystemMode = 'OFFICIAL';
      else if (localMode === '0') qrCurrentSystemMode = 'TEST';
      qrCurrentTestRound = Math.min(10, Math.max(1, localRound));
      updateQrModeBannerUI();
      if (!hasDb()) {
        if (!hasCompletedInitialModeSync) { hasCompletedInitialModeSync = true; }
        return;
      }
      var rows = await window.IESB.get('station_wip?or=(and(group_id.eq.' + encodeURIComponent(grp) + ',station_id.eq.GROUP_MODE),station_id.eq.SYSTEM_MODE)&select=group_id,station_id,input_wip');
      if (Array.isArray(rows) && rows.length) {
        var t = rows.find(function (r) { return r.group_id === grp && r.station_id === 'GROUP_MODE'; }) ||
                rows.find(function (r) { return r.station_id === 'SYSTEM_MODE'; });
        if (t) {
          var d = decodeQrSystemModeInput(t.input_wip);
          qrCurrentSystemMode = d.mode; qrCurrentTestRound = d.round;
          lsSet('ie_chair_system_mode_' + grp, d.mode === 'OFFICIAL' ? '1' : '0');
          lsSet('ie_chair_test_round_' + grp, String(d.round));
          updateQrModeBannerUI();
          if (!hasCompletedInitialModeSync || prevMode !== qrCurrentSystemMode || prevRound !== qrCurrentTestRound) {
            hasCompletedInitialModeSync = true;
            await renderCurrentGroup();
          }
        }
      }
    } catch (e) {}
  }

  /* ---------- 本機儲存（料號 / 原生零件 / 鎖定） ---------- */
  function getAllGroupStationParts() {
    var v = jget('ie_chair_group_station_parts', null);
    if (v) return v;
    var flat = jget('ie_chair_station_parts', {}), data = {};
    GROUPS.forEach(function (g) { data[g] = Object.assign({}, flat); });
    return data;
  }
  function saveAllGroupStationParts(d) { lsSet('ie_chair_group_station_parts', JSON.stringify(d)); }

  (function cleanLegacyRawDefaults() {
    try {
      if (!lsGet('ie_chair_raw_clean_v3')) {
        var all = jget('ie_chair_group_station_raw', {});
        Object.keys(all).forEach(function (g) {
          if (all[g] && typeof all[g] === 'object') Object.keys(all[g]).forEach(function (st) {
            if (all[g][st] && typeof all[g][st] === 'object') { all[g][st].hasRaw = false; all[g][st].rawName = ''; all[g][st].rawInit = ''; }
          });
        });
        lsSet('ie_chair_group_station_raw', JSON.stringify(all));
        lsSet('ie_chair_raw_clean_v3', '1');
      }
    } catch (e) {}
  })();

  function getAllGroupRawConfigs() {
    var v = jget('ie_chair_group_station_raw', null);
    if (v) return v;
    var d = {}; GROUPS.forEach(function (g) { d[g] = {}; }); return d;
  }
  function saveAllGroupRawConfigs(d) { lsSet('ie_chair_group_station_raw', JSON.stringify(d)); }
  function getGroupLocks() {
    var v = jget('ie_chair_group_locks', null);
    if (v) return v;
    var l = {}; GROUPS.forEach(function (g) { l[g] = false; }); return l;
  }
  function saveGroupLocks(l) { lsSet('ie_chair_group_locks', JSON.stringify(l)); }

  /* ---------- 流程同步 ---------- */
  var currentGroupFlows = [];
  function getStationPredecessors(st) {
    return currentGroupFlows
      .filter(function (f) { return (f.next_station_id || '').trim() === st; })
      .map(function (f) { return (f.station_id || '').trim(); })
      .filter(Boolean);
  }
  function applyFlows(flows, withExtras) {
    currentGroupFlows = flows;
    var set = new Set();
    flows.forEach(function (f) {
      if (f.station_id) set.add(String(f.station_id).trim());
      if (f.next_station_id) set.add(String(f.next_station_id).trim());
    });
    var filtered = ALL_STATIONS_FULL.filter(function (s) { return set.has(s); });
    if (withExtras) set.forEach(function (s) { if (filtered.indexOf(s) < 0) filtered.push(s); });
    return filtered;
  }
  var ALL_STATIONS_FULL = ['ST01', 'ST02', 'ST03', 'ST04', 'ST05', 'ST06', 'ST07', 'ST08', 'ST09', 'ST10'];

  async function syncActiveStationsFromFlow(group) {
    currentGroupFlows = [];
    var eff = getEffectiveQrRound();
    var curFlowKey = getCurrentQrFlowKey(group);
    var keys = [curFlowKey], r;
    if (eff.mode === 'TEST' && eff.round > 1) { for (r = eff.round - 1; r >= 1; r--) keys.push(group + '-T' + r); }
    else if (eff.mode === 'OFFICIAL') { for (r = 10; r >= 1; r--) keys.push(group + '-T' + r); }
    if (keys.indexOf(group) < 0) keys.push(group);

    // 1. 雲端
    if (hasDb()) {
      try {
        var timeout = new Promise(function (_, rej) { setTimeout(function () { rej(new Error('timeout')); }, 4000); });
        var all = await Promise.race([
          window.IESB.get('station_flow?or=(group_id.eq.' + encodeURIComponent(group) + ',group_id.like.' + encodeURIComponent(group) + '-*)&order=station_id.asc'),
          timeout
        ]);
        if (Array.isArray(all) && all.length) {
          var byKey = {};
          all.forEach(function (f) {
            var k = (f.group_id || '').trim(); if (!k) return;
            (byKey[k] = byKey[k] || []).push(f);
          });
          var flows = [];
          for (var i = 0; i < keys.length; i++) { if (byKey[keys[i]] && byKey[keys[i]].length) { flows = byKey[keys[i]]; break; } }
          if (flows.length) {
            var f1 = applyFlows(flows, true);
            if (f1.length) {
              STATIONS = f1;
              lsSet('ie_chair_flow_backup_' + curFlowKey, JSON.stringify(flows));
              if (eff.isLive) lsSet('ie_chair_flow_backup_' + group, JSON.stringify(flows));
              return;
            }
          }
        }
      } catch (e) { console.warn('雲端流程同步略過，改用本機快取：', e); }
    }
    // 2. 本機備份
    for (var j = 0; j < keys.length; j++) {
      var bk = jget('ie_chair_flow_backup_' + keys[j], null);
      if (Array.isArray(bk) && bk.length) {
        var f2 = applyFlows(bk, false);
        if (f2.length) { STATIONS = f2; return; }
      }
    }
    currentGroupFlows = [];
    // 3. station_raw 設定
    try {
      var allRaw = jget('ie_chair_group_station_raw', {});
      var gr = allRaw[curFlowKey] || allRaw[group];
      if (gr && typeof gr === 'object') {
        var rk = Object.keys(gr).filter(function (k) { return k && !/_RAW$/.test(k); });
        var f3 = ALL_STATIONS_FULL.filter(function (s) { return rk.indexOf(s) >= 0; });
        if (f3.length) { STATIONS = f3; return; }
      }
    } catch (e) {}
    // 4. 預設
    STATIONS = ALL_STATIONS.slice();
  }

  function updateStationDropdown() {
    var cur = stationSelect.value;
    stationSelect.innerHTML = STATIONS.map(function (s) { return '<option value="' + esc(s) + '">' + esc(s) + '</option>'; }).join('');
    if (STATIONS.indexOf(cur) >= 0) stationSelect.value = cur;
    else if (STATIONS.length) stationSelect.value = STATIONS[0];
  }

  /* ---------- 渲染 ---------- */
  async function renderCurrentGroup() {
    if (qrUrlLockedGroup) groupSelect.value = qrUrlLockedGroup;
    activeGroup = groupSelect.value || 'G02';
    var eff = getEffectiveQrRound();
    var curFlowKey = getCurrentQrFlowKey(activeGroup);

    backBtn.href = 'index.html?group=' + encodeURIComponent(activeGroup) + (qrUrlLockedGroup ? '&lock=1' : '');
    backBtn.textContent = '返回【' + activeGroup + '】主監控看板';

    await syncActiveStationsFromFlow(activeGroup);
    updateStationDropdown();

    currentGroupLabel.textContent = activeGroup + '【' + eff.label + '】';
    stationCountInfo.textContent = '（共 ' + STATIONS.length + ' 組上線工站：' + STATIONS.join('、') + '）';
    $('genAllBtn').textContent = '產生本組【' + eff.label + '】全部 ' + STATIONS.length + ' 個工站（列印桌牌）';

    var allData = getAllGroupStationParts();
    var curParts = allData[curFlowKey] || allData[activeGroup] || {};
    var allRaw = getAllGroupRawConfigs();
    var curRaw = allRaw[curFlowKey] || allRaw[activeGroup] || {};
    var isLocked = !!getGroupLocks()[activeGroup];

    var grid = $('stationPartsGrid');
    grid.innerHTML = '';
    STATIONS.forEach(function (st) {
      var preds = getStationPredecessors(st), isRoot = preds.length === 0;
      var partVal = curParts[st] || (allData[activeGroup] && allData[activeGroup][st]) || '';
      var stRaw = curRaw[st] || (allRaw[activeGroup] && allRaw[activeGroup][st]) || {};
      var subInitVal = stRaw.subInit != null ? Math.max(0, parseInt(stRaw.subInit, 10) || 0) : 0;
      var maxWipVal = (!isRoot && stRaw.maxWip != null) ? Math.max(0, parseInt(stRaw.maxWip, 10) || 0) : 0;
      var hasRaw = stRaw.hasRaw === true;
      var rawName = (hasRaw && stRaw.rawName != null) ? String(stRaw.rawName) : '';
      var rawInit = (hasRaw && stRaw.rawInit != null && stRaw.rawInit !== '') ? stRaw.rawInit : '';
      var ro = isLocked ? ' readonly' : '', dis = isLocked ? ' disabled' : '';

      var card = document.createElement('div');
      card.className = 'part-card ' + (isRoot ? 'root' : 'mid') + (isLocked ? ' locked' : '');
      card.id = 'partCard_' + st;

      var mat;
      if (isRoot) {
        mat = '<div class="pill root">起始工站 ｜ 原料/零件直接進入（無半成品 WIP 限制） ｜ 原料無限 ∞</div>';
      } else {
        var opts = [0, 1, 2, 3, 4, 5, 6, 8, 10].map(function (v) {
          return '<option value="' + v + '"' + (maxWipVal === v ? ' selected' : '') + '>' + (v === 0 ? '無限制 (∞)' : v + ' 套') + '</option>';
        }).join('');
        mat =
          '<div class="pill pre">需前置工站（半成品進入）：' + esc(preds.length ? preds.join(' + ') : '前站') + '</div>' +
          '<div class="sub-row"><span>站前半成品初始備料：</span>' +
          '<input type="number" class="station-sub-init" data-station="' + esc(st) + '" value="' + subInitVal + '" min="0"' + ro + '><span>套</span>' +
          '<span>半成品WIP上限：</span>' +
          '<select class="station-max-wip" data-station="' + esc(st) + '"' + dis + '>' + opts + '</select></div>' +
          '<label class="small"><input type="checkbox" class="station-raw-check" data-station="' + esc(st) + '" id="rawCheck_' + esc(st) + '"' + (hasRaw ? ' checked' : '') + dis + '> ＋ 附加站前專屬零件（選填，如螺絲料盒；零件進入不受 WIP 上限限制）</label>' +
          '<div class="raw-box" id="rawBox_' + esc(st) + '"' + (hasRaw ? '' : ' hidden') + '>名稱：' +
          '<input type="text" class="station-raw-name" data-station="' + esc(st) + '" value="' + esc(rawName) + '"' + ro + '>備料：' +
          '<input type="number" class="station-raw-init" data-station="' + esc(st) + '" value="' + esc(rawInit) + '" min="0"' + ro + '>顆</div>';
      }
      card.innerHTML =
        '<div class="part-row"><span class="st-name">' + esc(st) + '</span>' +
        '<input type="text" class="station-part-input" data-station="' + esc(st) + '" value="' + esc(partVal) + '" placeholder="完工料號（例如：asm-001）"' + ro + '></div>' + mat;

      var chk = card.querySelector('.station-raw-check'), box = card.querySelector('.raw-box');
      var nameInp = card.querySelector('.station-raw-name'), initInp = card.querySelector('.station-raw-init');
      var maxSel = card.querySelector('.station-max-wip'), subInp = card.querySelector('.station-sub-init');
      if (maxSel) maxSel.onchange = function () { saveCurrentGroupAndRoundConfigs(activeGroup); };
      if (subInp) subInp.onchange = function () { saveCurrentGroupAndRoundConfigs(activeGroup); };
      if (chk && box) chk.onchange = function () {
        box.hidden = !this.checked;
        if (nameInp) nameInp.value = '';
        if (initInp) initInp.value = '';
      };
      grid.appendChild(card);
    });

    if (isLocked) {
      lockBadge.textContent = activeGroup + ' 已鎖定'; lockBadge.style.color = 'var(--ok)';
      lockBtn.textContent = '解鎖 ' + activeGroup;
      lockHint.textContent = '【' + activeGroup + ' - ' + eff.label + '】料號與物料屬性已鎖定並記憶於此瀏覽器，產生的 QR Code 都會帶入此設定。';
    } else {
      lockBadge.textContent = activeGroup + ' 未鎖定'; lockBadge.style.color = '';
      lockBtn.textContent = '鎖定 ' + activeGroup + ' 設定';
      lockHint.textContent = '提示：輸入【' + activeGroup + ' - ' + eff.label + '】各工站料號與原生零件後點擊鎖定，系統將為此組永久儲存於此瀏覽器。';
    }
    highlightSelectedStation();
  }

  function highlightSelectedStation() {
    var sel = stationSelect.value;
    STATIONS.forEach(function (st) {
      var c = $('partCard_' + st);
      if (c) c.classList.toggle('sel', st === sel);
    });
  }

  /* ---------- 蒐集設定 ---------- */
  function q(sel) { return document.querySelector(sel); }
  function collectCurrentParts() {
    var allData = getAllGroupStationParts();
    var key = getCurrentQrFlowKey(activeGroup);
    var parts = Object.assign({}, allData[activeGroup] || {}, allData[key] || {});
    STATIONS.forEach(function (st) {
      var inp = q('.station-part-input[data-station="' + st + '"]');
      if (inp && inp.value.trim()) parts[st] = inp.value.trim();
    });
    return parts;
  }
  function collectCurrentRawConfigs() {
    var configs = {};
    STATIONS.forEach(function (st) {
      var isRoot = getStationPredecessors(st).length === 0;
      var subInp = q('.station-sub-init[data-station="' + st + '"]');
      var subInit = (!isRoot && subInp && subInp.value !== '') ? Math.max(0, parseInt(subInp.value, 10) || 0) : 0;
      var maxSel = q('.station-max-wip[data-station="' + st + '"]');
      var maxWip = (!isRoot && maxSel && maxSel.value !== '') ? Math.max(0, parseInt(maxSel.value, 10) || 0) : 0;
      var check = $('rawCheck_' + st);
      var nameInp = q('.station-raw-name[data-station="' + st + '"]');
      var initInp = q('.station-raw-init[data-station="' + st + '"]');
      var hasRaw = check ? check.checked : false;
      var initStr = (hasRaw && initInp) ? initInp.value.trim() : '';
      configs[st] = {
        isRoot: isRoot, subInit: isRoot ? 0 : subInit, maxWip: isRoot ? 0 : maxWip, hasRaw: hasRaw,
        rawName: (hasRaw && nameInp) ? nameInp.value.trim() : '',
        rawInit: initStr !== '' ? (parseInt(initStr, 10) || 0) : ''
      };
    });
    return configs;
  }

  /* ---------- 工站 WIP 上限同步到雲端 ---------- */
  async function syncStationWipLimitsToCloud(group, rawConfigs) {
    if (!hasDb()) return;
    try {
      var key = getCurrentQrFlowKey(group);
      if (!key) return;
      if (key !== group) {
        window.IESB.del('station_wip?group_id=eq.' + encodeURIComponent(group) + '&station_id=not.in.(SYSTEM_MODE,GROUP_MODE)').catch(function () {});
      }
      var entries = Object.keys(rawConfigs || {});
      for (var i = 0; i < entries.length; i++) {
        var st = entries[i], cfg = rawConfigs[st];
        if (!cfg || cfg.isRoot) continue;
        var limitSt = st + '_LIMIT';
        var maxVal = Math.max(0, parseInt(cfg.maxWip, 10) || 0);
        var existing = await window.IESB.get('station_wip?group_id=eq.' + encodeURIComponent(key) + '&station_id=eq.' + encodeURIComponent(limitSt) + '&select=id');
        if (Array.isArray(existing) && existing.length) {
          await window.IESB.patch('station_wip?id=eq.' + encodeURIComponent(existing[0].id), { input_wip: maxVal, output_wip: 0, updated_at: new Date().toISOString() });
        } else {
          await window.IESB.post('station_wip', { group_id: key, station_id: limitSt, input_wip: maxVal, output_wip: 0 });
        }
      }
    } catch (e) {}
  }

  async function saveCurrentGroupAndRoundConfigs(group) {
    var eff = getEffectiveQrRound();
    var key = getCurrentQrFlowKey(group);
    var parts = collectCurrentParts(), rawConfigs = collectCurrentRawConfigs();
    var allData = getAllGroupStationParts();
    allData[group] = parts; allData[key] = parts;
    saveAllGroupStationParts(allData);
    var allRaw = getAllGroupRawConfigs();
    allRaw[key] = rawConfigs;
    if (eff.isLive) allRaw[group] = rawConfigs;
    saveAllGroupRawConfigs(allRaw);
    await syncStationWipLimitsToCloud(group, rawConfigs);
  }

  /* ---------- 事件 ---------- */
  groupSelect.addEventListener('change', async function () {
    var old = activeGroup;
    if (!getGroupLocks()[old]) saveCurrentGroupAndRoundConfigs(old);
    lsSet('ie_chair_selected_group', groupSelect.value);
    await syncQrSystemMode();
    await renderCurrentGroup();
  });
  stationSelect.addEventListener('change', highlightSelectedStation);

  lockBtn.addEventListener('click', async function () {
    var locks = getGroupLocks();
    if (locks[activeGroup]) {
      if (confirm('確定要解除鎖定並修改【' + activeGroup + '】的各工站生產料號與物料設定嗎？')) {
        locks[activeGroup] = false; saveGroupLocks(locks); await renderCurrentGroup();
      }
    } else {
      saveCurrentGroupAndRoundConfigs(activeGroup);
      locks[activeGroup] = true; saveGroupLocks(locks);
      await renderCurrentGroup();
    }
  });

  $('copyToAllGroupsBtn').addEventListener('click', async function () {
    var eff = getEffectiveQrRound();
    var curParts = collectCurrentParts(), curRaw = collectCurrentRawConfigs();
    if (confirm('確定要將【' + activeGroup + ' - ' + eff.label + '】的各站料號與原生零件設定複製給其他所有組別 (' + GROUPS[0] + '~' + GROUPS[GROUPS.length - 1] + ') 嗎？\n\n這會將其他組別覆蓋為相同設定，後續仍可隨時個別調整。')) {
      var allData = getAllGroupStationParts(), allRaw = getAllGroupRawConfigs();
      GROUPS.forEach(function (g) {
        var k = getCurrentQrFlowKey(g);
        allData[g] = Object.assign({}, curParts);
        allData[k] = Object.assign({}, curParts);
        allRaw[k] = JSON.parse(JSON.stringify(curRaw));
        if (eff.isLive) allRaw[g] = JSON.parse(JSON.stringify(curRaw));
      });
      saveAllGroupStationParts(allData); saveAllGroupRawConfigs(allRaw);
      alert('已將【' + activeGroup + ' - ' + eff.label + '】的料號與物料設定複製套用至 ' + GROUPS[0] + '~' + GROUPS[GROUPS.length - 1] + ' 全部 ' + GROUPS.length + ' 組。');
      await renderCurrentGroup();
    }
  });

  /* ---------- 計時頁網址（QR 內容） ---------- */
  // 格式：<本站目錄>/timer.html?group=Gxx&station=STxx&round=<1..10|OFFICIAL>[&part=..]
  //       起始工站：&is_root=1；其他：&sub_init=N[&max_wip=N][&has_raw=1[&raw_name=..][&raw_init=N]]
  function buildStationParams(group, st, eff, partNo, rawCfg, isRoot) {
    var p = new URLSearchParams();
    p.set('group', group); p.set('station', st);
    p.set('round', eff.mode === 'OFFICIAL' ? 'OFFICIAL' : String(eff.round));
    if (partNo) p.set('part', partNo);
    var subInit = 0, maxWip = 0, hasRaw = false;
    if (isRoot) p.set('is_root', '1');
    else {
      subInit = rawCfg.subInit !== undefined ? rawCfg.subInit : 0;
      maxWip = rawCfg.maxWip !== undefined ? Math.max(0, parseInt(rawCfg.maxWip, 10) || 0) : 0;
      p.set('sub_init', subInit);
      if (maxWip > 0) p.set('max_wip', maxWip);
      hasRaw = !!(rawCfg.hasRaw || (rawCfg.rawInit && rawCfg.rawInit > 0));
      if (hasRaw) {
        p.set('has_raw', '1');
        if (rawCfg.rawName) p.set('raw_name', rawCfg.rawName);
        if (rawCfg.rawInit !== undefined && rawCfg.rawInit !== null && rawCfg.rawInit !== '') p.set('raw_init', rawCfg.rawInit);
      }
    }
    var u = new URL(FIXED_BASE_URL);
    u.search = p.toString();
    return { url: u.href, subInit: subInit, maxWip: maxWip, hasRaw: hasRaw };
  }

  async function ensureLockedAndGetConfigs(group) {
    var locks = getGroupLocks();
    if (!locks[group]) {
      saveCurrentGroupAndRoundConfigs(group);
      locks[group] = true; saveGroupLocks(locks);
      await renderCurrentGroup();
    }
    var key = getCurrentQrFlowKey(group);
    var allData = getAllGroupStationParts(), allRaw = getAllGroupRawConfigs();
    return { parts: allData[key] || allData[group] || {}, raw: allRaw[key] || allRaw[group] || {} };
  }

  var currentFullUrl = '';
  $('genSingleBtn').addEventListener('click', async function () {
    var group = groupSelect.value, station = stationSelect.value;
    var eff = getEffectiveQrRound();
    var c = await ensureLockedAndGetConfigs(group);
    var partNo = c.parts[station] || '', rawCfg = c.raw[station] || {};
    var isRoot = getStationPredecessors(station).length === 0;
    var r = buildStationParams(group, station, eff, partNo, rawCfg, isRoot);
    currentFullUrl = r.url;

    var tag;
    if (isRoot) tag = '<span class="pill root">起始工站 ｜ 原料無限供應 ∞</span>';
    else tag = '<span class="pill mid">半成品初始備料: ' + esc(r.subInit) + '套 ｜ 半成品WIP上限: ' + (r.maxWip > 0 ? esc(r.maxWip) + '套' : '∞') +
      (r.hasRaw && rawCfg.rawName ? ' ｜ ' + esc(rawCfg.rawName) + ': ' + esc(rawCfg.rawInit || 0) + '顆(不受WIP限)' : '') + '</span>';

    $('batchPrintArea').hidden = true;
    $('singleResult').hidden = false;
    $('qrTitle').innerHTML = esc(group) + ' - ' + esc(station) + ' ' +
      (partNo ? '<span class="small accent">(完工料號: ' + esc(partNo) + ')</span> ' : '') + tag +
      '<div><span id="qrSingleModeNote" class="mode-tag' + (eff.mode === 'OFFICIAL' ? ' official' : '') + '">' + esc(getQrModeTagText()) + '</span></div>';
    $('urlBox').textContent = currentFullUrl;
    $('directLinkBtn').href = currentFullUrl;

    var box = $('qrcode'); box.innerHTML = '';
    if (window.QRCode) new QRCode(box, { text: currentFullUrl, width: 220, height: 220, correctLevel: QRCode.CorrectLevel.M });
    else box.textContent = 'QR 函式庫載入失敗（需連網載入 qrcodejs）';
  });

  $('downloadImgBtn').addEventListener('click', function () {
    var img = q('#qrcode img'), cv = q('#qrcode canvas');
    var href = img && img.src ? img.src : (cv ? cv.toDataURL('image/png') : '');
    if (!href) return;
    var a = document.createElement('a');
    a.href = href; a.download = 'QR_' + groupSelect.value + '_' + stationSelect.value + '.png';
    a.click();
  });

  $('genAllBtn').addEventListener('click', async function () {
    var group = groupSelect.value;
    var eff = getEffectiveQrRound();
    var c = await ensureLockedAndGetConfigs(group);

    $('singleResult').hidden = true;
    var area = $('batchPrintArea'), grid = $('stationGrid');
    area.hidden = false; grid.innerHTML = '';
    $('batchTitle').textContent = group + '【' + eff.label + '】- 全線 ' + STATIONS.length + ' 個上線工站個別料號 QR Code 桌牌';

    STATIONS.forEach(function (st) {
      var partNo = c.parts[st] || '', rawCfg = c.raw[st] || {};
      var isRoot = getStationPredecessors(st).length === 0;
      var r = buildStationParams(group, st, eff, partNo, rawCfg, isRoot);
      var tag = isRoot
        ? '<div class="tag root">起始工站 ｜ 原料無限供應 ∞</div>'
        : '<div class="tag mid">半成品初始備料: ' + esc(r.subInit) + ' 套 ｜ WIP上限: ' + (r.maxWip > 0 ? esc(r.maxWip) + '套' : '∞') +
          (r.hasRaw && rawCfg.rawName ? '<br>＋ ' + esc(rawCfg.rawName) + ': ' + esc(rawCfg.rawInit || 0) + ' 顆 (零件不受WIP限)' : '') + '</div>';
      var card = document.createElement('div');
      card.className = 'station-card';
      card.innerHTML =
        '<h3>' + esc(group) + ' - ' + esc(st) + '</h3>' +
        '<div class="qr-card-mode-tag mode-tag' + (eff.mode === 'OFFICIAL' ? ' official' : '') + '">' + esc(getQrModeTagText()) + '</div>' +
        (partNo ? '<div class="part-line">完工料號：' + esc(partNo) + '</div>' : '<div class="part-none">(未設定料號)</div>') +
        tag + '<div class="mini-qr" id="qr_' + esc(st) + '"></div>';
      grid.appendChild(card);
      if (window.QRCode) new QRCode($('qr_' + st), { text: r.url, width: 140, height: 140, correctLevel: QRCode.CorrectLevel.M });
    });
    area.scrollIntoView({ behavior: 'smooth' });
  });

  $('printBtn').addEventListener('click', function () { window.print(); });

  window.addEventListener('storage', async function (e) {
    if (e.key === 'ie_chair_system_mode' || e.key === 'ie_chair_test_round') { await syncQrSystemMode(); await renderCurrentGroup(); }
    if (e.key === 'ie_chair_group_station_raw' || e.key === 'ie_chair_group_station_parts' || e.key === 'ie_chair_selected_group' || (e.key && e.key.indexOf('ie_chair_flow_backup_') === 0)) {
      await renderCurrentGroup();
    }
  });
  window.addEventListener('focus', async function () { await syncQrSystemMode(); await renderCurrentGroup(); });

  (async function init() {
    updateQrModeBannerUI();
    await syncGroupConfigFromCloud();
    await syncQrSystemMode();
    await renderCurrentGroup();
    if (hasDb()) setInterval(syncQrSystemMode, 3000);
  })();
})();
