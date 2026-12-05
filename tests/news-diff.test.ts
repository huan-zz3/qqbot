/**
 * news-diff.test.ts —— src/news/diff.js 的纯逻辑测试。
 *
 * 覆盖热榜变化标注（新上榜/上升/下降/不变）、更新去重键（id@pubDate）、
 * 追踪变动（pubDate 变 / info 变 / 缺失项保留旧基线）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { rankChanges, unseenUpdates, trackChanges, updateKey } = await import("../src/news/diff.js");
import type { NewsItem, TrackBaseline } from "../src/news/types.js";

function item(id: string, url: string, pubDate: number, info?: string, hover?: string): NewsItem {
  return { id, title: id, url, pubDate, extra: { info, hover } };
}

test("rankChanges：新上榜、上升、下降、不变", () => {
  const items = [item("a", "u1", 1), item("b", "u2", 2), item("c", "u3", 3), item("d", "u4", 4)];
  const changes = rankChanges(items, [
    { url: "u1", rank: 3, title: "a" },
    { url: "u2", rank: 2, title: "b" },
    { url: "u4", rank: 1, title: "d" },
  ]);
  assert.equal(changes[0]!.rank, 1);
  assert.equal(changes[0]!.change, "↑2");
  assert.equal(changes[1]!.change, undefined);
  assert.equal(changes[2]!.change, "新上榜");
  assert.equal(changes[3]!.change, "↓3");
  // 条目原样带回，调用方还要用 hover/url。
  assert.equal(changes[2]!.item.url, "u3");
});

test("rankChanges：空快照时全部是新上榜", () => {
  const changes = rankChanges([item("a", "u1", 1)], []);
  assert.equal(changes[0]!.change, "新上榜");
});

test("unseenUpdates：id@pubDate 去重，同一 mod 再更新仍会报", () => {
  assert.equal(updateKey({ id: "nexus-355", pubDate: 100 }), "nexus-355@100");
  const before = [item("nexus-355", "u355", 100)];
  const afterSame = [item("nexus-355", "u355", 100)];
  assert.deepEqual(unseenUpdates(afterSame, before.map(updateKey)), []);
  const afterNew = [item("nexus-355", "u355", 200)];
  const fresh = unseenUpdates(afterNew, before.map(updateKey));
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0]!.pubDate, 200);
});

test("unseenUpdates：保持上游顺序且不修改入参", () => {
  const items = [item("a", "u1", 1), item("b", "u2", 2), item("c", "u3", 3)];
  const fresh = unseenUpdates(items, ["b@2"]);
  assert.deepEqual(fresh.map((entry) => entry.id), ["a", "c"]);
  assert.equal(items.length, 3);
});

test("trackChanges：pubDate 变、info 变、缺失项保留旧基线", () => {
  const baseline: Record<string, TrackBaseline> = {
    a: { pubDate: 100, info: "Steam 2026-12-01 · Nexus v1" },
    b: { pubDate: 200, info: "Steam 2026-12-02 · Nexus v2" },
    missing: { pubDate: 300, info: "Steam 2026-12-03 · Nexus v3" },
  };
  const { changes, next } = trackChanges(
    [
      item("a", "u1", 100, "Steam 2026-12-01 · Nexus v1.1"), // info 变
      item("b", "u2", 201, "Steam 2026-12-02 · Nexus v2"), // pubDate 变
      item("new", "u4", 400, "Steam 2026-12-04"), // 无基线，不算变动
    ],
    baseline,
  );
  assert.deepEqual(changes.map((change) => change.item.id), ["a", "b"]);
  // 缺失项保留旧基线，不视为删除。
  assert.deepEqual(next.missing, baseline.missing);
  assert.deepEqual(next.a, { pubDate: 100, info: "Steam 2026-12-01 · Nexus v1.1" });
  // 新项进入基线。
  assert.deepEqual(next.new, { pubDate: 400, info: "Steam 2026-12-04" });
});

test("trackChanges：无变化时 changes 为空且 next 与基线一致", () => {
  const baseline: Record<string, TrackBaseline> = { a: { pubDate: 100, info: "x" } };
  const { changes, next } = trackChanges([item("a", "u1", 100, "x")], baseline);
  assert.deepEqual(changes, []);
  assert.deepEqual(next, baseline);
});
