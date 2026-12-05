/**
 * diff.ts —— 日报与追踪的纯逻辑比较，全部不读 config、不发消息，便于单测。
 */
import type { NewsItem, TrackBaseline, TrendingSnapshot } from "./types.js";

/** 热榜条目的变化标注结果：rank 从 1 开始，change 为空表示名次未变。 */
export type RankChange = { item: NewsItem; rank: number; change?: string };

/**
 * 对比上一期热榜快照，给出每条的变化标注。
 * - 新 url → 「新上榜」
 * - 旧名次 − 新名次 > 0 → 「↑n」，< 0 → 「↓n」
 */
export function rankChanges(items: readonly NewsItem[], previous: readonly TrendingSnapshot[]): RankChange[] {
  const previousRank = new Map(previous.map((entry) => [entry.url, entry.rank]));
  return items.map((item, index) => {
    const rank = index + 1;
    const before = previousRank.get(item.url);
    if (before === undefined) return { item, rank, change: "新上榜" };
    const delta = before - rank;
    if (delta > 0) return { item, rank, change: `↑${delta}` };
    if (delta < 0) return { item, rank, change: `↓${-delta}` };
    return { item, rank };
  });
}

/** 更新去重键：同一 mod 再次更新时 id 不变、pubDate 变，必须带上 pubDate。 */
export function updateKey(item: Pick<NewsItem, "id" | "pubDate">): string {
  return `${item.id}@${item.pubDate}`;
}

/** 返回 seenUpdateKeys 尚未包含的更新条目（保持上游顺序）。 */
export function unseenUpdates(items: readonly NewsItem[], seenKeys: Iterable<string>): NewsItem[] {
  const seen = new Set(seenKeys);
  return items.filter((item) => !seen.has(updateKey(item)));
}

/** 一条追踪变动：旧基线 + 本轮 item。 */
export type TrackChange = { item: NewsItem; previous: TrackBaseline };

/**
 * 按基线判定追踪变动。
 * - 基线存在且（pubDate 不同 或 info 文本不同）→ 变动
 * - 上游缺失的项保留旧基线（不视为删除）
 * - 首次出现的项没有基线，不算变动，但会进入新基线
 */
export function trackChanges(
  items: readonly NewsItem[],
  baseline: Record<string, TrackBaseline>,
): { changes: TrackChange[]; next: Record<string, TrackBaseline> } {
  const next: Record<string, TrackBaseline> = { ...baseline };
  const changes: TrackChange[] = [];
  for (const item of items) {
    const current: TrackBaseline = { pubDate: item.pubDate, info: item.extra.info ?? "" };
    const previous = baseline[item.id];
    if (previous && (previous.pubDate !== current.pubDate || previous.info !== current.info)) {
      changes.push({ item, previous });
    }
    next[item.id] = current;
  }
  return { changes, next };
}
