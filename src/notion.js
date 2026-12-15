import { applyNotionStates, NOTION_STATUS, STATUS, DEPTHS } from "./db.js";

const LIMIT = 2000;
// NOTION_API_BASE 僅供本機 wrangler dev 指向假伺服器走流程；正式環境不設定
const api = (env) => env.NOTION_API_BASE || "https://api.notion.com";
const rtChunks = (s) => {
  s = String(s ?? "");
  const out = [];
  for (let i = 0; i < s.length; i += LIMIT) out.push({ type: "text", text: { content: s.slice(i, i + LIMIT) } });
  return out.length ? out : [{ type: "text", text: { content: "" } }];
};

export function taipeiDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(d); // YYYY-MM-DD
}

export function itemTitle(item) {
  const t = item.title || (item.raw_text || "").split("\n").find((l) => l.trim()) || (item.one_liner || item.summary || "").split("\n")[0] || "未命名收藏";
  return t.trim().slice(0, 100);
}

const parse = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

const heading = (t) => ({ object: "block", type: "heading_2", heading_2: { rich_text: rtChunks(t) } });
const para = (t) => ({ object: "block", type: "paragraph", paragraph: { rich_text: rtChunks(t) } });
const bullet = (t) => ({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: rtChunks(t) } });
const numbered = (t) => ({ object: "block", type: "numbered_list_item", numbered_list_item: { rich_text: rtChunks(t) } });

/** 頁面內文；單頁 children 上限 100 個區塊 */
export function buildChildren(item) {
  const kp = parse(item.key_points);
  const li = parse(item.list_items);
  const ca = parse(item.cautions);
  const blocks = [];
  if (item.is_truncated) blocks.push(para("⚠️ 原文被截斷，可能不完整"));
  // 舊項目沒有 key_points：把舊摘要每行當重點
  const points = kp.length ? kp : item.one_liner ? [] : String(item.summary || "").split("\n").filter(Boolean);
  if (points.length) {
    blocks.push(heading("重點"));
    for (const p of points) blocks.push(bullet(p));
  }
  if (li.length) { blocks.push(heading("清單／步驟")); for (const x of li) blocks.push(numbered(x)); }
  if (ca.length) { blocks.push(heading("注意事項")); for (const x of ca) blocks.push(bullet(x)); }
  return blocks.slice(0, 100);
}

/** Notion 資料庫的「消化方式」select 欄位名稱；資料庫沒有這個欄位時一律略過，不改 Notion 結構 */
export const NOTION_DEPTH_PROP = "消化方式";

/** select 欄位目前有哪些選項名稱 */
const optionNames = (prop) => (prop?.select?.options ?? []).map((o) => o?.name);

/** 「消化方式」缺少的三級選項（短讀／中讀／長讀）；owner 要先在 Notion 把選項改成這三個，Bot 才會同步（Notion 寫入不存在的選項會自動新增，所以先確認） */
export const missingDepthOptions = (prop) => { const have = optionNames(prop); return DEPTHS.filter((d) => !have.includes(d)); };

/** 資料庫已有「消化方式」select 欄位、且已有 短讀／中讀／長讀 三個選項才回 true；查不到或失敗一律視為沒有（不擋主流程） */
export async function notionDepthSupported(env) {
  try {
    const res = await notionFetch(env, `${api(env)}/v1/data_sources/${env.NOTION_DATA_SOURCE_ID}`, "GET");
    if (!res.ok) return false;
    const j = await res.json();
    const prop = j?.properties?.[NOTION_DEPTH_PROP];
    return prop?.type === "select" && missingDepthOptions(prop).length === 0;
  } catch {
    return false;
  }
}

/** 更新頁面的「消化方式」（呼叫端須先確認欄位存在） */
export async function setNotionDepth(env, pageId, depth) {
  const res = await notionFetch(env, `${api(env)}/v1/pages/${pageId}`, "PATCH", { properties: { [NOTION_DEPTH_PROP]: { select: { name: depth } } } });
  if (!res.ok) await notionFail(env, res);
}

/** 一次更新頁面的多個 select 屬性（{ 重要度: "高", 標籤: "其他" }）；失敗拋錯，由呼叫端決定是否改 D1 */
export async function setNotionSelects(env, pageId, selects) {
  const properties = Object.fromEntries(Object.entries(selects).map(([k, name]) => [k, { select: { name } }]));
  const res = await notionFetch(env, `${api(env)}/v1/pages/${pageId}`, "PATCH", { properties });
  if (!res.ok) await notionFail(env, res);
}

export async function archiveToNotion(env, item) {
  const props = {
    標題: { title: rtChunks(itemTitle(item)).slice(0, 1) },
    摘要: { rich_text: rtChunks((item.one_liner || item.summary || "").slice(0, LIMIT)) },
    標籤: { select: { name: item.selected_tag } },
    重要度: { select: { name: item.importance } },
    狀態: { select: { name: NOTION_STATUS[STATUS.DONE] } },
    日期: { date: { start: taipeiDate() } },
    平台: { select: { name: item.platform || "其他" } },
  };
  if (item.url) props.連結 = { url: item.url };
  if (item.depth && (await notionDepthSupported(env))) props[NOTION_DEPTH_PROP] = { select: { name: item.depth } };
  const create = (properties) => fetch(`${api(env)}/v1/pages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": "2026-12-01", "content-type": "application/json" },
    body: JSON.stringify({ parent: { type: "data_source_id", data_source_id: env.NOTION_DATA_SOURCE_ID }, properties, children: buildChildren(item) }),
    signal: AbortSignal.timeout(15000),
  });
  let res = await create(props);
  const dropped = [];
  if (res.status === 400) {
    // 資料庫缺屬性（例如沒有「消化方式」欄位）或型別不符：把 Notion 點名的選填屬性拿掉重試一次，其他屬性照常寫入。
    // 沒點名任何屬性時，若有帶「消化方式」就先當它是原因（欄位檢查可能不準）。
    const detail = await res.text().catch(() => "");
    res = { ok: false, status: 400, text: async () => detail }; // 本體只能讀一次，保留給最後失敗時的錯誤訊息
    let names = propsInMessage(detail).filter((n) => OPTIONAL_PROPS.includes(n) && n in props);
    if (!names.length && NOTION_DEPTH_PROP in props) names = [NOTION_DEPTH_PROP];
    if (names.length) {
      const rest = { ...props };
      for (const n of names) delete rest[n];
      console.error(JSON.stringify({ ev: "notion_archive_retry", status: 400, dropped: names }));
      dropped.push(...names);
      res = await create(rest);
    }
  }
  if (!res.ok) await notionFail(env, res);
  const j = await res.json();
  return { id: j.id, url: j.url || null, dropped };
}

/** 可被拿掉重試的選填屬性；標題與狀態是歸檔的核心，缺了就該失敗 */
export const OPTIONAL_PROPS = ["消化方式", "平台", "日期", "重要度", "標籤", "摘要", "連結"];
const KNOWN_PROPS = [...OPTIONAL_PROPS, "標題", "狀態"];

/** 錯誤訊息裡提到的已知屬性名稱（Notion 400 通常會點名不存在或型別不符的屬性） */
export const propsInMessage = (msg) => KNOWN_PROPS.filter((n) => String(msg || "").includes(n));

/** 拋出帶 status、props（點名的屬性）、detail（已遮蔽 secret 的前 200 字）的錯誤；日誌只記狀態碼與屬性名稱 */
/** 遮蔽 token 與 secret_／ntn_ 開頭的字串 */
const redact = (env, text) => {
  let t = String(text ?? "");
  for (const secret of [env.NOTION_TOKEN].filter(Boolean)) t = t.split(secret).join("[redacted]");
  return t.replace(/\b(secret_|ntn_)[A-Za-z0-9_-]+/g, "[redacted]");
};

/** 解析 Notion 錯誤本體 { code, message }；不是 JSON 時整段當 message */
function parseNotionError(env, raw) {
  const text = redact(env, raw);
  try { const j = JSON.parse(text); return { code: typeof j.code === "string" ? j.code : null, message: typeof j.message === "string" ? j.message : text }; } catch { return { code: null, message: text }; }
}

/** 拋出帶 status、code、apiMessage（Notion 的 message，已遮蔽 secret）、props（點名的屬性）、detail 的錯誤；日誌只記狀態碼、code 與屬性名稱 */
async function notionFail(env, res) {
  const raw = (await res.text().catch(() => "")).slice(0, 600);
  const detail = redact(env, raw).slice(0, 200);
  const { code, message } = parseNotionError(env, raw);
  const props = propsInMessage(detail);
  console.error(JSON.stringify({ ev: "notion_error", status: res.status, code, props }));
  throw Object.assign(new Error(`notion ${res.status} ${detail}`), { status: res.status, code, apiMessage: message.slice(0, 200), props, detail });
}

/** 僅用於更新單一頁面的錯誤。400 也可能是欄位驗證失敗，須確認錯誤內容。 */
export function isUnavailableNotionPage(error) {
  if (error?.status === 404) return true;
  if (error?.status && error.status !== 400) return false;
  if (["archived", "in_trash", "object_not_found"].includes(error?.code)) return true;
  const message = String(error?.apiMessage || error?.message || "").trim();
  return /^(archived|in_trash)$|\b(?:archived (?:page|block)|(?:is|was|been) archived|in (?:the )?trash|trashed (?:page|block)|could not find (?:the )?page|page (?:was )?not found)\b/i.test(message);
}

/** 給 owner 看的錯誤說明：狀態碼、Notion code、message 前 N 字（不含 secret） */
export function describeNotionError(e, max = 100) {
  if (!e?.status) return "";
  const parts = [`Notion 回應 ${e.status}`];
  if (e.code) parts.push(`code：${e.code}`);
  if (e.apiMessage) parts.push(`message：${String(e.apiMessage).slice(0, max)}`);
  if (e.props?.length) parts.push(`屬性：${e.props.join("、")}`);
  return parts.join("，");
}

// ---- /notioncheck：不看 secret，由 Worker 自己對 Notion 做三項診斷 ----
/** owner 確認的 data source ID（不是機密）；診斷時只回「相符／不相符」 */
export const EXPECTED_DATA_SOURCE_ID = "42946025-8e55-81ec-a055-000b44e31aa4";
const normId = (v) => String(v ?? "").replace(/-/g, "").toLowerCase();

async function probe(env, path) {
  try {
    const res = await notionFetch(env, `${api(env)}${path}`, "GET");
    const raw = await res.text().catch(() => "");
    let json = null;
    try { json = JSON.parse(raw); } catch {}
    if (res.ok) return { ok: true, status: res.status, json };
    const { code, message } = parseNotionError(env, raw);
    return { ok: false, status: res.status, code, message: message.slice(0, 150) };
  } catch (e) {
    return { ok: false, status: 0, code: e?.name === "TimeoutError" ? "timeout" : "network_error", message: "" };
  }
}

const failLine = (r) => `HTTP ${r.status || "—"}${r.code ? `，code：${r.code}` : ""}${r.message ? `，message：${r.message}` : ""}`;

/** 回傳診斷訊息（每項一行）。不輸出 token 或完整 ID */
export async function notionCheck(env) {
  const id = String(env.NOTION_DATA_SOURCE_ID ?? "").trim();
  const lines = ["🔎 Notion 診斷"];
  if (!env.NOTION_TOKEN) lines.push("a) token：未設定 NOTION_TOKEN");
  else {
    const me = await probe(env, "/v1/users/me");
    lines.push(me.ok ? `a) token：有效（HTTP ${me.status}），integration 名稱：${me.json?.name ?? me.json?.bot?.workspace_name ?? "（未回傳）"}` : `a) token：不可用 → ${failLine(me)}`);
  }
  if (!id) lines.push("b) data source：未設定 NOTION_DATA_SOURCE_ID");
  else {
    const ds = await probe(env, `/v1/data_sources/${id}`);
    if (ds.ok) {
      const props = Object.entries(ds.json?.properties ?? {}).map(([n, v]) => `${n}（${v?.type ?? "?"}）`);
      const prop = ds.json?.properties?.[NOTION_DEPTH_PROP];
      const has = prop?.type === "select";
      const miss = has ? missingDepthOptions(prop) : [];
      lines.push(`b) data source：可存取（HTTP ${ds.status}）`, `   欄位：${props.join("、") || "（沒有）"}`, `   「消化方式」select 欄位：${has ? "有" : "沒有（只存 Bot，Notion 不同步）"}`);
      if (has) lines.push(`   「消化方式」選項：${miss.length ? `缺 ${miss.join("、")}（請在 Notion 把選項改成 短讀／中讀／長讀，Bot 才會同步）` : "短讀／中讀／長讀齊全"}`);
    } else lines.push(`b) data source：不可用 → ${failLine(ds)}`);
  }
  const head = id ? `${id.slice(0, 8)}…${id.slice(-4)}` : "（空）";
  lines.push(`c) NOTION_DATA_SOURCE_ID：${head}；與預期值${normId(id) === normId(EXPECTED_DATA_SOURCE_ID) ? "相符" : "不相符"}`);
  return lines.join("\n");
}

const notionFetch = (env, url, method, body) =>
  fetch(url, {
    method,
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": "2026-12-01", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });

/** 把 Notion 頁面「狀態」改成對應 D1 狀態的值（已歸檔／閱讀完畢／放生） */
export async function setNotionStatus(env, pageId, d1Status) {
  const name = NOTION_STATUS[d1Status];
  if (!name) throw Object.assign(new Error("unsupported status"), { status: 0 });
  const res = await notionFetch(env, `${api(env)}/v1/pages/${pageId}`, "PATCH", { properties: { 狀態: { select: { name } } } });
  if (!res.ok) await notionFail(env, res);
}

/**
 * 查詢某個狀態的所有頁面 id（分頁讀完）。
 * 注意：data_sources query 的回應預設只帶標題屬性（實測 properties 只有「標題」），讀不到「狀態」，
 * 所以改用 select equals 篩選，由「查詢條件」決定狀態，不靠回應內容。
 */
async function queryIdsByStatus(env, name) {
  const ids = [];
  let cursor;
  do {
    const body = { page_size: 100, filter: { property: "狀態", select: { equals: name } } };
    if (cursor) body.start_cursor = cursor;
    const res = await notionFetch(env, `${api(env)}/v1/data_sources/${env.NOTION_DATA_SOURCE_ID}/query`, "POST", body);
    if (!res.ok) await notionFail(env, res);
    const j = await res.json();
    if (!Array.isArray(j.results)) throw Object.assign(new Error("notion bad response"), { status: res.status });
    for (const p of j.results) ids.push(p.id);
    cursor = j.has_more ? j.next_cursor : null;
  } while (cursor);
  return ids;
}

/**
 * Notion → D1 單向同步「狀態」：分別查「已歸檔」「閱讀完畢」「放生」三組頁面（各自分頁讀完），
 * 再由 applyNotionStates 對照 D1（含護欄）。任何一次查詢失敗就整個拋錯。診斷日誌只記數量。
 */
export async function syncFromNotion(env, db) {
  if (!env.NOTION_TOKEN || !env.NOTION_DATA_SOURCE_ID) throw Object.assign(new Error("notion not configured"), { status: 0 });
  const states = new Map();
  const counts = {};
  for (const d1 of [STATUS.DONE, STATUS.READ, STATUS.RELEASED]) {
    let ids;
    try {
      ids = await queryIdsByStatus(env, NOTION_STATUS[d1]);
    } catch (e) {
      // 「放生」選項在第一次放生前可能還不存在，篩選不存在的選項會回 400 validation_error；
      // 選項不存在代表沒有任何頁面是放生，視為 0 筆即可（查不到本來就不改 D1）。其餘錯誤照常整批中止。
      if (d1 !== STATUS.RELEASED || e?.status !== 400) throw e;
      ids = [];
    }
    counts[d1] = ids.length;
    for (const id of ids) states.set(id, d1); // 同一頁不會同時符合多者，保險起見後者覆蓋
  }
  const r = await applyNotionStates(db, states, { userId: Number(String(env.ALLOWED_TELEGRAM_USER_ID ?? "").trim()) || 0 });
  console.log(JSON.stringify({ ev: "sync", notionDone: counts[STATUS.DONE], notionRead: counts[STATUS.READ], notionReleased: counts[STATUS.RELEASED], ...r }));
  return r;
}
