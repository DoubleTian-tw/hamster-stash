/**
 * 對外文案的唯一來源（人設：囤囤鼠，住在手機裡、一起愛囤貨的熟人倉鼠同夥）。
 * 規則（test/copy.test.js 會掃整個 COPY）：
 * - persona 區每則文案以「1 個括號動作」開頭（2–6 字），一則訊息最多 1 個，不插在標題、摘要或按鈕之間。
 * - 不報總積欠數、「下次再說」完全中性、「放生」不二次確認不惋惜。
 * - 禁用詞（去 AI 味）：太棒了！／繼續保持！／已成功為您…／為您的知識庫增添…／希望這對你有幫助。
 * - 葉節點只能是：字串、字串陣列（輪替池）、或只吃字串／數字參數的函式（回傳字串，或 null 表示該參數下不適用）。
 * 新增訊息：只改這裡，呼叫端用下方的 say* 與命名函式。
 */

// ───────────── 輪替 ─────────────

const render = (e, args) => (typeof e === "function" ? e(...args) : e);

let rng = Math.random;
const lastPick = new Map();
/** 測試用：固定亂數（傳 null 還原）。 */
export function setRandom(fn) { rng = fn || Math.random; lastPick.clear(); }

/** 從池中隨機挑一句，同一個 key 不連續兩次同一句（高頻訊息用）。 */
export function say(key, pool, ...args) {
  const list = pool.map((e) => render(e, args)).filter((s) => s != null);
  if (list.length === 1) return list[0];
  let i = Math.min(Math.floor(rng() * list.length), list.length - 1);
  if (lastPick.get(key) === i) i = (i + 1) % list.length;
  lastPick.set(key, i);
  return list[i];
}

/** 依序號輪替（排程訊息用；序號連續就保證不連續兩次同一句，不靠記憶體）。 */
export function sayBy(pool, ordinal, ...args) {
  const list = pool.map((e) => render(e, args)).filter((s) => s != null);
  return list[((ordinal % list.length) + list.length) % list.length];
}

const TPE_MS = 8 * 3600000;
const taipeiDays = (now) => Math.floor((now.getTime() + TPE_MS) / 86400000);
/** 台灣日期序號（每天 +1） */
export const dayOrdinal = (now = new Date()) => taipeiDays(now);
/** 台灣週序號（週一為一週起點，每週 +1） */
export const weekOrdinal = (now = new Date()) => Math.floor((taipeiDays(now) + 3) / 7);
/** 深讀時段序號：週二 0、週四 1、週六 2（其他時間手動觸發視為 0），每週 ×3，連續的時段序號相差 1 */
export function sessionOrdinal(now = new Date()) {
  const wd = (taipeiDays(now) + 4) % 7; // 週日 0
  const slot = wd === 4 ? 1 : wd === 6 ? 2 : 0;
  return weekOrdinal(now) * 3 + slot;
}

// ───────────── 人設文案 ─────────────

const persona = {
  // ① 剛收藏
  // 收到連結、開始處理時先回的佔位訊息；處理完會被改成確認卡（或錯誤文案），所以不留在聊天室。不催、不報進度
  processing: [
    "（叼回窩裡）收到，正在讀這則…",
    "（啃了一口）收到囉，我先翻翻這則內容…",
    "（捧著跑）收到，整理好馬上給你看…",
  ],
  confirmOpen: [
    "（啪地接住）手速很快嘛，我先整理成這樣，沒問題就塞倉庫：",
    "（接住）又挖到什麼好東西？先幫你理好重點，確認一下：",
  ],
  archived: [
    "（塞進倉庫）收妥了，放心去忙吧。",
    "（拍拍手）塞好囉，之後再找時間拿出來配。",
  ],
  cancelled: "（鬆手）好喔，這則不收，當沒看過。",
  removed: "（清掉）移除了，口袋清爽。",

  // ② 主動推播
  dailyOpen: [
    (n) => `（探頭）早安，今天挑了 ${n} 則短的配早餐，瞄完摘要也算看過：`,
    (n) => (Number(n) === 3 ? "（遞三張卡）早安，今天這 3 則都很短，掃過重點就能收工：" : null),
    (n) => `（探頭）早，挑了 ${n} 則好消化的，趁咖啡還沒涼翻一下：`,
  ],
  deepOpen: [
    "（雙手捧上）這週比較花時間的清單，挑 1、2 則有興趣的就好，沒空也能直接放生：",
    "（抱一疊出來）這幾篇比較有份量，選 1、2 則想看的標起來，其他先放著沒關係：",
  ],
  dayDone: [ // n＝當天那張推播卡的則數（通常 3）
    () => "（滿足拍肚）今天這批全部搞定，剩下的交給明天。",
    (n) => `（伸懶腰）今日 ${n} 則清完收工，倉庫又輕了一點。`,
  ],

  // ③ 三顆按鈕回饋
  read: [
    "（拍拍手）這則收工！",
    "（點頭）消化掉一則，漂亮。",
    "（畫勾）看完了，幫你收起來囉。",
  ],
  release: [
    "（輕輕放走）掰掰啦，紀錄還留著，哪天想找隨時翻出來。",
    "（收進舊盒子）放生成功，腦袋又多了一點空間。",
    "（揮揮小手）這則先放生，之後想查都還在紀錄裡。",
  ],
  snooze: [
    "（塞回口袋）好喔，改天再拿出來給你看。",
    "（收回去）沒問題，下次有空再碰面。",
  ],

  // ④ 週日彙整（total＝看完＋放生；有進度：total ≥ 1。只有一邊有數字時不寫另一邊）
  weeklyProgress: [
    (total, read, drop) => {
      const what = Number(drop) === 0 ? `看完 ${read} 則` : Number(read) === 0 ? `果斷放生 ${drop} 則` : `處理掉 ${total} 則，看完 ${read} 則、果斷放生 ${drop} 則`;
      return `（泡杯茶）這週${what}，比光存不看強多了。`;
    },
    (total, read, drop) => {
      const what = Number(drop) === 0 ? `看了 ${read} 則` : Number(read) === 0 ? `放生了 ${drop} 則` : `看了 ${read} 則、放生 ${drop} 則`;
      return `（翻小本本）這週幫 ${total} 則找到下文：${what}，倉庫清爽不少。`;
    },
  ],
  weeklyLow: [
    "（拍拍肩）這週忙翻了吧？文章跑不掉，下週有空再翻幾則就好。",
    "（泡杯熱茶）這週辛苦了，忙起來本來就沒空翻文章，下週再慢慢配早餐。",
  ],

  // ⑤ 主動指令
  start: "（探頭）嗨，我是囤囤鼠。看到想存的貼文或連結直接丟給我，我幫你整理重點塞進倉庫，每天早上再挑 3 則短的配早餐。輸入 /help 可以看所有指令。",
  helpOpen: "（遞小抄）用法很簡單，丟連結或文字給我就會幫你整理。下面這些指令隨時能叫我：",
  readOpen: "（打開倉庫門）想翻哪一類？",
  readEmpty: "（探頭往裡看）這區空空的，沒東西卡著真不錯。",
  pendingOpen: "（翻翻口袋）這幾則還沒確認要不要收進倉庫：",
  pendingEmpty: "（拍拍手）口袋清空了，沒有待確認的項目。",

  // 學習收藏庫（/learn）
  learnPick: "（攤開小本本）這篇裡你想學哪幾門？點一下勾選，選好按「存入」：",
  learnNoCourses: "（翻了翻）這篇我拆不出一門一門的課，可能內容沒抓完整。你可以自己補一門，或先回原文挑。",
  learnSaved: (n, skipped) => (Number(n) > 0
    ? `（收進小本本）存了 ${n} 門，打 /learn 就能翻${Number(skipped) > 0 ? `；另外 ${skipped} 門之前就存過，略過` : ""}。`
    : "（翻翻小本本）這幾門之前都存過了，沒有新增。"),
  learnOpen: "（翻開小本本）想學的課都在這，點一門看詳情：",
  learnEmpty: "（探頭看小本本）收藏庫還是空的。資源清單類的短讀卡上有「📚 挑課」，勾想學的課存進來；也能按下面「➕ 自己加」自己寫一門。",
  learnStarted: "（捲起袖子）開學囉，這門會出現在深讀時段的「📚 學習中」。",
  learnFinished: "（蓋章）學完一門，從清單畢業了。",
  learnRemoved: "（劃掉）這門先移除，小本本清爽一點。",
  learnCancelled: "（收起小本本）好，這篇先不挑。",
  // 手動新增與編輯：提示都要「回覆這則訊息」才算數
  learnAskName: "（遞出小本本）想加哪一門課？回覆這則訊息，寫下課名就好。",
  learnAskNewName: "（遞出小本本）想改成什麼名字？回覆這則訊息，寫下新的課名就好。",
  learnAskSummary: "（拿起筆）這門課一句話怎麼說？回覆這則訊息，30 字內就好。",
  learnAskUrl: "（遞出紙條）把課程連結貼給我，回覆這則訊息就好，要 http 或 https 開頭。",
  learnManualSaved: (name) => `（寫進小本本）記下了：${name}。想補摘要或連結，點下面。`,
  learnDupAsk: (name, status) => `（歪頭）小本本裡已經有「${name}」了，目前狀態：${status}。還要再存一筆嗎？`,
  learnFieldGot: (label) => `（點點頭）${label}記下了，還沒寫進收藏庫。看下面的面板，沒問題就按「💾 儲存」。`,
  learnManualCancelled: "（收起筆）好，這門不加了。",

  // ⑥ 邊界與錯誤
  quota: "（頰囊塞滿了）今天的整理額度用完了，先休息一下，明天再繼續囤！",
  fetchFail: "（抓抓頭）這個連結我讀不到內文。",
  deepFull: (n) => `（抱不住了）手上已經有 ${n} 則深讀在進行中囉，先處理掉一則再換這篇吧。`,
  glitch: "（手滑）剛才整理到一半卡住了，過一分鐘再丟一次給我試試。",
};

// ───────────── 按鈕文字（一律不放括號動作） ─────────────

const buttons = {
  read: "✅ 看完了",
  release: "🫳 放生",
  snooze: "⏭ 下次再說",
  readDone: "✅ 已看完",
  releaseDone: "🫳 已放生",
  snoozeDone: "⏭ 下次再說",
  edit: "✏️ 編輯",
  editN: (n) => `✏️ 編輯 ${n}`,
  save: "💾 儲存",
  cancel: "取消",
  setInProgress: "📌 設為進行中",
  notion: "在 Notion 開啟",
  original: "原始貼文",
  prev: "⬅️ 上一頁",
  next: "➡️ 下一頁",
  allCommands: "看全部指令",
  noSave: "🗑 不收藏",
  confirm: "確定",
  back: "返回",
  readBack: "⬅️ 返回",
  moreTags: "其他標籤…",
  importance: (v) => `重要度 ${v}`,
  resummarize: (title) => `重新摘要：${title}`,
  saveAsNew: "存成新收藏",
  short: (n) => `⚡ 短讀 (${n})`,
  mid: (n) => `⏱ 中讀 (${n})`,
  continueReading: (n) => `🚧 繼續讀 (${n})`,
  long: (n) => `📖 長讀 (${n})`,
  accept: "✅ 收下",
  released: (n) => `🫳 已放生 (${n})`,
  level: (l, n) => `${l} (${n})`,
  pickCourses: "📚 挑課",
  pickCoursesN: (n) => `📚 挑課 ${n}`,
  learnSave: (n) => `💾 存入 (${n})`,
  learnPrev: "⬅️ 上五筆",
  learnNext: "➡️ 下五筆",
  learnStart: "▶️ 開始學",
  learnFinish: "🎓 學完了",
  learnRemove: "🗑 移除",
  learnBack: "⬅️ 回收藏庫",
  learnSeeAll: "📚 看收藏庫",
  learnAddSelf: "➕ 自己加",
  learnAddOne: "✏️ 補一門",
  learnAddSummary: "＋摘要",
  learnAddUrl: "＋連結",
  learnEdit: "✏️ 編輯",
  learnEditName: "✏️ 改名稱",
  learnEditSummary: "✏️ 改摘要",
  learnEditUrl: "✏️ 改連結",
  learnClearSummary: "🧹 清掉摘要",
  learnClearUrl: "🧹 清掉連結",
  learnDupSave: "還是存",
};

// ───────────── 指令清單（選單與 /help 的唯一來源，commands.js 由此產生） ─────────────

const commands = [
  { command: "pending", menu: "查看待確認的收藏", help: "查看待確認的收藏，可直接點選收藏或重新摘要" },
  { command: "save", usage: "內容", menu: "補內容或存純文字", help: "補內容給待補的收藏，或存成新收藏" },
  { command: "remove", menu: "移除待確認的項目", help: "移除待確認或未摘要的項目" },
  { command: "read", menu: "閱讀收藏", help: "選短讀／中讀／長讀與重要度挑一則來讀，或救回放生的收藏；每天 08:00 也會推 3 則短讀" },
  { command: "learn", menu: "學習收藏庫", help: "看挑進收藏庫的課，可自己加課、編輯名稱／摘要／連結，也能開始學、學完了或移除；開始學的課會出現在深讀時段" },
  { command: "weekly", menu: "查看每週彙整", help: "手動查看每週彙整" },
  { command: "help", menu: "使用說明", help: "顯示這份說明" },
];

// ───────────── 其他訊息（功能性說明、狀態與提示；語意沿用，集中於此） ─────────────

const msg = {
  hint: (commandLine) => `我只收藏連結喔。把貼文分享給我或貼上連結；要補內容或存純文字，請用 /save 內容。\n\n${commandLine}`,
  helpTips: "• 分享或貼上連結（IG／Threads／FB 皆可，一次最多 3 個）→ 自動整理摘要，標籤、重要度與時長都幫你預選好，按「✅ 收下」就歸檔\n• 內容不完整時：用 /save 內容 貼上原文，或「回覆」那則收藏訊息貼文字／傳截圖\n• 找舊收藏：在和囤囤鼠的聊天室用 Telegram 搜尋，輸入標題關鍵字、作者或帳號\n• 資源清單類（例如免費課程目錄）的卡片上有「📚 挑課」，勾想學的課存進 /learn 收藏庫；也能在 /learn 按「➕ 自己加」自己寫一門",
  unknownCommand: "不認識這個指令。",
  moved: "已移到下方（請用最新的那張卡）",
  safe: { 已歸檔: "這筆已經歸檔了", 已取消: "這筆已取消收藏", 閱讀完畢: "這筆已經讀完了", 已放生: "這筆已經放生了" },
  noSupplementDone: "這筆已經歸檔了，不能再補內容。",
  noSupplement: "這筆目前不能補內容。",
  archivedRemove: (title) => `「${title}」已經歸檔了。想停止推播，請按下方的「🫳 放生」。請不要在 Notion 刪除，刪頁後還是會收到推播。`,
  alreadySaved: (status, link) => `這則已經收藏過了，目前狀態：${status}。\n🔗 ${link}`,
  failSummaryTail: (link) => `已先存成「未摘要」，內容沒有遺失。\n請「回覆」這則訊息貼上原文或傳截圖，也可以用 /save 內容 選這則收藏。${link ? `\n🔗 ${link}` : ""}`,
  fetchReason: (reason) => `原因：${reason}`,
  downloadPhotoFail: "下載截圖失敗，請再傳一次。",
  downloadImageFail: "下載圖片失敗，請再傳一次。",
  supplementKeep: "原本的收藏保持不變。",
  noPending: "目前沒有待確認的項目。",
  pendingMore: (n) => `還有 ${n} 筆，處理後再查看`,
  unsummarized: "［未摘要］",
  removeWhich: "要移除哪一則？",
  saveUsage: "請在 /save 後面接要存的內容，例如：/save 這是原文…",
  tooManyLinks: (max, extra) => `一次最多處理 ${max} 個連結，多出來的 ${extra} 個請分開傳。`,
  menuExpired: "這個選單已失效",
  notFoundItem: "找不到那一筆收藏。",
  notFoundThis: "找不到這筆收藏",
  menuCancelled: "已取消。",
  removeAsk: (title, link) => `確定不收藏這則？\n${title}\n🔗 ${link}`,
  removeKept: "好的，已保留。",
  alreadyCancelled: "這筆已經取消收藏了",
  noSummaryYet: "這筆還沒有摘要，請按「重新摘要」",
  resummarizing: "重新摘要中…",
  alreadySummarized: "這筆已經摘要好了，請重新 /pending",
  cardStale: "這則訊息已更新，請用最新的那則",
  depthChanged: (label) => `已改成${label}`,
  summaryAuthor: (author) => `作者／帳號：${author}`,

  // 歸檔
  archiveFail: (why) => `寫入 Notion 失敗了${why}（資料還保留在待確認，沒有遺失）。檢查 Notion 設定後，可再按「✅ 收下」重試，也可用 /pending 重開確認卡。`,
  archiving: "這筆正在收進倉庫，稍等一下。",
  archivedInfo: (tag, importance, depth, note) => `標籤：${tag}　重要度：${importance}　時長：${depth}${note}`,
  archivedDropped: (names) => `\n（Notion 資料庫沒有「${names}」欄位，已略過、只存在 Bot 內；要同步請在 Notion 手動新增）`,

  // 確認卡
  summaryTruncated: "⚠️ 原文被截斷，可能不完整",
  summaryIncomplete: "內容看起來不完整。請優先貼上原文文字：回覆這則訊息，或用 /save 內容 選這則收藏。複製不到時，可以回覆這則訊息傳截圖。",
  summaryAccept: "標籤、重要度與時長都幫你預選好了，沒問題直接按「✅ 收下」；想改就點選後再收下。",
  summaryAutoArchive: "待確認超過 12 小時，早上 8 點會自動收進倉庫。想略過，可以先按「🗑 不收藏」。",
  pickFirst: "請先選好標籤與重要度，再按「✅ 收下」",
  // 時長與重要度一行：⏱ 約 N 分鐘・短讀｜重要度：高（理由）；缺的部分略過
  metaTime: (min, label) => `⏱ 約 ${min} 分鐘・${label}`,
  metaLevel: (label) => `${label}`,
  metaUnclassified: "尚未分類時長",
  metaImportance: (imp) => `重要度：${imp}`,
  // 理由用半形括號：全形括號會被當成人設的括號動作（一則訊息最多 1 個、只能在句首或句尾），確認卡開場已經有一個
  metaImportanceWhy: (imp, why) => `重要度：${imp} (${why})`,
  pendingMenuAsk: "這段內容要放到哪一則？",
  pendingMenuNone: "（目前沒有待補內容的項目，可存成新收藏）",
  untitled: "未命名",
  untitledItem: "未命名收藏",
  noLink: "［無連結］",

  // 導讀卡
  readingKeyPoints: "重點",
  readingList: "清單／步驟",
  readingCautions: "注意事項",
  readingTooLong: "（內容過長已截斷，完整內容請在 Notion 看）",
  inProgress: "🚧 進行中",

  // 每日推播／深讀時段
  deepInProgressHead: "🚧 上次挑的（進行中）",
  deepMidHead: (max) => `⏱ 中讀（重要度高→收藏最早，最多 ${max} 則）`,
  deepLongHead: (max) => `📖 長讀（重要度高→收藏最早，最多 ${max} 則）`,
  deepFoot: (max) => `點標題展開導讀卡；進行中最多 ${max} 則。`,
  deepFullToast: (max) => `進行中已有 ${max} 則，先替舊的決定去向`,
  deepFullHint: "請先替舊的決定去向（✅ 看完了／🫳 放生；⏭ 下次再說會保留進行中）：",
  snoozeKeepsProgress: "這則還留在進行中。",
  quickGone: "這筆已改成短讀，不在中讀／長讀清單了",
  onlyDeepProgress: "只有中讀或長讀可以設為進行中",
  progressSet: "已設為進行中",
  progressAlready: "本來就在進行中",

  // /read
  readNoneAll: "目前沒有待閱讀的收藏。",
  readOnlyReleased: "待讀的都清空了，想回頭看放生的就點下面。",
  readUnclassified: (n) => `另外還有 ${n} 則舊收藏還沒分類成短讀／中讀／長讀，打 /sort all 重判後就會出現。`,
  readNoneDepth: (label) => `目前沒有待閱讀的${label}收藏。`,
  readLevelAsk: (label, total) => `${label}：要讀哪一級的收藏？（${total} 則）`,
  readLevelNone: (label, level) => `${label}重要度「${level}」目前沒有待閱讀的收藏。`,
  readLevelHead: (label, level) => `${label}重要度「${level}」待閱讀（進行中在前，其餘依收藏時間）：`,
  readProgressHead: "🚧 進行中的收藏",
  readProgressNone: "目前沒有進行中的收藏。",
  releasedNone: "目前沒有放生的收藏。",
  releasedHead: "已放生（最近放生的在前），點一下可救回待閱讀：",
  pageLine: (page, pages, total) => `第 ${page}／${pages} 頁，共 ${total} 則`,
  revivedAlready: "這筆已經在待閱讀了",
  revivedCant: "這筆不能救回",
  revivedToast: "已救回待閱讀",
  revived: (title) => `↩️ 已救回待閱讀\n${title}`,
  reviveFail: "救回時 Notion 沒有回應成功，這筆還是放生狀態。請稍後再從 /read 的「已放生」重試。",
  notionNoUpdate: "Notion 沒有更新成功",
  stale: { 閱讀完畢: "這筆已經讀完了", 已取消: "這筆已取消收藏", 已放生: "這筆已經放生了" },
  notReadable: "這筆還不能閱讀",
  pushExpired: "這張推播卡已經過期，請用最新的那張",
  finishFail: {
    rd: "標記看完時 Notion 沒有回應成功，這筆還是待閱讀，沒有遺失。請稍後再按一次「✅ 看完了」。",
    rr: "放生時 Notion 沒有回應成功，這筆還是待閱讀，沒有遺失。請稍後再按一次「🫳 放生」。",
  },

  // 編輯面板
  editHint: "✏️ 編輯中：選好後按「💾 儲存」才會寫入",
  editPending: (list) => `✏️ 編輯中，尚未儲存：${list}`,
  editImportance: (v) => `重要度 ${v}`,
  editNoChange: "沒有變更",
  editSaved: "已儲存",
  editFail: (why) => `儲存時 Notion 沒有回應成功${why}，這筆維持原本的設定，沒有遺失；你選的內容還留在編輯面板上，請稍後再按一次「💾 儲存」。`,

  // /sort（owner）
  sortNone: (all, note) => `沒有需要${all ? "重判" : "補標"}的項目${all ? "（已歸檔的收藏都已用新準則判過）" : "（已歸檔的收藏都已有時長）"}。${note}`,
  sortManualNote: (n) => `（其中 ${n} 則你手動改過，重要度沒動，只補上時長）`,
  sortStart: (all, n, total) => `開始${all ? "重判" : "判斷"} ${n} 則已歸檔收藏的時長與重要度（共 ${total} 則待處理），請稍候…`,
  sortDone: (all, short, mid, long, impChanged) => `時長與重要度${all ? "重判" : "補標"}完成：⚡ 短讀 ${short} 則、⏱ 中讀 ${mid} 則、📖 長讀 ${long} 則；重要度有變動 ${impChanged} 則`,
  sortFailed: (n) => `判斷失敗 ${n} 則，維持原狀，沒有遺失。`,
  sortNotionFail: (n) => `有 ${n} 則沒能同步到 Notion（Bot 內已更新，Notion 維持舊的）。`,
  sortLeft: (left, cmd) => (left > 0 ? `還剩 ${left} 則，需要再打一次 ${cmd}。` : "全部處理完了，不用再打。"),
  sortFix: "判斷不準的話，用 /read 展開那則，按「✏️ 編輯」修正。",
  sortImp: (from, to) => `［重要度 ${from}→${to}］`,

  // 學習收藏庫
  learnPickHint: "點課名勾選或取消，按「💾 存入」才會寫進收藏庫。",
  learnPickCount: (n) => `已勾 ${n} 門`,
  learnPickSaved: "［已存］",
  learnPickNone: "還沒勾任何一門",
  learnPickNotLearnable: "這篇不是資源清單，沒有挑課",
  learnPickStale: "這個挑課面板已失效，請從原卡片重新打開",
  learnPageLine: (page, pages, total) => `第 ${page}／${pages} 頁，共 ${total} 門`,
  learnSource: (title) => `來源：${title}`,
  learnStatus: (status) => `狀態：${status}`,
  learnRemoveAsk: (name) => `確定從收藏庫移除這門課？\n${name}`,
  learnGone: "這門課已經不在收藏庫了",
  learnSourceGone: "來源文章已不在了",
  learnUrl: (url) => `🔗 課程連結：${url}`,
  learnNone: "（沒有）",
  learnEditHead: "✏️ 編輯中：改好按「💾 儲存」才會寫進收藏庫，按「取消」就維持原樣。",
  learnEditBody: (name, summary, url) => `名稱：${name}\n摘要：${summary}\n連結：${url}`,
  learnDraftGone: "這個面板已失效，請重新操作",
  learnNameEmpty: "課名不能是空的，請再回覆這則訊息一次。",
  learnNameTooLong: (max, n) => `課名最多 ${max} 字，這個有 ${n} 字，請縮短後再回覆這則訊息。`,
  learnNameHasUrl: "課名請只寫名稱，連結等存好後按「＋連結」補。請再回覆這則訊息一次。",
  learnSummaryTooLong: (max, n) => `摘要最多 ${max} 字，這個有 ${n} 字，請縮短後再回覆這則訊息。`,
  learnUrlBad: "連結要是 http 或 https 開頭的完整網址（中間不能有空白），請再回覆這則訊息一次。",
  learnDeepHead: (max) => `📚 學習中（你按過「開始學」的課，最多 ${max} 門，點課名看詳情）`,

  // 每週彙整
  digestTitle: "📬 每週收藏彙整",
  digestPending: (n) => `待確認：${n} 筆`,
  digestUnread: (n, delta) => `待閱讀 ${n} 則（比上週 ${delta}）`,
  digestRateNone: (label, follow) => `${label}：—（本週沒有新增；看完＋放生 ${follow} 則）`,
  digestRate: (label, rate, follow, added) => `${label}：${rate}%（看完＋放生 ${follow}／新增 ${added}）`,
  digestQuickLabel: "⚡ 短讀本週有下文率",
  digestDeep: (mid, long, sessions, followed) => `📖 深讀時段：中讀待讀 ${mid} 則、長讀待讀 ${long} 則；本週有挑的時段 ${sessions} 個，其中挑中的都有下文 ${followed} 個`,
  digestInProgressNone: "進行中：無",
  digestInProgressHead: "進行中：",
  digestNoNew: "本週沒有新歸檔的項目。",
  digestNewHead: (n) => `本週新增 ${n} 筆`,
  digestTag: (tag) => `標籤：${tag}`,
  digestLowNoNew: "本週沒有新收藏。",

  // 錯誤
  unexpected: persona.glitch,
  geminiBusy: persona.glitch,
  geminiPayment: "AI 摘要服務額度不足，需要付費方案，請檢查帳號。",
};

export const COPY = { persona, buttons, commands, msg };

// ───────────── 命名呼叫（呼叫端用） ─────────────

export const processing = () => say("processing", persona.processing);
export const confirmOpen = () => say("confirmOpen", persona.confirmOpen);
export const archived = () => say("archived", persona.archived);
export const feedbackRead = () => say("read", persona.read);
export const feedbackRelease = () => say("release", persona.release);
export const feedbackSnooze = () => say("snooze", persona.snooze);
export const dayDone = (n = 3) => say("dayDone", persona.dayDone, n);
/** 每日 08:00 開場（依台灣日期輪替，連續兩天不同句） */
export const dailyOpen = (n, now = new Date()) => sayBy(persona.dailyOpen, dayOrdinal(now), n);
/** 深讀時段開場（依時段序號輪替） */
export const deepOpen = (now = new Date()) => sayBy(persona.deepOpen, sessionOrdinal(now));
/** 週日彙整開場：處理數 ≥ 1 為有進度，否則低能量週 */
export const weeklyOpen = (read, drop, now = new Date()) => {
  const total = read + drop;
  return total >= 1 ? sayBy(persona.weeklyProgress, weekOrdinal(now), total, read, drop) : sayBy(persona.weeklyLow, weekOrdinal(now));
};
