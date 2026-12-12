/**
 * types.ts —— 资讯日报与 Mod 追踪共用的最小类型。
 *
 * 上游 item、状态文件结构与对外运行结果都在这里；本文件不依赖 config，可独立单测。
 */

/** 上游 item.extra：hover 是描述文本，info 是排名/版本/订阅数等一行信息。 */
export type NewsExtra = { hover?: string; info?: string };

/** 上游 /api/s 返回的单条数据（已做字段校验后的形态）。 */
export type NewsItem = {
  id: string;
  title: string;
  url: string;
  /** 毫秒时间戳；上游缺失时归 0。 */
  pubDate: number;
  extra: NewsExtra;
};

/** 上一期日报的热榜快照。 */
export type TrendingSnapshot = { url: string; rank: number; title: string };

/** data/news/report.json。 */
export type ReportState = {
  version: 1;
  trending: TrendingSnapshot[];
  seenUpdateKeys: string[];
  /** 骑砍中文站更新源的已见键；旧状态文件没有该字段（视为该源首次运行）。 */
  seenCnUpdateKeys?: string[];
};

/** 追踪基线：pubDate 与 info 任一变化都算更新。 */
export type TrackBaseline = { pubDate: number; info: string };

/** data/news/track.json。 */
export type TrackState = {
  version: 1;
  baseline: Record<string, TrackBaseline>;
};

/** service 对外返回的运行结果（另一条 lane 的指令文案依赖这个形状）。 */
export type NewsRunResult =
  | { kind: "sent"; groups: number[]; note: string }
  | { kind: "noop"; reason: "baseline" | "empty" | "unchanged" }
  | { kind: "skipped"; reason: "power" | "busy" | "no-groups" }
  | { kind: "failed"; reason: string };
