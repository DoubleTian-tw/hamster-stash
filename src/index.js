const LINKS = [
  "https://www.instagram.com/reel/DgSM1vaJYCO/",
  "https://www.instagram.com/reel/Df60V0HkyQc/",
  "https://www.threads.com/share/BAhJ0_FIwP",
  "https://www.threads.com/share/BAama2V7l-",
  "https://www.threads.com/share/BAS6BiVqCf",
  "https://www.facebook.com/share/p/1DNPqqoqXi/",
  "https://www.facebook.com/share/1DgHkbFN3B/",
];
const UAS = {
  browser: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
  bot: "TelegramBot (like TwitterBot)",
};

function meta(html, prop) {
  for (const tag of html.match(/<meta[^>]+>/gi) || []) {
    const p = /(?:property|name)=["']([^"']+)["']/i.exec(tag);
    if (!p || p[1].toLowerCase() !== prop) continue;
    const c = /content=("([^"]*)"|'([^']*)')/i.exec(tag);
    if (c) return (c[2] ?? c[3]).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&quot;/g, '"').replace(/&#x27;|&#039;/g, "'").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  }
  return null;
}

async function probe(url, ua) {
  try {
    const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": ua, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8" }, signal: AbortSignal.timeout(10000) });
    const html = await res.text();
    const desc = meta(html, "og:description");
    const title = meta(html, "og:title");
    const finalUrl = res.url;
    const wall = /\/login|\/accounts\/login|checkpoint|challenge/i.test(finalUrl) || (!title && /log in|登入|captcha|challenge/i.test(html.slice(0, 20000)));
    return {
      status: res.status, finalUrl, ogTitle: title && title.slice(0, 200),
      ogDescription: desc && desc.slice(0, 200), descLength: desc ? desc.length : 0,
      truncated: desc ? /(\.\.\.|…)\s*$/.test(desc) : null,
      suspectedWall: wall, bytes: html.length, cfRay: res.headers.get("cf-ray"),
    };
  } catch (e) { return { error: String(e) }; }
}

export default {
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname !== "/probe") return new Response("GET /probe", { status: 404 });
    const out = [];
    for (const url of LINKS) {
      const r = { url };
      for (const [k, ua] of Object.entries(UAS)) {
        r[k] = await probe(url, ua);
        if (r[k].error || [403, 429].includes(r[k].status) || r[k].suspectedWall) continue; // 被擋不重試
      }
      out.push(r);
    }
    return Response.json(out, { headers: { "content-type": "application/json; charset=utf-8" } });
  },
};
