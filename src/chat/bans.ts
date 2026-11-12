/**
 * bans.ts —— 封禁名单（BOT_BANNED_USERS）的唯一权威维护入口。
 *
 * 流程（全程同步：Node 单线程天然串行，不要改成 await 读写）：
 *   校验 → 写 `.env` → 先改内存（立即生效）→ 再整份 reloadConfig 收其它键。
 * 写盘失败时绝不改内存；整份重载失败也不回滚封禁（`.env` 已落地，重启照旧生效）。
 */
import { config } from "../config.js";
import { ConfigReloadError, reloadConfig } from "../config-reload.js";
import { ENV_PATH, envShadowsKey, parseEnvFile, writeEnvKey } from "../env-file.js";
import { logger } from "../logger.js";

/** 管理员私聊里的封禁指令。 */
export type BanCommand =
  | { kind: "list" }
  | { kind: "ban"; target: number }
  | { kind: "unban"; target: number }
  | { kind: "invalid"; reason: string };

/** 封禁/解封结果；ids 为操作后的完整名单（升序）。 */
export type BanOutcome =
  | { ok: true; action: "banned" | "unbanned" | "unchanged"; ids: number[]; reloadError?: string }
  | { ok: false; reason: string };

const KEY = "BOT_BANNED_USERS";

/** QQ 号必须是安全正整数（拒绝 0、负数、小数、超范围与 NaN）。 */
function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** 解析 `/封禁` / `/解封`；不认识的文本返回 undefined（交回聊天流程）。 */
export function parseBanCommand(text: string): BanCommand | undefined {
  // `\s` 在 JS 里不吃全角空格，先统一成半角再匹配。
  const normalized = text.replace(/\u3000/g, " ");
  if (/^\/封禁$/.test(normalized)) return { kind: "list" };

  const ban = /^\/封禁\s+(\S+)$/.exec(normalized);
  if (ban) {
    const target = Number(ban[1]);
    return validId(target) ? { kind: "ban", target } : { kind: "invalid", reason: `QQ 号不合法：${ban[1]}` };
  }
  const unban = /^\/解封\s+(\S+)$/.exec(normalized);
  if (unban) {
    const target = Number(unban[1]);
    return validId(target) ? { kind: "unban", target } : { kind: "invalid", reason: `QQ 号不合法：${unban[1]}` };
  }
  if (/^\/解封\s*$/.test(normalized)) return { kind: "invalid", reason: "用法：/解封 <QQ号>" };
  return undefined;
}

/** 当前封禁名单，升序。 */
export function bannedIds(): number[] {
  return [...config.bot.bannedUsers].sort((a, b) => a - b);
}

/** 把名单渲染成一行文本。 */
export function formatBanList(ids: number[]): string {
  if (ids.length === 0) return "封禁名单为空";
  return `封禁名单（${ids.length}）：${ids.join(", ")}`;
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

/**
 * 封禁一个 QQ：校验管理员/机器人自身/环境变量遮蔽 → 写 `.env` → 改内存 → 整份重载。
 * 任意一步拒绝都返回可读原因，绝不"自作主张"跳过。
 */
export function banUser(
  target: number,
  ctx: { selfId?: number; admins: Set<number> },
  envPath: string = ENV_PATH,
): BanOutcome {
  if (!validId(target)) return { ok: false, reason: `QQ 号不合法：${String(target)}` };
  if (ctx.admins.has(target)) {
    return { ok: false, reason: "不能封禁管理员（BOT_ADMIN_USERS）里的账号，请先改 .env 调整管理员" };
  }
  if (ctx.selfId === target) return { ok: false, reason: "不能封禁机器人自己" };
  if (envShadowsKey(KEY)) {
    return { ok: false, reason: `${KEY} 由进程环境变量提供（如 systemd Environment=），改 .env 不会生效` };
  }
  const base = baseline(envPath);
  if (!base.ok) return { ok: false, reason: base.reason };
  if (base.ids.includes(target)) return { ok: true, action: "unchanged", ids: base.ids };

  const next = [...base.ids, target].sort((a, b) => a - b);
  try {
    writeEnvKey(envPath, KEY, next.join(","));
  } catch (error) {
    // 写盘失败：内存不动，保持与 .env 一致。
    return { ok: false, reason: `写入 .env 失败：${(error as Error).message}` };
  }

  // 落盘成功先按文件基线直接改内存（立即生效），再整份重载收其它键。
  syncMemory(next);
  const reloadError = reloadAfterWrite(envPath);
  return reloadError === undefined
    ? { ok: true, action: "banned", ids: bannedIds() }
    : { ok: true, action: "banned", ids: bannedIds(), reloadError };
}

/** 解封一个 QQ：不需要管理员/机器人自身检查，其余与 banUser 对称。 */
export function unbanUser(
  target: number,
  ctx: { selfId?: number; admins: Set<number> },
  envPath: string = ENV_PATH,
): BanOutcome {
  if (!validId(target)) return { ok: false, reason: `QQ 号不合法：${String(target)}` };
  if (envShadowsKey(KEY)) {
    return { ok: false, reason: `${KEY} 由进程环境变量提供（如 systemd Environment=），改 .env 不会生效` };
  }
  const base = baseline(envPath);
  if (!base.ok) return { ok: false, reason: base.reason };
  if (!base.ids.includes(target)) return { ok: true, action: "unchanged", ids: base.ids };

  const next = base.ids.filter((id) => id !== target);
  try {
    writeEnvKey(envPath, KEY, next.join(","));
  } catch (error) {
    return { ok: false, reason: `写入 .env 失败：${(error as Error).message}` };
  }

  syncMemory(next);
  const reloadError = reloadAfterWrite(envPath);
  return reloadError === undefined
    ? { ok: true, action: "unbanned", ids: bannedIds() }
    : { ok: true, action: "unbanned", ids: bannedIds(), reloadError };
}
