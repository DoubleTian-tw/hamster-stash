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
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": "2022-06-28", "content-type": "application/json" },
    body: JSON.stringify({ parent: { database_id: env.NOTION_DATABASE_ID }, properties: props }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`notion ${res.status} ${detail}`);
  }
  return (await res.json()).id;
}
