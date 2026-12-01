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

async function probe(url, ua, full = false) {
  try {
    const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": ua, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8" }, signal: AbortSignal.timeout(10000) });
    const html = await res.text();
    const desc = meta(html, "og:description");
    const title = meta(html, "og:title");
    const finalUrl = res.url;
    const wall = /\/login|\/accounts\/login|checkpoint|challenge/i.test(finalUrl) || (!title && /log in|登入|captcha|challenge/i.test(html.slice(0, 20000)));
    return {
      status: res.status, finalUrl, ogTitle: title && title.slice(0, 200),
      ogDescription: desc && desc.slice(0, 200), ogDescriptionFull: full ? desc : undefined, descLength: desc ? desc.length : 0,
      truncated: desc ? /(\.\.\.|…)\s*$/.test(desc) : null,
      suspectedWall: wall, bytes: html.length, cfRay: res.headers.get("cf-ray"),
    };
  } catch (e) { return { error: String(e) }; }
}

const DEFAULT_MODEL = "gemini-3.8-flash";
const TAGS = ["AI 新聞", "技術文章", "工具與開源", "課程學習", "其他"];
const SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "3 行繁體中文（台灣用語），每行一個重點，以換行分隔" },
    tag: { type: "string", enum: TAGS },
    needsScreenshot: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["summary", "tag", "needsScreenshot", "reason"],
};
const SYS = "你是社群貼文收藏助手。根據使用者提供的貼文文字（可能附截圖）產出：summary 為三行繁體中文（台灣用語），每行一個重點；tag 只能從固定清單選一個；needsScreenshot：若文字明顯被截斷（例如以「...」結尾）、或重點在圖片／影片／留言串而文字沒涵蓋時為 true；若已附截圖且截圖已補齊內容則為 false；reason 一句話說明。不要編造文字與截圖都沒有的內容。";

async function listModels(env) {
  const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": env.GEMINI_API_KEY } });
  const j = await r.json();
  return Response.json((j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes("generateContent")).map((m) => m.name), { status: r.status });
}

async function summarize(req, env) {
  if (!env.GEMINI_API_KEY) return Response.json({ error: "GEMINI_API_KEY not set" }, { status: 500 });
  let body;
  try { body = await req.json(); } catch { return Response.json({ error: "bad json" }, { status: 400 }); }
  const MODEL = body.model || DEFAULT_MODEL;
  const parts = [{ text: "貼文文字：\n" + (body.text || "(無)") }];
  if (body.imageBase64) parts.push({ inlineData: { mimeType: body.mimeType || "image/jpeg", data: body.imageBase64 } });
  const t0 = Date.now();
  let res;
  try { res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYS }] },
      contents: [{ role: "user", parts }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: SCHEMA },
    }),
    signal: AbortSignal.timeout(45000),
  }); } catch (e) { return Response.json({ error: "timeout", ms: Date.now() - t0 }, { status: 504 }); }
  const ms = Date.now() - t0;
  const raw = await res.text();
  if (!res.ok) return Response.json({ error: "gemini", status: res.status, detail: raw.slice(0, 500), ms }, { status: res.status });
  try {
    const j = JSON.parse(raw);
    const out = JSON.parse(j.candidates[0].content.parts.map((p) => p.text || "").join(""));
    return Response.json({ ...out, _ms: ms, _usage: j.usageMetadata });
  } catch (e) { return Response.json({ error: "parse", detail: raw.slice(0, 500), ms }, { status: 502 }); }
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!env.TEST_TOKEN || req.headers.get("x-test-token") !== env.TEST_TOKEN) return new Response("unauthorized", { status: 401 });
    if (u.pathname === "/models") return listModels(env);
    if (u.pathname === "/summarize" && req.method === "POST") return summarize(req, env);
    if (u.pathname !== "/probe") return new Response("GET /probe, POST /summarize", { status: 404 });
    const full = u.searchParams.get("full") === "1";
    const out = [];
    for (const url of LINKS) {
      const r = { url };
      for (const [k, ua] of Object.entries(UAS)) {
        r[k] = await probe(url, ua, full);
        if (r[k].error || [403, 429].includes(r[k].status) || r[k].suspectedWall) continue; // 被擋不重試
      }
      out.push(r);
    }
    return Response.json(out, { headers: { "content-type": "application/json; charset=utf-8" } });
  },
};
