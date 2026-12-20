/* IE Chair 監控中心 — liveqr.js：「⏱ 現場實作」的 📱 QR 掃碼模式（正式現場用）
 * 流程與老師版相同：各工站放 QR 桌牌 → 學生用手機掃描 → timer.html 計時並寫入 Supabase → 本頁從雲端即時讀回，
 * 用「工站順序圖＋在製品」看板呈現每站的半成品、可開工、累計完工、站後待領與燈號。
 * 組別／場次跟著最上方的選單（預設 G03・T1）。window.IELiveQR = { render }
 */
(function () {
  'use strict';
  var timer = null, qrLib = null, lastQrKey = '';

  function $(id) { return document.getElementById(id); }
  function esc(s) { return window.IEData.escapeHTML(s); }
  function f1(v, d) { return (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d == null ? 1 : d); }
  function mmss(sec) { sec = Math.max(0, Math.floor(sec || 0)); var m = Math.floor(sec / 60), s = sec % 60; return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s; }
  function lab(r) { return r === 'OFFICIAL' ? '正式實作' : '第 ' + String(r).replace('T', '') + ' 次測試'; }
  function clock(t) { return new Date(t).toLocaleTimeString('zh-TW', { hour12: false }); }

  function loadQrLib() {
    if (window.QRCode) return Promise.resolve();
    if (qrLib) return qrLib;
    qrLib = new Promise(function (ok, bad) {
      var s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js';
      s.onload = ok; s.onerror = function () { qrLib = null; bad(new Error('QR 產生器載入失敗')); };
      document.head.appendChild(s);
    });
    return qrLib;
  }
  function timerUrl(g, r, st) {
    var u = new URL('timer.html', location.href); u.search = ''; u.hash = '';
    var p = new URLSearchParams();
    p.set('group', g); p.set('station', st.station_id); p.set('round', r === 'OFFICIAL' ? 'OFFICIAL' : String(r).replace('T', ''));
    if (!st.upstream.length) p.set('is_root', '1');
    else { p.set('sub_init', st.init_wip || 0); if (st.wip_limit > 0) p.set('max_wip', st.wip_limit); }
    u.search = p.toString();
    return u.href;
  }

  // 依事件算每站的數字（與 QR 計時同口徑：初始備料＋上游完工 − 本站開工）
  function board(a) {
    var o = {};
    a.stations.forEach(function (s) { o[s.station_id] = { fin: 0, started: 0, ctSum: 0, n: 0, last: 0, lastCT: 0 }; });
    a.events.forEach(function (e) {
      var x = o[e.station_id]; if (!x) return;
      var f = Date.parse(e.finish_time);
      if (e.event_kind === 'PRODUCTION') { x.fin++; x.started++; x.n++; x.ctSum += +e.duration_sec || 0; if (f > x.last) { x.last = f; x.lastCT = +e.duration_sec || 0; } }
      else if (e.event_kind === 'SCRAP') x.started++;
    });
    a.stations.forEach(function (s) {
      var x = o[s.station_id];
      x.source = !s.upstream.length;
      x.wip = x.source ? null : Math.max(0, (s.init_wip || 0) + Math.min.apply(null, s.upstream.map(function (u) { return o[u].fin; })) - x.started);
      x.avgCT = x.n ? x.ctSum / x.n : 0;
    });
    a.stations.forEach(function (s) {
      var x = o[s.station_id];
      x.blockedBy = s.downstream.filter(function (d) { var ds = a.stations.filter(function (z) { return z.station_id === d; })[0]; return ds && ds.wip_limit > 0 && o[d].wip >= ds.wip_limit; });
      x.state = x.blockedBy.length ? 'blocked' : (!x.source && x.wip <= 0) ? 'starved' : 'ready';
    });
    return o;
  }

  function skeleton(box) {
    box.innerHTML =
      '<section class="card"><div class="card-head"><h2 id="lqTitle">📱 QR 掃碼現場實作</h2>' +
      '<div class="row-btns" style="margin:0"><a id="lqQrPage" class="btn small" target="_blank" rel="noopener">🖨️ QR 桌牌頁（設定料號／列印）</a>' +
      '<label class="field"><input id="lqAuto" type="checkbox" checked> 每 5 秒自動更新</label><button id="lqNow" class="btn small primary" type="button">↻ 立即更新</button></div></div>' +
      '<ol class="lq-steps"><li>在「🛠 管理中心」切換全線實作模式（第幾次測試／正式實作）。</li><li>按「QR 桌牌頁」列印各站 QR 桌牌，放到對應工站（同工站代號的桌牌可重複使用）。</li><li>各站同學用手機掃 QR → 計時頁按開始／完成，資料直接寫入 Supabase。</li><li>這一頁（可投影到大螢幕）即時顯示每站在製品與燈號；組別／場次用最上方選單切換。</li></ol>' +
      '<div id="lqStatus" class="valid"></div></section>' +
      '<section class="card live-board"><div class="card-head"><h2>1. 工站順序圖與在製品（WIP）即時看板</h2><span class="muted small" id="lqUpd"></span></div>' +
      '<div id="lqKpi" class="kpi-grid"></div><div id="lqBoard" class="lv-stations"></div></section>' +
      '<div class="grid-2"><section class="card"><div class="card-head"><h2>即時 WIP 時間軸</h2></div><div class="chart-box"><canvas id="lqCvWip"></canvas></div></section>' +
      '<section class="card"><div class="card-head"><h2>即時 CT／等待／稼動率</h2></div><div class="chart-box"><canvas id="lqCvCT"></canvas></div></section></div>' +
      '<section class="card"><details id="lqQrBox" open><summary><b>各站 QR Code</b>（手機掃描即開啟該站計時頁）</summary><div id="lqQr" class="lq-qr"></div></details></section>';
    $('lqNow').addEventListener('click', function () { pull(true); });
    $('lqAuto').addEventListener('change', schedule);
  }

  function pull(manual) {
    var S = window.IEApp && window.IEApp.state;
    if (!S) return;
    if (S.source === 'cloud' && window.IEApp.syncCloud) window.IEApp.syncCloud();
    else if (manual) window.IEApp.toast('目前不是雲端資料，無法即時更新');
  }
  function schedule() {
    if (timer) { clearInterval(timer); timer = null; }
    if (!$('lqAuto') || !$('lqAuto').checked) return;
    timer = setInterval(function () {
      var v = $('view-live'), b = $('lqBoard');
      if (!v || v.hidden || !b || !b.offsetParent || document.hidden) return;
      pull(false);
    }, 5000);
  }

  function render(box) {
    if (!box) return;
    if (!$('lqBoard')) { skeleton(box); schedule(); }
    var S = window.IEApp && window.IEApp.state;
    if (!S || !S.group) { $('lqStatus').innerHTML = '尚無資料。'; return; }
    var g = S.group, r = S.round || 'T1', a = S.analysis || window.IEData.analyze(S.ds, g, r), now = Date.now();
    $('lqTitle').textContent = '📱 QR 掃碼現場實作：' + g + '・' + lab(r);
    $('lqQrPage').href = 'qrcode.html?group=' + encodeURIComponent(g) + '&lock=1';
    var cloud = S.source === 'cloud';
    $('lqStatus').className = 'valid ' + (cloud ? 'ok' : 'warn');
    $('lqStatus').innerHTML = cloud
      ? '☁ 已連線 Supabase，讀取 ' + esc(g) + '・' + esc(lab(r)) + ' 的掃碼紀錄。' + (a.kpi.eventCount ? '' : '目前還沒有紀錄：請各站掃 QR 開始計時。')
      : '⚠ 目前顯示的是' + (S.source === 'sample' ? '範例' : '匯入') + '資料，不是雲端即時資料。到「資料來源」按「連線並同步」即可連回 Supabase（Claude 裡的預覽頁無法連外，請用 GitHub 上的網站）。';
    $('lqUpd').textContent = S.updatedAt ? '更新：' + clock(S.updatedAt) : '';

    var o = board(a), k = a.kpi;
    var starts = a.events.map(function (e) { return Date.parse(e.start_time); }).filter(isFinite);
    var t0 = starts.length ? Math.min.apply(null, starts) : 0;
    var lastAct = Math.max.apply(null, a.stations.map(function (s) { return o[s.station_id].last; }).concat([0]));
    var liveNow = lastAct && now - lastAct < 15 * 60 * 1000; // 15 分鐘內有完工 → 視為進行中
    var bn = k.bottleneck;
    function kp(cls, l, v, u) { return '<div class="kpi ' + cls + '"><div class="lbl">' + l + '</div><div class="val">' + v + '<small>' + (u || '') + '</small></div></div>'; }
    $('lqKpi').innerHTML = kp('info', liveNow ? '經過時間' : '生產跨度', t0 ? mmss(((liveNow ? now : lastAct) - t0) / 1000) : '—') +
      kp('ok', '完成（出口站）', k.outputSets, ' 套') + kp('info', '實際節拍', k.outputSets ? f1(k.taktSec) : '—', ' 秒/套') +
      kp('warn', '全線在製品', k.totalWip, ' 件') + kp('purple', '瓶頸站', bn || '—', bn ? ' ' + f1(k.bottleneckCT) + 's' : '') +
      kp('info', '最後完工', lastAct ? clock(lastAct) : '—', liveNow ? ' 🔴 進行中' : '');

    // 與生產監控相同的「工站順序圖與在製品（WIP）即時看板」
    if (a.stations.length) window.IEFlowBoard.render($('lqBoard'), a);
    else $('lqBoard').innerHTML = '<div class="empty">這個組別／場次還沒有工站流程，請先到「管理中心」設定流程圖。</div>';

    try { window.IECharts.renderWipTimeline($('lqCvWip'), a); window.IECharts.renderCTUtil($('lqCvCT'), a); } catch (e) { console.error(e); }

    // QR（組別／場次／流程沒變就不重畫）
    var qrKey = g + '|' + r + '|' + a.stations.map(function (s) { return s.station_id + s.upstream.join('+') + s.init_wip + '/' + s.wip_limit; }).join(',');
    if (qrKey !== lastQrKey) {
      lastQrKey = qrKey;
      $('lqQr').innerHTML = a.stations.map(function (s) {
        var url = timerUrl(g, r, s);
        return '<div class="lq-card"><div class="lq-code" data-url="' + esc(url) + '"></div><b>' + esc(g) + '・' + esc(s.station_id) + '</b><div class="muted small">' + esc(s.station_name !== s.station_id ? s.station_name : '') + '</div>' +
          '<div class="small">' + (s.upstream.length ? '需前置工站：' + esc(s.upstream.join(' + ')) + '<br>站前初始備料 ' + (s.init_wip || 0) + ' 套・WIP 上限 ' + (s.wip_limit > 0 ? s.wip_limit : '不限') : '🔧 獨立工站：自己製作 → 送往 ' + esc(s.downstream.join('、') || '終點')) + '</div>' +
          '<a class="small" href="' + esc(url) + '" target="_blank" rel="noopener">開啟計時頁 ❯</a></div>';
      }).join('');
      loadQrLib().then(function () {
        Array.prototype.forEach.call(document.querySelectorAll('#lqQr .lq-code'), function (el) {
          el.innerHTML = ''; new window.QRCode(el, { text: el.getAttribute('data-url'), width: 132, height: 132, correctLevel: window.QRCode.CorrectLevel.M });
        });
      }).catch(function () { Array.prototype.forEach.call(document.querySelectorAll('#lqQr .lq-code'), function (el) { el.textContent = 'QR 載入失敗'; }); });
    }
  }

  window.IELiveQR = { render: render };
})();
