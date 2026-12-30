/**
 * llm-keys.test.ts —— LLM 多密钥纯逻辑（src/llm/keys.js）测试。
 *
 * 覆盖：分隔与去重保序（大小写敏感）、移动到队首的提升语义、脱敏不泄露明文。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { maskKey, parseKeys, promoteKey } = await import("../src/llm/keys.js");

test("parseKeys 支持中英文逗号/空白/换行分隔，trim 并去重保序", () => {
  assert.deepEqual(parseKeys(" a, b  c\nA , a "), ["a", "b", "c", "A"]);
  assert.deepEqual(parseKeys("k1，k2"), ["k1", "k2"]);
  assert.deepEqual(parseKeys("k1\tk2\r\nk3, k1"), ["k1", "k2", "k3"]);
});

test("parseKeys 遇到空值与纯分隔符返回空数组", () => {
  assert.deepEqual(parseKeys(undefined), []);
  assert.deepEqual(parseKeys(""), []);
  assert.deepEqual(parseKeys("   "), []);
  assert.deepEqual(parseKeys(" , ，\n\t "), []);
});

test("parseKeys 大小写敏感，不做大小写归一", () => {
  assert.deepEqual(parseKeys("abc, ABC, Abc"), ["abc", "ABC", "Abc"]);
});

test("promoteKey 移到队首，其余保持相对顺序", () => {
  assert.deepEqual(promoteKey(["a", "b", "c"], "c"), ["c", "a", "b"]);
  assert.deepEqual(promoteKey(["a", "b", "c"], "a"), ["a", "b", "c"]);
  // 不在列表中的密钥：原样返回副本，不做改动。
  assert.deepEqual(promoteKey(["a", "b"], "x"), ["a", "b"]);
});

test("promoteKey 不修改入参", () => {
  const keys = ["a", "b", "c"];
  promoteKey(keys, "c");
  assert.deepEqual(keys, ["a", "b", "c"]);
  const copy = promoteKey(keys, "x");
  assert.notEqual(copy, keys);
});

test("maskKey 只保留末 4 位，不泄露中间明文", () => {
  const masked = maskKey("super-secret-key-abcd");
  assert.equal(masked, "***abcd");
  assert.ok(!masked.includes("secret"));
});
