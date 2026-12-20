# IE 儀表板融合版 V1 — 共用介面契約

原版 A 站（`reference/A_teacher_original.html`）與同學版 B 站（智椅工坊）的**交集**功能，做成純前端靜態網站（無後端、無登入）。
三個檔案平行開發，只透過下列全域物件溝通。**不要改別人的檔案。**

| 檔案 | 負責 | 全域物件 |
|---|---|---|
| `js/data.js` | 資料模型、匯入、防呆、分析運算、匯出 | `window.IEData` |
| `js/charts.js` | 所有圖表與拓撲圖繪製（Chart.js 4 + 原生 SVG） | `window.IECharts` |
| `index.html` + `css/styles.css` + `js/app.js` | 版面、控制列、KPI、表格、互動、URL 狀態 | `window.IEApp` |

載入順序：Chart.js CDN (`https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js`) → data.js → charts.js → app.js。全部用一般 `<script>`（非 module），可直接雙擊 `index.html` 開啟（file://）。

## 交集原則（剔除項）
保留：組別 Gxx／場次 T1–T10 + OFFICIAL 切換、URL 鎖定、KPI、站別 WIP vs 上限、WIP 階梯時間軸（折疊 >600s 空窗）、In/Out 累積、拓撲流向燈號、CT／等待／稼動率表、瓶頸與穩態節拍、重工／報廢柏拉圖、事件明細表多維篩選、CSV/JSON 匯出。
剔除：AI 碳排、BOM、雙鏡頭訓練、邀請碼、DES 模擬器、最佳化器、PIN 碼、雲端覆寫回填按鈕、Supabase。

## 資料模型（統一口徑）
```js
// Station
{ station_id:"ST01", station_name:"椅腳組裝", wip_limit:3 /*0=無上限*/, init_wip:0, supply_mode:"FINITE"|"INFINITE" }
// FlowEdge（to=null 代表成品出口）
{ from:"ST01", to:"ST02" }
// Event
{ id:"e123", group_id:"G01", round_id:"T1".."T10"|"OFFICIAL", product_id:"P001",
  station_id:"ST01", start_time:"ISO8601", finish_time:"ISO8601", duration_sec:42.5,
  event_kind:"PRODUCTION"|"REWORK"|"SCRAP"|"ALERT", reason:"螺絲滑牙" /*非 PRODUCTION 時的原因*/ }
// Dataset
{ configs: { "G01|T1": { stations:Station[], flow_edges:FlowEdge[] }, ... }, events: Event[] }
```
- 舊格式相容：`status` 以 `SCRAP:`/`REWORK:`/`ALERT:` 開頭 → 對應 event_kind，冒號後為 reason；`product_id` 以 `TEST{r}-` 開頭 → round_id `T{r}`（`TEST-` 視為 T1），否則 OFFICIAL。
- 某 group|round 無 config 時：依序繼承 T{r-1}…T1、再 `G01|*`，最後由事件自動推斷串聯拓撲（依 station_id 排序）。
- 無限供應一律 `supply_mode:"INFINITE"`，**禁止**用 9999 參與運算。

## 常數（可調掛勾點）
`IEData.CONFIG = { gapThresholdSec:600, outlierMinSec:5, overtimeFactor:1.5, lowUtilPct:50 }`

## 公式口徑
- CT：僅 PRODUCTION 且 duration ≥ outlierMinSec。REWORK/SCRAP 不進 CT，但進不良率分子。ALERT 不進任何產量。
- 等待：站內上一件 finish → 下一件 start 的 gap，僅 `0 < gap < gapThresholdSec` 計入；首件以全線最早開工為基準同理。
- 稼動率 = runSum / (runSum + waitSum)。全線稼動率 = 各站平均。
- 瓶頸 = 平均 CT 最大站。線平衡率 = ΣavgCT / (站數 × maxCT)。
- 產出組數 = 出口站（無下游）PRODUCTION 件數；跨度 = 首件開工→末件完工；Takt = 跨度 / 產出；穩態間隔 = 出口站最後（最多）5 件完工間隔平均。
- WIP(站) = init_wip + min_{上游 u}(u 的 PRODUCTION 完工累計) − 本站開工累計，下限 0。來源站（無上游）若 INFINITE 則 WIP = null（不畫）；FINITE 來源站 = init_wip − 開工數。
- 阻塞：下游 WIP（已含 init_wip）≥ wip_limit（limit>0）。缺料／飢餓：非來源站且 WIP==0。
- 前置時間（推估）= 全線總 WIP × Takt + 各站 avgCT 總和（Little's Law 近似）。
- 不良率 = (REWORK+SCRAP) / (PRODUCTION+REWORK+SCRAP)。

## IEData API
```js
IEData.CONFIG
IEData.escapeHTML(s) -> string
IEData.generateSample() -> Dataset   // G01–G03 × T1,T2,T3,OFFICIAL；含超標 WIP、REWORK/SCRAP/ALERT、>600s 空窗、一個平行匯流拓撲
IEData.parseTable(text) -> { rows:Object[], errors:string[] }   // 自動判斷 CSV / TSV（貼上 Excel），支援引號
IEData.rowsToEvents(rows) -> { events:Event[], errors:string[] } // 欄位防呆、舊格式相容、錯誤列附行號
IEData.mergeEvents(ds, events) -> Dataset                         // 依 id 去重
IEData.listGroups(ds) -> string[] ; IEData.listRounds(ds, group) -> string[]
IEData.getConfig(ds, group, round) -> { stations, flow_edges, inherited_from:string|null }
IEData.analyze(ds, group, round) -> Analysis
IEData.exportEventsCSV(events) -> string                // UTF-8 BOM 開頭
IEData.exportWipCSV(analysis) -> string
IEData.exportRelayJSON(ds, group, round, analysis) -> string  // Relay 3.0 風格：{version:"3.0", meta, stations, flow_edges, events, wip_snapshots, kpi}
```

### Analysis 形狀
```js
{
  group, round, events /* 本場次已過濾 */,
  stations: [{ station_id, station_name, layer /*拓撲層 0..*/, upstream:[], downstream:[],
    qty /*PRODUCTION*/, reworkQty, scrapQty, alertQty,
    avgCT, minCT, maxCT, cvCT, runSum, waitSum, avgWait, utilization /*0-100*/,
    overtimeQty /*duration > overtimeFactor × avgCT*/,
    wipNow /*number|null*/, wipMax, wipAvg, wip_limit, supply_mode, overLimit:boolean,
    state: "blocked"|"starved"|"bottleneck"|"low"|"ok"|"idle", isBottleneck:boolean }],
  kpi: { totalWip, bottleneck /*station_id|null*/, bottleneckCT, overLimitCount, leadTimeSec,
    lineUtilization, lineBalance, defectRate, reworkRate, scrapRate, outputSets,
    spanSec, taktSec, steadyIntervalSec, eventCount },
  wipTimeline: {
    points: [{ t /*real epoch ms*/, x /*壓縮後秒數*/, total, byStation:{ST01:2,...} }],  // 階梯，每個事件邊界一點
    gaps: [{ atX, fromT, toT, durSec }]  // >gapThresholdSec 的空窗被折疊成 30 秒
  },
  inOut: [{ x, t, cumIn /*來源站開工累計*/, cumOut /*出口站完工累計*/, diff }],
  pareto: [{ reason, kind:"REWORK"|"SCRAP", count, cumPct }],   // count 降冪
  alerts: [{ station_id, finish_time, reason }]
}
```

## IECharts API（每個函式可重複呼叫，內部自行 destroy 舊圖，防閃爍：`animation:false` 於更新時）
```js
IECharts.renderWipVsLimit(canvasEl, analysis)
IECharts.renderWipTimeline(canvasEl, analysis)   // stepped line，每站一條 + total；空窗處畫虛線標記與 tooltip「折疊 N 分鐘空窗」
IECharts.renderInOut(canvasEl, analysis)
IECharts.renderCTUtil(canvasEl, analysis)         // 柱：avgCT/avgWait 堆疊，折線：稼動率（右軸）
IECharts.renderPareto(canvasEl, analysis)
IECharts.renderTopology(containerEl, analysis)   // 原生 SVG，依 layer 由左至右排版，節點燈號依 state 上色，顯示 WIP/上限、CT
IECharts.setTheme("light"|"dark")
IECharts.STATE_COLORS = { blocked, starved, bottleneck, low, ok, idle }
```
狀態顏色與中文標籤：blocked 下游阻塞 #dc2626、starved 等料中 #f59e0b、bottleneck 瓶頸 #7c3aed、low 稼動偏低 #0ea5e9、ok 順暢 #16a34a、idle 待命 #94a3b8。

## 雲端資料來源（js/cloud.js · `window.IECloud`，唯讀）
- 載入順序：data.js → charts.js → cloud.js → app.js。預設連原版 A 站同一個 Supabase（publishable key 原本就公開在老師網頁），只發 GET。
- 讀取：`event`（全部，分頁 1000）、`station_flow`、`station_wip`。對應：`G01-T3`→config key `G01|T3`、`G01`→`G01|*`；`ST01_LIMIT.input_wip`→wip_limit；`ST01.input_wip`→init_wip；無上游的站→`supply_mode:"INFINITE"`。
- 首次開啟（沒有已匯入資料時）自動連雲端，每 `pollSec`（預設 15 秒）同步一次，背景分頁暫停；資料簽章不變不重繪。連線失敗退回範例資料。
- 連線設定在「資料」面板，存於 localStorage `ie_fusion_cloud_v1`。匯入 CSV 或載入範例會切到離線並停止同步；按「連線並同步」切回雲端。

---
# V2：原版全部功能合併（branch `feature/full-teacher-merge`）

使用者決定：**原版 A 站（reference/A_teacher_original.html）的全部功能都要保留，寫入行為完全照原版**（同一個 Supabase、同樣的資料表與魔術字串、PIN 預設 1688 存 localStorage、15 分鐘自動上鎖），但介面全部改寫成融合版的亮色系風格（CSS 變數見 css/styles.css 開頭；`.card .btn .btn.primary .badge .tbl .field .chip .kpi` 等既有 class 可直接用）。

## 頁面
- `#view-dashboard`：既有分析儀表板（js/app.js，不動）
- `#view-production`：原版生產監控頁 → `js/production.js`
- `#view-admin`：原版管理功能 → `js/admin.js`（模式、PIN、組別設定、連結、刪除、Run 管理）＋ `js/flowEditor.js`（工站拓撲編輯器）
- `#modalRoot`：所有 modal 掛這裡。頁面切換由 js/views.js 處理，切換時 document 發出 `ie:view`（detail.view）。
- 表頭組別／場次由 app.js 管理；每次變更發出 `ie:selection`（detail.group, detail.round, detail.source）。讀取：`IEApp.state.group / round`；寫入雲端後呼叫 `IEApp.syncCloud()` 讓儀表板重抓。

## 共用
- `window.IESB`（js/sb.js）：get / getAll / post / patch / del / rpc，全部回 Promise，失敗 throw。**所有雲端存取一律透過 IESB**，不要再硬寫 URL/KEY。
- `IEData.escapeHTML` 跳脫所有插入 innerHTML 的資料。
- 每個模組各自的 CSS 寫在自己的檔：`css/admin.css`、`css/flow.css`、`css/production.css`（由模組在執行時以 `<link>` 注入，或由整合者加到 index.html）。

## 模組 API
```js
window.IEAdmin = { isUnlocked():bool, onChange(cb), requireUnlocked():bool /*未解鎖則提示並回 false*/,
                   deleteEvent(id):Promise, getSystemMode(group):Promise<{round:'T1'..'T10'|'OFFICIAL', ...}> }
window.IEFlow  = { open(group, roundKey), resolveFlow(group, roundKey):Promise<rows> /*原版 fetchAndResolveFlowsForRound 的繼承規則*/ }
window.IEProduction = { render() }
```
