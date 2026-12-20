/* IE Chair 監控中心 — 儀表板資料讀取（Supabase REST，唯讀）
 * 只發 GET，不寫入、不刪除。
 * 對外：window.IECloud = { DEFAULTS, getSettings, saveSettings, fetchDataset }
 */
(function () {
  'use strict';

  // [HOOK] 預設連線來自 js/config.js
  var DEFAULTS = {
    url: (window.IE_CONFIG && window.IE_CONFIG.supabaseUrl) || '',
    key: (window.IE_CONFIG && window.IE_CONFIG.supabaseKey) || '',
    pollSec: 15 // [HOOK] 自動同步間隔；0 = 關閉
  };
  var LS = 'ie_cloud_v2'; // v2：改用自有資料庫，舊設定不再沿用
  var PAGE = 1000;

  function getSettings() {
    var s = {};
    try { s = JSON.parse(localStorage.getItem(LS) || '{}') || {}; } catch (e) {}
    return {
      url: s.url || DEFAULTS.url,
      key: s.key || DEFAULTS.key,
      configured: !!((s.url || DEFAULTS.url) && (s.key || DEFAULTS.key)),
      pollSec: s.pollSec == null ? DEFAULTS.pollSec : Number(s.pollSec),
      enabled: s.enabled !== false
    };
  }
  function saveSettings(s) { try { localStorage.setItem(LS, JSON.stringify(s)); } catch (e) {} }

  // 分頁抓完整張表（PostgREST Range header）
  function getAll(cfg, path) {
    var base = cfg.url.replace(/\/+$/, '') + '/rest/v1/' + path;
    var out = [];
    function page(from) {
      return fetch(base, {
        headers: {
          apikey: cfg.key, Authorization: 'Bearer ' + cfg.key,
          Range: from + '-' + (from + PAGE - 1), 'Range-Unit': 'items'
        },
        cache: 'no-store'
      }).then(function (r) {
        if (!r.ok && r.status !== 206) {
          return r.text().then(function (t) { throw new Error(path.split('?')[0] + ' HTTP ' + r.status + ' ' + t.slice(0, 120)); });
        }
        return r.json();
      }).then(function (rows) {
        if (!Array.isArray(rows)) throw new Error(path.split('?')[0] + ' 回傳格式錯誤');
        out = out.concat(rows);
        return rows.length === PAGE ? page(from + PAGE) : out;
      });
    }
    return page(0);
  }

  // station_flow / station_wip 的 group_id：G01、G01-T3、G01-OFFICIAL → Dataset config key
  function configKey(gid) {
    var m = /^(G\d+)(?:-(T\d+|OFFICIAL))?$/i.exec(String(gid || '').trim());
    if (!m) return null;
    return m[1].toUpperCase() + '|' + (m[2] ? m[2].toUpperCase() : '*');
  }

  function buildConfigs(flowRows, wipRows) {
    var configs = {};
    function cfgOf(k) { return configs[k] || (configs[k] = { stations: [], flow_edges: [], _ids: {} }); }

    flowRows.forEach(function (r) {
      var k = configKey(r.group_id); if (!k || !r.station_id) return;
      var c = cfgOf(k), id = String(r.station_id).toUpperCase();
      if (!c._ids[id]) {
        c._ids[id] = { station_id: id, station_name: r.station_name || id, wip_limit: 0, init_wip: 0, supply_mode: 'FINITE' };
        c.stations.push(c._ids[id]);
      }
      // REWORK（重工回流）連線不算正常流向邊
      if (String(r.line_type || '').toUpperCase() === 'REWORK') return;
      var nx = r.next_station_id ? String(r.next_station_id).toUpperCase() : null;
      var dup = c.flow_edges.some(function (e) { return e.from === id && e.to === nx; });
      if (!dup) c.flow_edges.push({ from: id, to: nx });
    });

    // 只有 REWORK 連線的站：視為出口站
    Object.keys(configs).forEach(function (k) {
      var c = configs[k];
      c.stations.forEach(function (s) {
        if (!c.flow_edges.some(function (e) { return e.from === s.station_id; })) c.flow_edges.push({ from: s.station_id, to: null });
      });
    });

    // 下游站若只出現在 next_station_id，也補成節點
    Object.keys(configs).forEach(function (k) {
      var c = configs[k];
      c.flow_edges.forEach(function (e) {
        if (e.to && !c._ids[e.to]) {
          c._ids[e.to] = { station_id: e.to, station_name: e.to, wip_limit: 0, init_wip: 0, supply_mode: 'FINITE' };
          c.stations.push(c._ids[e.to]);
          c.flow_edges.push({ from: e.to, to: null });
        }
      });
    });

    // station_wip：ST01 → 站前初始備料 init_wip；ST01_LIMIT → 站前 WIP 上限；其餘（ACTIVE/SHORTAGE/MODE）略過
    wipRows.forEach(function (r) {
      var k = configKey(r.group_id); if (!k || !configs[k]) return;
      var sid = String(r.station_id || '').toUpperCase(), m;
      if ((m = /^(ST\d+)_LIMIT$/.exec(sid)) && configs[k]._ids[m[1]]) {
        configs[k]._ids[m[1]].wip_limit = Math.max(0, Number(r.input_wip) || 0);
      } else if (/^ST\d+$/.test(sid) && configs[k]._ids[sid]) {
        configs[k]._ids[sid].init_wip = Math.max(0, Number(r.input_wip) || 0);
      }
    });

    // 無上游的來源站 = 無限供應（「無限 Buffer」口徑）
    Object.keys(configs).forEach(function (k) {
      var c = configs[k], hasUp = {};
      c.flow_edges.forEach(function (e) { if (e.to) hasUp[e.to] = 1; });
      c.stations.forEach(function (s) { if (!hasUp[s.station_id]) s.supply_mode = 'INFINITE'; });
      c.stations.sort(function (a, b) { return a.station_id.localeCompare(b.station_id); });
      delete c._ids;
    });
    return configs;
  }

  function fetchDataset(cfg) {
    cfg = cfg || getSettings();
    if (!cfg.url || !cfg.key) return Promise.reject(new Error('尚未設定資料庫：請在 js/config.js 填入 Supabase URL 與 publishable key'));
    var t0 = Date.now();
    return Promise.all([
      getAll(cfg, 'event?select=*&order=start_time.asc'),
      getAll(cfg, 'station_flow?select=*&order=id.asc'),
      getAll(cfg, 'station_wip?select=group_id,station_id,input_wip')
    ]).then(function (res) {
      var conv = window.IEData.rowsToEvents(res[0]);
      return {
        ds: { configs: buildConfigs(res[1], res[2]), events: conv.events },
        errors: conv.errors,
        raw: { events: res[0].length, flows: res[1].length, wips: res[2].length },
        ms: Date.now() - t0
      };
    });
  }

  window.IECloud = { DEFAULTS: DEFAULTS, getSettings: getSettings, saveSettings: saveSettings, fetchDataset: fetchDataset, _configKey: configKey };
})();
