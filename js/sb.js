/* 共用 Supabase REST 讀寫層（資料庫設定見 js/config.js）
 * window.IESB = { url(), key(), headers(extra), get(path), getAll(table, query), post(table, body, opts),
 *                 patch(path, body), del(path), rpc(fn, args) }
 * path 例：'station_wip?group_id=eq.G01&station_id=eq.ST01_LIMIT&select=id'
 * 失敗一律 throw Error（訊息含 HTTP 狀態與伺服器回應前 200 字）。
 */
(function () {
  'use strict';
  function cfg() {
    var c = window.IECloud ? window.IECloud.getSettings() : null;
    var k = window.IE_CONFIG || {};
    return c || { url: k.supabaseUrl || '', key: k.supabaseKey || '' };
  }
  function base() { return cfg().url.replace(/\/+$/, '') + '/rest/v1/'; }
  function headers(extra) {
    var k = cfg().key, h = { apikey: k, Authorization: 'Bearer ' + k };
    if (extra) Object.keys(extra).forEach(function (n) { h[n] = extra[n]; });
    return h;
  }
  // 測試開關：網址帶 ?dryrun=1 時攔下所有寫入（只記錄、不送出），方便安全測試管理功能
  var DRYRUN = /[?&]dryrun=1\b/.test(location.search);
  var dryLog = [];
  function req(method, path, body, extraHeaders) {
    if (DRYRUN && method !== 'GET') {
      dryLog.push({ method: method, path: path, body: body });
      console.warn('[dryrun] 已攔截寫入', method, path, body);
      return Promise.resolve(method === 'POST' ? [] : null);
    }
    if (!cfg().url || !cfg().key) return Promise.reject(new Error('尚未設定資料庫：請在 js/config.js 填入 Supabase URL 與 publishable key'));
    var h = headers(extraHeaders);
    if (body !== undefined) h['Content-Type'] = 'application/json';
    return fetch(base() + path, { method: method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' })
      .then(function (r) {
        return r.text().then(function (t) {
          if (!r.ok) throw new Error(method + ' ' + path.split('?')[0] + ' 失敗 (HTTP ' + r.status + ')：' + t.slice(0, 200));
          if (!t) return null;
          try { return JSON.parse(t); } catch (e) { return t; }
        });
      });
  }
  function getAll(table, query) {
    var out = [];
    function page(off) {
      return req('GET', table + '?' + (query ? query + '&' : '') + 'limit=1000&offset=' + off).then(function (rows) {
        rows = rows || []; out = out.concat(rows);
        return rows.length === 1000 && off < 99000 ? page(off + 1000) : out;
      });
    }
    return page(0);
  }
  window.IESB = {
    url: function () { return cfg().url; },
    key: function () { return cfg().key; },
    headers: headers,
    get: function (path) { return req('GET', path); },
    getAll: getAll,
    // opts.prefer 例：'return=representation' 或 'resolution=merge-duplicates'
    post: function (table, body, opts) { return req('POST', table, body, opts && opts.prefer ? { Prefer: opts.prefer } : undefined); },
    patch: function (path, body) { return req('PATCH', path, body); },
    del: function (path) { return req('DELETE', path); },
    rpc: function (fn, args) { return req('POST', 'rpc/' + fn, args || {}); },
    dryrun: DRYRUN, dryLog: dryLog
  };
})();
