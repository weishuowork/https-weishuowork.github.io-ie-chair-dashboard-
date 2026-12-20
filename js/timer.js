/* 工站掃碼計時器（timer.html）
 * 所有資料庫存取一律透過 window.IESB（js/sb.js）；資料庫位置只在 js/config.js 設定。
 * URL 參數：group, station, round(1~10|OFFICIAL), is_root, part, has_raw, raw_name, raw_init, sub_init, max_wip（另：dryrun=1 由 sb.js 攔截寫入）
 */
(function () {
  'use strict';

  var SB = window.IESB;
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function q(v) { return encodeURIComponent(v); }

  var urlParams = new URLSearchParams(window.location.search);
  var groupId = (urlParams.get('group') || 'G01').trim();
  var stationId = (urlParams.get('station') || 'ST01').trim();
  var urlIsRoot = urlParams.get('is_root') === '1' || urlParams.get('is_root') === 'true';

  // 頁面導覽連結
  $('linkHome').href = 'index.html?group=' + q(groupId);
  $('cfgHome').href = 'index.html?group=' + q(groupId);
  $('linkQr').href = 'qrcode.html?group=' + q(groupId);
  $('cfgQr').href = 'qrcode.html?group=' + q(groupId);

  // ---------- 尚未設定資料庫 ----------
  if (!SB || !SB.url()) {
    $('cfgMissing').hidden = false;
    $('app').hidden = true;
    return;
  }

  // ---------- 可調參數 [HOOK] ----------
  var SYNC_INTERVAL_MS = 4500;          // [HOOK] 背景同步間隔（毫秒）
  var BADGE_TICK_MS = 400;              // [HOOK] 狀態徽章/提示音迴圈刷新間隔
  var MATERIAL_CHIME_INTERVAL_MS = 2000;// [HOOK] 到料待命提示音重複間隔
  var OVERTIME_SEC = 300;               // [HOOK] 單件超過幾秒觸發超時警示
  var MIN_DURATION_SEC = 0.1;           // [HOOK] 最短工時下限
  var DEFAULT_START_CD = 3;             // [HOOK] 預設開工防呆秒數（管理員未設定時，1~5）
  var DEFAULT_FINISH_CD = 4;            // [HOOK] 預設完工冷卻秒數（1~5）
  var OFFICIAL_MAX_PIECES = 1;          // [HOOK] 正式實作只允許完成幾件
  var SCAN_DEBOUNCE_MS = 600;           // [HOOK] 同內容掃碼防抖
  var CAMERA_WARMUP_MS = 8000;          // [HOOK] 鏡頭啟動後不做心跳檢測的熱機時間
  var CAMERA_HEARTBEAT_MS = 2500;       // [HOOK] 鏡頭心跳檢測週期
  var HISTORY_FULL_EVERY = 10;          // [HOOK] 每幾次輪詢做一次全量歷史核對
  var WIP_LIMIT_MAX = 99;               // [HOOK] WIP 上限最大值
  var TW_OFFSET_MS = 8 * 60 * 60 * 1000;// [HOOK] 日期/時間欄位使用的時區（台灣 UTC+8）

  // ---------- 料號 / 原生零件 / 初始備料（URL 優先，其次本機快存） ----------
  var partNo = (urlParams.get('part') || '').trim();
  if (!partNo) {
    try {
      var allGroupParts = JSON.parse(localStorage.getItem('ie_chair_group_station_parts') || '{}');
      var groupParts = allGroupParts[groupId] || {};
      var flatParts = JSON.parse(localStorage.getItem('ie_chair_station_parts') || '{}');
      partNo = (groupParts[stationId] || flatParts[stationId] || localStorage.getItem('ie_chair_locked_part_no') || '').trim();
    } catch (e) {}
  }
  $('groupBadge').textContent = groupId;
  $('stationBadge').textContent = stationId;
  var partWrap = $('partNoDisplay').parentNode;
  if (partNo) {
    $('partNoDisplay').textContent = partNo;
    try { localStorage.setItem('ie_chair_locked_part_no', partNo); } catch (e) {}
  } else {
    $('partNoDisplay').textContent = '未指定料號';
    partWrap.classList.add('is-empty');
  }

  function readStRaw() {
    try {
      var all = JSON.parse(localStorage.getItem('ie_chair_group_station_raw') || '{}');
      return (all[groupId] || {})[stationId] || {};
    } catch (e) { return {}; }
  }

  var hasRawPart = urlParams.get('has_raw') === '1' || urlParams.get('has_raw') === 'true';
  var rawPartName = (urlParams.get('raw_name') || '').trim();
  var rawInitCount = parseInt(urlParams.get('raw_init') || '0', 10);
  if (isNaN(rawInitCount)) rawInitCount = 0;

  var subInitCount = parseInt(urlParams.get('sub_init') || '', 10);
  if (isNaN(subInitCount)) {
    var r1 = readStRaw();
    if (r1.subInit !== undefined && r1.subInit !== null) subInitCount = parseInt(r1.subInit, 10);
  }
  if (isNaN(subInitCount) || subInitCount < 0) subInitCount = 0;

  var myStationMaxWip = parseInt(urlParams.get('max_wip') || '', 10);
  if (isNaN(myStationMaxWip)) {
    var r2 = readStRaw();
    if (r2.maxWip !== undefined && r2.maxWip !== null && r2.maxWip !== '') myStationMaxWip = parseInt(r2.maxWip, 10);
  }
  if (isNaN(myStationMaxWip) || myStationMaxWip < 0) myStationMaxWip = 0;

  if (!hasRawPart) {
    try {
      if (!localStorage.getItem('ie_chair_raw_clean_v3')) { // 一次性清除舊版殘留的原生零件旗標
        var allC = JSON.parse(localStorage.getItem('ie_chair_group_station_raw') || '{}');
        Object.keys(allC).forEach(function (g) {
          if (allC[g] && typeof allC[g] === 'object') {
            Object.keys(allC[g]).forEach(function (st) {
              if (allC[g][st] && typeof allC[g][st] === 'object') {
                allC[g][st].hasRaw = false; allC[g][st].rawName = ''; allC[g][st].rawInit = '';
              }
            });
          }
        });
        localStorage.setItem('ie_chair_group_station_raw', JSON.stringify(allC));
        localStorage.setItem('ie_chair_raw_clean_v3', '1');
      }
      var r3 = readStRaw();
      if (r3.hasRaw === true && r3.rawName) {
        hasRawPart = true;
        rawPartName = r3.rawName || '';
        rawInitCount = (r3.rawInit !== undefined && r3.rawInit !== '') ? (parseInt(r3.rawInit, 10) || 0) : 0;
      }
    } catch (e) {}
  }
  if (hasRawPart) {
    $('customPartBadge').hidden = false;
    $('customPartText').textContent = (rawPartName || '站前可用物料') + ' (初始備料: ' + rawInitCount + ' 件)';
  }

  // ---------- 場次 / 冷卻 / 狀態 ----------
  var urlRoundParam = (urlParams.get('round') || '').trim().toUpperCase();
  var currentSystemMode = urlRoundParam === 'OFFICIAL' ? 'OFFICIAL' : 'TEST';
  var currentTestRound = (/^\d+$/.test(urlRoundParam) ? parseInt(urlRoundParam, 10)
    : parseInt(localStorage.getItem('ie_chair_test_round_' + groupId) || localStorage.getItem('ie_chair_test_round') || '1', 10)) || 1;
  var currentCooldownSec = parseInt(localStorage.getItem('ie_chair_cooldown_sec') || String(DEFAULT_START_CD), 10) || DEFAULT_START_CD;
  var currentFinishCooldownSec = parseInt(localStorage.getItem('ie_chair_finish_cooldown_sec') || String(DEFAULT_FINISH_CD), 10) || DEFAULT_FINISH_CD;
  var currentMaxWip = 0;
  var effectiveOutMaxWip = 0;
  var blockedDownstreamSt = '';
  var currentOutBuffer = 0;
  var isWipBlocked = false;
  var prevWipBlocked = false;
  var prevKitCount = null;
  var pendingMaterialChime = false;
  var lastMaterialChimeTime = 0;
  var rootWaitingNextChime = false;
  var overtimeAlertPlayed = false;
  var downstreamInitWipOffset = 0;

  var isRootStation = false;
  var feederStations = [];
  var nextStationId = null;
  var successorStations = [];
  var flowData = [];

  var manualBufferWip = 0;
  var currentOutWip = 0;
  var wipRecordId = null;
  var rawPartStock = 10;
  var rawWipRecordId = null;

  var feederDetails = [];
  var kitCount = 0;
  var totalSubassembly = 0;
  var snapWipBeforeStart = 0;

  var isWorking = false;
  var pendingCloudModeUpdate = null; // 計時中雲端場次變動：暫存，待本件完工後才套用
  var startTime = null;
  var timerInterval = null;
  var isTimerReadyForChime = false;

  var scanLockoutUntil = 0;
  var scanCooldownUntil = 0;
  var lastDecodedText = '';
  var lastDecodedTime = 0;
  var html5QrCodeScanner = null;
  var isScannerRunning = false;
  var isRestartingScanner = false;
  var scannerWasActiveBeforeHidden = false;
  var screenWakeLock = null;
  var lastCameraStartAt = 0;
  var cameraDeadStreak = 0;
  var isFinishingWork = false;
  var syncBusy = false;

  // ---------- SYSTEM_MODE / GROUP_MODE 解碼 ----------
  // input_wip：1=正式、101~110=第 1~10 次測試；output_wip：開工防呆*100 + 完工冷卻
  function decodeSystemModeInput(val) {
    var n = parseInt(val, 10) || 0;
    if (n === 1) return { mode: 'OFFICIAL', round: currentTestRound };
    if (n >= 101 && n <= 110) return { mode: 'TEST', round: n - 100 };
    return { mode: 'TEST', round: 1 };
  }
  function decodeSystemCooldownOutput(val) {
    var n = parseInt(val, 10) || 304;
    var rem = n % 10000;
    if (rem >= 100) {
      return { startCd: Math.min(5, Math.max(1, Math.floor(rem / 100))), finishCd: Math.min(5, Math.max(1, rem % 100)), maxWip: 0 };
    }
    return { startCd: Math.min(5, Math.max(1, rem || DEFAULT_START_CD)), finishCd: currentFinishCooldownSec || DEFAULT_FINISH_CD, maxWip: 0 };
  }
  function isTestProductId(pid) { return (pid || '').trim().toUpperCase().indexOf('TEST') === 0; }
  function getTestRoundFromProductId(pid) {
    var s = (pid || '').trim().toUpperCase();
    var m = s.match(/^TEST(\d+)-/);
    if (m) return parseInt(m[1], 10);
    if (s.indexOf('TEST-') === 0) return 1;
    return null;
  }
  function getCurrentFlowKey() {
    if (currentSystemMode === 'OFFICIAL') return groupId + '-OFFICIAL';
    var r = Math.min(10, Math.max(1, parseInt(currentTestRound, 10) || 1));
    return groupId + '-T' + r;
  }
  // 序號 = 本站第 k 件 + 下游各站初始半成品備料總和（對齊全線成品編號）；測試場次加 TEST{r}- 前綴
  function getCurProductCode() {
    var offset = Math.max(0, parseInt(downstreamInitWipOffset, 10) || 0);
    var seq = String(currentOutWip + 1 + offset).padStart(2, '0');
    return currentSystemMode === 'TEST' ? 'TEST' + currentTestRound + '-P' + seq : 'P' + seq;
  }
  function isMixedStation() { return hasRawPart && !isRootStation && feederStations.length > 0; }
  function isOfficialDone() { return currentSystemMode === 'OFFICIAL' && currentOutWip >= OFFICIAL_MAX_PIECES; }

  // ---------- UI 小工具 ----------
  function showMsg(text, color) {
    var el = $('msg');
    el.textContent = text;
    el.style.color = color || '';
  }
  var bannerTimer = null;
  function showScanBanner(msg, type, duration) {
    var banner = $('scanTipBanner');
    if (duration === undefined) duration = 3000;
    banner.hidden = false;
    banner.textContent = msg;
    banner.className = 'scan-tip-banner' + (type === 'success' ? ' is-success' : (type === 'warn' || type === 'error') ? ' is-warn' : '');
    if (bannerTimer) clearTimeout(bannerTimer);
    if (duration > 0) bannerTimer = setTimeout(function () { banner.hidden = true; }, duration);
  }
  function setMainBtn(text, cls, disabled) {
    var btn = $('mainActionBtn');
    btn.textContent = text;
    btn.className = 't-main ' + cls;
    btn.disabled = !!disabled;
  }
  function enableStartButton(text) { setMainBtn(text || '📷 請掃描 QR Code 開工', 'is-ready', false); }
  function disableStartButton(text) { setMainBtn(text, 'is-off', true); }

  function updateModeBadgeUI() {
    var mb = $('modeBadge');
    if (currentSystemMode === 'OFFICIAL') {
      mb.textContent = '🔒 🏆 正式實作 (僅管理員可調)';
      mb.classList.add('is-official');
    } else {
      mb.textContent = '🔒 🧪 第 ' + currentTestRound + ' 次測試 (僅管理員可調)';
      mb.classList.remove('is-official');
    }
    updateAudioButtonLabel();
  }
  function updateCooldownBadgeUI() {
    $('cooldownBadge').textContent = currentCooldownSec;
    $('finishCooldownBadge').textContent = currentFinishCooldownSec;
    var effectiveMyInLimit = isRootStation ? 0 : (myStationMaxWip > 0 ? myStationMaxWip : currentMaxWip);
    if (isRootStation) {
      $('maxWipBadge').textContent = effectiveOutMaxWip > 0 ? '下游' + effectiveOutMaxWip + '件' : '∞';
    } else {
      $('maxWipBadge').textContent = effectiveMyInLimit > 0 ? effectiveMyInLimit + '套' : '∞';
    }
    var sel = $('myStationMaxWipSelect');
    if (sel && document.activeElement !== sel) sel.value = String(effectiveMyInLimit);
  }

  // ---------- station_wip 寫入（同時寫入場次代號如 G01-T1 與基準組別 G01） ----------
  async function upsertWip(stId, inVal, outVal) {
    var fk = getCurrentFlowKey();
    if (!fk) return;
    var targetKeys = (groupId && fk !== groupId) ? [fk, groupId] : [fk];
    for (var i = 0; i < targetKeys.length; i++) {
      var tk = targetKeys[i];
      try {
        var existing = await SB.get('station_wip?group_id=eq.' + q(tk) + '&station_id=eq.' + q(stId) + '&select=id');
        if (Array.isArray(existing) && existing.length > 0) {
          await SB.patch('station_wip?id=eq.' + existing[0].id, { input_wip: inVal, output_wip: outVal, updated_at: new Date().toISOString() });
        } else {
          await SB.post('station_wip', { group_id: tk, station_id: stId, input_wip: inVal, output_wip: outVal });
        }
      } catch (e) { console.warn('station_wip 寫入失敗', tk, stId, e); }
    }
  }

  // 各站自行決定「本站半成品 WIP 上限」
  async function updateMyStationMaxWip(val) {
    if (isRootStation) return;
    var parsed = Math.min(WIP_LIMIT_MAX, Math.max(0, parseInt(val, 10) || 0));
    myStationMaxWip = parsed;
    try {
      var allRaw = JSON.parse(localStorage.getItem('ie_chair_group_station_raw') || '{}');
      [groupId, getCurrentFlowKey()].forEach(function (k) {
        if (!k) return;
        if (!allRaw[k]) allRaw[k] = {};
        if (!allRaw[k][stationId]) allRaw[k][stationId] = {};
        allRaw[k][stationId].maxWip = parsed;
      });
      localStorage.setItem('ie_chair_group_station_raw', JSON.stringify(allRaw));
    } catch (e) {}
    await upsertWip(stationId + '_LIMIT', parsed, 0);
    updateCooldownBadgeUI();
    await computeKitting();
    var label = parsed > 0 ? parsed + ' 套/件' : '無限制 (∞)';
    showScanBanner('✓ 已將【' + stationId + '】站前半成品 WIP 上限設定為：' + label + '（僅限制半成品，零件進入不受限）', 'success', 3000);
  }

  // ---------- 初始化 ----------
  async function readGroupMode() {
    var rows = await SB.get('station_wip?or=(and(group_id.eq.' + q(groupId) + ',station_id.eq.GROUP_MODE),station_id.eq.SYSTEM_MODE)&select=group_id,station_id,input_wip,output_wip');
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return rows.find(function (r) { return r.group_id === groupId && r.station_id === 'GROUP_MODE'; }) ||
           rows.find(function (r) { return r.station_id === 'SYSTEM_MODE'; }) || null;
  }

  async function init() {
    showMsg('同步全產線物料關係與歷史資料...', '#64748b');
    try {
      try {
        var targetRow = await readGroupMode(); // 優先本組 GROUP_MODE，無則回退 SYSTEM_MODE
        if (targetRow) {
          var dm = decodeSystemModeInput(targetRow.input_wip);
          currentSystemMode = dm.mode;
          currentTestRound = dm.round;
          var dc = decodeSystemCooldownOutput(targetRow.output_wip);
          currentCooldownSec = dc.startCd;
          currentFinishCooldownSec = dc.finishCd;
          currentMaxWip = dc.maxWip;
        }
      } catch (e) {}

      updateModeBadgeUI();
      updateCooldownBadgeUI();
      await updateFlowInfo();
      await fetchWipData();
      await autoSyncLive();
      await computeKitting();
      isTimerReadyForChime = true;
      updateAudioButtonLabel();
      showMsg('就緒，請將鏡頭對準本站桌牌開工', '#10b981');

      setTimeout(function () { restartCameraScanner(true); }, 400); // 自動啟動常駐相機
      setInterval(autoSyncLive, SYNC_INTERVAL_MS);
      setInterval(updateScannerBadge, BADGE_TICK_MS);
    } catch (err) {
      showMsg('初始化失敗：' + err.message, '#ef4444');
    }
  }

  // 工站拓撲（各場次獨立；找不到時依序繼承前幾次測試、再回退基準組別；雲端無回應時用本機備份）
  async function updateFlowInfo() {
    var fetchedFlow = [];
    var flowKey = getCurrentFlowKey();
    var candidateKeys = [flowKey];
    if (currentSystemMode === 'TEST' && currentTestRound > 1) {
      for (var r = currentTestRound - 1; r >= 1; r--) candidateKeys.push(groupId + '-T' + r);
    } else if (currentSystemMode === 'OFFICIAL') {
      for (var r2 = currentTestRound; r2 >= 1; r2--) candidateKeys.push(groupId + '-T' + r2);
    }
    if (candidateKeys.indexOf(groupId) < 0) candidateKeys.push(groupId);

    try {
      var fetched = await SB.get('station_flow?or=(group_id.eq.' + q(groupId) + ',group_id.like.' + q(groupId) + '-*)&select=*');
      if (Array.isArray(fetched) && fetched.length > 0) {
        var byKey = {};
        fetched.forEach(function (row) {
          var k = (row.group_id || '').trim();
          if (!k) return;
          (byKey[k] = byKey[k] || []).push(row);
        });
        for (var i = 0; i < candidateKeys.length; i++) {
          var k2 = candidateKeys[i];
          if (byKey[k2] && byKey[k2].length > 0) {
            fetchedFlow = byKey[k2];
            try { localStorage.setItem('ie_chair_flow_backup_' + k2, JSON.stringify(byKey[k2])); } catch (e) {}
            break;
          }
        }
      }
    } catch (e) {}

    if (!Array.isArray(fetchedFlow) || fetchedFlow.length === 0) {
      fetchedFlow = [];
      for (var j = 0; j < candidateKeys.length; j++) {
        try {
          var raw = localStorage.getItem('ie_chair_flow_backup_' + candidateKeys[j]);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) { fetchedFlow = parsed; break; }
          }
        } catch (e) {}
      }
    }
    flowData = fetchedFlow;

    function sid(f) { return (f.station_id || '').trim(); }
    function nid(f) { return (f.next_station_id || '').trim(); }
    feederStations = flowData.filter(function (f) { return nid(f) === stationId; }).map(sid);
    var myFlow = flowData.find(function (f) { return sid(f) === stationId; });
    nextStationId = myFlow && myFlow.next_station_id ? myFlow.next_station_id.trim() : null;
    successorStations = flowData.filter(function (f) { return sid(f) === stationId; }).map(nid).filter(Boolean);

    // 防呆：URL 明確帶 sub_init（非起始站參數）時，絕不誤判為起始站
    var explicitNonRoot = urlParams.has('sub_init') && !urlIsRoot;
    var feederTextEl = $('feederStationListText');
    var nextTextEl = $('nextStationText');
    var bar = $('stationWipLimitBar');

    if (feederStations.length === 0 && !explicitNonRoot) {
      isRootStation = true;
      feederTextEl.textContent = '🟢 起點第一站（無前置工站，原料直接投入）';
      feederTextEl.className = 't-green';
      $('feederStatusCard').hidden = true;
      if (!hasRawPart) $('inSubtitle').textContent = '現場零件庫存';
      bar.classList.add('is-root');
      $('stationWipLimitLeft').innerHTML = '<span class="t-limit-label">🟢 起始工站（原料/零件直接進入）</span>';
      $('stationWipLimitNote').textContent = '💡 WIP 上限僅適用於「前一站是半成品進入」之工站，零件/原料進入不受限';
    } else {
      isRootStation = false;
      feederTextEl.textContent = feederStations.length > 0 ? feederStations.join(' + ') + ' (共 ' + feederStations.length + ' 站)' : '前置工站';
      feederTextEl.className = 't-blue';
      $('feederStatusCard').hidden = false;
      if (!hasRawPart) $('inSubtitle').textContent = '可齊套組裝數';
    }
    if (nextStationId) {
      nextTextEl.textContent = '➡️ ' + nextStationId;
      nextTextEl.className = 't-green';
    } else {
      nextTextEl.textContent = '🏁 產線終點（組裝完成）';
      nextTextEl.className = '';
      nextTextEl.style.color = 'var(--purple)';
    }
  }

  // 讀取本站 station_wip（不存在則建立；混合站另有 _RAW；非起始站另讀 _LIMIT）
  async function fetchWipData() {
    var fk = getCurrentFlowKey();
    var data = await SB.get('station_wip?group_id=eq.' + q(fk) + '&station_id=eq.' + q(stationId) + '&select=*');
    if (Array.isArray(data) && data.length > 0) {
      wipRecordId = data[0].id;
      manualBufferWip = data[0].input_wip || 0;
      currentOutWip = data[0].output_wip || 0;
      if (!isRootStation && manualBufferWip === 0 && currentOutWip === 0 && subInitCount > 0) {
        manualBufferWip = subInitCount;
        await SB.patch('station_wip?id=eq.' + wipRecordId, { input_wip: subInitCount, updated_at: new Date().toISOString() });
      }
    } else {
      var initialInput = isRootStation ? 0 : subInitCount;
      var created = await SB.post('station_wip', { group_id: fk, station_id: stationId, input_wip: initialInput, output_wip: 0 }, { prefer: 'return=representation' });
      wipRecordId = Array.isArray(created) && created[0] ? created[0].id : null;
      manualBufferWip = initialInput;
      currentOutWip = 0;
    }

    if (isMixedStation()) {
      var rawStId = stationId + '_RAW';
      var rawData = await SB.get('station_wip?group_id=eq.' + q(fk) + '&station_id=eq.' + q(rawStId) + '&select=*');
      if (Array.isArray(rawData) && rawData.length > 0) {
        rawWipRecordId = rawData[0].id;
        rawPartStock = (rawData[0].input_wip !== null && rawData[0].input_wip !== undefined) ? rawData[0].input_wip : rawInitCount;
      } else {
        var createdRaw = await SB.post('station_wip', { group_id: fk, station_id: rawStId, input_wip: rawInitCount, output_wip: 0 }, { prefer: 'return=representation' });
        rawWipRecordId = Array.isArray(createdRaw) && createdRaw[0] ? createdRaw[0].id : null;
        rawPartStock = rawInitCount;
      }
    }

    if (!isRootStation) {
      try {
        var limitStId = stationId + '_LIMIT';
        var limData = await SB.get('station_wip?group_id=eq.' + q(fk) + '&station_id=eq.' + q(limitStId) + '&select=*');
        if (Array.isArray(limData) && limData.length > 0) {
          myStationMaxWip = Math.max(0, parseInt(limData[0].input_wip, 10) || 0);
        } else if (myStationMaxWip > 0) {
          await upsertWip(limitStId, myStationMaxWip, 0);
        }
        updateCooldownBadgeUI();
      } catch (e) {}
    }
  }

  // ---------- 核心：齊套約束 + 下游 WIP 上限阻塞 ----------
  async function computeKitting() {
    var fk = getCurrentFlowKey();
    var allWipsJson = await SB.get('station_wip?group_id=eq.' + q(fk) + '&select=*');
    var allWips = Array.isArray(allWipsJson) ? allWipsJson : [];
    var wipMap = {};
    allWips.forEach(function (w) {
      var k = (w.station_id || '').trim();
      if (!wipMap[k]) {
        wipMap[k] = Object.assign({}, w, { input_wip: w.input_wip || 0, output_wip: w.output_wip || 0 });
      } else {
        wipMap[k].input_wip = Math.max(wipMap[k].input_wip || 0, w.input_wip || 0);
        wipMap[k].output_wip = Math.max(wipMap[k].output_wip || 0, w.output_wip || 0);
      }
    });

    if (wipMap[stationId]) {
      manualBufferWip = wipMap[stationId].input_wip || 0;
      currentOutWip = wipMap[stationId].output_wip || 0;
    }
    if (!isRootStation && wipMap[stationId + '_LIMIT'] !== undefined) {
      myStationMaxWip = Math.max(0, parseInt(wipMap[stationId + '_LIMIT'].input_wip, 10) || 0);
    }

    function localCfg(st) {
      try {
        var allRaw = JSON.parse(localStorage.getItem('ie_chair_group_station_raw') || '{}');
        return (allRaw[getCurrentFlowKey()] && allRaw[getCurrentFlowKey()][st]) || (allRaw[groupId] && allRaw[groupId][st]) || null;
      } catch (e) { return null; }
    }
    // 下游站 st 的「站前半成品 WIP 上限」：雲端 _LIMIT > 本機設定 > 全域預設
    function getStationSemiFinishedMaxWip(st) {
      if (wipMap[st + '_LIMIT'] !== undefined) return Math.max(0, parseInt(wipMap[st + '_LIMIT'].input_wip, 10) || 0);
      var cfg = localCfg(st);
      if (cfg && cfg.maxWip !== undefined && cfg.maxWip !== null && cfg.maxWip !== '') return Math.max(0, parseInt(cfg.maxWip, 10) || 0);
      return currentMaxWip;
    }
    // 下游站 st 的「初始半成品備料套數」：雲端 input_wip 與本機 subInit 取大
    function getStationInitialSemiFinishedSets(st) {
      var cloudInit = 0;
      if (wipMap[st] && wipMap[st].input_wip !== undefined) cloudInit = Math.max(0, parseInt(wipMap[st].input_wip, 10) || 0);
      var localInit = 0;
      var cfg = localCfg(st);
      if (cfg && cfg.subInit !== undefined && cfg.subInit !== null && cfg.subInit !== '') localInit = Math.max(0, parseInt(cfg.subInit, 10) || 0);
      return Math.max(cloudInit, localInit);
    }

    // 本站下游所有工站初始半成品備料總和（BFS）→ downstreamInitWipOffset
    (function () {
      var flowArr = Array.isArray(flowData) ? flowData : [];
      var visited = new Set([stationId]);
      var queue = [];
      if (flowArr.length > 0) {
        flowArr.forEach(function (f) {
          var a = (f.station_id || '').trim(), b = (f.next_station_id || '').trim();
          if (a === stationId && b && !visited.has(b)) { visited.add(b); queue.push(b); }
        });
        while (queue.length > 0) {
          var cur = queue.shift();
          flowArr.forEach(function (f) {
            var a = (f.station_id || '').trim(), b = (f.next_station_id || '').trim();
            if (a === cur && b && !visited.has(b)) { visited.add(b); queue.push(b); }
          });
        }
      } else if (nextStationId) {
        visited.add(nextStationId);
      }
      var total = 0;
      visited.forEach(function (st) { if (st !== stationId) total += getStationInitialSemiFinishedSets(st); });
      downstreamInitWipOffset = total;
    })();

    // 站後待領量與滿載阻塞
    var hasDownstream = (successorStations && successorStations.length > 0) || Boolean(nextStationId);
    if (!hasDownstream) {
      currentOutBuffer = currentOutWip;
      effectiveOutMaxWip = 0;
      blockedDownstreamSt = '';
      isWipBlocked = false;
    } else {
      var succList = (successorStations && successorStations.length > 0) ? successorStations : [nextStationId];
      var maxBuf = 0, chosenLimit = 0, blockedSt = '', blockedBuf = 0, blockedLim = 0;
      succList.forEach(function (s) {
        var sWip = wipMap[s] || { input_wip: 0, output_wip: 0 };
        var sFeederConsumed = Math.max(0, (sWip.output_wip || 0) - (sWip.input_wip || 0));
        var sRemManual = Math.max(0, (sWip.input_wip || 0) - (sWip.output_wip || 0));
        // 下游 s 站前半成品總數 = 本站已產出但 s 尚未消耗 + s 站前剩餘手動/初始半成品
        var sBuf = Math.max(0, currentOutWip - sFeederConsumed) + sRemManual;
        var sLimit = getStationSemiFinishedMaxWip(s);
        if (sBuf >= maxBuf) { maxBuf = sBuf; chosenLimit = sLimit; }
        else if (chosenLimit === 0 && sLimit > 0) { chosenLimit = sLimit; }
        if (sLimit > 0 && sBuf >= sLimit && !blockedSt) { blockedSt = s; blockedBuf = sBuf; blockedLim = sLimit; }
      });
      if (blockedSt) {
        isWipBlocked = true; blockedDownstreamSt = blockedSt; currentOutBuffer = blockedBuf; effectiveOutMaxWip = blockedLim;
      } else {
        isWipBlocked = false; blockedDownstreamSt = succList[0] || ''; currentOutBuffer = maxBuf; effectiveOutMaxWip = chosenLimit;
      }
    }
    updateCooldownBadgeUI();

    var justUnblocked = (prevWipBlocked === true && !isWipBlocked);
    prevWipBlocked = isWipBlocked;

    // 起始站：原料無限供應
    if (isRootStation || feederStations.length === 0) {
      kitCount = 9999;
      totalSubassembly = 9999;
      var now = Date.now();
      var inFinishCooldown = (now < scanCooldownUntil);
      var becameReady = ((prevKitCount === null || prevKitCount === 0) || justUnblocked) && !isWorking && !inFinishCooldown && !isWipBlocked;
      prevKitCount = kitCount;

      if (isWipBlocked || isWorking) {
        stopAllMaterialChimes();
      } else if (!isWorking && !inFinishCooldown) {
        if (becameReady || rootWaitingNextChime) {
          rootWaitingNextChime = false;
          alertMaterialReady();
          var nextPieceNo = currentOutWip + 1;
          showScanBanner(justUnblocked
            ? '🔔 下游【' + (blockedDownstreamSt || '後站') + '】已消化半成品（待領 ' + currentOutBuffer + '/' + (effectiveOutMaxWip || '∞') + ' 件），阻塞已解除！請掃描 QR Code 開始第 ' + nextPieceNo + ' 件！'
            : '🔔 起始工站第 ' + nextPieceNo + ' 件原料已就緒！請掃描 QR Code 開始作業！', 'success', 4000);
        } else if (pendingMaterialChime || (now - lastMaterialChimeTime) >= MATERIAL_CHIME_INTERVAL_MS) {
          alertMaterialReady();
        }
      }
      refreshUiNumbers();
      return;
    }

    // 下游站：前站累計產出 − 本站實領消耗（手動/初始備料先用，不雙重扣減）
    var totalProducedOrWorking = currentOutWip + (isWorking ? 1 : 0);
    var remainingManualBuffer = Math.max(0, manualBufferWip - totalProducedOrWorking);
    var feederConsumed = Math.max(0, totalProducedOrWorking - manualBufferWip);

    feederDetails = [];
    var minFeederAvail = 999999;
    feederStations.forEach(function (fSt) {
      var fWip = wipMap[fSt] || { output_wip: 0 };
      var avail = Math.max(0, (fWip.output_wip || 0) - feederConsumed);
      feederDetails.push({ station: fSt, avail: avail, ok: avail > 0 });
      if (avail < minFeederAvail) minFeederAvail = avail;
    });
    var feederKit = feederStations.length > 0 ? (minFeederAvail === 999999 ? 0 : minFeederAvail) : 0;
    totalSubassembly = feederKit + remainingManualBuffer;

    if (isMixedStation()) kitCount = Math.min(totalSubassembly, rawPartStock); // 混合站：組件與原生零件皆需有
    else if (hasRawPart && isRootStation) kitCount = manualBufferWip;
    else kitCount = totalSubassembly;

    var materialArrived = ((prevKitCount === null && kitCount > 0) || (prevKitCount !== null && kitCount > prevKitCount) || (justUnblocked && kitCount > 0));
    prevKitCount = kitCount;

    if (!isWorking && kitCount > 0 && !isWipBlocked) {
      if (materialArrived) {
        alertMaterialReady();
        showScanBanner(justUnblocked
          ? '🔔 下游【' + (blockedDownstreamSt || '後站') + '】已消化半成品（待領 ' + currentOutBuffer + '/' + (effectiveOutMaxWip || '∞') + ' 件），請掃描 QR Code 繼續作業！'
          : '🔔 前站物料已送達（目前可開工：' + kitCount + ' 套）！請掃描 QR Code 開始作業！', 'success', 4000);
      } else if (pendingMaterialChime || (Date.now() - lastMaterialChimeTime) >= MATERIAL_CHIME_INTERVAL_MS) {
        alertMaterialReady();
      }
    } else if (isWorking || kitCount <= 0 || isWipBlocked) {
      stopAllMaterialChimes();
    }
    refreshUiNumbers();
  }

  // ---------- 介面數字與主按鈕 ----------
  var lastFeederChipsSig = '';
  function refreshUiNumbers() {
    var mixed = isMixedStation();
    if (mixed) {
      $('normalWipGrid').hidden = true;
      $('mixedWipGrid').hidden = false;
      $('wipSubText').textContent = manualBufferWip;
      $('wipRawText').textContent = rawPartStock;
      $('wipOutTextMixed').textContent = currentOutWip;
      $('mixedKitCountText').textContent = kitCount;
      $('mixedKitFormulaText').textContent = 'min(組件 ' + totalSubassembly + '套, 零件 ' + rawPartStock + '顆)';
      var rName = rawPartName || '站前可用物料';
      $('mixedRawTitle').textContent = '📦 站前可用物料';
      $('mixedRawSubtitle').textContent = rName + ' 料盒庫存 (顆)';
      $('manualHintText').textContent = '💡 提示：本站需組裝【前置組件】＋【' + rName + '】。可點擊 [+] [-] 分別調整半成品備料與零件庫存。每次完工兩者皆自動扣減 1 件。';
    } else {
      $('normalWipGrid').hidden = false;
      $('mixedWipGrid').hidden = true;
      if (isRootStation) {
        $('inTitle').textContent = '📥 站前原料';
        $('inSubtitle').textContent = '原料/零件進入 (無WIP上限)';
        $('wipInText').innerHTML = '<span class="t-inf">無限 ∞</span>';
      } else {
        var effInLim = myStationMaxWip > 0 ? myStationMaxWip : currentMaxWip;
        $('inTitle').textContent = '📥 站前可用量 (半成品)';
        $('inSubtitle').textContent = effInLim > 0 ? '半成品上限：' + effInLim + ' 套' : '可齊套組裝數 (無上限)';
        $('wipInText').textContent = kitCount;
      }
      $('wipOutText').textContent = currentOutWip;
    }
    $('cycleTotalBadge').textContent = '累計完成：' + currentOutWip + ' 件';

    var outBufEl = $('outBufferStatusText');
    var outBufMixedEl = $('outBufferStatusTextMixed');
    var hasDownstream = (successorStations && successorStations.length > 0) || Boolean(nextStationId);
    var downStName = blockedDownstreamSt || nextStationId || '下游站';
    function setOut(a, b, color) {
      outBufEl.textContent = a; outBufEl.style.color = color;
      outBufMixedEl.textContent = b; outBufMixedEl.style.color = color;
    }
    if (!hasDownstream) {
      setOut('🏁 終點站總成品：' + currentOutWip + ' 件', '🏁 成品: ' + currentOutWip, '#7c3aed');
    } else if (effectiveOutMaxWip > 0) {
      if (isWipBlocked) {
        setOut('🛑 送往 ' + downStName + ' 待領：' + currentOutBuffer + ' / ' + downStName + '上限 ' + effectiveOutMaxWip + ' 件 (已滿阻塞)',
          '🛑 ' + downStName + '待領: ' + currentOutBuffer + '/' + effectiveOutMaxWip + ' (已滿)', '#dc2626');
      } else {
        setOut('📦 送往 ' + downStName + ' 待領：' + currentOutBuffer + ' / ' + downStName + '上限 ' + effectiveOutMaxWip + ' 件',
          '📦 ' + downStName + '待領: ' + currentOutBuffer + '/' + effectiveOutMaxWip, '#059669');
      }
    } else {
      setOut('📦 送往 ' + downStName + ' 待領：' + currentOutBuffer + ' 件 (' + downStName + '無WIP上限)',
        '📦 待領: ' + currentOutBuffer + ' (∞)', '#059669');
    }

    // 前置站庫存晶片（簽章比對，無變動不重建 DOM）
    if (!isRootStation && feederStations.length > 0) {
      var container = $('feederChips');
      var sig = feederDetails.map(function (d) { return d.station + ':' + d.avail + ':' + (d.ok ? 1 : 0); }).join('|');
      if (container && lastFeederChipsSig !== sig) {
        lastFeederChipsSig = sig;
        container.innerHTML = '';
        feederDetails.forEach(function (d) {
          var chip = document.createElement('span');
          chip.className = 'feeder-chip ' + (d.ok ? 'chip-ok' : 'chip-empty');
          chip.textContent = d.station + ' 半成品: ' + d.avail + '件 ' + (d.ok ? '✓' : '×');
          container.appendChild(chip);
        });
      }
      var badge = $('kitSummaryBadge');
      if (kitCount > 0) { badge.textContent = '可開工組裝：' + kitCount + ' 套'; badge.style.color = '#16a34a'; }
      else { badge.textContent = '⚠️ 缺料 (可組裝 0 套)'; badge.style.color = '#dc2626'; }
    }

    if (isWorking) {
      setMainBtn('■ 完成作業 (' + getCurProductCode() + ')', 'is-finish', false);
      return;
    }
    if (isOfficialDone()) {
      disableStartButton('🏆 正式實作已完成 ' + OFFICIAL_MAX_PIECES + ' 件 (成績已鎖定)');
      showMsg('🏆 本組正式實作評分數據已完整記錄！若需再次練習，請通知管理員切換至測試模式。', '#b45309');
      return;
    }
    if (isWipBlocked) {
      var downLabel = blockedDownstreamSt || ((successorStations && successorStations.length > 0) ? successorStations.join('/') : (nextStationId || '下游工站'));
      disableStartButton('🛑 下游【' + downLabel + '】半成品已滿 (' + currentOutBuffer + '/' + effectiveOutMaxWip + ' 件) - 請待消化');
      showMsg('🛑 下游【' + downLabel + '】的半成品 WIP 已達該站設定上限 (' + currentOutBuffer + '/' + effectiveOutMaxWip + ' 件)！過滿不可再開工投入，請等待【' + downLabel + '】完成消化後自動解鎖！', '#9333ea');
      return;
    }
    if (isRootStation) {
      if (Date.now() < scanCooldownUntil) {
        var remain = Math.max(0.1, (scanCooldownUntil - Date.now()) / 1000).toFixed(1);
        disableStartButton('⏳ 準備下一件原料中 (' + remain + 's)...');
        showMsg('⏳ 上一件已完工，間隔 ' + currentFinishCooldownSec + ' 秒後將自動發出下一件開工提示音...', '#059669');
      } else {
        enableStartButton('📷 請掃描 QR Code 開工');
        showMsg('🟢 起始工站第 ' + (currentOutWip + 1) + ' 件原料已就緒，請對準 QR Code 掃描開工！', '#10b981');
      }
      return;
    }
    if (kitCount <= 0) {
      var missing = feederDetails.filter(function (d) { return !d.ok; }).map(function (d) { return d.station; });
      var reason = missing.length > 0 ? '缺料工站：[' + missing.join(', ') + ']' : '前置半成品未送達';
      disableStartButton('⛔ 站前缺半成品組件 (0 套)');
      showMsg('⚠️ ' + reason + '，請等待前置工站完工送達或手動增加備料！', '#dc2626');
    } else {
      enableStartButton('📷 請掃描 QR Code 開工');
      showMsg('✓ 物料齊全（可齊套 ' + kitCount + ' 組），請對準 QR Code 掃描開工！', '#10b981');
    }
  }

  // ---------- 手動調整備料 ----------
  async function updateWipDb(newIn, newOut) {
    if (newIn < 0) newIn = 0;
    if (newOut < 0) newOut = 0;
    manualBufferWip = newIn;
    currentOutWip = newOut;
    await upsertWip(stationId, manualBufferWip, currentOutWip);
    await computeKitting();
  }
  async function updateRawDb(newRaw) {
    if (newRaw < 0) newRaw = 0;
    rawPartStock = newRaw;
    await upsertWip(stationId + '_RAW', rawPartStock, 0);
    await computeKitting();
  }

  $('btnPlusIn').addEventListener('click', function () {
    if (!isRootStation) { // WIP 上限僅適用於前站半成品進入；起始站不受限
      var effMyLimit = myStationMaxWip > 0 ? myStationMaxWip : currentMaxWip;
      var curSub = totalSubassembly || kitCount;
      if (effMyLimit > 0 && curSub >= effMyLimit) {
        playAudioFeedback('WARNING');
        var tip = '🛑 本站【' + stationId + '】半成品 WIP 已達上限 (' + effMyLimit + ' 件)，過滿不能再手動增加！';
        showMsg(tip, '#9333ea'); showScanBanner(tip, 'warn', 3000);
        return;
      }
    }
    updateWipDb(manualBufferWip + 1, currentOutWip);
  });
  $('btnMinusIn').addEventListener('click', function () {
    if (manualBufferWip <= 0) return;
    if (confirm('確定要手動扣減 1 件站前在製品庫存嗎？（目前：' + manualBufferWip + ' 件）')) updateWipDb(manualBufferWip - 1, currentOutWip);
  });
  $('btnPlusSub').addEventListener('click', function () {
    var effMyLimit = myStationMaxWip > 0 ? myStationMaxWip : currentMaxWip;
    var curSub = totalSubassembly || manualBufferWip;
    if (effMyLimit > 0 && curSub >= effMyLimit) {
      playAudioFeedback('WARNING');
      var tip = '🛑 本站【' + stationId + '】半成品 WIP 已達上限 (' + effMyLimit + ' 套)，過滿不能再手動增加！';
      showMsg(tip, '#9333ea'); showScanBanner(tip, 'warn', 3000);
      return;
    }
    updateWipDb(manualBufferWip + 1, currentOutWip);
  });
  $('btnMinusSub').addEventListener('click', function () {
    if (manualBufferWip <= 0) return;
    if (confirm('確定要手動扣減 1 套半成品庫存嗎？（目前：' + manualBufferWip + ' 套）')) updateWipDb(manualBufferWip - 1, currentOutWip);
  });
  $('btnPlusRaw').addEventListener('click', function () { updateRawDb(rawPartStock + 1); }); // 零件進入不受 WIP 上限
  $('btnMinusRaw').addEventListener('click', function () {
    if (rawPartStock <= 0) return;
    if (confirm('確定要手動扣減 1 顆原生零件庫存嗎？（目前：' + rawPartStock + ' 顆）')) updateRawDb(rawPartStock - 1);
  });
  $('myStationMaxWipSelect').addEventListener('change', function () { updateMyStationMaxWip(this.value); });

  // ---------- 背景即時同步 ----------
  async function autoSyncLive() {
    if (!wipRecordId || document.hidden || syncBusy) return;
    syncBusy = true;
    try {
      try {
        var targetRow = await readGroupMode();
        if (targetRow) {
          var dm = decodeSystemModeInput(targetRow.input_wip);
          var dc = decodeSystemCooldownOutput(targetRow.output_wip);
          if (dm.mode !== currentSystemMode || dm.round !== currentTestRound) {
            if (isWorking) {
              pendingCloudModeUpdate = { mode: dm.mode, round: dm.round }; // 計時中不切換場次
            } else {
              pendingCloudModeUpdate = null;
              currentSystemMode = dm.mode;
              currentTestRound = dm.round;
              try {
                localStorage.setItem('ie_chair_test_round', String(currentTestRound));
                localStorage.setItem('ie_chair_test_round_' + groupId, String(currentTestRound));
              } catch (e) {}
              updateModeBadgeUI();
              await updateFlowInfo();
              await fetchWipData();
              await syncHistoryFromDb();
            }
          }
          if (dc.startCd !== currentCooldownSec || dc.finishCd !== currentFinishCooldownSec || dc.maxWip !== currentMaxWip) {
            currentCooldownSec = dc.startCd;
            currentFinishCooldownSec = dc.finishCd;
            currentMaxWip = dc.maxWip;
            try {
              localStorage.setItem('ie_chair_cooldown_sec', String(currentCooldownSec));
              localStorage.setItem('ie_chair_finish_cooldown_sec', String(currentFinishCooldownSec));
              localStorage.setItem('ie_chair_max_wip', String(currentMaxWip));
            } catch (e) {}
            updateCooldownBadgeUI();
          }
        }
      } catch (e) {}

      var fk = getCurrentFlowKey();
      var wipData = await SB.get('station_wip?group_id=eq.' + q(fk) + '&station_id=eq.' + q(stationId) + '&select=id,input_wip,output_wip');
      if (Array.isArray(wipData) && wipData.length > 0) {
        wipRecordId = wipData[0].id;
        manualBufferWip = Math.max.apply(null, wipData.map(function (w) { return w.input_wip || 0; }));
        currentOutWip = Math.max.apply(null, wipData.map(function (w) { return w.output_wip || 0; }));
      }
      if (rawWipRecordId) {
        var rawData = await SB.get('station_wip?id=eq.' + rawWipRecordId + '&select=input_wip');
        if (Array.isArray(rawData) && rawData.length > 0) {
          rawPartStock = (rawData[0].input_wip !== null && rawData[0].input_wip !== undefined) ? rawData[0].input_wip : rawPartStock;
        }
      }
      if (!isWorking) await syncHistoryFromDb();
      await computeKitting();
    } catch (e) {} finally { syncBusy = false; }
  }

  // ---------- 歷史紀錄同步（增量查詢；每 N 次輪詢全量核對） ----------
  var cachedStationEvents = [];
  var lastHistoryWatermark = null;
  var historyPollCounter = 0;
  var lastHistoryListSig = '';
  async function syncHistoryFromDb(forceFull) {
    try {
      historyPollCounter += 1;
      var doIncremental = (!forceFull && cachedStationEvents.length > 0 && lastHistoryWatermark && (historyPollCounter % HISTORY_FULL_EVERY !== 0));
      var path = 'event?group_id=eq.' + q(groupId) + '&station_id=eq.' + q(stationId) + '&status=eq.COMPLETED&select=id,product_id,start_time,duration_sec,wip_before_start&order=start_time.asc';
      if (doIncremental) path += '&start_time=gt.' + q(lastHistoryWatermark);
      var fetched = await SB.get(path);
      if (!Array.isArray(fetched)) return;

      if (doIncremental) {
        if (fetched.length === 0) return;
        var map = new Map();
        cachedStationEvents.forEach(function (ev) { map.set(ev.id || (ev.product_id + '_' + ev.start_time), ev); });
        fetched.forEach(function (ev) { map.set(ev.id || (ev.product_id + '_' + ev.start_time), ev); });
        cachedStationEvents = Array.from(map.values());
      } else {
        cachedStationEvents = fetched;
      }
      var events = cachedStationEvents;
      events.sort(function (a, b) { return new Date(a.start_time) - new Date(b.start_time); });
      lastHistoryWatermark = events.length > 0 ? events[events.length - 1].start_time : null;

      // 以當前場次真實完工筆數作為 currentOutWip（只讀不寫）
      var isTestMode = (currentSystemMode === 'TEST');
      var modeEvents = events.filter(function (e) {
        var isTest = isTestProductId(e.product_id);
        if (!isTestMode) return !isTest;
        if (!isTest) return false;
        return getTestRoundFromProductId(e.product_id) === currentTestRound;
      });
      if (currentOutWip !== modeEvents.length) currentOutWip = modeEvents.length;
      $('wipOutText').textContent = currentOutWip;
      $('cycleTotalBadge').textContent = (isTestMode ? '🧪 第 ' + currentTestRound + ' 次測試完成' : '🏆 正式完成') + '：' + currentOutWip + ' 件';

      var list = $('historyList');
      var sig = currentSystemMode + '_' + currentTestRound + '_' + events.map(function (ev) { return ev.id + ':' + ev.product_id + ':' + ev.duration_sec + ':' + ev.wip_before_start; }).join('|');
      if (lastHistoryListSig === sig) { refreshUiNumbers(); return; }
      lastHistoryListSig = sig;

      if (events.length === 0) {
        list.innerHTML = '<div class="t-empty">尚未開始作業</div>';
        refreshUiNumbers();
        return;
      }
      var html = '';
      for (var i = events.length - 1; i >= 0; i--) { // 最新置頂
        var ev = events[i];
        var prodCode = ev.product_id || ('P' + String(i + 1).padStart(2, '0'));
        var sec = (ev.duration_sec !== null && ev.duration_sec !== undefined) ? Number(ev.duration_sec).toFixed(1) : '0.0';
        var w = ev.wip_before_start, wipDisplay;
        if (w === 9999 || w >= 999) wipDisplay = '9999';
        else if (w === 0) wipDisplay = '0';
        else if (w !== null && w !== undefined) wipDisplay = String(w);
        else wipDisplay = '-';
        var tag = isTestProductId(ev.product_id)
          ? '<span class="t-tag test">🧪第' + esc(getTestRoundFromProductId(ev.product_id) || 1) + '次測試</span>'
          : '<span class="t-tag official">🏆正式</span>';
        html += '<div class="history-item"><span>' + tag + ' <strong>' + esc(prodCode) + '</strong></span>' +
          '<span>工時: <b>' + esc(sec) + '秒</b></span>' +
          '<span class="t-muted">開工齊套數: ' + esc(wipDisplay) + '</span></div>';
      }
      list.innerHTML = html;
      refreshUiNumbers();
    } catch (err) {
      console.error('同步歷史紀錄異常:', err);
    }
  }

  // ---------- 音效 / 震動 ----------
  var sharedAudioCtx = null;
  var chimeWavAudioCache = {};
  var actionWavAudioCache = {};
  var keepAliveStarted = false;

  function N(f, t, d, wave, vol) { return { f: f, t: t, d: d, wave: wave, vol: vol }; }
  // 10 組到料提示音（依組別 + 測試次數輪替）
  var CHIME_PROFILES = [
    { id: 1, label: '#1 清脆叮咚', vibrate: [240, 70, 320], notes: [N(659.25, 0, .28, 'sine', .85), N(880, .16, .42, 'sine', .90)] },
    { id: 2, label: '#2 活力三連音', vibrate: [150, 50, 150, 50, 280], notes: [N(523.25, 0, .16, 'triangle', .85), N(659.25, .13, .16, 'triangle', .85), N(783.99, .26, .36, 'triangle', .95)] },
    { id: 3, label: '#3 雙響高音鈴', vibrate: [120, 45, 120, 70, 380], notes: [N(783.99, 0, .11, 'sine', .85), N(783.99, .13, .11, 'sine', .85), N(1174.66, .26, .38, 'sine', .95)] },
    { id: 4, label: '#4 號角衝鋒音', vibrate: [120, 40, 120, 40, 120, 50, 340], notes: [N(392, 0, .12, 'triangle', .85), N(523.25, .11, .12, 'triangle', .85), N(659.25, .22, .12, 'triangle', .90), N(783.99, .33, .34, 'triangle', .95)] },
    { id: 5, label: '#5 雙八度雷達', vibrate: [280, 60, 120, 60, 280], notes: [N(440, 0, .14, 'sine', .85), N(880, .14, .14, 'sine', .90), N(659.25, .28, .14, 'sine', .85), N(880, .42, .28, 'sine', .95)] },
    { id: 6, label: '#6 輕快馬林巴', vibrate: [140, 50, 140, 50, 140, 50, 240], notes: [N(587.33, 0, .13, 'triangle', .85), N(739.99, .12, .13, 'triangle', .85), N(880, .24, .13, 'triangle', .90), N(1174.66, .36, .32, 'triangle', .95)] },
    { id: 7, label: '#7 急促雙鳴笛', vibrate: [320, 80, 320, 80, 180], notes: [N(1046.5, 0, .14, 'triangle', .90), N(783.99, .14, .14, 'triangle', .80), N(1046.5, .30, .14, 'triangle', .90), N(783.99, .44, .22, 'triangle', .85)] },
    { id: 8, label: '#8 五階步進音', vibrate: [90, 40, 90, 40, 90, 40, 90, 40, 280], notes: [N(523.25, 0, .10, 'sine', .80), N(587.33, .09, .10, 'sine', .82), N(659.25, .18, .10, 'sine', .85), N(783.99, .27, .10, 'sine', .90), N(1046.5, .36, .32, 'sine', .95)] },
    { id: 9, label: '#9 水晶鐘琴音', vibrate: [360, 70, 140, 50, 360], notes: [N(1318.51, 0, .16, 'sine', .90), N(987.77, .15, .16, 'sine', .85), N(830.61, .30, .16, 'sine', .85), N(1318.51, .45, .28, 'sine', .95)] },
    { id: 10, label: '#10 勝利交響鈴', vibrate: [110, 45, 110, 45, 110, 70, 450], notes: [N(698.46, 0, .10, 'triangle', .85), N(698.46, .11, .10, 'triangle', .85), N(698.46, .22, .10, 'triangle', .85), N(932.33, .33, .16, 'triangle', .90), N(1174.66, .48, .26, 'triangle', .95)] }
  ];
  // 開工「嗶-嗶！」、完工「叮-咚-噹～」、警告「叭-叭！」
  var ACTION_SOUND_PROFILES = {
    START: { duration: 0.30, vibrate: [140], notes: [N(1046.5, 0, .08, 'square', .85), N(1567.98, .10, .14, 'square', .95)] },
    FINISH: { duration: 0.82, vibrate: [100, 50, 100, 50, 280], notes: [N(523.25, 0, .11, 'sine', .85), N(659.25, .11, .11, 'sine', .85), N(783.99, .22, .11, 'sine', .90), N(1046.5, .33, .42, 'sine', .95), N(523.25, .33, .42, 'triangle', .65)] },
    WARNING: { duration: 0.38, vibrate: [300, 80, 300], notes: [N(240, 0, .12, 'sawtooth', .85), N(175, .15, .18, 'sawtooth', .90)] }
  };

  function getChimeProfile(overrideRound) {
    var grpNum = Math.max(1, parseInt((groupId || 'G01').replace(/\D/g, ''), 10) || 1);
    var roundNum = overrideRound !== undefined ? Math.max(1, parseInt(overrideRound, 10) || 1)
      : (currentSystemMode === 'TEST' ? Math.max(1, parseInt(currentTestRound, 10) || 1) : 1);
    return CHIME_PROFILES[((grpNum - 1) + (roundNum - 1)) % CHIME_PROFILES.length];
  }
  function updateAudioButtonLabel() {
    var btn = $('btnTestAudio');
    if (btn) btn.textContent = '🔊 到料音 (' + getChimeProfile().label + ')';
  }
  function triggerDeviceVibration(pattern) {
    try {
      if (navigator.vibrate) { navigator.vibrate(0); navigator.vibrate(pattern || [240, 70, 320]); }
    } catch (e) {}
  }
  // 動態合成 PCM WAV（WebAudio 被暫停時的備援）
  function createChimeWavUrl(prof) {
    try {
      var sampleRate = 22050;
      var duration = prof.duration || 0.78;
      var numSamples = Math.floor(sampleRate * duration);
      var buffer = new ArrayBuffer(44 + numSamples * 2);
      var view = new DataView(buffer);
      function ws(off, str) { for (var i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); }
      ws(0, 'RIFF'); view.setUint32(4, 36 + numSamples * 2, true); ws(8, 'WAVE'); ws(12, 'fmt ');
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); ws(36, 'data'); view.setUint32(40, numSamples * 2, true);
      for (var i = 0; i < numSamples; i++) {
        var t = i / sampleRate, sample = 0;
        for (var n = 0; n < prof.notes.length; n++) {
          var note = prof.notes[n];
          if (t >= note.t && t <= note.t + note.d + 0.08) {
            var dt = t - note.t;
            var env = Math.exp(-dt * (1.8 / Math.max(0.08, note.d)));
            var wv = Math.sin(2 * Math.PI * note.f * dt);
            if (note.wave === 'triangle') wv = wv * 0.75 + Math.sin(2 * Math.PI * (note.f * 2) * dt) * 0.25;
            else if (note.wave === 'square') wv = (wv >= 0 ? 0.65 : -0.65) + Math.sin(2 * Math.PI * note.f * dt) * 0.35;
            else if (note.wave === 'sawtooth') wv = 2 * ((dt * note.f) - Math.floor(0.5 + dt * note.f)) * 0.7;
            sample += wv * env * (note.vol * 0.65);
          }
        }
        sample = Math.max(-1, Math.min(1, sample));
        view.setInt16(44 + i * 2, sample * 32767, true);
      }
      var binary = '', bytes = new Uint8Array(buffer);
      for (var b = 0; b < bytes.byteLength; b++) binary += String.fromCharCode(bytes[b]);
      return 'data:audio/wav;base64,' + btoa(binary);
    } catch (e) { return null; }
  }
  function getAudioContext() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!sharedAudioCtx) sharedAudioCtx = new AC();
      if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(function () {});
      if (sharedAudioCtx.state === 'running' && !keepAliveStarted) {
        keepAliveStarted = true;
        try { // 極微小常駐訊號，防止行動瀏覽器休眠音效引擎
          var osc = sharedAudioCtx.createOscillator(), gain = sharedAudioCtx.createGain();
          gain.gain.value = 0.00001; osc.connect(gain); gain.connect(sharedAudioCtx.destination); osc.start();
        } catch (e) {}
      }
      return sharedAudioCtx;
    } catch (e) { return null; }
  }
  function stopAllMaterialChimes() {
    pendingMaterialChime = false;
    if (!isRootStation) rootWaitingNextChime = false;
    try { if (navigator.vibrate) navigator.vibrate(0); } catch (e) {}
    try {
      Object.keys(chimeWavAudioCache).forEach(function (k) {
        var a = chimeWavAudioCache[k];
        if (a && !a.paused) { a.pause(); a.currentTime = 0; }
      });
    } catch (e) {}
  }
  function unlockAudioEngine() {
    var ctx = getAudioContext();
    if (ctx) {
      ctx.resume().then(function () {
        if (pendingMaterialChime && !isWorking && (isRootStation || kitCount > 0)) {
          pendingMaterialChime = false;
          playDingDongSound();
        }
      }).catch(function () {});
    }
    var prof = getChimeProfile();
    if (!chimeWavAudioCache[prof.id]) {
      var url = createChimeWavUrl(prof);
      if (url) { var a = new Audio(url); a.volume = 1.0; chimeWavAudioCache[prof.id] = a; }
    }
    ['START', 'FINISH', 'WARNING'].forEach(function (k) {
      if (!actionWavAudioCache[k] && ACTION_SOUND_PROFILES[k]) {
        var u = createChimeWavUrl(ACTION_SOUND_PROFILES[k]);
        if (u) { var a2 = new Audio(u); a2.volume = 1.0; actionWavAudioCache[k] = a2; }
      }
    });
  }
  ['touchstart', 'touchend', 'pointerdown', 'mousedown', 'click', 'keydown'].forEach(function (evt) {
    window.addEventListener(evt, unlockAudioEngine, { capture: true, passive: true });
  });

  function playNotes(ctx, notes) {
    var now = ctx.currentTime;
    notes.forEach(function (note) {
      var osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.type = note.wave || 'sine';
      osc.frequency.setValueAtTime(note.f, now + note.t);
      gain.gain.setValueAtTime(note.vol || 0.85, now + note.t);
      gain.gain.exponentialRampToValueAtTime(0.001, now + note.t + note.d);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(now + note.t); osc.stop(now + note.t + note.d + 0.02);
    });
  }
  async function playAudioFeedback(type) {
    var prof = ACTION_SOUND_PROFILES[type] || ACTION_SOUND_PROFILES.START;
    triggerDeviceVibration(prof.vibrate);
    var played = false;
    try {
      var ctx = getAudioContext();
      if (ctx) {
        if (ctx.state === 'suspended') await ctx.resume().catch(function () {});
        if (ctx.state === 'running') { playNotes(ctx, prof.notes); played = true; }
      }
    } catch (e) { console.warn('音效播放提示:', e); }
    if (!played) {
      try {
        if (!actionWavAudioCache[type]) { var u = createChimeWavUrl(prof); if (u) actionWavAudioCache[type] = new Audio(u); }
        var wav = actionWavAudioCache[type];
        if (wav) { wav.currentTime = 0; await wav.play(); }
      } catch (e) {}
    }
  }
  async function playDingDongSound(overrideRound, isManualTest) {
    if (!isManualTest) {
      // 計時中 / 滿載阻塞 / 缺料 → 一律禁止發聲
      if (isWorking || isWipBlocked || (!isRootStation && kitCount <= 0)) { stopAllMaterialChimes(); return; }
      if (isRootStation && Date.now() < scanCooldownUntil) return;
    }
    lastMaterialChimeTime = Date.now();
    var prof = getChimeProfile(overrideRound);
    triggerDeviceVibration(prof.vibrate);
    var played = false;
    try {
      var ctx = getAudioContext();
      if (ctx) {
        if (ctx.state === 'suspended') await ctx.resume().catch(function () {});
        if (ctx.state === 'running') { playNotes(ctx, prof.notes); played = true; pendingMaterialChime = false; }
      }
    } catch (e) { console.warn('Chime WebAudio error:', e); }
    if (!played) {
      try {
        if (!chimeWavAudioCache[prof.id]) { var url = createChimeWavUrl(prof); if (url) chimeWavAudioCache[prof.id] = new Audio(url); }
        var wav = chimeWavAudioCache[prof.id];
        if (wav) { wav.currentTime = 0; await wav.play(); pendingMaterialChime = false; }
        else pendingMaterialChime = true;
      } catch (err) { pendingMaterialChime = true; }
    }
  }
  function alertMaterialReady() {
    if (isWorking || isWipBlocked || (!isRootStation && kitCount <= 0)) {
      stopAllMaterialChimes();
      updateBreathingLight();
      return;
    }
    playDingDongSound();
    updateBreathingLight();
    ['timerCard', 'scannerCard'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.classList.remove('pulse-green-active');
      void el.offsetWidth;
      el.classList.add('pulse-green-active');
      setTimeout(function () { el.classList.remove('pulse-green-active'); }, 1800);
    });
  }
  $('btnTestAudio').addEventListener('click', function () {
    unlockAudioEngine();
    var prof = getChimeProfile();
    playDingDongSound(undefined, true);
    showScanBanner('🔊 播放【' + groupId + '｜第 ' + currentTestRound + ' 次測試】到料待命音：' + prof.label + '（含震動）', 'info', 2800);
  });
  function testActionSound(type) {
    unlockAudioEngine();
    stopAllMaterialChimes();
    playAudioFeedback(type);
    showScanBanner(type === 'START' ? '🟢 播放【開始計時音】：清脆上升雙短音「嗶-嗶！」（單次短震動）'
      : '🔴 播放【結束完工音】：過關和弦鐘聲「叮-咚-噹～」（三連拍慶祝震動）', type === 'START' ? 'success' : 'info', 2800);
  }
  $('btnTestStart').addEventListener('click', function () { testActionSound('START'); });
  $('btnTestFinish').addEventListener('click', function () { testActionSound('FINISH'); });

  // ---------- 呼吸燈 ----------
  var currentBreathingClass = '';
  var BREATH_CLASSES = ['breathing-green-ready', 'breathing-blue-working', 'breathing-yellow-locked'];
  function updateBreathingLight() {
    var timerCard = $('timerCard'), scannerCard = $('scannerCard');
    if (!timerCard) return;
    var now = Date.now(), next = '';
    if (isWorking) {
      next = now < scanLockoutUntil ? 'breathing-yellow-locked' : 'breathing-blue-working';
    } else if (now >= scanCooldownUntil && !isWipBlocked) {
      if (isRootStation || kitCount > 0) next = 'breathing-green-ready';
    }
    if (next === currentBreathingClass) return; // 只在狀態改變時更新，避免閃跳
    currentBreathingClass = next;
    [timerCard, scannerCard].forEach(function (el) {
      if (!el) return;
      BREATH_CLASSES.forEach(function (c) { el.classList.remove(c); });
      if (next) el.classList.add(next);
    });
  }

  // ---------- 掃描狀態徽章 + 到料提示音迴圈 ----------
  function updateScannerBadge() {
    updateBreathingLight();
    var badge = $('scanStatusBadge');
    var now = Date.now();

    if (isWipBlocked || (!isRootStation && kitCount <= 0)) {
      stopAllMaterialChimes();
    } else if (isTimerReadyForChime && !isWorking && !isOfficialDone() && now >= scanCooldownUntil && (isRootStation || kitCount > 0)) {
      if (rootWaitingNextChime) {
        rootWaitingNextChime = false;
        alertMaterialReady();
        showScanBanner('🔔 起始工站第 ' + (currentOutWip + 1) + ' 件原料已就緒！請掃描 QR Code 開始作業！', 'success', 3500);
      } else if (pendingMaterialChime || (now - lastMaterialChimeTime) >= MATERIAL_CHIME_INTERVAL_MS) {
        alertMaterialReady();
      }
    }

    if (!isScannerRunning) {
      badge.textContent = '鏡頭待命中';
      badge.className = 'scan-badge is-idle';
      if (!isWorking) setMainBtn('📷 點此開啟鏡頭（對準【' + groupId + '-' + stationId + '】桌牌開工）', 'is-cam', false);
      return;
    }
    if (now < scanCooldownUntil) {
      var remain = ((scanCooldownUntil - now) / 1000).toFixed(1);
      badge.textContent = '⏳ 完工冷卻中 (' + remain + 's)';
      badge.className = 'scan-badge badge-cooldown';
      setMainBtn('⏳ 完工冷卻中 (' + remain + 's) - 請移開桌牌', 'is-off', true);
      return;
    }
    if (isWorking) {
      if (now < scanLockoutUntil) {
        var rem2 = ((scanLockoutUntil - now) / 1000).toFixed(1);
        badge.textContent = '🛡️ 防呆鎖定中 (' + rem2 + 's)';
        badge.className = 'scan-badge badge-locked';
        setMainBtn('🛡️ 防呆鎖定中 (' + rem2 + 's) - 開工未滿 ' + currentCooldownSec + ' 秒', 'is-off', true);
      } else {
        badge.textContent = '🟢 允許完工掃碼';
        badge.className = 'scan-badge badge-ready';
        setMainBtn('⏹ 作業計時中 (' + getCurProductCode() + ') - 請對準桌牌掃碼完工', 'is-finish', false);
      }
    } else {
      if (isWipBlocked) {
        var downLabel = blockedDownstreamSt || ((successorStations && successorStations.length > 0) ? successorStations.join('/') : (nextStationId || '下游工站'));
        badge.textContent = '🛑 ' + downLabel + '滿載 (' + currentOutBuffer + '/' + effectiveOutMaxWip + ')';
        badge.className = 'scan-badge badge-locked';
        setMainBtn('🛑 下游【' + downLabel + '】半成品已滿 (' + currentOutBuffer + '/' + effectiveOutMaxWip + ' 件) - 請待消化', 'is-off', true);
        return;
      }
      badge.textContent = '🟢 等候掃碼開工';
      badge.className = 'scan-badge badge-ready';
      setMainBtn('📷 請將手機對準【' + groupId + ' - ' + stationId + '】桌牌開工', 'is-cam', false);
    }
  }

  // ---------- 開工 / 完工 ----------
  async function handleStartWork() {
    if (isWorking) return;
    if (isOfficialDone()) {
      playAudioFeedback('WARNING');
      var tip = '🏆 本組正式實作已完成 ' + OFFICIAL_MAX_PIECES + ' 件評分！成績已鎖定，不可重複開工。若需練習請由監控中心切換為測試練習。';
      showMsg(tip, '#b45309'); showScanBanner(tip, 'warn', 4000);
      return;
    }
    if (isWipBlocked) {
      playAudioFeedback('WARNING');
      var downLabel = blockedDownstreamSt || ((successorStations && successorStations.length > 0) ? successorStations.join('/') : (nextStationId || '下游工站'));
      var tip2 = '🛑 下游【' + downLabel + '】的半成品已達該站 WIP 上限 (' + currentOutBuffer + '/' + effectiveOutMaxWip + ' 件)！過滿不能再加，請等待【' + downLabel + '】消化後再開工！';
      showMsg(tip2, '#9333ea'); showScanBanner(tip2, 'warn', 4000);
      return;
    }
    if (!isRootStation && kitCount <= 0) {
      playAudioFeedback('WARNING');
      var tip3 = '❌ 站前缺料或半成品未送達，禁止開始計時！請等待前站送料或補充備料。';
      showMsg(tip3, '#dc2626'); showScanBanner(tip3, 'error', 3500);
      return;
    }
    isWorking = true;
    // 必須在任何 await 之前鎖定 startTime 與防呆截止時間（避免連續掃碼的競態）
    startTime = new Date();
    scanLockoutUntil = Date.now() + (currentCooldownSec * 1000);
    stopAllMaterialChimes();
    snapWipBeforeStart = kitCount; // 開工瞬間齊套數
    await computeKitting();

    var prodId = getCurProductCode();
    playAudioFeedback('START');
    showScanBanner('🟢 【掃碼開工成功】(' + prodId + ') 開始作業！完工請再次對準桌牌', 'success', 3000);
    showMsg('計時進行中... (' + (currentSystemMode === 'TEST' ? '🧪測試練習' : '🏆正式實作') + ')', '#10b981');
    startTimer();
    updateScannerBadge();
  }

  function splitTw(d) {
    if (!d || isNaN(d.getTime())) return { date: '', clock: '' };
    var iso = new Date(d.getTime() + TW_OFFSET_MS).toISOString();
    return { date: iso.slice(0, 10), clock: iso.slice(11, 23) };
  }

  // 取得或建立目前場次的 production_run，回傳 run_id
  async function getOrCreateRunId(finishTime) {
    try {
      var fk = getCurrentFlowKey();
      var existing = await SB.get('production_run?group_id=eq.' + q(groupId) + '&flow_key=eq.' + q(fk) + '&select=id,started_at&order=created_at.desc&limit=1');
      if (Array.isArray(existing) && existing.length > 0 && existing[0].id) {
        var id = existing[0].id;
        SB.patch('production_run?id=eq.' + q(id), { ended_at: finishTime.toISOString() }).catch(function () {});
        return id;
      }
      var created = await SB.post('production_run', [{
        group_id: groupId, flow_key: fk, status: 'ACTIVE',
        started_at: startTime.toISOString(), ended_at: finishTime.toISOString(),
        flow_snapshot: Array.isArray(flowData) ? flowData : [], created_at: startTime.toISOString()
      }], { prefer: 'return=representation' });
      if (Array.isArray(created) && created.length > 0 && created[0].id) return created[0].id;
    } catch (e) {}
    return null;
  }

  async function handleFinishWork() {
    if (!isWorking || !startTime || isFinishingWork) return;
    var now = Date.now();
    if (now < scanLockoutUntil) {
      var remainSec = ((scanLockoutUntil - now) / 1000).toFixed(1);
      playAudioFeedback('WARNING');
      showScanBanner('🛡️ 防呆保護中：開工未滿 ' + currentCooldownSec + ' 秒禁止完工！(請再等候 ' + remainSec + ' 秒)', 'warn', 2500);
      showMsg('🛡️ 防呆鎖定中，請等候 ' + remainSec + ' 秒後再完成！', '#dc2626');
      updateScannerBadge();
      return;
    }
    isFinishingWork = true;
    showMsg('完工紀錄中...', '#64748b');
    clearInterval(timerInterval);

    // 完工瞬間立即播放完工音並鎖定冷卻（零延遲回饋、防重複掃描）
    scanCooldownUntil = Date.now() + (currentFinishCooldownSec * 1000);
    playAudioFeedback('FINISH');

    var finishTime = new Date();
    var durationSec = Math.max(MIN_DURATION_SEC, Number(((finishTime - startTime) / 1000).toFixed(1)));
    var finishedProduct = getCurProductCode();
    var nextOut = currentOutWip + 1;

    try {
      // 1. 本站完工數 +1（手動備料保持不變，由完工數單一扣減，防止雙重扣減）
      var nextIn = isRootStation ? 0 : manualBufferWip;
      await updateWipDb(nextIn, nextOut);
      // 2. 混合站扣 1 顆原生零件
      if (isMixedStation()) await updateRawDb(Math.max(0, rawPartStock - 1));
      // 2.5 production_run
      var currentRunId = await getOrCreateRunId(finishTime);
      // 3. 寫入 event（COMPLETED；台灣時區日期/時間欄位）
      var stTw = splitTw(startTime), fnTw = splitTw(finishTime);
      var baseEventPayload = {
        group_id: groupId, station_id: stationId, product_id: finishedProduct,
        start_time: startTime.toISOString(), finish_time: finishTime.toISOString(),
        duration_sec: durationSec, status: 'COMPLETED',
        wip_before_start: snapWipBeforeStart, wip_after_finish: nextOut
      };
      var fullEventPayload = Object.assign({}, baseEventPayload, currentRunId ? { run_id: currentRunId } : {}, {
        start_date: stTw.date, start_clock: stTw.clock, finish_date: fnTw.date, finish_clock: fnTw.clock
      });
      try {
        await SB.post('event', fullEventPayload);
      } catch (e1) {
        // 資料庫尚無擴充欄位時，回退寫入標準欄位；仍失敗則拋出（絕不靜默吞錯）
        await SB.post('event', baseEventPayload);
      }
      // 4. 從資料庫完整同步歷史
      await syncHistoryFromDb(true);
      // 5. 起始站：冷卻結束後響下一件提示音
      if (isRootStation) rootWaitingNextChime = true;

      isWorking = false;
      $('timerDisplay').textContent = '00:00.0';
      $('timerDisplay').classList.remove('is-over');
      if (pendingCloudModeUpdate) { // 計時中雲端場次已切換 → 本件存檔後才套用
        currentSystemMode = pendingCloudModeUpdate.mode;
        currentTestRound = pendingCloudModeUpdate.round;
        pendingCloudModeUpdate = null;
        try {
          localStorage.setItem('ie_chair_test_round', String(currentTestRound));
          localStorage.setItem('ie_chair_test_round_' + groupId, String(currentTestRound));
        } catch (e) {}
        updateModeBadgeUI();
        await updateFlowInfo();
        await fetchWipData();
        await syncHistoryFromDb();
      }
      await computeKitting();
      if (!isRootStation && kitCount <= 0) stopAllMaterialChimes();

      var finishMsg = isRootStation
        ? '✓ 【掃碼完工】' + finishedProduct + ' 完成！耗時 ' + durationSec + ' 秒（間隔 ' + currentFinishCooldownSec + ' 秒後提示下一件開工）'
        : '✓ 【掃碼完工】' + finishedProduct + ' 完成！耗時 ' + durationSec + ' 秒 (冷卻 ' + currentFinishCooldownSec + 's)';
      showMsg(finishMsg, '#10b981');
      showScanBanner(finishMsg, 'success', 3000);
      updateScannerBadge();

      // 冷卻結束後精準恢復待命並發出到料提示音
      var remainCooldownMs = Math.max(80, (scanCooldownUntil - Date.now()) + 80);
      setTimeout(function () {
        updateScannerBadge();
        refreshUiNumbers();
        if (isRootStation && !isWorking && !isWipBlocked && !isOfficialDone()) {
          rootWaitingNextChime = false;
          alertMaterialReady();
          showScanBanner('🔔 起始工站第 ' + (currentOutWip + 1) + ' 件原料已就緒！請掃描 QR Code 開始作業！', 'success', 4000);
        } else if (isWipBlocked) {
          rootWaitingNextChime = false;
          stopAllMaterialChimes();
          var dl = (successorStations && successorStations.length > 0) ? successorStations.join('/') : (nextStationId || '下游工站');
          showScanBanner('🛑 站後待領已滿 (' + currentOutBuffer + '/' + effectiveOutMaxWip + ' 件)！請等待下游【' + dl + '】完成消化後自動解鎖！', 'warn', 4000);
        }
      }, remainCooldownMs);
    } catch (err) {
      showMsg('存檔失敗：' + err.message, '#ef4444');
      showScanBanner('存檔失敗：' + err.message, 'error', 4000);
      playAudioFeedback('WARNING');
    } finally {
      isFinishingWork = false;
    }
  }

  function startTimer() {
    var startMs = Date.now();
    overtimeAlertPlayed = false;
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = setInterval(function () {
      var delta = Date.now() - startMs;
      var sec = Math.floor(delta / 1000);
      var ms = Math.floor((delta % 1000) / 100);
      var el = $('timerDisplay');
      el.textContent = String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0') + '.' + ms;
      if (sec >= OVERTIME_SEC) { // 超時警示：單件逾時提醒是否忘記完工
        el.classList.add('is-over');
        if (!overtimeAlertPlayed) {
          overtimeAlertPlayed = true;
          playAudioFeedback('WARNING');
          showScanBanner('⚠️ 本件作業時間已逾 ' + Math.round(OVERTIME_SEC / 60) + ' 分鐘，請確認是否忘記掃碼/按鈕完工！', 'warn', 6000);
        }
      } else {
        el.classList.remove('is-over');
      }
      updateScannerBadge();
    }, 100);
  }

  $('mainActionBtn').addEventListener('click', async function () {
    if (!isScannerRunning) { toggleCameraScanner(); return; }
    if (!isWorking) {
      showScanBanner('📷 請將手機鏡頭對準本站【' + groupId + '-' + stationId + '】桌牌 QR Code 自動開工！', 'info', 3000);
    } else {
      var now = Date.now();
      if (now < scanLockoutUntil) {
        var remainSec = ((scanLockoutUntil - now) / 1000).toFixed(1);
        playAudioFeedback('WARNING');
        showScanBanner('🛡️ 防呆保護中：開工未滿 ' + currentCooldownSec + ' 秒禁止完工！(請再等候 ' + remainSec + ' 秒)', 'warn', 2500);
      } else {
        await handleFinishWork();
      }
    }
  });

  // ---------- 螢幕常亮 ----------
  async function requestScreenWakeLock() {
    try {
      if ('wakeLock' in navigator && !screenWakeLock) {
        screenWakeLock = await navigator.wakeLock.request('screen');
        screenWakeLock.addEventListener('release', function () { screenWakeLock = null; });
      }
    } catch (e) { console.warn('無法取得螢幕鎖定:', e); }
  }
  function releaseScreenWakeLock() {
    if (screenWakeLock !== null) { screenWakeLock.release().catch(function () {}); screenWakeLock = null; }
  }

  // ---------- 相機掃描 ----------
  async function restartCameraScanner(silent) {
    if (isRestartingScanner) return;
    if (typeof Html5Qrcode === 'undefined') {
      if (!silent) showScanBanner('相機掃描套件尚未載入，請確認網路連線後重新整理頁面。', 'error', 4000);
      return;
    }
    isRestartingScanner = true;
    var viewportBox = $('scannerViewportBox'), resumeHint = $('scannerResumeHint');
    resumeHint.hidden = true;
    try {
      if (!silent) showScanBanner('正在連接工站掃描鏡頭...', 'info', 1500);
      if (html5QrCodeScanner) {
        try { if (html5QrCodeScanner.isScanning) await html5QrCodeScanner.stop(); } catch (e) { console.warn('停止舊相機串流:', e); }
        try { html5QrCodeScanner.clear(); } catch (e) {}
      }
      var formats = (typeof Html5QrcodeSupportedFormats !== 'undefined') ? [
        Html5QrcodeSupportedFormats.QR_CODE, Html5QrcodeSupportedFormats.CODE_128, Html5QrcodeSupportedFormats.CODE_39,
        Html5QrcodeSupportedFormats.EAN_13, Html5QrcodeSupportedFormats.EAN_8, Html5QrcodeSupportedFormats.UPC_A
      ] : undefined;
      html5QrCodeScanner = new Html5Qrcode('qr-reader', formats ? { formatsToSupport: formats, verbose: false } : undefined);
      await html5QrCodeScanner.start(
        { facingMode: 'environment' },
        { fps: 15, qrbox: { width: 240, height: 240 }, aspectRatio: 1.0 }, // [HOOK] 掃描幀率與取景框
        onQrCodeScanned, function () {}
      );
      isScannerRunning = true;
      scannerWasActiveBeforeHidden = true;
      lastCameraStartAt = Date.now();
      cameraDeadStreak = 0;
      unlockAudioEngine();
      viewportBox.style.display = 'block';
      var btn = $('btnToggleScanner');
      btn.textContent = '⏹ 關閉相機';
      btn.classList.add('is-on');
      updateScannerBadge();
      await requestScreenWakeLock();
      if (!silent) showScanBanner('📷 鏡頭就緒！請對準【' + groupId + '-' + stationId + '】桌牌掃描', 'success', 2500);
    } catch (err) {
      console.warn('自動啟動相機被瀏覽器政策暫停，顯示點擊喚醒：', err);
      viewportBox.style.display = 'block';
      resumeHint.hidden = false;
    } finally {
      isRestartingScanner = false;
    }
  }

  async function toggleCameraScanner() {
    var btn = $('btnToggleScanner');
    if (isScannerRunning) {
      try {
        if (html5QrCodeScanner) {
          if (html5QrCodeScanner.isScanning) await html5QrCodeScanner.stop();
          html5QrCodeScanner.clear();
        }
      } catch (e) { console.warn('停止相機時提示:', e); }
      isScannerRunning = false;
      scannerWasActiveBeforeHidden = false;
      releaseScreenWakeLock();
      $('scannerResumeHint').hidden = true;
      $('scannerViewportBox').style.display = 'none';
      btn.textContent = '▶ 開啟相機';
      btn.classList.remove('is-on');
      updateScannerBadge();
      showScanBanner('相機掃描已關閉', 'info', 2000);
    } else {
      if (typeof Html5Qrcode === 'undefined') {
        alert('相機掃描套件尚未載入完成，請確認網路連線或重新整理頁面。');
        return;
      }
      await restartCameraScanner(false);
    }
  }
  $('btnToggleScanner').addEventListener('click', toggleCameraScanner);

  async function onQrCodeScanned(decodedText) {
    if (!decodedText) return;
    var now = Date.now();
    if (now < scanCooldownUntil) return; // 完工冷卻：避免條碼未移開造成連鎖開工
    if (decodedText === lastDecodedText && (now - lastDecodedTime) < SCAN_DEBOUNCE_MS) return; // 影格防抖
    lastDecodedText = decodedText;
    lastDecodedTime = now;
    var v = validateQrContent(decodedText);
    if (!v.valid) {
      playAudioFeedback('WARNING');
      showScanBanner(v.reason, 'error', 4000);
      showMsg(v.reason, '#dc2626');
      return;
    }
    if (!isWorking) await handleStartWork();
    else await handleFinishWork();
  }

  // 組別 / 工站防呆比對
  function validateQrContent(text) {
    var raw = String(text).trim();
    var detectedGrp = null;
    var gp = raw.match(/[?&]group=(G\d+)/i);
    if (gp) detectedGrp = gp[1].toUpperCase();
    else {
      var gw = raw.match(/(?:^|[^a-zA-Z0-9])(G0[1-9]|G[1-9][0-9])(?:$|[^a-zA-Z0-9])/i);
      if (gw) detectedGrp = gw[1].toUpperCase();
    }
    if (detectedGrp && detectedGrp !== groupId.toUpperCase()) {
      return { valid: false, reason: '⛔ 跨組別條碼！掃到【' + detectedGrp + '】，但本手機為【' + groupId + '】，禁止跨組操作！' };
    }
    var detectedSt = null;
    var sp = raw.match(/[?&]station=(ST\d+)/i);
    if (sp) detectedSt = sp[1].toUpperCase();
    else {
      var sw = raw.match(/(?:^|[^a-zA-Z0-9])(ST0[1-9]|ST10)(?:$|[^a-zA-Z0-9])/i);
      if (sw) detectedSt = sw[1].toUpperCase();
    }
    if (detectedSt && detectedSt !== stationId.toUpperCase()) {
      return { valid: false, reason: '⛔ 工站不符！掃到【' + detectedSt + '】，但本工站為【' + stationId + '】！請掃本站桌牌！' };
    }
    return { valid: true, detectedGrp: detectedGrp, detectedSt: detectedSt };
  }

  // 點擊預覽框手動喚醒鏡頭（iOS Safari 手勢限制）
  $('scannerViewportBox').addEventListener('click', function () {
    var resumeHint = $('scannerResumeHint');
    var video = document.querySelector('#qr-reader video');
    var isDead = !video || video.paused || video.ended || (video.srcObject && !video.srcObject.active);
    if (!resumeHint.hidden || (isScannerRunning && isDead)) restartCameraScanner(false);
  });

  // 生命週期：切換分頁/跳出 App 後自動喚醒鏡頭
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') {
      if (isScannerRunning) scannerWasActiveBeforeHidden = true;
    } else if (document.visibilityState === 'visible') {
      autoSyncLive(); // 切回前景立即補同步
      if (isScannerRunning || scannerWasActiveBeforeHidden) {
        requestScreenWakeLock();
        setTimeout(function () { restartCameraScanner(true); }, 350);
      }
    }
  });
  window.addEventListener('pageshow', function () {
    if (isScannerRunning || scannerWasActiveBeforeHidden) setTimeout(function () { restartCameraScanner(true); }, 350);
  });
  window.addEventListener('focus', function () {
    if (isScannerRunning || scannerWasActiveBeforeHidden) {
      setTimeout(function () {
        var video = document.querySelector('#qr-reader video');
        if (video && (video.paused || video.ended)) restartCameraScanner(true);
      }, 350);
    }
  });
  // 背景心跳：串流真正中斷或連續 2 次暫停才自動復原
  setInterval(function () {
    if (isScannerRunning && !isRestartingScanner && document.visibilityState === 'visible') {
      if ((Date.now() - lastCameraStartAt) < CAMERA_WARMUP_MS) return;
      var video = document.querySelector('#qr-reader video');
      if (video) {
        var isDead = video.srcObject && !video.srcObject.active;
        if (video.ended || isDead) { cameraDeadStreak = 0; restartCameraScanner(true); }
        else if (video.paused) {
          cameraDeadStreak += 1;
          if (cameraDeadStreak >= 2) { cameraDeadStreak = 0; restartCameraScanner(true); }
        } else cameraDeadStreak = 0;
      }
    }
  }, CAMERA_HEARTBEAT_MS);

  // 計時中離開頁面二次確認
  window.addEventListener('beforeunload', function (e) {
    if (isWorking) {
      e.preventDefault();
      e.returnValue = '目前正在作業計時中，離開頁面將遺失本次作業數據，確定要離開嗎？';
      return e.returnValue;
    }
  });

  init();
})();
