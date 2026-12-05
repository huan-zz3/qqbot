/**
 * files.test.ts —— 聊天文件下载后端（src/chat/files.ts 的 FileStore.download）单元测试。
 *
 * 覆盖：按会话类型选择解析接口（群聊 get_group_file_url / 私聊 get_private_file_url）、
 * 私聊 FileRef.fileHash 透传、流式下载并限制大小、HTTP 失败、缺少地址、
 * 无 file_id 直接抛错。FileStore 通过构造参数注入 callAction 与上限，不依赖 config。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { FileStore, type CallAction } from "../src/chat/files.js";
import type { ActionResponse } from "../src/onebot/types.js";

// 构造一个记录调用参数的假 callAction；按 action 返回预设 data。
function fakeCallAction(
  data: Record<string, unknown>,
  calls: { action: string; params: Record<string, unknown> }[] = [],
): CallAction {
  return async <T>(action: string, params: Record<string, unknown>) => {
    calls.push({ action, params });
    return { status: "ok", retcode: 0, data } as ActionResponse<T>;
  };
}

// 拦截下载请求：按 URL 返回预设字节内容。
function stubFetch(content: string | Buffer, status = 200) {
  globalThis.fetch = (async () => new Response(content, { status })) as typeof fetch;
}

// 群聊文件：走 get_group_file_url，流式取回字节。
test("group file is resolved via get_group_file_url and downloaded", async () => {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  stubFetch("hello group");
  const store = new FileStore(fakeCallAction({ url: "https://x/f.txt" }, calls), 1024, 10000);
  const bytes = await store.download({ fileId: "fid1", name: "a.zip", size: 11, groupId: 500 });
  assert.equal(bytes.toString("utf8"), "hello group");
  assert.deepEqual(calls, [{ action: "get_group_file_url", params: { group_id: 500, file_id: "fid1" } }]);
});

// 私聊文件：走 get_private_file_url，透传 file_id + file_hash（不传 group_id）。
test("private file is resolved via get_private_file_url and downloaded", async () => {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  stubFetch("hello private");
  const store = new FileStore(fakeCallAction({ url: "https://x/p.txt" }, calls), 1024, 10000);
  const bytes = await store.download({ fileId: "fid2", fileHash: "hash2", name: "b.zip" });
  assert.equal(bytes.toString("utf8"), "hello private");
  assert.deepEqual(calls, [{ action: "get_private_file_url", params: { file_id: "fid2", file_hash: "hash2" } }]);
});

// 私聊缺 file_hash 时仍调用 get_private_file_url（由上层如实转告失败），file_hash 补空串。
test("private file without file_hash still resolves with an empty hash", async () => {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  stubFetch("hello private");
  const store = new FileStore(fakeCallAction({ url: "https://x/p.txt" }, calls), 1024, 10000);
  await store.download({ fileId: "fid3", name: "c.zip" });
  assert.deepEqual(calls, [{ action: "get_private_file_url", params: { file_id: "fid3", file_hash: "" } }]);
});

// 私聊解析接口无 url：抛错且错误信息点名所用 action（不再有 base64 分支）。
test("private resolve without url throws the action name", async () => {
  const store = new FileStore(fakeCallAction({}), 1024, 10000);
  await assert.rejects(() => store.download({ fileId: "fid4", fileHash: "h", name: "d.zip" }), /未取得文件地址（get_private_file_url）/);
});

// 下载返回非 2xx：抛错并带上 HTTP 状态。
test("download failure throws with the HTTP status", async () => {
  stubFetch("nope", 404);
  const store = new FileStore(fakeCallAction({ url: "https://x/f.zip" }), 1024, 10000);
  await assert.rejects(() => store.download({ fileId: "fid6", name: "a.zip" }), /HTTP 404/);
});

// 解析接口既无 url：抛错。
test("missing url throws", async () => {
  const store = new FileStore(fakeCallAction({}), 1024, 10000);
  await assert.rejects(() => store.download({ fileId: "fid7", name: "a.zip" }), /未取得文件地址/);
});

// 内容超过 maxBytes：流式检测到即抛错。
test("oversized content throws with its byte count", async () => {
  stubFetch("1234567890");
  const store = new FileStore(fakeCallAction({ url: "https://x/f.zip" }), 5, 10000);
  await assert.rejects(() => store.download({ fileId: "fid8", name: "a.zip" }), /文件过大/);
});

// 无 file_id：不调用解析接口，直接抛错。
test("missing file_id throws without resolving", async () => {
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  const store = new FileStore(fakeCallAction({ url: "https://x/f.zip" }, calls), 1024, 10000);
  await assert.rejects(() => store.download({ name: "a.zip", groupId: 500 }), /缺少 file_id/);
  assert.deepEqual(calls, []);
});
