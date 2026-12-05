/**
 * throttle.ts —— 发送节流的间隔计算（纯逻辑，可单测）
 *
 * 相邻两次发送的目标间隔：基础间隔 + 0~jitter 的随机抖动。
 * 抖动只单向叠加（永不小于基础间隔），用于打散固定节奏，不改变基础下限。
 */
export function sendGapMs(intervalMs: number, jitterMs: number, random: () => number = Math.random): number {
  return intervalMs + random() * jitterMs;
}
