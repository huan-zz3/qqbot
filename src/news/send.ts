/**
 * send.ts —— 统一的两条消息发送：摘要条 + 详情合并转发。
 *
 * 合并转发失败时回退为一条普通文本（详情按空行连接）；回退也失败才抛错。
 * 这里不做重试。
 */
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { OneBotClient } from "../onebot/client.js";
import { textSegment } from "../onebot/message.js";
import type { Segment } from "../onebot/types.js";
import type { Digest } from "./compose.js";

export type DigestSender = {
  client: Pick<OneBotClient, "selfId" | "sendMessage" | "sendForward">;
};

function brief(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").slice(0, 160);
}

/** 发两条消息；任一步失败抛错。 */
export async function sendDigest(sender: DigestSender, groupId: number, digest: Digest): Promise<void> {
  await sender.client.sendMessage({ groupId }, [textSegment(digest.summary)]);
  if (digest.details.length === 0) return;

  const nodes: Segment[] = digest.details.map((text) => ({
    type: "node",
    data: {
      user_id: String(sender.client.selfId ?? 0),
      nickname: config.bot.name,
      content: [textSegment(text)],
    },
  }));
  try {
    await sender.client.sendForward({ groupId }, nodes);
  } catch (error) {
    logger.warn(`[news] 合并转发失败，回退普通文本：${brief(error)}`);
    await sender.client.sendMessage({ groupId }, [textSegment(digest.details.join("\n\n"))]);
  }
}
