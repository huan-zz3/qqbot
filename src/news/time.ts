/**
 * time.ts —— HH:MM 校验与转 cron 的纯逻辑。
 */

/** 解析 HH:MM；非法返回 undefined（小时 00–23、分钟 00–59，必须两位）。 */
export function parseTime(value: string): { hour: number; minute: number } | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return undefined;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** HH:MM 是否合法。 */
export function isValidTime(value: string): boolean {
  return parseTime(value) !== undefined;
}

/** 把 HH:MM 转成每天一次的 cron；非法输入抛错（启动期校验失败应显式终止）。 */
export function timeToCron(value: string): string {
  const parsed = parseTime(value);
  if (!parsed) throw new Error(`非法时间：${value}（应为 HH:MM）`);
  return `${parsed.minute} ${parsed.hour} * * *`;
}
