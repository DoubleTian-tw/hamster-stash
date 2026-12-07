# DATA.md — hamster-stash（囤囤鼠）資料與名詞字典

## 1. 核心名詞與列舉值對照

### 1.1 收藏狀態（`STATUS` in `src/db.js`）
| 中文值（D1） | 程式常數 | Notion「狀態」值 | 說明 |
|---|---|---|---|
| `未摘要` | `STATUS.UNSUMMARIZED` | 不寫入 | 剛建立、抓取失敗或 Gemini 失敗 |
| `待確認` | `STATUS.PENDING` | 不寫入 | 摘要完成，等待選標籤與重要度 |
| `已歸檔` | `STATUS.DONE` | `已歸檔` | 已寫入 Notion，等同「待閱讀」 |
| `閱讀完畢` | `STATUS.READ` | `閱讀完畢` | 已讀完，不再進入每日推播與 `/read` |
| `已取消` | `STATUS.CANCELLED` | 不寫入 | 歸檔前點不收藏；重傳同連結會重置原紀錄 |

### 1.2 固定分類值
- **標籤（`TAGS` in `src/gemini.js`，5 類）**：`AI 新聞`、`技術文章`、`工具與開源`、`課程學習`、`其他`
- **重要度（`IMPORTANCE` in `src/telegram.js`，3 級）**：`高`、`中`、`低`
- **平台（`platformOf` in `src/fetcher.js`，4 類）**：`Threads`、`IG`、`FB`、`其他`（依網址網域判斷；不存作者）

---

## 2. D1 資料表結構（目前生效至 `0004_reading.sql`）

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
| `last_pushed_at` | TEXT | | 最近一次每日推播或略過的 ISO 時間（排序用） |
| `read_at` | TEXT | | 標記閱讀完畢的 ISO 時間 |
| `push_message_id` | INTEGER | | 最新一張推播導讀卡的 Telegram message ID |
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

---

## 3. Notion 資料庫欄位與頁面結構

使用 Notion API 版本 `2026-12-01`，透過 `NOTION_DATA_SOURCE_ID` 建立頁面與查詢。資料庫欄位名稱須完全一致：

| Notion 欄位 | 型別 | 寫入來源 | 備註 |
|---|---|---|---|
| `標題` | title | `itemTitle(item)` | 上限 100 字 |
| `連結` | url | `items.url` | 有值才寫入 |
| `摘要` | rich_text | `one_liner \|\| summary` | 上限 2000 字 |
| `標籤` | select | `selected_tag` | 5 類固定選項 |
| `重要度` | select | `importance` | `高`／`中`／`低` |
| `狀態` | select | `已歸檔` → `閱讀完畢` | 歸檔寫 `已歸檔`；點「讀了」PATCH 為 `閱讀完畢` |
| `日期` | date | 歸檔當天 | `Asia/Taipei`（`YYYY-MM-DD`） |
| `平台` | select | `platform` | `Threads`／`IG`／`FB`／`其他` |

- **頁面內文區塊順序（單頁上限 100 blocks）**：
  1. 若 `is_truncated = 1`：段落 `⚠️ 原文被截斷，可能不完整`
  2. `## 重點` → `key_points` 項目符號清單（舊資料無 `key_points` 時改拆 `summary` 行）
  3. `## 清單／步驟` → `list_items` 編號清單（有值才寫）
  4. `## 注意事項` → `cautions` 項目符號清單（有值才寫）

---

## 4. D1 ↔ Notion 同步對應與後續預告

- **D1 → Notion（即時寫入）**：
  - 歸檔成功才回寫 D1 `status = 已歸檔`、`notion_page_id`、`notion_url`。
  - 點「✅ 讀了」先 PATCH Notion 為 `閱讀完畢`，成功才更新 D1 `status = 閱讀完畢` 與 `read_at`。
- **Notion → D1（單向狀態同步，`syncFromNotion`）**：
  - 僅同步 `status` 欄位；分別以 `select equals` 分頁查詢 `已歸檔` 與 `閱讀完畢`。
  - 比對鍵：`notion_page_id` 與 Notion 頁面 ID 一律去連字號轉小寫比對。
  - `read_at`：同步為 `閱讀完畢` 時寫入 `read_at`；同步改回 `已歸檔` 時清空 `read_at`（設為 `NULL`）。
  - 護欄：Notion 查不到不改 D1；有效結果 0 筆或 D1 有效項目匹配率低於 50% 整批中止；D1 若為 `已取消` 但有 `notion_page_id` 且 Notion 明確回傳狀態時自動還原（`/remove` 移除者無 `notion_page_id` 不受影響）。
- **下階段資料隔離預告（第一階段 3–5 位親友）**：
  - 現行 `findByNorm`、`nextToRead`、`listOpen`、`buildDigest` 與 `syncFromNotion` 皆為單人設計；啟動第一階段多人版時，須新增使用者設定對應（Telegram ID ↔ 各自 Notion token／data_source_id）並將所有查詢、去重、排程與同步改為依使用者（`chat_id`／`user_id`）隔離。
