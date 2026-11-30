/**
 * day.ts —— 今日女友的日切与时段归属（纯逻辑）。
 *
 * 全部以 Asia/Shanghai 墙钟为准；切日点可配（默认 4 点），即 now 减去 startHour 小时后的
 * 上海日期。时区一律交给 Intl，不做手工偏移运算（避免本机时区/DST 影响）。
 */

const SHANGHAI = "Asia/Shanghai";

/** 上海墙钟的年月日字段。 */
const dateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: SHANGHAI,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** 上海墙钟的时分字段；h23 保证午夜是 00 而不是 24。 */
const clockFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: SHANGHAI,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** 取格式化结果里的某个字段（formatToParts 不依赖 locale 的输出顺序）。 */
function partOf(formatter: Intl.DateTimeFormat, at: number, type: Intl.DateTimeFormatPartTypes): string {
  for (const part of formatter.formatToParts(at)) {
    if (part.type === type) return part.value;
  }
  throw new RangeError(`Intl 未给出 ${type} 字段`);
}

/** 上海墙钟的当日分钟数 0..1439。 */
export function shanghaiMinutes(now: number): number {
  const hour = Number(partOf(clockFormatter, now, "hour"));
  const minute = Number(partOf(clockFormatter, now, "minute"));
  return hour * 60 + minute;
}

/**
 * 切日键 "YYYY-MM-DD"：把 now 减去 startHour 小时后按 Asia/Shanghai 格式化。
 * startHour 必须为 0–23 的整数（配置错误直接抛错，不静默取默认值）。
 */
export function dayKey(now: number, startHour: number): string {
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
    throw new RangeError(`startHour 必须是 0–23 的整数，实际是 ${startHour}`);
  }
  const shifted = now - startHour * 3_600_000;
  const year = partOf(dateFormatter, shifted, "year");
  const month = partOf(dateFormatter, shifted, "month");
  const day = partOf(dateFormatter, shifted, "day");
  return `${year}-${month}-${day}`;
}

/**
 * 时段归属：返回 slots 中的下标，不在任何时段返回 -1。区间为 [startMinute, endMinute)。
 *
 * minuteOfDay 超出 0..1439 时返回 -1 而不抛错：调用方在运行期传入的是时钟值，
 * 越界只意味着「此时段不发放」，不该把消息处理路径打断。
 */
export function slotIndexOf(
  minuteOfDay: number,
  slots: ReadonlyArray<{ startMinute: number; endMinute: number }>,
): number {
  if (!Number.isInteger(minuteOfDay) || minuteOfDay < 0 || minuteOfDay > 1439) return -1;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    if (minuteOfDay >= slot.startMinute && minuteOfDay < slot.endMinute) return i;
  }
  return -1;
}
