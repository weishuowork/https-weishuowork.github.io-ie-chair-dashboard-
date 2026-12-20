/* IE Chair 監控中心 — sim.js（V3 新增）：「🧪 What-if 模擬」頁
 *
 * 離散事件模擬（Discrete-Event Simulation, DES）：
 *   - 每站作業時間 ~ Gamma(平均 = 實測 CT，變異係數 = 實測 CV)；CV 很小時視為固定時間。
 *   - 站前緩衝（半成品）有容量上限；下游滿了，上游做好的件放不下 → 「被擋住」（Blocking After Service）。
 *   - 有多個上游的站（合流／組裝）要每個上游各來一件才能開工。
 *   - 每站可設人數（平行作業）；可設報廢率（做完後依機率報廢，不往下游）。
 *   - 來源站各投入 N 件，跑到全部完成為止；重複 R 次取平均（固定亂數種子，結果可重現）。
 *
 * What-if：① 瓶頸加速 ② 瓶頸（或任一站）加人 ③ 緩衝要放多少 ④ 標準化作業（降低變異）⑤ 品質改善（報廢歸零）
 * window.IESim = { simulate, replicate, modelFromData, render }
 */
(function () {
  'use strict';
  var charts = {};
  var ST = { base: null, scen: null, key: '', N: 0, R: 20 };

  function $(id) { return document.getElementById(id); }
  function esc(s) { return window.IEData.escapeHTML(s); }
  function f1(v, d) { return (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d == null ? 1 : d); }
  function mmss(sec) { sec = Math.round(sec || 0); var m = Math.floor(sec / 60), s = sec % 60; return m + ':' + (s < 10 ? '0' : '') + s; }
  function pctChg(a, b) { return a ? (b / a - 1) * 100 : 0; }
  function sign(v, d) { return (v > 0 ? '+' : '') + f1(v, d == null ? 0 : d); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function css(v, d) { var x = getComputedStyle(document.documentElement).getPropertyValue(v).trim(); return x || d; }
  function chart(id, cfg) {
    var cv = $(id); if (!cv || typeof Chart === 'undefined') return;
    if (charts[id]) charts[id].destroy();
    Chart.defaults.color = css('--muted', '#64748b');
    cfg.options = cfg.options || {}; cfg.options.maintainAspectRatio = false; cfg.options.animation = false;
    charts[id] = new Chart(cv.getContext('2d'), cfg);
  }

  /* ================= 模擬引擎 ================= */
  function makeRng(seed) {
    var r = window.IEData.utils.makeRng(seed);
    return r;
  }
  function gamma(k, rng) {
    if (k < 1) return gamma(k + 1, rng) * Math.pow(Math.max(1e-12, rng()), 1 / k);
    var d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
    for (var guard = 0; guard < 1000; guard++) {
      var x = rng.normal(0, 1), v = 1 + c * x;
      if (v <= 0) continue;
      v = v * v * v;
      var u = Math.max(1e-12, rng());
      if (u < 1 - 0.0331 * x * x * x * x) return d * v;
      if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
    }
    return k;
  }
  function sampleTime(mean, cv, rng) {
    if (!(mean > 0)) return 0;
    if (!(cv > 0.02)) return mean;
    var k = 1 / (cv * cv);
    return gamma(k, rng) * mean / k;
  }

  // model = { stations:[{id,name,ct,cv,servers,scrap,cap}], edges:[{from,to}], N }
  //   cap：站前緩衝上限（最多可排隊幾件）；null 或 <0 = 無上限；0 = 不放半成品（只能直接交給空著的下游）
  function simulate(model, seed) {
    var rng = makeRng(seed);
    var n = model.stations.length, idx = {};
    model.stations.forEach(function (s, i) { idx[s.id] = i; });
    var edges = [], ins = [], outs = [];
    for (var i = 0; i < n; i++) { ins.push([]); outs.push([]); }
    model.edges.forEach(function (e) {
      if (e.to == null || idx[e.from] == null || idx[e.to] == null) return;
      var cap = model.stations[idx[e.to]].cap;
      var E = { from: idx[e.from], to: idx[e.to], q: [], cap: (cap == null || cap < 0) ? Infinity : cap, area: 0, max: 0 };
      edges.push(E); ins[E.to].push(E); outs[E.from].push(E);
    });
    var N = Math.max(1, model.N | 0);
    var S = model.stations.map(function (s) {
      var k = Math.max(1, s.servers | 0), srv = [];
      for (var j = 0; j < k; j++) srv.push({ st: 'idle', item: null, t0: 0, b0: 0, done: false });
      return { def: s, srv: srv, released: 0, busyT: 0, blockedT: 0, good: 0, scrap: 0 };
    });
    var heap = [];
    function hpush(ev) { heap.push(ev); var c = heap.length - 1; while (c > 0) { var p = (c - 1) >> 1; if (heap[p].t <= heap[c].t) break; var tmp = heap[p]; heap[p] = heap[c]; heap[c] = tmp; c = p; } }
    function hpop() {
      var top = heap[0], last = heap.pop();
      if (heap.length) { heap[0] = last; var p = 0; for (;;) { var l = 2 * p + 1, r = l + 1, m = p; if (l < heap.length && heap[l].t < heap[m].t) m = l; if (r < heap.length && heap[r].t < heap[m].t) m = r; if (m === p) break; var tmp = heap[p]; heap[p] = heap[m]; heap[m] = tmp; p = m; } }
      return top;
    }
    var t = 0, lastT = 0, inSys = 0, wipArea = 0, good = 0, scrap = 0, ftSum = 0, lastExit = 0;
    function adv(nt) {
      var dt = nt - lastT;
      if (dt > 0) { wipArea += inSys * dt; edges.forEach(function (E) { E.area += E.q.length * dt; }); }
      lastT = nt; t = nt;
    }
    function idleCount(si) { var c = 0; S[si].srv.forEach(function (v) { if (v.st === 'idle') c++; }); return c; }
    function ready(si) {
      if (!ins[si].length) return S[si].released < N;
      for (var k = 0; k < ins[si].length; k++) if (!ins[si][k].q.length) return false;
      return true;
    }
    function startOne(si) {
      var st = S[si], v = null;
      for (var k = 0; k < st.srv.length; k++) if (st.srv[k].st === 'idle') { v = st.srv[k]; break; }
      if (!v || !ready(si)) return false;
      var item;
      if (!ins[si].length) { st.released++; inSys++; item = { t0: t }; }
      else {
        var t0 = Infinity;
        ins[si].forEach(function (E) { var it = E.q.shift(); if (it.t0 < t0) t0 = it.t0; });
        item = { t0: t0 };
      }
      v.st = 'busy'; v.item = item; v.t0 = t;
      hpush({ t: t + sampleTime(st.def.ct, st.def.cv, rng), si: si, v: v });
      return true;
    }
    function space(E) {
      if (E.q.length < E.cap) return true;
      // 緩衝已滿（或容量 0）：下游有空人、其他料也齊了，可以直接交手
      if (E.q.length < idleCount(E.to)) {
        for (var k = 0; k < ins[E.to].length; k++) { var o = ins[E.to][k]; if (o !== E && !o.q.length) return false; }
        return true;
      }
      return false;
    }
    function release(si, v) { // 做完的件往下游送；送不出去就被擋住
      var os = outs[si];
      if (!os.length) {
        inSys--; good++; S[si].good++; ftSum += t - v.item.t0; lastExit = t;
      } else {
        for (var k = 0; k < os.length; k++) if (!space(os[k])) return false;
        os.forEach(function (E) { E.q.push({ t0: v.item.t0 }); if (E.q.length > E.max) E.max = E.q.length; });
      }
      if (v.st === 'blocked') S[si].blockedT += t - v.b0;
      v.st = 'idle'; v.item = null;
      return true;
    }
    function settle() {
      var progress = true, loops = 0;
      while (progress && loops++ < 10000) {
        progress = false;
        for (var si = n - 1; si >= 0; si--) {
          S[si].srv.forEach(function (v) { if (v.st === 'blocked' && release(si, v)) progress = true; });
        }
        for (var sj = 0; sj < n; sj++) { while (startOne(sj)) progress = true; }
      }
    }
    settle();
    var steps = 0;
    while (heap.length && steps++ < 2e6) {
      var ev = hpop();
      adv(ev.t);
      var st = S[ev.si], v = ev.v;
      st.busyT += t - v.t0;
      if (st.def.scrap > 0 && rng() < st.def.scrap) {
        inSys--; scrap++; st.scrap++; v.st = 'idle'; v.item = null;
      } else if (!release(ev.si, v)) { v.st = 'blocked'; v.b0 = t; }
      settle();
    }
    var T = lastExit || t || 1;
    return {
      makespan: T, good: good, scrap: scrap, thPerHr: good / T * 3600, avgFT: good ? ftSum / good : 0, wipAvg: wipArea / T,
      stations: S.map(function (s, i) {
        var k = s.srv.length, q = ins[i].reduce(function (a, E) { return a + E.area; }, 0) / T;
        var busy = Math.min(1, s.busyT / (k * T)), blk = Math.min(1 - busy, s.blockedT / (k * T));
        return { id: s.def.id, name: s.def.name, busy: busy, blocked: blk, starved: Math.max(0, 1 - busy - blk), qAvg: q, qMax: ins[i].reduce(function (a, E) { return Math.max(a, E.max); }, 0) };
      })
    };
  }

  function replicate(model, R, seed0) {
    R = Math.max(1, R | 0); seed0 = seed0 || 20261220;
    var runs = []; for (var r = 0; r < R; r++) runs.push(simulate(model, seed0 + r * 7919));
    function avg(f) { return runs.reduce(function (a, x) { return a + f(x); }, 0) / R; }
    var ms = runs.map(function (x) { return x.makespan; }), m = avg(function (x) { return x.makespan; });
    var sd = R > 1 ? Math.sqrt(ms.reduce(function (a, x) { return a + (x - m) * (x - m); }, 0) / (R - 1)) : 0;
    var out = {
      R: R, makespan: m, makespanCI: 1.96 * sd / Math.sqrt(R), good: avg(function (x) { return x.good; }), scrap: avg(function (x) { return x.scrap; }),
      thPerHr: avg(function (x) { return x.thPerHr; }), avgFT: avg(function (x) { return x.avgFT; }), wipAvg: avg(function (x) { return x.wipAvg; }),
      stations: runs[0].stations.map(function (s0, i) {
        return { id: s0.id, name: s0.name, busy: avg(function (x) { return x.stations[i].busy; }), blocked: avg(function (x) { return x.stations[i].blocked; }),
          starved: avg(function (x) { return x.stations[i].starved; }), qAvg: avg(function (x) { return x.stations[i].qAvg; }), qMax: Math.max.apply(null, runs.map(function (x) { return x.stations[i].qMax; })) };
      })
    };
    var bi = 0; out.stations.forEach(function (s, i) { if (s.busy > out.stations[bi].busy) bi = i; });
    out.bottleneck = out.stations[bi]; out.bnIndex = bi;
    return out;
  }

  /* ================= 從實測資料建立模型 ================= */
  function modelFromData(ds, group, round, a) {
    var m = window.IEMetrics.compute(ds, group, round, a);
    var reworkDur = {};
    a.events.forEach(function (e) { if (e.event_kind === 'REWORK') { var r = reworkDur[e.station_id] || (reworkDur[e.station_id] = { n: 0, t: 0 }); r.n++; r.t += +e.duration_sec || 0; } });
    var stations = a.stations.map(function (s) {
      var x = m.stations.filter(function (y) { return y.station_id === s.station_id; })[0] || {};
      var rw = reworkDur[s.station_id], extra = rw && s.qty ? rw.t / s.qty : 0; // 重工時間平均攤到每件
      return {
        id: s.station_id, name: s.station_name, ct: +((x.mean || s.avgCT || 30) + extra).toFixed(2), cv: +Math.max(0.05, x.cv || 0.15).toFixed(2),
        servers: 1, scrap: +((s.scrapQty / Math.max(1, s.qty + s.scrapQty)) || 0).toFixed(3), cap: s.wip_limit > 0 ? s.wip_limit : -1,
        measured: { ct: x.mean || 0, cv: x.cv || 0, n: x.n || 0, extra: extra }
      };
    });
    var edges = []; a.stations.forEach(function (s) { s.downstream.forEach(function (d) { edges.push({ from: s.station_id, to: d }); }); });
    return { stations: stations, edges: edges, N: Math.max(4, Math.min(200, a.kpi.outputSets || 10)), actual: { span: m.effSpanSec, output: a.kpi.outputSets, thPerHr: m.thPerHr } };
  }

  /* ================= 畫面 ================= */
  function skeleton(root) {
    root.innerHTML =
      '<section class="card sim-head"><div class="card-head"><h2 id="simTitle">🧪 What-if 模擬（數位孿生）</h2>' +
      '<div class="ctrl"><label class="field">模擬套數 N <input id="simN" type="number" min="1" max="500" style="width:70px"></label>' +
      '<label class="field">重複次數 R <input id="simR" type="number" min="1" max="200" style="width:64px"></label>' +
      '<button id="simRerun" class="btn primary small" type="button">↻ 重新模擬</button></div></div>' +
      '<p class="hint">用實測的每站平均 CT 與變異，在電腦裡跑同一條產線 R 次，再改條件（加速、加人、放半成品…）看結果怎麼變。先看下方「孿生驗證」確認模型和實際差不多，再相信 What-if 的結論。</p>' +
      '<div id="simValid" class="banner-box"></div></section>' +

      '<section class="card"><div class="card-head"><h2>① 假如瓶頸站變快，產出會怎樣？</h2><span class="muted small" id="w1sub"></span></div>' +
      '<div class="grid-2 tight"><div class="chart-box"><canvas id="cvW1"></canvas></div><div id="w1txt" class="sim-text"></div></div></section>' +

      '<section class="card"><div class="card-head"><h2>② 站前半成品（緩衝）要放多少？</h2><label class="field">放在哪一站前面 <select id="w2st"></select></label></div>' +
      '<div class="grid-2 tight"><div class="chart-box"><canvas id="cvW2"></canvas></div><div id="w2txt" class="sim-text"></div></div></section>' +

      '<section class="card"><div class="card-head"><h2>③ 多一個人，放在哪一站最有效？</h2><span class="muted small">每站各試一次「＋1 人」</span></div>' +
      '<div class="grid-2 tight"><div class="chart-box"><canvas id="cvW3"></canvas></div><div id="w3txt" class="sim-text"></div></div></section>' +

      '<section class="card scen-card"><div class="card-head"><h2>🛠 自訂情境：組合多個改善，與現況比較</h2>' +
      '<div class="row-btns"><button id="scReset" class="btn small" type="button">↺ 還原實測值</button><button id="scRun" class="btn primary small" type="button">▶ 執行比較</button></div></div>' +
      '<div class="presets">' +
      '<label class="preset"><input type="checkbox" id="pSpeed"> 🐢 瓶頸加速 <input id="pSpeedV" type="range" min="5" max="60" step="5" value="20"> <b id="pSpeedL">20%</b></label>' +
      '<label class="preset"><input type="checkbox" id="pStaff"> 👥 瓶頸加 1 人</label>' +
      '<label class="preset"><input type="checkbox" id="pCV"> 🎯 標準化作業（所有站變異減半）</label>' +
      '<label class="preset"><input type="checkbox" id="pQual"> 🔧 品質改善（報廢歸零）</label>' +
      '<label class="preset"><input type="checkbox" id="pBuf"> 📦 每站前緩衝上限設為 <input id="pBufV" type="number" min="0" max="20" value="2" style="width:52px"> 件</label>' +
      '</div>' +
      '<div class="table-scroll"><table class="tbl" id="scTable"></table></div>' +
      '<p class="hint">表格可直接改數字（灰字為實測值）。緩衝上限留空或 −1＝無上限。勾選的快捷改善會在表格數值之上再套用。</p>' +
      '<div id="scKpi" class="kpi-grid" style="margin-top:10px"></div>' +
      '<div class="chart-box" style="margin-top:10px"><canvas id="cvScen"></canvas></div>' +
      '<div id="scTxt" class="sim-text"></div></section>' +

      '<section class="card"><details><summary><b>📐 模擬模型與假設</b></summary><ul class="assume">' +
      '<li>作業時間服從 Gamma 分配：平均＝實測 CT（含攤提的重工時間），變異係數 CV＝實測標準差 ÷ 平均（最低 0.05）。</li>' +
      '<li>站前緩衝上限＝資料中的 WIP 上限（0／未設定＝無上限）。下游滿了，上游做好的件放不下就「被擋住」。</li>' +
      '<li>合流站（有多個上游）要每個上游各有一件才能開工；報廢率＝報廢件數 ÷（生產＋報廢）。</li>' +
      '<li>不考慮換手、休息、缺料等突發停頓，所以模擬通常比實際快；兩者的差距可以解讀成「非作業造成的損失」。</li>' +
      '<li>每個情境用相同的亂數種子（共同亂數），比較時差異來自條件改變而不是運氣。</li></ul></details></section>';

    $('simRerun').addEventListener('click', function () { ST.N = +$('simN').value || ST.N; ST.R = +$('simR').value || ST.R; runAll(); });
    $('w2st').addEventListener('change', function () { runW2(); });
    $('pSpeedV').addEventListener('input', function () { $('pSpeedL').textContent = $('pSpeedV').value + '%'; });
    $('scReset').addEventListener('click', function () { ST.scen = clone(ST.base); ['pSpeed', 'pStaff', 'pCV', 'pQual', 'pBuf'].forEach(function (id) { $(id).checked = false; }); renderScenTable(); runScenario(); });
    $('scRun').addEventListener('click', function () { readScenTable(); runScenario(); });
    $('scTable').addEventListener('change', function () { readScenTable(); });
  }

  function baseModel() { var m = clone(ST.base); m.N = ST.N; return m; }

  function render() {
    var root = $('view-sim'); if (!root || root.hidden) return;
    if (!$('simN')) skeleton(root);
    var S = window.IEApp && window.IEApp.state;
    if (!S || !S.analysis || !S.analysis.stations.some(function (s) { return s.qty > 0; })) {
      $('simValid').innerHTML = '<div class="empty">尚無可模擬的資料。<button class="btn primary" type="button" data-open-import>📥 匯入 CSV</button></div>'; return;
    }
    var key = S.group + '|' + S.round + '|' + S.ds.events.length;
    if (key !== ST.key) {
      ST.key = key;
      ST.base = modelFromData(S.ds, S.group, S.round, S.analysis);
      ST.scen = clone(ST.base);
      ST.N = ST.base.N;
      $('simN').value = ST.N; $('simR').value = ST.R;
      $('simTitle').textContent = '🧪 What-if 模擬：' + S.group + '・' + (S.round === 'OFFICIAL' ? '正式' : S.round);
      $('w2st').innerHTML = '<option value="all">全部工站（每站前同一個上限）</option>' + ST.base.stations.map(function (s, i) {
        var hasUp = ST.base.edges.some(function (e) { return e.to === s.id; });
        return hasUp ? '<option value="' + i + '">' + esc(s.id + ' ' + (s.name !== s.id ? s.name : '')) + '</option>' : '';
      }).join('');
      renderScenTable();
      runAll();
    }
  }

  function runAll() {
    $('simValid').innerHTML = '<div class="muted">模擬中…</div>';
    setTimeout(function () {
      var b = replicate(baseModel(), ST.R);
      ST.baseRes = b;
      var act = ST.base.actual, sameN = ST.N === act.output;
      var err = sameN && act.span ? pctChg(act.span, b.makespan) : null;
      $('simValid').innerHTML = '<div class="valid ' + (err == null ? '' : Math.abs(err) <= 15 ? 'ok' : 'warn') + '">' +
        '<b>孿生驗證：</b>用實測數據模擬做 ' + ST.N + ' 套，平均需 <b>' + mmss(b.makespan) + '</b>（±' + mmss(b.makespanCI) + '），產出率 ' + f1(b.thPerHr) + ' 套/時，模擬瓶頸 ' + esc(b.bottleneck.id) + '（忙碌 ' + f1(b.bottleneck.busy * 100, 0) + '%）。' +
        (err == null ? '（實際產出 ' + act.output + ' 套，把 N 設成 ' + act.output + ' 可直接比較）' :
          '實際有效生產時間 ' + mmss(act.span) + '，' + (err < 0 ? '模擬快了 ' + f1(-err, 0) + '%' : '模擬慢了 ' + f1(err, 0) + '%') + '。' +
          (Math.abs(err) <= 15 ? '差距不大，模型可信。' : err < 0 ? '實際比模擬慢很多 → 現場有作業以外的損失（換手、停頓、找料），這些不在 CT 裡。' : '模擬較慢，可能實測 CV 偏大（含少數異常長的紀錄）。')) + '</div>';
      runW1(); runW2(); runW3(); runScenario();
    }, 20);
  }

  // ① 瓶頸加速掃描
  function runW1() {
    var base = baseModel(), bi = ST.baseRes.bnIndex, bnS = base.stations[bi];
    var pts = [0, 10, 20, 30, 40, 50, 60].map(function (p) {
      var m = clone(base); m.stations[bi].ct = bnS.ct * (1 - p / 100);
      var r = replicate(m, ST.R); return { p: p, th: r.thPerHr, ms: r.makespan, bn: r.bottleneck.id, bnBusy: r.bottleneck.busy, ct: m.stations[bi].ct };
    });
    $('w1sub').textContent = '目前瓶頸：' + bnS.id + '（CT ' + f1(bnS.ct) + ' 秒' + (bnS.measured && bnS.measured.extra > 0.05 ? '，含重工攤提 ' + f1(bnS.measured.extra) + ' 秒' : '') + '）';
    chart('cvW1', {
      type: 'line',
      data: { labels: pts.map(function (x) { return x.p + '%'; }), datasets: [
        { label: '產出率（套/時）', data: pts.map(function (x) { return +x.th.toFixed(2); }), borderColor: '#2563eb', backgroundColor: pts.map(function (x) { return x.bn === bnS.id ? '#7c3aed' : '#f97316'; }), pointRadius: 6, tension: 0.2 }
      ] },
      options: { scales: { x: { title: { display: true, text: bnS.id + ' 加速幅度（CT 減少）' } }, y: { title: { display: true, text: '套/時' }, beginAtZero: false } },
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: function (c) { var x = pts[c.dataIndex]; return '產出率 ' + f1(x.th) + ' 套/時，做完 ' + mmss(x.ms) + '，瓶頸＝' + x.bn; } } } } }
    });
    var shift = pts.filter(function (x) { return x.bn !== bnS.id; })[0];
    var p20 = pts[2], gain20 = pctChg(pts[0].th, p20.th), gainMax = pctChg(pts[0].th, pts[pts.length - 1].th);
    var h = '<p>把 <b>' + esc(bnS.id) + '</b> 的 CT 從 ' + f1(bnS.ct) + ' 秒縮短 20%（→ ' + f1(p20.ct) + ' 秒），產出率 ' + f1(pts[0].th) + ' → <b>' + f1(p20.th) + '</b> 套/時（' + sign(gain20) + '%）。</p>';
    if (shift) {
      h += '<p>加速到約 <b>' + shift.p + '%</b> 時，瓶頸轉移到 <b>' + esc(shift.bn) + '</b>（圖中橘點）。之後再加速 ' + esc(bnS.id) + ' 效果變小——<b>產線速度永遠由最慢的那一站決定</b>，改善要跟著瓶頸移動。</p>';
    } else {
      h += '<p>加速 60% 以內瓶頸都還是 ' + esc(bnS.id) + '，產出率最多可提升 ' + sign(gainMax) + '%。</p>';
    }
    h += '<p class="muted small">紫點＝瓶頸仍是 ' + esc(bnS.id) + '；橘點＝瓶頸已轉移。</p>';
    $('w1txt').innerHTML = h;
  }

  // ② 緩衝掃描
  function runW2() {
    if (!ST.baseRes) return;
    var sel = $('w2st').value, base = baseModel(), all = sel === 'all', si = +sel;
    if (!all && !(si >= 0)) { $('w2txt').innerHTML = '<p class="muted">這條線沒有可設緩衝的站。</p>'; return; }
    function setCap(m, c) {
      if (all) m.stations.forEach(function (s) { if (m.edges.some(function (e) { return e.to === s.id; })) s.cap = c; });
      else m.stations[si].cap = c;
    }
    var caps = [0, 1, 2, 3, 4, 6];
    var pts = caps.map(function (c) {
      var m = clone(base); setCap(m, c); var r = replicate(m, ST.R);
      var stv = all ? r.stations.reduce(function (a, s) { return a + s.starved; }, 0) / r.stations.length : r.stations[si].starved;
      var blk = r.stations.reduce(function (a, s) { return a + s.blocked; }, 0) / r.stations.length;
      return { c: c, th: r.thPerHr, wip: r.wipAvg, ft: r.avgFT, st: stv, blk: blk };
    });
    var inf = (function () { var m = clone(base); setCap(m, -1); return replicate(m, ST.R); })();
    chart('cvW2', {
      type: 'bar',
      data: { labels: caps.map(String), datasets: [
        { label: '產出率（套/時）', data: pts.map(function (x) { return +x.th.toFixed(2); }), backgroundColor: 'rgba(37,99,235,.7)', yAxisID: 'y' },
        { label: '平均 WIP（套）', type: 'line', data: pts.map(function (x) { return +x.wip.toFixed(2); }), borderColor: '#f97316', backgroundColor: '#f97316', yAxisID: 'y1' },
        { label: '平均被擋住 %', type: 'line', data: pts.map(function (x) { return +(x.blk * 100).toFixed(1); }), borderColor: '#dc2626', backgroundColor: '#dc2626', borderDash: [5, 4], yAxisID: 'y2' }
      ] },
      options: { scales: { x: { title: { display: true, text: (all ? '每站前' : base.stations[si].id + ' 前') + '最多可放幾件' } }, y: { beginAtZero: true, title: { display: true, text: '套/時' } }, y1: { position: 'right', beginAtZero: true, grid: { drawOnChartArea: false }, title: { display: true, text: 'WIP' } }, y2: { display: false, min: 0, max: 100 } },
        plugins: { legend: { position: 'bottom', labels: { boxWidth: 10 } } } }
    });
    var mx = Math.max.apply(null, pts.map(function (x) { return x.th; }).concat([inf.thPerHr]));
    var best = pts.filter(function (x) { return x.th >= 0.97 * mx; })[0] || pts[pts.length - 1];
    var where = all ? '每一站前面' : '<b>' + esc(base.stations[si].id) + '</b> 前面';
    var spread = pctChg(pts[0].th, mx), last = pts[pts.length - 1];
    var h;
    if (spread < 3) {
      h = '<p>' + where + '放不放半成品，產出率幾乎一樣（' + f1(pts[0].th) + ' → 最多 ' + f1(mx) + ' 套/時，差 ' + f1(spread, 0) + '%）。' +
        (all ? '' : '這站上下游的速度差距夠大，不太會因為忽快忽慢而等料或被擋，') + '多放半成品只會增加 WIP 與流程時間。</p>';
    } else {
      h = '<p>' + where + '最多放 <b>' + best.c + '</b> 件半成品，產出率就能達到最大值的 ' + f1(best.th / mx * 100, 0) + '%（' + f1(best.th) + ' 套/時）；完全不放（0 件）只有 ' + f1(pts[0].th) + ' 套/時，' +
        '因為各站平均被擋住 ' + f1(pts[0].blk * 100, 0) + '% 的時間。</p>' +
        (last.c > best.c ? '<p>再放更多（' + last.c + ' 件），產出率只多 ' + f1(pctChg(best.th, last.th), 1) + '%，但平均 WIP ' + f1(best.wip, 2) + ' → ' + f1(last.wip, 2) + ' 套、流程時間 ' + mmss(best.ft) + ' → ' + mmss(last.ft) + '。</p>' : '');
    }
    h += '<p class="muted small">原理：半成品（緩衝）吸收上下游「忽快忽慢」的差異，讓下游不會等料、上游不會被擋；但緩衝不會讓瓶頸變快，所以效果有上限，放太多只會積壓在製品。</p>';
    $('w2txt').innerHTML = h;
  }

  // ③ 加人掃描
  function runW3() {
    var base = baseModel(), b0 = ST.baseRes.thPerHr;
    var pts = base.stations.map(function (s, i) { var m = clone(base); m.stations[i].servers = (m.stations[i].servers || 1) + 1; var r = replicate(m, ST.R); return { id: s.id, th: r.thPerHr, gain: pctChg(b0, r.thPerHr), bn: r.bottleneck.id }; });
    chart('cvW3', {
      type: 'bar',
      data: { labels: pts.map(function (x) { return x.id; }), datasets: [{ label: '產出率提升 %', data: pts.map(function (x) { return +x.gain.toFixed(1); }), backgroundColor: pts.map(function (x) { return x.gain >= 5 ? '#16a34a' : '#94a3b8'; }) }] },
      options: { scales: { y: { title: { display: true, text: '產出率提升 %' } } }, plugins: { legend: { display: false }, tooltip: { callbacks: { label: function (c) { var x = pts[c.dataIndex]; return '＋1 人：' + f1(x.th) + ' 套/時（' + sign(x.gain, 1) + '%），新瓶頸 ' + x.bn; } } } } }
    });
    var top = pts.slice().sort(function (p, q) { return q.gain - p.gain; })[0];
    var useless = pts.filter(function (x) { return x.gain < 2; }).map(function (x) { return x.id; });
    $('w3txt').innerHTML = '<p>多一個人放在 <b>' + esc(top.id) + '</b> 效果最好：產出率 ' + f1(b0) + ' → <b>' + f1(top.th) + '</b> 套/時（' + sign(top.gain) + '%），之後的瓶頸變成 ' + esc(top.bn) + '。</p>' +
      (useless.length ? '<p>加在 ' + esc(useless.join('、')) + ' 幾乎沒有幫助（< 2%）——非瓶頸站變快，只會讓它等更久。</p>' : '') +
      '<p class="muted small">「＋1 人」在模型中代表該站可同時做兩件（平行作業）。實務上也可能是兩人分工，讓 CT 縮短。</p>';
  }

  // 自訂情境
  function renderScenTable() {
    var b = ST.base, s = ST.scen;
    $('scTable').innerHTML = '<thead><tr><th>工站</th><th class="num">CT 秒</th><th class="num">CV</th><th class="num">人數</th><th class="num">站前緩衝上限</th><th class="num">報廢率 %</th></tr></thead><tbody>' +
      s.stations.map(function (x, i) {
        var o = b.stations[i];
        function inp(k, v, step, w) { return '<input data-i="' + i + '" data-k="' + k + '" type="number" step="' + step + '" value="' + v + '" style="width:' + w + 'px">'; }
        return '<tr><td>' + esc(x.id) + ' <span class="muted small">' + esc(x.name !== x.id ? x.name : '') + '</span></td>' +
          '<td class="num">' + inp('ct', x.ct, 0.1, 72) + ' <span class="muted small">' + f1(o.ct) + '</span></td>' +
          '<td class="num">' + inp('cv', x.cv, 0.01, 60) + ' <span class="muted small">' + f1(o.cv, 2) + '</span></td>' +
          '<td class="num">' + inp('servers', x.servers, 1, 50) + '</td>' +
          '<td class="num">' + inp('cap', x.cap < 0 ? '' : x.cap, 1, 56) + ' <span class="muted small">' + (o.cap < 0 ? '∞' : o.cap) + '</span></td>' +
          '<td class="num">' + inp('scrap', +(x.scrap * 100).toFixed(1), 0.5, 56) + '</td></tr>';
      }).join('') + '</tbody>';
  }
  function readScenTable() {
    Array.prototype.forEach.call($('scTable').querySelectorAll('input'), function (el) {
      var i = +el.getAttribute('data-i'), k = el.getAttribute('data-k'), v = el.value === '' ? NaN : +el.value, x = ST.scen.stations[i];
      if (k === 'cap') x.cap = isNaN(v) || v < 0 ? -1 : Math.round(v);
      else if (k === 'scrap') x.scrap = isNaN(v) ? 0 : Math.max(0, Math.min(0.9, v / 100));
      else if (k === 'servers') x.servers = Math.max(1, Math.round(v || 1));
      else if (!isNaN(v)) x[k] = Math.max(k === 'ct' ? 0.5 : 0, v);
    });
  }
  function scenarioModel() {
    var m = clone(ST.scen); m.N = ST.N;
    var bi = ST.baseRes ? ST.baseRes.bnIndex : 0, notes = [];
    if ($('pSpeed').checked) { var p = +$('pSpeedV').value; m.stations[bi].ct *= (1 - p / 100); notes.push(m.stations[bi].id + ' 加速 ' + p + '%'); }
    if ($('pStaff').checked) { m.stations[bi].servers += 1; notes.push(m.stations[bi].id + ' 加 1 人'); }
    if ($('pCV').checked) { m.stations.forEach(function (s) { s.cv = s.cv / 2; }); notes.push('變異減半'); }
    if ($('pQual').checked) { m.stations.forEach(function (s) { s.scrap = 0; }); notes.push('報廢歸零'); }
    if ($('pBuf').checked) { var c = Math.max(0, +$('pBufV').value || 0); m.stations.forEach(function (s) { s.cap = c; }); notes.push('緩衝上限 ' + c); }
    var changed = ST.scen.stations.some(function (s, i) { var o = ST.base.stations[i]; return s.ct !== o.ct || s.cv !== o.cv || s.servers !== o.servers || s.cap !== o.cap || s.scrap !== o.scrap; });
    if (changed) notes.push('表格自訂參數');
    return { model: m, notes: notes };
  }
  function runScenario() {
    if (!ST.baseRes) return;
    var sm = scenarioModel(), b = ST.baseRes, r = replicate(sm.model, ST.R);
    function card(lbl, bv, sv, unit, fmt, lowerBetter) {
      var d = pctChg(bv, sv), good = lowerBetter ? d < -1 : d > 1, bad = lowerBetter ? d > 1 : d < -1;
      return '<div class="kpi ' + (good ? 'ok' : bad ? 'bad' : 'info') + '"><div class="lbl">' + lbl + '</div><div class="val">' + fmt(sv) + '<small>' + unit + '</small></div><div class="sub">現況 ' + fmt(bv) + unit + '（' + sign(d) + '%）</div></div>';
    }
    $('scKpi').innerHTML =
      card('做完 ' + ST.N + ' 套所需時間', b.makespan, r.makespan, '', mmss, true) +
      card('產出率', b.thPerHr, r.thPerHr, ' 套/時', function (v) { return f1(v); }, false) +
      card('平均 WIP', b.wipAvg, r.wipAvg, ' 套', function (v) { return f1(v, 2); }, true) +
      card('平均流程時間', b.avgFT, r.avgFT, '', mmss, true) +
      card('良品數', b.good, r.good, ' 套', function (v) { return f1(v, 1); }, false) +
      '<div class="kpi purple"><div class="lbl">瓶頸</div><div class="val">' + esc(r.bottleneck.id) + '</div><div class="sub">現況 ' + esc(b.bottleneck.id) + '（忙碌 ' + f1(b.bottleneck.busy * 100, 0) + '% → ' + f1(r.bottleneck.busy * 100, 0) + '%）</div></div>';
    var lbl = []; b.stations.forEach(function (s) { lbl.push(s.id + ' 現況'); lbl.push(s.id + ' 情境'); });
    function series(k) { var a = []; b.stations.forEach(function (s, i) { a.push(+(s[k] * 100).toFixed(1)); a.push(+(r.stations[i][k] * 100).toFixed(1)); }); return a; }
    chart('cvScen', {
      type: 'bar',
      data: { labels: lbl, datasets: [
        { label: '作業中', data: series('busy'), backgroundColor: '#2563eb' },
        { label: '被擋住', data: series('blocked'), backgroundColor: '#dc2626' },
        { label: '等料／閒置', data: series('starved'), backgroundColor: '#f59e0b' }
      ] },
      options: { scales: { x: { stacked: true, ticks: { autoSkip: false, maxRotation: 60, minRotation: 45 } }, y: { stacked: true, max: 100, ticks: { callback: function (v) { return v + '%'; } } } }, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10 } } } }
    });
    $('scTxt').innerHTML = sm.notes.length
      ? '<p><b>情境：</b>' + esc(sm.notes.join('＋')) + '。做完 ' + ST.N + ' 套從 ' + mmss(b.makespan) + ' 變成 <b>' + mmss(r.makespan) + '</b>（' + sign(pctChg(b.makespan, r.makespan)) + '%），產出率 ' + sign(pctChg(b.thPerHr, r.thPerHr)) + '%，平均 WIP ' + sign(pctChg(b.wipAvg, r.wipAvg)) + '%。' +
        (r.bottleneck.id !== b.bottleneck.id ? '瓶頸從 ' + esc(b.bottleneck.id) + ' 轉移到 <b>' + esc(r.bottleneck.id) + '</b>，下一步該改善它。' : '瓶頸仍是 ' + esc(r.bottleneck.id) + '。') + '</p>'
      : '<p class="muted">勾選上方的改善項目或修改表格，再按「▶ 執行比較」。</p>';
  }

  document.addEventListener('ie:view', function (e) { if (e.detail.view === 'sim') setTimeout(render, 0); });
  document.addEventListener('ie:selection', function () { var v = $('view-sim'); if (v && !v.hidden) render(); });
  window.IESim = { simulate: simulate, replicate: replicate, modelFromData: modelFromData, render: render };
})();
