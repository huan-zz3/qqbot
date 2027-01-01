/**
 * config.ts —— 环境变量读取（含 BOT_PERSONA_FILE 指向的人设文件），导出全项目唯一的配置对象 config
 *
 * 重要约束（坑）：
 * - 本模块在 **import 时**加载 `.env`（经 env-file.ts 的 initEnvFile）并 build 一次；
 *   `export const config` 的对象身份不变，20 个文件直接引用它。
 *   管理员 `/重载` 时由 config-reload.ts 重新 build + 原地深赋值（applyConfig），
 *   所以「调用时现读 config.*」的字段立刻生效，启动时被注入构造器的字段需重启才完整生效。
 * - `NODE_TEST_CONTEXT`（node --test）下不加载本地 `.env`，避免测试读到开发者机器上的真实配置；
 *   测试要先设置 process.env，再动态 import 被测模块（见 tests/gate.test.ts）。
 * - env-file.ts 不会覆盖真实环境里已有的键（dotenv 语义）。
 * - BOT_PERSONA_FILE（可空）指向的行为准则文件在**每次 buildConfig() 时**读取，相对路径相对
 *   进程启动目录；读不到直接抛错终止启动，绝不静默回退。人设分两层：BOT_PERSONA
 *   是内联身份，文件是行为准则，均只供回复提示词使用（decider 不看人设）。
 * - str/num/bool/list/idSet 会把用到的键记进 usedKeys、把「非空但非法」的值记进 issues
 *   （见 configBuildMeta）：启动时只 warn（保持原有行为），`/重载` 时视为错误整批拒绝，绝不静默。
 *
 * 每个配置项对应一个环境变量（命名与 .env.example/README 一致），经 str/num/
 * bool/list/idSet/textFile 读取并给出默认值；默认值即「什么都不配」时的保守配置。
 */
import { readFileSync } from "node:fs";

import { initEnvFile } from "./env-file.js";
import { PROVIDERS } from "./llm/providers.js";

// 必须最先执行：把 .env 注入 process.env，之后 buildConfig 才读得到文件里的值。
initEnvFile();

// 最近一次 buildConfig() 的产物：非法值说明与用到的键（供启动 warn 与 /重载 校验）。
let issues: string[] = [];
let usedKeys = new Set<string>();

/** 读字符串：去首尾空白；未设置或为空则用 fallback。 */
function str(name: string, fallback = ""): string {
  usedKeys.add(name);
  return process.env[name]?.trim() || fallback;
}

/** 读数字：解析结果非有限数（NaN/Infinity）按未设置处理，回退 fallback 并记一条 issue。 */
function num(name: string, fallback: number): number {
  usedKeys.add(name);
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (Number.isFinite(value)) return value;
  issues.push(`${name}=${raw}（非法数字，已按默认值 ${fallback} 处理）`);
  return fallback;
}

/** 读布尔：接受 1/true/yes/on 与 0/false/no/off（大小写不敏感）；其余值回退 fallback 并记一条 issue。 */
function bool(name: string, fallback: boolean): boolean {
  usedKeys.add(name);
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  issues.push(`${name}=${raw}（非法布尔值，已按默认值 ${fallback} 处理）`);
  return fallback;
}

/** 读列表：按英文/中文逗号或空白切分，逐项去空白、丢弃空项。 */
function list(name: string): string[] {
  usedKeys.add(name);
  return (process.env[name] ?? "")
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** 读 QQ 号集合：在 list 基础上转数字，只保留安全正整数（挡住错值/0/负数），非法项记 issue。 */
function idSet(name: string): Set<number> {
  usedKeys.add(name);
  const ids = new Set<number>();
  for (const item of (process.env[name] ?? "")
    .split(/[,，\s]+/)
    .map((token) => token.trim())
    .filter(Boolean)) {
    const id = Number(item);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
    else issues.push(`${name}=${item}（非法 QQ 号，已忽略）`);
  }
  return ids;
}

/**
 * 今日女友专用的导演 system 提示词：输入可能含「风格要求 / 英文标签 / 中文描述 / 需要避免」
 * 四段，缺段忽略。与 DEFAULT_DIRECTOR_PROMPT 完全独立——今日女友路径不读 GEN_DIRECTOR_PROMPT，
 * 旧的 generate_image 与入群欢迎图也不读这里，两条路径零漂移。
 */
export const DEFAULT_TODAY_GIRL_DIRECTOR_PROMPT =
  "你是绘图提示词的改写器。输入可能包含四段：风格要求、英文标签、中文描述、需要避免；缺哪段就忽略哪段。把各段合并成一段英文绘图提示词：保留画面主体、构图、动作与关键细节，落实风格要求，融入英文标签，并避开「需要避免」列出的内容。英文标签里的人物外貌词（脸型、眼型、瞳色、发色、肤色、妆容、表情等）必须逐个原样保留并体现在提示词里，不得省略、不得替换成通用审美词，也不得添加标签未给出的脸型或五官。只输出这一段英文提示词，不要解释、不要引号、不要 Markdown、不要中文。";

/** BAN_PROMPT 未配置时给模型的封禁工具说明；只写机制事实，不写语气/示例句。 */
export const DEFAULT_BAN_PROMPT =
  "你可以永久封禁当前聊天记录里出现过的某个人：封禁后对方的消息不再进入聊天与记忆，并需要管理员手动解封才能恢复。调用 ban_user 时，user 填目标的显示名或 QQ 号，只能指定聊天记录里出现过的人；reason 写清封禁理由，会连同触发消息与最近的聊天记录私聊通知管理员。";

/** 强制回复模式：text = 正常文字回复；image = 只画一张图、不写正文。 */
export type ForceReplyMode = "text" | "image";

/** 一个生效群的强制回复配置：触发条数、模式与来源组名（默认组 / #n，便于错误与日志定位）。 */
export type ForceReplyGroup = { messages: number; mode: ForceReplyMode; source: string };

/**
 * 读「定时执行命令」任务：扫描 process.env 里形如 EXEC_<n>_CRON / EXEC_<n>_SHELL 的键，
 * 收集去重后的编号并按升序组装成任务数组（允许跳号）。
 * 空值原样保留（trim 后为空串），交由 index.ts / config-validate.ts 逐项校验，绝不在此静默丢弃。
 */
function execJobs(): { index: number; cron: string; shell: string }[] {
  const indices = new Set<number>();
  for (const key of Object.keys(process.env)) {
    const match = /^EXEC_(\d+)_(?:CRON|SHELL)$/.exec(key);
    if (match) indices.add(Number(match[1]));
  }
  return [...indices].sort((a, b) => a - b).map((index) => ({
    index,
    cron: str(`EXEC_${index}_CRON`),
    shell: str(`EXEC_${index}_SHELL`),
  }));
}

/**
 * 读「定时群发」任务：扫描 process.env 里形如 SCHEDULE_<n>_CRON / SCHEDULE_<n>_GROUPS / SCHEDULE_<n>_TEXT 的键，
 * 收集去重后的编号并按升序组装成任务数组（允许跳号）。
 * 空值原样保留（trim 后为空串），交由 index.ts 逐项校验，绝不在此静默丢弃。
 */
function scheduleJobs(): { index: number; cron: string; groups: Set<number>; text: string }[] {
  const indices = new Set<number>();
  for (const key of Object.keys(process.env)) {
    const match = /^SCHEDULE_(\d+)_(?:CRON|GROUPS|TEXT)$/.exec(key);
    if (match) indices.add(Number(match[1]));
  }
  return [...indices].sort((a, b) => a - b).map((index) => ({
    index,
    cron: str(`SCHEDULE_${index}_CRON`),
    groups: idSet(`SCHEDULE_${index}_GROUPS`),
    text: str(`SCHEDULE_${index}_TEXT`),
  }));
}

/**
 * 按群组装强制回复配置。默认组来自 GATE_FORCE_REPLY_GROUPS（全局 messages / mode），
 * 编号组（GATE_FORCE_REPLY_<n>_GROUPS 等）按编号升序后写、覆盖默认组与前面的编号组，
 * 每次覆盖往 conflicts 里记一条可读说明。
 * 空值/非法值不在这里丢弃（messages 保留 0、mode 保留原字符串），交给 config-validate.ts 判错；
 * 编号组配了 MESSAGES/MODE 却缺 GROUPS 时该组不会生效，记一条 issue（启动 warn、/重载 拒绝），不静默。
 * 所有键都经 str/num/idSet 读取以记入 usedKeys（/重载 的 unknown 判定依赖它）。
 */
function forceReplyGroups(): { groups: Map<number, ForceReplyGroup>; conflicts: string[] } {
  const groups = new Map<number, ForceReplyGroup>();
  const conflicts: string[] = [];

  // 默认组：三个键无论名单是否为空都要读一遍（记 usedKeys）。
  const defaultMessages = num("GATE_FORCE_REPLY_MESSAGES", 20);
  const globalMode = str("GATE_FORCE_REPLY_MODE", "text").toLowerCase();
  for (const id of idSet("GATE_FORCE_REPLY_GROUPS")) {
    groups.set(id, { messages: defaultMessages, mode: globalMode as ForceReplyMode, source: "默认组" });
  }

  // 编号组：扫描出现的编号（允许跳号），按升序应用。
  const indices = new Set<number>();
  for (const key of Object.keys(process.env)) {
    const match = /^GATE_FORCE_REPLY_(\d+)_(?:GROUPS|MESSAGES|MODE)$/.exec(key);
    if (match) indices.add(Number(match[1]));
  }
  for (const index of [...indices].sort((a, b) => a - b)) {
    const source = `#${index}`;
    const groupsKey = `GATE_FORCE_REPLY_${index}_GROUPS`;
    // 缺 MESSAGES 默认 0（校验层会拒绝）；缺 MODE 继承全局 mode。
    const messages = num(`GATE_FORCE_REPLY_${index}_MESSAGES`, 0);
    const mode = str(`GATE_FORCE_REPLY_${index}_MODE`, globalMode).toLowerCase();
    // GROUPS 缺失或为空：该组没有生效群，配了的 MESSAGES/MODE 会被无声忽略，记 issue 保持可见
    // （GROUPS 有值但全是非法 QQ 号时 idSet 已记 issue，不重复报）。
    if (!(process.env[groupsKey]?.trim())) {
      issues.push(`${groupsKey} 为空或未配置，编号组 #${index} 不会生效（其 MESSAGES/MODE 被忽略）`);
    }
    for (const id of idSet(groupsKey)) {
      const previous = groups.get(id);
      if (previous) conflicts.push(`群 ${id} 的强制回复配置从 ${previous.source} 覆盖为 ${source}`);
      groups.set(id, { messages, mode: mode as ForceReplyMode, source });
    }
  }

  return { groups, conflicts };
}

/** 一个群的今日女友配额覆盖：原始配额串 + 来源编号组（如 `#1`，便于错误与日志定位）。 */
export type TodayGirlQuotaOverride = { quota: string; source: string };

/**
 * 按群组装今日女友配额覆盖（TODAY_GIRL_<n>_GROUPS + TODAY_GIRL_<n>_QUOTA）。
 * 编号组**只覆盖配额**，其它 TODAY_GIRL_* 仍是全局值；覆盖默认组是主用法，不报错。
 * 缺键/空值/全非法群号/同一群被两个编号组认领都算硬错误，写进 problems（启动 exit(1)、/重载 整批拒绝），
 * 不混进模块级 issues（那一类只 warn）。两个键都读一遍以记入 usedKeys（/重载 的 unknown 判定依赖它）。
 */
function todayGirlQuotaGroups(): { overrides: Map<number, TodayGirlQuotaOverride>; problems: string[] } {
  const overrides = new Map<number, TodayGirlQuotaOverride>();
  const problems: string[] = [];
  const indices = new Set<number>();
  for (const key of Object.keys(process.env)) {
    const match = /^TODAY_GIRL_(\d+)_(?:GROUPS|QUOTA)$/.exec(key);
    if (match) indices.add(Number(match[1]));
  }
  for (const index of [...indices].sort((a, b) => a - b)) {
    const source = `#${index}`;
    const groupsKey = `TODAY_GIRL_${index}_GROUPS`;
    const quotaKey = `TODAY_GIRL_${index}_QUOTA`;
    const quota = str(quotaKey);
    const groups = idSet(groupsKey);
    // 缺键/空值/全非法（idSet 结果为空）都积极失败，不静默跳过该组。
    if (!(process.env[groupsKey]?.trim())) {
      problems.push(`${groupsKey} 为空或未配置（编号组 ${source} 必须给出生效群）`);
    } else if (groups.size === 0) {
      problems.push(`${groupsKey} 没有合法的 QQ 号（编号组 ${source} 必须给出至少一个生效群）`);
    }
    if (!quota) problems.push(`${quotaKey} 为空或未配置（编号组 ${source} 必须给出配额）`);
    for (const id of groups) {
      const previous = overrides.get(id);
      if (previous) {
        problems.push(
          `群 ${id} 同时被 ${previous.source} 与 ${source} 的 TODAY_GIRL_<n>_GROUPS 认领（每个群只能属于一个编号组）`,
        );
      }
      overrides.set(id, { quota, source });
    }
  }
  return { overrides, problems };
}

/** 今日女友生效群：TODAY_GIRL_GROUPS 非空则并上编号组群；为空时有编号组就只用编号组（不回退），否则回退 BOT_GROUPS。 */
function effectiveTodayGirlGroups(
  declared: ReadonlySet<number>,
  overrides: ReadonlyMap<number, TodayGirlQuotaOverride>,
  botGroups: ReadonlySet<number>,
): Set<number> {
  if (declared.size > 0) {
    const groups = new Set(declared);
    for (const id of overrides.keys()) groups.add(id);
    return groups;
  }
  if (overrides.size > 0) return new Set(overrides.keys());
  return new Set(botGroups);
}

/**
 * 读文本文件（UTF-8）并去掉首尾空白。path 为空返回空串；
 * 读取失败直接抛错终止启动（绝不静默回退），错误信息带上变量名与原始路径以便排查。
 */
function textFile(path: string, source: string): string {
  if (!path) return "";
  try {
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    throw new Error(`读取 ${source} 指向的文件失败：${path}（${(error as Error).message}）`);
  }
}

/** GATE_FORCE_REPLY_IMAGE_PROMPT 未配置时，强制生图轮追加给模型的指令。 */
const DEFAULT_FORCE_IMAGE_PROMPT =
  "这一轮请调用一次 generate_image，画面取自当前聊天上下文；不要用 send_reply 写正文，只需要画图。";

/** WELCOME_IMAGE_PROMPT 未配置时的欢迎图画面描述模板（{name}/{qq}/{group} 会被替换）。 */
const DEFAULT_WELCOME_IMAGE_PROMPT = "为刚加入群聊的新成员 {name}（QQ {qq}）画一张欢迎图，群名：{group}";

/** WELCOME_IMAGE_TEXT 未配置时，与欢迎图同一条消息发出的配文；原样发送，不替换任何占位符。 */
const DEFAULT_WELCOME_IMAGE_TEXT = "欢迎宝入群，这是为您定制的生图喔";

/**
 * 构建整份配置。入口清空 issues / usedKeys（即 configBuildMeta 只反映最近一次 build）。
 * 所有默认值、人设文件内容都在函数体内读取，`/重载` 才能读到新值。
 */
export function buildConfig() {
  issues = [];
  usedKeys = new Set<string>();

  // 内联身份（BOT_PERSONA，可空）：回复提示词「你是「名字」，…」里的身份描述。
  const personaIdentity = str("BOT_PERSONA");

  // 追加式行为准则文件路径（可空，支持相对进程启动目录）；读不到即启动失败，绝不静默回退。
  const personaFile = str("BOT_PERSONA_FILE");

  // 行为准则：BOT_PERSONA_FILE 的内容（可空）。
  const personaRules = textFile(personaFile, "BOT_PERSONA_FILE");

  // 回复模型各 provider 的密钥/端点/模型覆盖项由 resolveLlm 现读 process.env；此处登记键名，
  // 避免 `/重载` 把它们当成「未使用」的未知键（值本身仍随重载真正生效）。
  // 从 PROVIDERS 派生：新增 provider 无需再改这里，键名不会与注册表漂移。
  for (const spec of Object.values(PROVIDERS)) {
    str(spec.apiKeyEnv);
    str(spec.baseUrlEnv);
    str(spec.modelEnv);
  }

  // OPENCODE_PROMPT 未配置时给模型的 opencode 工具说明；只交代事实，不诱导使用。
  const DEFAULT_OPENCODE_PROMPT =
    "你可以用 opencode 工具在某个代码仓库里检索、阅读代码并回答相关问题；它只能读，不能修改任何文件。";

  // FILES_PROMPT 未配置时给模型的压缩包处理说明；执行逻辑可用 .env 覆盖。
  const DEFAULT_FILES_PROMPT =
    "聊天记录里的 [文件：…] 是群友发来的压缩包。系统会尝试在本地解压它：成功时清单会给出目录与文件；无法解压或读取失败时，清单里会写明原因，请把原因如实告诉发文件的群友。图片、音视频、Office 文档等其他类型无法读取，可让对方打包成 zip 或 rar 再发。";

  // FILES_READ_PROMPT 未配置时，给模型「怎么读解压目录」的说明（仅在挂了 opencode 工具时追加）。
  const DEFAULT_FILES_READ_PROMPT = "需要查看压缩包里的内容时，可调用 opencode 读取清单里给出的解压目录。";

  // GEN_PROMPT 未配置时给模型的生图工具说明；只交代事实，不诱导使用。
  const DEFAULT_GEN_PROMPT = "你可以调用 generate_image 画图。参数：style（风格名，取值见本工具的 style 枚举）、prompt（完整的中文画面描述）、reference（可选，上下文里有参考图时传编号，取值来自提示词里的图片清单）。生成的图片会随你下一次 send_reply 的文字一起发出；同一次回复最多生成一张。";

  // TODAY_GIRL_PROMPT 未配置时告诉回复模型这个功能的存在与产物来历（今日女友启用时按群注入）。
  // 只给事实 + 护栏（护栏措辞与 buildSystemPrompt 的画像段先例一致），不写行为指令——模型会照抄规则。
  const DEFAULT_TODAY_GIRL_PROMPT =
    "这个群开启了「今日女友」：群友当天第一次发言时，系统会用标签库随机生成一份虚构的人物画像并出图发到群里；本批有人当天首次发言时，那份画像会以「今天的一日画像」段落出现在本提示词里。画像由系统随机拼出，纯属虚构，不是对方的真实外貌或身份，不得据此断言或调侃其外貌/身份。";

  // GEN_DIRECTOR_PROMPT 未配置时的导演 LLM 系统提示词：只做风格注入与英文化。
  const DEFAULT_DIRECTOR_PROMPT = "你是绘图提示词的改写器。输入包含一份风格要求和一段中文画面描述（可能附一张参考图）。把它们合并成一段英文绘图提示词：保留画面主体、构图、动作与关键细节，并落实风格要求。只输出这一段英文提示词，不要解释、不要引号、不要 Markdown、不要中文。";

  // AGENT_CLIENT_PROMPT 未配置时，给模型的「远程排查客户端」说明（仅在 send_client 工具挂载时注入）。
  const DEFAULT_AGENT_CLIENT_PROMPT =
    "群友问日志怎么发、或需要在一台你看不到的机器上排查时，可以让他运行远程排查客户端。用 send_client 把压缩包发到当前会话后，告诉他：解压后双击运行；Windows 提示「已保护你的电脑」时点「更多信息」→「仍要运行」；把窗口里显示的 8 位配对码发回来。拿到码后把它作为 opencode 的 client 参数，就能在那台机器上读文件、执行 PowerShell；客户端窗口会逐条显示执行内容。需要多条命令或多个文件时，用 run_batch 一次发出去（最多 16 条），比逐条调用省往返。";

  // VOICE_PROMPT 未配置时给模型的语音说明；只交代事实（标记写法与可选情绪），不写语气/长度规则。
  const DEFAULT_VOICE_PROMPT =
    "在 send_reply 的 text 里单独一行、行首写 [语音] 会让这一行文字合成语音发出，不再发文字；写成 [语音:happy] 可指定情绪，可选 happy、sad、angry、fearful、disgusted、surprised、calm。这一行里的 @ 与 QQ 小黄脸标记不会被念出来；表情包请放在 stickers 参数里。";

  // NEWS_PROMPT 未配置时给回复模型的资讯功能说明；NEWS_ENABLED 时注入 system 提示词静态块。
  // 只讲机制、不含当期内容；措辞是事实陈述 + 防编造护栏。
  const DEFAULT_NEWS_PROMPT =
    "后台会定时向配置的群发布骑砍2 资讯：一份「资讯日报」包含骑砍中文站的 Mod 更新、Steam 热榜（带名次变化标注）与 Nexus 的 Mod 更新增量，另一份「Mod 更新追踪」在有 mod 更新时推送。这些消息由定时任务直接发出，不经过你，你也看不到具体内容；被问到具体条目、发送时间或为什么没收到时，如实说明以上面的消息为准，不要编造。条目只给站点名与编号、不附链接，群友如需查看可到对应站点按编号检索。";

  // OPENCODE_ARGS 未配置时，默认以 `acp` 子命令启动（JSON-RPC over stdio 的 agent）。
  const opencodeArgs = list("OPENCODE_ARGS");

  // 强制回复按群配置：默认组 + 编号组覆盖，冲突文案供启动时 warn。
  const forceReply = forceReplyGroups();

  // 资讯日报的触发时间：NEWS_REPORT_TIMES 为空时按 ["20:00"] 处理。默认值只在这里体现，
  // 校验层与实现层都直接读 config.news.reportTimes，避免两处默认值打架。
  const reportTimes = list("NEWS_REPORT_TIMES");

  // 今日女友按群配额：BOT_GROUPS 只解析一次（既给 bot.groups 也给生效群判定）。
  const botGroups = idSet("BOT_GROUPS");
  const todayGirlGroups = idSet("TODAY_GIRL_GROUPS");
  const todayGirlQuota = todayGirlQuotaGroups();
  const todayGirlEffectiveGroups = effectiveTodayGirlGroups(todayGirlGroups, todayGirlQuota.overrides, botGroups);

  return {
    // 日志级别：debug/info/warn/error/silent。
    logLevel: str("LOG_LEVEL", "info"),
    // 调试辅助：把实际送给 decider / 回复模型的请求体落盘成 JSON，便于核对提示词。
    debug: {
      // 落盘目录：非空则开启（每次请求一个文件），留空关闭。放 data/ 下可被 .gitignore 忽略。
      promptDumpDir: str("PROMPT_DUMP_DIR"),
    },
    // 网络代理：非空则所有 HTTP 出网走该 HTTP 代理，留空则直连。
    proxy: {
      url: str("PROXY_URL"),
    },
    // NotRainMeow / OneBot v11 正向 WS 连接（服务端在 bot 侧连接）与各种超时/节流。
    onebot: {
      url: str("ONEBOT_WS_URL", "ws://127.0.0.1:3001"),
      token: str("ONEBOT_TOKEN"),
      reconnectMs: num("ONEBOT_RECONNECT_MS", 3000),
      heartbeatTimeoutMs: num("ONEBOT_HEARTBEAT_TIMEOUT_MS", 30000),
      actionTimeoutMs: num("ONEBOT_ACTION_TIMEOUT_MS", 15000),
      // 相邻两发的基础间隔（毫秒）。
      sendIntervalMs: num("ONEBOT_SEND_INTERVAL_MS", 800),
      // 叠加在基础间隔之上的随机抖动上界（毫秒），实际间隔 = 基础 + 0~该值；0 表示关闭抖动。
      sendJitterMs: num("ONEBOT_SEND_JITTER_MS", 400),
    },
    // 离线告警：后端不可用时推送到 ntfy（手机 App 弹窗）。独立 HTTP 出口、不经过后端，
    // 所以后端挂了也发得出去。ALERT_ENABLED 是启动期开关（组件实例启动期创建，需重启）；
    // 其余键调用时现读，热生效。
    // 告警静默期复用 ONEBOT_HEARTBEAT_TIMEOUT_MS（同一阈值同时是 WS pong 超时），不另设键。
    alert: {
      enabled: bool("ALERT_ENABLED", false),
      // ntfy 服务地址；换自建只改这里。
      ntfyUrl: str("ALERT_NTFY_URL", "https://ntfy.sh"),
      // 主题名即密码：用随机串，日志永不打印，校验错误也不回显值。
      ntfyTopic: str("ALERT_NTFY_TOPIC"),
      // 自建服务开了 auth 时的访问令牌；日志同样永不打印。
      ntfyToken: str("ALERT_NTFY_TOKEN"),
      // 持续离线时的重复推送间隔（毫秒）；0 表示只在断开与恢复时各发一条。
      repeatMs: num("ALERT_REPEAT_MS", 1800000),
      // 单次推送超时（毫秒）；失败只记日志，不重试。
      timeoutMs: num("ALERT_TIMEOUT_MS", 10000),
    },
    // 资讯日报与 Mod 追踪（可选，独立旁路）：定时取上游 NewsNow、组装后发群，不走 decider、
    // 不写会话历史/长期记忆；受 /启动 /停止 约束，管理员私聊可用 /日报 /更新 手动触发。
    // NEWS_ENABLED / NEWS_REPORT_TIMES / NEWS_TRACK_INTERVAL_MINUTES 是启动期键（需重启），
    // 其余键调用时现读（热生效）。校验见 config-validate.ts。
    news: {
      // 总开关：改后需重启（组件实例启动期创建）。
      enabled: bool("NEWS_ENABLED", false),
      // 上游基址，如 http://10.10.10.22:4444（不含 /api/s）。
      apiUrl: str("NEWS_API_URL"),
      // 四个信源 ID（可在 .env 换成别的游戏 key）。
      sourceTrending: str("NEWS_SOURCE_TRENDING", "game-bannerlord-trending-steam"),
      sourceUpdates: str("NEWS_SOURCE_UPDATES", "game-bannerlord-updates-nexus"),
      sourceCnUpdates: str("NEWS_SOURCE_CN_UPDATES", "game-bannerlord-cn-updates-modmaster"),
      sourceTrack: str("NEWS_SOURCE_TRACK", "game-bannerlord-track"),
      // 日报目标群；为空 = 日报停用。
      reportGroups: idSet("NEWS_REPORT_GROUPS"),
      // 日报触发时间（HH:MM 列表）；为空时回退 ["20:00"]。改后需重启（cron 启动期创建）。
      reportTimes: reportTimes.length > 0 ? reportTimes : ["20:00"],
      // 热榜取前 N 条。
      reportTop: num("NEWS_REPORT_TOP", 5),
      // 追踪目标群；为空 = 追踪停用。
      trackGroups: idSet("NEWS_TRACK_GROUPS"),
      // 追踪检查间隔（分钟）；改后需重启（interval 启动期创建）。
      trackIntervalMinutes: num("NEWS_TRACK_INTERVAL_MINUTES", 60),
      // 上游单请求超时（毫秒）。
      timeoutMs: num("NEWS_TIMEOUT_MS", 15000),
      // LLM 调用超时（毫秒）：思考型 provider 需要余量。
      llmTimeoutMs: num("NEWS_LLM_TIMEOUT_MS", 60000),
      // 覆盖日报/追踪摘要模型的 system 提示词；空则用内置默认（src/news/prompt.ts 的 DEFAULT_NEWS_LLM_PROMPT）。
      llmPrompt: str("NEWS_LLM_PROMPT"),
      // 注入回复模型的资讯功能说明；NEWS_ENABLED 时生效，空则用内置默认。
      prompt: str("NEWS_PROMPT", DEFAULT_NEWS_PROMPT),
    },
    // 机器人身份、白名单与状态文件。
    bot: {
      name: str("BOT_NAME", "小猫"),
      // 人设身份：回复提示词里的「你是「名字」，…」部分；留空则只有名字。
      personaIdentity,
      // 行为准则：BOT_PERSONA_FILE 的内容，作为回复提示词的独立段落；留空则没有。
      personaRules,
      // BOT_PERSONA_FILE 的原始路径（可空）；仅用于启动日志展示。
      personaFile,
      // 发言白名单：空集合 = 不在群里 / 私聊里说话。
      groups: botGroups,
      privateUsers: idSet("BOT_PRIVATE_USERS"),
      // 可以在私聊里发 /启动、/停止。
      adminUsers: idSet("BOT_ADMIN_USERS"),
      // 封禁名单：消息被完全忽略（不进聊天记录/记忆/群管理，@ 也不回）。
      // 由管理员 /封禁 /解封 维护并写回 .env；与 adminUsers 有交集时 validateConfig 报错
      // （封禁判定早于管理员判定，会把自己锁在外面）。
      bannedUsers: idSet("BOT_BANNED_USERS"),
      // 临时封禁的落盘文件（/封禁 <QQ号> <小时数>）；改路径需重启。
      tempBansFile: str("BOT_TEMP_BANS_FILE", "data/temp-bans.json"),
      // /启动 /停止 状态的持久化位置。
      stateFile: str("BOT_STATE_FILE", "data/state.json"),
    },
    // decider 发言判定：各场景阈值、防抖窗口与「存在感」统计窗口。
    gate: {
      // 群聊发言阈值；调低更活跃。
      groupThreshold: num("GATE_GROUP_THRESHOLD", 0.6),
      // 私聊发言阈值。
      privateThreshold: num("GATE_PRIVATE_THRESHOLD", 0.35),
      // 被 @ 或被回复会降低门槛，但低于此分数的基本不是在跟 bot 说话。
      directThreshold: num("GATE_DIRECT_THRESHOLD", 0.45),
      // 名单里的 QQ 被 @ 或被回复时视同 bot 自己，也走 directThreshold（防抖同样按 direct 处理）。
      directUsers: idSet("GATE_DIRECT_USERS"),
      // 等消息停下多久再判断（私聊/直呼场景更短）。
      groupDebounceMs: num("GATE_GROUP_DEBOUNCE_MS", 3000),
      privateDebounceMs: num("GATE_PRIVATE_DEBOUNCE_MS", 1500),
      directDebounceMs: num("GATE_DIRECT_DEBOUNCE_MS", 800),
      // 防抖的最长等待：消息一直不停也不能无限等。
      maxWaitMs: num("GATE_MAX_WAIT_MS", 10000),
      // bot 最近发言次数/间隔的统计窗口，供 decider 权衡别刷屏。
      presenceWindowMs: num("GATE_PRESENCE_WINDOW_MS", 5 * 60 * 1000),
      // decider 的 needs_search 分数高于它就给模型挂上联网搜索工具。
      searchThreshold: num("GATE_SEARCH_THRESHOLD", 0.1),
      // 自定义「什么情况下该回复」提示词：**唯一来源**，直接作为 decider should_reply 问题的
      // 正文 / true / false；代码不再拼接任何内置文案。decider 可用时三项必填，缺任一即报错（见 config-validate.ts）。
      replyPrompt: {
        // should_reply 问题正文（instructions；注意不是 decider 的 state 对象）。
        question: str("GATE_REPLY_QUESTION_PROMPT"),
        // 「该回复」判定标准（criteria.true）。
        true: str("GATE_REPLY_TRUE_PROMPT"),
        // 「不该回复」判定标准（criteria.false）。
        false: str("GATE_REPLY_FALSE_PROMPT"),
      },
      // 累计强制回复：指定群内各自累计自上次发言/上次强制以来的群消息，达到条数后下一次判断强制回复一次
      // （绕过 should_reply 阈值，但搜索建议照常来自 decider）。关闭时不计数、不强制。
      // 默认组由 GATE_FORCE_REPLY_GROUPS 统一定义；编号组（_<n>_GROUPS/_MESSAGES/_MODE）可按群覆盖，
      // 覆盖关系记在 conflicts 里。启用时各组条数必须为正、mode 只能是 text/image、群都在 BOT_GROUPS 内
      // （见 config-validate.ts）。
      forceReply: {
        enabled: bool("GATE_FORCE_REPLY_ENABLED", false),
        // 生效群 → 各自的条数、模式与来源组名。
        groups: forceReply.groups,
        // 编号组覆盖默认组（或更小编号组）时的可读说明，启动时逐条 warn。
        conflicts: forceReply.conflicts,
        // image 模式追加给模型的指令；留空用内置默认。
        imagePrompt: str("GATE_FORCE_REPLY_IMAGE_PROMPT", DEFAULT_FORCE_IMAGE_PROMPT),
      },
    },
    // 通用 decider 判定服务：决定该不该发言、要不要挂联网搜索（端点/密钥/模型全部来自 .env，代码无 provider 默认值）。
    decider: {
      // 总开关：false 时即便 apiUrl/密钥/模型都配齐也不启用 decider，强制走规则兜底（见 index.ts）。默认 true。
      enabled: bool("DECIDER_ENABLED", true),
      // 判定端点完整 URL；空则未配置。多密钥共用同一端点与模型。
      apiUrl: str("DECIDER_API_URL"),
      // 判定服务密钥；可配多个（逗号/空白分隔，顺序即优先级），空数组即未配置。
      // 每次判定按优先级尝试，失败换下一个、成功提升为最高优先级（见 decider/client.ts）。
      apiKeys: list("DECIDER_API_KEY"),
      // 判定模型名；空则未配置。
      model: str("DECIDER_MODEL"),
      timeoutMs: num("DECIDER_TIMEOUT_MS", 5000),
    },
    // 回复模型：provider 由 LLM_PROVIDER 选择（见 llm/providers.ts），这里只管通用参数。
    llm: {
      provider: str("LLM_PROVIDER", "deepseek"),
      // 思考强度（off/low/medium/high）；deepseek 只允许 off|high，非法值由校验层报错。
      reasoning: str("LLM_REASONING", "off"),
      timeoutMs: num("LLM_TIMEOUT_MS", 60000),
      maxTokens: num("LLM_MAX_TOKENS", 800),
      // 只用于生成回复；试过 1.3，会冒出奇怪的外文标点和单词。
      temperature: num("LLM_TEMPERATURE", 1.1),
    },
    // 图像识别（视觉理解）：与回复模型分开的独立后端，模型与端点写死在 src/llm/vision.ts。
    // 仅当 IMAGES_ENABLED 或 STICKERS_ENABLED 开启时才要求 VISION_API_KEY（校验见 config-validate.ts）。
    vision: {
      apiKey: str("VISION_API_KEY"),
      // 传给 SiliconFlow image_url 的细节级别：low / high / auto（非法值报错）。
      detail: str("VISION_DETAIL", "high"),
      // 识图超时（毫秒）：须为正且小于 MEDIA_WAIT_MS（校验），否则识图会被等待上限提前截断。
      timeoutMs: num("VISION_TIMEOUT_MS", 30000),
      // 输出上限：描述最终嵌进单行聊天记录，收在 512 以压低最坏延迟。
      maxTokens: num("VISION_MAX_TOKENS", 512),
    },
    // 语音合成（MiniMax TTS）：模型在某行写 [语音] / [语音:情绪] 时把该行合成语音发出。
    // 启用时缺 VOICE_API_KEY / VOICE_VOICE_ID 等必填项会报错（校验见 config-validate.ts）。
    // 发送依赖后端（NotRainMeow）侧把 mp3 转成 silk。
    voice: {
      enabled: bool("VOICE_ENABLED", false),
      apiKey: str("VOICE_API_KEY"),
      apiUrl: str("VOICE_API_URL", "https://api.minimax.cn/v1/t2a_v2"),
      model: str("VOICE_MODEL", "speech-2.8-turbo"),
      voiceId: str("VOICE_VOICE_ID"),
      // 语速 / 音量 / 音调（MiniMax 参数）。
      speed: num("VOICE_SPEED", 1),
      vol: num("VOICE_VOL", 1),
      pitch: num("VOICE_PITCH", 0),
      // 全局默认情绪；模型标记里的情绪优先。
      emotion: str("VOICE_EMOTION"),
      // 单条语音的时长上限（秒），超长文本按语速切成多条。
      maxSeconds: num("VOICE_MAX_SECONDS", 45),
      timeoutMs: num("VOICE_TIMEOUT_MS", 30000),
      // 给模型的语音说明（标记写法与可选情绪）；留空用内置默认。
      prompt: str("VOICE_PROMPT", DEFAULT_VOICE_PROMPT),
    },
    // 联网搜索：连一个远程 MCP 服务器，把它暴露的全部工具挂给模型（无常驻凭证）。
    search: {
      enabled: bool("SEARCH_MCP_ENABLED", true),
      url: str("SEARCH_MCP_URL", "https://openwebsearch.flow-serene.life/mcp"),
      // 连接与单次工具调用的超时。
      timeoutMs: num("SEARCH_MCP_TIMEOUT_MS", 30000),
      // 断连后重连：首次间隔，以及指数退避（×2）的封顶。
      reconnectMinMs: num("SEARCH_MCP_RECONNECT_MIN_MS", 5000),
      reconnectMaxMs: num("SEARCH_MCP_RECONNECT_MAX_MS", 60000),
      // 联网搜索组的工具轮数上限；与 opencode 组各自独立计数。
      maxToolRounds: num("SEARCH_MAX_TOOL_ROUNDS", 3),
    },
    // 基础能力：让模型在固定仓库里只读地调用 OpenCode（ACP，见 src/opencode/agent.ts）。
    // 需要机器上已安装 opencode 并完成 `opencode auth login`；权限请求一律拒绝，因此只能读不能改。
    opencode: {
      enabled: bool("OPENCODE_ENABLED", false),
      command: str("OPENCODE_COMMAND", "opencode"),
      // 启动参数；未配置时默认 ["acp"]。
      args: opencodeArgs.length > 0 ? opencodeArgs : ["acp"],
      // 提示词里给模型的 opencode 说明，用来框定「什么情况下该调用」；留空则用默认事实说明。
      prompt: str("OPENCODE_PROMPT", DEFAULT_OPENCODE_PROMPT),
      // 给 ACP 会话指定的模型（provider/model，如 deepseek/deepseek-flash）；留空则用 opencode 自己的默认。
      // 注意：`opencode acp` 没有 --model，也无视命令行模型的指定，必须经 ACP 的 model 配置项设置。
      model: str("OPENCODE_MODEL"),
      // opencode 开始执行（模型调用该工具）时先发的一条提示文本；留空则不发，行为与未启用时一致。
      notice: str("OPENCODE_NOTICE_TEXT"),
      // 拼进送进 `opencode acp` 的 prompt 的自定义文本：前置拼在任务前、后置拼在任务后，各留空则不拼
      // （见 opencode/prompt.ts）。注意与 OPENCODE_PROMPT（给回复模型看的工具说明）不是一回事。
      inputPrefix: str("OPENCODE_INPUT_PREFIX"),
      inputSuffix: str("OPENCODE_INPUT_SUFFIX"),
      // 主仓库的绝对路径；短名固定为 "default"。与 dirsRaw 至少一个非空（启用时否则报错）。
      cwd: str("OPENCODE_CWD"),
      // 追加仓库列表，每项 `短名=绝对路径`，按逗号/空白切分（路径不能含空格/逗号）。
      // 原始值原样带出，解析与校验交给 src/opencode/dirs.ts，不在此静默丢弃。
      dirsRaw: str("OPENCODE_DIRS"),
      // 单次任务的总超时；超时会取消任务并杀掉子进程。
      timeoutMs: num("OPENCODE_TIMEOUT_MS", 180000),
      // prompt 阶段允许的「无 session/update」静默时长；过久即判定 opencode 卡死并取消。
      // 必须为正且小于 timeoutMs（否则报错，避免静默失效）。
      idleTimeoutMs: num("OPENCODE_IDLE_TIMEOUT_MS", 60000),
      // 容忍的模型重试次数；opencode 经 _meta["opencode/retry"] 上报的活跃 attempt 超过它即提前取消。
      // 必须为正（否则报错）。
      retryMax: num("OPENCODE_RETRY_MAX", 2),
      // 返回文本的截断上限，避免把超长输出整段塞给模型。
      maxOutputChars: num("OPENCODE_MAX_OUTPUT_CHARS", 4000),
      // 全局同时运行的任务数上限；同一会话始终串行，不受此值影响。必须为正整数（否则报错）。
      maxConcurrency: num("OPENCODE_MAX_CONCURRENCY", 3),
      // opencode 组的工具轮数上限；与联网搜索组各自独立计数。
      maxToolRounds: num("OPENCODE_MAX_TOOL_ROUNDS", 3),
    },
    // 远程 Agent 客户端（Windows 单文件 exe）：群友运行后拿 8 位配对码，opencode 经本机 MCP
    // 在对方机器上跑 PowerShell、读文件。启用时各项校验见 config-validate.ts（端口/PSK/endpoint）。
    // 传输是裸 TCP + 应用层 AES-GCM；MCP 与静态文件服务只监听本机/容器网桥地址。
    agentClient: {
      enabled: bool("AGENT_CLIENT_ENABLED", false),
      // 客户端入口绑定地址（frp 转发到公网时改成对应网卡/0.0.0.0）。
      host: str("AGENT_CLIENT_HOST", "127.0.0.1"),
      port: num("AGENT_CLIENT_PORT", 7801),
      // opencode 连的 MCP 端口，服务端固定绑 127.0.0.1。
      mcpPort: num("AGENT_CLIENT_MCP_PORT", 7802),
      // 32 字节 hex（64 个字符），与构建进 exe 的 PSK 一致；日志里永不打印。
      psk: str("AGENT_CLIENT_PSK"),
      // 断线后配对码保留的宽限期：期间可兑付但立即提示「重连中」，超时才注销。
      graceMs: num("AGENT_CLIENT_CODE_GRACE_MS", 60000),
      // 同时在线客户端上限，超出直接拒绝握手。
      maxClients: num("AGENT_CLIENT_MAX_CLIENTS", 3),
      // 服务端一次工具调用的超时，必须大于 pshTimeoutMs（否则服务端先超时、客户端还在跑）。
      callTimeoutMs: num("AGENT_CLIENT_CALL_TIMEOUT_MS", 90000),
      // 客户端本地 psh 的超时（仅用于校验两者关系，实际执行在 Go 侧）。
      pshTimeoutMs: num("AGENT_CLIENT_PSH_TIMEOUT_MS", 60000),
      // 服务端二次截断工具输出的字符上限。
      maxOutputChars: num("AGENT_CLIENT_MAX_OUTPUT_CHARS", 20000),
      // 发给群友的客户端压缩包（绝对路径）。
      file: str("AGENT_CLIENT_FILE"),
      // 给后端下载压缩包用的本机地址。
      fileHost: str("AGENT_CLIENT_FILE_HOST", "127.0.0.1"),
      filePort: num("AGENT_CLIENT_FILE_PORT", 7803),
      // 构建进 exe 的入口地址，形如 tcp://host:port；仅用于校验与文档。
      endpoint: str("AGENT_CLIENT_ENDPOINT"),
      // 给模型的「远程排查客户端」说明；留空（AGENT_CLIENT_PROMPT=）即用内置默认，与 FILES_PROMPT 同语义。
      prompt: str("AGENT_CLIENT_PROMPT", DEFAULT_AGENT_CLIENT_PROMPT),
    },
    // 表情包收藏与识图描述。
    stickers: {
      // 总开关：关掉则整个表情包功能停用（不建库、不展示、不发送）。
      enabled: bool("STICKERS_ENABLED", true),
      // 识别/收藏开关：总开关开启时，决定是否下载+识图新表情并入库（含把归档表情提升回活跃）。
      // 关掉后只读现有库：老表情照常展示与发送，新表情不下载、不识图，活跃集合冻结。
      recognize: bool("STICKERS_RECOGNIZE_ENABLED", true),
      dir: str("STICKERS_DIR", "data/stickers"),
      // 收藏上限，满了淘汰最少用的。
      max: num("STICKERS_MAX", 300),
      // 淘汰后保留描述的归档上限，满了淘汰最旧的（归档无文件，可远大于收藏上限）。
      archiveMax: num("STICKERS_ARCHIVE_MAX", 2000),
      // 随提示词给模型的候选表情数量（打乱顺序，避免越用越偏向某几张）。
      promptLimit: num("STICKERS_PROMPT_LIMIT", 40),
    },
    // 聊天里发来的压缩包：收到后下载解压到本地目录，把「目录 + 文件清单」交给回复模型
    // （模型可让 opencode 去读）。只认 .zip/.rar；松散文本文件不再支持，请群友自行打包。
    // 物料化与 OPENCODE_ENABLED 解耦：由 FILES_MATERIALIZE 单独控制。
    // 启用且配了物料化时，各上限必须为正，否则报错（见 config-validate.ts）。
    files: {
      enabled: bool("FILES_ENABLED", true),
      // 是否在回复批构建时下载解压压缩包（独立于 opencode 是否启用）。
      materialize: bool("FILES_MATERIALIZE", true),
      // 解压根目录（data/ 已被 .gitignore 忽略）。
      dir: str("FILES_DIR", "data/uploads"),
      // 单个压缩包下载上限（字节），流式边读边限。
      maxBytes: num("FILES_MAX_BYTES", 50 * 1024 * 1024),
      // 单批最多处理（下载解压）几个压缩包（按新→旧选取）。
      maxFiles: num("FILES_MAX_FILES", 3),
      // 单包解压后总字节上限。
      extractMaxBytes: num("FILES_EXTRACT_MAX_BYTES", 200 * 1024 * 1024),
      // 单包条目数上限（含目录）。
      extractMaxEntries: num("FILES_EXTRACT_MAX_ENTRIES", 1000),
      // 单个文件解压后字节上限。
      extractMaxFileBytes: num("FILES_EXTRACT_MAX_FILE_BYTES", 50 * 1024 * 1024),
      // 解压目录保留时长（毫秒）。
      keepMs: num("FILES_KEEP_MS", 24 * 60 * 60 * 1000),
      // 解压目录磁盘总预算（字节），超出按最旧优先清理。
      storeMaxBytes: num("FILES_STORE_MAX_BYTES", 1024 * 1024 * 1024),
      // 清理扫描间隔（毫秒）。
      sweepMs: num("FILES_SWEEP_MS", 60 * 60 * 1000),
      // 单个压缩包下载超时（毫秒）。
      timeoutMs: num("FILES_TIMEOUT_MS", 120000),
      // 给模型的压缩包处理说明（何时算成功/失败、失败要如实转告等执行逻辑）；留空用内置默认。
      prompt: str("FILES_PROMPT", DEFAULT_FILES_PROMPT),
      // 仅在挂了 opencode 工具时追加的「怎么读解压目录」说明；留空用内置默认。
      readPrompt: str("FILES_READ_PROMPT", DEFAULT_FILES_READ_PROMPT),
    },
    // 普通图片识图（不保存图片，只缓存描述）。
    images: {
      enabled: bool("IMAGES_ENABLED", true),
      // 超过这个大小的图片不下载。
      maxBytes: num("IMAGES_MAX_BYTES", 8 * 1024 * 1024),
    },
    // 文生图（OpenAI 兼容 /images/generations 与 /images/edits）：模型调用 generate_image 后，
    // 由导演 LLM 把中文描述合并风格改写成英文提示词再出图。启用时必填项与形状校验见
    // config-validate.ts；除 GEN_ENABLED 与 GEN_STYLE_DIR（启动期固定）外全部调用时现读（热生效）。
    gen: {
      // 总开关：开启时回复模型获得生图工具；改后需重启（RESTART_ONLY_KEYS）。
      enabled: bool("GEN_ENABLED", false),
      // 生图服务端点（OpenAI 兼容，末尾不带 /images/...）。
      apiBaseUrl: str("GEN_API_BASE_URL"),
      // 可空；空则不发 Authorization。
      apiKey: str("GEN_API_KEY"),
      // 可空；空则不发送 model 字段。
      model: str("GEN_MODEL"),
      // 出图尺寸（如 1024x1024）；必须非空且不含空白。
      size: str("GEN_SIZE", "1024x1024"),
      // 出图格式：默认 jpeg，归一为小写后进 config（config-validate.ts 的白名单只留 png/jpeg，
      // 且 MIME 查表依赖小写）。webp 因本部署 edits 不支持被拒。
      outputFormat: str("GEN_OUTPUT_FORMAT", "jpeg").toLowerCase(),
      // 输出质量（JPEG 的 quality），默认 85；PNG 会忽略该字段，留空即等于默认值。
      outputCompression: str("GEN_OUTPUT_COMPRESSION", "85"),
      // 单次生图请求超时（毫秒）；只包 fetch，不包排队等待。
      timeoutMs: num("GEN_TIMEOUT_MS", 120000),
      // 单张出图字节上限，超出判失败。
      maxBytes: num("GEN_MAX_BYTES", 8 * 1024 * 1024),
      // 风格库目录（每风格一份说明文本）。
      styleDir: str("GEN_STYLE_DIR", "data/image-styles"),
      // 用户没有明确指定风格时提示模型使用的默认风格名（不强制 style 必填，但必须在风格目录里）。
      defaultStyle: str("GEN_DEFAULT_STYLE"),
      // 出图进度单条通知的截断上限（字符）。
      noteMaxChars: num("GEN_NOTE_MAX_CHARS", 200),
      // 在途任务总上限（已 reserve 未完成，含正在画的），满了直接报队列已满。
      queueMax: num("GEN_QUEUE_MAX", 3),
      // 同时并行的生图任务数（含导演阶段）；默认 1 = 与旧的串行行为一致。热生效，
      // 缩小只影响新派发、不打断在途。必须 ≤ GEN_QUEUE_MAX（否则并发永远填不满）。
      concurrency: num("GEN_CONCURRENCY", 1),
      // 生图开始时先发的一条提示文本；留空则不发。
      notice: str("GEN_NOTICE_TEXT"),
      // 出图后发送图片失败的兜底文本。
      sendFailText: str("GEN_SEND_FAIL_TEXT", "图片发送失败"),
      // 给模型的生图工具说明；留空用内置默认。
      prompt: str("GEN_PROMPT", DEFAULT_GEN_PROMPT),
      // 导演 LLM：把中文画面描述与风格合并改写成英文提示词。端点/模型/密钥全部随
      // LLM_PROVIDER 走（与回复模型同一个后端），此处只留导演特有的输出参数与提示词。
      director: {
        timeoutMs: num("GEN_DIRECTOR_TIMEOUT_MS", 60000),
        maxTokens: num("GEN_DIRECTOR_MAX_TOKENS", 1024),
        prompt: str("GEN_DIRECTOR_PROMPT", DEFAULT_DIRECTOR_PROMPT),
      },
    },
    // 今日女友（可选，独立旁路）：每天每人一次，用标签库采样 + 风格 + 标签/negative 交给导演改写后出图。
    // 只是配置容器；触发、配额、档案、接线在 src/today-girl/* 与 index.ts。校验见 config-validate.ts。
    todayGirl: {
      // 总开关；改后需重启（RESTART_ONLY_KEYS）。
      enabled: bool("TODAY_GIRL_ENABLED", false),
      // 生效群原始值（TODAY_GIRL_GROUPS）；空=交给 effectiveGroups 决定，不再直接回退 BOT_GROUPS。
      groups: todayGirlGroups,
      // 按群配额覆盖（TODAY_GIRL_<n>_GROUPS/QUOTA）；只覆盖配额，其它 TODAY_GIRL_* 仍全局；编号键热生效。
      quotaOverrides: todayGirlQuota.overrides,
      // 编号组硬错误文案（缺键/空值/全非法群号/同一群被两个编号组认领），由 validateConfig 处理。
      quotaProblems: todayGirlQuota.problems,
      // 实际生效群：TODAY_GIRL_GROUPS 非空则并上编号组群；为空且有编号组时只用编号组群
      // （**不回退 BOT_GROUPS**，空串+编号组的决策）；两者都没有才回退 BOT_GROUPS。
      effectiveGroups: todayGirlEffectiveGroups,
      // 切日点（Asia/Shanghai 的整点）：04:00 之前算前一天。改后需重启。
      dayStartHour: num("TODAY_GIRL_DAY_START_HOUR", 4),
      // 配额时段原始串（HH:MM-HH:MM:COUNT，逗号分隔）；config 层只原样带出，解析交给 parseQuota。
      quota: str("TODAY_GIRL_QUOTA"),
      // 风格名列表（逗号/空白）；空→GEN_DEFAULT_STYLE→风格库首项（运行期决定）。
      styles: list("TODAY_GIRL_STYLES"),
      // 配方列表；list() 对空串返回 []，故为空时回退 ["photo"]。
      recipes: (() => {
        const recipes = list("TODAY_GIRL_RECIPES");
        return recipes.length > 0 ? recipes : ["photo"];
      })(),
      // 配文；trim 空则只发图。支持 {name} 昵称变量（任意位置、多次出现）。
      text: str("TODAY_GIRL_TEXT", "{name}宝，今日份的女友，只此一日～"),
      // 注入回复模型的画像截断上限（字符）。
      noteMaxChars: num("TODAY_GIRL_NOTE_MAX_CHARS", 300),
      // 档案目录（相对 cwd）；改后需重启。
      dir: str("TODAY_GIRL_DIR", "data/today-girl"),
      // 标签库目录（相对 cwd，启动期装载）；改后需重启。
      tagDir: str("TODAY_GIRL_TAG_DIR", "assets/today-girl-v8"),
      // 今日女友专用导演 system 提示词；留空用内置四段默认（director.ts 里回退常量）。
      directorPrompt: str("TODAY_GIRL_DIRECTOR_PROMPT"),
      // 给回复模型看的功能说明；留空用内置默认（配置了就在生效群里注入 system prompt）。
      prompt: str("TODAY_GIRL_PROMPT", DEFAULT_TODAY_GIRL_PROMPT),
    },
    // 长期记忆（按 QQ 号，群/私聊分开）。学习只发生在 bot 实际回复后，范围为该次回复的触发批。
    memory: {
      enabled: bool("MEMORY_ENABLED", true),
      file: str("MEMORY_FILE", "data/memory.json"),
      // 回复后等这么久再整理记忆，让一次对话尾巴上的连续回复合并为一次。
      learnDelayMs: num("MEMORY_LEARN_DELAY_MS", 10000),
      // 每人最多保留的记忆条数。
      maxFacts: num("MEMORY_MAX_FACTS", 20),
    },
    // 会话内存里的消息记录。
    history: {
      maxMessages: num("HISTORY_MAX_MESSAGES", 80),
      // 消息保留时长（毫秒）：超过即从历史里删除，0 表示不按时间裁剪。
      maxAgeMs: num("HISTORY_MAX_AGE_MS", 24 * 60 * 60 * 1000),
      // 给模型看的共享最近消息条数（所有人共用）；bot 自己的多行回复占多条记录，要留够才能看懂上下文。
      contextMessages: num("HISTORY_CONTEXT_MESSAGES", 40),
      // 本批每个发言群友各自额外保证纳入的最近消息条数（叠加在共享窗口之上，让刷屏者的内容更完整）。
      userContextMessages: num("HISTORY_USER_CONTEXT_MESSAGES", 20),
      // 给 decider 看的共享最近消息条数（所有人共用）；与模型窗口分开配置。
      deciderContextMessages: num("DECIDER_CONTEXT_MESSAGES", 40),
      // decider 窗口对本批每个发言群友各自额外保证纳入的最近消息条数；默认 0（与未拆分前一致）。
      deciderUserContextMessages: num("DECIDER_USER_CONTEXT_MESSAGES", 0),
    },
    // 回复发送方式（分条 / 合并转发）。
    reply: {
      // 回复超过这么多行（或这么多字）就改发一条合并转发，而不是连发多条刷屏。
      forwardParts: num("REPLY_FORWARD_PARTS", 5),
      forwardChars: num("REPLY_FORWARD_CHARS", 300),
      // 只是防止输出失控的安全上限；长度本身由提示词交给模型把握。
      maxChars: num("REPLY_MAX_CHARS", 1500),
      maxParts: num("REPLY_MAX_PARTS", 40),
      // 长任务（生图/opencode/send_client）执行期间，直接 @/回复/私聊发消息时即时回的固定文案；留空关闭。
      longTaskReplyText: str("LONG_TASK_REPLY_TEXT"),
    },
    // 群管理：decider 三问（撤回/禁言/回复），各自独立触发；某项提示词留空即不启用该项。
    moderation: {
      enabled: bool("MODERATION_ENABLED", false),
      groups: idSet("MODERATION_GROUPS"),
      // 群管理命中后是否跳过同一批消息的 AI 回复阶段；默认开启。
      skipReply: bool("MODERATION_SKIP_REPLY", true),
      // 判断一条消息时附带多少条前置群消息当上下文。
      contextMessages: num("MODERATION_CONTEXT_MESSAGES", 5),
      // 回复：达到阈值就 @ 对方发固定文本。
      reply: {
        prompt: str("MODERATION_REPLY_PROMPT"),
        threshold: num("MODERATION_REPLY_THRESHOLD", 0.8),
        text: str("MODERATION_REPLY_TEXT"),
      },
      // 撤回：先删消息，再 @ 对方发固定文本（撤回失败则不谎报，不发文本）。
      recall: {
        prompt: str("MODERATION_RECALL_PROMPT"),
        threshold: num("MODERATION_RECALL_THRESHOLD", 0.85),
        text: str("MODERATION_RECALL_TEXT"),
      },
      // 禁言：先禁言 seconds 秒，再 @ 对方发固定文本。
      ban: {
        prompt: str("MODERATION_BAN_PROMPT"),
        threshold: num("MODERATION_BAN_THRESHOLD", 0.9),
        text: str("MODERATION_BAN_TEXT"),
        seconds: num("MODERATION_BAN_SECONDS", 600),
      },
    },
    // 回复模型的永久封禁工具：由模型调用，写入永久名单并私聊通知管理员。
    ban: {
      enabled: bool("BAN_ENABLED", false),
      groups: idSet("BAN_GROUPS"),
      prompt: str("BAN_PROMPT", DEFAULT_BAN_PROMPT),
      notifyContext: num("BAN_NOTIFY_CONTEXT", 5),
    },
    // 定时群发（多条）：每条自带 cron（时区固定 Asia/Shanghai），到点向指定群各发一条固定文本；
    // 受 /启动 /停止 电源开关约束。配置非法时报错（见 index.ts）。
    schedule: {
      enabled: bool("SCHEDULE_ENABLED", false),
      // 扫描 SCHEDULE_<n>_CRON / SCHEDULE_<n>_GROUPS / SCHEDULE_<n>_TEXT，按编号升序；允许跳号。
      jobs: scheduleJobs(),
    },
    // 入群欢迎：新成员入群时 @ 其发送一条固定文本（群范围独立于群管理）。
    // 独立旁路：不走 decider，也不写会话历史/长期记忆；受 /启动 /停止 约束。
    welcome: {
      enabled: bool("WELCOME_ENABLED", false),
      // 生效的群号，逗号分隔；与 MODERATION_GROUPS 无关。
      groups: idSet("WELCOME_GROUPS"),
      // 入群欢迎固定文本。
      text: str("WELCOME_TEXT"),
      // 欢迎图：文本发完后补发一张图，复用 GEN 的客户端 / 风格库 / 导演。
      // WELCOME_IMAGE_ENABLED 依赖 GEN_ENABLED（校验见 config-validate.ts），且自己的开关独立于 WELCOME_ENABLED。
      image: {
        enabled: bool("WELCOME_IMAGE_ENABLED", false),
        // 画面描述模板：{name} / {qq} / {group} 会被替换。
        prompt: str("WELCOME_IMAGE_PROMPT", DEFAULT_WELCOME_IMAGE_PROMPT),
        // 风格名；留空用 GEN_DEFAULT_STYLE，仍为空则取风格库第一个。
        style: str("WELCOME_IMAGE_STYLE"),
        // 新成员头像地址，{qq} 会被替换；必须含 {qq}，否则所有人同一张头像（校验拒绝）。
        avatarUrl: str("WELCOME_IMAGE_AVATAR_URL", "https://q1.qlogo.cn/g?b=qq&nk={qq}&s=640"),
        // 同群两次欢迎图的最小间隔（毫秒）；0 表示不限。防入群刷屏时并发打爆生图队列。
        minIntervalMs: num("WELCOME_IMAGE_MIN_INTERVAL_MS", 0),
        // 与欢迎图同一条消息发出的配文（原生 @ 新成员后跟这句）；不替换占位符，按配置热生效。
        // trim 后为空表示不配文（消息只剩 @ + 图，仍带 @）。
        text: str("WELCOME_IMAGE_TEXT", DEFAULT_WELCOME_IMAGE_TEXT),
      },
    },
    // 定时执行本地 shell 命令（多条）：每条自带 cron（时区固定 Asia/Shanghai），到点在本机执行，只写日志。
    // 独立旁路：不发消息、不进聊天历史/记忆，也不受 /启动 /停止 约束。配置非法时报错（见 config-validate.ts / index.ts）。
    exec: {
      enabled: bool("EXEC_ENABLED", false),
      // 扫描 EXEC_<n>_CRON / EXEC_<n>_SHELL，按编号升序；允许跳号。
      jobs: execJobs(),
      // 单条命令执行超时；超时终止子进程。
      timeoutMs: num("EXEC_TIMEOUT_MS", 60000),
      // 日志里每条命令 stdout/stderr 的截断上限（字符）。
      maxOutputChars: num("EXEC_MAX_OUTPUT_CHARS", 2000),
    },
  };
}

/** 全项目唯一的配置对象；`/重载` 时由 applyConfig 原地改写（身份不变）。 */
export const config = buildConfig();

// 媒体补全等待上限：识图超时必须小于它（config-validate 校验），runtime 与 /重载 共用。
export const MEDIA_WAIT_MS = 35000;

/** 整个配置对象的类型；需要传递配置引用时用它。 */
export type Config = typeof config;

/** agent-client 配置段的类型；供接线与测试按需引用。 */
export type AgentClientConfig = typeof config.agentClient;

/**
 * 把 next 深赋值到 target 里，保持 target 的对象身份（config 已被 20 个文件直接引用）。
 * 数组与 Set **整体替换**：它们会被构造器长期持有（如 opencode.args / exec.jobs），
 * 原地 splice / clear+add 会让那些持有者与 config 出现「半生效」的不一致。
 * Map 同 Set：forceReply.groups 会被 runtime 现读，原地合并会残留已删除的群。
 */
function deepAssign(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (Array.isArray(value) || value instanceof Set || value instanceof Map) {
      target[key] = value;
      continue;
    }
    if (
      value !== null &&
      typeof value === "object" &&
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current) &&
      !(current instanceof Set) &&
      !(current instanceof Map)
    ) {
      deepAssign(current as Record<string, unknown>, value as Record<string, unknown>);
      continue;
    }
    target[key] = value;
  }
}

/** 把新构建的配置原地写进 config（保持对象身份）。调用方负责先校验。 */
export function applyConfig(next: Config): void {
  deepAssign(config as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>);
}

/** 最近一次 buildConfig 的非法值说明与用到的键（重载时 usedKeys 用于算 unknown）。 */
export function configBuildMeta(): { issues: string[]; usedKeys: Set<string> } {
  return { issues: [...issues], usedKeys: new Set(usedKeys) };
}

/**
 * 返回 process.env 里遗留的旧后端环境变量键（`NAPCAT_` 前缀）。
 * 仅用于启动时的迁移防呆提示，读取/兼容逻辑一律不看旧键。
 */
export function legacyBackendEnvKeys(): string[] {
  return Object.keys(process.env).filter((key) => key.startsWith("NAPCAT_")).sort();
}
