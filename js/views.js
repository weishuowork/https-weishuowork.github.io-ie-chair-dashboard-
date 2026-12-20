/* 頁面切換（分析儀表板／生產監控／管理中心），狀態寫入 URL 參數 view=。
 * 模組可監聽 document 的 'ie:view' 事件：e.detail.view 為目前頁面，用來延遲載入。 */
(function () {
  'use strict';
  var VIEWS = ['dashboard', 'insights', 'sim', 'live', 'production', 'admin'];
  function show(v, push) {
    if (VIEWS.indexOf(v) < 0) v = 'dashboard';
    VIEWS.forEach(function (n) {
      var el = document.getElementById('view-' + n); if (el) el.hidden = n !== v;
    });
    document.querySelectorAll('#viewNav [data-view]').forEach(function (b) {
      b.setAttribute('aria-selected', String(b.getAttribute('data-view') === v));
    });
    var u = new URL(location.href);
    if (v === 'dashboard') u.searchParams.delete('view'); else u.searchParams.set('view', v);
    history[push ? 'pushState' : 'replaceState'](null, '', u);
    document.dispatchEvent(new CustomEvent('ie:view', { detail: { view: v } }));
    if (v === 'dashboard' && window.IEApp) { try { window.IEApp.refresh(); } catch (e) {} }
  }
  function cur() { return new URL(location.href).searchParams.get('view') || 'dashboard'; }
  function init() {
    document.getElementById('viewNav').addEventListener('click', function (e) {
      var b = e.target.closest('[data-view]'); if (b) show(b.getAttribute('data-view'), true);
    });
    window.addEventListener('popstate', function () { show(cur(), false); });
    show(cur(), false);
  }
  window.IEViews = { show: show, current: cur };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
