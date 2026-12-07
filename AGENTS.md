# AGENTS.md

## 動工前對齊
- 新增功能或改動行為前，先讀 `docs/SPEC.md`（目標、不做清單、流程）與 `docs/DATA.md`（欄位對照）；超出 MVP 邊界或會影響既有資料時，先確認再改碼。
- 改到流程、狀態、D1 migration 或 Notion 欄位時，同一輪同步更新 `docs/SPEC.md` 或 `docs/DATA.md`。

## 專案慣例與踩坑紅線
- 套件管理一律用 `npm`（已鎖 `package-lock.json`），不混用 pnpm／yarn；不經確認不新增 production 套件。
- `src/` 維持單一職責的扁平結構，不拆重型分層（如 domain／repository 層），也不引入前端框架或 Durable Objects。
- **指令單一來源**：Bot 選單與說明文案由 `src/commands.js` 的 `COMMANDS` 統一產生；指令分派邏輯在 `src/handler.js`（`/start` 獨立處理，不列於選單）。增刪改指令時兩處須對齊，不再於 `docs/SPEC.md` 重複維護指令表。
- **Notion 同步防呆**：Notion 查不到的項目不可自動改為「已取消」；同步回傳 0 筆或異常時須整批中止，避免誤蓋 D1 狀態。
- **免費層邊界**：Gemini 維持免費專案金鑰與單次精簡呼叫，不新增會大量增加呼叫次數的設計。

## 驗證與操作指令
- 全部測試：`npm test`
- 單檔測試：`npx vitest run test/<檔名>.test.js`
- 本機開發：`npm run dev`
- 資料表變更：一律在 `migrations/` 新增編號 SQL 檔，不手改遠端結構（`test/helpers.js` 會自動依檔名排序載入 `migrations/*.sql`，新增 migration 後務必跑 `npm test` 驗證）。
- 線上部署（`npm run deploy`）僅在 Owner 明確要求時執行；完整部署與 Webhook 步驟見 `README.md`。

## 安全提醒
- 不讀取、修改、輸出或 commit `.env*`、`.dev.vars` 或任何金鑰與 token（硬性封鎖請同時依賴各工具的權限／hook 設定）。
