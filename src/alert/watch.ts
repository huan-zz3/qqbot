/**
 * watch.ts —— OneBot 后端离线告警的状态机与驱动。
 *
 * 信号有两路，都归到同一对事件上：
 * - L1：WS 断开 / 心跳超时（client.ts 的 onState 回调，进程层证据）；
 * - L2：NotRainMeow 的 notice/bot_status（online / offline），是 QQ 账号登录态的权威信号。
 *
 * heartbeat（meta_event/heartbeat）只用于 liveness：首次到达时记一次 info、WS open 后
 * 迟迟收不到时 warn-once，不再用它的 status.online 当登录态（NotRainMeow 里那是实例生命周期，
 * 账号被踢仍可能为 true）。
 *
 * 关键假设：「ws open = 已登录」是后端的行为，不是本仓库保证的。若该假设失效，
 * 误 connected() 后最多等到下一条 bot_status offline 就会重新置 down，
 * 而 downSince 不重置，所以最坏只是一条误恢复推送、不会重复告警。
 * 也因此不在「open 后等首个 bot_status 确认」才置 up：那会让纯靠 L1 的恢复路径永远不可达。
 *
 * 本文件上半部分是纯函数（不碰 config / 定时器 / 网络），便于单测。
 */
import { config } from "../config.js";
import { logger } from "../logger.js";
import { errorText } from "../errors.js";
import type { HeartbeatEvent } from "../onebot/types.js";

/** 告警状态：downSince 是最后一次「开始不可用」的时刻（重复断开不重置）。 */
export type AlertState = { downSince: number | null; lastAlertAt: number | null };

export type AlertPolicy = { offlineAfterMs: number; repeatMs: number };

export type AlertDecision = { kind: "down"; downMs: number } | { kind: "up"; downMs: number };

/** 记一次断开：只在首次置起点，重连间隙反复断开不重置（避免抖动不断推后告警）。 */
export function noteDown(state: AlertState, now: number): AlertState {
  return { downSince: state.downSince ?? now, lastAlertAt: state.lastAlertAt };
}

/**
 * 每次 tick 检查一次：
 * - 未判定离线 → 什么都不做；
 * - 未到静默期 → 什么都不做；
 * - 首次到点 → 发 down 并记 lastAlertAt（「告过警」= 到点即算，与推送成败解耦）；
 * - repeatMs > 0 且距上次告警满 repeatMs → 再发一条 down。
 */
export function noteTick(
  state: AlertState,
  now: number,
  policy: AlertPolicy,
): { state: AlertState; alert: AlertDecision | null } {
  if (state.downSince === null) return { state: { ...state }, alert: null };
  const elapsed = now - state.downSince;
  if (elapsed < policy.offlineAfterMs) return { state: { ...state }, alert: null };
  if (state.lastAlertAt === null) {
    return { state: { downSince: state.downSince, lastAlertAt: now }, alert: { kind: "down", downMs: elapsed } };
  }
  if (policy.repeatMs > 0 && now - state.lastAlertAt >= policy.repeatMs) {
    return { state: { downSince: state.downSince, lastAlertAt: now }, alert: { kind: "down", downMs: elapsed } };
  }
  return { state: { ...state }, alert: null };
}

/** 记一次恢复：只有曾真的告过警才推 up（抖动未达阈值就恢复时保持安静）。 */
export function noteUp(state: AlertState, now: number): { state: AlertState; alert: AlertDecision | null } {
  if (state.downSince === null) return { state: { ...state }, alert: null };
  const downMs = now - state.downSince;
  const alerted = state.lastAlertAt !== null;
  return { state: { downSince: null, lastAlertAt: null }, alert: alerted ? { kind: "up", downMs } : null };
}

/** 人类可读时长：不足 1 分钟报「N 秒」，否则「N 分 M 秒」；负数按 0。 */
export function formatDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/** 推送出口：由调用方注入（index.ts 里接 pushNtfy）。 */
export type AlertSink = (input: { title: string; message: string; priority: 5 | 3 }) => Promise<void>;

/** 只取 URL 的 host 用于诊断信息（绝不带 topic / token）；非法 URL 原样返回。 */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 首次 WS open 后未收到 heartbeat 的观察窗口。 */
const LIVENESS_WINDOW_MS = 60_000;

export class AlertWatcher {
  // 构造即视为尚未连上：进程启动时后端可能已经挂掉。
  private state: AlertState = { downSince: Date.now(), lastAlertAt: null };
  private timer: NodeJS.Timeout | null = null;
  private livenessTimer: NodeJS.Timeout | null = null;
  // 是否收到过任何 heartbeat（决定首个心跳 info 与 liveness warn-once）。
  private heartbeatSeen = false;
  private livenessWarned = false;
  // 连续推送失败次数：用于把反复失败升级成 error，但不改变重试节奏。
  private consecutiveFailures = 0;
  private disposed = false;

  constructor(private readonly sink: AlertSink) {}

  /**
   * 起 tick。间隔按启动时的静默期算出（静默期复用 ONEBOT_HEARTBEAT_TIMEOUT_MS，
   * 热改只影响判定阈值、不改检查粒度）。
   */
  start(): void {
    const offlineAfterMs = config.onebot.heartbeatTimeoutMs;
    const interval = Math.max(1000, Math.min(15000, Math.floor(offlineAfterMs / 4)));
    this.timer = setInterval(() => this.tick(), interval);
  }

  /** L1 恢复证据：WS open 或 bot_status online。 */
  connected(): void {
    if (this.disposed) return;
    this.armLiveness();
    const { state, alert } = noteUp(this.state, Date.now());
    this.state = state;
    if (alert) this.push(alert);
  }

  /** L1 断开证据：WS close / 心跳超时。 */
  disconnected(): void {
    if (this.disposed) return;
    this.state = noteDown(this.state, Date.now());
  }

  /**
   * heartbeat 只做 liveness：首次到达记 info 并清掉 60s 观察窗；
   * 不再读 status.online 判 up/down（那是实例生命周期，不是登录态）。
   */
  noteHeartbeat(event: HeartbeatEvent): void {
    if (this.disposed) return;
    if (!this.heartbeatSeen) {
      this.heartbeatSeen = true;
      this.clearLiveness();
      const interval = typeof event.interval === "number" ? `（间隔 ${event.interval}ms）` : "";
      logger.info(`[alert] 已收到后端心跳${interval}`);
    }
  }

  /** L2：NotRainMeow 的 notice/bot_status——账号登录态的权威信号。 */
  noteBotStatus(online: boolean): void {
    if (this.disposed) return;
    if (online) this.connected();
    else this.disconnected();
  }

  /** 清定时器；不告警（正常停服时 close 回调仍会来，不能因此推一条假告警）。 */
  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.clearLiveness();
  }

  /**
   * 手动触发一条测试推送（管理员 /警报）。与 push() 分开是为了：
   * 不触碰状态机、不计入离线告警的连续失败计数——测试失败不该污染真实告警的判定。
   * 失败向上抛出，由调用方转成回复文本。
   */
  async test(): Promise<void> {
    await this.sink({
      title: "NotRainMeow 告警测试",
      message: [
        "手动触发（管理员 /警报）",
        `服务器：${hostOf(config.alert.ntfyUrl)}`,
        "自动告警：已启用",
        `静默期：${config.onebot.heartbeatTimeoutMs}ms`,
        `重复间隔：${config.alert.repeatMs > 0 ? `${config.alert.repeatMs}ms` : "关闭"}`,
      ].join("\n"),
      priority: 5,
    });
  }

  private tick(): void {
    if (this.disposed) return;
    // 每轮现读：`/重载` 改阈值与重复间隔后立刻生效。
    const { state, alert } = noteTick(this.state, Date.now(), {
      offlineAfterMs: config.onebot.heartbeatTimeoutMs,
      repeatMs: config.alert.repeatMs,
    });
    this.state = state;
    if (alert) this.push(alert);
  }

  /** 推送一条告警；失败只记日志并推进连续失败计数，不重试、不影响状态机。 */
  private push(alert: AlertDecision): void {
    const input =
      alert.kind === "down"
        ? {
            title: "NotRainMeow 离线",
            message: `NotRainMeow 已连续 ${formatDuration(alert.downMs)} 不可用（连接断开或账号离线）。`,
            priority: 5 as const,
          }
        : {
            title: "NotRainMeow 已恢复",
            message: `NotRainMeow 已恢复（本次不可用 ${formatDuration(alert.downMs)}）。`,
            priority: 3 as const,
          };
    this.sink(input)
      .then(() => {
        this.consecutiveFailures = 0;
      })
      .catch((error: unknown) => {
        this.consecutiveFailures += 1;
        const text = `[alert] 推送失败（第 ${this.consecutiveFailures} 次连续推送失败）：${errorText(error)}`;
        // 连续失败升为 error，否则只在 warn 级（告警通道坏了不该杀死 bot）。
        if (this.consecutiveFailures >= 3) logger.error(text);
        else logger.warn(text);
      });
  }

  /** 首次 WS open 后开始 60s 观察窗：期间没有 heartbeat 就警告一次（liveness 缺信号）。 */
  private armLiveness(): void {
    if (this.heartbeatSeen || this.livenessWarned || this.livenessTimer) return;
    this.livenessTimer = setTimeout(() => {
      this.livenessTimer = null;
      if (this.heartbeatSeen || this.livenessWarned) return;
      this.livenessWarned = true;
      logger.warn(
        "[alert] WS 已连接但 60s 内未收到后端心跳（heartbeat 未推送或不支持）",
      );
    }, LIVENESS_WINDOW_MS);
  }

  private clearLiveness(): void {
    if (this.livenessTimer) clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
  }
}
