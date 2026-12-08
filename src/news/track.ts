/**
 * track.ts —— Mod 追踪编排：取 track 源 → 与基线比较 → 摘要 → 发群 → 更新基线。
 *
 * 首次运行只在取数成功后静默建基线；取数失败绝不写空基线（否则追踪会永久静默）。
 * 全部目标群发送成功后才写新基线。
 */
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { OneBotClient } from "../onebot/client.js";
import type { DigestEntry, DigestSection } from "./compose.js";
import { composeTrack, siteRef } from "./compose.js";
import { trackChanges } from "./diff.js";
import { sendDigest } from "./send.js";
import { isTrackState, readState, writeState } from "./state.js";
import { summarize } from "./summarize.js";
import type { NewsItem, NewsRunResult, TrackState } from "./types.js";
import { fetchSource } from "./upstream.js";

export type TrackDeps = {
  client: Pick<OneBotClient, "selfId" | "sendMessage" | "sendForward">;
  /** data/news/track.json 的路径，由 service 注入。 */
  stateFile: string;
};

function brief(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").slice(0, 160);
}

/** 执行一次追踪；首次运行/无更新时 groups 为空且 note 说明原因。 */
export async function runTrack(deps: TrackDeps): Promise<NewsRunResult> {
  const groups = [...config.news.trackGroups];
  if (groups.length === 0) {
    logger.info("[news] 未配置追踪目标群，跳过");
    return { kind: "skipped", reason: "no-groups" };
  }
  const previous = await readState(deps.stateFile, isTrackState);

  let items: NewsItem[];
  try {
    items = await fetchSource(config.news.sourceTrack);
  } catch (error) {
    // 严格区分「取数失败」与「首次运行」：失败一律不动基线，下一轮重试。
    logger.warn("[news] 追踪源获取失败，不建/不改基线", brief(error));
    return { kind: "failed", reason: `追踪源获取失败：${brief(error)}` };
  }
  if (items.length === 0) {
    logger.info("[news] 追踪源返回空结果，本轮视为无数据");
    return { kind: "noop", reason: "empty" };
  }

  const { changes, next } = trackChanges(items, previous?.baseline ?? {});

  if (!previous) {
    try {
      await writeState(deps.stateFile, { version: 1, baseline: next } satisfies TrackState);
    } catch (error) {
      logger.warn("[news] 追踪基线写入失败", brief(error));
      return { kind: "failed", reason: `基线写入失败：${brief(error)}` };
    }
    logger.info(`[news] 首次运行已建立追踪基线（${Object.keys(next).length} 项），本轮不推送`);
    return { kind: "noop", reason: "baseline" };
  }

  if (changes.length === 0) {
    logger.info("[news] 本轮无追踪变动");
    return { kind: "noop", reason: "unchanged" };
  }

  const summary = await summarize(
    "track",
    changes.map((change) => ({
      title: change.item.title,
      info: change.item.extra.info,
      hover: change.item.extra.hover,
    })),
  );
  if (!summary) logger.warn("[news] 追踪摘要不可用，退回纯列表");
  else {
    changes.forEach((_, index) => {
      if (!summary.items.has(index + 1)) logger.warn(`[news] 追踪第 ${index + 1} 条缺少摘要，回退 hover`);
    });
  }

  const entries: DigestEntry[] = changes.map((change, index) => ({
    title: change.item.title,
    titleZh: summary?.titles.get(index + 1),
    meta: change.item.extra.info,
    summary: summary?.items.get(index + 1),
    hover: summary ? change.item.extra.hover : undefined,
    url: change.item.url,
  }));
  const sections: DigestSection[] = [{ title: "Mod 更新", status: "ok", entries }];
  for (const entry of entries) {
    if (!siteRef(entry.url)) logger.warn(`[news] 条目标题「${entry.title}」缺少可用定位信息，详情将省略该行`);
  }
  const digest = composeTrack(sections);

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

  try {
    await writeState(deps.stateFile, { version: 1, baseline: next } satisfies TrackState);
  } catch (error) {
    logger.warn("[news] 追踪基线写入失败", brief(error));
    return { kind: "failed", reason: `基线写入失败：${brief(error)}` };
  }

  logger.info(`[news] 追踪提醒已发送到 ${sent.length} 个群（${changes.length} 项变动）`);
  return { kind: "sent", groups: sent, note: "更新提醒" };
}
