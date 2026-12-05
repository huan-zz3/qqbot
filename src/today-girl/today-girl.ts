/**
 * today-girl.ts —— 今日女友编排器：当天每人第一条群消息触发一次「随机采样 → 导演 → 出图 → 群里发放 → 建档」。
 *
 * 独立旁路：不写会话历史、不动 sinceBot、不参与记忆学习、引用触发它的那条消息（与入群欢迎同构）。
 * 并发正确性靠同步区：Node 单线程下「has 复查 → inFlight claim → 预扣配额」之间没有 await，
 * 天然原子；同人跨群并发只会有一个 run 走到出图。
 * 失败取舍：配额预扣不回滚（失败的尝试确实占了全局生图队列容量）；先占生图队列名额再调导演，
 * 队列满直接跳过（不为失败白烧导演 LLM）；出图成功后发送失败也不删档案。
 */
import { config } from "../config.js";
import { logger } from "../logger.js";
import { replySegment, textSegment } from "../onebot/message.js";
import type { MessageEvent, Segment } from "../onebot/types.js";
import { buildFallbackPrompt, runDirector as runDirectorImpl } from "../gen/director.js";
import type { TagLibrary, TagRecipe } from "../gen/tags.js";
import { dayKey, shanghaiMinutes, slotIndexOf } from "./day.js";
import { parseQuota, type QuotaSlot } from "./quota.js";
import type { ArchivedPerson, TodayGirlArchive } from "./archive.js";
// 仅类型引用 runtime 的投图接口（import type 在运行时被擦除，不产生循环依赖）。
import type { ShadowImageSink } from "../chat/runtime.js";

/** 生图后端（只列本模块用到的能力，便于测试注入）。 */
export type TodayGirlImageBackend = {
  styles: { names(): string[]; read(name: string): string };
  client: {
    reserve(): number;
    release(ticket: number): void;
    generate(ticket: number, input: { prompt: string }): Promise<{ bytes: Buffer; mime: string }>;
  };
};

export type TodayGirlDeps = {
  /** 只用到发送消息的能力。 */
  client: { sendMessage(target: { groupId: number }, segments: Segment[]): Promise<number | void> };
  /** 管理员 /启动 /停止 开关；关闭时跳过。 */
  power?: { readonly on: boolean };
  imageGen: TodayGirlImageBackend;
  tags: TagLibrary;
  archive: TodayGirlArchive;
  /** 测试注入：导演改写；缺省走 gen/director.runDirector。 */
  director?: (input: { styleText: string; userPrompt: string; tags?: string; negative?: string }) => Promise<string>;
  /** 测试注入：随机源（返回 [0,1)）；缺省 Math.random。 */
  random?: () => number;
  /** 测试注入：当前时间（毫秒）；缺省 Date.now。 */
  now?: () => number;
  /** 旁路投图：图片发送成功后写进会话历史供后续生图当参考图；未接线时不写。 */
  sink?: ShadowImageSink;
};

/** 同人竞态防线：in-flight claim 保证同一 QQ 只有一个 run 走到 record，故 record 前不再复查。 */
export class TodayGirl {
  private readonly deps: TodayGirlDeps;
  private readonly inFlight = new Set<number>();
  // parseQuota 结果按群缓存；签名（默认串 + 各群覆盖）变化即重建，语义同旧的「配额串变了才重新解析」。
  private quotaCache = new Map<string, QuotaSlot[]>();
  private quotaSignature = "";
  // 配额耗尽提示去重：每个「群 × 时段」只提示一次，之后静默（键 `${groupId}:${slot.startMinute}`）。
  private quotaWarned = new Set<string>();

  constructor(deps: TodayGirlDeps) {
    this.deps = deps;
  }

  /** 接线旁路投图（index.ts 在 runtime 建好后调用）；不接线则旁路图不写会话历史。 */
  setSink(sink: ShadowImageSink): void {
    this.deps.sink = sink;
  }

  /** 消息事件入口：同步返回，异步跑，不抛（内部 catch）。 */
  handle(event: MessageEvent): void {
    // 全部前置过滤都同步完成：不满足时连 Promise 都不建（避免无意义的微任务与日志）。
    if (event.message_type !== "group") return;
    if (event.group_id === undefined) return;
    // enabled 与生效群判定只留在 activeIn 一处（reply() 也调它），这里不再重复查。
    if (!this.activeIn(event.group_id)) return;
    if (this.deps.power && !this.deps.power.on) {
      logger.info("[today-girl] 停机中跳过", `群=${event.group_id}`, `QQ=${event.user_id}`);
      return;
    }
    if (event.user_id === (event.self_id ?? 0)) return;
    void this.run(event);
  }

  /** 该群是否启用今日女友（生效群现读：/重载 会整体替换 effectiveGroups 与配额表）。 */
  activeIn(groupId: number): boolean {
    if (!config.todayGirl.enabled) return false;
    return config.todayGirl.effectiveGroups.has(groupId);
  }

  /** 给回复模型的「一日画像」行；无命中返回 []。 */
  describe(records: Iterable<{ userId: number; name: string; fromBot: boolean }>, maxChars?: number): string[] {
    return this.deps.archive.describe(records, maxChars ?? config.todayGirl.noteMaxChars);
  }

  /** 已建档人数（启动/日志用）。 */
  count(): number {
    return this.deps.archive.count();
  }

  /** 后台主流程：内部全包，不产生未处理拒绝。 */
  private async run(event: MessageEvent): Promise<void> {
    try {
      const groupId = event.group_id;
      if (groupId === undefined) return;
      const qq = event.user_id;
      const now = this.now();
      const day = dayKey(now, config.todayGirl.dayStartHour);
      // 过期触发：消息在切日点前排队、切日后才执行，算出的 day 会小于当前档案。
      // 此时直接丢弃，既不倒退轮转（会摧毁当日档案与配额），也不消耗配额/采样/出图。
      if (this.deps.archive.day() > day) {
        logger.info(
          "[today-girl] 消息晚于切日点，丢弃过期触发",
          `QQ=${qq}`,
          `群=${groupId}`,
          `计算日=${day}`,
          `档案日=${this.deps.archive.day()}`,
        );
        return;
      }
      // 惰性轮转必须在任何读写之前：跨日后的第一条消息要落到新档案文件。
      const dayBefore = this.deps.archive.day();
      this.deps.archive.ensureDay(day);
      // 日轮转会清零配额，耗尽提示也跟着失效。
      if (this.deps.archive.day() !== dayBefore) this.quotaWarned.clear();

      const slots = this.slots(groupId);
      if (slots === undefined) return; // 已 warn（启动期已校验，这里是运行期兜底）

      const minute = shanghaiMinutes(now);
      const index = slotIndexOf(minute, slots);
      if (index < 0) {
        logger.info("[today-girl] 不在配额时段", `群=${groupId}`, `QQ=${qq}`, `分钟=${minute}`);
        return;
      }
      const slot = slots[index]!;

      // ---- 同步区（到 reserveQuota 为止不得有 await）：claim 与预扣在单线程下天然原子 ----
      if (this.deps.archive.has(qq)) {
        return;
      }
      if (this.inFlight.has(qq)) {
        logger.info("[today-girl] 同一人已有生成在途", `QQ=${qq}`, `群=${groupId}`);
        return;
      }
      this.inFlight.add(qq);
      if (!this.deps.archive.reserveQuota(groupId, String(slot.startMinute), slot.count)) {
        // 每个群每个时段只提示一次，之后静默：这是稳定的跳过，不是「每次都在尝试生图」。
        const warnKey = `${groupId}:${slot.startMinute}`;
        if (!this.quotaWarned.has(warnKey)) {
          this.quotaWarned.add(warnKey);
          logger.info("[today-girl] 配额已用完，本时段后续静默", `群=${groupId}`, `时段=${slot.label}`, `QQ=${qq}`);
        }
        this.inFlight.delete(qq);
        return;
      }
      // ---- 同步区结束 ----

      try {
        await this.generate(event, groupId, qq, slot);
      } finally {
        this.inFlight.delete(qq);
      }
    } catch (error) {
      logger.warn("[today-girl] 处理失败", `群=${event.group_id}`, `QQ=${event.user_id}`, error);
    }
  }

  /** 采样 → 风格 → 排队占位 → 导演 → 出图 → 建档 → 发送。 */
  private async generate(event: MessageEvent, groupId: number, qq: number, slot: QuotaSlot): Promise<void> {
    const recipe = this.pick(config.todayGirl.recipes) as TagRecipe;
    const seed = Math.floor(this.random() * 2 ** 31);
    const sample = this.deps.tags.sample(recipe, seed);

    const names = this.deps.imageGen.styles.names();
    const candidates =
      config.todayGirl.styles.length > 0
        ? config.todayGirl.styles
        : config.gen.defaultStyle
          ? [config.gen.defaultStyle]
          : [names[0] ?? ""];
    const styleName = this.pick(candidates);
    let styleText: string;
    try {
      styleText = this.deps.imageGen.styles.read(styleName);
    } catch (error) {
      logger.warn("[today-girl] 风格读取失败，跳过", `风格=${styleName}`, `QQ=${qq}`, error);
      return;
    }

    // 先占生图队列名额，再调导演：队列满时直接跳过，不花导演 LLM 的钱。
    let ticket: number;
    try {
      ticket = this.deps.imageGen.client.reserve();
    } catch (error) {
      logger.warn("[today-girl] 生图队列已满，跳过", `QQ=${qq}`, error);
      return;
    }

    try {
      // 无参考图 → shouldSkipDirector 恒 false，不需要调用。
      const runDirector = this.deps.director ?? runDirectorImpl;
      let prompt: string;
      try {
        prompt = await runDirector({ styleText, userPrompt: sample.zh, tags: sample.tags, negative: sample.negative });
      } catch (error) {
        logger.warn("[today-girl] 导演失败，回退中文直拼", `QQ=${qq}`, error);
        prompt = buildFallbackPrompt(styleText, sample.zh, sample.tags, sample.negative);
      }

      let picture: { bytes: Buffer; mime: string };
      try {
        picture = await this.deps.imageGen.client.generate(ticket, { prompt });
      } catch (error) {
        logger.warn("[today-girl] 出图失败，跳过", `QQ=${qq}`, error);
        return;
      }

      // 出图成功即建档（发送之前）：发送失败不删档案，避免同人当天重复烧配额与队列。
      const person: ArchivedPerson = {
        qq,
        name: event.sender?.card || event.sender?.nickname || String(qq),
        groupId,
        style: styleName,
        recipe,
        seed,
        tags: sample.tags,
        zh: sample.zh,
        prompt,
        createdAt: this.now(),
      };
      this.deps.archive.record(person);
      logger.info(
        "[today-girl] 建档",
        `QQ=${qq}`,
        `群=${groupId}`,
        `时段=${slot.label}`,
        `风格=${styleName}`,
        `配方=${recipe}`,
        `seed=${seed}`,
      );

      const segments: Segment[] = [replySegment(event.message_id)];
      if (config.todayGirl.text.trim() !== "") {
        // 昵称口径与建档一致，但不回退 QQ 号（避免把数字发进群）；缺失时 {name} 置空。
        const name = event.sender?.card || event.sender?.nickname || "";
        segments.push(textSegment(this.renderText(config.todayGirl.text, name)));
      }
      segments.push({ type: "image", data: { file: `base64://${picture.bytes.toString("base64")}` } });

      let messageId: number | undefined;
      let sent = false;
      try {
        const id = await this.deps.client.sendMessage({ groupId }, segments);
        messageId = typeof id === "number" ? id : undefined;
        sent = true;
        logger.info("[today-girl] 已发送", `QQ=${qq}`, `群=${groupId}`);
      } catch (error) {
        // 不补发文本、不删档案：只记 warn，交给运维可见。
        logger.warn("[today-girl] 发送失败", `QQ=${qq}`, `群=${groupId}`, error);
      }

      // 投图独立于发送：图已发出，写参考图失败绝不能记成「发送失败」，也不能让异常冒泡。
      if (sent) {
        try {
          this.deps.sink?.addShadowImage(
            { groupId },
            {
              bytes: picture.bytes,
              mime: picture.mime,
              note: `${person.name} 的今日女友画像`,
              prompt,
              style: styleName,
              messageId: typeof messageId === "number" ? messageId : undefined,
            },
          );
        } catch (error) {
          logger.warn("[today-girl] 投图失败（图已发送，未写入参考图）", `QQ=${qq}`, `群=${groupId}`, error);
        }
      }
    } finally {
      // 幂等：真实 client 的 generate 成功/失败也会删同一 ticket，这里兜住任何提前返回。
      this.deps.imageGen.client.release(ticket);
    }
  }

  /** 渲染配文模板：`{name}` 用触发者昵称替换（任意位置/多次出现）；缺昵称时置空并记 debug。 */
  private renderText(text: string, name: string): string {
    if (name === "" && text.includes("{name}")) {
      logger.debug("[today-girl] 触发者缺少昵称，配文 {name} 置空");
    }
    return text.replaceAll("{name}", name);
  }

  /** 该群的配额原始串：编号组覆盖优先，否则用默认 TODAY_GIRL_QUOTA。 */
  private quotaRaw(groupId: number): string {
    return config.todayGirl.quotaOverrides.get(groupId)?.quota ?? config.todayGirl.quota;
  }

  /** 配额缓存签名：默认串 + 覆盖项「群=配额」按群号升序（/重载 一改就失效）。 */
  private quotaSignatureNow(): string {
    const overrides = [...config.todayGirl.quotaOverrides.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([groupId, override]) => `${groupId}=${override.quota}`)
      .join("\u0001");
    return `${config.todayGirl.quota}\u0000${overrides}`;
  }

  /** 解析并缓存该群配额时段；解析失败 warn 并返回 undefined（本次跳过）。 */
  private slots(groupId: number): QuotaSlot[] | undefined {
    const signature = this.quotaSignatureNow();
    if (signature !== this.quotaSignature) {
      this.quotaSignature = signature;
      this.quotaCache.clear();
      // 配额定义变了（/重载），旧的耗尽提示失效，按新配额重新提示。
      this.quotaWarned.clear();
    }
    const cached = this.quotaCache.get(String(groupId));
    if (cached) return cached;
    const raw = this.quotaRaw(groupId);
    try {
      const slots = parseQuota(raw);
      this.quotaCache.set(String(groupId), slots);
      return slots;
    } catch (error) {
      logger.warn("[today-girl] 配额解析失败，跳过", `群=${groupId}`, error);
      return undefined;
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private random(): number {
    return this.deps.random ? this.deps.random() : Math.random();
  }

  private pick<T>(list: T[]): T {
    return list[Math.floor(this.random() * list.length)] ?? list[0]!;
  }
}
