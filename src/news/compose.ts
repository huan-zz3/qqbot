/**
 * compose.ts —— 日报 / 追踪的输出拼装（纯函数，不读 config、不发消息）。
 *
 * 输出统一为两条：
 * - summary：普通文本，标题 + 导语 + 分组目录（只列序号与标题）；
 * - details：合并转发节点正文，每条资讯一段。
 * 空分组整段省略；失败分组在目录与详情里都保留一行。URL 一律来自上游 item。
 */
import { cleanInline, cut } from "./prompt.js";

export type SectionStatus = "ok" | "failed" | "empty" | "none";

export type DigestEntry = {
  /** 条目标题（不含订阅/版本） */
  title: string;
  /** 模型给出的标题中文译名；缺失时只显示原名 */
  titleZh?: string;
  /** 目录与详情里跟在标题后的括号内容，如「28 订阅」/「v5.5.5」 */
  meta?: string;
  /** 模型写的中文摘要 */
  summary?: string;
  /** 模型有结果但缺该条时回退用 */
  hover?: string;
  url: string;
};

export type DigestSection = {
  /** 分组名，如「Steam 热榜」「Nexus 更新」 */
  title: string;
  status: SectionStatus;
  entries: DigestEntry[];
};

export type Digest = {
  /** 第一条普通文本消息 */
  summary: string;
  /** 合并转发的节点正文，每条资讯一条；空数组表示不发转发 */
  details: string[];
};

/** 北京时间日期句：`【骑砍2 Mod 日报】12月5日`。 */
export function reportHeader(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
  }).formatToParts(date);
  const month = parts.find((part) => part.type === "month")?.value ?? "";
  const day = parts.find((part) => part.type === "day")?.value ?? "";
  return `【骑砍2 Mod 日报】${month}月${day}日`;
}

/** 摘要优先用模型输出；模型有结果但缺该条时回退 hover 截 40 字；都空则不显示摘要行。 */
function summaryText(summary?: string, hover?: string): string | undefined {
  const direct = summary ? cut(cleanInline(summary), 80) : "";
  if (direct) return direct;
  const fallback = hover ? cut(cleanInline(hover), 40) : "";
  return fallback || undefined;
}

function hasContent(section: DigestSection): boolean {
  return section.status === "failed" || (section.status === "ok" && section.entries.length > 0);
}

/** 标题显示为「英文原名（中文译名）」；译名缺失或与原名相同时只显示原名。 */
function displayTitle(entry: DigestEntry): string {
  const title = cleanInline(entry.title);
  const zh = entry.titleZh ? cleanInline(entry.titleZh) : "";
  if (!zh || zh === title) return title;
  return `${title}（${zh}）`;
}

function summaryBlock(section: DigestSection): string[] {
  const heading = `▍${cleanInline(section.title)}`;
  if (section.status === "failed") return [`${heading}（获取失败）`];
  const lines = [`${heading}（${section.entries.length}）`];
  section.entries.forEach((entry, index) => {
    lines.push(`${index + 1}. ${displayTitle(entry)}`);
  });
  return lines;
}

function detailBlock(section: DigestSection): string {
  if (section.status === "failed") return `${cleanInline(section.title)}\n获取失败`;
  return "";
}

function detailEntry(section: DigestSection, entry: DigestEntry, index: number): string {
  const meta = entry.meta ? `（${cleanInline(entry.meta)}）` : "";
  const lines = [`${cleanInline(section.title)} · ${index + 1}. ${displayTitle(entry)}${meta}`];
  const summary = summaryText(entry.summary, entry.hover);
  if (summary) lines.push(summary);
  lines.push(entry.url.trim());
  return lines.join("\n");
}

function composeSections(header: string, sections: readonly DigestSection[], intro?: string): Digest {
  const visible = sections.filter(hasContent);
  if (visible.length === 0) {
    return { summary: `${header}\n\n今日暂无新内容`, details: [] };
  }
  const blocks = [header];
  const lead = intro ? cut(cleanInline(intro), 120) : "";
  if (lead) blocks.push(lead);
  for (const section of visible) blocks.push(summaryBlock(section).join("\n"));

  const details: string[] = [];
  for (const section of visible) {
    if (section.status === "failed") {
      details.push(detailBlock(section));
      continue;
    }
    section.entries.forEach((entry, index) => details.push(detailEntry(section, entry, index)));
  }
  return { summary: blocks.join("\n\n"), details };
}

/** 日报：摘要条带导语；详情每条资讯一个节点。 */
export function composeReport(sections: readonly DigestSection[], options: { date?: Date; intro?: string }): Digest {
  return composeSections(reportHeader(options.date), sections, options.intro);
}

/** 追踪：摘要条无导语；结构与日报一致。 */
export function composeTrack(sections: readonly DigestSection[]): Digest {
  return composeSections("【Mod 更新提醒】", sections);
}
