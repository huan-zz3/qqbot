/**
 * report.ts —— 日报编排：取热榜与更新源 → 计算变化 → 摘要 → 拼正文 → 发群 → 落盘。
 *
 * config.news.* 全部在调用时现读（热生效）。状态只在全部目标群发送成功后才写。
 */
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { OneBotClient } from "../onebot/client.js";
import type { DigestEntry, DigestSection, SectionStatus } from "./compose.js";
import { composeReport, siteRef } from "./compose.js";
import { rankChanges, unseenUpdates, updateKey } from "./diff.js";
import type { SummaryInput } from "./prompt.js";
import { sendDigest } from "./send.js";
import { isReportState, readState, writeState } from "./state.js";
import { summarize } from "./summarize.js";
import type { NewsItem, NewsRunResult, ReportState, TrendingSnapshot } from "./types.js";
import { fetchSource } from "./upstream.js";

export type ReportDeps = {
  client: Pick<OneBotClient, "selfId" | "sendMessage" | "sendForward">;
  /** data/news/report.json 的绝对/相对路径，由 service 注入。 */
  stateFile: string;
};

function brief(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").slice(0, 160);
}

/** 把 info 按 `·` 拆成非空分段（`Steam #1 · 28订阅` → ["Steam #1", "28订阅"]）。 */
function infoParts(info?: string): string[] {
  if (!info) return [];
  return info
    .split("·")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** 取 info 的最后一段（缺失/空返回 undefined）。 */
function lastInfoPart(info?: string): string | undefined {
  const parts = infoParts(info);
  return parts[parts.length - 1];
}

/** 从 `Steam #1 · 28订阅` 里取订阅数那一段，渲染成「28 订阅」。 */
function subscriptionText(info?: string): string | undefined {
  const last = lastInfoPart(info);
  if (!last || !last.endsWith("订阅")) return undefined;
  return last.replace(/\s*订阅$/, " 订阅");
}

/** 取 updates 的 info 里真正是版本号的那一段（`Nexus · v5.5.5` → `v5.5.5`）。 */
function versionText(info?: string): string | undefined {
  const parts = infoParts(info);
  const last = parts[parts.length - 1];
  if (!last) return undefined;
  if (parts.length > 1 || !/^(Nexus|Steam)$/i.test(last)) return last;
  return undefined;
}

/** 执行一次日报；返回 sent / skipped / failed。 */
export async function runReport(deps: ReportDeps): Promise<NewsRunResult> {
  const groups = [...config.news.reportGroups];
  if (groups.length === 0) {
    logger.info("[news] 未配置日报目标群，跳过");
    return { kind: "skipped", reason: "no-groups" };
  }
  const previous = await readState(deps.stateFile, isReportState);

  const [cnResult, trendingResult, updatesResult] = await Promise.allSettled([
    fetchSource(config.news.sourceCnUpdates),
    fetchSource(config.news.sourceTrending),
    fetchSource(config.news.sourceUpdates),
  ]);
  const cnOk = cnResult.status === "fulfilled";
  const trendingOk = trendingResult.status === "fulfilled";
  const updatesOk = updatesResult.status === "fulfilled";
  if (!cnOk) logger.warn("[news] 骑砍中文站更新源获取失败，该分组降级", brief(cnResult.reason));
  if (!trendingOk) logger.warn("[news] 热榜源获取失败，该分组降级", brief(trendingResult.reason));
  if (!updatesOk) logger.warn("[news] 更新源获取失败，该分组降级", brief(updatesResult.reason));
  if (!cnOk && !trendingOk && !updatesOk) {
    logger.warn("[news] 三个源均获取失败，放弃本期且不写状态");
    return { kind: "failed", reason: "上游三个源均获取失败" };
  }

  const cnItems = cnOk ? cnResult.value : [];
  let cnUpdateItems: NewsItem[] = [];
  let cnStatus: SectionStatus;
  if (!cnOk) {
    cnStatus = "failed";
  } else if (cnItems.length === 0) {
    cnStatus = "empty";
  } else if (!previous || previous.seenCnUpdateKeys === undefined) {
    // 首次成功运行（新源上线，或旧状态文件没有该字段）：本期按全量报一次，同时建基线；
    // 之后仍按 id@pubDate 增量。避免新源上线后要等到有新增才第一次露面。
    cnUpdateItems = cnItems;
    cnStatus = "ok";
  } else {
    cnUpdateItems = unseenUpdates(cnItems, previous.seenCnUpdateKeys);
    cnStatus = cnUpdateItems.length > 0 ? "ok" : "none";
  }

  const top = Math.max(0, Math.floor(config.news.reportTop));
  const trendingItems = trendingOk ? trendingResult.value.slice(0, top) : [];
  const ranked = trendingOk
    ? previous
      ? rankChanges(trendingItems, previous.trending)
      : // 首次运行没有快照：只给名次，不标「新上榜」。
        trendingItems.map((item, index) => ({ item, rank: index + 1, change: undefined }))
    : [];

  let updateItems: NewsItem[] = [];
  let updatesStatus: SectionStatus;
  if (!updatesOk) {
    updatesStatus = "failed";
  } else if (updatesResult.value.length === 0) {
    updatesStatus = "empty";
  } else if (!previous) {
    // 首次运行：用全量建 seen 基线，本期更新分组省略（none）。
    updatesStatus = "none";
  } else {
    updateItems = unseenUpdates(updatesResult.value, previous.seenUpdateKeys);
    updatesStatus = updateItems.length > 0 ? "ok" : "none";
  }

  const trendingStatus: SectionStatus = !trendingOk ? "failed" : trendingItems.length === 0 ? "empty" : "ok";

  // 摘要输入顺序与展示顺序一致：骑砍中文站 → 热榜 → Nexus；下方 1 基索引按此顺序计算。
  const cnCount = cnUpdateItems.length;
  const trendingCount = ranked.length;
  const summaryInputs: SummaryInput[] = [
    ...cnUpdateItems.map((item) => ({
      title: item.title,
      info: item.extra.info,
      hover: item.extra.hover,
    })),
    ...ranked.map((entry) => ({
      title: entry.item.title,
      info: entry.item.extra.info,
      hover: entry.item.extra.hover,
      marker: entry.change,
    })),
    ...updateItems.map((item) => ({
      title: item.title,
      info: item.extra.info,
      hover: item.extra.hover,
    })),
  ];
  const summary = summaryInputs.length > 0 ? await summarize("report", summaryInputs) : undefined;
  if (summaryInputs.length > 0 && !summary) logger.warn("[news] 本期无可用摘要，退回纯列表");
  if (summary) {
    summaryInputs.forEach((_, index) => {
      if (!summary.items.has(index + 1)) logger.warn(`[news] 第 ${index + 1} 条缺少摘要，回退 hover`);
    });
  }

  const cnEntries: DigestEntry[] = cnUpdateItems.map((item, index) => ({
    title: item.title,
    titleZh: summary?.titles.get(index + 1),
    // 骑砍中文站的 info 末段是下载量（如「1.2万下载」），直接作为 meta。
    meta: lastInfoPart(item.extra.info),
    summary: summary?.items.get(index + 1),
    hover: summary ? item.extra.hover : undefined,
    url: item.url,
  }));
  const trendingEntries: DigestEntry[] = ranked.map((entry, index) => ({
    title: entry.item.title,
    titleZh: summary?.titles.get(cnCount + index + 1),
    meta: subscriptionText(entry.item.extra.info),
    summary: summary?.items.get(cnCount + index + 1),
    hover: summary ? entry.item.extra.hover : undefined,
    url: entry.item.url,
  }));
  const updateEntries: DigestEntry[] = updateItems.map((item, index) => ({
    title: item.title,
    titleZh: summary?.titles.get(cnCount + trendingCount + index + 1),
    meta: versionText(item.extra.info),
    summary: summary?.items.get(cnCount + trendingCount + index + 1),
    hover: summary ? item.extra.hover : undefined,
    url: item.url,
  }));

  const sections: DigestSection[] = [
    { title: "更新 · 骑砍中文站", status: cnStatus, entries: cnEntries },
    { title: "Steam 热榜", status: trendingStatus, entries: trendingEntries },
    { title: "Nexus 更新", status: updatesStatus, entries: updateEntries },
  ];
  // 骑砍中文站的 url 是站点下载页，不是可定位的详情页，故不对其做 siteRef 缺失告警。
  for (const entry of [...trendingEntries, ...updateEntries]) {
    if (!siteRef(entry.url)) logger.warn(`[news] 条目标题「${entry.title}」缺少可用定位信息，详情将省略该行`);
  }
  const digest = composeReport(sections, { intro: summary?.intro });

  const sent: number[] = [];
  const sendErrors: string[] = [];
  for (const groupId of groups) {
    try {
      await sendDigest({ client: deps.client }, groupId, digest);
      sent.push(groupId);
    } catch (error) {
      const message = `发送到群 ${groupId} 失败：${brief(error)}`;
      sendErrors.push(message);
      logger.warn(`[news] ${message}`);
    }
  }
  if (sendErrors.length > 0) return { kind: "failed", reason: sendErrors.join("；") };

  // 全部群发送成功后才落盘：单源失败时该源的旧状态原样保留，其余照常更新。
  const trendingSnapshot: TrendingSnapshot[] = trendingItems.map((item, index) => ({
    url: item.url,
    rank: index + 1,
    title: item.title,
  }));
  const nextState: ReportState = {
    version: 1,
    trending: trendingOk ? trendingSnapshot : (previous?.trending ?? []),
    seenUpdateKeys: updatesOk ? updatesResult.value.map(updateKey) : (previous?.seenUpdateKeys ?? []),
  };
  // 骑砍中文站每源只保留本轮返回的键；失败时保留旧字段（旧文件没有该字段就不写）。
  if (cnOk) {
    nextState.seenCnUpdateKeys = cnItems.map(updateKey);
  } else if (previous?.seenCnUpdateKeys !== undefined) {
    nextState.seenCnUpdateKeys = previous.seenCnUpdateKeys;
  }
  try {
    await writeState(deps.stateFile, nextState);
  } catch (error) {
    logger.warn("[news] 日报状态写入失败", brief(error));
    return { kind: "failed", reason: `状态写入失败：${brief(error)}` };
  }

  logger.info(`[news] 日报已发送到 ${sent.length} 个群`);
  return { kind: "sent", groups: sent, note: "日报" };
}
