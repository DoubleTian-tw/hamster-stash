# collection-bot

社群收藏單一入口：在 iOS 把 IG／FB／Threads 貼文分享給 Telegram Bot → Worker 抓 og meta → Gemini 產生摘要與兩個候選標籤 → 你用按鈕確認標籤與重要度 → 寫入 Notion。每週日 09:00（台灣時間）推一則彙整。

技術：Cloudflare Workers + D1 + Gemini（`gemini-3.5-flash-lite`，免費層）+ Notion API + Telegram Bot API。

## 流程與行為

- `POST /telegram`：驗證 `X-Telegram-Bot-Api-Secret-Token`，只處理 `ALLOWED_TELEGRAM_USER_ID`，其他人靜默忽略。
- **連結 → 自動收藏**：一則訊息最多 3 個連結，各一筆；連結旁的文字會一併給 Gemini 當參考。同一連結（去掉 utm_*、fbclid、igsh、xmt、slof、mibextid、evlk、lqvp 等追蹤參數後相同）已收藏過，只回覆目前狀態，不重複處理。
- **Gemini**（`gemini-3.5-flash-lite`，thinking 設 `minimal`）每筆收藏一次請求，產生 title／one_liner／key_points／list_items／cautions／兩個候選標籤／is_truncated／needsScreenshot。平台由程式依網址判斷。Telegram 只顯示標題、一句話與前 3 個重點，完整內容歸檔後在 Notion 看。
- **沒有連結的純文字**：只回固定提示，不呼叫 Gemini。
- **補內容**（只限「待確認」項目）：
  - `/save 內容` 或單獨傳照片 → 選單：最多 5 則待補項目、「存成新收藏」、「取消」。
  - 回覆（reply）Bot 的收藏訊息並貼文字或照片 → 直接綁定，不出選單。
  - 補完用「原始內容＋補充」重算，發新訊息並讓舊按鈕失效。照片取 ≤1280px 版本。
  - 待指派內容存在 D1 `pending_inputs`，沒按按鈕就靜置；每週彙整的 cron 順便清掉超過 7 天的紀錄。
- 指令：`/start`（三步驟導覽＋「看全部指令」按鈕，並呼叫 `setMyCommands` 更新指令選單；每次部署後傳一次 `/start` 即可更新選單）、`/help`、`/pending`（待確認前 10 筆）、`/save 內容`、`/remove`（待確認／未摘要前 10 筆）、`/weekly`（手動推送每週彙整，與週日 cron 同一函式，只推訊息、無副作用，已列入指令選單）。
- **不收藏**：確認訊息與「未摘要」回覆都有「🗑 不收藏」按鈕，按下後再確認一次，狀態改為「已取消」、不寫 Notion。已歸檔的項目 Bot 不提供移除，會提示到 Notion 刪除。已取消的連結之後再傳可重新收藏。
- 所有訊息都附原始連結（D1 `original_url`，未去追蹤參數），歸檔完成訊息有「在 Notion 開啟」「原始貼文」兩顆按鈕；Bot 訊息一律關閉連結預覽。
- Bot 簡介（`setMyDescription`）程式不會設定，請自行在 `@BotFather` 貼上。
- 標籤按鈕（兩個候選＋「其他標籤…」展開五類）與重要度（高／中／低）**都選好**才寫入 Notion（欄位＋頁面內文），狀態設為「已歸檔」。沒回應就維持「待確認」。
- Gemini 503／429／逾時最多重試 1 次；失敗時存成「未摘要」並用白話回覆（重傳同連結會重新處理）。Notion 寫入失敗時保留「待確認」並回報，不自動重試。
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
| 平台 | select | 選項：`Threads`、`IG`、`FB`、`其他`（程式依網址判斷） |

頁面內文依序為：（若被截斷）⚠️ 警示、「重點」項目符號、「清單／步驟」編號清單、「注意事項」項目符號。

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
npx wrangler d1 migrations apply collection-bot --local   # 0001～0003
npx wrangler dev --test-scheduled                     # 另可 curl "localhost:8787/__scheduled?cron=0+1+*+*+SUN" 測彙整
```

回歸檢查（7 則貼文；需 `GEMINI_API_KEY` 環境變數，每連結只抓一次）：

```sh
node scripts/regression.mjs --fetch-only                       # 只驗證 og 抓取
GEMINI_API_KEY=... node scripts/regression.mjs --image-dir <放 8.jpg…14.jpg 的資料夾>
```

## 已知限制

FB 內文約 190 字被截斷；Threads 只有首則；IG Reel 只有貼文文字。v1 不做提醒、30 天淡出，也沒有「未摘要」項目的重新摘要指令。舊的 `/probe`、`/summarize`、`/models` 端點已移除。


指令清單的唯一來源是 `src/commands.js` 的 `COMMANDS`；新增指令只改這裡，`test/commands.test.js` 會檢查選單、/help、/start、純文字提示與每週彙整一致。

## 閱讀（第七輪）

- 每天台灣時間 08:00（cron `0 0 * * *`）推一則待閱讀（狀態＝已歸檔）：重要度 高→中→低，同級最久沒推過優先，再依收藏時間。沒有待閱讀就不發訊息。
- 導讀卡按鈕：「✅ 讀了」先把 Notion 狀態改成「閱讀完畢」，成功才改 D1；「⏭ 略過」排到同級最後並立刻送下一則（只有最新一張推播卡有效）。
- `/read`：選重要度 → 列出最多 5 筆（收藏最早在前）→ 點標題看導讀卡；此處的略過只回到清單，不改資料。
- Notion 狀態單向同步回 D1（`syncFromNotion`；因 data_sources query 回應不帶「狀態」屬性，改分別以 select equals 篩選「已歸檔」「閱讀完畢」；Notion 查不到的項目不改狀態，結果為 0 筆或對上不到一半時整批放棄）：每日推播前、`/read`、`/weekly`、週日彙整前。Notion 改成閱讀完畢→D1 同步；改回已歸檔→重新待閱讀；頁面刪除或狀態改成其他→D1 設為已取消。同步失敗只記狀態碼，照 D1 現有資料繼續。
- 需要 migration `0004_reading.sql`（`last_pushed_at`、`read_at`、`push_message_id`）。
