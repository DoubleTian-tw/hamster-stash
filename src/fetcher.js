const UA_BROWSER = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1";
const UA_BOT = "TelegramBot (like TwitterBot)";

export function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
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

export function extractUrl(text) {
  const m = /https?:\/\/[^\s<>"'，。）)]+/i.exec(text || "");
  return m ? m[0] : null;
}

export function isSocial(url) {
  return /(^|\.)(instagram\.com|facebook\.com|fb\.com|fb\.watch|threads\.(com|net))$/i.test(new URL(url).hostname);
}

/** 抓 og:title / og:description。失敗回傳 { ok:false, reason }。 */
export async function fetchPage(url) {
  const ua = isSocial(url) ? UA_BROWSER : UA_BOT;
  try {
    const res = await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": ua, Accept: "text/html,application/xhtml+xml", "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, reason: `對方網站回應 ${res.status}` };
    const html = await res.text();
    const title = meta(html, "og:title") || (/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? null);
    const description = meta(html, "og:description") || meta(html, "description");
    if (!title && !description) return { ok: false, reason: "頁面沒有可讀取的標題或內文（可能需要登入）" };
    return { ok: true, title: title && decodeEntities(title).trim(), description: description && description.trim(), finalUrl: res.url || url };
  } catch (e) {
    return { ok: false, reason: e?.name === "TimeoutError" ? "抓取網頁逾時" : "無法連線到該網址" };
  }
}
