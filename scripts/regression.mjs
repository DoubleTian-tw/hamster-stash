// 回歸檢查：對 7 則公開貼文抓 og meta，再呼叫 Gemini 檢查摘要。
// 用法：GEMINI_API_KEY=... node scripts/regression.mjs [--fetch-only] [--image-dir <含 8.jpg…14.jpg 的資料夾>]
// 金鑰只從環境變數讀取，不會輸出。每個連結只抓一次。
import { readFileSync, existsSync } from "node:fs";
import { fetchPage, platformOf } from "../src/fetcher.js";
import { summarize } from "../src/gemini.js";

const LINKS = [
  "https://www.instagram.com/reel/DgSM1vaJYCO/",
  "https://www.instagram.com/reel/Df60V0HkyQc/",
  "https://www.threads.com/share/BAhJ0_FIwP",
  "https://www.threads.com/share/BAama2V7l-",
  "https://www.threads.com/share/BAS6BiVqCf",
  "https://www.facebook.com/share/p/1DNPqqoqXi/",
  "https://www.facebook.com/share/1DgHkbFN3B/",
];
const BAD = /貼文提到|文字被截斷|附圖|附上截圖|內容不完整|附上清單|貼文文字完整/;
const args = process.argv.slice(2);
const fetchOnly = args.includes("--fetch-only");
const imgDir = args.includes("--image-dir") ? args[args.indexOf("--image-dir") + 1] : null;

for (const [i, url] of LINKS.entries()) {
  const page = await fetchPage(url);
  const platform = platformOf(url);
  console.log(`\n#${i + 1} ${url} [平台:${platform}]\n  fetch: ${page.ok ? `ok title=${(page.title || "").length}字 desc=${(page.description || "").length}字 截斷=${/(\.\.\.|…)\s*$/.test(page.description || "")}` : page.reason}`);
  if (fetchOnly || !page.ok) continue;
  // 與 Bot 相同：社群貼文略過 og:title（只是「作者 on 平台」）
  const text = [platform === "其他" && page.title && `標題：${page.title}`, page.description].filter(Boolean).join("\n");
  const variants = [["文字", null]];
  const img = imgDir && `${imgDir}/${8 + i}.jpg`;
  if (img && existsSync(img)) variants.push(["文字+圖", { base64: readFileSync(img).toString("base64"), mimeType: "image/jpeg" }]);
  for (const [name, image] of variants) {
    const t0 = Date.now();
    try {
      const r = await summarize(process.env, text, image);
      const bad = BAD.test(JSON.stringify(r));
      console.log(`  [${name}] ${Date.now() - t0}ms 標題(${[...r.title].length}字)：${r.title}\n    tags=${r.tags.join("/")} is_truncated=${r.is_truncated} needsScreenshot=${r.needsScreenshot} 評論用語=${bad}\n    reason: ${r.reason}\n    one_liner(${[...r.one_liner].length}字)：${r.one_liner}\n    重點：\n      - ${r.key_points.join("\n      - ")}\n    清單(${r.list_items.length})：${r.list_items.join(" / ")}\n    注意：${r.cautions.join(" / ")}`);
    } catch (e) {
      console.log(`  [${name}] 失敗 ${e.kind} ${e.status ?? ""}`);
    }
  }
}
