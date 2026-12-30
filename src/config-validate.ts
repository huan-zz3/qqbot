/**
 * config-validate.ts —— 纯配置校验（启动与 `/重载` 共用）
 *
 * 只做「不碰文件系统、不 bind 端口、不构造 CronJob」的判定，返回错误文案数组；
 * 调用方决定是启动即退出还是整批拒绝重载。错误文案与 index.ts 里的原判定逐条保持一致。
 *
 * 留在 index.ts 的检查（依赖运行环境，不能在这里做）：
 * - OPENCODE 的 parseDirs / 目录非空；
 * - AGENT_CLIENT_FILE 的 statSync（是否存在/是文件）与端口 bind、客户端压缩包；
 * - SCHEDULE_<n>_CRON 的 CronJob 构造、EXEC_<n>_CRON 的 CronJob 构造；
 * - EXEC 任务数为 0 这类依赖 execJobs 结果形状的判断（也在 index.ts）。
 */
import { VOICE_EMOTIONS } from "./chat/voice.js";
import { PROVIDERS, reasoningLevelsFor, resolveLlm } from "./llm/providers.js";
import type { Config } from "./config.js";
import { parseQuota } from "./today-girl/quota.js";

/** 校验纯配置项，返回全部错误（空数组即通过）。 */
export function validateConfig(cfg: Config, mediaWaitMs: number): string[] {
  const errors: string[] = [];

  // 回复模型：provider 必须是已登记的，且当前 provider 的 key / 思考强度必须自洽。
  // resolveLlm 对未知 provider 会抛错，故先确认名字合法再解析。
  const known = Object.keys(PROVIDERS);
  const reasoning = cfg.llm.reasoning || "off";
  if (!known.includes(cfg.llm.provider)) {
    errors.push(`LLM_PROVIDER 只能是 ${known.join("/")}（当前 ${cfg.llm.provider}）`);
  } else {
    const spec = PROVIDERS[cfg.llm.provider]!;
    const resolved = resolveLlm(process.env);
    if (spec.requiresApiKey && resolved.apiKeys.length === 0) {
      errors.push(`LLM_PROVIDER=${cfg.llm.provider} 但缺少 ${spec.apiKeyEnv}`);
    }
    const allowed = reasoningLevelsFor(cfg.llm.provider);
    if (!(allowed as readonly string[]).includes(reasoning)) {
      errors.push(`LLM_REASONING 在 ${cfg.llm.provider} 下只能是 ${allowed.join("/")}（当前 ${reasoning}）`);
    }
  }
  if (!(cfg.llm.timeoutMs > 0)) errors.push(`LLM_TIMEOUT_MS 必须为正数（当前 ${cfg.llm.timeoutMs}）`);
  if (!(cfg.llm.maxTokens > 0)) errors.push(`LLM_MAX_TOKENS 必须为正数（当前 ${cfg.llm.maxTokens}）`);

  // 图像识别：只要开启任一识图功能（图片 / 表情包识别），就必须配好独立的识图后端，绝不静默失效。
  const visionNeeded = cfg.images.enabled || (cfg.stickers.enabled && cfg.stickers.recognize);
  if (visionNeeded) {
    if (!cfg.vision.apiKey) {
      errors.push(
        "IMAGES_ENABLED、或 STICKERS_ENABLED 且 STICKERS_RECOGNIZE_ENABLED 已开启，但缺少 VISION_API_KEY",
      );
    }
    if (!["low", "high", "auto"].includes(cfg.vision.detail)) {
      errors.push(`VISION_DETAIL 只能是 low/high/auto（当前 ${cfg.vision.detail}）`);
    }
    if (!(cfg.vision.timeoutMs > 0) || !(cfg.vision.maxTokens > 0)) {
      errors.push(
        `VISION_TIMEOUT_MS 与 VISION_MAX_TOKENS 必须为正数（当前 ${cfg.vision.timeoutMs} / ${cfg.vision.maxTokens}）`,
      );
    }
    // 识图超时必须小于媒体补全等待上限，否则批次会先因等待上限到点而放弃识图。
    if (cfg.vision.timeoutMs >= mediaWaitMs) {
      errors.push(
        `VISION_TIMEOUT_MS（当前 ${cfg.vision.timeoutMs}）必须小于媒体补全等待上限 ${mediaWaitMs}，否则识图会被提前截断`,
      );
    }
  }

  // 文生图：启用时必填项与形状必须自洽（尺寸/格式/压缩级别都进请求体，配错会在每次出图时才炸）。
  // 格式白名单与压缩区间必须在这里校验：后端 clamp 会静默改变语义（配了 150 悄悄按 100 跑）；
  // JPEG 在 quality>90 时采样行为会变化（不是单纯更清晰）；png 下压缩参数完全无效，
  // webp 在本部署的 /images/edits 不被支持，带参考图的请求必然 400，故整体拒绝。
  // GEN_API_KEY 允许为空（有的端点免鉴权）。
  if (cfg.gen.enabled) {
    if (!cfg.gen.apiBaseUrl) errors.push("GEN_ENABLED=true 但缺少 GEN_API_BASE_URL");
    // 尺寸与格式进入请求体，含空白必被服务端拒绝。
    if (!cfg.gen.size || /\s/.test(cfg.gen.size)) {
      errors.push(`GEN_ENABLED=true 时 GEN_SIZE 必须非空且不含空白（当前 ${cfg.gen.size || "空"}）`);
    }
    if (!cfg.gen.outputFormat || /\s/.test(cfg.gen.outputFormat)) {
      errors.push(`GEN_ENABLED=true 时 GEN_OUTPUT_FORMAT 必须非空且不含空白（当前 ${cfg.gen.outputFormat || "空"}）`);
    } else if (cfg.gen.outputFormat === "webp") {
      errors.push(
        `GEN_OUTPUT_FORMAT=webp 已被禁用：本部署的 /images/edits 不支持 webp（带参考图的请求会 400），请改用 png 或 jpeg`,
      );
    } else if (!["png", "jpeg"].includes(cfg.gen.outputFormat)) {
      errors.push(`GEN_OUTPUT_FORMAT 必须是 png/jpeg 之一（当前 ${cfg.gen.outputFormat}；webp 已禁用）`);
    }
    // 压缩级别会经 Number() 进请求体（"080"→80）：必须是 0–100 的整数。
    // 非数字会变成 NaN（JSON 序列化成 null、multipart 变 "NaN"），小数或越界则只能靠后端
    // 静默 clamp——都在配置边界拒绝，运行期不再 clamp。
    if (!/^\d+$/.test(cfg.gen.outputCompression) || Number(cfg.gen.outputCompression) > 100) {
      errors.push(`GEN_OUTPUT_COMPRESSION 必须是 0–100 的整数（当前 ${cfg.gen.outputCompression || "空"}）`);
    }
    const positives: [string, number][] = [
      ["GEN_TIMEOUT_MS", cfg.gen.timeoutMs],
      ["GEN_MAX_BYTES", cfg.gen.maxBytes],
      ["GEN_NOTE_MAX_CHARS", cfg.gen.noteMaxChars],
      ["GEN_DIRECTOR_TIMEOUT_MS", cfg.gen.director.timeoutMs],
      ["GEN_DIRECTOR_MAX_TOKENS", cfg.gen.director.maxTokens],
    ];
    for (const [name, value] of positives) {
      if (!(value > 0)) errors.push(`${name} 必须为正数（当前 ${value}）`);
    }
    if (!Number.isInteger(cfg.gen.queueMax) || cfg.gen.queueMax < 1) {
      errors.push(`GEN_QUEUE_MAX 必须是正整数（当前 ${cfg.gen.queueMax}）`);
    }
    if (!Number.isInteger(cfg.gen.concurrency) || cfg.gen.concurrency < 1) {
      errors.push(`GEN_CONCURRENCY 必须是正整数（当前 ${cfg.gen.concurrency}）`);
    } else if (Number.isInteger(cfg.gen.queueMax) && cfg.gen.queueMax < cfg.gen.concurrency) {
      errors.push(
        `GEN_QUEUE_MAX（${cfg.gen.queueMax}）必须 ≥ GEN_CONCURRENCY（${cfg.gen.concurrency}），否则并发槽位永远填不满`,
      );
    }
  }

  // 今日女友：启用时形状必须自洽。风格库存在性 / 标签库装载都依赖文件系统，留在 index.ts 启动期；
  // 配额语法（含 TODAY_GIRL_<n>_QUOTA 覆盖）在这里校验。
  if (cfg.todayGirl.enabled) {
    // 编号组缺键/空值/全非法群号/重复认领的硬错误（来自 config.ts）。
    errors.push(...cfg.todayGirl.quotaProblems);
    if (!cfg.gen.enabled) {
      errors.push("TODAY_GIRL_ENABLED=true 但 GEN_ENABLED=false（今日女友复用生图后端）");
    }
    if (!cfg.todayGirl.quota) {
      errors.push("TODAY_GIRL_ENABLED=true 但缺少 TODAY_GIRL_QUOTA");
    }
    // 非空才解析，避免与「配额为空」重复报错；成功但无 count>0 同样拒绝。
    const checkQuota = (label: string, raw: string): void => {
      if (!raw) return;
      let slots: ReturnType<typeof parseQuota>;
      try {
        slots = parseQuota(raw);
      } catch (error) {
        errors.push(`${label} 解析失败：${(error as Error).message}`);
        return;
      }
      if (!slots.some((slot) => slot.count > 0)) {
        errors.push(`${label} 至少要有一个 count>0 的时段（当前 ${JSON.stringify(raw)}）`);
      }
    };
    checkQuota("TODAY_GIRL_QUOTA", cfg.todayGirl.quota);
    for (const [groupId, override] of cfg.todayGirl.quotaOverrides) {
      checkQuota(`TODAY_GIRL_${override.source.slice(1)}_QUOTA（群 ${groupId}）`, override.quota);
    }
    if (!Number.isInteger(cfg.todayGirl.dayStartHour) || cfg.todayGirl.dayStartHour < 0 || cfg.todayGirl.dayStartHour > 23) {
      errors.push(
        `TODAY_GIRL_DAY_START_HOUR 必须是 0–23 的整数（当前 ${cfg.todayGirl.dayStartHour}）`,
      );
    }
    if (!(cfg.todayGirl.noteMaxChars > 0)) {
      errors.push(`TODAY_GIRL_NOTE_MAX_CHARS 必须为正数（当前 ${cfg.todayGirl.noteMaxChars}）`);
    }
    if (!cfg.todayGirl.dir) errors.push("TODAY_GIRL_ENABLED=true 但 TODAY_GIRL_DIR 为空");
    if (!cfg.todayGirl.tagDir) errors.push("TODAY_GIRL_ENABLED=true 但 TODAY_GIRL_TAG_DIR 为空");
    const recipes = ["photo", "portrait", "fullbody", "scene"];
    const badRecipes = cfg.todayGirl.recipes.filter((item) => !recipes.includes(item));
    if (badRecipes.length > 0) {
      errors.push(
        `TODAY_GIRL_RECIPES 只能是 ${recipes.join("/")}（当前含非法值 ${badRecipes.join("、")}）`,
      );
    }
    // 生效群：由 config.ts 的 effectiveTodayGirlGroups 决定（空 TODAY_GIRL_GROUPS + 编号组不回退 BOT_GROUPS）。
    const groups = cfg.todayGirl.effectiveGroups;
    if (groups.size === 0) {
      errors.push(
        "TODAY_GIRL_ENABLED=true 但未配置任何生效群（TODAY_GIRL_GROUPS 与编号组都为空且 BOT_GROUPS 也为空）",
      );
    }
    for (const id of groups) {
      if (cfg.bot.groups.has(id)) continue;
      const override = cfg.todayGirl.quotaOverrides.get(id);
      const source = override ? `TODAY_GIRL_${override.source.slice(1)}_GROUPS` : "TODAY_GIRL_GROUPS";
      errors.push(`${source} 的群 ${id} 不在 BOT_GROUPS 内`);
    }
  }

  // 语音合成：启用时必须配好 MiniMax 参数，否则会表现为「该发语音却发了文字」。
  if (cfg.voice.enabled) {
    if (!cfg.voice.apiKey) errors.push("VOICE_ENABLED 已开启，但缺少 VOICE_API_KEY");
    if (!cfg.voice.voiceId) errors.push("VOICE_ENABLED 已开启，但缺少 VOICE_VOICE_ID");
    if (!(cfg.voice.speed >= 0.5 && cfg.voice.speed <= 2)) {
      errors.push(`VOICE_SPEED 必须在 [0.5, 2] 之间（当前 ${cfg.voice.speed}）`);
    }
    if (!(cfg.voice.vol > 0 && cfg.voice.vol <= 10)) {
      errors.push(`VOICE_VOL 必须在 (0, 10] 之间（当前 ${cfg.voice.vol}）`);
    }
    if (!(cfg.voice.pitch >= -12 && cfg.voice.pitch <= 12)) {
      errors.push(`VOICE_PITCH 必须在 [-12, 12] 之间（当前 ${cfg.voice.pitch}）`);
    }
    if (!Number.isInteger(cfg.voice.pitch)) {
      errors.push(`VOICE_PITCH 必须是整数（当前 ${cfg.voice.pitch}）`);
    }
    try {
      new URL(cfg.voice.apiUrl);
    } catch {
      errors.push(`VOICE_API_URL 不是合法的 URL（当前 ${cfg.voice.apiUrl}）`);
    }
    if (!(cfg.voice.maxSeconds > 0) || !(cfg.voice.timeoutMs > 0)) {
      errors.push(
        `VOICE_MAX_SECONDS 与 VOICE_TIMEOUT_MS 必须为正数（当前 ${cfg.voice.maxSeconds} / ${cfg.voice.timeoutMs}）`,
      );
    }
    // 空值表示不指定情绪（由 MiniMax 自动匹配）；写了就必须是已知情绪，否则请求会被服务端拒绝。
    if (cfg.voice.emotion && !(VOICE_EMOTIONS as readonly string[]).includes(cfg.voice.emotion)) {
      errors.push(`VOICE_EMOTION 只能是 ${VOICE_EMOTIONS.join("/")} 之一或留空（当前 ${cfg.voice.emotion}）`);
    }
  }

  // decider 可用时，should_reply 的正文 / true / false 完全取自 GATE_REPLY_*，缺任一都不行：
  // 代码没有内置文案，空值会让判定失去依据且不会自愈。
  const deciderAvailable =
    cfg.decider.enabled && Boolean(cfg.decider.apiUrl) && cfg.decider.apiKeys.length > 0 && Boolean(cfg.decider.model);
  if (deciderAvailable) {
    const missingReplyPrompts = [
      !cfg.gate.replyPrompt.question && "GATE_REPLY_QUESTION_PROMPT",
      !cfg.gate.replyPrompt.true && "GATE_REPLY_TRUE_PROMPT",
      !cfg.gate.replyPrompt.false && "GATE_REPLY_FALSE_PROMPT",
    ]
      .filter(Boolean)
      .join("/");
    if (missingReplyPrompts) {
      errors.push(`decider 可用但未配置 ${missingReplyPrompts}：should_reply 文案无来源，拒绝启动`);
    }
  }

  // 只读 OpenCode：超时策略与并发上限必须自洽（目录解析留给 index.ts）。
  if (cfg.opencode.enabled) {
    if (cfg.opencode.idleTimeoutMs <= 0 || cfg.opencode.idleTimeoutMs >= cfg.opencode.timeoutMs) {
      errors.push(
        `OPENCODE_IDLE_TIMEOUT_MS 必须为正且小于 OPENCODE_TIMEOUT_MS（当前 ${cfg.opencode.idleTimeoutMs} / ${cfg.opencode.timeoutMs}）`,
      );
    }
    if (cfg.opencode.retryMax < 1) {
      errors.push(`OPENCODE_RETRY_MAX 必须为正（当前 ${cfg.opencode.retryMax}）`);
    }
    // 全局并发上限必须是正整数（会话内串行不受它影响），否则调度器无法工作。
    if (!Number.isInteger(cfg.opencode.maxConcurrency) || cfg.opencode.maxConcurrency < 1) {
      errors.push(`OPENCODE_MAX_CONCURRENCY 必须为正整数（当前 ${cfg.opencode.maxConcurrency}）`);
    }
  }

  // 远程 Agent 客户端：端口、PSK 形状、超时预算与 endpoint 形状都必须自洽。
  // 客户端压缩包是否存在/是文件（statSync）留在 index.ts。
  if (cfg.agentClient.enabled) {
    const ports: [string, number][] = [
      ["AGENT_CLIENT_PORT", cfg.agentClient.port],
      ["AGENT_CLIENT_MCP_PORT", cfg.agentClient.mcpPort],
      ["AGENT_CLIENT_FILE_PORT", cfg.agentClient.filePort],
    ];
    for (const [name, value] of ports) {
      if (!Number.isInteger(value) || value < 1 || value > 65535) {
        errors.push(`${name} 必须是 1..65535 的整数（当前 ${value}）`);
      }
    }
    if (new Set(ports.map(([, value]) => value)).size !== ports.length) {
      errors.push(
        `AGENT_CLIENT_PORT / AGENT_CLIENT_MCP_PORT / AGENT_CLIENT_FILE_PORT 不能相同（当前 ${ports
          .map(([, value]) => value)
          .join(" / ")}）`,
      );
    }
    if (!/^[0-9a-fA-F]{64}$/.test(cfg.agentClient.psk)) {
      errors.push("AGENT_CLIENT_PSK 必须是 64 个 hex 字符（32 字节）");
    }
    const positives: [string, number][] = [
      ["AGENT_CLIENT_CODE_GRACE_MS", cfg.agentClient.graceMs],
      ["AGENT_CLIENT_MAX_CLIENTS", cfg.agentClient.maxClients],
      ["AGENT_CLIENT_CALL_TIMEOUT_MS", cfg.agentClient.callTimeoutMs],
      ["AGENT_CLIENT_PSH_TIMEOUT_MS", cfg.agentClient.pshTimeoutMs],
      ["AGENT_CLIENT_MAX_OUTPUT_CHARS", cfg.agentClient.maxOutputChars],
    ];
    for (const [name, value] of positives) {
      if (!Number.isInteger(value) || value <= 0) {
        errors.push(`${name} 必须是正整数（当前 ${value}）`);
      }
    }
    // 服务端调用超时必须大于客户端 psh 超时，否则服务端先放弃、客户端还在跑那条命令。
    if (cfg.agentClient.pshTimeoutMs >= cfg.agentClient.callTimeoutMs) {
      errors.push(
        `AGENT_CLIENT_PSH_TIMEOUT_MS（当前 ${cfg.agentClient.pshTimeoutMs}）必须小于 AGENT_CLIENT_CALL_TIMEOUT_MS（当前 ${cfg.agentClient.callTimeoutMs}）`,
      );
    }
    if (!cfg.agentClient.file) {
      errors.push("AGENT_CLIENT_ENABLED=true 但 AGENT_CLIENT_FILE 为空（客户端压缩包路径）");
    }
    const endpoint = /^tcp:\/\/([^\s/:]+):(\d+)$/.exec(cfg.agentClient.endpoint);
    if (!endpoint) {
      errors.push(`AGENT_CLIENT_ENDPOINT 必须形如 tcp://host:port（当前 ${cfg.agentClient.endpoint || "空"}）`);
    } else {
      const endpointPort = Number(endpoint[2]);
      if (!Number.isInteger(endpointPort) || endpointPort < 1 || endpointPort > 65535) {
        errors.push(`AGENT_CLIENT_ENDPOINT 的端口必须是 1..65535（当前 ${String(endpoint[2])}）`);
      }
    }
  }

  // 压缩包物料化：启用且配了物料化时，各上限必须为正、目录非空。
  if (cfg.files.enabled && cfg.files.materialize) {
    if (!cfg.files.dir) errors.push("FILES_MATERIALIZE=true 但 FILES_DIR 为空");
    const settings: [string, number][] = [
      ["FILES_MAX_BYTES", cfg.files.maxBytes],
      ["FILES_MAX_FILES", cfg.files.maxFiles],
      ["FILES_EXTRACT_MAX_BYTES", cfg.files.extractMaxBytes],
      ["FILES_EXTRACT_MAX_ENTRIES", cfg.files.extractMaxEntries],
      ["FILES_EXTRACT_MAX_FILE_BYTES", cfg.files.extractMaxFileBytes],
      ["FILES_KEEP_MS", cfg.files.keepMs],
      ["FILES_STORE_MAX_BYTES", cfg.files.storeMaxBytes],
      ["FILES_SWEEP_MS", cfg.files.sweepMs],
      ["FILES_TIMEOUT_MS", cfg.files.timeoutMs],
    ];
    const invalid = settings.filter(([, value]) => !(value > 0));
    if (invalid.length > 0) {
      errors.push(`FILES_MATERIALIZE=true 但以下配置必须为正数：${invalid.map(([name]) => name).join("、")}`);
    }
  }

  // 表情包归档上限必须为正，否则归档裁剪逻辑会异常。
  if (cfg.stickers.enabled && !(cfg.stickers.archiveMax > 0)) {
    errors.push(`STICKERS_ARCHIVE_MAX 必须为正数（当前 ${cfg.stickers.archiveMax}）`);
  }

  // 累计强制回复：缺项或配错会让「开了却没生效」被无声忽略。
  if (cfg.gate.forceReply.enabled) {
    const groups = cfg.gate.forceReply.groups;
    if (groups.size === 0) {
      errors.push(
        "GATE_FORCE_REPLY_ENABLED=true 但未配置任何生效群（GATE_FORCE_REPLY_GROUPS 或 GATE_FORCE_REPLY_<n>_GROUPS）",
      );
    }
    let hasImage = false;
    for (const [id, group] of groups) {
      if (!Number.isInteger(group.messages) || group.messages <= 0) {
        errors.push(`强制回复组 ${group.source} 的群 ${id} 的触发条数必须是正整数（当前 ${group.messages}）`);
      }
      if (group.mode !== "text" && group.mode !== "image") {
        errors.push(`强制回复组 ${group.source} 的群 ${id} 的模式只能是 text/image（当前 ${group.mode}）`);
      }
      if (group.mode === "image") hasImage = true;
      // 生效群必须都在 BOT_GROUPS 内，否则机器人本就不参与该群，配了也不会生效。
      if (!cfg.bot.groups.has(id)) {
        errors.push(`强制回复组 ${group.source} 的群 ${id} 不在 BOT_GROUPS 内`);
      }
    }
    if (hasImage && !cfg.gen.enabled) {
      errors.push("强制回复配置含 image 组，但 GEN_ENABLED=false（强制轮不会挂生图工具，会每次静默）");
    }
  }

  // 入群欢迎图：依赖生图后端（GEN_ENABLED），头像地址必须带 {qq} 才能按人取图。
  if (cfg.welcome.image.enabled) {
    if (!cfg.welcome.enabled) errors.push("WELCOME_IMAGE_ENABLED=true 但 WELCOME_ENABLED=false");
    if (!cfg.gen.enabled) errors.push("WELCOME_IMAGE_ENABLED=true 但 GEN_ENABLED=false（欢迎图复用生图后端）");
    if (!cfg.welcome.image.avatarUrl.includes("{qq}")) {
      errors.push(`WELCOME_IMAGE_AVATAR_URL 必须包含 {qq}，否则所有人共用同一张头像（当前 ${cfg.welcome.image.avatarUrl}）`);
    }
    if (!Number.isFinite(cfg.welcome.image.minIntervalMs) || cfg.welcome.image.minIntervalMs < 0) {
      errors.push(`WELCOME_IMAGE_MIN_INTERVAL_MS 必须是 >= 0 的有限数（当前 ${cfg.welcome.image.minIntervalMs}）`);
    }
  }

  // 发送节流：基础间隔与随机抖动上界都必须非负（负数会让等待时间倒挂）。
  if (!(cfg.onebot.sendIntervalMs >= 0)) errors.push(`ONEBOT_SEND_INTERVAL_MS 不能为负数（当前 ${cfg.onebot.sendIntervalMs}）`);
  if (!(cfg.onebot.sendJitterMs >= 0)) errors.push(`ONEBOT_SEND_JITTER_MS 不能为负数（当前 ${cfg.onebot.sendJitterMs}）`);

  // 离线告警：只在启用时校验。topic/token 是秘密，校验失败只描述错误、绝不回显值
  // （本仓库会把这些文案打进日志与 /重载 回复）。url 不是秘密，可以回显。
  if (cfg.alert.enabled) {
    let parsedUrl: URL | undefined;
    try {
      parsedUrl = new URL(cfg.alert.ntfyUrl);
    } catch {
      parsedUrl = undefined;
    }
    if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
      errors.push(`ALERT_NTFY_URL 必须是 http(s) URL（当前 ${cfg.alert.ntfyUrl}）`);
    }
    if (!cfg.alert.ntfyTopic) {
      errors.push("ALERT_ENABLED=true 但缺少 ALERT_NTFY_TOPIC（ntfy 主题名即密码，不能留空）");
    }
    // 0 = 只在断开与恢复各一条；其他值必须 >= 1 分钟，否则持续离线会变成每秒一条推送 + 一行失败日志。
    if (cfg.alert.repeatMs !== 0 && !(cfg.alert.repeatMs >= 60000)) {
      errors.push(
        `ALERT_REPEAT_MS 必须为 0（只在断开与恢复各发一条）或至少 60000（1 分钟）（当前 ${cfg.alert.repeatMs}）`,
      );
    }
    const positives: [string, number][] = [["ALERT_TIMEOUT_MS", cfg.alert.timeoutMs]];
    for (const [name, value] of positives) {
      if (!(value > 0)) errors.push(`${name} 必须为正数（当前 ${value}）`);
    }
  }

  // 资讯日报 / Mod 追踪：启用时校验上游地址、源 ID、目标群与时限参数。
  // NEWS_API_URL 不是秘密，可回显；规则见 docs/news-report-plan.md 第 7 节。
  if (cfg.news.enabled) {
    let parsedUrl: URL | undefined;
    try {
      parsedUrl = new URL(cfg.news.apiUrl);
    } catch {
      parsedUrl = undefined;
    }
    if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
      errors.push(`NEWS_API_URL 必须是 http(s) URL（当前 ${cfg.news.apiUrl || "空"}）`);
    }
    for (const [name, value] of [
      ["NEWS_SOURCE_TRENDING", cfg.news.sourceTrending],
      ["NEWS_SOURCE_UPDATES", cfg.news.sourceUpdates],
      ["NEWS_SOURCE_CN_UPDATES", cfg.news.sourceCnUpdates],
      ["NEWS_SOURCE_TRACK", cfg.news.sourceTrack],
    ] as const) {
      if (!value) errors.push(`${name} 不能为空（NEWS_ENABLED=true）`);
    }
    if (cfg.news.reportGroups.size === 0 && cfg.news.trackGroups.size === 0) {
      errors.push("NEWS_ENABLED=true 但 NEWS_REPORT_GROUPS 与 NEWS_TRACK_GROUPS 都为空（启用后不会做任何事）");
    }
    if (cfg.news.reportGroups.size > 0) {
      if (cfg.news.reportTimes.length === 0) {
        errors.push("NEWS_REPORT_GROUPS 非空，但 NEWS_REPORT_TIMES 为空（至少需要一个 HH:MM）");
      }
      const badTimes = cfg.news.reportTimes.filter((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time));
      if (badTimes.length > 0) {
        errors.push(`NEWS_REPORT_TIMES 含非法时间（须为 HH:MM）：${badTimes.join("、")}`);
      }
      if (!Number.isInteger(cfg.news.reportTop) || cfg.news.reportTop <= 0) {
        errors.push(`NEWS_REPORT_TOP 必须是正整数（当前 ${cfg.news.reportTop}）`);
      }
    }
    if (cfg.news.trackGroups.size > 0) {
      if (!Number.isInteger(cfg.news.trackIntervalMinutes) || cfg.news.trackIntervalMinutes <= 0) {
        errors.push(`NEWS_TRACK_INTERVAL_MINUTES 必须是正整数（当前 ${cfg.news.trackIntervalMinutes}）`);
      }
    }
    const newsPositives: [string, number][] = [
      ["NEWS_TIMEOUT_MS", cfg.news.timeoutMs],
      ["NEWS_LLM_TIMEOUT_MS", cfg.news.llmTimeoutMs],
    ];
    for (const [name, value] of newsPositives) {
      if (!(value > 0)) errors.push(`${name} 必须为正数（当前 ${value}）`);
    }
  }

  // 会话历史：maxAgeMs 0 表示关闭按时间裁剪；上下文窗口不能超过保留环（否则会被静默裁掉）。
  // maxMessages 必须 >= 1：runtime 判断「最后一条非 shadow 记录」依赖 recent(maxMessages) 覆盖全部保留记录。
  if (!Number.isInteger(cfg.history.maxMessages) || cfg.history.maxMessages < 1) {
    errors.push(
      `HISTORY_MAX_MESSAGES 必须为正整数（当前 ${cfg.history.maxMessages}）：0 或负数会让「最后一条非 shadow 记录」的判定失去意义`,
    );
  }
  if (cfg.history.maxAgeMs < 0) {
    errors.push(`HISTORY_MAX_AGE_MS 必须 >= 0（0 表示关闭按时间裁剪），当前为 ${cfg.history.maxAgeMs}`);
  }
  const historyWindows: [string, number][] = [
    ["HISTORY_CONTEXT_MESSAGES", cfg.history.contextMessages],
    ["DECIDER_CONTEXT_MESSAGES", cfg.history.deciderContextMessages],
    ["DECIDER_USER_CONTEXT_MESSAGES", cfg.history.deciderUserContextMessages],
    ["HISTORY_USER_CONTEXT_MESSAGES", cfg.history.userContextMessages],
  ];
  const overHistory = historyWindows.filter(([, size]) => size > cfg.history.maxMessages);
  if (overHistory.length > 0) {
    errors.push(
      `以下上下文窗口超过 HISTORY_MAX_MESSAGES=${cfg.history.maxMessages}，会被静默裁剪：${overHistory
        .map(([name, size]) => `${name}=${size}`)
        .join("、")}`,
    );
  }

  // 模型封禁工具：启用时必须通知得到人、上下文条数合法、白名单群都在 BOT_GROUPS 内。
  if (cfg.ban.enabled) {
    if (cfg.bot.adminUsers.size === 0) {
      errors.push("BAN_ENABLED=true 但 BOT_ADMIN_USERS 为空（封禁通知没有接收者）");
    }
    if (!Number.isInteger(cfg.ban.notifyContext) || cfg.ban.notifyContext < 0) {
      errors.push(`BAN_NOTIFY_CONTEXT 必须是 ≥0 的整数（当前 ${cfg.ban.notifyContext}）`);
    }
    for (const groupId of cfg.ban.groups) {
      if (!cfg.bot.groups.has(groupId)) {
        errors.push(`BAN_GROUPS 里的群 ${groupId} 不在 BOT_GROUPS 内`);
      }
    }
  }

  // 封禁判定早于管理员判定：误封管理员等于把唯一的管理入口锁死（只能手改 .env 才能救）。
  const lockedOut = [...cfg.bot.bannedUsers].filter((id) => cfg.bot.adminUsers.has(id));
  if (lockedOut.length > 0) {
    errors.push(
      `BOT_BANNED_USERS 与 BOT_ADMIN_USERS 有交集：${lockedOut.join(",")}（封禁判定早于管理员判定，会把自己锁在外面）`,
    );
  }

  return errors;
}
