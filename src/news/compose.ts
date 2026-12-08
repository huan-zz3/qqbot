/**
 * compose.ts —— 日报 / 追踪的输出拼装（纯函数，不读 config、不发消息）。
 *
 * 输出统一为两条：
 * - summary：普通文本，标题 + 导语 + 分组目录（只列序号与标题）；
 * - details：合并转发节点正文，每条资讯一段。
 * 空分组整段省略；失败分组在目录与详情里都保留一行。URL 一律来自上游 item，
 * 且详情只输出「站点名 #编号」，不输出链接（QQ 群侧会把裸链接判成诈骗灰条）。
 */
import { cleanInline, cut } from "./prompt.js";

/** 剥掉文本里的 http(s) URL 与裸 www. 域名，连同剥掉位置的残留标点与空壳括号。 */
function stripLinks(value: string): string {
  const withoutUrls = value
    .replace(/[\s]*https?:\/\/[^\s，。、；：！？「」【】（）()]+[\s，。、；：,.!?！？]*/gi, " ")
    .replace(/(?<![\w.])\s*www\.[^\s，。、；：！？「」【】（）()]+[\s，。、；：,.!?！？]*/gi, " ");
  // 没有链接就原样返回：不仅避免误清句末标点，也避免改动用户原本写的空括号。
  if (withoutUrls === value) return value;
  return withoutUrls
    // 剥掉链接后可能留下「（ ）」这类空壳括号，一并清掉（空括号本身没有信息量）。
    .replace(/[（(]\s*[）)]/g, " ")
    .replace(/[「【]\s*[」】]/g, " ")
    .replace(/\s+/g, " ")
    // 空壳换成了空格，可能让标点前多一个空格（`A 。` → `A。`），去掉。
    .replace(/\s+([，。、；：,.!?！？])/g, "$1")
    .replace(/^\s+|\s+$/g, "");
}

/** 上游文本一律经此脱敏后再渲染：去控制字符、剥链接、压缩空白，可选按码点截断。 */
function safeText(value: string, max?: number): string {
  const text = stripLinks(cleanInline(value));
  return max === undefined ? text : cut(text, max);
}

/** 站点名对照：只认这两家，其余一律不认。 */
const SITE_NAMES: Record<string, string> = {
  "steamcommunity.com": "Steam",
  "nexusmods.com": "Nexus",
};

/** 从上游 URL 取「站点名 #编号」；未知站点、非法 URL、取不到纯数字编号一律 undefined。 */
export function siteRef(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.replace(/^www\./i, "");
  const site = SITE_NAMES[host];
  if (!site) return undefined;

  const queryId = parsed.searchParams.get("id");
  if (queryId && /^\d+$/.test(queryId)) return `${site} #${queryId}`;

  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1];
  if (last && /^\d+$/.test(last)) return `${site} #${last}`;
  return undefined;
}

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
  const direct = summary ? safeText(summary, 80) : "";
  if (direct) return direct;
  const fallback = hover ? safeText(hover, 40) : "";
  return fallback || undefined;
}

function hasContent(section: DigestSection): boolean {
  return section.status === "failed" || (section.status === "ok" && section.entries.length > 0);
}

/** 标题显示为「英文原名（中文译名）」；译名缺失或与原名相同时只显示原名。 */
function displayTitle(entry: DigestEntry): string {
  const title = safeText(entry.title);
  const zh = entry.titleZh ? safeText(entry.titleZh) : "";
  if (!zh || zh === title) return title;
  return `${title}（${zh}）`;
}

function summaryBlock(section: DigestSection): string[] {
  const heading = `▍${safeText(section.title)}`;
  if (section.status === "failed") return [`${heading}（获取失败）`];
  const lines = [`${heading}（${section.entries.length}）`];
  section.entries.forEach((entry, index) => {
    lines.push(`${index + 1}. ${displayTitle(entry)}`);
  });
  return lines;
}

function detailBlock(section: DigestSection): string {
  if (section.status === "failed") return `${safeText(section.title)}\n获取失败`;
  return "";
}

function detailEntry(section: DigestSection, entry: DigestEntry, index: number): string {
  const meta = entry.meta ? `（${safeText(entry.meta)}）` : "";
  const lines = [`${safeText(section.title)} · ${index + 1}. ${displayTitle(entry)}${meta}`];
  const summary = summaryText(entry.summary, entry.hover);
  if (summary) lines.push(summary);
  // 定位信息只有「站点名 #编号」；取不到就整行省略，不留 URL 也不留空行。
  const ref = siteRef(entry.url);
  if (ref) lines.push(ref);
  return lines.join("\n");
}

function composeSections(header: string, sections: readonly DigestSection[], intro?: string): Digest {
  const visible = sections.filter(hasContent);
  if (visible.length === 0) {
    return { summary: `${header}\n\n今日暂无新内容`, details: [] };
  }
  const blocks = [header];
  const lead = intro ? safeText(intro, 120) : "";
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
