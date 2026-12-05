/**
 * welcome.ts —— 入群欢迎：新成员入群时 @ 其发送一条固定文本，可选再补发一张欢迎图。
 *
 * 独立旁路：不走 decider，也不写会话历史/长期记忆，与群管理互不相关。
 * 触发条件（依次短路）：功能已启用、电源开关开启、群在 WELCOME_GROUPS 内、入群者不是机器人自己。
 * 受 /启动 /停止 约束；发送失败只记 warn，不重试、不向上抛。
 *
 * 欢迎图（WELCOME_IMAGE_ENABLED）复用 GEN 的生图客户端 / 风格库 / 导演：文本先发，图后补。
 * 图不单独成消息：生图成功后与「原生 @ 新成员 + WELCOME_IMAGE_TEXT 配文」合并成一条发送。
 * 只有文本发送成功后才尝试生图；任一步失败都只 warn 并放弃本次图片（群里不补发任何兜底文本）。
 *
 * 约束/坑：
 * - 群范围来自 WELCOME_GROUPS（独立于 MODERATION_GROUPS）。
 * - 启用时的缺项校验在 index.ts 启动阶段完成，本模块不再兜底。
 * - handle 为 fire-and-forget，单个事件异常不影响后续事件。
 */
import { config } from "../config.js";
import { downloadImage } from "../chat/media.js";
import { buildFallbackPrompt, runDirector, shouldSkipDirector } from "../gen/director.js";
import { logger } from "../logger.js";
import type { OneBotClient } from "../onebot/client.js";
import { textSegment } from "../onebot/message.js";
import type { GroupIncreaseEvent, Segment } from "../onebot/types.js";
// 仅类型引用 runtime 的投图接口（import type 在运行时被擦除，不产生循环依赖）。
import type { ShadowImageSink } from "../chat/runtime.js";

/** 一份图片载荷：原始字节与 MIME（下载的头像、导演参考图、生成的欢迎图共用同一形状）。 */
type ImagePayload = { bytes: Buffer; mime: string };

/** 欢迎图后端：复用 GEN 的出图客户端与风格库，不直接依赖具体实现。 */
export type WelcomeImageBackend = {
  styles: { names(): string[]; read(name: string): string };
  client: {
    /** 同步占位并返回 ticket；队列满抛错。 */
    reserve(): number;
    /** 归还名额（幂等）：generate 结束自己也会释放，提前放弃时重复调用无副作用。 */
    release(ticket: number): void;
    generate(
      ticket: number,
      input: { prompt: string; reference?: ImagePayload },
    ): Promise<ImagePayload>;
  };
};

/** 依赖注入：只列出本模块用到的客户端能力，外加可选的电源开关与生图后端。 */
export type WelcomeDeps = {
  client: Pick<OneBotClient, "selfId" | "sendMessage" | "callAction">;
  // 管理员 /启动 /停止 的开关；关闭时跳过。
  power?: { readonly on: boolean };
  // 欢迎图后端；缺失时只发文本（WELCOME_IMAGE_ENABLED 打开也会被校验拦在启动前）。
  imageGen?: WelcomeImageBackend;
  // 测试注入：头像下载、导演改写；缺省走 media.downloadImage 与 gen/director.runDirector。
  download?: (url: string) => Promise<ImagePayload>;
  director?: (input: {
    styleText: string;
    userPrompt: string;
    reference?: ImagePayload;
  }) => Promise<string>;
  // 旁路投图：欢迎图发送成功后写进会话历史供后续生图当参考图；未接线时不写。
  sink?: ShadowImageSink;
};

/** 入群欢迎主体：监听入群通知并 @ 新成员发送固定文本，可选补发欢迎图。 */
export class Welcome {
  // 每个群上次发欢迎图的时间；用于 WELCOME_IMAGE_MIN_INTERVAL_MS 限流（防入群刷屏打爆生图队列）。
  private readonly lastImageAt = new Map<number, number>();

  constructor(private readonly deps: WelcomeDeps) {}

  /** 事件入口：同步返回，实际发送在后台异步进行，不阻塞 WebSocket 回调。 */
  handle(event: GroupIncreaseEvent): void {
    void this.send(event);
  }

  private async send(event: GroupIncreaseEvent): Promise<void> {
    // 总开关：未启用直接跳过。
    if (!config.welcome.enabled) return;
    // 管理员 /停止 期间挂起。
    if (this.deps.power && !this.deps.power.on) {
      logger.info("[welcome] 开关已关闭，跳过入群欢迎");
      return;
    }
    const groupId = event.group_id;
    // 只欢迎白名单内的群。
    if (!config.welcome.groups.has(groupId)) return;
    const selfId = this.deps.client.selfId ?? event.self_id;
    // 机器人自己被拉进群时不 @ 自己。
    if (event.user_id === selfId) {
      logger.debug(`[welcome] 群 ${groupId} 入群者为机器人自己，跳过`);
      return;
    }
    // @ 成员 + 空格 + 固定文本，保证 @ 与正文之间有间隔。
    const segments: Segment[] = [
      { type: "at", data: { qq: String(event.user_id) } },
      textSegment(" "),
      textSegment(config.welcome.text),
    ];
    try {
      await this.deps.client.sendMessage({ groupId }, segments);
      logger.info(`[welcome] 群 ${groupId} 已欢迎新成员 ${event.user_id}：${config.welcome.text}`);
    } catch (error) {
      logger.warn(`[welcome] 群 ${groupId} 欢迎新成员 ${event.user_id} 失败: ${(error as Error).message}`);
      return; // 文本都没发出去，不再补图
    }
    // 文本先发，图后补；整体兜底，绝不向上抛。
    try {
      await this.sendImage(event, groupId);
    } catch (error) {
      logger.warn(`[welcome] 群 ${groupId} 欢迎图失败: ${(error as Error).message}`);
    }
  }

  /** 生成并发送欢迎图；任何一步失败只 warn 并放弃本次图片，不补发兜底文本。 */
  private async sendImage(event: GroupIncreaseEvent, groupId: number): Promise<void> {
    const image = config.welcome.image;
    const gen = this.deps.imageGen;
    if (!image.enabled) return;
    if (!gen) {
      logger.warn(`[welcome] 群 ${groupId} 欢迎图已启用但没有生图后端（GEN_ENABLED 应为 true），跳过`);
      return;
    }

    // 按群限流：检查通过后立即记时间，防止并发入群事件都通过检查。
    if (image.minIntervalMs > 0) {
      const last = this.lastImageAt.get(groupId);
      if (last !== undefined && Date.now() - last < image.minIntervalMs) {
        logger.debug(`[welcome] 群 ${groupId} 距上次欢迎图不足 ${image.minIntervalMs}ms，跳过本次`);
        return;
      }
    }
    this.lastImageAt.set(groupId, Date.now());

    // 并行取成员名与群名：任一失败都不阻断，用兜底值继续。
    const [name, groupName] = await Promise.all([
      this.deps.client
        .callAction<{ nickname?: string; card?: string }>("get_group_member_info", {
          group_id: groupId,
          user_id: event.user_id,
          no_cache: true,
        })
        .then((response) => response.data.card?.trim() || response.data.nickname?.trim() || "新入群用户")
        .catch((error: Error) => {
          logger.warn(`[welcome] 群 ${groupId} 查询新成员 ${event.user_id} 昵称失败，用兜底名：${error.message}`);
          return "新入群用户";
        }),
      this.deps.client
        .callAction<{ group_name?: string }>("get_group_info", { group_id: groupId })
        .then((response) => response.data.group_name?.trim() || String(groupId))
        .catch((error: Error) => {
          logger.warn(`[welcome] 群 ${groupId} 查询群名失败，用群号：${error.message}`);
          return String(groupId);
        }),
    ]);

    // 渲染画面描述模板。
    const prompt = image.prompt
      .replaceAll("{name}", name)
      .replaceAll("{qq}", String(event.user_id))
      .replaceAll("{group}", groupName);

    // 头像：下载失败就不生图（缺参考图会生成与本人无关的图，不如不发）。
    const url = image.avatarUrl.replaceAll("{qq}", String(event.user_id));
    let avatar: ImagePayload;
    try {
      avatar = await (this.deps.download?.(url) ?? downloadImage(url, config.images.maxBytes));
    } catch (error) {
      logger.warn(`[welcome] 群 ${groupId} 下载新成员头像失败，跳过欢迎图：${(error as Error).message}`);
      return;
    }

    // 风格：配置写错就 warn 跳过，不静默换风格。
    const wanted = image.style || config.gen.defaultStyle;
    const names = gen.styles.names();
    if (wanted && !names.includes(wanted)) {
      logger.warn(`[welcome] 群 ${groupId} 欢迎图风格「${wanted}」不在风格库（可用：${names.join("、")}），跳过`);
      return;
    }
    const styleName = wanted || names[0]!;
    let styleText: string;
    try {
      styleText = gen.styles.read(styleName);
    } catch (error) {
      logger.warn(`[welcome] 群 ${groupId} 读取欢迎图风格「${styleName}」失败，跳过：${(error as Error).message}`);
      return;
    }

    // 先占名额再调导演：队列满直接放弃，不花导演 LLM 的钱；名额覆盖整段任务，finally 统一释放。
    let ticket: number;
    try {
      ticket = gen.client.reserve();
    } catch (error) {
      logger.warn(`[welcome] 群 ${groupId} 欢迎图入队失败，跳过：${(error as Error).message}`);
      return;
    }

    try {
      // 导演改写：带参考图，未配导演端点时跳过；导演失败回退中文直拼。
      let finalPrompt: string;
      if (shouldSkipDirector(true)) {
        finalPrompt = buildFallbackPrompt(styleText, prompt);
      } else {
        try {
          const run = this.deps.director ?? runDirector;
          finalPrompt = await run({ styleText, userPrompt: prompt, reference: avatar });
        } catch (error) {
          logger.warn(`[welcome] 群 ${groupId} 导演改写失败，改用中文直拼提示词：${(error as Error).message}`);
          finalPrompt = buildFallbackPrompt(styleText, prompt);
        }
      }

      // 出图：失败只 warn 并跳过（名额由 finally 统一释放）。
      let picture: ImagePayload;
      try {
        picture = await gen.client.generate(ticket, { prompt: finalPrompt, reference: avatar });
      } catch (error) {
        logger.warn(`[welcome] 群 ${groupId} 欢迎图生成失败，跳过：${(error as Error).message}`);
        return;
      }

      // 发送：与原生 @ + 配文合并成一条消息；失败只 warn，不补文本、不写历史。
      // 配文 trim 后为空则只发 @ + 图（仍带 @，不拼空格段）；非空时发送原始值（保留首尾空白）。
      const caption = image.text.trim();
      const segments: Segment[] = [{ type: "at", data: { qq: String(event.user_id) } }];
      if (caption) segments.push(textSegment(" "), textSegment(image.text));
      segments.push({ type: "image", data: { file: `base64://${picture.bytes.toString("base64")}` } });
      let messageId: number | undefined;
      let sent = false;
      try {
        messageId = await this.deps.client.sendMessage({ groupId }, segments);
        sent = true;
        logger.info(
          `[welcome] 群 ${groupId} 已给新成员 ${event.user_id} 发送欢迎图（风格 ${styleName}，${caption ? "带配文" : "无配文"}）`,
        );
      } catch (error) {
        logger.warn(`[welcome] 群 ${groupId} 欢迎图发送失败（${caption ? "带配文" : "无配文"}）: ${(error as Error).message}`);
      }

      // 投图独立于发送：图已发出，写参考图失败绝不能记成「发送失败」，也不能让异常冒泡。
      if (sent) {
        try {
          this.deps.sink?.addShadowImage(
            { groupId },
            {
              bytes: picture.bytes,
              mime: picture.mime,
              note: `欢迎 ${name} 入群的配图`,
              prompt: finalPrompt,
              style: styleName,
              messageId: typeof messageId === "number" ? messageId : undefined,
            },
          );
        } catch (error) {
          logger.warn(
            `[welcome] 群 ${groupId} 欢迎图投图失败（图已发送，未写入参考图，${caption ? "带配文" : "无配文"}）: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      // 名额覆盖整段任务，finally 统一释放（generate 成功/失败也会删同一 ticket，幂等）。
      gen.client.release(ticket);
    }
  }
}
