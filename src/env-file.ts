/**
 * env-file.ts —— `.env` 的唯一加载 / 写回入口（dotenv 的职责集中在这里）
 *
 * 两本账区分「真 env」与「文件注入」：
 * - baseline：initEnvFile() 注入前对 process.env 的快照。baseline 里已有的键**不写** process.env
 *   （复刻 dotenv 不覆盖语义，避免重载偷偷改掉 systemd 注入的值）。
 * - injected：当前由 .env 注入且生效的键值（存值是为了重载时能 diff 出旧值）。
 *
 * NODE_TEST_CONTEXT 置位时（node --test）不加载 .env，保持测试不读开发者本机配置，但 baseline 照常记录。
 * .env 不存在时启动静音（等同 dotenv 的行为）；读取失败只记 warning，不抛错。
 */
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";

/** `.env` 的绝对路径（解析时机为模块加载，即进程启动目录）。 */
export const ENV_PATH = resolve(process.cwd(), ".env");

// 注入前的 process.env 快照：来自真实环境的键，.env 永远不覆盖。
let baseline = new Set<string>();
// 当前由 .env 注入且生效的键值。
let injected: Record<string, string> = {};
// 启动期（initEnvFile）产生的 warning，由 index.ts 取走打印。
let warnings: string[] = [];

/**
 * 解析 `.env` 文件。
 * - 文件不存在：exists=false、values 为空（启动时静音，重载时由调用方报错）。
 * - 读取失败（EACCES 等）：只记 warning、exists=false —— 调用方据此拒绝整批，
 *   绝不把「读失败」当成「空文件」而删掉已注入的键。
 */
export function parseEnvFile(path: string): { values: Record<string, string>; exists: boolean; warnings: string[] } {
  if (!existsSync(path)) return { values: {}, exists: false, warnings: [] };
  try {
    return { values: dotenv.parse(readFileSync(path, "utf8")), exists: true, warnings: [] };
  } catch (error) {
    return { values: {}, exists: false, warnings: [`读取 ${path} 失败：${(error as Error).message}`] };
  }
}

/**
 * 日志启动时的 `.env` 加载：先用注入前的 process.env 建立 baseline，再注入 .env 的键。
 * 只在 config.ts 模块顶部调用一次。
 */
export function initEnvFile(): void {
  baseline = new Set(Object.keys(process.env));
  if (process.env.NODE_TEST_CONTEXT) return;
  const parsed = parseEnvFile(ENV_PATH);
  warnings = parsed.warnings;
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.values)) {
    if (baseline.has(key)) continue;
    values[key] = value;
  }
  applyToProcessEnv(values);
  injected = values;
}

/** 该键是否被真实环境覆盖（.env 写了也不生效）。 */
export function envShadowsKey(key: string): boolean {
  return baseline.has(key);
}

/** 当前由 .env 注入的键值（拷贝，调用方可安全修改）。 */
export function injectedValues(): Record<string, string> {
  return { ...injected };
}

/** 提交一批新的注入结果（只在重载整批成功后调用）。 */
export function commitInjected(values: Record<string, string>): void {
  injected = { ...values };
}

/**
 * 把 values 应用到 process.env，并删掉「之前注入、本次不再存在」的键。
 * 被真实环境覆盖的键一律不碰；不修改 injected（由 commitInjected 负责）。
 */
export function applyToProcessEnv(values: Record<string, string>): void {
  for (const key of Object.keys(injected)) {
    if (baseline.has(key)) continue;
    if (!(key in values)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (baseline.has(key)) continue;
    process.env[key] = value;
  }
}

/** 记录若干键的当前值（undefined 表示当时不存在），供失败回滚。 */
export function snapshotKeys(keys: string[]): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {};
  for (const key of keys) snapshot[key] = process.env[key];
  return snapshot;
}

/** 回滚到 snapshotKeys 的结果：undefined 用 delete，绝不写字符串 "undefined"。 */
export function restoreProcessEnv(prev: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(prev)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** 取走并清空启动期 warning（重载自己解析出的 warning 不经这里）。 */
export function takeEnvWarnings(): string[] {
  const taken = warnings;
  warnings = [];
  return taken;
}

/** 把一个值编码成 `.env` 里一行的右值（只处理空白与 `#`；引号/反斜杠在 writeEnvKey 里已拒绝）。 */
function encodeValue(value: string): string {
  if (value === "") return "";
  // 含空白或 # 时用双引号包裹，避免被截断成注释或丢空格。
  if (/[\s#]/.test(value)) return `"${value}"`;
  return value;
}

/**
 * 原地更新 `.env` 里某个键（供 /封禁 /解封 维护 BOT_BANNED_USERS）。
 * - 文件不存在 → throw（不凭空创建）。
 * - 符号链接 → 写真实目标（直接 rename 会把链接换成普通文件）。
 * - 更新**所有**同名行（dotenv 最后一行生效，只改第一行会造成「文件看着改了、运行时读到另一行」）；
 *   `KEY: value`（dotenv 允许冒号分隔）重写成 `KEY=value`，避免追加出重复行。
 * - 文件不是有效 UTF-8 → throw（改写一次就会把 GBK 注释写成乱码）。
 * - 值含引号/反斜杠/换行 → throw（dotenv 不还原这些转义，无法无损写回）。
 * - 文件里没有该键 → 末尾追加；保留原换行风格与文件权限（显式 chmod，不受 umask 影响）。
 */
export function writeEnvKey(path: string, key: string, value: string): void {
  const requested = resolve(path);
  if (!existsSync(requested)) throw new Error(`找不到 ${requested}（不会凭空创建 .env 文件）`);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`非法的环境变量名：${key}`);
  // dotenv.parse 只还原 \n / \r，不还原 \" 与 \\：这些字符写进去读回来会变样，直接拒绝而不是写出坏值。
  if (/["\\\r\n]/.test(value)) {
    throw new Error(`${key} 的值含引号、反斜杠或换行，无法无损写回 .env`);
  }
  const real = realpathSync(requested);
  const raw = readFileSync(real);
  const content = raw.toString("utf8");
  // 非 UTF-8 的 .env（例如 GBK 注释）改写一次就会变乱码，必须拒绝而不是静默破坏。
  if (!Buffer.from(content, "utf8").equals(raw)) {
    throw new Error(`${real} 不是有效的 UTF-8 文本，拒绝改写（避免把注释写成乱码）`);
  }
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const encoded = encodeValue(value);

  let found = false;
  // 只认行首（允许缩进与 export 前缀）；`=` 与 `:` 都算分隔符（dotenv 两种都收），
  // 重写统一成 `KEY=value`，避免出现同名重复行。`#` 注释行不会被误伤。
  const lines = content.split(/\r?\n/).map((line) => {
    const match = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*[=:]/.exec(line);
    if (!match || match[2] !== key) return line;
    found = true;
    return `${match[1]}${key}=${encoded}`;
  });

  let text = lines.join(newline);
  if (!found) {
    if (text.length > 0 && !text.endsWith(newline)) text += newline;
    text += `${key}=${encoded}${newline}`;
  }

  const mode = statSync(real).mode & 0o777;
  const tmp = `${real}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    // 必须显式 chmod：writeFileSync 的 mode 会被 umask 削掉位（600 侥幸不受影响，664 会变 644）。
    chmodSync(tmp, mode);
    renameSync(tmp, real);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
