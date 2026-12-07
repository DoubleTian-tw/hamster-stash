# DATA.md — hamster-stash（囤囤鼠）資料與名詞字典

## 1. 核心名詞與列舉值對照

### 1.1 收藏狀態（`STATUS` in `src/db.js`）
| 中文值（D1） | 程式常數 | Notion「狀態」值 | 說明 |
|---|---|---|---|
| `未摘要` | `STATUS.UNSUMMARIZED` | 不寫入 | 剛建立、抓取失敗或 Gemini 失敗 |
| `待確認` | `STATUS.PENDING` | 不寫入 | 摘要完成，等待選標籤與重要度 |
| `已歸檔` | `STATUS.DONE` | `已歸檔` | 已寫入 Notion，等同「待閱讀」 |
| `閱讀完畢` | `STATUS.READ` | `閱讀完畢` | 已讀完，不再進入每日推播與 `/read` |
| `已放生` | `STATUS.RELEASED` | `放生` | 從已歸檔放生（不想讀了），不再進入每日推播與 `/read`；可從 `/read` 救回 |
| `已取消` | `STATUS.CANCELLED` | 不寫入 | 歸檔前點不收藏；重傳同連結會重置原紀錄 |

- D1 狀態 ↔ Notion 值對照以 `NOTION_STATUS`（`src/db.js`）為準；注意 D1 是「已放生」、Notion 是「放生」。

### 1.2 固定分類值
- **標籤（`TAGS` in `src/gemini.js`，5 類）**：`AI 新聞`、`技術文章`、`工具與開源`、`課程學習`、`其他`
- **重要度（`IMPORTANCE` in `src/telegram.js`，3 級）**：`高`、`中`、`低`
- **平台（`platformOf` in `src/fetcher.js`，4 類）**：`Threads`、`IG`、`FB`、`其他`（依網址網域判斷；不存作者）
- **消化方式（`DEPTH` in `src/db.js`）**：`快讀`（看摘要就夠）、`深讀`（要找時間看原文或動手做）；`items.depth` 為 NULL（既有項目尚未補標）視同快讀。
- **事件類型（`EVENT` in `src/db.js`）**：`saved`（新收藏或重新收藏已取消的連結）、`archived`（寫入 Notion 成功）、`pushed`（每日推播送出，每則一筆）、`done`（看完）、`released`（放生）、`snoozed`（下次再說）、`revived`（從已放生／閱讀完畢回到已歸檔）、`summarize_call`（每次呼叫 Gemini 前記一筆，含失敗；`/sort` 每則也記一筆）、`picked`（深讀挑成進行中）、`depth_changed`（切換消化方式，含編輯面板與確認卡）、`edited`（單篇編輯重要度或分類）
- **事件來源（`SOURCE` in `src/db.js`）**：`daily`（每日推播卡）、`read`（`/read` 卡與已放生清單）、`manual`（使用者在聊天中收藏／歸檔／觸發摘要，或在 Notion 手動改狀態後經同步偵測）、`weekly`（保留給週彙整互動，尚未使用）、`deep`（深讀時段的卡片與按鈕）

---

## 2. D1 資料表結構（目前生效至 `0007_depth_rubric.sql`）

### 2.1 `items`（收藏主表）
| 欄位 | 型別 | 預設／約束 | 用途 |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | 內部主鍵 |
| `chat_id` | INTEGER | NOT NULL | Telegram 對話 ID |
| `message_id` | INTEGER | NOT NULL | 使用者原始訊息 ID |
| `src_key` | TEXT | NOT NULL UNIQUE | `chat:message:idx`，防 Telegram 重送 |
| `bot_message_id` | INTEGER | | 最新確認卡／未摘要卡訊息 ID（舊按鈕失效判斷） |
| `url` | TEXT | | 抓取與寫入 Notion 用的連結 |
| `original_url` | TEXT | | 使用者分享的原始連結（未去追蹤參數，回覆顯示用） |
| `url_norm` | TEXT | | 正規化連結（去追蹤參數／www／hash／尾斜線，去重用） |
| `platform` | TEXT | | `Threads`／`IG`／`FB`／`其他` |
| `title` | TEXT | | Gemini 產生的 20–30 字標題 |
| `raw_text` | TEXT | | 抓到的原文與補充文字 |
| `summary` | TEXT | | 舊版摘要相容欄；新版寫入同 `one_liner` |
| `one_liner` | TEXT | | 40 字內一句話摘要 |
| `key_points` | TEXT | | JSON 陣列（3–5 條重點） |
| `list_items` | TEXT | | JSON 陣列（原文清單／步驟，最多 12 項） |
| `cautions` | TEXT | | JSON 陣列（限制、費用、風險等注意事項） |
| `is_truncated` | INTEGER | NOT NULL DEFAULT 0 | 原文是否被截斷（0／1） |
| `candidate_tags` | TEXT | | JSON 陣列（2 個 AI 候選標籤） |
| `selected_tag` | TEXT | | 使用者選定的標籤 |
| `importance` | TEXT | | 使用者選定的重要度（`高`／`中`／`低`） |
| `status` | TEXT | NOT NULL DEFAULT `'未摘要'` | 收藏狀態（見 1.1） |
| `awaiting_screenshot` | INTEGER | NOT NULL DEFAULT 0 | 是否建議補截圖（對應 `needsScreenshot`） |
| `notion_page_id` | TEXT | | 對應的 Notion 頁面 ID |
| `notion_url` | TEXT | | Notion 頁面開啟網址 |
| `last_pushed_at` | TEXT | | 最近一次每日推播或「下次再說」的 ISO 時間（排序用） |
| `read_at` | TEXT | | 標記閱讀完畢的 ISO 時間（放生或回到已歸檔時清空） |
| `push_message_id` | INTEGER | | 所屬的最新一張每日推播卡 Telegram message ID（一張卡對應最多 3 則；新推播前全部清空，按過按鈕的該則也清空） |
| `depth` | TEXT | | 消化方式（`快讀`／`深讀`）；Gemini 摘要時判斷，使用者可切換；NULL＝尚未補標，視同快讀（`0006`） |
| `in_progress_at` | TEXT | | 深讀「進行中」的挑選時間；NULL＝沒在進行中，最多同時 2 則；看完、放生、切成快讀或 Notion 同步離開已歸檔時清空（`0006`） |
| `depth_rubric` | INTEGER | | 該項目的 `depth` 是依第幾版判斷準則判的（`DEPTH_RUBRIC` in `src/db.js`，目前 2）；NULL＝舊準則。`/sort all` 只重判版本較低且未被手動改過的項目，Gemini 摘要與 `/sort` 判完會寫入目前版本（`0007`） |
| `created_at` | TEXT | NOT NULL | 建立時間（ISO 8601 UTC） |

- **索引**：`idx_items_status_created (status, created_at)`、`idx_items_url_norm (url_norm)`、`idx_items_bot_message (chat_id, bot_message_id)`。

### 2.2 `pending_inputs`（待指派補充內容暫存）
| 欄位 | 型別 | 預設／約束 | 用途 |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | 暫存 ID（選單 callback 用） |
| `chat_id` | INTEGER | NOT NULL | Telegram 對話 ID |
| `message_id` | INTEGER | NOT NULL | 使用者訊息 ID |
| `kind` | TEXT | NOT NULL | `text` 或 `photo` |
| `content` | TEXT | | 補充文字或圖片說明 |
| `file_id` | TEXT | | Telegram 照片 file_id（取 ≤1280px） |
| `created_at` | TEXT | NOT NULL | 建立時間；週日排程清除超過 7 天紀錄 |

### 2.3 `events`（事件紀錄）
| 欄位 | 型別 | 預設／約束 | 用途 |
|---|---|---|---|
| `id` | INTEGER | PK AUTOINCREMENT | 事件 ID |
| `user_id` | INTEGER | NOT NULL | 使用者 Telegram ID；第一批固定寫 owner（`ALLOWED_TELEGRAM_USER_ID`），留給多人版 |
| `item_id` | INTEGER | | 對應 `items.id` |
| `type` | TEXT | NOT NULL | 事件類型（見 1.2） |
| `source` | TEXT | NOT NULL | 事件來源（見 1.2） |
| `created_at` | TEXT | NOT NULL | 事件時間（ISO 8601 UTC） |

- **索引**：`idx_events_type_created (type, created_at)`、`idx_events_item (item_id)`。
- **用途**：週彙整「快讀有下文率」（近 7 天快讀項目的 `done`＋`released` ÷ 近 7 天新增快讀則數）、深讀時段統計（`picked`＋`source=deep` 依台灣日期分組）與「待讀量比上週增減」（新增 − `done` − `released` ＋ `revived`）；`/read` 已放生清單依最近 `released` 事件排序；`summarize_call` 供估算 Gemini 免費層用量。
- Notion 同步造成的狀態變更記 `source=manual`；`已取消` 經同步還原屬修正誤判，不記事件。

---

## 3. Notion 資料庫欄位與頁面結構

使用 Notion API 版本 `2026-12-01`，透過 `NOTION_DATA_SOURCE_ID` 建立頁面與查詢。資料庫欄位名稱須完全一致：

| Notion 欄位 | 型別 | 寫入來源 | 備註 |
|---|---|---|---|
| `標題` | title | `itemTitle(item)` | 上限 100 字 |
| `連結` | url | `items.url` | 有值才寫入 |
| `摘要` | rich_text | `one_liner \|\| summary` | 上限 2000 字 |
| `標籤` | select | `selected_tag` | 5 類固定選項；單篇編輯儲存時與重要度一次 PATCH，成功才改 D1 |
| `重要度` | select | `importance` | `高`／`中`／`低`；單篇編輯儲存時與標籤一次 PATCH，成功才改 D1 |
| `狀態` | select | `已歸檔`／`閱讀完畢`／`放生` | 歸檔寫 `已歸檔`；點「看完了」PATCH 為 `閱讀完畢`；點「放生」PATCH 為 `放生`；救回 PATCH 回 `已歸檔`。「放生」選項於第一次寫入時由 Notion 自動新增（需 Integration 有資料庫寫入權限，否則請手動新增此選項） |
| `日期` | date | 歸檔當天 | `Asia/Taipei`（`YYYY-MM-DD`） |
| `平台` | select | `platform` | `Threads`／`IG`／`FB`／`其他` |
| `消化方式` | select（選填，**需手動新增**，選項 `快讀`／`深讀`） | `depth` | **只有資料庫已有此欄位才寫入**（歸檔、編輯、補標時；以 `GET data_sources/{id}` 檢查欄位存在且型別為 select），沒有就只存 D1；Bot 不建立欄位。建頁被 400 點名（或疑似）此欄位時，會拿掉它重試一次，歸檔不失敗 |

- **頁面內文區塊順序（單頁上限 100 blocks）**：
  1. 若 `is_truncated = 1`：段落 `⚠️ 原文被截斷，可能不完整`
  2. `## 重點` → `key_points` 項目符號清單（舊資料無 `key_points` 時改拆 `summary` 行）
  3. `## 清單／步驟` → `list_items` 編號清單（有值才寫）
  4. `## 注意事項` → `cautions` 項目符號清單（有值才寫）

---

## 4. D1 ↔ Notion 同步對應與後續預告

- **D1 → Notion（即時寫入）**：
  - 歸檔成功才回寫 D1 `status = 已歸檔`、`notion_page_id`、`notion_url`。
  - 點「✅ 看完了」先 PATCH Notion 為 `閱讀完畢`，成功才更新 D1 `status = 閱讀完畢` 與 `read_at`。
  - 點「🫳 放生」先 PATCH Notion 為 `放生`，成功才更新 D1 `status = 已放生`（`read_at` 清空）。
  - `/read` 救回先 PATCH Notion 為 `已歸檔`，成功才更新 D1 `status = 已歸檔`。
- **Notion → D1（單向狀態同步，`syncFromNotion`）**：
  - 僅同步 `status` 欄位；分別以 `select equals` 分頁查詢 `已歸檔`、`閱讀完畢` 與 `放生`（`放生` 查詢回 400 時視為 0 筆，因選項可能尚未建立）。
  - 比對鍵：`notion_page_id` 與 Notion 頁面 ID 一律去連字號轉小寫比對。
  - `read_at`：同步為 `閱讀完畢` 時寫入 `read_at`；同步為 `已歸檔` 或 `已放生` 時清空 `read_at`（設為 `NULL`）。
  - 狀態變更寫入 `events`（`done`／`released`／`revived`，`source=manual`）。
  - 護欄：Notion 查不到不改 D1；有效結果 0 筆或 D1 有效項目匹配率低於 50% 整批中止；D1 若為 `已取消` 但有 `notion_page_id` 且 Notion 明確回傳狀態時自動還原（`/remove` 移除者無 `notion_page_id` 不受影響）。
- **下階段資料隔離預告（第一階段 3–5 位親友）**：
  - 現行 `findByNorm`、`nextToReadList`、`listOpen`、`listReleased`、`buildDigest`、`countEventsSince` 與 `syncFromNotion` 皆為單人設計；啟動第一階段多人版時，須新增使用者設定對應（Telegram ID ↔ 各自 Notion token／data_source_id）並將所有查詢、去重、排程與同步改為依使用者（`chat_id`／`user_id`）隔離。
