# hamster-stash（囤囤鼠）

社群收藏單一入口與主動回看 Telegram Bot：把 IG／FB／Threads 等貼文分享給 Bot，由 Gemini 整理結構化摘要與標籤，確認後歸檔至 Notion，並透過每日推播與 `/read` 主動回看。

技術棧：Cloudflare Workers + D1 + Gemini（`gemini-3.5-flash-lite` 免費層）+ Notion API + Telegram Bot API。

## 文件導覽
- **產品方向、流程與防呆規則**：[docs/SPEC.md](./docs/SPEC.md)
- **名詞對照、D1 與 Notion 欄位**：[docs/DATA.md](./docs/DATA.md)
- **AI 協作規範**：[AGENTS.md](./AGENTS.md)（`CLAUDE.md` 指向此檔）

## 本機開發與測試

環境需求：**Node.js >= 22.13**（測試使用內建 `node:sqlite`，22.13 起免實驗旗標）。

```sh
npm install
npm test                                              # Vitest 單元與流程測試
npx vitest run test/<檔名>.test.js                     # 跑單一測試檔
```

本機啟動 Worker（需先建立 `.dev.vars`，已在 `.gitignore` 中排除）：

```sh
# 僅在檔案不存在時建立，避免覆寫既有設定
test -f .dev.vars || printf 'TELEGRAM_WEBHOOK_SECRET=local\nALLOWED_TELEGRAM_USER_ID=<你的ID>\n' > .dev.vars
npx wrangler d1 migrations apply collection-bot --local
npm run dev
```

若不想真的呼叫 Telegram，可另開一個回 `{"ok":true,"result":{"message_id":1}}` 的本機假伺服器，啟動時加上 `--var TELEGRAM_API_BASE:http://127.0.0.1:<port>`（僅本機用，正式環境不要設定）。

手動觸發排程測試：`wrangler.jsonc` 只有一個 cron，派工依 `time`（scheduledTime，UTC 毫秒時間戳）查 `src/schedule.js` 的排程表，不看 `cron` 參數；`time` 沒落在排程時段上，Bot 什麼都不會做。

```sh
curl "http://localhost:8787/__scheduled?time=1780358400000"   # 2026-06-02 00:00 UTC，每日 08:00 推播 3 則
curl "http://localhost:8787/__scheduled?time=1780794000000"   # 2026-06-07（週日）01:00 UTC，週日 09:00 彙整
curl "http://localhost:8787/__scheduled?time=1780403400000"   # 2026-06-02（週二）12:30 UTC，深讀時段
curl "http://localhost:8787/__scheduled?time=1780711200000"   # 2026-06-06（週六）02:00 UTC，深讀時段
```

回歸檢查腳本（需自備 `GEMINI_API_KEY`）：

```sh
node scripts/regression.mjs --fetch-only
GEMINI_API_KEY=... node scripts/regression.mjs --image-dir <圖片資料夾>
```

## Secrets 清單

使用 `npx wrangler secret put <名稱>` 逐一設定，勿寫入程式碼或 commit：

| 名稱 | 說明 |
|---|---|
| `TELEGRAM_BOT_TOKEN` | 向 `@BotFather` 建立 Bot 取得 |
| `TELEGRAM_WEBHOOK_SECRET` | 自訂隨機字串（A–Z a–z 0–9 _ -，1–256 字），可用 `openssl rand -hex 24` 產生 |
| `ALLOWED_TELEGRAM_USER_ID` | 允許使用的 Telegram 數字 ID（可向 `@userinfobot` 查詢） |
| `GEMINI_API_KEY` | Google AI Studio 免費專案金鑰 |
| `NOTION_TOKEN` | Notion Internal Integration Secret |
| `NOTION_DATA_SOURCE_ID` | Notion 資料庫的 data source ID（於資料庫 `⋯ → Manage data sources` 複製） |

## 部署與 Webhook 設定

> Worker 名稱為 `hamster-stash`；D1 資料庫沿用既有的 `collection-bot`（`database_id` 見 `wrangler.jsonc`），不需重建資料表。

1. 在 Notion 依 [docs/DATA.md](./docs/DATA.md) 建立資料庫欄位，並於右上角 `⋯ → Connections` 加入 Integration。
2. 套用 D1 migration、設定 Secrets 並部署：

```sh
npm install
# 僅換帳號或全新部署時才需重建 D1：
# npx wrangler d1 create collection-bot
npx wrangler d1 migrations apply collection-bot --remote
npx wrangler secret put TELEGRAM_BOT_TOKEN   # 其餘 Secrets 同理
npm run deploy
```

3. 於本機終端機設定 Telegram Webhook（不貼聊天、不 commit；此步驟會重產並同步覆蓋 `TELEGRAM_WEBHOOK_SECRET`）：

```sh
export TG_SECRET=$(openssl rand -hex 24)
printf %s "$TG_SECRET" | npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
read -s TG_TOKEN   # 貼上 Bot token 後按 Enter（不會顯示）
curl -sS "https://api.telegram.org/bot$TG_TOKEN/setWebhook" \
  -d "url=https://<你的-worker-網址>/telegram" \
  -d "secret_token=$TG_SECRET" \
  -d 'allowed_updates=["message","callback_query"]'
curl -sS "https://api.telegram.org/bot$TG_TOKEN/getWebhookInfo"
unset TG_SECRET TG_TOKEN
```

4. 部署完成後，在 Telegram 傳一次 `/start` 更新指令選單；Bot 簡介（`setMyDescription`）請自行在 `@BotFather` 設定。
