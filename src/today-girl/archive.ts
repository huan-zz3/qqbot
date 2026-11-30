/**
 * archive.ts —— 今日女友档案（内存为唯一权威，文件只做重启恢复）。
 *
 * 文件：`<dir>/<dayKey>.json`，结构 `{ day, people, quota }`。people 以 QQ 为键存当日档案，
 * quota 以 `群号 -> 时段起点分钟 -> 已用次数` 存配额（按时段起点而不是下标做键，
 * 这样热重载改时段定义后已用计数不会错位到别的时段）。
 *
 * 落盘一律同步（writeFileSync + renameSync，0o600）：单文件、每人约 1KB，阻塞可忽略，
 * 换来「已发图未落盘 → 重启重发」的窗口归零，且调用点都在后台 run 里、不在 WS 回调热路径。
 * 落盘失败只 warn，不影响发送（档案是旁路状态，丢一次由重启恢复语义兜底）。
 */
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { logger } from "../logger.js";

export type ArchivedPerson = {
  qq: number;
  name: string;
  groupId: number;
  style: string;
  recipe: string;
  seed: number;
  tags: string;
  zh: string;
  prompt: string;
  createdAt: number;
};

export type TodayGirlArchive = {
  readonly dir: string;
  /** 当前档案所属的 dayKey。 */
  day(): string;
  /** 惰性轮转入口：与当前 day 不一致就同步「内存清空 + 落新文件 + 删同目录下其它 .json」并更新 day。 */
  ensureDay(next: string): void;
  has(qq: number): boolean;
  get(qq: number): ArchivedPerson | undefined;
  /**
   * 只取传入记录里（非 bot、按 userId 去重）且当日有档案的人，每人一行：
   * `- 昵称（QQ 12345）：风格 <style>；画像：<zh 截断到 maxChars>…`
   * 没有任何人命中返回 []。
   */
  describe(records: Iterable<{ userId: number; name: string; fromBot: boolean }>, maxChars: number): string[];
  /** 原子扣减该群该时段名额；success=true 表示占到名额，false 表示已用完。 */
  reserveQuota(groupId: number, slotStartMinute: string, limit: number): boolean;
  record(person: ArchivedPerson): void;
  /** 已建档人数（日志用）。 */
  count(): number;
};

/** 磁盘上的档案形状。 */
type ArchiveFile = {
  day: string;
  people: Record<string, ArchivedPerson>;
  quota: Record<string, Record<string, number>>;
};

/** 形状校验：顶层字段类型对、每人都是带数字 qq 的对象。不符即视为损坏。 */
function isArchiveFile(value: unknown): value is ArchiveFile {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.day !== "string") return false;
  if (typeof v.people !== "object" || v.people === null || Array.isArray(v.people)) return false;
  if (typeof v.quota !== "object" || v.quota === null || Array.isArray(v.quota)) return false;
  for (const person of Object.values(v.people as Record<string, unknown>)) {
    if (typeof person !== "object" || person === null) return false;
    if (typeof (person as Record<string, unknown>).qq !== "number") return false;
  }
  return true;
}

/**
 * 删除 dir 下除 keep 之外的档案残留：旧 `.json`、损坏归档 `.json.corrupt-*`、崩溃留下的
 * `.json.<pid>.tmp`。不清这些会永久积累（损坏归档与临时文件都没有其它回收路径）。
 * 跳过本进程当前的 tmp 名，避免误删正在写的文件；该目录本就不支持多进程并发写同一档案
 * （内存为权威，两个进程会互相覆盖），故清理其它进程的残留是安全的。
 */
function deleteOtherJson(dir: string, keep: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    logger.warn(`today-girl 档案目录读取失败，跳过清理：${dir}`, error);
    return;
  }
  const ownTmp = `${keep}.${process.pid}.tmp`;
  for (const name of names) {
    if (name === keep || name === ownTmp) continue;
    // 只清理档案相关的残留：旧 .json、损坏归档 .json.corrupt-*、崩在落盘中途的 .json.<pid>.tmp。
    const stale =
      name.endsWith(".json") ||
      name.includes(".json.corrupt-") ||
      (name.includes(".json.") && name.endsWith(".tmp"));
    if (!stale) continue;
    try {
      unlinkSync(join(dir, name));
    } catch (error) {
      logger.warn(`today-girl 档案清理失败：${join(dir, name)}`, error);
    }
  }
}

/** 把问题文件改名为 `<file>.corrupt-<ts>` 保留证据；失败只 warn，不阻塞启动。 */
function quarantine(file: string, reason: string): void {
  try {
    renameSync(file, `${file}.corrupt-${Date.now()}`);
    logger.warn(`today-girl 档案${reason}，已改名归档：${file}`);
  } catch (error) {
    logger.warn(`today-girl 档案改名归档失败（${reason}）：${file}`, error);
  }
}

/** 打开档案：读 dir 下 <dayKey>.json（不存在视为空），并把 dir 下其它 .json 删掉；损坏则改名归档后按空档案继续。 */
export function openArchive(dir: string, dayKey: string): TodayGirlArchive {
  const root = resolve(dir);
  mkdirSync(root, { recursive: true });
  const file = join(root, `${dayKey}.json`);

  let people: Record<string, ArchivedPerson> = {};
  let quota: Record<string, Record<string, number>> = {};

  // 先清理旧残留（旧 .json / 旧损坏归档 / 崩溃 tmp），再读当前文件：这样本次新产生的
  // `.corrupt-*` 证据不会被自己的清理误删。
  deleteOtherJson(root, `${dayKey}.json`);

  let raw: string | undefined;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // 读到了但读不出来（权限/EIO 等）：改名归档保留证据，否则随后的 persist 会
      // renameSync 覆盖原文件、数据不可逆丢失。
      quarantine(file, "读取失败");
    }
  }

  if (raw !== undefined) {
    let parsed: unknown;
    let ok = false;
    try {
      parsed = JSON.parse(raw);
      ok = isArchiveFile(parsed);
      if (!ok) logger.warn(`today-girl 档案结构不符：${file}`);
    } catch (error) {
      logger.warn(`today-girl 档案 JSON 解析失败：${file}`, error);
    }
    if (ok) {
      const archive = parsed as ArchiveFile;
      people = archive.people;
      quota = archive.quota;
    } else {
      // 结构不符或解析失败：改名归档，保留证据但不阻塞启动。
      quarantine(file, "损坏");
    }
  }

  let day = dayKey;
  // 轮转后落盘目标跟着 day 走（file 只代表启动时的那个文件）。
  let currentFile = file;

  /** 同步落盘当前状态；失败只 warn。临时文件名带 pid，避免多进程互相覆盖。 */
  function persist(): void {
    const tmp = `${currentFile}.${process.pid}.tmp`;
    const body: ArchiveFile = { day, people, quota };
    try {
      writeFileSync(tmp, JSON.stringify(body), { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, currentFile);
    } catch (error) {
      logger.warn(`today-girl 档案落盘失败：${currentFile}`, error);
    }
  }

  // 保证 <dayKey>.json 存在（即使是空档案），后续写路径不必再处理「文件不存在」。
  persist();

  return {
    dir: root,
    day: () => day,
    ensureDay(next: string): void {
      // 只前进：YYYY-MM-DD 字典序即时间序。过期消息（03:59 排队、04:00 后才执行）算出的
      // dayKey 可能比当前档案小，倒退轮转会清空并覆盖当日档案与配额，必须拒绝。
      if (next <= day) {
        if (next < day) logger.debug(`today-girl 拒绝倒退轮转：当前=${day} 请求=${next}`);
        return;
      }
      const oldDay = day;
      people = {};
      quota = {};
      day = next;
      currentFile = join(root, `${next}.json`);
      persist();
      deleteOtherJson(root, `${next}.json`);
      logger.info(`today-girl 档案轮转：${oldDay} → ${next}`);
    },
    has(qq: number): boolean {
      return Object.prototype.hasOwnProperty.call(people, String(qq));
    },
    get(qq: number): ArchivedPerson | undefined {
      return people[String(qq)];
    },
    describe(records, maxChars: number): string[] {
      const seen = new Set<number>();
      const lines: string[] = [];
      for (const record of records) {
        if (record.fromBot) continue;
        if (seen.has(record.userId)) continue;
        seen.add(record.userId);
        const person = people[String(record.userId)];
        if (!person) continue;
        const zh = maxChars > 0 && person.zh.length > maxChars ? `${person.zh.slice(0, maxChars)}…` : person.zh;
        lines.push(`- ${record.name}（QQ ${record.userId}）：风格 ${person.style}；画像：${zh}`);
      }
      return lines;
    },
    reserveQuota(groupId: number, slotStartMinute: string, limit: number): boolean {
      if (limit <= 0) return false;
      const group = (quota[String(groupId)] ??= {});
      const used = group[slotStartMinute] ?? 0;
      if (used >= limit) return false;
      group[slotStartMinute] = used + 1;
      persist();
      return true;
    },
    record(person: ArchivedPerson): void {
      people[String(person.qq)] = person;
      persist();
    },
    count(): number {
      return Object.keys(people).length;
    },
  };
}
