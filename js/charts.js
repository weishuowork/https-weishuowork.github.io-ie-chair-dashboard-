/* IECharts - Chart.js 4 charts + native SVG topology. Plain script, file:// safe. */
(function (global) {
  'use strict';

  // [HOOK] state colors / labels
  var STATE_COLORS = { blocked: '#dc2626', starved: '#f59e0b', bottleneck: '#7c3aed', low: '#0ea5e9', ok: '#16a34a', idle: '#94a3b8' };
  var STATE_LABELS = { blocked: '下游阻塞', starved: '等料中', bottleneck: '瓶頸', low: '稼動偏低', ok: '順暢', idle: '待命' };
  // [HOOK] theme palettes
  var THEMES = {
    light: { grid: 'rgba(100,116,139,0.20)', text: '#334155', node: '#ffffff', nodeStroke: '#cbd5e1', sub: '#64748b' },
    dark: { grid: 'rgba(148,163,184,0.22)', text: '#e2e8f0', node: '#1e293b', nodeStroke: '#475569', sub: '#94a3b8' }
  };
  // [HOOK] series palette & chart constants
  var PALETTE = ['#2563eb', '#f97316', '#10b981', '#ec4899', '#8b5cf6', '#eab308', '#14b8a6', '#ef4444', '#6366f1', '#84cc16'];
  var C_OVER = '#dc2626', C_OK = '#2563eb', C_OK_LIGHT = 'rgba(37,99,235,0.28)', C_LIMIT = '#dc2626';
  var C_REWORK = '#f59e0b', C_SCRAP = '#dc2626';
  var PARETO_REF = 80;

  var themeName = 'light';
  var live = []; // redo closures for theme switch

  function T() { return THEMES[themeName]; }

  function applyDefaults() {
    if (typeof Chart === 'undefined') return;
    Chart.defaults.color = T().text;
    Chart.defaults.borderColor = T().grid;
    Chart.defaults.font.family = "system-ui, 'Noto Sans TC', 'Microsoft JhengHei', sans-serif";
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function mmss(sec) {
    sec = Math.max(0, Math.round(sec));
    var m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }
  function clock(ms) {
    var d = new Date(ms), p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function num(v, d) { return (typeof v === 'number' && isFinite(v)) ? v.toFixed(d == null ? 1 : d) : '-'; }

  function register(el, redo) {
    for (var i = 0; i < live.length; i++) if (live[i].el === el) { live[i].redo = redo; return; }
    live.push({ el: el, redo: redo });
  }

  function placeholder(canvas, msg) {
    var w = canvas.clientWidth || 300, h = canvas.clientHeight || 150;
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = T().sub;
    ctx.font = '14px ' + Chart.defaults.font.family;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(msg || '尚無資料', w / 2, h / 2);
  }

  // Create chart on canvas; one instance per canvas.
  function mount(canvas, cfg, empty, label) {
    if (!canvas || typeof Chart === 'undefined') return null;
    applyDefaults();
    var had = !!canvas._ieChart;
    if (canvas._ieChart) { canvas._ieChart.destroy(); canvas._ieChart = null; }
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', label + (empty ? '（尚無資料）' : ''));
    if (empty) { placeholder(canvas, '尚無資料'); return null; }
    cfg.options = cfg.options || {};
    cfg.options.responsive = true;
    cfg.options.maintainAspectRatio = false;
    if (had) cfg.options.animation = false;
    canvas._ieChart = new Chart(canvas, cfg);
    return canvas._ieChart;
  }

  function baseScales(xTitle, yTitle) {
    var g = T().grid;
    return {
      x: { grid: { color: g }, title: xTitle ? { display: true, text: xTitle } : undefined },
      y: { beginAtZero: true, grid: { color: g }, title: yTitle ? { display: true, text: yTitle } : undefined }
    };
  }
  function timeScaleX(title) {
    return {
      type: 'linear', grid: { color: T().grid },
      title: { display: true, text: title || '經過時間 (mm:ss，空窗已折疊)' },
      ticks: { callback: function (v) { return mmss(v); }, maxTicksLimit: 10 }
    };
  }

  /* ---------- plugins ---------- */
  var gapPlugin = {
    id: 'gapMarkers',
    afterDatasetsDraw: function (chart, args, opt) {
      var gaps = opt && opt.gaps; if (!gaps || !gaps.length) return;
      var xs = chart.scales.x, a = chart.chartArea, ctx = chart.ctx;
      ctx.save();
      ctx.setLineDash([5, 4]); ctx.strokeStyle = '#94a3b8'; ctx.lineWidth = 1.2;
      gaps.forEach(function (g) {
        var px = xs.getPixelForValue(g.atX);
        if (px < a.left || px > a.right) return;
        ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke();
        ctx.fillStyle = T().sub; ctx.font = '11px sans-serif'; ctx.textAlign = 'left';
        ctx.fillText('⏸ ' + Math.round(g.durSec / 60) + 'm', px + 3, a.top + 11);
      });
      ctx.restore();
    }
  };
  var limitPlugin = {
    id: 'limitMarks',
    afterDatasetsDraw: function (chart, args, opt) {
      var lim = opt && opt.limits; if (!lim) return;
      var xs = chart.scales.x, ys = chart.scales.y, ctx = chart.ctx;
      var cw = xs.width / lim.length * 0.8;
      ctx.save();
      ctx.strokeStyle = C_LIMIT; ctx.lineWidth = 3;
      lim.forEach(function (v, i) {
        if (!(v > 0)) return;
        var cx = xs.getPixelForValue(i), y = ys.getPixelForValue(v);
        ctx.beginPath(); ctx.moveTo(cx - cw / 2, y); ctx.lineTo(cx + cw / 2, y); ctx.stroke();
      });
      ctx.restore();
    }
  };

  /* ---------- charts ---------- */
  function renderWipTimeline(canvas, an) {
    register(canvas, function () { renderWipTimeline(canvas, an); });
    var wt = an && an.wipTimeline, pts = wt && wt.points;
    var empty = !pts || !pts.length;
    var cfg = null;
    if (!empty) {
      var ids = (an.stations || []).map(function (s) { return s.station_id; });
      var names = {}; (an.stations || []).forEach(function (s) { names[s.station_id] = s.station_name; });
      var ds = ids.map(function (id, i) {
        return {
          label: id + ' ' + (names[id] || ''), borderColor: PALETTE[i % PALETTE.length], backgroundColor: PALETTE[i % PALETTE.length],
          borderWidth: 1.5, pointRadius: 0, pointHoverRadius: 4, stepped: 'after', spanGaps: false,
          data: pts.map(function (p) { var v = p.byStation ? p.byStation[id] : null; return { x: p.x, y: v == null ? null : v, t: p.t }; })
        };
      });
      ds.push({
        label: '總 WIP', borderColor: T().text, backgroundColor: T().text, borderWidth: 3.5, pointRadius: 0, pointHoverRadius: 4,
        stepped: 'after', data: pts.map(function (p) { return { x: p.x, y: p.total, t: p.t }; })
      });
      var gaps = wt.gaps || [];
      cfg = {
        type: 'line', data: { datasets: ds }, plugins: [gapPlugin],
        options: {
          parsing: false, interaction: { mode: 'nearest', axis: 'x', intersect: false },
          scales: { x: timeScaleX(), y: { beginAtZero: true, grid: { color: T().grid }, title: { display: true, text: 'WIP (件)' }, ticks: { precision: 0 } } },
          plugins: {
            gapMarkers: { gaps: gaps },
            legend: { position: 'bottom', labels: { boxWidth: 12 } },
            tooltip: {
              callbacks: {
                title: function (items) {
                  if (!items.length) return '';
                  var r = items[0].raw || {};
                  return (r.t ? clock(r.t) : '') + '（經過 ' + mmss(r.x) + '）';
                },
                footer: function (items) {
                  if (!items.length) return '';
                  var x = items[0].raw && items[0].raw.x, out = [];
                  gaps.forEach(function (g) {
                    if (x >= g.atX - 1 && x <= g.atX + 31) out.push('已折疊 ' + Math.round(g.durSec / 60) + ' 分鐘空窗');
                  });
                  return out;
                }
              }
            }
          }
        }
      };
    }
    return mount(canvas, cfg, empty, 'WIP 階梯時間軸折線圖');
  }

  function renderWipVsLimit(canvas, an) {
    register(canvas, function () { renderWipVsLimit(canvas, an); });
    var sts = (an && an.stations) || [];
    var empty = !sts.length;
    var cfg = null;
    if (!empty) {
      var labels = sts.map(function (s) { return s.wipNow == null ? s.station_name + '（無限供應）' : s.station_name; });
      var over = function (s) { return s.overLimit || (s.wip_limit > 0 && s.wipNow != null && s.wipNow > s.wip_limit); };
      cfg = {
        type: 'bar',
        data: {
          labels: labels,
          datasets: [
            { label: '目前 WIP', data: sts.map(function (s) { return s.wipNow; }), backgroundColor: sts.map(function (s) { return over(s) ? C_OVER : C_OK; }), borderRadius: 3 },
            { label: '最大 WIP', data: sts.map(function (s) { return s.wipNow == null ? null : s.wipMax; }), backgroundColor: sts.map(function (s) { return over(s) ? 'rgba(220,38,38,0.28)' : C_OK_LIGHT; }), borderRadius: 3 }
          ]
        },
        plugins: [limitPlugin],
        options: {
          scales: baseScales(null, 'WIP (件)'),
          plugins: {
            limitMarks: { limits: sts.map(function (s) { return s.supply_mode === 'INFINITE' ? 0 : s.wip_limit; }) },
            legend: { position: 'bottom', labels: { boxWidth: 12 } },
            subtitle: { display: true, text: '紅色橫線 = WIP 上限；超標以紅色柱表示', color: T().sub },
            tooltip: {
              callbacks: {
                afterBody: function (items) {
                  var s = sts[items[0].dataIndex];
                  return s.wip_limit > 0 ? '上限 ' + s.wip_limit : '無上限';
                }
              }
            }
          }
        }
      };
      cfg.options.scales.y.ticks = { precision: 0 };
    }
    return mount(canvas, cfg, empty, '各站 WIP 與上限比較長條圖');
  }

  function renderInOut(canvas, an) {
    register(canvas, function () { renderInOut(canvas, an); });
    var io = an && an.inOut;
    var empty = !io || !io.length;
    var cfg = null;
    if (!empty) {
      var mk = function (k) { return io.map(function (p) { return { x: p.x, y: p[k], t: p.t }; }); };
      cfg = {
        type: 'line',
        data: {
          datasets: [
            { label: '投入累計 (In)', data: mk('cumIn'), borderColor: '#2563eb', backgroundColor: '#2563eb', stepped: 'after', pointRadius: 0, borderWidth: 2 },
            { label: '產出累計 (Out)', data: mk('cumOut'), borderColor: '#16a34a', backgroundColor: '#16a34a', stepped: 'after', pointRadius: 0, borderWidth: 2 },
            { label: '在製差 (In-Out)', data: mk('diff'), borderColor: '#f59e0b', backgroundColor: 'rgba(245,158,11,0.18)', fill: true, stepped: 'after', pointRadius: 0, borderWidth: 1.5 }
          ]
        },
        options: {
          parsing: false, interaction: { mode: 'nearest', axis: 'x', intersect: false },
          scales: { x: timeScaleX(), y: { beginAtZero: true, grid: { color: T().grid }, title: { display: true, text: '累計件數' }, ticks: { precision: 0 } } },
          plugins: {
            legend: { position: 'bottom', labels: { boxWidth: 12 } },
            tooltip: { callbacks: { title: function (it) { var r = it.length && it[0].raw; return r ? (r.t ? clock(r.t) + '（經過 ' + mmss(r.x) + '）' : mmss(r.x)) : ''; } } }
          }
        }
      };
    }
    return mount(canvas, cfg, empty, 'In/Out 累積件數折線圖');
  }

  function renderCTUtil(canvas, an) {
    register(canvas, function () { renderCTUtil(canvas, an); });
    var sts = (an && an.stations) || [];
    var empty = !sts.length;
    var cfg = null;
    if (!empty) {
      var sc = baseScales(null, '秒');
      sc.x.stacked = true; sc.y.stacked = true;
      sc.y1 = { position: 'right', min: 0, max: 100, grid: { drawOnChartArea: false }, title: { display: true, text: '稼動率 %' } };
      cfg = {
        data: {
          labels: sts.map(function (s) { return s.station_name; }),
          datasets: [
            { type: 'bar', label: '平均 CT (秒)', data: sts.map(function (s) { return s.avgCT || 0; }), backgroundColor: sts.map(function (s) { return s.isBottleneck ? STATE_COLORS.bottleneck : C_OK; }), stack: 's', borderRadius: 2 },
            { type: 'bar', label: '平均等待 (秒)', data: sts.map(function (s) { return s.avgWait || 0; }), backgroundColor: 'rgba(148,163,184,0.55)', stack: 's', borderRadius: 2 },
            { type: 'line', label: '稼動率 %', data: sts.map(function (s) { return s.utilization; }), yAxisID: 'y1', borderColor: '#f97316', backgroundColor: '#f97316', borderWidth: 2, pointRadius: 4, tension: 0 }
          ]
        },
        options: {
          scales: sc,
          plugins: { legend: { position: 'bottom', labels: { boxWidth: 12 } }, subtitle: { display: true, text: '紫色柱 = 瓶頸站', color: T().sub } }
        }
      };
    }
    return mount(canvas, cfg, empty, '各站週期時間、等待與稼動率圖');
  }

  function renderPareto(canvas, an) {
    register(canvas, function () { renderPareto(canvas, an); });
    var pr = (an && an.pareto) || [];
    var empty = !pr.length;
    var cfg = null;
    if (!empty) {
      var sc = baseScales(null, '件數');
      sc.x.stacked = true; sc.y.stacked = true; sc.y.ticks = { precision: 0 };
      sc.y1 = { position: 'right', min: 0, max: 100, grid: { drawOnChartArea: false }, title: { display: true, text: '累計 %' }, ticks: { callback: function (v) { return v + '%'; } } };
      cfg = {
        data: {
          labels: pr.map(function (p) { return p.reason || '(未填)'; }),
          datasets: [
            { type: 'bar', label: '重工 REWORK', data: pr.map(function (p) { return p.kind === 'REWORK' ? p.count : null; }), backgroundColor: C_REWORK, stack: 'p', borderRadius: 2 },
            { type: 'bar', label: '報廢 SCRAP', data: pr.map(function (p) { return p.kind === 'SCRAP' ? p.count : null; }), backgroundColor: C_SCRAP, stack: 'p', borderRadius: 2 },
            { type: 'line', label: '累計 %', data: pr.map(function (p) { return p.cumPct; }), yAxisID: 'y1', borderColor: '#2563eb', backgroundColor: '#2563eb', borderWidth: 2, pointRadius: 3, tension: 0 },
            { type: 'line', label: PARETO_REF + '% 基準', data: pr.map(function () { return PARETO_REF; }), yAxisID: 'y1', borderColor: '#64748b', borderDash: [6, 4], borderWidth: 1.2, pointRadius: 0 }
          ]
        },
        options: { scales: sc, plugins: { legend: { position: 'bottom', labels: { boxWidth: 12 } } } }
      };
    }
    return mount(canvas, cfg, empty, '重工與報廢原因柏拉圖');
  }

  /* ---------- topology (SVG) ---------- */
  function renderTopology(el, an) {
    if (!el) return;
    register(el, function () { renderTopology(el, an); });
    var sts = (an && an.stations) || [];
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', '產線拓撲流向燈號圖');
    var th = T();
    if (!sts.length) {
      el.innerHTML = '<div style="padding:24px;text-align:center;color:' + th.sub + '">尚無資料</div>';
      return;
    }
    var NW = 188, NH = 92, GX = 72, GY = 22, PAD = 16, LEG = 34; // [HOOK] layout
    var layers = {}, maxL = 0;
    sts.forEach(function (s) {
      var l = s.layer || 0; (layers[l] = layers[l] || []).push(s); if (l > maxL) maxL = l;
    });
    var maxCnt = 1; Object.keys(layers).forEach(function (k) { maxCnt = Math.max(maxCnt, layers[k].length); });
    var cols = maxL + 2; // + 成品
    var W = PAD * 2 + cols * NW + (cols - 1) * GX;
    var colH = maxCnt * NH + (maxCnt - 1) * GY;
    var H = PAD * 2 + colH + LEG;
    var pos = {};
    for (var l = 0; l <= maxL; l++) {
      var arr = layers[l] || [], h = arr.length * NH + Math.max(0, arr.length - 1) * GY;
      arr.forEach(function (s, i) {
        pos[s.station_id] = { x: PAD + l * (NW + GX), y: PAD + (colH - h) / 2 + i * (NH + GY) };
      });
    }
    var endPos = { x: PAD + (maxL + 1) * (NW + GX), y: PAD + (colH - 56) / 2 };
    var out = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" style="height:auto;display:block" font-family="system-ui,\'Noto Sans TC\',\'Microsoft JhengHei\',sans-serif">'];
    out.push('<defs><marker id="ie-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="' + th.sub + '"/></marker></defs>');

    function edge(x1, y1, x2, y2) {
      var dx = Math.max(24, (x2 - x1) / 2);
      out.push('<path d="M' + x1 + ' ' + y1 + ' C' + (x1 + dx) + ' ' + y1 + ' ' + (x2 - dx) + ' ' + y2 + ' ' + x2 + ' ' + y2 + '" fill="none" stroke="' + th.sub + '" stroke-width="1.8" marker-end="url(#ie-arrow)"/>');
    }
    var hasEnd = false;
    sts.forEach(function (s) {
      var p = pos[s.station_id], ds = s.downstream || [];
      ds.forEach(function (d) {
        var q = pos[d]; if (q) edge(p.x + NW, p.y + NH / 2, q.x - 2, q.y + NH / 2);
      });
      if (!ds.length) { hasEnd = true; edge(p.x + NW, p.y + NH / 2, endPos.x - 2, endPos.y + 28); }
    });

    sts.forEach(function (s) {
      var p = pos[s.station_id], c = STATE_COLORS[s.state] || STATE_COLORS.idle;
      var inf = !(s.wip_limit > 0) || s.supply_mode === 'INFINITE';
      var wip = s.wipNow == null ? '–' : s.wipNow;
      var nm = String(s.station_name || ''); if (nm.length > 9) nm = nm.slice(0, 8) + '…';
      out.push('<g transform="translate(' + p.x + ',' + p.y + ')"><title>' + esc(s.station_name + '：' + (STATE_LABELS[s.state] || s.state)) + '</title>');
      out.push('<rect width="' + NW + '" height="' + NH + '" rx="12" fill="' + th.node + '" stroke="' + c + '" stroke-width="3"/>');
      out.push('<circle cx="' + (NW - 16) + '" cy="16" r="7" fill="' + c + '"/>');
      out.push('<text x="12" y="23" font-size="15" font-weight="700" fill="' + th.text + '">' + esc(nm) + '</text>');
      out.push('<text x="12" y="39" font-size="11" fill="' + th.sub + '">' + esc(s.station_id) + (s.isBottleneck ? ' · 瓶頸' : '') + '</text>');
      out.push('<text x="12" y="61" font-size="13" fill="' + th.text + '">WIP ' + esc(wip) + ' / ' + (inf ? '∞' : esc(s.wip_limit)) + '</text>');
      out.push('<text x="12" y="79" font-size="12" fill="' + th.sub + '">CT ' + num(s.avgCT) + ' s · ' + esc(STATE_LABELS[s.state] || '') + '</text>');
      out.push('</g>');
    });
    if (hasEnd) {
      out.push('<g transform="translate(' + endPos.x + ',' + endPos.y + ')"><rect width="' + NW + '" height="56" rx="28" fill="' + th.node + '" stroke="' + th.nodeStroke + '" stroke-width="2" stroke-dasharray="5 4"/>');
      out.push('<text x="' + NW / 2 + '" y="34" text-anchor="middle" font-size="15" font-weight="700" fill="' + th.text + '">成品</text></g>');
    }
    // legend
    var lx = PAD, ly = H - 14;
    ['blocked', 'starved', 'bottleneck', 'low', 'ok', 'idle'].forEach(function (k) {
      out.push('<circle cx="' + (lx + 6) + '" cy="' + (ly - 4) + '" r="6" fill="' + STATE_COLORS[k] + '"/>');
      out.push('<text x="' + (lx + 18) + '" y="' + ly + '" font-size="12" fill="' + th.text + '">' + STATE_LABELS[k] + '</text>');
      lx += 92;
    });
    out.push('</svg>');
    el.innerHTML = out.join('');
  }

  function setTheme(name) {
    themeName = name === 'dark' ? 'dark' : 'light';
    applyDefaults();
    live.slice().forEach(function (it) {
      try { it.redo(); } catch (e) { /* ignore */ }
    });
  }

  applyDefaults();
  global.IECharts = {
    renderWipVsLimit: renderWipVsLimit,
    renderWipTimeline: renderWipTimeline,
    renderInOut: renderInOut,
    renderCTUtil: renderCTUtil,
    renderPareto: renderPareto,
    renderTopology: renderTopology,
    setTheme: setTheme,
    STATE_COLORS: STATE_COLORS,
    STATE_LABELS: STATE_LABELS
  };
})(window);
