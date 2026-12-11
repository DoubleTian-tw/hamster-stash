/**
 * owner 的「在乎清單」：LLM 判重要度時，除了通用規則（時效性、可行動、長期價值、資訊密度），
 * 也依這份清單判斷內容和 owner 的關聯。目前只有 owner 一人，先放常數；
 * 第二批多人時改成存 users 表（每人各自一份），這裡的 careListText() 改吃參數即可。
 */
export const CARE_LIST = {
  高: ["求職面試準備", "正在做的專案（囤囤鼠、nomad）", "AI Agent 開發與工作流程"],
  中: ["AI 開發工具用法", "AI 概念與課程", "全端技術（TypeScript）", "產品與 UX 設計"],
  低: ["免費學習資源", "AI 產業新聞", "生產力與自我管理"],
};

/** 給提示詞用的在乎清單文字 */
export const careListText = (list = CARE_LIST) => Object.entries(list).map(([level, topics]) => `  • ${level}：${topics.join("、")}`).join("\n");
