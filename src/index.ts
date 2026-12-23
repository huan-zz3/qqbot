/**
 * index.ts —— 进程入口：装配依赖、接线事件、处理退出
 *
 * 流程：校验必需配置（缺 DeepSeek key 直接退出）→ 按配置创建各组件（decider 判定、
 * MCP 搜索、只读 OpenCode、表情包、图片识图、记忆、电源开关）→ 建 WS 客户端，把消息事件
 * 分发给聊天运行时与群管理 → 注册 SIGINT/SIGTERM 优雅退出（先落盘再断开）。
 *
 * 组件按需创建：配置关闭或初始化失败时对应依赖为 undefined，各模块自行降级
 * （例如无 decider 时 gate 走兜底判定、搜索不可用时不给模型挂搜索工具）。
 */
import { statSync } from "node:fs";

import { ClientFileServer } from "./agent-client/file-server.js";
import { AgentClientServer } from "./agent-client/server.js";
import { pushNtfy } from "./alert/ntfy.js";
import { AlertWatcher } from "./alert/watch.js";
import { config, configBuildMeta, legacyBackendEnvKeys } from "./config.js";
import { validateConfig } from "./config-validate.js";
import { ChatRuntime, MEDIA_WAIT_MS } from "./chat/runtime.js";
import { initTempBans, isBanned, tempBans } from "./chat/bans.js";
import { extractRar } from "./chat/extract-rar.js";
import { extractZip } from "./chat/extract-zip.js";
import { FileStore, type CallAction } from "./chat/files.js";
import { ImageDescriber, describeImageWith } from "./chat/images.js";
import { Materials } from "./chat/materials.js";
import { MemoryStore } from "./chat/memory.js";
import { PowerSwitch } from "./chat/power.js";
import { StickerStore, describeSticker } from "./chat/stickers.js";
import { createDecider, type Decider } from "./decider/client.js";
import { errorText } from "./errors.js";
import { takeEnvWarnings } from "./env-file.js";
import { CronExecutor } from "./exec/cron-exec.js";
import { ImageGenClient } from "./gen/client.js";
import { loadStyles } from "./gen/styles.js";
import { loadTagLibrary } from "./gen/tags.js";
import { completeJson } from "./llm/chat.js";
import { warnIfNoImages } from "./llm/no-images.js";
import { deprecatedEnvWarnings, describeLlm, resolveLlm } from "./llm/providers.js";
import { VISION_MODEL, describeImage } from "./llm/vision.js";
import { logger } from "./logger.js";
import { ModerationHandoff } from "./moderation/handoff.js";
import { Moderation } from "./moderation/moderation.js";
import { NewsService } from "./news/service.js";
import { OneBotClient } from "./onebot/client.js";
import { isBotStatusEvent, isGroupIncreaseEvent, isHeartbeatEvent, isMessageEvent } from "./onebot/types.js";
import { OpenCodeAgent } from "./opencode/agent.js";
import { parseDirs, type DirEntry } from "./opencode/dirs.js";
import { installProxy } from "./proxy.js";
import { ScheduledMessenger } from "./schedule/scheduler.js";
import { McpSearch } from "./search/mcp-search.js";
import { openArchive } from "./today-girl/archive.js";
import { dayKey } from "./today-girl/day.js";
import { parseQuota } from "./today-girl/quota.js";
import { TodayGirl } from "./today-girl/today-girl.js";
import { Welcome } from "./welcome/welcome.js";

async function main(): Promise<void> {
  // 旧后端环境变量（NAPCAT_*）防呆：无 ONEBOT_WS_URL 时直接拒绝启动，避免静默连不上。
  const legacyBackend = legacyBackendEnvKeys();
  if (legacyBackend.length > 0) {
    if (!process.env.ONEBOT_WS_URL) {
      logger.error(
        `检测到旧后端环境变量（NAPCAT_*）：${legacyBackend.join(", ")}。请改用 ONEBOT_WS_URL / ONEBOT_TOKEN 等 ONEBOT_* 键后重启。`,
      );
      process.exit(1);
    }
    logger.warn(
      `检测到旧后端环境变量（NAPCAT_*）：${legacyBackend.join(", ")}，它们已被忽略；请迁移到 ONEBOT_* 键。`,
    );
  }

  // 最早安装代理：让后续所有 fetch（含 decider）都走 PROXY_URL；留空则直连。
  const proxyOn = installProxy(config.proxy.url);

  // .env 加载期的 warning，以及被静默回退成默认值的非法环境变量（/重载 会直接拒绝这类值）。
  for (const warning of takeEnvWarnings()) logger.warn(`[config] ${warning}`);
  const meta = configBuildMeta();
  if (meta.issues.length > 0) {
    logger.warn(`[config] 以下环境变量值非法（启动按默认值处理，/重载 会直接拒绝）：${meta.issues.join("；")}`);
  }

  // 已删除的旧环境变量：不生效，但必须如实告知，否则旧值被静默丢弃（例如 max_tokens 从 50000 掉回 800）。
  for (const message of deprecatedEnvWarnings(process.env)) logger.warn(`[config] ${message}`);

  // 图像识别是否启用：只用于启动日志；具体校验在 config-validate.ts。
  // 只要开启任一识图功能（图片 / 表情包识别），就必须配好独立的识图后端，绝不静默失效。
  const visionNeeded = config.images.enabled || (config.stickers.enabled && config.stickers.recognize);

  // 纯配置校验统一交给 config-validate.ts（启动与 /重载 共用同一套规则）。
  const configErrors = validateConfig(config, MEDIA_WAIT_MS);
  if (configErrors.length > 0) {
    for (const message of configErrors) logger.error(message);
    process.exit(1);
  }

  // 临时封禁落盘文件（独立于 config 的模块级状态，/重载 不会清空）。
  try {
    initTempBans(config.bot.tempBansFile);
  } catch (error) {
    logger.error(`[ban] ${(error as Error).message}`);
    process.exit(1);
  }

  // decider 是可选组件：显式开关关闭、或 apiUrl/apiKey/model 缺任一项，都为 undefined，后续 gate 走规则兜底路径。
  // 两种停用原因分别记日志，绝不静默停用。
  let decider: Decider | undefined;
  if (!config.decider.enabled) {
    logger.info("DECIDER_ENABLED=false：decider 已手动停用，走规则兜底（只在被 @ / 被回复 / GATE_DIRECT_USERS 命中时发言）");
  } else {
    const missingDecider = [
      !config.decider.apiUrl && "DECIDER_API_URL",
      config.decider.apiKeys.length === 0 && "DECIDER_API_KEY",
      !config.decider.model && "DECIDER_MODEL",
    ]
      .filter(Boolean)
      .join("/");
    if (missingDecider) {
      logger.warn(`未配置 ${missingDecider}：decider 不可用，走规则兜底（只在被 @ / 被回复 / GATE_DIRECT_USERS 命中时发言）`);
    } else {
      decider = createDecider();
    }
  }

  // 联网搜索：启动时连一次远程 MCP 服务器并拉取工具清单；失败只告警不阻止启动，搜索停用。
  let search: McpSearch | undefined;
  if (config.search.enabled) {
    search = new McpSearch({
      url: config.search.url,
      timeoutMs: config.search.timeoutMs,
      reconnectMinMs: config.search.reconnectMinMs,
      reconnectMaxMs: config.search.reconnectMaxMs,
    });
    await search.connect().catch((error: Error) => logger.warn(`联网搜索不可用：${error.message}`));
  }

  // 只读 OpenCode（ACP）：显式启用但目录配置不合法时直接退出，绝不静默不挂工具。
  let opencode: OpenCodeAgent | undefined;
  if (config.opencode.enabled) {
    let dirs: DirEntry[];
    try {
      dirs = parseDirs(config.opencode.cwd, config.opencode.dirsRaw);
    } catch (error) {
      logger.error(`OPENCODE_ENABLED=true 但目录配置不合法：${(error as Error).message}`);
      process.exit(1);
    }
    if (dirs.length === 0) {
      logger.error("OPENCODE_ENABLED=true 但未配置任何目录（OPENCODE_CWD / OPENCODE_DIRS 均为空）");
      process.exit(1);
    }
    opencode = new OpenCodeAgent({
      command: config.opencode.command,
      args: config.opencode.args,
      dirs,
      timeoutMs: config.opencode.timeoutMs,
      idleTimeoutMs: config.opencode.idleTimeoutMs,
      retryMax: config.opencode.retryMax,
      maxOutputChars: config.opencode.maxOutputChars,
      maxConcurrency: config.opencode.maxConcurrency,
      model: config.opencode.model,
      inputPrefix: config.opencode.inputPrefix,
      inputSuffix: config.opencode.inputSuffix,
    });
  }

  // 远程 Agent 客户端：配置形状由 config-validate.ts 统一校验；这里只确认客户端压缩包真实存在。
  let agentClient: AgentClientServer | undefined;
  let clientFiles: ClientFileServer | undefined;
  if (config.agentClient.enabled) {
    try {
      if (!statSync(config.agentClient.file).isFile()) {
        logger.error(`AGENT_CLIENT_FILE 不是文件：${config.agentClient.file}`);
        process.exit(1);
      }
    } catch (error) {
      logger.error(`AGENT_CLIENT_FILE 指向的客户端压缩包不存在：${config.agentClient.file}（${errorText(error)}）`);
      process.exit(1);
    }

    const server = new AgentClientServer({
      host: config.agentClient.host,
      port: config.agentClient.port,
      mcpPort: config.agentClient.mcpPort,
      psk: Buffer.from(config.agentClient.psk, "hex"),
      graceMs: config.agentClient.graceMs,
      maxClients: config.agentClient.maxClients,
      callTimeoutMs: config.agentClient.callTimeoutMs,
      pshTimeoutMs: config.agentClient.pshTimeoutMs,
      maxOutputChars: config.agentClient.maxOutputChars,
      fileHost: config.agentClient.fileHost,
      filePort: config.agentClient.filePort,
      file: config.agentClient.file,
    });
    try {
      await server.start();
    } catch (error) {
      logger.error(`agent-client 启动失败：${errorText(error)}`);
      process.exit(1);
    }
    agentClient = server;

    const files = new ClientFileServer({
      host: config.agentClient.fileHost,
      port: config.agentClient.filePort,
      file: config.agentClient.file,
    });
    try {
      await files.start();
    } catch (error) {
      logger.error(`agent-client 文件服务启动失败：${errorText(error)}`);
      process.exit(1);
    }
    clientFiles = files;
  }
  if (agentClient && !opencode) {
    logger.warn("agent-client 已启用但 opencode 未启用：客户端压缩包能发给群友，但模型没有 opencode 工具，配对码无处可用。");
  }

  // 表情包库：从磁盘加载已收藏的表情与描述（写描述用识图模型；识别开关关闭时只读，不写描述）。
  let stickers: StickerStore | undefined;
  if (config.stickers.enabled) {
    stickers = new StickerStore(
      config.stickers.dir,
      describeSticker(describeImage),
      config.stickers.max,
      config.stickers.archiveMax,
      config.stickers.recognize,
    );
    await stickers.load();
  }

  // 普通图片识图：描述只在内存缓存，不保存图片文件。
  const images = config.images.enabled ? new ImageDescriber(describeImageWith(describeImage)) : undefined;

  // 长期记忆：从 data/memory.json 加载；未启用时为 undefined，回复时不带记忆。
  let memory: MemoryStore | undefined;
  if (config.memory.enabled) {
    memory = new MemoryStore(config.memory.file, completeJson);
    await memory.load();
  }

  // 管理员 /启动、/停止 的开关，状态持久化在 state.json。
  const power = new PowerSwitch(config.bot.stateFile);
  await power.load();

  // 离线告警：后端不可用时推 ntfy。ALERT_ENABLED 是启动期开关（关闭时整条链不创建）。
  // 推送失败只记日志（watch.ts 内部处理），不影响 bot 运行。
  const alerts = config.alert.enabled
    ? new AlertWatcher((input) =>
        pushNtfy({
          url: config.alert.ntfyUrl,
          topic: config.alert.ntfyTopic,
          token: config.alert.ntfyToken || undefined,
          timeoutMs: config.alert.timeoutMs,
          ...input,
        }),
      )
    : undefined;

  // runtime/moderation 先声明再赋值：构造 client 时的事件回调闭包会引用它们。
  let runtime: ChatRuntime | undefined;
  let moderation: Moderation | undefined;
  // 入群欢迎同样先声明再赋值，供事件回调闭包引用。
  let welcome: Welcome | undefined;
  // 群管理命中后跳过 AI 回复的共享信号；未启用群管理、关了开关或没有 decider 时为 undefined。
  const handoff =
    decider && config.moderation.enabled && config.moderation.skipReply ? new ModerationHandoff() : undefined;
  const client = new OneBotClient(
    (event) => {
      // 心跳：只用于离线告警的 liveness（L2 登录态另见 notice/bot_status），不再往下分发。
      if (isHeartbeatEvent(event)) {
        alerts?.noteHeartbeat(event);
        return;
      }
      // 账号登录态：离线告警 L2 的权威信号（NotRainMeow 的 notice/bot_status）。
      if (isBotStatusEvent(event)) {
        alerts?.noteBotStatus(event.sub_type === "online");
        return;
      }
      // 消息事件进聊天与群管理流程；入群通知交给入群欢迎；其余事件（生命周期等）忽略。
      if (isMessageEvent(event)) {
        // 封禁早于管理员判定：被封禁者（管理员除外）的消息不进历史/decider/记忆/群管理。
        if (isBanned(event.user_id) && !config.bot.adminUsers.has(event.user_id)) {
          logger.debug(`[ban] 忽略封禁用户消息 ${event.user_id}（${event.message_type}）`);
          return;
        }
        // 同一条消息既进聊天流程也进群管理流程；群管理命中会通过 handoff 让聊天跳过该批回复。
        runtime?.handle(event);
        moderation?.handle(event);
        return;
      }
      if (isGroupIncreaseEvent(event)) {
        if (isBanned(event.user_id)) return;
        welcome?.handle(event);
      }
    },
    // 连接层状态：open → 恢复证据，close → 断开证据（主动关停时 client 不回调）。
    (state) => {
      if (state.state === "connected") alerts?.connected();
      else alerts?.disconnected();
    },
  );
  // 压缩包物料化：下载后端（FileStore）与解压驱动；FILES_ENABLED / FILES_MATERIALIZE 都开才创建。
  // 与 OPENCODE_ENABLED 解耦：即使没开 opencode，也按物料化开关独立决定是否下载解压。
  const callAction: CallAction = (action, params) => client.callAction(action, params);
  const downloader = config.files.enabled
    ? new FileStore(callAction, config.files.maxBytes, config.files.timeoutMs)
    : undefined;
  const materials =
    downloader && config.files.materialize
      ? new Materials(
          {
            dir: config.files.dir,
            maxBytes: config.files.maxBytes,
            limits: {
              maxBytes: config.files.extractMaxBytes,
              maxEntries: config.files.extractMaxEntries,
              maxFileBytes: config.files.extractMaxFileBytes,
            },
            keepMs: config.files.keepMs,
            storeMaxBytes: config.files.storeMaxBytes,
            sweepMs: config.files.sweepMs,
          },
          { download: (ref) => downloader.download(ref), drivers: { zip: extractZip, rar: extractRar } },
        )
      : undefined;
  materials?.start();
  // 文生图：启用时装载风格库并创建出图客户端，交给 runtime 在回复时挂 generate_image 工具；
  // 风格目录缺失/非法、或默认风格名不在目录里都直接退出，绝不静默不挂工具。
  let imageGen: { client: ImageGenClient; styles: ReturnType<typeof loadStyles> } | undefined;
  if (config.gen.enabled) {
    try {
      const styles = loadStyles(config.gen.styleDir);
      if (config.gen.defaultStyle && !styles.names().includes(config.gen.defaultStyle)) {
        logger.error(`GEN_DEFAULT_STYLE=${config.gen.defaultStyle} 不在风格目录里（可用：${styles.names().join("、")}）`);
        process.exit(1);
      }
      imageGen = { client: new ImageGenClient(), styles };
      logger.info(
        `gen=on(size=${config.gen.size}, styles=${styles.names().length}, director=${resolveLlm(process.env).model}, format=${config.gen.outputFormat}, compression=${config.gen.outputCompression}, concurrency=${config.gen.concurrency}, queueMax=${config.gen.queueMax})`,
      );
      // PNG 编码不读 output_compression：体积不会因该参数变小。
      if (config.gen.outputFormat === "png") {
        logger.warn(
          "GEN_OUTPUT_FORMAT=png：PNG 编码不受 output_compression 影响，出图体积不会变小；要压体积请设 GEN_OUTPUT_FORMAT=jpeg",
        );
      }
    } catch (error) {
      logger.error(`GEN_ENABLED=true 但风格目录不可用：${(error as Error).message}`);
      process.exit(1);
    }
  } else {
    logger.info("gen=off（GEN_ENABLED=false）");
  }
  // 生图已开但当前 provider 不收图：提醒一次（带参考图的请求会静默降级为中文直拼）。
  warnIfNoImages(resolveLlm(process.env), config.gen.enabled);
  // 今日女友：独立旁路。复用生图后端与风格库；启用时逐项校验，任一不满足即退出，
  // 绝不静默不触发（配额语法、风格名、配方、标签库都需要文件/目录存在才能确认）。
  let todayGirl: TodayGirl | undefined;
  let todayGirlLog = "off";
  if (config.todayGirl.enabled) {
    if (!imageGen) {
      logger.error("TODAY_GIRL_ENABLED=true 但生图后端未创建（GEN_ENABLED 应为 true）");
      process.exit(1);
    }
    let slots: ReturnType<typeof parseQuota>;
    try {
      slots = parseQuota(config.todayGirl.quota);
    } catch (error) {
      logger.error(`TODAY_GIRL_QUOTA 解析失败：${(error as Error).message}`);
      process.exit(1);
    }
    if (!slots.some((slot) => slot.count > 0)) {
      logger.error(`TODAY_GIRL_QUOTA 至少要有一个 count>0 的时段（当前 ${JSON.stringify(config.todayGirl.quota)}）`);
      process.exit(1);
    }
    // 编号组配额再解析一遍供逐群日志；validateConfig 已挡非法，这里兜底（不吞异常）。
    const overrideSlots = new Map<number, ReturnType<typeof parseQuota>>();
    for (const [groupId, override] of config.todayGirl.quotaOverrides) {
      try {
        overrideSlots.set(groupId, parseQuota(override.quota));
      } catch (error) {
        logger.error(`TODAY_GIRL_${override.source.slice(1)}_QUOTA 解析失败：${(error as Error).message}`);
        process.exit(1);
      }
    }
    const styleNames = imageGen.styles.names();
    const badStyles = config.todayGirl.styles.filter((name) => !styleNames.includes(name));
    if (badStyles.length > 0) {
      logger.error(
        `TODAY_GIRL_STYLES 含不在风格目录里的值：${badStyles.join("、")}（可用：${styleNames.join("、")}）`,
      );
      process.exit(1);
    }
    // 标签库只装载一次，配方校验复用它。
    let tags: ReturnType<typeof loadTagLibrary>;
    try {
      tags = loadTagLibrary(config.todayGirl.tagDir);
    } catch (error) {
      logger.error(`TODAY_GIRL_TAG_DIR=${config.todayGirl.tagDir} 标签库装载失败：${(error as Error).message}`);
      process.exit(1);
    }
    const recipes = tags.recipes();
    const badRecipes = config.todayGirl.recipes.filter((recipe) => !recipes.includes(recipe as (typeof recipes)[number]));
    if (badRecipes.length > 0) {
      logger.error(
        `TODAY_GIRL_RECIPES 含标签库里不存在的配方：${badRecipes.join("、")}（可用：${recipes.join("、")}）`,
      );
      process.exit(1);
    }
    const tgGroups = config.todayGirl.effectiveGroups;
    if (tgGroups.size === 0) {
      logger.error("TODAY_GIRL_ENABLED=true 但没有任何生效群（TODAY_GIRL_GROUPS 与编号组都为空且 BOT_GROUPS 也为空）");
      process.exit(1);
    }
    let archive: ReturnType<typeof openArchive>;
    try {
      archive = openArchive(config.todayGirl.dir, dayKey(Date.now(), config.todayGirl.dayStartHour));
    } catch (error) {
      // dayKey 对非法切日点抛 RangeError；config-validate 已挡，这里兜底。
      logger.error(`TODAY_GIRL_DAY_START_HOUR=${config.todayGirl.dayStartHour} 无法计算日切：${(error as Error).message}`);
      process.exit(1);
    }
    // 空 TODAY_GIRL_GROUPS + 有编号组：按需求不回退 BOT_GROUPS，明显标记一次。
    if (config.todayGirl.groups.size === 0 && config.todayGirl.quotaOverrides.size > 0) {
      logger.info("[config] 今日女友：TODAY_GIRL_GROUPS 为空且已配置编号组，不回退 BOT_GROUPS（仅启用编号组列出的群）");
    }
    todayGirl = new TodayGirl({ client, power, imageGen, tags, archive });
    // 风格数：TODAY_GIRL_STYLES 为空时运行期回退默认风格（GEN_DEFAULT_STYLE 或风格库首项），记 1。
    const styleCount = config.todayGirl.styles.length > 0 ? config.todayGirl.styles.length : 1;
    // 逐群标配额来源：群号升序，n时段 = 该群配额解析出的时段数。
    const groupLog = [...tgGroups]
      .sort((a, b) => a - b)
      .map((id) => {
        const override = config.todayGirl.quotaOverrides.get(id);
        const groupSlots = override ? (overrideSlots.get(id) ?? []) : slots;
        return `${id}@${groupSlots.length}时段(${override ? override.source : "默认"})`;
      })
      .join(",");
    todayGirlLog = `on(${tgGroups.size}群[${groupLog}], default_slots=${slots.length}, styles=${styleCount}, recipes=${recipes.join("/")}, tag_recipes=${recipes.length}, dir=${config.todayGirl.dir})`;
  }
  // 资讯日报与 Mod 追踪：独立旁路。校验已在 validateConfig 做，这里只按开关构造并启动定时器。
  let news: NewsService | undefined;
  if (config.news.enabled) {
    news = new NewsService({ client, power });
    news.start();
  }

  runtime = new ChatRuntime({
    client,
    decider,
    search,
    opencode,
    agentClient,
    stickers,
    images,
    materials,
    memory,
    power,
    handoff,
    imageGen,
    todayGirl,
    // 离线告警（管理员 /警报 手动测试推送）；ALERT_ENABLED=false 时 alerts 为 undefined。
    alert: alerts,
    // 资讯日报 / Mod 追踪（管理员 /日报 /更新 手动触发）；NEWS_ENABLED=false 时为 undefined。
    news,
  });
  // 旁路图（今日女友）发成功后写进会话历史，供后续 generate_image 当参考图。
  if (runtime) todayGirl?.setSink(runtime);
  // 群管理依赖 decider；启用了却没有 decider 时明确告警，而不是静默失效。
  if (config.moderation.enabled) {
    if (decider) moderation = new Moderation({ client, decider, power, handoff });
    else logger.warn("启用了群管理（MODERATION_ENABLED）但没有 decider，群管理不生效");
  }

  // 定时群发（多条）：每个 SCHEDULE_<n>_* 按各自 cron（固定 Asia/Shanghai）向指定群发固定文本；
  // 受 /启动 /停止 约束。启用时逐条校验，任务数为 0/缺项/cron 非法即报错退出，避免静默不发。
  let schedule: ScheduledMessenger | undefined;
  if (config.schedule.enabled) {
    if (config.schedule.jobs.length === 0) {
      logger.error("SCHEDULE_ENABLED=true 但未配置任何 SCHEDULE_<n>_CRON / SCHEDULE_<n>_GROUPS / SCHEDULE_<n>_TEXT");
      process.exit(1);
    }
    for (const job of config.schedule.jobs) {
      if (!job.cron) {
        logger.error(`SCHEDULE_ENABLED=true 但 SCHEDULE_${job.index}_CRON 为空`);
        process.exit(1);
      }
      if (job.groups.size === 0) {
        logger.error(`SCHEDULE_ENABLED=true 但 SCHEDULE_${job.index}_GROUPS 为空（或成员全部非法）`);
        process.exit(1);
      }
      if (!job.text) {
        logger.error(`SCHEDULE_ENABLED=true 但 SCHEDULE_${job.index}_TEXT 为空`);
        process.exit(1);
      }
    }
    try {
      schedule = new ScheduledMessenger({
        client,
        power,
        tasks: config.schedule.jobs.map((job) => ({
          index: job.index,
          cron: job.cron,
          groups: [...job.groups],
          text: job.text,
        })),
      });
    } catch (error) {
      // cron 表达式非法会在构造 CronJob 时抛出。
      logger.error(`定时群发配置非法：${(error as Error).message}`);
      process.exit(1);
    }
    schedule.start();
  }

  // 入群欢迎：独立旁路。启用时缺项即报错退出，避免「启用了却什么都不发」被无声忽略。
  if (config.welcome.enabled) {
    if (config.welcome.groups.size === 0) {
      logger.error("WELCOME_ENABLED=true 但 WELCOME_GROUPS 为空");
      process.exit(1);
    }
    if (!config.welcome.text) {
      logger.error("WELCOME_ENABLED=true 但 WELCOME_TEXT 为空");
      process.exit(1);
    }
    // 欢迎图依赖生图后端：validateConfig 已保证 GEN_ENABLED=true，这里再确认后端确实建好了。
    if (config.welcome.image.enabled) {
      if (!imageGen) {
        logger.error("WELCOME_IMAGE_ENABLED=true 但生图后端未创建（GEN_ENABLED 应为 true）");
        process.exit(1);
      }
      // 配置了风格就必须在风格库里，配错不静默换风格（运行期也会再拦一次）。
      const wanted = config.welcome.image.style;
      if (wanted && !imageGen.styles.names().includes(wanted)) {
        logger.error(`WELCOME_IMAGE_STYLE=${wanted} 不在风格目录里（可用：${imageGen.styles.names().join("、")}）`);
        process.exit(1);
      }
    }
    welcome = new Welcome({ client, power, imageGen, sink: runtime });
  }

  // 定时执行本地 shell 命令：启用时逐项校验，任务为空 / 成对变量缺一 / cron 非法即报错退出，避免静默不执行。
  let cronExec: CronExecutor | undefined;
  if (config.exec.enabled) {
    if (config.exec.jobs.length === 0) {
      logger.error("EXEC_ENABLED=true 但未配置任何 EXEC_<n>_CRON / EXEC_<n>_SHELL");
      process.exit(1);
    }
    for (const job of config.exec.jobs) {
      if (!job.cron) {
        logger.error(`EXEC_ENABLED=true 但 EXEC_${job.index}_CRON 为空`);
        process.exit(1);
      }
      if (!job.shell) {
        logger.error(`EXEC_ENABLED=true 但 EXEC_${job.index}_SHELL 为空`);
        process.exit(1);
      }
    }
    try {
      cronExec = new CronExecutor({
        jobs: config.exec.jobs,
        timeoutMs: config.exec.timeoutMs,
        maxOutputChars: config.exec.maxOutputChars,
      });
    } catch (error) {
      // cron 表达式非法会在构造时抛出（错误已点名 EXEC_<n>）。
      logger.error(`定时执行命令配置非法：${(error as Error).message}`);
      process.exit(1);
    }
    cronExec.start();
  }

  // 会话历史的时间上限：0 表示关闭；非数字直接退出（交给 num() 会静默回退成默认值）。
  const rawMaxAge = process.env.HISTORY_MAX_AGE_MS?.trim();
  if (rawMaxAge && !Number.isFinite(Number(rawMaxAge))) {
    logger.error(`HISTORY_MAX_AGE_MS 不是有效数字：${rawMaxAge}`);
    process.exit(1);
  }

  // 打印一次装配结果，方便从日志确认哪些能力处于开启状态。
  const groups = [...config.bot.groups].join(",") || "（无）";
  const privateUsers = [...config.bot.privateUsers].join(",") || "（无）";
  // 已配置的回复判定追加提示词（只列位名，不打印内容）。
  const replyPrompt =
    [
      config.gate.replyPrompt.question && "question",
      config.gate.replyPrompt.true && "true",
      config.gate.replyPrompt.false && "false",
    ]
      .filter(Boolean)
      .join(",") || "off";
  // opencode 自定义输入文本的配置状态（pre/suf/off；只报位不打印内容）。
  const opencodeInput =
    [config.opencode.inputPrefix && "pre", config.opencode.inputSuffix && "suf"].filter(Boolean).join("+") || "off";
  const voice = config.voice.enabled ? `on(${config.voice.model}/${config.voice.voiceId}/${config.voice.maxSeconds}s)` : "off";
  // 强制回复按群展示：群号@条数/模式(来源组)。
  const forceReply = config.gate.forceReply.enabled
    ? [...config.gate.forceReply.groups].map(([id, group]) => `${id}@${group.messages}/${group.mode}(${group.source})`).join(",")
    : "off";
  // 编号组覆盖默认组时逐条告警（配置仍生效，只是提醒哪份定义被覆盖）。
  for (const conflict of config.gate.forceReply.conflicts) logger.warn(`[config] 强制回复覆盖：${conflict}`);
  // 欢迎图状态：风格名或 default，附限流间隔。
  const welcomeImage = config.welcome.image.enabled
    ? `on(${config.welcome.image.style || "default"}, min=${config.welcome.image.minIntervalMs})`
    : "off";
  // 离线告警状态：只报 url 的 host 与重复间隔，绝不打印 topic / token（topic 即密码）。
  const alertHost = (() => {
    if (!config.alert.enabled) return "off";
    try {
      return new URL(config.alert.ntfyUrl).host;
    } catch {
      // 校验已挡非法 URL；这里只为不抛错，原样回显配置的地址。
      return config.alert.ntfyUrl;
    }
  })();
  const alert = config.alert.enabled
    ? `on(${alertHost}, repeat=${config.alert.repeatMs > 0 ? `${config.alert.repeatMs}ms` : "off"})`
    : "off";
  // 资讯日报状态：只报群数、触发时间与间隔，不打印提示词内容。
  const newsLog =
    config.news.enabled && news
      ? `on(报表群${config.news.reportGroups.size}/追踪群${config.news.trackGroups.size}, times=${config.news.reportTimes.join("/")}, track=${config.news.trackIntervalMinutes}min)`
      : "off";
  // 模型封禁工具状态：只报上下文条数与白名单群，不打印提示词内容。
  const banToolLog = config.ban.enabled
    ? `on(mc=${config.ban.notifyContext}${config.ban.groups.size > 0 ? `,groups=${[...config.ban.groups].join(",")}` : ""})`
    : "off";
  logger.info(
    `bot=${config.bot.name} persona_file=${config.bot.personaFile || "off"} persona_inline=${config.bot.personaIdentity ? "on" : "off"} persona_rules=${config.bot.personaRules.length} llm=${describeLlm(resolveLlm(process.env))} send_interval=${config.onebot.sendIntervalMs}+${config.onebot.sendJitterMs} prompt_dump=${config.debug.promptDumpDir || "off"} vision=${visionNeeded ? `${VISION_MODEL}/${config.vision.detail}/t${config.vision.timeoutMs}/mt${config.vision.maxTokens}/wait${MEDIA_WAIT_MS}` : "off"} voice=${voice} agent_client=${agentClient ? `on(${config.agentClient.host}:${config.agentClient.port}, mcp 127.0.0.1:${config.agentClient.mcpPort}, 文件 ${config.agentClient.fileHost}:${config.agentClient.filePort}, 宽限 ${Math.round(config.agentClient.graceMs / 1000)}s)` : "off"} proxy=${proxyOn ? config.proxy.url : "off"} decider=${decider ? `${config.decider.model}×${config.decider.apiKeys.length}` : "off"} search=${search?.usable() ? "on" : "off"} opencode=${opencode ? opencode.directories().map((dir) => `${dir.name}=${dir.path}`).join(",") : "off"} opencode_notice=${opencode && config.opencode.notice ? "on" : "off"} opencode_input=${opencode ? opencodeInput : "off"} opencode_concurrency=${opencode ? config.opencode.maxConcurrency : "off"} direct_users=${[...config.gate.directUsers].join(",") || "off"} reply_prompt=${replyPrompt} long_task_reply=${config.reply.longTaskReplyText ? "on" : "off"} force_reply=${forceReply} files=${materials ? `on(${config.files.dir},keep=${Math.round(config.files.keepMs / 3600000)}h)` : config.files.enabled ? "off(materialize)" : "off"} stickers=${stickers ? `${stickers.size}(archive=${stickers.archiveSize},recognize=${config.stickers.recognize ? "on" : "off"})` : "off"} memory=${memory ? memory.size : "off"} schedule=${schedule ? `${config.schedule.jobs.length}条` : "off"} exec=${cronExec ? `${config.exec.jobs.length}条` : "off"} welcome=${welcome ? [...config.welcome.groups].join(",") : "off"} welcome_image=${welcomeImage} today_girl=${todayGirlLog} ban_tool=${banToolLog} alert=${alert} news=${newsLog} history_max_age=${config.history.maxAgeMs > 0 ? `${config.history.maxAgeMs}ms` : "off"} groups=${groups} private=${privateUsers} admins=${[...config.bot.adminUsers].join(",") || "（无）"} banned=${[...config.bot.bannedUsers].join(",") || "off"} temp=${tempBans().length || "off"} power=${power.on ? "on" : "off"}`,
  );

  alerts?.start();
  client.connect();

  // 优雅退出：先把表情包与记忆落盘（失败也继续），再断开连接退出。
  const shutdown = async () => {
    logger.info("退出中…");
    // 排在任何 await 之前：只清定时器、不告警（正常停服的 close 回调不应推假告警）。
    alerts?.dispose();
    news?.dispose();
    opencode?.dispose();
    await clientFiles?.dispose();
    await agentClient?.dispose();
    materials?.dispose();
    schedule?.dispose();
    cronExec?.dispose();
    await search?.dispose().catch(() => undefined);
    await stickers?.flush().catch(() => undefined);
    await memory?.flush().catch(() => undefined);
    await client.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

// 启动入口。
void main();
