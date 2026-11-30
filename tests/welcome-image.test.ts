/**
 * welcome-image.test.ts —— 入群欢迎图（src/welcome/welcome.ts 的图片分支）。
 *
 * 覆盖：文本先发、图与「原生 @ + 配文」合并成一条且 payload 是 base64:// 图片段；配文 trim 后为空则只发 @ + 图；
 * 模板占位符替换；头像下载失败只发文本、不发兜底文本；文本发送失败就不再补图；导演失败回退中文直拼仍出图；
 * 限流内同群第二条事件不发图。
 *
 * 注意：config.ts 在 import 时读取 process.env，必须先设置再动态 import。
 * 用注入的 fake download/director/imageGen 替代真实网络与生图后端。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WelcomeDeps } from "../src/welcome/welcome.js";

process.env.NODE_TEST_CONTEXT = "1";
process.env.BOT_NAME = "小猫";
process.env.LOG_LEVEL = "silent";
process.env.WELCOME_ENABLED = "true";
process.env.WELCOME_GROUPS = "500";
process.env.WELCOME_TEXT = "欢迎入群";
process.env.WELCOME_IMAGE_ENABLED = "true";
process.env.GEN_ENABLED = "true";
// 欢迎图带参考图（头像）：用收图的 provider（commandcode）才不会被 shouldSkipDirector 跳过，
// 从而走到注入的导演桩。
process.env.LLM_PROVIDER = "commandcode";
process.env.COMMANDCODE_API_KEY = "test-key";
process.env.WELCOME_IMAGE_PROMPT = "欢迎 {name}（QQ {qq}）加入 {group}";
process.env.WELCOME_IMAGE_TEXT = "欢迎宝入群，这是为您定制的生图喔";
process.env.WELCOME_IMAGE_AVATAR_URL = "https://example.test/avatar?qq={qq}";
// 限流大间隔：同群第二个事件在测试时间窗内必然被挡，用于验证限流。
process.env.WELCOME_IMAGE_MIN_INTERVAL_MS = "60000";

const { Welcome } = await import("../src/welcome/welcome.js");
const { config } = await import("../src/config.js");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 一条 OneBot 入群通知事件（群 500 / 机器人 100）。 */
function groupIncrease(userId = 7) {
  return {
    post_type: "notice" as const,
    notice_type: "group_increase" as const,
    sub_type: "approve",
    group_id: 500,
    user_id: userId,
    operator_id: 1,
    self_id: 100,
    time: Math.floor(Date.now() / 1000),
  };
}

type Picture = { bytes: Buffer; mime: string };

/** 组装带记录器的 Welcome：fake client / imageGen / download / director。 */
function setup(
  options: { downloadFails?: boolean; directorFails?: boolean; textFails?: boolean; imageFails?: boolean } = {},
) {
  const sent: { target: unknown; message: unknown[] }[] = [];
  const actions: string[] = [];
  const generated: { prompt: string; reference?: Picture }[] = [];
  const directed: { styleText: string; userPrompt: string; reference?: Picture }[] = [];
  const shadowCalls: Array<{
    target: { groupId: number } | { userId: number };
    payload: { bytes: Buffer; mime: string; note: string; prompt: string; style: string; messageId?: number };
  }> = [];

  const client = {
    selfId: 100,
    sendMessage: async (target: unknown, message: unknown[]) => {
      if (options.textFails) throw new Error("send blocked");
      // imageFails 只让带图片段的那条失败，文本那条照常发出。
      if (options.imageFails && (message as { type: string }[]).some((seg) => seg.type === "image")) {
        throw new Error("image blocked");
      }
      sent.push({ target, message });
      return sent.length;
    },
    callAction: async (action: string) => {
      actions.push(action);
      if (action === "get_group_member_info") return { status: "ok", retcode: 0, data: { card: "小明" } };
      if (action === "get_group_info") return { status: "ok", retcode: 0, data: { group_name: "测试群" } };
      return { status: "ok", retcode: 0, data: {} };
    },
  };
  const imageGen = {
    styles: {
      names: () => ["anime"],
      read: (name: string) => {
        assert.equal(name, "anime");
        return "动漫风格正文";
      },
    },
    client: {
      reserve: () => 1,
      release: (_ticket: number) => {},
      generate: async (_ticket: number, input: { prompt: string; reference?: Picture }) => {
        generated.push(input);
        return { bytes: Buffer.from("IMG"), mime: "image/png" };
      },
    },
  };
  const download = async (_url: string): Promise<Picture> => {
    if (options.downloadFails) throw new Error("avatar 404");
    return { bytes: Buffer.from("AVATAR"), mime: "image/png" };
  };
  const director = async (input: { styleText: string; userPrompt: string; reference?: Picture }): Promise<string> => {
    directed.push(input);
    if (options.directorFails) throw new Error("director boom");
    return "directed english prompt";
  };

  const welcome = new Welcome({
    client: client as WelcomeDeps["client"],
    power: { on: true },
    imageGen,
    download,
    director,
    sink: {
      addShadowImage(target, payload) {
        shadowCalls.push({ target, payload });
      },
    },
  });
  return { welcome, sent, generated, directed, actions, shadowCalls };
}

const imageSeg = (file: string) => ({ type: "image", data: { file } });
const atSeg = (qq: string) => ({ type: "at", data: { qq } });
const textSeg = (text: string) => ({ type: "text", data: { text } });

test("the text is sent first, then the image merged with @ and the caption", async () => {
  const { welcome, sent, generated, directed } = setup();
  welcome.handle(groupIncrease(7));
  await wait(100);

  assert.equal(sent.length, 2);
  // 文本先发：@ 新成员 + 空格 + 固定文本。
  assert.deepEqual(sent[0]!.target, { groupId: 500 });
  assert.equal((sent[0]!.message[0] as { type: string }).type, "at");
  // 图后发：与原生 @ + 配文合并为一条，图段是 base64://。
  assert.deepEqual(sent[1]!.target, { groupId: 500 });
  assert.deepEqual(sent[1]!.message, [
    atSeg("7"),
    textSeg(" "),
    textSeg("欢迎宝入群，这是为您定制的生图喔"),
    imageSeg(`base64://${Buffer.from("IMG").toString("base64")}`),
  ]);

  // 模板占位符全部替换。
  assert.equal(directed.length, 1);
  assert.match(directed[0]!.userPrompt, /小明/);
  assert.match(directed[0]!.userPrompt, /QQ 7/);
  assert.match(directed[0]!.userPrompt, /测试群/);
  // 传给 generate 的是导演输出，参考图是头像。
  assert.equal(generated[0]!.prompt, "directed english prompt");
  assert.equal(generated[0]!.reference!.bytes.toString(), "AVATAR");
});

test("an empty caption sends only @ and the image (still mentioning the new member)", async () => {
  const original = config.welcome.image.text;
  config.welcome.image.text = "";
  try {
    const { welcome, sent } = setup();
    welcome.handle(groupIncrease(7));
    await wait(100);

    assert.equal(sent.length, 2);
    // 配文 trim 后为空：只发 @ + 图，不拼空格段。
    assert.deepEqual(sent[1]!.message, [
      atSeg("7"),
      imageSeg(`base64://${Buffer.from("IMG").toString("base64")}`),
    ]);
  } finally {
    config.welcome.image.text = original;
  }
});

test("an avatar download failure sends only the text (no image, no fallback text)", async () => {
  const { welcome, sent, generated } = setup({ downloadFails: true });
  welcome.handle(groupIncrease(7));
  await wait(100);

  assert.equal(sent.length, 1);
  assert.equal((sent[0]!.message[0] as { type: string }).type, "at");
  assert.equal(generated.length, 0);
});

test("a text send failure skips the image entirely (no retry, no fallback text)", async () => {
  const { welcome, sent, generated } = setup({ textFails: true });
  welcome.handle(groupIncrease(7));
  await wait(100);

  // 文本没发出去就不补图：失败的发送不入列，之后也没有任何消息。
  assert.equal(sent.length, 0);
  assert.equal(generated.length, 0);
});

test("a director failure falls back to the Chinese prompt and still generates", async () => {
  const { welcome, sent, generated } = setup({ directorFails: true });
  welcome.handle(groupIncrease(7));
  await wait(100);

  assert.equal(sent.length, 2);
  // 回退提示词 = 风格正文 + 用户描述。
  assert.match(generated[0]!.prompt, /动漫风格正文/);
  assert.match(generated[0]!.prompt, /小明/);
});

test("a second event within the rate limit sends text but no image", async () => {
  const { welcome, sent } = setup();
  welcome.handle(groupIncrease(7));
  await wait(100);
  assert.equal(sent.length, 2);

  welcome.handle(groupIncrease(8));
  await wait(100);
  // 第二条事件只发了文本。
  assert.equal(sent.length, 3);
  assert.equal((sent[2]!.message[0] as { type: string }).type, "at");
  const images = sent.filter((item) => item.message.some((seg) => (seg as { type: string }).type === "image"));
  assert.equal(images.length, 1);
});

test("a sent welcome image is pushed to the shadow sink with its message id", async () => {
  const { welcome, shadowCalls } = setup();
  welcome.handle(groupIncrease(7));
  await wait(100);

  assert.equal(shadowCalls.length, 1);
  const call = shadowCalls[0]!;
  assert.deepEqual(call.target, { groupId: 500 });
  assert.equal(call.payload.note, "欢迎 小明 入群的配图");
  assert.equal(call.payload.prompt, "directed english prompt");
  assert.equal(call.payload.style, "anime");
  assert.equal(call.payload.bytes.toString(), "IMG");
  // 文本那条（sent[0]）不算，图那条是 sent[1]，返回的 messageId 是 2。
  assert.equal(call.payload.messageId, 2);
});

test("the text message is not pushed to the shadow sink", async () => {
  const { welcome, shadowCalls } = setup({ downloadFails: true });
  welcome.handle(groupIncrease(7));
  await wait(100);
  // 只发了文本，没有图 → 不投图。
  assert.equal(shadowCalls.length, 0);
});

test("a failed image send does not push to the shadow sink", async () => {
  const { welcome, shadowCalls } = setup({ imageFails: true });
  welcome.handle(groupIncrease(7));
  await wait(100);
  // 文本发成功、图发送失败：不投图。
  assert.equal(shadowCalls.length, 0);
});
