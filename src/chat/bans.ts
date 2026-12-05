/**
 * bans.ts —— 封禁名单（BOT_BANNED_USERS）与临时封禁的唯一权威维护入口。
 *
 * 永久名单：校验 → 写 `.env` → 先改内存（立即生效）→ 再整份 reloadConfig 收其它键。
 * 临时名单：落盘文件（默认 data/temp-bans.json），惰性到期、不进 config。
 * 全程同步：Node 单线程天然串行，不要改成 await 读写。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config } from "../config.js";
import { ConfigReloadError, reloadConfig } from "../config-reload.js";
import { ENV_PATH, envShadowsKey, parseEnvFile, writeEnvKey } from "../env-file.js";
import { logger } from "../logger.js";

/** 临时封禁项（id 为 QQ 号，until 为到期毫秒）。 */
export type TempBan = { id: number; until: number };

/** 管理员私聊里的封禁指令。 */
export type BanCommand =
  | { kind: "list" }
  | { kind: "ban"; target: number; hours?: number }
  | { kind: "unban"; target: number }
  | { kind: "invalid"; reason: string };

/** 封禁/解封结果；ids 为操作后的永久名单（升序），temps 为仍有效的临时封禁。 */
export type BanOutcome =
  | {
      ok: true;
      action: "banned" | "banned-temp" | "unbanned" | "unchanged";
      ids: number[];
      temps: TempBan[];
      prevUntil?: number;
      note?: "already-permanent";
      reloadError?: string;
      tempError?: string;
    }
  | { ok: false; reason: string };

const KEY = "BOT_BANNED_USERS";
const MAX_TEMP_HOURS = 8760;

/** 临时封禁落盘路径（initTempBans 里 resolve 后的绝对路径）。 */
let tempFile: string | undefined;
/** QQ -> 到期毫秒；模块级状态，绝不放进 config（/重载 会整体重建 config）。 */
let temps = new Map<number, number>();

/** QQ 号必须是安全正整数（拒绝 0、负数、小数、超范围与 NaN）。 */
function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** 解析 `/封禁` / `/解封`；不认识的文本返回 undefined（交回聊天流程）。 */
export function parseBanCommand(text: string): BanCommand | undefined {
  // `\s` 在 JS 里不吃全角空格，先统一成半角再匹配。
  const normalized = text.replace(/\u3000/g, " ");
  if (/^\/封禁$/.test(normalized)) return { kind: "list" };

  // `/封禁 <QQ号> [小时数]`：空白切分取参数。
  const ban = /^\/封禁\s+(.*)$/.exec(normalized);
  if (ban) {
    const args = (ban[1] ?? "").trim().split(/\s+/).filter((part) => part.length > 0);
    const [first, second, ...more] = args;
    if (first !== undefined && second === undefined) {
      const target = Number(first);
      return validId(target) ? { kind: "ban", target } : { kind: "invalid", reason: `QQ 号不合法：${first}` };
    }
    if (first !== undefined && second !== undefined && more.length === 0) {
      const target = Number(first);
      if (!validId(target)) return { kind: "invalid", reason: `QQ 号不合法：${first}` };
      const hours = /^\d+$/.test(second) ? Number(second) : NaN;
      if (!Number.isInteger(hours) || hours < 1 || hours > MAX_TEMP_HOURS) {
        return { kind: "invalid", reason: `时长不合法：${second}（应为 1–8760 的整数小时）` };
      }
      return { kind: "ban", target, hours };
    }
    return { kind: "invalid", reason: "用法：/封禁 <QQ号> [小时数]" };
  }
  const unban = /^\/解封\s+(\S+)$/.exec(normalized);
  if (unban) {
    const target = Number(unban[1]);
    return validId(target) ? { kind: "unban", target } : { kind: "invalid", reason: `QQ 号不合法：${unban[1]}` };
  }
  if (/^\/解封\s*$/.test(normalized)) return { kind: "invalid", reason: "用法：/解封 <QQ号>" };
  return undefined;
}

/** 当前永久封禁名单，升序。 */
export function bannedIds(): number[] {
  return [...config.bot.bannedUsers].sort((a, b) => a - b);
}

/** 写入前校验临时封禁存储已初始化。 */
function requireStore(): void {
  if (tempFile === undefined) throw new Error("临时封禁存储未初始化（index.ts 未调用 initTempBans）");
}

/** 初始化临时封禁存储：读取落盘文件；损坏则整份归档后按空继续。 */
export function initTempBans(file: string): void {
  tempFile = resolve(file);
  temps = new Map();
  let raw: string;
  try {
    raw = readFileSync(tempFile, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    // 读失败（权限等）必须显式失败：静默按空继续会清空全部临时封禁、并在下一次写盘覆盖原文件。
    throw new Error(`读取临时封禁文件失败 ${tempFile}：${(error as Error).message}`);
  }

  const corrupt = (detail: string): void => {
    const target = `${tempFile}.corrupt-${Date.now()}`;
    try {
      renameSync(tempFile!, target);
      logger.error(`[ban] 临时封禁文件损坏（${detail}），已归档为 ${target}，按空继续`);
    } catch (error) {
      logger.error(
        `[ban] 临时封禁文件损坏（${detail}），归档失败（${(error as Error).message}），按空继续`,
      );
    }
    temps = new Map();
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    corrupt(`JSON 解析失败：${(error as Error).message}`);
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    corrupt("顶层不是普通对象");
    return;
  }

  const next = new Map<number, number>();
  const invalid: string[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const id = /^\d+$/.test(key) ? Number(key) : NaN;
    if (!validId(id) || !validId(value)) {
      invalid.push(key);
      continue;
    }
    next.set(id, value);
  }
  if (invalid.length > 0) {
    corrupt(`非法条目 ${invalid.length} 条：${invalid.join("、")}`);
    return;
  }

  // 内存里剔除过期项（不写盘）。
  const now = Date.now();
  for (const [id, until] of next) if (until <= now) next.delete(id);
  temps = next;
}

/** 是否被封禁（永久或未到期的临时）。 */
export function isBanned(id: number, now: number = Date.now()): boolean {
  requireStore();
  return config.bot.bannedUsers.has(id) || (temps.get(id) ?? 0) > now;
}

/** 仍有效的临时封禁，按 id 升序；永久项不出现在临时视图。 */
export function tempBans(now: number = Date.now()): TempBan[] {
  requireStore();
  return [...temps.entries()]
    .filter(([id, until]) => until > now && !config.bot.bannedUsers.has(id))
    .map(([id, until]) => ({ id, until }))
    .sort((a, b) => a.id - b.id);
}

/** 剩余时长的人类可读格式。 */
export function formatRemaining(ms: number): string {
  const min = Math.max(1, Math.ceil(ms / 60000));
  if (min < 60) return `${min} 分`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

/** 到期时间（东八区，仅展示）。 */
export function formatUntil(until: number): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(until));
}

/** 把永久与临时名单渲染成多行文本。 */
export function formatBanList(ids: number[], temps: TempBan[], now: number = Date.now()): string {
  const total = ids.length + temps.length;
  if (total === 0) return "封禁名单为空";
  const lines = [`封禁名单（${total}）`];
  if (ids.length > 0) lines.push(`永久：${ids.join(", ")}`);
  if (temps.length > 0) {
    lines.push(`临时：${temps.map((t) => `${t.id}（剩 ${formatRemaining(t.until - now)}）`).join(", ")}`);
  }
  return lines.join("\n");
}

/** 剔除过期项后原子写回；返回错误文本或 undefined。 */
function persistTemps(now: number): string | undefined {
  if (tempFile === undefined) return "临时封禁存储未初始化";
  for (const [id, until] of temps) if (until <= now) temps.delete(id);

  const obj: Record<string, number> = {};
  for (const id of [...temps.keys()].sort((a, b) => a - b)) {
    // 永久项不写进临时文件；但保留在 map 里，unbanUser 还要靠 temps.has 找到并清掉。
    if (config.bot.bannedUsers.has(id)) continue;
    obj[String(id)] = temps.get(id)!;
  }

  const tmp = `${tempFile}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(tempFile), { recursive: true });
    writeFileSync(tmp, JSON.stringify(obj), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, tempFile);
    return undefined;
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 清理失败不掩盖原始错误。
    }
    return (error as Error).message;
  }
}

/** 写盘后按同一路径整份重载；失败只把原因带回去，不回滚已生效的封禁。 */
function reloadAfterWrite(envPath: string): string | undefined {
  try {
    reloadConfig(envPath);
    return undefined;
  } catch (error) {
    if (error instanceof ConfigReloadError) return error.errors.join("；");
    return (error as Error).message;
  }
}

/** 从 `.env` 读取的名单基线：文件是唯一权威，文件里没有该键时才回退内存。 */
type Baseline = { ok: true; ids: number[] } | { ok: false; reason: string };

/** 解析文件里的 BOT_BANNED_USERS（逗号/空白分隔）；有非法项就拒绝，绝不静默丢弃后整行重写。 */
function fileBaseline(envPath: string): Baseline {
  const parsed = parseEnvFile(envPath);
  if (!parsed.exists) {
    const detail = parsed.warnings.length > 0 ? `（${parsed.warnings.join("；")}）` : "";
    return { ok: false, reason: `读取 ${envPath} 失败${detail}` };
  }
  const raw = parsed.values[KEY];
  if (raw === undefined) return { ok: true, ids: bannedIds() };

  const ids: number[] = [];
  const invalid: string[] = [];
  for (const item of raw.split(/[,\s]+/).filter((part) => part.length > 0)) {
    const value = /^\d+$/.test(item) ? Number(item) : NaN;
    if (validId(value)) ids.push(value);
    else invalid.push(item);
  }
  if (invalid.length > 0) {
    return { ok: false, reason: `${KEY} 里有非法项：${invalid.join("、")}，请先手工修正 .env` };
  }
  return { ok: true, ids: [...new Set(ids)].sort((a, b) => a - b) };
}

/** 取文件基线；与内存不一致时告警（以 .env 为准，不做自动合并）。 */
function baseline(envPath: string): Baseline {
  const result = fileBaseline(envPath);
  if (result.ok) {
    const memory = bannedIds();
    const differs =
      result.ids.length !== memory.length || result.ids.some((id, index) => id !== memory[index]);
    if (differs) {
      logger.warn(
        `[ban] .env 与内存名单不一致，按 .env 为准：.env=[${result.ids.join(",")}] 内存=[${memory.join(",")}]`,
      );
    }
  }
  return result;
}

/** 把内存名单同步成 next（保持 config.bot.bannedUsers 的 Set 身份）。 */
function syncMemory(ids: number[]): void {
  config.bot.bannedUsers.clear();
  for (const id of ids) config.bot.bannedUsers.add(id);
}

/** 临时封禁：写临时文件，绝不碰 .env、不重载。 */
function banTemp(target: number, hours: number): BanOutcome {
  if (!Number.isInteger(hours) || hours < 1 || hours > MAX_TEMP_HOURS) {
    return { ok: false, reason: `时长不合法：${String(hours)}（应为 1–8760 的整数小时）` };
  }
  const now = Date.now();
  if (config.bot.bannedUsers.has(target)) {
    return {
      ok: true,
      action: "unchanged",
      ids: bannedIds(),
      temps: tempBans(now),
      note: "already-permanent",
    };
  }
  if (tempFile === undefined) {
    return { ok: false, reason: "临时封禁存储未初始化（index.ts 未调用 initTempBans）" };
  }

  const prevUntil = temps.get(target);
  temps.set(target, now + hours * 3600_000);
  const error = persistTemps(now);
  if (error !== undefined) {
    // 恢复内存，避免与文件不一致。
    if (prevUntil !== undefined) temps.set(target, prevUntil);
    else temps.delete(target);
    return { ok: false, reason: `写入临时封禁文件失败：${error}` };
  }
  return { ok: true, action: "banned-temp", ids: bannedIds(), temps: tempBans(now), prevUntil };
}

/**
 * 封禁一个 QQ：校验管理员/机器人自身 → 永久写 `.env` 或临时写文件。
 * 任意一步拒绝都返回可读原因，绝不"自作主张"跳过。
 */
export function banUser(
  target: number,
  ctx: { selfId?: number; admins: Set<number> },
  opts: { hours?: number } = {},
  envPath: string = ENV_PATH,
): BanOutcome {
  if (!validId(target)) return { ok: false, reason: `QQ 号不合法：${String(target)}` };
  if (ctx.admins.has(target)) {
    return { ok: false, reason: "不能封禁管理员（BOT_ADMIN_USERS）里的账号，请先改 .env 调整管理员" };
  }
  if (ctx.selfId === target) return { ok: false, reason: "不能封禁机器人自己" };

  if (opts.hours !== undefined) return banTemp(target, opts.hours);

  if (envShadowsKey(KEY)) {
    return { ok: false, reason: `${KEY} 由进程环境变量提供（如 systemd Environment=），改 .env 不会生效` };
  }
  const base = baseline(envPath);
  if (!base.ok) return { ok: false, reason: base.reason };
  const now = Date.now();
  if (base.ids.includes(target)) {
    // 已是永久封禁：顺手清掉可能残留的临时项（失败只告警，不影响结论）。
    if (temps.has(target)) {
      const prev = temps.get(target)!;
      temps.delete(target);
      const error = persistTemps(now);
      if (error !== undefined) {
        temps.set(target, prev); // 回滚：磁盘仍封着，内存必须一致
        logger.warn(`[ban] 清理临时封禁失败：${error}`);
      }
    }
    return { ok: true, action: "unchanged", ids: base.ids, temps: tempBans(now) };
  }

  const next = [...base.ids, target].sort((a, b) => a - b);
  try {
    writeEnvKey(envPath, KEY, next.join(","));
  } catch (error) {
    // 写盘失败：内存不动，临时项也不动，保持与 .env 一致。
    return { ok: false, reason: `写入 .env 失败：${(error as Error).message}` };
  }

  // 落盘成功先按文件基线直接改内存（立即生效），再清临时项，最后整份重载收其它键。
  syncMemory(next);
  let tempError: string | undefined;
  if (temps.has(target)) {
    const prev = temps.get(target)!;
    temps.delete(target);
    const error = persistTemps(now);
    if (error !== undefined) {
      temps.set(target, prev); // 回滚：磁盘仍封着，内存必须一致
      tempError = error;
      logger.warn(`[ban] 清理临时封禁失败：${error}`);
    }
  }
  const reloadError = reloadAfterWrite(envPath);
  return { ok: true, action: "banned", ids: bannedIds(), temps: tempBans(now), reloadError, tempError };
}

/** 解封一个 QQ：永久名单与临时名单都清。 */
export function unbanUser(
  target: number,
  _ctx: { selfId?: number; admins: Set<number> },
  envPath: string = ENV_PATH,
): BanOutcome {
  if (!validId(target)) return { ok: false, reason: `QQ 号不合法：${String(target)}` };
  const now = Date.now();
  const shadowed = envShadowsKey(KEY);

  // 永久部分：被进程环境遮蔽时只看内存，不碰 .env。
  let ids: number[];
  if (shadowed) {
    ids = bannedIds();
  } else {
    const base = baseline(envPath);
    if (!base.ok) return { ok: false, reason: base.reason };
    ids = base.ids;
  }

  let permRemoved = false;
  if (ids.includes(target)) {
    if (shadowed) {
      return { ok: false, reason: `${KEY} 由进程环境变量提供（如 systemd Environment=），改 .env 不会生效` };
    }
    const next = ids.filter((id) => id !== target);
    try {
      writeEnvKey(envPath, KEY, next.join(","));
    } catch (error) {
      return { ok: false, reason: `写入 .env 失败：${(error as Error).message}` };
    }
    syncMemory(next);
    permRemoved = true;
  }

  // 临时部分（含已过期但未清理的项）。
  let hadTemp = false;
  const prevUntil = temps.get(target);
  if (prevUntil !== undefined) {
    hadTemp = true;
    temps.delete(target);
    const error = persistTemps(now);
    if (error !== undefined) {
      temps.set(target, prevUntil); // 回滚：与磁盘保持一致（宁可继续封着）
      if (!permRemoved) return { ok: false, reason: `写入临时封禁文件失败：${error}` };
      return {
        ok: true,
        action: "unbanned",
        ids: bannedIds(),
        temps: tempBans(now),
        reloadError: reloadAfterWrite(envPath),
        tempError: error,
      };
    }
  }

  if (!permRemoved && !hadTemp) {
    return { ok: true, action: "unchanged", ids: bannedIds(), temps: tempBans(now) };
  }
  const reloadError = permRemoved ? reloadAfterWrite(envPath) : undefined;
  return { ok: true, action: "unbanned", ids: bannedIds(), temps: tempBans(now), reloadError };
}
