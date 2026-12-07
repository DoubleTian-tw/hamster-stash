---
name: update-spec
description: >-
  為 hamster-stash 進行 MVP 方向把關並維護 docs/SPEC.md。當使用者討論新功能、調整 Bot 流程或狀態、檢核核心目標與 Non-Goals 邊界、或修改 docs/SPEC.md 時使用（Review scope alignment and update docs/SPEC.md）。不要用於寫程式、修 bug、改測試、改 migration、修改 DATA.md 或部署。
---

# update-spec

把關 `hamster-stash` 的 MVP 方向與邊界，並以一致的方式維護 `docs/SPEC.md`。

## 硬性邊界

- **只改 `docs/SPEC.md`**：全程嚴禁修改程式碼（`src/`）、測試（`test/`）、`migrations/`、`docs/DATA.md`、`README.md`、`AGENTS.md` 或任何設定檔；即使使用者順口要求「順便改程式」，也先完成規格收斂並提醒切回開發流程。
- **先同意再寫入**：未取得使用者對修改摘要的明確同意前，不得編輯 `docs/SPEC.md`。
- **不碰機密檔**：嚴禁讀取或輸出 `.env*`、`.dev.vars` 或任何金鑰與憑證。

## 工作流程

### 1. 讀取最新現況
- 必讀最新 `docs/SPEC.md`；不憑記憶假設目前規格。
- 若需求涉及指令、資料欄位或同步行為，唯讀核對 `src/commands.js` 與 `docs/DATA.md`，確認現況。

### 2. 方向把關與釐清
- 對照 `docs/SPEC.md` 第 1 節的「核心目標」「MVP 達標標準」與「明確不做（Non-Goals）」檢核此次想法：
  - 若落在 Non-Goals 內，直接指出衝突並確認是否要改判為「下階段項目（Next Up / Later）」或正式放寬邊界。
  - 若需求影響既有狀態流轉、排程或外部容錯，明確點出邊界情境與風險。
- 有多個待決議題時，一次只展開一題（附簡短選項）向使用者確認，不一次倒出整串問題。

### 3. 提出修改提案並等待拍板
- 在動檔前，簡潔列出：
  1. 預計增刪改的 `docs/SPEC.md` 段落與具體改法。
  2. 這次改動是否會牽動 `docs/DATA.md`、`migrations/`、`src/` 或測試（僅供評估，本次不改）。
- 取得使用者明確同意後，才編輯 `docs/SPEC.md`。

### 4. 編輯與改後自檢
修改 `docs/SPEC.md` 後，逐項檢查以下清單，未通過須修正後再回報：

- [ ] **不違反單一來源**：§2.1 僅指向 `src/commands.js`，未重新貼回重複的指令對照表。
- [ ] **內部一致**：新增或調整的流程、狀態轉換（§3 狀態流轉表）與防呆規則（§4）彼此無矛盾。
- [ ] **務實可驗證**：未寫入超出外部 API 逾時或 Workers 限制的硬性時間保證。
- [ ] **維持精簡**：不複製 `docs/DATA.md` 的完整表結構，不堆疊「第 N 輪」補丁日記。
- [ ] **嚴守可寫範圍**：僅 `docs/SPEC.md` 有變更，未動其他檔案。

## 完成回報格式

1. 本次修改的 `docs/SPEC.md` 段落摘要（1–3 點）。
2. **後續開發提醒（僅在有牽動時列出）**：明確指出下一步實作需同步調整的檔案（例如 `docs/DATA.md`、`src/commands.js`、`src/handler.js`、`migrations/` 或對應測試），不做實作。
