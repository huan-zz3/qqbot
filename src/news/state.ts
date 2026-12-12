/**
 * state.ts —— data/news/ 下状态文件的读写（注入文件路径，不自己拼目录、不读 config）。
 *
 * 与 today-girl 档案一致：
 * - 原子写：先写 `<file>.<pid>.tmp` 再 rename，权限 0o600；
 * - ENOENT 视为首次运行（返回 undefined）；
 * - JSON 解析失败或结构不符 → warn + 改名 `<file>.corrupt-<ts>` 归档，按首次运行处理。
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { logger } from "../logger.js";
import type { ReportState, TrackState } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** report.json 形状校验。 */
export function isReportState(value: unknown): value is ReportState {
  if (!isRecord(value) || value.version !== 1) return false;
  if (!Array.isArray(value.trending) || !Array.isArray(value.seenUpdateKeys)) return false;
  if (!value.seenUpdateKeys.every((key) => typeof key === "string")) return false;
  if (
    value.seenCnUpdateKeys !== undefined &&
    (!Array.isArray(value.seenCnUpdateKeys) || !value.seenCnUpdateKeys.every((key) => typeof key === "string"))
  ) {
    return false;
  }
  return value.trending.every(
    (entry) =>
      isRecord(entry) &&
      typeof entry.url === "string" &&
      typeof entry.rank === "number" &&
      typeof entry.title === "string",
  );
}

/** track.json 形状校验。 */
export function isTrackState(value: unknown): value is TrackState {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.baseline)) return false;
  return Object.values(value.baseline).every(
    (entry) => isRecord(entry) && typeof entry.pubDate === "number" && typeof entry.info === "string",
  );
}

/** 把损坏文件改名保留证据；失败只 warn，不阻塞后续流程。 */
async function quarantine(file: string, reason: string): Promise<void> {
  try {
    await rename(file, `${file}.corrupt-${Date.now()}`);
    logger.warn(`[news] 状态文件${reason}，已改名归档：${file}`);
  } catch (error) {
    logger.warn(`[news] 状态文件改名归档失败（${reason}）：${file}`, error);
  }
}

/** 读取并校验状态文件；ENOENT / 损坏都返回 undefined。其它 IO 错误向上抛。 */
export async function readState<T>(file: string, guard: (value: unknown) => value is T): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    await quarantine(file, "JSON 解析失败");
    return undefined;
  }
  if (!guard(parsed)) {
    await quarantine(file, "结构不合法");
    return undefined;
  }
  return parsed;
}

/** 原子写入状态文件（自动建目录，0o600）。 */
export async function writeState(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, file);
}
