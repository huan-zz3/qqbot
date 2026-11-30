/**
 * quota.ts —— TODAY_GIRL_QUOTA 解析（纯逻辑）。
 *
 * 语法：`HH:MM-HH:MM:COUNT`，英文逗号分隔（每段可带前后空白）。空串/纯空白视为未配置，
 * 返回 []。endMinute 允许 `24:00`（=1440）；时段必须按 startMinute 升序且互不重叠，
 * 否则抛 QuotaError（启动期直拒，不静默丢弃）。
 */

export type QuotaSlot = { startMinute: number; endMinute: number; count: number; label: string };

export class QuotaError extends Error {}

/** 单段语法：HH:MM-HH:MM:COUNT（COUNT 为非负整数，允许前导零）。 */
const SEGMENT = /^(\d{2}):(\d{2})-(\d{2}):(\d{2}):(\d+)$/;

/** 解析 "08:00-12:00:3,12:00-18:00:3"；非法即抛 QuotaError。空串返回 []。 */
export function parseQuota(raw: string): QuotaSlot[] {
  if (raw.trim() === "") return [];
  const slots: QuotaSlot[] = [];
  for (const piece of raw.split(",")) {
    const text = piece.trim();
    if (text === "") throw new QuotaError(`配额存在空段：${JSON.stringify(raw)}`);
    const matched = SEGMENT.exec(text);
    if (!matched) throw new QuotaError(`配额段格式非法（应为 HH:MM-HH:MM:COUNT）：${text}`);
    const startHour = Number(matched[1]);
    const startMinutePart = Number(matched[2]);
    const endHour = Number(matched[3]);
    const endMinutePart = Number(matched[4]);
    const count = Number(matched[5]);

    if (startHour > 23) throw new QuotaError(`配额起点小时越界：${text}`);
    if (startMinutePart > 59) throw new QuotaError(`配额起点分钟越界：${text}`);
    if (endHour > 24) throw new QuotaError(`配额终点小时越界：${text}`);
    if (endHour === 24 && endMinutePart !== 0) throw new QuotaError(`配额终点 24:${matched[4]} 非法（24 点只能是 24:00）：${text}`);
    if (endMinutePart > 59) throw new QuotaError(`配额终点分钟越界：${text}`);

    const startMinute = startHour * 60 + startMinutePart;
    const endMinute = endHour * 60 + endMinutePart;
    if (startMinute >= endMinute) throw new QuotaError(`配额时段起点不小于终点（区间为空）：${text}`);

    const prev = slots[slots.length - 1];
    if (prev) {
      if (startMinute < prev.startMinute) {
        throw new QuotaError(`配额时段未按起点升序：${prev.label} 之后是 ${text}`);
      }
      if (startMinute < prev.endMinute) {
        throw new QuotaError(`配额时段重叠：${prev.label} 与 ${text}`);
      }
    }

    slots.push({ startMinute, endMinute, count, label: `${matched[1]}:${matched[2]}-${matched[3]}:${matched[4]}` });
  }
  return slots;
}
