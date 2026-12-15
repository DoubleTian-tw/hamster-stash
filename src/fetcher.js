const UA_BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1";
const UA_BOT = "TelegramBot (like TwitterBot)";
const WEB_BODY_LIMIT = 5000;
export const WEB_DESCRIPTION_ONLY = "僅抓到網頁簡介，非全文\n";
export const WEB_BODY_EXCERPT = "僅抓到網頁正文節錄，非全文\n";

const decodeCodePoint = (entity, code) => code <= 0x10ffff ? String.fromCodePoint(code) : entity;

export function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (entity, h) => decodeCodePoint(entity, parseInt(h, 16)))
    .replace(/&#(\d+);/g, (entity, d) => decodeCodePoint(entity, Number(d)))
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function meta(html, prop) {
  for (const tag of html.match(/<meta[^>]+>/gi) || []) {
    const p = /(?:property|name)=["']([^"']+)["']/i.exec(tag);
    if (!p || p[1].toLowerCase() !== prop) continue;
    const c = /content=("([^"]*)"|'([^']*)')/i.exec(tag);
    if (c) return decodeEntities(c[2] ?? c[3]);
  }
  return null;
}

const URL_RE = /https?:\/\/[^\s<>"'，。）)]+/gi;

export function extractUrls(text) {
  return [...new Set(String(text || "").match(URL_RE) || [])];
}

export function extractUrl(text) {
  return extractUrls(text)[0] ?? null;
}

const TRACKING = /^(utm_.*|fbclid|igsh|igshid|xmt|slof|mibextid|evlk|lqvp|gclid|ref|ref_src)$/i;

/** 去追蹤參數、小寫主機、去 www／hash／結尾斜線，用於去重 */
export function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
    u.searchParams.sort();
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "") || "";
    const q = u.searchParams.toString();
    return `${u.protocol}//${host}${path}${q ? "?" + q : ""}`;
  } catch {
    return url;
  }
}

export function platformOf(url) {
  let h = "";
  try { h = new URL(url).hostname.toLowerCase(); } catch { return "其他"; }
  const is = (d) => h === d || h.endsWith("." + d);
  if (is("threads.com") || is("threads.net")) return "Threads";
  if (is("instagram.com")) return "IG";
  if (is("facebook.com") || is("fb.com") || is("fb.watch")) return "FB";
  return "其他";
}

export function isSocial(url) {
  return /(^|\.)(instagram\.com|facebook\.com|fb\.com|fb\.watch|threads\.(com|net))$/i.test(new URL(url).hostname);
}

/** 社群 og:title 常用「作者 on 平台: 內文」，只取前面的署名 */
export function postAuthor(url, page = {}) {
  const titleAuthor = platformOf(url) === "其他" ? null : /^(.+?)\s+on\s+(?:Threads|Instagram|Facebook)(?:\s*:|$)/i.exec(page.title || "")?.[1];
  const accountOf = (link) => platformOf(link) === "Threads" ? /^\/(@[\w.]+)(?:\/|$)/.exec(new URL(link).pathname)?.[1] : null;
  const author = titleAuthor || page.author?.trim() || accountOf(page.finalUrl) || accountOf(url);
  return author?.replace(/\s+/g, " ").trim().slice(0, 120) || null;
}

/** 優先取文章或主內容區，沒有語意標籤時再取頁面內文。 */
function extractBody(html) {
  const visible = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(head|script|style|noscript|template|svg|nav|aside|footer|form)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  const main = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i.exec(visible)?.[1]
    ?? /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(visible)?.[1]
    ?? /<body\b[^>]*>([\s\S]*)/i.exec(visible)?.[1]
    ?? visible;
  const blockTag = /^<\/?(?:address|article|blockquote|br|div|dl|dt|dd|h[1-6]|hr|li|main|ol|p|pre|section|table|td|th|tr|ul)\b/i;
  const text = decodeEntities(main.replace(/<[!/a-z](?:[^<>"']|"[^"]*"|'[^']*')*>/gi, (tag) => blockTag.test(tag) ? " " : ""))
    .replace(/\s+/g, " ").trim();
  return /[\p{L}\p{N}]/u.test(text) ? text : "";
}

/** 社群取 og／meta，其餘公開 HTML 優先取正文。 */
export async function fetchPage(url) {
  const social = isSocial(url);
  const ua = social ? UA_BROWSER : UA_BOT;
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": ua, Accept: "text/html,application/xhtml+xml", "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, reason: `對方網站回應 ${res.status}` };
    const finalUrl = res.url || url;
    const publicPage = !social && !isSocial(finalUrl);
    const type = res.headers.get("content-type");
    if (publicPage && type && !/^(text\/html|application\/xhtml\+xml)\b/i.test(type)) return { ok: false, reason: "對方網站未回傳 HTML 網頁" };
    const html = await res.text();
    const title = meta(html, "og:title") || decodeEntities(/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? "");
    const description = (meta(html, "og:description") || meta(html, "description"))?.trim() || null;
    const visible = publicPage ? extractBody(html) : "";
    const text = visible === title.replace(/\s+/g, " ").trim() ? "" : visible;
    if (!description && !text && (publicPage || !title)) return { ok: false, reason: "頁面沒有可讀取的內文（可能需要登入）" };
    const chars = Array.from(text.slice(0, WEB_BODY_LIMIT * 2 + 2));
    return { ok: true, title: title.trim() || null, description, author: meta(html, "author"), body: chars.slice(0, WEB_BODY_LIMIT).join(""), bodyTruncated: chars.length > WEB_BODY_LIMIT, finalUrl };
  } catch (e) {
    return { ok: false, reason: e?.name === "TimeoutError" ? "抓取網頁逾時" : "無法連線到該網址" };
  }
}
