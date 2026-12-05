/**
 * config-reload.ts —— 管理员 `/重载`：重新读 `.env`、重建配置、校验并原地生效
 *
 * 流程（全程同步：Node 单线程天然串行，不要改成 await 读写）：
 *   读 `.env` → 记快照 → 写 process.env → buildConfig() → validateConfig()
 *   → 成功则 applyConfig() + commitInjected()；任一失败整批回滚 process.env，config 保持旧值。
 *
 * `.env` 不存在/读不到时直接拒绝：绝不能把「读失败」当成空文件，否则会把已注入的键全删掉。
 */
import { applyConfig, buildConfig, config, configBuildMeta, MEDIA_WAIT_MS, type Config } from "./config.js";
import { validateConfig } from "./config-validate.js";
import {
  ENV_PATH,
  applyToProcessEnv,
  commitInjected,
  envShadowsKey,
  injectedValues,
  parseEnvFile,
  restoreProcessEnv,
  snapshotKeys,
} from "./env-file.js";

/**
 * 启动时被注入构造器/连接里的变量：重载会写进 config，但真正生效需要重启进程。
 * 与 src/config.ts 对应；新增启动期注入的变量时同步这里（不在清单里的一律按热生效处理）。
 */
const RESTART_ONLY_KEYS = new Set<string>([
  "PROXY_URL",
  "ONEBOT_WS_URL",
  "ONEBOT_TOKEN",
  // 离线告警：总开关（watcher 实例启动期创建）；其余 ALERT_* 调用时现读，热生效。
  "ALERT_ENABLED",
  "BOT_STATE_FILE",
  "BOT_TEMP_BANS_FILE",
  "DECIDER_ENABLED",
  "DECIDER_API_URL",
  "DECIDER_API_KEY",
  "DECIDER_MODEL",
  "DECIDER_TIMEOUT_MS",
  "SEARCH_MCP_ENABLED",
  "SEARCH_MCP_URL",
  "SEARCH_MCP_TIMEOUT_MS",
  "SEARCH_MCP_RECONNECT_MIN_MS",
  "SEARCH_MCP_RECONNECT_MAX_MS",
  "OPENCODE_ENABLED",
  "OPENCODE_COMMAND",
  "OPENCODE_ARGS",
  "OPENCODE_MODEL",
  "OPENCODE_INPUT_PREFIX",
  "OPENCODE_INPUT_SUFFIX",
  "OPENCODE_TIMEOUT_MS",
  "OPENCODE_IDLE_TIMEOUT_MS",
  "OPENCODE_RETRY_MAX",
  "OPENCODE_MAX_OUTPUT_CHARS",
  "OPENCODE_MAX_CONCURRENCY",
  "OPENCODE_CWD",
  "OPENCODE_DIRS",
  "AGENT_CLIENT_ENABLED",
  "AGENT_CLIENT_HOST",
  "AGENT_CLIENT_PORT",
  "AGENT_CLIENT_MCP_PORT",
  "AGENT_CLIENT_PSK",
  "AGENT_CLIENT_CODE_GRACE_MS",
  "AGENT_CLIENT_MAX_CLIENTS",
  "AGENT_CLIENT_CALL_TIMEOUT_MS",
  "AGENT_CLIENT_PSH_TIMEOUT_MS",
  "AGENT_CLIENT_MAX_OUTPUT_CHARS",
  "AGENT_CLIENT_FILE",
  "AGENT_CLIENT_FILE_HOST",
  "AGENT_CLIENT_FILE_PORT",
  "AGENT_CLIENT_ENDPOINT",
  "STICKERS_ENABLED",
  "STICKERS_RECOGNIZE_ENABLED",
  "STICKERS_DIR",
  "STICKERS_MAX",
  "STICKERS_ARCHIVE_MAX",
  "FILES_ENABLED",
  "FILES_MATERIALIZE",
  "FILES_DIR",
  "FILES_MAX_BYTES",
  "FILES_TIMEOUT_MS",
  "FILES_EXTRACT_MAX_BYTES",
  "FILES_EXTRACT_MAX_ENTRIES",
  "FILES_EXTRACT_MAX_FILE_BYTES",
  "FILES_KEEP_MS",
  "FILES_STORE_MAX_BYTES",
  "FILES_SWEEP_MS",
  "IMAGES_ENABLED",
  // GEN_* 里只有这两项启动期固定：总开关（挂生图工具）与风格库目录（启动时注入
  // StyleBook.loadStyles，目录内容靠 mtime 懒重扫热生效、改路径本身必须重启）；
  // 其余键调用时现读，热生效。
  "GEN_ENABLED",
  "GEN_STYLE_DIR",
  // 今日女友：总开关（组件实例启动期创建）、切日点与两个目录（启动期注入/装载）改后需重启；
  // 其余 TODAY_GIRL_* 调用时现读，热生效。
  "TODAY_GIRL_ENABLED",
  "TODAY_GIRL_DAY_START_HOUR",
  "TODAY_GIRL_DIR",
  "TODAY_GIRL_TAG_DIR",
  // 强制回复 MODE 与欢迎图都依赖 GEN_ENABLED 这一启动项（生图工具是否挂载在启动期决定）：
  // 改了 GEN_ENABLED 不重启，模式/欢迎图就可能与生图后端不一致，故按启动项处理。
  "GATE_FORCE_REPLY_MODE",
  "WELCOME_IMAGE_ENABLED",
  "MEMORY_ENABLED",
  "MEMORY_FILE",
  "HISTORY_MAX_MESSAGES",
  "HISTORY_MAX_AGE_MS",
  "MODERATION_ENABLED",
  "MODERATION_SKIP_REPLY",
  "SCHEDULE_ENABLED",
  "SCHEDULE_CRON",
  "SCHEDULE_GROUPS",
  "SCHEDULE_TEXT",
  "WELCOME_ENABLED",
  "EXEC_ENABLED",
  "EXEC_TIMEOUT_MS",
  "EXEC_MAX_OUTPUT_CHARS",
  // 资讯日报 / Mod 追踪：总开关、日报触发时间与追踪间隔都在启动期创建（cron / interval），
  // 改后需重启；其余 NEWS_* 调用时现读，热生效。
  "NEWS_ENABLED",
  "NEWS_REPORT_TIMES",
  "NEWS_TRACK_INTERVAL_MINUTES",
]);

// 编号式任务变量同样在启动时注入构造器；强制回复编号组的 MODE 依赖 GEN_ENABLED，也按启动项处理。
const RESTART_ONLY_PATTERN = /^(?:EXEC_\d+_(?:CRON|SHELL)|GATE_FORCE_REPLY_\d+_MODE)$/;

/** 是否属于「改了要重启才完整生效」的变量。 */
export function isRestartOnly(key: string): boolean {
  return RESTART_ONLY_KEYS.has(key) || RESTART_ONLY_PATTERN.test(key);
}

/** 重载结果：供 `/重载` 的回复渲染。 */
export type ReloadResult = {
  path: string;
  changed: string[]; // 值真正变化的环境变量名
  restartOnly: string[]; // changed 中属于「需重启才完整生效」的
  shadowed: string[]; // .env 里写了、但被真 env 覆盖的键
  unknown: string[]; // .env 里写了、本进程未使用的键
  warnings: string[];
  persona: { on: boolean; chars: number }; // 人设文件是否重读、准则字符数
};

/** 重载失败：errors 为可逐条展示的原因，整批已回滚。 */
export class ConfigReloadError extends Error {
  constructor(readonly errors: string[]) {
    super(errors.join("；"));
    this.name = "ConfigReloadError";
  }
}

/**
 * 重新加载 `.env` 并原地更新 config。
 * 失败时 process.env 回滚到调用前，config 保持旧值（不抛非 ConfigReloadError 的错误）。
 */
export function reloadConfig(envPath: string = ENV_PATH): ReloadResult {
  const parsed = parseEnvFile(envPath);
  if (!parsed.exists) {
    // 读失败也走这里：此时 values 为空，绝不能当成「文件里没有键」去删注入值。
    throw new ConfigReloadError([`找不到 ${envPath}`, ...parsed.warnings]);
  }
  const values = parsed.values;
  // 旧注入键也要纳入：它们可能已被从 .env 删掉，需要从 process.env 撤掉。
  const keys = [...new Set([...Object.keys(values), ...Object.keys(injectedValues())])];
  const prev = snapshotKeys(keys);
  const prevRules = config.bot.personaRules;

  applyToProcessEnv(values);
  try {
    let candidate: Config;
    let meta: ReturnType<typeof configBuildMeta>;
    try {
      candidate = buildConfig();
      meta = configBuildMeta();
    } catch (error) {
      // 人设文件读不到等构建期错误，同样包成重载错误。
      throw new ConfigReloadError([(error as Error).message]);
    }
    const errors = [...meta.issues, ...validateConfig(candidate, MEDIA_WAIT_MS)];
    if (errors.length > 0) throw new ConfigReloadError(errors);
    applyConfig(candidate);
    commitInjected(values);

    // 只有真正的环境来源（非 baseline 遮蔽）且值变了的键才算 changed。
    // unknown（本进程未使用的键）单独列出，不算 changed——否则同一件事会两处都报。
    const unknown = Object.keys(values).filter((key) => !meta.usedKeys.has(key));
    const unknownSet = new Set(unknown);
    const changed = keys.filter(
      (key) => !unknownSet.has(key) && !envShadowsKey(key) && prev[key] !== values[key],
    );
    const shadowed = Object.keys(values).filter(envShadowsKey);
    const warnings = [...parsed.warnings];
    if (candidate.bot.personaFile && candidate.bot.personaRules !== prevRules) {
      warnings.push(`已重新读取人设文件 ${candidate.bot.personaFile}（${candidate.bot.personaRules.length} 字符）`);
    }

    return {
      path: envPath,
      changed,
      restartOnly: changed.filter(isRestartOnly),
      shadowed,
      unknown,
      warnings,
      persona: { on: candidate.bot.personaFile !== "", chars: candidate.bot.personaRules.length },
    };
  } catch (error) {
    // 整批拒绝：把 process.env 还原到调用前（undefined 用 delete，绝不写字符串 "undefined"）。
    restoreProcessEnv(prev);
    if (error instanceof ConfigReloadError) throw error;
    throw new ConfigReloadError([(error as Error).message]);
  }
}
