/**
 * ban-tool.ts —— 回复模型的永久封禁工具（ban_user）。
 *
 * 模型只看得见聊天记录里的展示名，本文件负责把展示名/QQ 号解析成当前记录里的
 * 唯一 QQ（重名要求改用 QQ 号），再交给 bans.ts 的 banUser 落盘生效，并把
 * 触发消息与最近上下文私聊通知管理员。通知是 fire-and-forget，失败不影响已生效的封禁。
 */
import type { Tool, ToolDefinition } from "../llm/chat.js";
import type { BanOutcome } from "./bans.js";
import type { ChatRecord } from "./history.js";

/** 解析出的封禁目标（QQ 号 + 记录里最近一次的展示名）。 */
export type BanTarget = { id: number; name: string };

/** 解析结果：失败时 reason 可直接回给模型。 */
export type ResolveResult = { ok: true; target: BanTarget } | { ok: false; reason: string };

/** 把一段可能多行的文本压成单行并截断。 */
function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** 单行 + 200 字上限（超出加省略号）。 */
function shortText(value: string): string {
  const line = singleLine(value);
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/** 北京时间 HH:mm。 */
function clock(time: number): string {
  return new Date(time).toLocaleTimeString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * 把回给模型的文本里的 .env 绝对路径归一成 `.env`（不暴露部署目录）。
 * 只匹配带目录前缀的路径（至少一段），Windows 盘符可选：
 * `/home/x/qqbot/.env`、`C:\qqbot\.env` → `.env`；
 * 裸 `.env`、`data/temp-bans.json`、`BOT_BANNED_USERS` 不受影响。
 */
const ENV_ABS_PATH = /(?:[A-Za-z]:)?(?:[\\/][^\s\\/"'`]+)+[\\/]\.env\b/g;

export function sanitizeReason(value: string): string {
  return value.replace(ENV_ABS_PATH, ".env");
}

/**
 * 从当前聊天记录解析封禁目标。
 * 纯数字优先按 userId 命中（即使有人名字恰好是这串数字），否则按展示名精确匹配；
 * 重名必须改用 QQ 号。候选只来自非 bot 记录（shadow 记录必为 fromBot，自然排除）。
 */
export function resolveBanTarget(records: ChatRecord[], raw: string): ResolveResult {
  const input = raw.trim();
  if (!input) {
    return { ok: false, reason: "user 不能为空：请填写当前聊天记录里出现过的显示名或 QQ 号。" };
  }

  // 候选：记录的展示名 + 成对的 @ 名字；"某人"/空名不入候选。
  // knownIds 含所有非 bot 记录的 userId 与成对 mentions 的 id（数字匹配用，
  // 不看名字）；按较短长度配对，多出的 mention/name 不参与。
  const candidates: BanTarget[] = [];
  const knownIds = new Set<number>();
  for (const record of records) {
    if (record.fromBot) continue;
    knownIds.add(record.userId);
    const name = record.name.trim();
    if (name) candidates.push({ id: record.userId, name });
    const mentions = record.mentions ?? [];
    const names = record.mentionNames ?? [];
    const count = Math.min(mentions.length, names.length);
    for (let i = 0; i < count; i++) {
      knownIds.add(mentions[i]!);
      const mentionName = (names[i] ?? "").trim();
      if (!mentionName || mentionName === "某人") continue;
      candidates.push({ id: mentions[i]!, name: mentionName });
    }
  }

  // 某 QQ 在记录里最近一次的非空展示名；记录里没有则退回候选名。
  const nameFor = (id: number): string | undefined => {
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i]!;
      if (record.fromBot || record.userId !== id) continue;
      const name = record.name.trim();
      if (name) return name;
    }
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (candidates[i]!.id === id) return candidates[i]!.name;
    }
    return undefined;
  };

  // 纯数字：先按 userId / 已配对 mentions 的 id 直接命中（优先于同名）。
  if (/^\d+$/.test(input)) {
    const id = Number(input);
    if (Number.isSafeInteger(id) && id > 0 && knownIds.has(id)) {
      return { ok: true, target: { id, name: nameFor(id) ?? String(id) } };
    }
  }

  // 按展示名精确匹配（区分大小写、trim 后完全相等），同一 QQ 去重。
  const byId = new Map<number, string>();
  for (const candidate of candidates) {
    if (candidate.name !== input) continue;
    byId.set(candidate.id, candidate.name);
  }
  if (byId.size === 0) {
    return {
      ok: false,
      reason: `没有在当前聊天记录里找到「${input}」。只能封禁记录里出现过的人，请用显示名或 QQ 号。`,
    };
  }
  if (byId.size === 1) {
    const [id] = [...byId.keys()];
    return { ok: true, target: { id: id!, name: nameFor(id!) ?? byId.get(id!)! } };
  }
  const list = [...byId.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 10)
    .map(([id, name]) => `${name}(${id})`)
    .join("、");
  const more = byId.size > 10 ? "…（仅列前 10 个）" : "";
  return { ok: false, reason: `「${input}」对应多个 QQ，请改用 QQ 号指定：${list}${more}` };
}

/** 管理员通知的输入。 */
export type BanNoticeInput = {
  now: number;
  groupId: number;
  groupLabel: string;
  target: BanTarget;
  reason: string;
  trigger?: ChatRecord;
  context: ChatRecord[]; // 已按时间正序、已排除 shadow、长度由调用方控制
  extras?: string[]; // reloadError / tempError 的可读说明
};

/** 通知总长硬上限。 */
const MAX_NOTICE_CHARS = 2000;

/**
 * 渲染管理员封禁通知。头部/目标/理由/extras 始终保留；触发消息优先于上下文，
 * 上下文按从新到旧装预算、最终按时间正序输出；极端超长时最后再硬截到 2000 字。
 */
export function formatBanNotice(input: BanNoticeInput): string {
  const head = [
    `【封禁】${input.groupLabel}（${input.groupId}）`,
    `时间：${new Date(input.now).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`,
    `目标：${input.target.name}（${input.target.id}）`,
    `理由：${shortText(input.reason)}`,
    ...(input.extras ?? []).map(shortText),
  ];
  let text = head.join("\n");

  // 触发消息优先：放不下就把正文收缩到剩余预算（极端长头部才会发生）；仍放不下才整段省略。
  if (input.trigger) {
    const body = shortText(input.trigger.text);
    const prefix = `\n触发消息：\n[${clock(input.trigger.time)}] ${input.trigger.name}：`;
    const available = MAX_NOTICE_CHARS - text.length - prefix.length;
    if (available > 0) {
      const fitted = body.length > available ? `${body.slice(0, Math.max(0, available - 1))}…` : body;
      text += `${prefix}${fitted}`;
    }
  }

  // 上下文：从新到旧装预算，装不下就停；最终再翻回时间正序。
  let used = text.length;
  const headerLen = "\n最近上下文：\n".length;
  const picked: string[] = [];
  for (let i = input.context.length - 1; i >= 0; i--) {
    const record = input.context[i]!;
    const line = `[${clock(record.time)}] ${record.name}：${shortText(record.text)}`;
    const extra = line.length + 1 + (picked.length === 0 ? headerLen : 0);
    if (used + extra > MAX_NOTICE_CHARS) break;
    picked.push(line);
    used += extra;
  }
  if (picked.length > 0) text += `\n最近上下文：\n${picked.reverse().join("\n")}`;

  return text.length > MAX_NOTICE_CHARS ? text.slice(0, MAX_NOTICE_CHARS) : text;
}

/** ban_user 工具的装配参数。 */
export type BanToolOptions = {
  records: ChatRecord[];
  trigger?: ChatRecord;
  groupId: number;
  groupLabel: string;
  notifyContext: number; // 调用方已保证是非负整数
  apply: (target: number) => BanOutcome;
  notify: (text: string) => void; // fire-and-forget：实现方自行 catch，本工具不 await
  now?: () => number; // 测试注入，默认 Date.now
};

/** 构造 ban_user 工具（每批新建，记录与回调只属于本批）。 */
export function banUserTool(options: BanToolOptions): Tool {
  const definition: ToolDefinition = {
    type: "function",
    function: {
      name: "ban_user",
      description: "永久封禁当前聊天记录里出现过的某个人，并私聊通知管理员。",
      parameters: {
        type: "object",
        properties: {
          user: {
            type: "string",
            description: "目标的显示名或 QQ 号，必须是当前聊天记录里出现过的人",
          },
          reason: { type: "string", description: "封禁理由，会写入管理员通知" },
        },
        required: ["user", "reason"],
      },
    },
  };

  // 一次回复只允许封一个人：成功后锁定，不再接受第二个。
  let done: BanTarget | undefined;

  return {
    definition,
    handler: async (args) => {
      if (done) {
        return `本轮已封禁过 ${done.name}（${done.id}），不能在一次回复里封禁第二个人。`;
      }
      const user = typeof args.user === "string" ? args.user.trim() : "";
      if (!user) {
        return "user 不能为空：请填写当前聊天记录里出现过的显示名或 QQ 号。";
      }
      const reason = singleLine(typeof args.reason === "string" ? args.reason : "");
      if (!reason) return "reason 不能为空：请说明封禁理由（会通知管理员）。";

      const resolved = resolveBanTarget(options.records, user);
      if (!resolved.ok) return resolved.reason;
      const target = resolved.target;

      const outcome = options.apply(target.id);
      if (!outcome.ok) return `封禁失败：${sanitizeReason(outcome.reason)}`;

      done = target;
      if (outcome.action === "unchanged") {
        return `该 QQ 已在永久封禁名单中（${target.name} / ${target.id}），本次未重复通知管理员。`;
      }

      // 通知上下文：排除 shadow，排除触发消息本身（同一 messageId 或同一对象）。
      const context =
        options.notifyContext === 0
          ? []
          : options.records
              .filter((record) => !record.shadow)
              .filter(
                (record) =>
                  record !== options.trigger &&
                  !(
                    options.trigger?.messageId !== undefined &&
                    record.messageId === options.trigger.messageId
                  ),
              )
              .slice(-options.notifyContext);

      const extras: string[] = [];
      if (outcome.tempError) extras.push(`临时封禁记录未能同步：${outcome.tempError}`);
      if (outcome.reloadError) extras.push(`其余配置未能重载：${outcome.reloadError}，但封禁已生效`);
      options.notify(
        formatBanNotice({
          now: options.now?.() ?? Date.now(),
          groupId: options.groupId,
          groupLabel: options.groupLabel,
          target,
          reason,
          trigger: options.trigger,
          context,
          extras,
        }),
      );

      if (outcome.action !== "banned") {
        // banned-temp/unbanned 正常不会出现；按成功处理并如实说明动作。
        return `已对 ${target.name}（${target.id}）执行 ${outcome.action}。管理员通知已在后台发送。`;
      }
      let text = `已永久封禁 ${target.name}（${target.id}）。管理员通知已在后台发送。`;
      if (outcome.tempError) text += `\n注意：临时封禁记录未能同步（${outcome.tempError}）。`;
      if (outcome.reloadError) text += `\n注意：其余配置未能重载（${outcome.reloadError}），但封禁已生效。`;
      return text;
    },
  };
}
