/**
 * scheduler.ts —— 定时群发（多条）：按各自的 cron 向指定群各发一条固定文本。
 *
 * 文本里的 `@<QQ号>`（5–12 位）会经 qqMentionsToSegments 转成真 at 段，其余仍为纯文本。
 * 与聊天运行时完全无关的旁路发送通道：不走 decider / DeepSeek，也不写入会话历史或长期记忆。
 * 时区固定为 Asia/Shanghai（不开放配置）。受 /启动 /停止 电源开关约束：关闭时到点跳过。
 *
 * 约束/坑：
 * - 构造时即用 cron 库创建 CronJob，cron 表达式非法会在此时抛错，交由 index.ts 统一校验。
 * - fire(task) 与 cron 解耦，可直接调用，便于测试；逐个群独立 try/catch，单群失败不影响其余群。
 * - 同编号任务重叠跳过：上一次仍在发送时本次跳过，不同编号互不阻塞。
 * - 发送复用 OneBotClient.sendMessage，天然继承其串行化与 ONEBOT_SEND_INTERVAL_MS 节流。
 */
import { CronJob } from "cron";

import type { PowerSwitch } from "../chat/power.js";
import { logger } from "../logger.js";
import type { OneBotClient } from "../onebot/client.js";
import { qqMentionsToSegments } from "../onebot/message.js";

// 定时任务固定时区；用户按北京时间写 cron。（定时群发与定时执行命令共用）
export const CRON_TIMEZONE = "Asia/Shanghai";

/**
 * 用统一约定创建一条 cron 任务：固定东八区、默认不自动启动（由调用方 start）、
 * 回调内异常统一记日志避免未处理的 Promise 拒绝。cron 表达式非法时在此时抛错。
 * @param label 日志前缀，用于区分来源（如 "schedule_1" / "exec_1"）。
 */
export function createCronJob(cron: string, onTick: () => void, label: string): CronJob {
  return CronJob.from({
    cronTime: cron,
    onTick,
    // 由调用方显式启动，便于 index.ts 在装配完成后再开。
    start: false,
    timeZone: CRON_TIMEZONE,
    errorHandler: (error) => logger.error(`[${label}] 定时任务异常: ${(error as Error).message}`),
  });
}

/** 一条定时群发任务；index 为原始编号，仅用于日志/报错定位。 */
export type ScheduleTask = {
  index: number;
  cron: string;
  groups: number[];
  text: string;
};

/** 定时群发的依赖：由 index.ts 组装注入。 */
export type ScheduledMessengerDeps = {
  client: Pick<OneBotClient, "sendMessage">; // 只用到发送能力
  power: Pick<PowerSwitch, "on">; // /启动 /停止 开关；关闭时到点跳过
  tasks: ScheduleTask[]; // 多条定时任务
};

/**
 * 定时群发器：持有多个 cron 定时任务，到点向各自配置的群发送固定文本。
 * 生命周期：start() 启动，dispose() 停止（供优雅退出调用）。
 */
export class ScheduledMessenger {
  private readonly jobs: CronJob[] = [];
  private readonly running = new Set<number>();

  /** @param deps 依赖；构造后固定不变。cron 表达式非法时抛出。 */
  constructor(private readonly deps: ScheduledMessengerDeps) {
    for (const task of deps.tasks) {
      try {
        this.jobs.push(createCronJob(task.cron, () => void this.fire(task), `schedule_${task.index}`));
      } catch (error) {
        throw new Error(`SCHEDULE_${task.index}_CRON 非法：${(error as Error).message}`);
      }
    }
  }

  /** 启动定时；到点触发 fire()。 */
  start(): void {
    for (const job of this.jobs) job.start();
  }

  /** 停止定时（幂等）；进程退出时调用。 */
  dispose(): void {
    for (const job of this.jobs) void job.stop();
  }

  /**
   * 执行一次群发：开关关闭或同编号上一次仍在发送则跳过；否则逐群发送固定文本，单群失败只记日志。
   * 由 cron 到点调用，也直接暴露给测试。
   */
  async fire(task: ScheduleTask): Promise<void> {
    if (!this.deps.power.on) {
      logger.info(`[schedule] SCHEDULE_${task.index} 开关已关闭，跳过本次定时群发`);
      return;
    }
    if (this.running.has(task.index)) {
      logger.warn(`[schedule] SCHEDULE_${task.index} 上一次仍在发送，跳过本次`);
      return;
    }
    this.running.add(task.index);
    try {
      logger.info(`[schedule] SCHEDULE_${task.index} 触发定时群发 -> 群 ${task.groups.join(",")}`);
      const segments = qqMentionsToSegments(task.text);
      for (const groupId of task.groups) {
        try {
          await this.deps.client.sendMessage({ groupId }, segments);
          logger.info(`[schedule] SCHEDULE_${task.index} 已发送到群 ${groupId}：${task.text}`);
        } catch (error) {
          logger.warn(`[schedule] SCHEDULE_${task.index} 发送到群 ${groupId} 失败: ${(error as Error).message}`);
        }
      }
    } finally {
      this.running.delete(task.index);
    }
  }
}
