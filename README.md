# IE Chair 組裝線即時監控中心

教學用椅子組裝線的完整系統：工站掃碼計時 → 即時監控 → 產線分析 → 管理設定，資料存在自己的 Supabase。

## V3 更新重點
1. **匯入後直接看到結果**：上方新增「📥 匯入資料」按鈕；匯入後自動關閉面板、切換到檔案中事件最多的組別／場次，並在儀表板最上方顯示匯入報告（可點選切換組別場次）。預設「取代」目前資料，不再混進雲端或範例資料。
2. **資料檢核更聰明**：`finish_time` 早於 `start_time` 時，若有 `duration_sec` 就自動以「開始＋工時」修正（沒有工時則對調）；整列空白直接略過；全線警示（station = 全線／空白的 ALERT）記為 `ALL`，不再當成錯誤，也不會變成一個假工站。
3. **🔬 進階分析**：自動判讀「我們發現什麼」、目標組數與達成率、KPI 門檻燈號（線平衡 ≥85%、稼動 ≥65%、目標節拍）、各站時間分配（作業中／等料／被擋／有料未開工）、CT 分佈（P5／中位數／P95／95% CI／CV）、學習曲線、流程時間 FT、產出率、Little's Law 檢核、流程效率、場次比較、計算方式說明。
4. **🧪 What-if 模擬**：離散事件模擬（數位孿生）＋孿生驗證；①瓶頸加速多少才夠（看瓶頸轉移）②半成品（緩衝）要放多少 ③多一個人放哪站最有效 ④自訂情境組合比較。
5. **⏱ 現場實作**：
   - 📱 **QR 掃碼模式（正式現場）**：與老師版相同流程——各站 QR 桌牌 → 手機掃描 → `timer.html` 計時寫入 Supabase；本頁每 5 秒從雲端讀回，以「工站順序圖＋在製品」看板顯示半成品、可開工、累計完工、站後待領與燈號，並列出各站 QR Code。
   - 🖥 **單機計時（備援／練習）**：設定方式與管理中心「自訂工站前後流向關係」相同（① 工站流向：STxx ➡️ 送往 ➡️ STyy／終點；② 各工站投料設定：站前半成品初始備料、本站半成品 WIP 上限），預設 G03 基準流程；一台平板／電腦直接記錄各站開工／完工（數字鍵 1~9），WIP 防呆，結束後送到分析或匯出 CSV。
6. **基準流程 G03・T1**：網站預設開啟 G03・T1；流程 ST01～ST04（組裝椅腳）→ ST05（4 支椅腳卡好）→ ST06（鎖螺絲）→ ST07（裝中間 H 桿）。
7. 移除「重工／報廢柏拉圖」（不良率仍顯示在 KPI 與進階分析）。

## 頁面
| 頁面 | 用途 |
|---|---|
| `index.html` → 📊 分析儀表板 | KPI、站別 WIP vs 上限、WIP 階梯時間軸（>600 秒空窗折疊）、In/Out 累積、拓撲燈號、CT／等待／稼動率、重工／報廢柏拉圖、事件明細篩選、CSV/JSON 匯出 |
| `index.html` → 🔬 進階分析 | 自動發現、目標達成、時間分配、CT 分佈、學習曲線、FT／Little's Law、場次比較、計算方式 |
| `index.html` → 🧪 What-if 模擬 | 離散事件模擬：瓶頸加速、緩衝、加人、自訂情境 |
| `index.html` → ⏱ 現場實作 | 工站計時、WIP 防呆、即時看板、送到分析 |
| `index.html` → 🏭 生產監控 | 工站燈號看板、統計摘要與瓶頸、活動 Takt、WIP／Starved 時間軸、Buffer 平均／最大 WIP、齊套待開工、線外 Rework 成本、Event Log、Relay JSON 3.0 匯出 |
| `index.html` → 🛠 管理中心 | PIN 解鎖（預設 1688，15 分鐘自動上鎖）、測試／正式模式、開工防呆與完工冷卻、組別設定、各組專屬網址、工站拓撲編輯器、刪除／清空、重建 WIP、結束 Run |
| `qrcode.html` | 產生各組各工站的 QR 桌牌（可列印） |
| `timer.html` | 學生掃工站 QR 後開啟的計時器，寫入開工／完工紀錄 |

網址參數：`?group=G03&round=T5&lock=1`（鎖定組別場次）、`&view=insights|sim|live|production|admin`、`&dryrun=1`（攔下所有寫入，安全測試用）。

## 建立自己的資料庫
1. 在 https://supabase.com 建立專案。
2. SQL Editor → New query → 貼上 `supabase/schema.sql` → Run。
3. Project Settings → API Keys，把 Project URL 與 **publishable** key 填進 `js/config.js`（不要填 secret / service_role key）。

## 本機執行
```
python -m http.server 8765
```
開啟 http://localhost:8765

## 結構
| 檔案 | 說明 |
|---|---|
| `js/config.js` | 資料庫設定（全站唯一） |
| `js/sb.js` | 共用 Supabase 讀寫層（含 dryrun 開關） |
| `js/cloud.js` | 儀表板資料讀取 |
| `js/data.js` | 統一資料模型、匯入防呆、分析公式（`// [HOOK]` 標示可調參數） |
| `js/charts.js` | Chart.js 圖表與 SVG 拓撲 |
| `js/app.js`, `js/views.js` | 儀表板互動、頁面切換 |
| `js/metrics.js`, `js/insights.js` | 進階指標計算、自動發現、進階分析頁 |
| `js/sim.js` | 離散事件模擬引擎與 What-if 頁 |
| `js/flowboard.js` | 儀表板「拓撲流向與燈號」：工站順序圖與在製品（WIP）看板 |
| `js/live.js`, `js/liveqr.js` | 現場實作頁（單機計時／QR 掃碼即時看板） |
| `css/extra.css` | V3 新頁面樣式 |
| `js/production.js` | 生產監控頁 |
| `js/admin.js`, `js/flowEditor.js` | 管理中心、工站拓撲編輯器 |
| `js/qrcode.js`, `js/timer.js` | QR 桌牌、掃碼計時 |
| `supabase/schema.sql` | 建表腳本 |
| `CONTRACT.md` | 模組介面與計算口徑 |
