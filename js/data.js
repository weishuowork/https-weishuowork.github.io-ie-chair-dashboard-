/* IE Chair 監控中心 — data.js
 * 資料模型 / 匯入 / 防呆 / 分析運算 / 匯出。window.IEData。
 * 純瀏覽器腳本（IIFE，無依賴），可於 file:// 使用。
 */
(function (root) {
  'use strict';

  // [HOOK] 可調常數（前四項為契約；後兩項為狀態判定輔助）
  var CONFIG = {
    gapThresholdSec: 600,   // 等待計入上限 / 時間軸空窗折疊門檻
    outlierMinSec: 5,       // CT 離群下限
    overtimeFactor: 1.5,    // 超時倍率
    lowUtilPct: 50,         // 稼動偏低門檻
    collapsedGapSec: 30,    // 空窗折疊後顯示秒數
    blockAvgRatio: 0.8,     // 產線已清空時，以 wipAvg >= limit*ratio 視為阻塞
    starveAvgWip: 0.5       // 產線已清空時，以 wipAvg < 此值視為缺料
  };

  var KINDS = ['PRODUCTION', 'REWORK', 'SCRAP', 'ALERT'];

  // ---------- 小工具 ----------
  function escapeHTML(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function num(v, d) { var n = parseFloat(v); return isFinite(n) ? n : (d == null ? 0 : d); }
  function ms(iso) { return Date.parse(iso); }
  function isoOf(t) { return new Date(t).toISOString(); }
  function sum(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s; }
  function mean(a) { return a.length ? sum(a) / a.length : 0; }
  function round2(v) { return Math.round(v * 100) / 100; }
  // 二分：回傳 sorted 陣列中 <= v 的個數
  function countLE(arr, v) {
    var lo = 0, hi = arr.length;
    while (lo < hi) { var m = (lo + hi) >> 1; if (arr[m] <= v) lo = m + 1; else hi = m; }
    return lo;
  }
  function roundNo(r) { var m = /^T(\d+)$/.exec(r); return m ? parseInt(m[1], 10) : null; }
  function roundSortKey(r) { return r === 'OFFICIAL' ? 1e9 : (roundNo(r) || 0); }

  // ---------- 種子亂數（mulberry32） ----------
  function makeRng(seed) {
    var a = seed >>> 0;
    function next() {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    next.normal = function (mu, sd) {
      var u = 1 - next(), v = next();
      return mu + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    return next;
  }

  // ---------- 範例資料 ----------
  function generateSample() {
    var ds = { configs: {}, events: [] };
    var seq = 0;
    var rounds = ['T1', 'T2', 'T3', 'OFFICIAL'];
    var NAMES = { leg: '椅腳組裝', seat: '椅座組裝', back: '椅背組裝', arm: '扶手組裝', asm: '總裝', qc: '品檢' };
    var REWORK_R = ['螺絲滑牙', '孔位偏移', '零件刮傷'];
    var SCRAP_R = ['板材破裂', '尺寸超差'];
    var ALERT_R = ['缺料警示', '設備異常', '工具磨耗'];

    // 各組別拓撲與製程時間 [mean, sd]
    var defs = {
      G01: {
        st: [['ST01', 'leg', 40, 4], ['ST02', 'seat', 46, 5], ['ST03', 'back', 58, 6], ['ST04', 'asm', 50, 5], ['ST05', 'qc', 32, 4]],
        edges: [['ST01', 'ST02'], ['ST02', 'ST03'], ['ST03', 'ST04'], ['ST04', 'ST05'], ['ST05', null]],
        limits: { T1: [2, 2, 2, 2, 2], T3: [3, 3, 3, 3, 3], OFFICIAL: [4, 4, 4, 4, 4] },
        finite: false
      },
      G02: {
        st: [['ST01', 'leg', 38, 4], ['ST02', 'seat', 44, 5], ['ST03', 'back', 42, 4], ['ST04', 'arm', 47, 5], ['ST05', 'asm', 62, 6], ['ST06', 'qc', 30, 3]],
        edges: [['ST01', 'ST02'], ['ST03', 'ST04'], ['ST02', 'ST05'], ['ST04', 'ST05'], ['ST05', 'ST06'], ['ST06', null]],
        limits: { T1: [3, 3, 3, 3, 3, 3], T3: [3, 4, 3, 4, 3, 3], OFFICIAL: [4, 4, 4, 4, 4, 4] },
        finite: false
      },
      // G03 = 基準組裝方式：ST01~ST04 各組一支椅腳 → ST05 四支椅腳卡好 → ST06 鎖螺絲 → ST07 裝中間 H 桿
      G03: {
        st: [['ST01', '組裝椅腳 1', 38, 5], ['ST02', '組裝椅腳 2', 40, 5], ['ST03', '組裝椅腳 3', 37, 5], ['ST04', '組裝椅腳 4', 41, 6], ['ST05', '4 支椅腳卡好', 52, 7], ['ST06', '鎖螺絲', 66, 9], ['ST07', '裝中間 H 桿', 45, 6]],
        edges: [['ST01', 'ST05'], ['ST02', 'ST05'], ['ST03', 'ST05'], ['ST04', 'ST05'], ['ST05', 'ST06'], ['ST06', 'ST07'], ['ST07', null]],
        limits: { T1: [0, 0, 0, 0, 0, 0, 0], T3: [0, 0, 0, 0, 2, 2, 2], OFFICIAL: [0, 0, 0, 0, 2, 2, 2] },
        finite: false
      }
    };

    var groupIdx = 0;
    Object.keys(defs).forEach(function (g) {
      var d = defs[g];
      groupIdx++;
      // 設定：T1 / T3 / OFFICIAL 明列，T2 繼承 T1（示範繼承機制）
      ['T1', 'T3', 'OFFICIAL'].forEach(function (r) {
        var lim = d.limits[r];
        ds.configs[g + '|' + r] = {
          stations: d.st.map(function (s, i) {
            var isSrc = !d.edges.some(function (e) { return e[1] === s[0]; });
            return {
              station_id: s[0], station_name: NAMES[s[1]] || s[1], wip_limit: lim[i],
              init_wip: (d.finite && isSrc) ? 20 : 0,
              supply_mode: (d.finite && isSrc) ? 'FINITE' : 'INFINITE'
            };
          }),
          flow_edges: d.edges.map(function (e) { return { from: e[0], to: e[1] }; })
        };
      });

      rounds.forEach(function (r, ri) {
        var rng = makeRng(1000 * groupIdx + 37 * (ri + 1) + 11);
        var N = d.finite ? 20 : 15 + Math.floor(rng() * 16); // 15~30
        var pauseAt = Math.floor(N * (0.45 + rng() * 0.15));
        var base = Date.UTC(2025, 2, 10 + ri * 2, 9 + groupIdx - 1, 0, 0);
        var speed = r === 'OFFICIAL' ? 0.94 : (r === 'T1' ? 1.06 : 1.0);
        var reworkP = r === 'OFFICIAL' ? 0.05 : 0.08;
        var scrapP = r === 'OFFICIAL' ? 0.015 : 0.03;
        var free = {};
        d.st.forEach(function (s) { free[s[0]] = base; });
        var srcs = d.st.filter(function (s) { return !d.edges.some(function (e) { return e[1] === s[0]; }); });
        var srcIds = srcs.map(function (s) { return s[0]; });
        var upMap = {};
        d.st.forEach(function (s) { upMap[s[0]] = d.edges.filter(function (e) { return e[1] === s[0]; }).map(function (e) { return e[0]; }); });
        var order = d.st.map(function (s) { return s[0]; }); // 已為拓撲順序（ST01.. 且 merge 在後）
        // G02：ST01,ST03 為來源；ST02 依賴 ST01 -> 依序處理即可（ST02<ST03 無妨，因各自獨立）
        var pauseShift = 0;
        var pf = (ri === 0 ? 'P' : 'P');
        function push(e) { ds.events.push(e); }
        function mk(g2, r2, pid, sid, st, du, kind, reason) {
          seq++;
          return {
            id: 'e' + seq, group_id: g2, round_id: r2, product_id: pid, station_id: sid,
            start_time: isoOf(st), finish_time: isoOf(st + du * 1000),
            duration_sec: round2(du), event_kind: kind, reason: reason || ''
          };
        }
        for (var p = 0; p < N; p++) {
          if (p === pauseAt) pauseShift = 2400 * 1000; // >600s 空窗（讓產線先排空）
          var pid = pf + ('00' + (p + 1)).slice(-3);
          var fin = {}, dead = false;
          for (var k = 0; k < order.length; k++) {
            var sid = order[k], def = null;
            for (var q = 0; q < d.st.length; q++) if (d.st[q][0] === sid) def = d.st[q];
            var ups = upMap[sid];
            var ready;
            if (!ups.length) ready = base + pauseShift;
            else {
              ready = 0; var missing = false;
              ups.forEach(function (u) { if (fin[u] == null) missing = true; else ready = Math.max(ready, fin[u]); });
              if (missing) { fin[sid] = null; continue; }
            }
            var st = Math.max(ready, free[sid]);
            // 偶發警示（不佔用工時）
            if (rng() < 0.035) {
              var at = st + rng() * 20000;
              push(mk(g, r, pid, sid, at, 0, 'ALERT', ALERT_R[Math.floor(rng() * ALERT_R.length)]));
            }
            var ct = Math.max(8, rng.normal(def[2] * speed, def[3]));
            if (rng() < 0.03) ct *= 1.9; // 少量超時
            if (rng() < scrapP) {
              var sd2 = ct * 0.5;
              push(mk(g, r, pid, sid, st, sd2, 'SCRAP', SCRAP_R[Math.floor(rng() * SCRAP_R.length)]));
              free[sid] = st + sd2 * 1000;
              fin[sid] = null; // 報廢：不再往下游
              continue;
            }
            if (rng() < reworkP) {
              var rd = ct * (0.5 + rng() * 0.4);
              push(mk(g, r, pid, sid, st, rd, 'REWORK', REWORK_R[Math.floor(rng() * REWORK_R.length)]));
              st += rd * 1000;
            }
            push(mk(g, r, pid, sid, st, ct, 'PRODUCTION', ''));
            free[sid] = st + ct * 1000;
            fin[sid] = free[sid];
          }
        }
      });
    });
    return ds;
  }

  // ---------- 表格解析 ----------
  function parseTable(text) {
    var errors = [];
    text = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    var firstLine = '';
    var lines0 = text.split(/\r?\n/);
    for (var i = 0; i < lines0.length; i++) { if (lines0[i].trim()) { firstLine = lines0[i]; break; } }
    var tabs = (firstLine.match(/\t/g) || []).length, commas = (firstLine.match(/,/g) || []).length;
    var delim = (tabs > 0 && tabs >= commas) ? '\t' : ',';
    // 引號感知解析
    var table = [], row = [], cell = '', inQ = false, lineNo = 1, rowLine = 1;
    function endRow() {
      row.push(cell); cell = '';
      var nonEmpty = row.some(function (c) { return String(c).trim() !== ''; });
      if (nonEmpty) { row.__line = rowLine; table.push(row); }
      row = [];
    }
    for (var p = 0; p < text.length; p++) {
      var c = text[p];
      if (inQ) {
        if (c === '"') { if (text[p + 1] === '"') { cell += '"'; p++; } else inQ = false; }
        else { if (c === '\n') lineNo++; cell += c; }
      } else if (c === '"' && cell === '') { inQ = true; }
      else if (c === delim) { row.push(cell); cell = ''; }
      else if (c === '\r') { /* skip */ }
      else if (c === '\n') { endRow(); lineNo++; rowLine = lineNo; }
      else cell += c;
    }
    if (inQ) errors.push('引號未正確結尾，最後一欄可能不完整');
    if (cell !== '' || row.length) endRow();
    if (table.length < 1) { errors.push('沒有可解析的內容'); return { rows: [], errors: errors }; }
    var header = table[0].map(function (h) { return String(h).trim().toLowerCase().replace(/\s+/g, '_'); });
    var rows = [];
    for (var r = 1; r < table.length; r++) {
      var o = {};
      for (var j = 0; j < header.length; j++) {
        if (header[j]) o[header[j]] = table[r][j] == null ? '' : String(table[r][j]).trim();
      }
      o.__line = table[r].__line || (r + 1);
      rows.push(o);
    }
    if (!rows.length) errors.push('只有標題列，沒有資料列');
    return { rows: rows, errors: errors };
  }

  // ---------- 列 -> 事件 ----------
  function pick(r, names) {
    for (var i = 0; i < names.length; i++) {
      var v = r[names[i]];
      if (v != null && String(v).trim() !== '') return String(v).trim();
    }
    return '';
  }
  function parseTime(v) {
    if (v == null || v === '') return NaN;
    var s = String(v).trim();
    if (/^\d+(\.\d+)?$/.test(s)) { var n = parseFloat(s); return n > 1e11 ? n : n * 1000; }
    var t = Date.parse(s);
    if (isNaN(t)) t = Date.parse(s.replace(/\//g, '-').replace(' ', 'T'));
    return t;
  }
  function normRound(v) {
    var s = String(v).trim().toUpperCase();
    if (s === 'OFFICIAL' || s === '正式') return 'OFFICIAL';
    var m = /^T?(\d{1,2})$/.exec(s);
    if (m && +m[1] >= 1 && +m[1] <= 10) return 'T' + (+m[1]);
    return null;
  }

  /* rowsToEvents 回傳：
   *   events  ：可用事件
   *   errors  ：相容舊介面的文字清單
   *   issues  ：[{ line, level:'fixed'|'skipped'|'info', code, msg }]
   *             fixed＝已自動修正並匯入；skipped＝無法使用已略過；info＝僅提醒
   * 改良重點（V3）：
   *   - finish_time 早於 start_time：若有 duration_sec 則以「開始＋工時」重算完工時間（自動修正），
   *     否則若兩者對調後合理則對調；都不行才略過。
   *   - 缺 station_id：ALERT（全線警示）改記為 station_id = ALL；整列幾乎空白則視為空白列略過，不再當成錯誤。 */
  function rowsToEvents(rows) {
    var events = [], errors = [], issues = [];
    (rows || []).forEach(function (r, idx) {
      var ln = r.__line || (idx + 2);
      function note(level, code, msg) {
        issues.push({ line: ln, level: level, code: code, msg: msg });
        errors.push('第 ' + ln + ' 列：' + msg);
      }
      function bad(msg, code) { note('skipped', code || 'invalid', msg); }
      var filled = Object.keys(r).filter(function (k) { return k !== '__line' && String(r[k] == null ? '' : r[k]).trim() !== ''; }).length;
      var sid = pick(r, ['station_id', 'station', '站別', '站點']);
      var status0 = pick(r, ['status', '狀態']) + ' ' + pick(r, ['event_kind', 'kind', '類型']);
      if (!sid || sid === '全線') {
        if (/ALERT/i.test(status0)) sid = 'ALL';
        else if (filled <= 2) return bad('空白或不完整的列（只有 ' + filled + ' 個欄位有值），已略過', 'blank');
        else return bad('缺少 station_id（不知道是哪一站的紀錄），已略過', 'no_station');
      }
      var pid = pick(r, ['product_id', 'product', '產品', '產品編號']);
      var group = (pick(r, ['group_id', 'group', '組別']) || 'G01').toUpperCase();
      // 事件種類（含舊格式 status）
      var kind = '', reason = pick(r, ['reason', '原因']);
      var ek = pick(r, ['event_kind', 'kind', '類型']);
      var status = pick(r, ['status', '狀態']);
      if (ek) {
        kind = ek.toUpperCase();
        if (KINDS.indexOf(kind) < 0) return bad('event_kind 無法辨識：' + ek);
      }
      if (status) {
        var sm = /^(SCRAP|REWORK|ALERT)\s*[:：]?\s*(.*)$/i.exec(status);
        if (sm) { if (!ek) kind = sm[1].toUpperCase(); if (!reason) reason = sm[2].trim(); }
        else if (!ek) kind = 'PRODUCTION';
      }
      if (!kind) kind = 'PRODUCTION';
      if (kind === 'PRODUCTION') reason = '';
      // 場次
      var round = null, rv = pick(r, ['round_id', 'round', '場次']);
      if (rv) {
        round = normRound(rv);
        if (!round) return bad('round_id 無法辨識：' + rv);
      } else {
        var tm = /^TEST(\d*)-/i.exec(pid);
        round = tm ? 'T' + (tm[1] ? parseInt(tm[1], 10) : 1) : 'OFFICIAL';
      }
      // 時間
      var st = parseTime(pick(r, ['start_time', 'start', '開始時間']));
      var ft = parseTime(pick(r, ['finish_time', 'end_time', 'finish', '完工時間', '結束時間']));
      var dv = pick(r, ['duration_sec', 'duration', '工時']);
      var du = dv === '' ? NaN : parseFloat(dv);
      if (isNaN(st) && isNaN(ft)) return bad('缺少或無法解析 start_time / finish_time');
      if (isNaN(st)) { if (isNaN(du)) return bad('缺少 start_time 且無 duration_sec'); st = ft - du * 1000; }
      if (isNaN(ft)) { if (isNaN(du)) return bad('缺少 finish_time 且無 duration_sec'); ft = st + du * 1000; }
      if (ft < st) {
        if (!isNaN(du) && du > 0) {
          ft = st + du * 1000;
          note('fixed', 'time_fixed', 'finish_time 早於 start_time，已改用 start_time + duration_sec（' + round2(du) + ' 秒）重算完工時間');
        } else {
          var t0 = st; st = ft; ft = t0;
          note('fixed', 'time_swapped', 'finish_time 早於 start_time 且無工時，已將開始／完工時間對調');
        }
      }
      if (isNaN(du) || du < 0) du = (ft - st) / 1000;
      var id = pick(r, ['id', 'event_id']);
      if (!id) id = 'imp_' + group + '_' + round + '_' + (pid || 'NA') + '_' + sid + '_' + st + '_' + kind;
      events.push({
        id: id, group_id: group, round_id: round, product_id: pid, station_id: sid,
        start_time: isoOf(st), finish_time: isoOf(ft), duration_sec: round2(du),
        event_kind: kind, reason: reason
      });
    });
    return { events: events, errors: errors, issues: issues };
  }

  function mergeEvents(ds, events) {
    var out = { configs: ds && ds.configs ? ds.configs : {}, events: [] };
    var seen = {};
    ((ds && ds.events) || []).concat(events || []).forEach(function (e) {
      if (e && e.id != null && seen[e.id]) return;
      if (e && e.id != null) seen[e.id] = 1;
      out.events.push(e);
    });
    return out;
  }

  // ---------- 清單 / 設定 ----------
  function listGroups(ds) {
    var set = {};
    Object.keys(ds.configs || {}).forEach(function (k) { set[k.split('|')[0]] = 1; });
    (ds.events || []).forEach(function (e) { set[e.group_id] = 1; });
    return Object.keys(set).sort();
  }
  function listRounds(ds, group) {
    var set = {};
    Object.keys(ds.configs || {}).forEach(function (k) {
      var p = k.split('|');
      if (p[0] === group && p[1] !== '*') set[p[1]] = 1;
    });
    (ds.events || []).forEach(function (e) { if (e.group_id === group) set[e.round_id] = 1; });
    return Object.keys(set).sort(function (a, b) { return roundSortKey(a) - roundSortKey(b); });
  }

  /* 資料沒有附流程設定時，從資料本身推斷「誰接誰」，不再依編號硬串成 ST01→ST02→…
   * 規則：同一個產品編號，若 A 站「完工」都早於 B 站「開工」（≥ 80% 的共同產品），A 就是 B 的前段；
   *       再去掉可經由中間站到達的關係（只留直接相連）。
   * 例：G03 每支椅腳在 ST01~ST04 同時開工 → 彼此無先後；ST05 都在四站完工後才開工 → ST01~ST04 → ST05 → ST06 → ST07。
   * 推不出來（例如沒有產品編號）且工站剛好是 ST01~ST07 → 用基準流程（ST01~ST04 → ST05 → ST06 → ST07）。 */
  var BASELINE_EDGES = [['ST01', 'ST05'], ['ST02', 'ST05'], ['ST03', 'ST05'], ['ST04', 'ST05'], ['ST05', 'ST06'], ['ST06', 'ST07'], ['ST07', null]];
  function inferConfig(ds, group, round) {
    var ids = {}, byProd = {};
    (ds.events || []).forEach(function (e) {
      // 全線警示（ALERT、station_id = ALL）不是工站，不放進拓撲
      if (e.group_id !== group || e.round_id !== round || e.event_kind === 'ALERT' || e.station_id === 'ALL') return;
      ids[e.station_id] = 1;
      if (e.event_kind !== 'PRODUCTION' || !e.product_id) return;
      var p = byProd[e.product_id] || (byProd[e.product_id] = {});
      var st = ms(e.start_time), fn = ms(e.finish_time);
      var x = p[e.station_id] || (p[e.station_id] = { s: st, f: fn });
      x.s = Math.min(x.s, st); x.f = Math.max(x.f, fn);
    });
    var list = Object.keys(ids).sort();
    function mk(edges) {
      return {
        stations: list.map(function (id) { return { station_id: id, station_name: id, wip_limit: 0, init_wip: 0, supply_mode: 'INFINITE' }; }),
        flow_edges: edges.map(function (e) { return { from: e[0], to: e[1] }; })
      };
    }
    // 先後關係
    var before = {};
    list.forEach(function (a) { before[a] = {}; });
    var TOL = 2000; // 容許 2 秒誤差（不同手機時間差）
    list.forEach(function (a) {
      list.forEach(function (b) {
        if (a === b) return;
        var both = 0, ok = 0;
        Object.keys(byProd).forEach(function (pid) {
          var pa = byProd[pid][a], pb = byProd[pid][b];
          if (!pa || !pb) return;
          both++; if (pa.f <= pb.s + TOL) ok++;
        });
        if (both >= 2 && ok / both >= 0.8) before[a][b] = 1;
      });
    });
    var edges = [];
    list.forEach(function (a) {
      list.forEach(function (b) {
        if (!before[a][b]) return;
        // 只留直接相連：不存在 c 使 a→c→b
        var via = list.some(function (c) { return c !== a && c !== b && before[a][c] && before[c][b]; });
        if (!via) edges.push([a, b]);
      });
    });
    var hasAny = edges.length > 0;
    // 沒有下游的站 → 終點
    list.forEach(function (a) { if (!edges.some(function (e) { return e[0] === a; })) edges.push([a, null]); });
    var exits = edges.filter(function (e) { return e[1] === null; }).length;
    if (hasAny && exits === 1) return mk(edges);
    if (list.join(',') === 'ST01,ST02,ST03,ST04,ST05,ST06,ST07') return mk(BASELINE_EDGES);
    if (hasAny) return mk(edges);
    // 最後手段：只有一站或無法判斷時，各站獨立送往終點（不硬串）
    return mk(list.map(function (id) { return [id, null]; }));
  }

  function getConfig(ds, group, round) {
    var cfgs = ds.configs || {};
    function chainFor(g) {
      var keys = [g + '|' + round], n = roundNo(round);
      if (n != null) { for (var i = n - 1; i >= 1; i--) keys.push(g + '|T' + i); }
      else if (round === 'OFFICIAL') { for (var j = 10; j >= 1; j--) keys.push(g + '|T' + j); }
      keys.push(g + '|*');
      return keys;
    }
    var keys = chainFor(group);
    var own = group + '|' + round;
    // 本組沒有任何流程設定時，先從本場次資料推斷，不要借用 G01 的流程
    var hasOwnData = (ds.events || []).some(function (e) { return e.group_id === group && e.round_id === round; });
    if (group !== 'G01' && !hasOwnData) keys = keys.concat(chainFor('G01'));
    for (var i = 0; i < keys.length; i++) {
      var c = cfgs[keys[i]];
      if (c && c.stations && c.stations.length) {
        return {
          stations: clone(c.stations), flow_edges: clone(c.flow_edges || []),
          inherited_from: keys[i] === own ? null : keys[i]
        };
      }
    }
    var inf = inferConfig(ds, group, round);
    inf.inherited_from = 'inferred';
    return inf;
  }

  // ---------- 分析 ----------
  function emptyKpi() {
    return {
      totalWip: 0, bottleneck: null, bottleneckCT: 0, overLimitCount: 0, leadTimeSec: 0,
      lineUtilization: 0, lineBalance: 0, defectRate: 0, reworkRate: 0, scrapRate: 0,
      outputSets: 0, spanSec: 0, taktSec: 0, steadyIntervalSec: 0, eventCount: 0
    };
  }

  function analyze(ds, group, round) {
    var cfg = getConfig(ds, group, round);
    var CFG = CONFIG;
    var evs = (ds.events || []).filter(function (e) { return e.group_id === group && e.round_id === round; })
      .map(function (e) { return { e: e, s: ms(e.start_time), f: ms(e.finish_time) }; })
      .filter(function (x) { return isFinite(x.s) && isFinite(x.f); });
    evs.sort(function (a, b) { return (a.f - b.f) || (a.s - b.s); });
    var events = evs.map(function (x) { return x.e; });

    // 拓撲
    var byId = {}, st = [];
    cfg.stations.forEach(function (s) {
      var o = {
        station_id: s.station_id, station_name: s.station_name || s.station_id, layer: 0,
        upstream: [], downstream: [], qty: 0, reworkQty: 0, scrapQty: 0, alertQty: 0,
        avgCT: 0, minCT: 0, maxCT: 0, cvCT: 0, runSum: 0, waitSum: 0, avgWait: 0, utilization: 0,
        overtimeQty: 0, wipNow: null, wipMax: 0, wipAvg: 0,
        wip_limit: num(s.wip_limit, 0), supply_mode: s.supply_mode === 'FINITE' ? 'FINITE' : 'INFINITE',
        overLimit: false, state: 'idle', isBottleneck: false
      };
      o.init_wip = num(s.init_wip, 0);
      byId[o.station_id] = o; st.push(o);
    });
    cfg.flow_edges.forEach(function (e) {
      if (e.to && byId[e.from] && byId[e.to]) {
        if (byId[e.from].downstream.indexOf(e.to) < 0) byId[e.from].downstream.push(e.to);
        if (byId[e.to].upstream.indexOf(e.from) < 0) byId[e.to].upstream.push(e.from);
      }
    });
    for (var pass = 0; pass < st.length; pass++) {
      var changed = false;
      st.forEach(function (s) {
        s.upstream.forEach(function (u) {
          if (byId[u].layer + 1 > s.layer && byId[u].layer + 1 <= st.length) { s.layer = byId[u].layer + 1; changed = true; }
        });
      });
      if (!changed) break;
    }

    // 事件分組
    var per = {};
    st.forEach(function (s) { per[s.station_id] = { prod: [], all: [], starts: [], fins: [] }; });
    var valid = [];
    evs.forEach(function (x) {
      var e = x.e, s = byId[e.station_id];
      if (!s) return;
      var P = per[e.station_id];
      if (e.event_kind === 'ALERT') { s.alertQty++; return; }
      valid.push(x);
      P.all.push(x);
      if (e.event_kind === 'PRODUCTION') {
        s.qty++; P.prod.push(x); P.fins.push(x.f); P.starts.push(x.s);
      } else if (e.event_kind === 'REWORK') s.reworkQty++;
      else if (e.event_kind === 'SCRAP') { s.scrapQty++; P.starts.push(x.s); } // [HOOK] 報廢件計入開工累計（已消耗上游一件）
    });
    st.forEach(function (s) { per[s.station_id].starts.sort(function (a, b) { return a - b; }); per[s.station_id].fins.sort(function (a, b) { return a - b; }); });

    var lineStart = valid.length ? Math.min.apply(null, valid.map(function (x) { return x.s; })) : null;
    var lineEnd = valid.length ? Math.max.apply(null, valid.map(function (x) { return x.f; })) : null;
    var gapMs = CFG.gapThresholdSec * 1000;

    // CT / 等待
    st.forEach(function (s) {
      var P = per[s.station_id];
      var cts = P.prod.map(function (x) { return (x.f - x.s) / 1000; })
        .map(function (d, i) { var dd = num(P.prod[i].e.duration_sec, d); return dd; })
        .filter(function (d) { return d >= CFG.outlierMinSec; });
      if (cts.length) {
        s.avgCT = mean(cts); s.minCT = Math.min.apply(null, cts); s.maxCT = Math.max.apply(null, cts);
        var v = mean(cts.map(function (d) { return (d - s.avgCT) * (d - s.avgCT); }));
        s.cvCT = s.avgCT > 0 ? Math.sqrt(v) / s.avgCT : 0;
        s.runSum = sum(cts);
        s.overtimeQty = cts.filter(function (d) { return d > CFG.overtimeFactor * s.avgCT; }).length; // [HOOK]
      }
      var all = P.all.slice().sort(function (a, b) { return a.s - b.s; });
      var prevF = lineStart, gaps = [];
      all.forEach(function (x) {
        if (prevF != null) {
          var g = x.s - prevF;
          if (g > 0 && g < gapMs) gaps.push(g / 1000); // [HOOK] 等待計入規則
        }
        prevF = prevF == null ? x.f : Math.max(prevF, x.f);
      });
      s.waitSum = sum(gaps);
      s.avgWait = gaps.length ? s.waitSum / gaps.length : 0;
      var denom = s.runSum + s.waitSum;
      s.utilization = denom > 0 ? s.runSum / denom * 100 : 0;
    });

    // WIP 時間軸
    var tset = {};
    valid.forEach(function (x) { tset[x.s] = 1; tset[x.f] = 1; });
    var times = Object.keys(tset).map(Number).sort(function (a, b) { return a - b; });
    function wipAt(s, t) {
      var P = per[s.station_id];
      var started = countLE(P.starts, t);
      if (!s.upstream.length) {
        if (s.supply_mode === 'INFINITE') return null;
        return Math.max(0, s.init_wip - started);
      }
      var m = Infinity;
      s.upstream.forEach(function (u) { m = Math.min(m, countLE(per[u].fins, t)); });
      return Math.max(0, s.init_wip + m - started);
    }
    var points = [], gaps = [], x = 0, prevT = null;
    var CS = CFG.collapsedGapSec;
    times.forEach(function (t) {
      if (prevT != null) {
        var dt = (t - prevT) / 1000;
        if (t - prevT > gapMs) { gaps.push({ atX: x, fromT: prevT, toT: t, durSec: dt }); x += CS; }
        else x += dt;
      }
      var by = {}, total = 0;
      st.forEach(function (s) { var w = wipAt(s, t); by[s.station_id] = w; if (w != null) total += w; });
      points.push({ t: t, x: round2(x), total: total, byStation: by });
      prevT = t;
    });
    // 修正：atX 取四捨五入後同值
    gaps.forEach(function (g) { g.atX = round2(g.atX); });

    // WIP 統計
    st.forEach(function (s) {
      var isInfSrc = !s.upstream.length && s.supply_mode === 'INFINITE';
      if (isInfSrc) { s.wipNow = null; return; }
      if (!points.length) { s.wipNow = wipAt(s, -Infinity); s.wipMax = s.wipNow; s.wipAvg = s.wipNow; }
      else {
        var mx = 0, area = 0, w = 0;
        points.forEach(function (p, i) {
          var v = p.byStation[s.station_id];
          if (v > mx) mx = v;
          if (i + 1 < points.length) { var dx = points[i + 1].x - p.x; area += v * dx; w += dx; }
        });
        s.wipNow = points[points.length - 1].byStation[s.station_id];
        s.wipMax = mx;
        s.wipAvg = w > 0 ? area / w : s.wipNow;
      }
      s.overLimit = s.wip_limit > 0 && s.wipMax > s.wip_limit; // [HOOK] 超標定義
    });

    // In/Out
    var srcs = st.filter(function (s) { return !s.upstream.length; });
    var exits = st.filter(function (s) { return !s.downstream.length; });
    var inOut = points.map(function (p) {
      var cin = 0, cout = 0;
      srcs.forEach(function (s) { cin += countLE(per[s.station_id].starts, p.t); });
      exits.forEach(function (s) { cout += countLE(per[s.station_id].fins, p.t); });
      return { x: p.x, t: p.t, cumIn: cin, cumOut: cout, diff: cin - cout };
    });

    // KPI
    var kpi = emptyKpi();
    kpi.eventCount = events.length;
    var active = st.filter(function (s) { return s.qty > 0 && s.avgCT > 0; });
    var bn = null;
    active.forEach(function (s) { if (!bn || s.avgCT > bn.avgCT) bn = s; });
    if (bn) { bn.isBottleneck = true; kpi.bottleneck = bn.station_id; kpi.bottleneckCT = bn.avgCT; }
    kpi.totalWip = sum(st.map(function (s) { return s.wipNow == null ? 0 : s.wipNow; }));
    kpi.overLimitCount = st.filter(function (s) { return s.overLimit; }).length;
    var sumCT = sum(active.map(function (s) { return s.avgCT; }));
    kpi.lineBalance = bn ? sumCT / (active.length * bn.avgCT) * 100 : 0; // [HOOK] 線平衡率
    kpi.lineUtilization = mean(active.map(function (s) { return s.utilization; }));
    var P = sum(st.map(function (s) { return s.qty; })), R = sum(st.map(function (s) { return s.reworkQty; })), S = sum(st.map(function (s) { return s.scrapQty; }));
    var tot = P + R + S;
    if (tot > 0) { kpi.defectRate = (R + S) / tot * 100; kpi.reworkRate = R / tot * 100; kpi.scrapRate = S / tot * 100; }
    kpi.outputSets = sum(exits.map(function (s) { return s.qty; }));
    kpi.spanSec = valid.length ? (lineEnd - lineStart) / 1000 : 0;
    kpi.taktSec = kpi.outputSets > 0 ? kpi.spanSec / kpi.outputSets : 0;
    var exitFins = [];
    exits.forEach(function (s) { exitFins = exitFins.concat(per[s.station_id].fins); });
    exitFins.sort(function (a, b) { return a - b; });
    var last5 = exitFins.slice(-5);
    if (last5.length >= 2) {
      var iv = [];
      for (var i = 1; i < last5.length; i++) iv.push((last5[i] - last5[i - 1]) / 1000);
      kpi.steadyIntervalSec = mean(iv);
    }
    kpi.leadTimeSec = kpi.totalWip * kpi.taktSec + sumCT; // [HOOK] Little's Law 近似

    // 狀態燈號
    var drained = kpi.totalWip === 0;
    function blockedBy(d) { // 下游是否滿載
      if (!d || d.wip_limit <= 0 || d.wipNow == null) return false;
      return drained ? d.wipAvg >= d.wip_limit * CFG.blockAvgRatio : d.wipNow >= d.wip_limit; // [HOOK]
    }
    function starved(s) {
      if (!s.upstream.length || s.wipNow == null) return false;
      return drained ? (s.wipAvg < CFG.starveAvgWip && s.qty > 0) : s.wipNow === 0; // [HOOK]
    }
    st.forEach(function (s) {
      var hasData = s.qty + s.reworkQty + s.scrapQty > 0;
      if (!hasData) s.state = 'idle';
      else if (s.downstream.some(function (d) { return blockedBy(byId[d]); })) s.state = 'blocked';
      else if (s.isBottleneck) s.state = 'bottleneck'; // 依 B 站優先序：阻塞 → 瓶頸 → 等料
      else if (starved(s)) s.state = 'starved';
      else if (s.utilization < CFG.lowUtilPct) s.state = 'low';
      else s.state = 'ok';
    });

    // 柏拉圖
    var pm = {};
    events.forEach(function (e) {
      if (e.event_kind !== 'REWORK' && e.event_kind !== 'SCRAP') return;
      var rs = e.reason || '未註明', k = e.event_kind + '|' + rs;
      pm[k] = pm[k] || { reason: rs, kind: e.event_kind, count: 0 };
      pm[k].count++;
    });
    var pareto = Object.keys(pm).map(function (k) { return pm[k]; }).sort(function (a, b) { return b.count - a.count; });
    var ptot = sum(pareto.map(function (p) { return p.count; })), cum = 0;
    pareto.forEach(function (p) { cum += p.count; p.cumPct = ptot ? round2(cum / ptot * 100) : 0; });

    var alerts = events.filter(function (e) { return e.event_kind === 'ALERT'; })
      .map(function (e) { return { station_id: e.station_id, finish_time: e.finish_time, reason: e.reason || '' }; });

    return {
      group: group, round: round, events: events, stations: st, kpi: kpi,
      wipTimeline: { points: points, gaps: gaps }, inOut: inOut, pareto: pareto, alerts: alerts
    };
  }

  // ---------- 匯出 ----------
  function csvCell(v) {
    var s = v == null ? '' : String(v);
    return /[",\n\r\t]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function exportEventsCSV(events) {
    var cols = ['id', 'group_id', 'round_id', 'product_id', 'station_id', 'start_time', 'finish_time', 'duration_sec', 'event_kind', 'reason'];
    var out = [cols.join(',')];
    (events || []).forEach(function (e) { out.push(cols.map(function (c) { return csvCell(e[c]); }).join(',')); });
    return '\uFEFF' + out.join('\r\n') + '\r\n';
  }
  function exportWipCSV(a) {
    var ids = a.stations.map(function (s) { return s.station_id; });
    var out = [['time', 'x_sec', 'total'].concat(ids).join(',')];
    a.wipTimeline.points.forEach(function (p) {
      out.push([isoOf(p.t), p.x, p.total].concat(ids.map(function (id) {
        var v = p.byStation[id]; return v == null ? '' : v;
      })).join(','));
    });
    return '\uFEFF' + out.join('\r\n') + '\r\n';
  }
  function exportRelayJSON(ds, group, round, a) {
    var cfg = getConfig(ds, group, round);
    var obj = {
      version: '3.0',
      meta: { group_id: group, round_id: round, exported_at: new Date().toISOString(), inherited_from: cfg.inherited_from, generator: 'ie_chair_dashboard' },
      stations: cfg.stations,
      flow_edges: cfg.flow_edges,
      events: a.events,
      wip_snapshots: a.wipTimeline.points.map(function (p) {
        return { time: isoOf(p.t), x: p.x, total: p.total, by_station: p.byStation };
      }),
      kpi: a.kpi
    };
    return JSON.stringify(obj, null, 2);
  }

  root.IEData = {
    CONFIG: CONFIG, escapeHTML: escapeHTML, generateSample: generateSample,
    parseTable: parseTable, rowsToEvents: rowsToEvents, mergeEvents: mergeEvents,
    listGroups: listGroups, listRounds: listRounds, getConfig: getConfig, analyze: analyze,
    exportEventsCSV: exportEventsCSV, exportWipCSV: exportWipCSV, exportRelayJSON: exportRelayJSON,
    utils: { mean: mean, sum: sum, countLE: countLE, roundSortKey: roundSortKey, makeRng: makeRng, round2: round2 }
  };
})(typeof window !== 'undefined' ? window : this);
