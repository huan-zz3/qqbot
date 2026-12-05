/**
 * service.ts —— 资讯日报 / Mod 追踪的定时与手动入口。
 *
 * - 日报：NEWS_REPORT_TIMES 每个 HH:MM 一条 cron（Asia/Shanghai，由 createCronJob 固定）；
 * - 追踪：start() 先立即跑一次（首次静默建基线），之后每 NEWS_TRACK_INTERVAL_MINUTES 分钟一次；
 * - 日报与追踪共用一把 busy 锁，在 try/finally 中释放；
 * - 全部 config.news.* 由下游在调用时现读，这里只负责调度与开关。
 */
import type { CronJob } from "cron";
import { join } from "node:path";

import type { PowerSwitch } from "../chat/power.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { OneBotClient } from "../onebot/client.js";
import { createCronJob } from "../schedule/scheduler.js";
import { runReport } from "./report.js";
import { timeToCron } from "./time.js";
import { runTrack } from "./track.js";
import type { NewsRunResult } from "./types.js";

export type { NewsRunResult };

export type NewsServiceDeps = {
  client: Pick<OneBotClient, "selfId" | "sendMessage" | "sendForward">;
  power: PowerSwitch;
};

function brief(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").slice(0, 160);
}

export class NewsService {
  private readonly client: Pick<OneBotClient, "selfId" | "sendMessage" | "sendForward">;
  private readonly power: PowerSwitch;
  private readonly reportFile = join("data", "news", "report.json");
  private readonly trackFile = join("data", "news", "track.json");
  private readonly jobs: CronJob[] = [];
  private timer: NodeJS.Timeout | undefined;
  private busy = false;

  constructor(deps: NewsServiceDeps) {
    this.client = deps.client;
    this.power = deps.power;
  }

  /** 启动定时任务；到点触发，失败只记日志。 */
  start(): void {
    for (const time of config.news.reportTimes) {
      const job = createCronJob(timeToCron(time), () => void this.tick("report"), "news-report");
      job.start();
      this.jobs.push(job);
    }
    logger.info(`[news] 日报定时已启动：${config.news.reportTimes.join(",")}`);

    // 先立即跑一次追踪：首次运行只建基线，不发消息。
    void this.tick("track");
    const minutes = config.news.trackIntervalMinutes;
    this.timer = setInterval(() => void this.tick("track"), minutes * 60_000);
    logger.info(`[news] 追踪定时已启动：每 ${minutes} 分钟`);
  }

  /** 清理所有 cron 与 interval（进程退出时调用）。 */
  dispose(): void {
    for (const job of this.jobs) void job.stop();
    this.jobs.length = 0;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 手动/定时触发日报。 */
  async runReport(): Promise<NewsRunResult> {
    if (this.busy) return { kind: "skipped", reason: "busy" };
    if (!this.power.on) {
      logger.info("[news] 开关已关闭，跳过日报");
      return { kind: "skipped", reason: "power" };
    }
    this.busy = true;
    try {
      return await runReport({ client: this.client, stateFile: this.reportFile });
    } catch (error) {
      logger.warn("[news] 日报执行异常", brief(error));
      return { kind: "failed", reason: brief(error) };
    } finally {
      this.busy = false;
    }
  }

  /** 手动/定时触发追踪。 */
  async runTrack(): Promise<NewsRunResult> {
    if (this.busy) return { kind: "skipped", reason: "busy" };
    if (!this.power.on) {
      logger.info("[news] 开关已关闭，跳过追踪");
      return { kind: "skipped", reason: "power" };
    }
    this.busy = true;
    try {
      return await runTrack({ client: this.client, stateFile: this.trackFile });
    } catch (error) {
      logger.warn("[news] 追踪执行异常", brief(error));
      return { kind: "failed", reason: brief(error) };
    } finally {
      this.busy = false;
    }
  }

  private async tick(kind: "report" | "track"): Promise<void> {
    try {
      const result = kind === "report" ? await this.runReport() : await this.runTrack();
      if (result.kind === "sent") {
        logger.info(`[news] ${kind} 完成：${result.groups.join(",") || "未发送"}（${result.note}）`);
      } else if (result.kind === "noop") {
        logger.info(`[news] ${kind} 无事可做：${result.reason}`);
      } else if (result.kind === "skipped") {
        // 未配置目标群是常态（另一条线仍在跑），每轮按频率记 info 会刷屏。
        if (result.reason === "no-groups") logger.debug(`[news] ${kind} 跳过：${result.reason}`);
        else logger.info(`[news] ${kind} 跳过：${result.reason}`);
      } else {
        logger.warn(`[news] ${kind} 失败：${result.reason}`);
      }
    } catch (error) {
      logger.warn(`[news] 定时${kind}异常`, brief(error));
    }
  }
}
