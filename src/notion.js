const rt = (s) => [{ type: "text", text: { content: String(s ?? "").slice(0, 2000) } }];

export function taipeiDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(d); // YYYY-MM-DD
}

export function itemTitle(item) {
  const t = item.title || (item.raw_text || "").split("\n").find((l) => l.trim()) || (item.summary || "").split("\n")[0] || "未命名收藏";
  return t.trim().slice(0, 100);
}

export async function archiveToNotion(env, item) {
  const props = {
    標題: { title: rt(itemTitle(item)) },
    摘要: { rich_text: rt(item.summary) },
    標籤: { select: { name: item.selected_tag } },
    重要度: { select: { name: item.importance } },
    狀態: { select: { name: "已歸檔" } },
    日期: { date: { start: taipeiDate() } },
  };
  if (item.url) props.連結 = { url: item.url };
  const res = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": "2026-12-01", "content-type": "application/json" },
    body: JSON.stringify({ parent: { type: "data_source_id", data_source_id: env.NOTION_DATA_SOURCE_ID }, properties: props }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    // 錯誤訊息只帶狀態碼與截短的回應內容，並遮掉任何疑似 token，避免外洩
    let detail = (await res.text().catch(() => "")).slice(0, 200);
    for (const secret of [env.NOTION_TOKEN].filter(Boolean)) detail = detail.split(secret).join("[redacted]");
    detail = detail.replace(/\b(secret_|ntn_)[A-Za-z0-9_-]+/g, "[redacted]");
    throw new Error(`notion ${res.status} ${detail}`);
  }
  return (await res.json()).id;
}
