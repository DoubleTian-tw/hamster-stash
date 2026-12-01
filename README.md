# collection-bot

社群收藏單一入口：在 iOS 把 IG／FB／Threads 貼文分享給 Telegram Bot → Worker 抓 og meta → Gemini 產生摘要與兩個候選標籤 → 你用按鈕確認標籤與重要度 → 寫入 Notion。每週日 09:00（台灣時間）推一則彙整。

技術：Cloudflare Workers + D1 + Gemini（`gemini-3.5-flash-lite`，免費層）+ Notion API + Telegram Bot API。

## 流程與行為

- `POST /telegram`：驗證 `X-Telegram-Bot-Api-Secret-Token`，只處理 `ALLOWED_TELEGRAM_USER_ID`，其他人靜默忽略。
- 傳網址、純文字或截圖皆可。IG／FB／Threads 以 iPhone Safari UA 抓取。
- 內容被截斷（FB 約 190 字以「...」結尾）或重點在圖／留言時，Bot 請你補一張截圖；你**下一則傳的照片**會綁到最近一筆在等截圖的項目（取 ≤1280px 版本），連同文字重算摘要。IG Reel 屬影片內容，不會要求截圖。
- 標籤按鈕（兩個候選＋「其他標籤…」展開五類）與重要度（高／中／低）**都選好**才寫入 Notion，狀態設為「已歸檔」。沒回應就維持「待確認」。
- Gemini 503／429／逾時最多重試 1 次；失敗時存成「未摘要」並用白話回覆。Notion 寫入失敗時保留「待確認」並回報，不會自動重試（再按一次按鈕即重試）。
- 排程：`0 1 * * SUN`（UTC）＝台灣週日 09:00。內容：待確認筆數＋近 7 天已歸檔項目（高→中→低）。

## Notion 資料庫欄位（請自行建立，名稱需完全一致）

| 欄位 | 型別 | 備註 |
|---|---|---|
| 標題 | title | |
| 連結 | url | |
| 摘要 | rich text | |
| 標籤 | select | 選項：`AI 新聞`、`技術文章`、`工具與開源`、`課程學習`、`其他` |
| 重要度 | select | 選項：`高`、`中`、`低` |
| 狀態 | select | 至少要有 `已歸檔`（Bot 目前只寫入這個值） |
| 日期 | date | 歸檔當天（台灣時區） |

建立 Notion integration，並在資料庫右上角「⋯ → Connections」把 integration 加進去。寫入使用 Notion-Version `2026-12-01`。

## Secrets 清單（用 `npx wrangler secret put <名稱>` 自行貼上，勿寫入程式或 commit）

| 名稱 | 說明 |
|---|---|
| `TELEGRAM_BOT_TOKEN` | 向 `@BotFather` 建立 Bot 取得 |
| `TELEGRAM_WEBHOOK_SECRET` | 自訂隨機字串（A–Z a–z 0-9 _ -，1–256 字），可用 `openssl rand -hex 24` 產生 |
| `ALLOWED_TELEGRAM_USER_ID` | 你的 Telegram 數字 ID（可傳訊息給 `@userinfobot` 查詢） |
| `GEMINI_API_KEY` | Google AI Studio 免費金鑰 |
| `NOTION_TOKEN` | Notion integration 的 Internal Integration Secret |
| `NOTION_DATA_SOURCE_ID` | 資料庫的 data source ID（Notion API 2025-09-03 起以 data source 為寫入 parent；ID 不是機密，目前值為 `42946025-8e55-81ec-a055-000b44e31aa4`）。可在資料庫 ⋯ → 「Manage data sources」複製，或用 `GET /v1/databases/{id}` 的 `data_sources` 取得 |

## 部署

```sh
npm install
npx wrangler d1 create collection-bot          # database_id 已填入 wrangler.jsonc；換帳號部署才需重建
npx wrangler d1 migrations apply collection-bot --remote
npx wrangler secret put TELEGRAM_BOT_TOKEN     # 其餘 secrets 同理
npx wrangler deploy
```

設定 webhook。以下指令請**自己在終端機**執行（不要貼到聊天或 commit）；`TG_SECRET` 重新產生並覆蓋 Worker 上的 `TELEGRAM_WEBHOOK_SECRET`，確保兩邊一致：

```sh
export TG_SECRET=$(openssl rand -hex 24)
printf %s "$TG_SECRET" | npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
read -s TG_TOKEN          # 貼上 Bot token 後按 Enter（不會顯示）
curl -sS "https://api.telegram.org/bot$TG_TOKEN/setWebhook" \
  -d "url=https://collection-bot.q135135x.workers.dev/telegram" \
  -d "secret_token=$TG_SECRET" \
  -d 'allowed_updates=["message","callback_query"]'
# 檢查（url 應為上面的網址、last_error_message 應為空）
curl -sS "https://api.telegram.org/bot$TG_TOKEN/getWebhookInfo"
unset TG_SECRET TG_TOKEN
```

## 本機開發與測試

```sh
npm test                                              # Vitest（mock fetch／Gemini／Telegram／Notion／D1）
printf 'TELEGRAM_WEBHOOK_SECRET=local\nALLOWED_TELEGRAM_USER_ID=<你的ID>\n' > .dev.vars   # 已在 .gitignore
npx wrangler d1 migrations apply collection-bot --local
npx wrangler dev --test-scheduled                     # 另可 curl "localhost:8787/__scheduled?cron=0+1+*+*+SUN" 測彙整
```

回歸檢查（7 則貼文；需 `GEMINI_API_KEY` 環境變數，每連結只抓一次）：

```sh
node scripts/regression.mjs --fetch-only                       # 只驗證 og 抓取
GEMINI_API_KEY=... node scripts/regression.mjs --image-dir <放 8.jpg…14.jpg 的資料夾>
```

## 已知限制

FB 內文約 190 字被截斷；Threads 只有首則；IG Reel 只有貼文文字。v1 不做提醒、30 天淡出，也沒有「未摘要」項目的重新摘要指令。舊的 `/probe`、`/summarize`、`/models` 端點已移除。
