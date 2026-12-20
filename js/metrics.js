/* IE Chair 監控中心 — metrics.js（V3 新增）
 * 在 IEData.analyze() 的結果上，再算「進階分析」需要的指標，並自動產生文字發現。
 * window.IEMetrics = { settings, saveSettings, compute, compareRounds, findings, FORMULAS }
 *
 * 新增指標（參考別組「智椅工坊」並補上我們原本沒有的）：
 *   - 目標組數與達成率、KPI 門檻燈號（線平衡 ≥85%、稼動 ≥65%、CT ≤ 目標節拍）
 *   - 各站時間分配：作業中／等料（上游沒給料）／被下游擋住／有料未開工
 *   - CT 分佈：P5、中位數、P95、95% 信賴區間、變異係數 CV
 *   - 學習曲線：CT 隨件數的趨勢（越做越快？）
 *   - 流程時間 FT、產出率（套/小時）、Little's Law 檢核（WIP ≈ TH × FT）、流程效率
 *   - 場次比較（同一組 T1~T10／正式）
 */
(function () {
  'use strict';
  var LS = 'ie_targets_v1';
  var D = function () { return window.IEData; };

  /* ---------- 設定（存在瀏覽器） ---------- */
  var DEFAULTS = { lbTarget: 85, utilTarget: 65, ctTarget: 0, goals: {} };
  function settings() {
    var s = {};
    try { s = JSON.parse(localStorage.getItem(LS) || '{}') || {}; } catch (e) {}
    return {
      lbTarget: s.lbTarget == null ? DEFAULTS.lbTarget : +s.lbTarget,
      utilTarget: s.utilTarget == null ? DEFAULTS.utilTarget : +s.utilTarget,
      ctTarget: s.ctTarget == null ? DEFAULTS.ctTarget : +s.ctTarget,   // 0 = 用目標組數換算
      goals: s.goals || {}                                               // { 'G01|T1': { sets: 4, minutes: 30 } }
    };
  }
  function saveSettings(s) { try { localStorage.setItem(LS, JSON.stringify(s)); } catch (e) {} }

  /* ---------- 統計小工具 ---------- */
  function mean(a) { if (!a.length) return 0; var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s / a.length; }
  function sd(a) { if (a.length < 2) return 0; var m = mean(a), v = 0; a.forEach(function (x) { v += (x - m) * (x - m); }); return Math.sqrt(v / (a.length - 1)); }
  function quantile(sorted, q) {
    if (!sorted.length) return 0;
    var pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }
  // t 分配 0.975 分位（df 1~30），之後用 1.96
  var T975 = [0, 12.71, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];
  function tcrit(df) { return df >= 1 && df <= 30 ? T975[df] : 1.96; }
  function linreg(ys) { // x = 1..n
    var n = ys.length; if (n < 3) return { slope: 0, r2: 0 };
    var xm = (n + 1) / 2, ym = mean(ys), sxy = 0, sxx = 0, syy = 0;
    ys.forEach(function (y, i) { var dx = i + 1 - xm, dy = y - ym; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; });
    var slope = sxx ? sxy / sxx : 0;
    return { slope: slope, r2: (sxx && syy) ? (sxy * sxy) / (sxx * syy) : 0 };
  }
  function countLE(arr, v) { var lo = 0, hi = arr.length; while (lo < hi) { var m = (lo + hi) >> 1; if (arr[m] <= v) lo = m + 1; else hi = m; } return lo; }
  function ms(s) { return Date.parse(s); }

  /* ---------- 主計算 ---------- */
  function compute(ds, group, round, a) {
    a = a || D().analyze(ds, group, round);
    var CFG = D().CONFIG, gapMs = CFG.gapThresholdSec * 1000;
    var byId = {}; a.stations.forEach(function (s) { byId[s.station_id] = s; });
    var per = {};
    a.stations.forEach(function (s) { per[s.station_id] = { all: [], prod: [], starts: [], fins: [] }; });
    a.events.forEach(function (e) {
      var P = per[e.station_id]; if (!P || e.event_kind === 'ALERT') return;
      var x = { e: e, s: ms(e.start_time), f: ms(e.finish_time) };
      if (!isFinite(x.s) || !isFinite(x.f)) return;
      P.all.push(x);
      if (e.event_kind === 'PRODUCTION') { P.prod.push(x); P.fins.push(x.f); P.starts.push(x.s); }
      else if (e.event_kind === 'SCRAP') P.starts.push(x.s);
    });
    Object.keys(per).forEach(function (k) {
      var P = per[k];
      P.all.sort(function (p, q) { return p.s - q.s; }); P.prod.sort(function (p, q) { return p.s - q.s; });
      P.starts.sort(function (p, q) { return p - q; }); P.fins.sort(function (p, q) { return p - q; });
    });
    var allX = []; Object.keys(per).forEach(function (k) { allX = allX.concat(per[k].all); });
    var lineStart = allX.length ? Math.min.apply(null, allX.map(function (x) { return x.s; })) : 0;
    var lineEnd = allX.length ? Math.max.apply(null, allX.map(function (x) { return x.f; })) : 0;

    // 空窗（>門檻，可能是休息或兩次實作混在同一場次）
    var gaps = (a.wipTimeline && a.wipTimeline.gaps) || [];
    var gapSec = gaps.reduce(function (t, g) { return t + g.durSec; }, 0);
    var spanSec = a.kpi.spanSec, effSpanSec = Math.max(0, spanSec - gapSec);

    function wipAt(d, t) { // 站 d 前面排隊的件數（與 data.js 同口徑）
      var started = countLE(per[d.station_id].starts, t);
      if (!d.upstream.length) return null;
      var m = Infinity; d.upstream.forEach(function (u) { m = Math.min(m, countLE(per[u].fins, t)); });
      return Math.max(0, (d.init_wip || 0) + m - started);
    }

    // 各站
    var stations = a.stations.map(function (s) {
      var P = per[s.station_id];
      var cts = P.prod.map(function (x) { var d = parseFloat(x.e.duration_sec); return isFinite(d) ? d : (x.f - x.s) / 1000; })
        .filter(function (d) { return d >= CFG.outlierMinSec; });
      var sorted = cts.slice().sort(function (p, q) { return p - q; });
      var m = mean(cts), s1 = sd(cts), n = cts.length;
      var half = Math.floor(n / 2);
      var lr = linreg(cts);
      // 時間分配
      var busy = 0, starved = 0, blocked = 0, idle = 0, prevF = lineStart, k = 0;
      P.all.forEach(function (x) {
        busy += Math.max(0, (x.f - x.s) / 1000);
        var isStart = x.e.event_kind !== 'REWORK';
        var ready = -Infinity;
        if (isStart && s.upstream.length) {
          var need = k - (s.init_wip || 0); // 第 k 件（0 起算）需要上游完成第 need+1 件
          if (need >= 0) {
            ready = -Infinity;
            s.upstream.forEach(function (u) { var f = per[u].fins; ready = Math.max(ready, need < f.length ? f[need] : x.s); });
          }
        }
        if (isStart) k++;
        var g = x.s - prevF;
        if (g > 0 && g < gapMs) {
          var st = Math.min(g, Math.max(0, ready - prevF));
          starved += st / 1000;
          var rest = g - st;
          if (rest > 0) {
            // 有料但沒開工：取這段時間的中點，看下游是否已達 WIP 上限
            var mid = prevF + st + rest / 2, blk = false;
            s.downstream.forEach(function (dId) {
              var d = byId[dId]; if (!d || !(d.wip_limit > 0)) return;
              var w = wipAt(d, mid); if (w != null && w >= d.wip_limit) blk = true;
            });
            if (blk) blocked += rest / 1000; else idle += rest / 1000;
          }
        }
        prevF = Math.max(prevF, x.f);
      });
      var tot = busy + starved + blocked + idle;
      return {
        station_id: s.station_id, name: s.station_name, isBottleneck: s.isBottleneck, upstream: s.upstream,
        n: n, mean: m, sd: s1, cv: m ? s1 / m : 0,
        min: sorted[0] || 0, max: sorted[n - 1] || 0,
        p5: quantile(sorted, 0.05), p25: quantile(sorted, 0.25), p50: quantile(sorted, 0.5), p75: quantile(sorted, 0.75), p95: quantile(sorted, 0.95),
        ciLo: n > 1 ? m - tcrit(n - 1) * s1 / Math.sqrt(n) : m, ciHi: n > 1 ? m + tcrit(n - 1) * s1 / Math.sqrt(n) : m,
        cts: cts, slope: lr.slope, r2: lr.r2,
        firstHalf: half >= 2 ? mean(cts.slice(0, half)) : 0, secondHalf: half >= 2 ? mean(cts.slice(n - half)) : 0,
        busy: busy, starved: starved, blocked: blocked, idle: idle,
        busyPct: tot ? busy / tot * 100 : 0, starvedPct: tot ? starved / tot * 100 : 0,
        blockedPct: tot ? blocked / tot * 100 : 0, idlePct: tot ? idle / tot * 100 : 0,
        wipAvg: s.wipAvg, wipMax: s.wipMax, reworkQty: s.reworkQty, scrapQty: s.scrapQty, qty: s.qty,
        overtimeQty: s.overtimeQty, utilization: s.utilization
      };
    });

    // 流程時間（依產品編號追蹤）
    var exits = a.stations.filter(function (s) { return !s.downstream.length; }).map(function (s) { return s.station_id; });
    var firstStart = {}, exitFin = {};
    a.events.forEach(function (e) {
      if (!e.product_id || e.event_kind === 'ALERT') return;
      var s0 = ms(e.start_time), f0 = ms(e.finish_time);
      if (firstStart[e.product_id] == null || s0 < firstStart[e.product_id]) firstStart[e.product_id] = s0;
      if (e.event_kind === 'PRODUCTION' && exits.indexOf(e.station_id) >= 0) exitFin[e.product_id] = Math.max(exitFin[e.product_id] || 0, f0);
    });
    function gapInside(t0, t1) { var g = 0; gaps.forEach(function (x) { if (x.fromT >= t0 && x.toT <= t1) g += x.toT - x.fromT; }); return g; }
    var products = Object.keys(exitFin).map(function (p) {
      var raw = exitFin[p] - firstStart[p];
      return { pid: p, start: firstStart[p], end: exitFin[p], ft: Math.max(0, raw - gapInside(firstStart[p], exitFin[p])) / 1000 };
    }).sort(function (p, q) { return p.end - q.end; });
    var avgFT = mean(products.map(function (p) { return p.ft; }));
    var output = a.kpi.outputSets;
    var thPerSec = effSpanSec > 0 ? output / effSpanSec : 0;
    // 系統內平均件數（實測，時間加權，扣除空窗）
    var measuredL = 0;
    if (products.length && effSpanSec > 0) measuredL = products.reduce(function (t, p) { return t + p.ft; }, 0) / effSpanSec;
    var sumCT = stations.reduce(function (t, s) { return t + (s.n ? s.mean : 0); }, 0);
    var flowEff = avgFT > 0 ? Math.min(100, sumCT / avgFT * 100) : 0;

    // 目標
    var set = settings(), key = group + '|' + round, goal = set.goals[key] || {};
    var targetSets = +goal.sets || 0, targetMin = +goal.minutes || 0;
    var ctTarget = set.ctTarget > 0 ? set.ctTarget : (targetSets && targetMin ? targetMin * 60 / targetSets : 0);
    var remaining = targetSets ? Math.max(0, targetSets - output) : 0;
    var bnCT = a.kpi.bottleneckCT || 0;

    return {
      group: group, round: round, analysis: a, stations: stations,
      lineStart: lineStart, lineEnd: lineEnd, gaps: gaps, gapSec: gapSec, spanSec: spanSec, effSpanSec: effSpanSec,
      output: output, thPerHr: thPerSec * 3600, taktEff: output ? effSpanSec / output : 0,
      products: products, avgFT: avgFT, littleL: thPerSec * avgFT, measuredL: measuredL,
      sumCT: sumCT, flowEff: flowEff,
      goal: { sets: targetSets, minutes: targetMin, achievedPct: targetSets ? Math.min(100, output / targetSets * 100) : null,
        remaining: remaining, etaSec: remaining && bnCT ? remaining * Math.max(bnCT, output ? effSpanSec / output : 0) : 0 },
      targets: { lb: set.lbTarget, util: set.utilTarget, ct: ctTarget }
    };
  }

  /* ---------- 場次比較 ---------- */
  function compareRounds(ds, group) {
    return D().listRounds(ds, group).map(function (r) {
      var a = D().analyze(ds, group, r), m = compute(ds, group, r, a), k = a.kpi;
      var bn = a.stations.filter(function (s) { return s.isBottleneck; })[0];
      return {
        round: r, events: k.eventCount, output: k.outputSets, effSpanSec: m.effSpanSec, takt: m.taktEff,
        thPerHr: m.thPerHr, bottleneck: bn ? bn.station_name + '（' + bn.station_id + '）' : '—', bnId: bn ? bn.station_id : null,
        bnCT: k.bottleneckCT, lb: k.lineBalance, util: k.lineUtilization, defect: k.defectRate,
        avgFT: m.avgFT, flowEff: m.flowEff, wipAvg: a.stations.reduce(function (t, s) { return t + (s.wipAvg || 0); }, 0), gaps: m.gaps.length
      };
    });
  }

  /* ---------- 自動發現（文字） ---------- */
  function f1(v, d) { return (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d == null ? 1 : d); }
  function mmss(sec) { sec = Math.round(sec || 0); var m = Math.floor(sec / 60), s = sec % 60; return m + ' 分 ' + (s < 10 ? '0' : '') + s + ' 秒'; }
  function nm(s) { return (s.name && s.name !== s.station_id) ? s.name + '（' + s.station_id + '）' : s.station_id; }

  function findings(m, rounds) {
    var out = [], a = m.analysis, k = a.kpi;
    var act = m.stations.filter(function (s) { return s.n > 0; });
    if (!act.length) return [{ level: 'info', icon: 'ℹ️', title: '資料不足', detail: '這個場次沒有可計算 CT 的生產紀錄。' }];
    var byCT = act.slice().sort(function (p, q) { return q.mean - p.mean; });
    var bn = byCT[0], second = byCT[1];

    // 1 瓶頸
    var takt = m.taktEff, steady = k.steadyIntervalSec;
    var t1 = '瓶頸是 ' + nm(bn) + '：平均 CT ' + f1(bn.mean) + ' 秒';
    var d1 = second ? '比第二慢的 ' + nm(second) + '（' + f1(second.mean) + ' 秒）多 ' + f1((bn.mean / second.mean - 1) * 100, 0) + '%。' : '';
    if (steady > 0) {
      d1 += '產線穩定後（最後幾套的完工間隔）每 ' + f1(steady) + ' 秒出一套，' + (steady <= bn.mean * 1.25 ? '和瓶頸 CT 接近 → 整條線的速度就是被瓶頸卡住。' : '比瓶頸 CT 慢不少 → 除了瓶頸，還有等料／換手／停頓在拖慢產線。');
      if (takt > steady * 1.3) d1 += '整體平均節拍 ' + f1(takt) + ' 秒比較長，是因為一開始要先把產線「填滿」：第一套要經過所有站才會出來。';
    } else if (takt > 0) d1 += '平均每 ' + f1(takt) + ' 秒產出一套（已扣除空窗）。';
    out.push({ level: 'bad', icon: '🐢', title: t1, detail: d1, tag: '瓶頸' });

    // 2 線平衡
    var fast = byCT[byCT.length - 1];
    if (k.lineBalance) {
      var lvl = k.lineBalance >= m.targets.lb ? 'good' : 'warn';
      out.push({ level: lvl, icon: '⚖️', title: '線平衡率 ' + f1(k.lineBalance) + '%（目標 ≥ ' + m.targets.lb + '%）',
        detail: '最快的 ' + nm(fast) + ' 只要 ' + f1(fast.mean) + ' 秒，最慢的瓶頸要 ' + f1(bn.mean) + ' 秒，相差 ' + f1(bn.mean - fast.mean) + ' 秒。' +
          (lvl === 'warn' ? '代表有 ' + f1(100 - k.lineBalance, 0) + '% 的人力時間花在等待，可把瓶頸的部分動作移到快的站（工作重新分配）。' : '各站工作量分配平均。'), tag: '平衡' });
    }

    // 3 等料 / 被擋
    var st = act.filter(function (s) { return s.upstream.length; }).sort(function (p, q) { return q.starvedPct - p.starvedPct; })[0];
    if (st && st.starvedPct >= 15) {
      out.push({ level: 'warn', icon: '⏳', title: nm(st) + ' 有 ' + f1(st.starvedPct, 0) + '% 時間在等上游的料',
        detail: '上游 ' + st.upstream.join('、') + ' 供料跟不上，這站人員在空等。瓶頸下游的站通常會出現這個現象；這段時間是「瓶頸造成的浪費」，不是這站做太慢。', tag: '等料' });
    }
    var bl = act.slice().sort(function (p, q) { return q.blockedPct - p.blockedPct; })[0];
    if (bl && bl.blockedPct >= 10) {
      out.push({ level: 'warn', icon: '🚧', title: nm(bl) + ' 有 ' + f1(bl.blockedPct, 0) + '% 時間被下游擋住',
        detail: '下游站前的在製品已達 WIP 上限，這站做好了也放不下去。可以考慮放寬下游的 WIP 上限，或加快下游（見 What-if 模擬）。', tag: '阻塞' });
    }
    var id = act.slice().sort(function (p, q) { return q.idlePct - p.idlePct; })[0];
    if (id && id.idlePct >= 20) {
      out.push({ level: 'info', icon: '🤔', title: nm(id) + ' 有 ' + f1(id.idlePct, 0) + '% 時間「有料卻沒開工」',
        detail: '上游已經給料、下游也沒滿，卻沒有開始做：可能是換手、找零件、忘記掃碼或人員離開。建議現場觀察這站的動作。', tag: '空檔' });
    }

    // 4 WIP 堆積位置
    var wipSt = a.stations.filter(function (s) { return s.wipAvg != null; }).sort(function (p, q) { return q.wipAvg - p.wipAvg; })[0];
    if (wipSt && wipSt.wipAvg > 0.3) {
      var atBn = wipSt.station_id === bn.station_id;
      out.push({ level: atBn ? 'info' : 'warn', icon: '📦', title: '在製品主要堆在 ' + wipSt.station_name + '（' + wipSt.station_id + '）前：平均 ' + f1(wipSt.wipAvg, 2) + ' 件、最多 ' + wipSt.wipMax + ' 件',
        detail: atBn ? '堆積發生在瓶頸前面，符合「瓶頸前排隊」的典型現象。' : '堆積的位置不是平均 CT 最大的站，代表這站雖然平均不慢，但變異大或常停頓，偶爾會變成瓶頸（移動瓶頸）。', tag: 'WIP' });
    }
    var over = a.stations.filter(function (s) { return s.overLimit; });
    if (over.length) out.push({ level: 'bad', icon: '🚨', title: over.length + ' 站的在製品曾超過上限', detail: over.map(function (s) { return s.station_id + '（最多 ' + s.wipMax + ' / 上限 ' + s.wip_limit + '）'; }).join('、') + '。WIP 上限沒有被遵守，現場的防呆可能被跳過。', tag: 'WIP' });

    // 5 變異
    var cvS = act.filter(function (s) { return s.n >= 4; }).sort(function (p, q) { return q.cv - p.cv; })[0];
    if (cvS && cvS.cv >= 0.3) {
      out.push({ level: 'warn', icon: '🎲', title: nm(cvS) + ' 作業時間不穩定（CV = ' + f1(cvS.cv, 2) + '）',
        detail: '中位數 ' + f1(cvS.p50) + ' 秒，但最慢 5% 要 ' + f1(cvS.p95) + ' 秒（約 ' + f1(cvS.p95 / Math.max(1, cvS.p50), 1) + ' 倍）。時間忽快忽慢會讓下游一下沒料、一下塞車；建議標準作業、治具或先備料。', tag: '變異' });
    }

    // 6 學習曲線
    var learn = act.filter(function (s) { return s.firstHalf && s.secondHalf; });
    if (learn.length) {
      var avgFirst = mean(learn.map(function (s) { return s.firstHalf; })), avgSecond = mean(learn.map(function (s) { return s.secondHalf; }));
      var ch = (avgSecond / avgFirst - 1) * 100;
      if (Math.abs(ch) >= 5) out.push({ level: ch < 0 ? 'good' : 'warn', icon: ch < 0 ? '📈' : '📉',
        title: ch < 0 ? '越做越快：後半段 CT 平均快了 ' + f1(-ch, 0) + '%' : '越做越慢：後半段 CT 平均慢了 ' + f1(ch, 0) + '%',
        detail: ch < 0 ? '各站後半段的平均 CT 比前半段短，屬於學習效果（熟練度提升）。前幾件的時間不代表穩定狀態，評估產能時可用後半段。' : '可能是疲勞、零件快用完要找料，或後段等待變長。', tag: '學習' });
    }

    // 7 流程時間 / Little
    if (m.avgFT > 0) {
      out.push({ level: m.flowEff < 40 ? 'warn' : 'info', icon: '⏱', title: '一套椅子從開工到完成平均要 ' + mmss(m.avgFT) + '，流程效率 ' + f1(m.flowEff, 0) + '%',
        detail: '各站加工時間加總只有 ' + f1(m.sumCT) + ' 秒，其餘 ' + f1(100 - m.flowEff, 0) + '% 的時間零件都在排隊或等待。Little\'s Law：系統內平均件數 ≈ 產出率 × 流程時間 = ' + f1(m.littleL, 2) + ' 件。', tag: 'FT' });
    }

    // 8 不良
    if (k.defectRate > 0) {
      var top = a.pareto[0];
      out.push({ level: k.defectRate > 10 ? 'bad' : 'warn', icon: '🔧', title: '不良率 ' + f1(k.defectRate) + '%（重工 ' + f1(k.reworkRate) + '%、報廢 ' + f1(k.scrapRate) + '%）',
        detail: top ? '最常見原因：「' + top.reason + '」（' + (top.kind === 'SCRAP' ? '報廢' : '重工') + ' ' + top.count + ' 次）。重工會占用工站時間，等於讓該站變慢。' : '', tag: '品質' });
    }

    // 9 資料品質
    if (m.gaps.length) {
      out.push({ level: 'info', icon: '🧹', title: '這個場次有 ' + m.gaps.length + ' 段超過 ' + Math.round(D().CONFIG.gapThresholdSec / 60) + ' 分鐘的空窗（共 ' + mmss(m.gapSec) + '）',
        detail: '可能是休息，或同一個場次混了兩次實作的資料。產出率、節拍與流程時間都已扣除空窗，以「有效生產時間」' + mmss(m.effSpanSec) + ' 計算。', tag: '資料' });
    }
    var ot = act.filter(function (s) { return s.overtimeQty > 0; });
    if (ot.length) out.push({ level: 'info', icon: '🔍', title: '有 ' + ot.reduce(function (t, s) { return t + s.overtimeQty; }, 0) + ' 筆作業時間超過該站平均的 ' + D().CONFIG.overtimeFactor + ' 倍',
      detail: ot.map(function (s) { return s.station_id + ' ' + s.overtimeQty + ' 筆'; }).join('、') + '。可能是忘記按完工、或當下真的遇到問題，報告時可對照現場紀錄。', tag: '資料' });

    // 10 目標
    if (m.goal.sets) {
      out.push({ level: m.output >= m.goal.sets ? 'good' : 'warn', icon: '🎯', title: '目標 ' + m.goal.sets + ' 套，完成 ' + m.output + ' 套（' + f1(m.goal.achievedPct, 0) + '%）',
        detail: m.goal.remaining ? '還差 ' + m.goal.remaining + ' 套；以目前瓶頸速度約需再 ' + mmss(m.goal.etaSec) + '。' : '已達成目標。', tag: '目標' });
    }

    // 11 場次比較
    if (rounds && rounds.length >= 2) {
      var valid = rounds.filter(function (r) { return r.output > 0 && r.thPerHr > 0; });
      if (valid.length >= 2) {
        var best = valid.slice().sort(function (p, q) { return q.thPerHr - p.thPerHr; })[0], first = valid[0];
        if (best.round !== first.round) {
          out.push({ level: 'good', icon: '🏆', title: '產出率最高的是 ' + lab(best.round) + '：' + f1(best.thPerHr) + ' 套/小時（' + lab(first.round) + ' 為 ' + f1(first.thPerHr) + '）',
            detail: '提升 ' + f1((best.thPerHr / first.thPerHr - 1) * 100, 0) + '%。瓶頸 CT 從 ' + f1(first.bnCT) + ' 秒變為 ' + f1(best.bnCT) + ' 秒，線平衡 ' + f1(first.lb, 0) + '% → ' + f1(best.lb, 0) + '%。', tag: '比較' });
        }
      }
    }
    return out;
  }
  function lab(r) { return r === 'OFFICIAL' ? '正式' : r; }

  // 計算方式說明（顯示在進階分析頁，報告時可直接引用）
  var FORMULAS = [
    ['CT（作業時間）', '每筆 PRODUCTION 的 duration_sec；少於 5 秒視為誤觸不計。重工、報廢不進 CT，但算進不良率。'],
    ['瓶頸', '平均 CT 最大的工站。'],
    ['線平衡率', 'Σ 各站平均 CT ÷（站數 × 瓶頸 CT）。100% 代表每站一樣忙。'],
    ['稼動率', '作業時間 ÷（作業時間 ＋ 等待時間）。等待＝同一站上一件完工到下一件開工的空檔，超過 10 分鐘的空窗不計。'],
    ['時間分配', '把每段等待再拆開：上游還沒完成對應件數＝「等料」；上游有料、但下游站前已達 WIP 上限＝「被下游擋住」；其他＝「有料未開工」。'],
    ['WIP（站前在製品）', '初始備料 ＋ 上游完工累計 − 本站開工累計（下限 0）。'],
    ['有效生產時間', '第一件開工到最後一件完工，扣掉超過 10 分鐘的空窗。'],
    ['產出率 TH', '出口站完成套數 ÷ 有效生產時間（換算成套/小時）。實際節拍＝有效生產時間 ÷ 產出套數。'],
    ['流程時間 FT', '同一個產品編號：最早開工 → 出口站完工（扣除空窗）。'],
    ['Little\'s Law', '系統內平均件數 L ＝ TH × FT。用來檢查 WIP、產出率與流程時間三者是否一致。'],
    ['流程效率', 'Σ 各站平均 CT ÷ 平均流程時間。越低代表零件大部分時間在等待。'],
    ['CT 分佈', 'P5／中位數／P95 為百分位數；95% 信賴區間＝平均 ± t × 標準差 ÷ √n；變異係數 CV＝標準差 ÷ 平均（> 0.3 視為不穩定）。'],
    ['學習曲線', '依開工順序排列每件 CT，比較前半段與後半段平均。'],
    ['不良率', '（重工＋報廢）÷（生產＋重工＋報廢）。']
  ];

  window.IEMetrics = { settings: settings, saveSettings: saveSettings, compute: compute, compareRounds: compareRounds, findings: findings, FORMULAS: FORMULAS, util: { mean: mean, sd: sd, quantile: quantile } };
})();
