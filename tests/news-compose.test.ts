/**
 * news-compose.test.ts —— src/news/compose.js 的两条消息拼装。
 *
 * 覆盖摘要条骨架（标题/导语/分组目录）、空分组省略、全部为空、失败分组降级、
 * 详情节点的前缀/序号/meta/摘要优先级/hover 回退、末行「站点名 #编号」与定位缺失省略、
 * 上游文本剥链接，以及追踪同构输出。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const { composeReport, composeTrack, reportHeader, siteRef } = await import("../src/news/compose.js");
import type { DigestEntry, DigestSection } from "../src/news/compose.js";

const date = new Date("2026-12-05T12:00:00Z"); // 北京时间 12 月 5 日

function entry(overrides: Partial<DigestEntry> & { title: string; url: string }): DigestEntry {
  return { ...overrides };
}

function reportSections(): DigestSection[] {
  return [
    {
      title: "Steam 热榜",
      status: "ok",
      entries: [
        entry({
          title: "Grind Tweaks",
          meta: "28 订阅",
          summary: "UI 与成长节奏调整的小型模组。",
          url: "https://steamcommunity.com/sharedfiles/filedetails/?id=3009055972",
        }),
        entry({ title: "MM2 UI Crash Guard", meta: "12 订阅", url: "https://example.com/2" }),
      ],
    },
    {
      title: "Nexus 更新",
      status: "ok",
      entries: [
        entry({
          title: "Spells of the Old Realms",
          meta: "v5.5.5",
          summary: "修复了围城战中的镜头抖动。",
          url: "https://www.nexusmods.com/mountandblade2bannerlord/mods/355",
        }),
      ],
    },
  ];
}

test("reportHeader：北京时间日期", () => {
  assert.equal(reportHeader(date), "【骑砍2 Mod 日报】12月5日");
  assert.equal(reportHeader(new Date("2026-12-05T17:00:00Z")), "【骑砍2 Mod 日报】12月6日");
});

test("摘要条骨架：标题 + 导语 + 分组目录（只列序号与标题）", () => {
  const digest = composeReport(reportSections(), { date, intro: "今日骑砍2 Mod 速览：两个小型修复。" });
  assert.ok(digest.summary.startsWith("【骑砍2 Mod 日报】12月5日\n\n今日骑砍2 Mod 速览：两个小型修复。"));
  assert.ok(digest.summary.includes("▍Steam 热榜（2）\n1. Grind Tweaks\n2. MM2 UI Crash Guard"));
  assert.ok(digest.summary.includes("▍Nexus 更新（1）\n1. Spells of the Old Realms"));
  // 目录不写 meta / 链接。
  assert.ok(!digest.summary.includes("28 订阅"));
  assert.ok(!digest.summary.includes("https://"));
});

test("导语为空时省略导语段，不留空行", () => {
  const digest = composeReport(reportSections(), { date });
  assert.ok(digest.summary.startsWith("【骑砍2 Mod 日报】12月5日\n\n▍Steam 热榜（2）"));
});

test("空分组（none/empty）整段省略", () => {
  const sections = reportSections();
  sections[1] = { title: "Nexus 更新", status: "none", entries: [] };
  const digest = composeReport(sections, { date });
  assert.ok(digest.summary.includes("▍Steam 热榜（2）"));
  assert.ok(!digest.summary.includes("Nexus 更新"));
  assert.equal(digest.details.length, 2);

  sections[1] = { title: "Nexus 更新", status: "empty", entries: [] };
  assert.ok(!composeReport(sections, { date }).summary.includes("Nexus 更新"));
});

test("全部为空：标题 + 今日暂无新内容，details 为空", () => {
  const digest = composeReport(
    [
      { title: "Steam 热榜", status: "none", entries: [] },
      { title: "Nexus 更新", status: "empty", entries: [] },
    ],
    { date, intro: "导语不该出现" },
  );
  assert.equal(digest.summary, "【骑砍2 Mod 日报】12月5日\n\n今日暂无新内容");
  assert.deepEqual(digest.details, []);
});

test("失败分组：标题写「获取失败」且不列条目；详情也有一条", () => {
  const digest = composeReport(
    [
      { title: "Steam 热榜", status: "ok", entries: [entry({ title: "A", url: "https://a" })] },
      { title: "Nexus 更新", status: "failed", entries: [] },
    ],
    { date },
  );
  assert.ok(digest.summary.includes("▍Nexus 更新（获取失败）"));
  assert.ok(!digest.summary.includes("今日暂无新内容"));
  assert.deepEqual(digest.details, ["Steam 热榜 · 1. A", "Nexus 更新\n获取失败"]);
});

test("只有失败组：不写「今日暂无新内容」", () => {
  const digest = composeReport([{ title: "Nexus 更新", status: "failed", entries: [] }], { date });
  assert.equal(digest.summary, "【骑砍2 Mod 日报】12月5日\n\n▍Nexus 更新（获取失败）");
  assert.deepEqual(digest.details, ["Nexus 更新\n获取失败"]);
});

test("详情节点：分组前缀 · 序号 · 标题（meta），摘要优先、末行只给「站点名 #编号」", () => {
  const digest = composeReport(reportSections(), { date });
  assert.deepEqual(digest.details, [
    "Steam 热榜 · 1. Grind Tweaks（28 订阅）\nUI 与成长节奏调整的小型模组。\nSteam #3009055972",
    "Steam 热榜 · 2. MM2 UI Crash Guard（12 订阅）",
    "Nexus 更新 · 1. Spells of the Old Realms（v5.5.5）\n修复了围城战中的镜头抖动。\nNexus #355",
  ]);
  // 摘要条与详情全文都不出现链接。
  for (const text of [digest.summary, ...digest.details]) assert.ok(!text.includes("http"));
});

test("标题译名：渲染为「原名（译名）」，缺失或同原名时不加括号", () => {
  const withZh = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [entry({ title: "Grind Tweaks", titleZh: "打磨调整", meta: "28 订阅", url: "https://a" })],
      },
    ],
    { date },
  );
  assert.ok(withZh.summary.includes("1. Grind Tweaks（打磨调整）"));
  assert.equal(withZh.details[0], "Steam 热榜 · 1. Grind Tweaks（打磨调整）（28 订阅）");

  const emptyZh = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [entry({ title: "Grind Tweaks", titleZh: "", url: "https://b" })],
      },
    ],
    { date },
  );
  assert.ok(emptyZh.summary.includes("1. Grind Tweaks"));
  assert.ok(!emptyZh.summary.includes("Grind Tweaks（"));
  assert.equal(emptyZh.details[0], "Steam 热榜 · 1. Grind Tweaks");

  const sameZh = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [entry({ title: "Grind Tweaks", titleZh: "Grind Tweaks", url: "https://c" })],
      },
    ],
    { date },
  );
  assert.equal(sameZh.details[0], "Steam 热榜 · 1. Grind Tweaks");
});

test("详情摘要优先于 hover；缺摘要时回退 hover 截 40 字", () => {
  const digest = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [
          entry({ title: "有摘要", summary: "模型摘要", hover: "不该出现的 hover", url: "https://example.com/1" }),
          entry({ title: "无摘要", hover: "描".repeat(60), url: "https://example.com/2" }),
          entry({ title: "都空", url: "https://example.com/3" }),
        ],
      },
    ],
    { date },
  );
  assert.equal(digest.details[0], "Steam 热榜 · 1. 有摘要\n模型摘要");
  assert.equal(digest.details[1], `Steam 热榜 · 2. 无摘要\n${"描".repeat(40)}`);
  assert.equal(digest.details[2], "Steam 热榜 · 3. 都空");
});

test("siteRef：按 host 精确匹配站点，编号取 ?id 或路径末段", () => {
  // Steam 的编号在 query。
  assert.equal(siteRef("https://steamcommunity.com/sharedfiles/filedetails/?id=3009055972"), "Steam #3009055972");
  // Nexus 的编号是路径最后一段。
  assert.equal(siteRef("https://www.nexusmods.com/mountandblade2bannerlord/mods/355"), "Nexus #355");
  // 不带 www 前缀的 Nexus 也认。
  assert.equal(siteRef("https://nexusmods.com/mountandblade2bannerlord/mods/11557"), "Nexus #11557");
  // 未知 host、非法 URL、取不到纯数字编号一律 undefined（绝不回退成裸域名）。
  assert.equal(siteRef("https://example.com/2"), undefined);
  assert.equal(siteRef("not a url"), undefined);
  assert.equal(siteRef("https://www.nexusmods.com/mountandblade2bannerlord/mods/abc"), undefined);
  assert.equal(siteRef("https://steamcommunity.com/sharedfiles/filedetails/"), undefined);
  // ?id 非纯数字不能当编号，若路径末段有纯数字则用路径。
  assert.equal(siteRef("https://steamcommunity.com/sharedfiles/filedetails/123/?id=abc"), "Steam #123");
  assert.equal(siteRef("https://steamcommunity.com/sharedfiles/filedetails/?id=abc"), undefined);
});

test("定位信息不可得：详情省略该行，标题行照常存在", () => {
  const digest = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [
          entry({ title: "未知站点", summary: "摘要", url: "https://example.com/2" }),
          entry({ title: "非法链接", url: "not a url" }),
          entry({ title: "编号非数字", url: "https://www.nexusmods.com/mountandblade2bannerlord/mods/abc" }),
        ],
      },
    ],
    { date },
  );
  assert.deepEqual(digest.details, ["Steam 热榜 · 1. 未知站点\n摘要", "Steam 热榜 · 2. 非法链接", "Steam 热榜 · 3. 编号非数字"]);
  for (const text of [digest.summary, ...digest.details]) assert.ok(!text.includes("http"));
});

test("上游文本剥链接：标题/hover/摘要/导语里的链接与裸域名不残留", () => {
  const digest = composeReport(
    [
      {
        title: "看 https://x.com/a 的模组",
        status: "ok",
        entries: [
          entry({
            title: "正常标题",
            titleZh: "译名见 www.foo.com/b",
            summary: "详情 https://x.com/a。",
            hover: "备用 www.foo.com/b",
            url: "https://steamcommunity.com/sharedfiles/filedetails/?id=1",
          }),
        ],
      },
    ],
    { date, intro: "导语 https://x.com/a 结束" },
  );
  // 链接被剥掉，残留句号/双空格被清理。
  assert.ok(digest.summary.includes("导语 结束"));
  assert.ok(!digest.summary.includes("http"));
  assert.ok(!digest.summary.includes("www."));
  assert.equal(
    digest.details[0],
    "看 的模组 · 1. 正常标题（译名见）\n详情\nSteam #1",
  );

  // 剥链接只清剥掉位置的残留标点，不影响句子里合法的标点。
  const mixed = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [
          entry({
            title: "快看！https://x.com/a！",
            summary: "修复了A（https://steamcommunity.com/x）。其余照旧！",
            url: "https://steamcommunity.com/sharedfiles/filedetails/?id=1",
          }),
        ],
      },
    ],
    { date },
  );
  assert.ok(mixed.details[0]?.includes("快看！"));
  assert.ok(mixed.details[0]?.includes("其余照旧！"));
  assert.ok(!mixed.details[0]?.includes("http"));
  // 剥链接留下的空壳括号与多出的空格都被清掉，句子自身的 `！`/`。` 保留。
  assert.ok(!mixed.details[0]?.includes("（ ）"));
  assert.ok(mixed.details[0]?.includes("修复了A。其余照旧！"));

  // 中文后无空格直接跟域名也要剥（实测曾漏剥）。
  const noSpace = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [
          entry({
            title: "E",
            summary: "详情见www.foo.com/b",
            url: "https://steamcommunity.com/sharedfiles/filedetails/?id=1",
          }),
        ],
      },
    ],
    { date },
  );
  assert.ok(!noSpace.details[0]?.includes("www."));
  assert.ok(!noSpace.details[0]?.includes("foo.com"));
  assert.ok(noSpace.details[0]?.includes("详情见"));

  // 同一行多个裸域名必须全部剥掉（曾因 $1 消费前置字符而漏剥第二个）。
  const multi = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [
          entry({
            title: "F",
            summary: "a www.foo.com www.bar.com b",
            url: "https://steamcommunity.com/sharedfiles/filedetails/?id=1",
          }),
        ],
      },
    ],
    { date },
  );
  assert.ok(!multi.details[0]?.includes("www."));
  assert.ok(!multi.details[0]?.includes("foo.com"));
  assert.ok(!multi.details[0]?.includes("bar.com"));
});

test("无链接的原文不被处理，原本的空括号也保留", () => {
  const digest = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [
          entry({
            title: "标题（ ）",
            summary: "含义不明的括号（ ）。",
            url: "https://steamcommunity.com/sharedfiles/filedetails/?id=1",
          }),
        ],
      },
    ],
    { date },
  );
  assert.ok(digest.details[0]?.includes("标题（ ）"));
  assert.ok(digest.details[0]?.includes("含义不明的括号（ ）。"));
});

test("无链接的文本原样保留，句末标点不被清理", () => {
  const digest = composeReport(
    [
      {
        title: "Steam 热榜",
        status: "ok",
        entries: [entry({ title: "Grind Tweaks", summary: "调整了成长节奏。", url: "https://steamcommunity.com/sharedfiles/filedetails/?id=1" })],
      },
    ],
    { date, intro: "今日速览。" },
  );
  assert.ok(digest.details[0]?.includes("调整了成长节奏。"));
  assert.ok(digest.summary.includes("今日速览。"));
});

test("composeTrack：无导语，结构同日报", () => {
  const digest = composeTrack([
    {
      title: "Mod 更新",
      status: "ok",
      entries: [
        entry({
          title: "RTS Camera",
          meta: "Steam 2026-12-03 · Nexus v5.5.6",
          summary: "版本号提升，主要改动为修复相机切换崩溃。",
          url: "https://www.nexusmods.com/mountandblade2bannerlord/mods/11557",
        }),
      ],
    },
  ]);
  assert.equal(
    digest.summary,
    "【Mod 更新提醒】\n\n▍Mod 更新（1）\n1. RTS Camera",
  );
  assert.deepEqual(digest.details, [
    "Mod 更新 · 1. RTS Camera（Steam 2026-12-03 · Nexus v5.5.6）\n版本号提升，主要改动为修复相机切换崩溃。\nNexus #11557",
  ]);
});

test("composeTrack：全部为空时同样只有标题 + 今日暂无新内容", () => {
  const digest = composeTrack([{ title: "Mod 更新", status: "none", entries: [] }]);
  assert.equal(digest.summary, "【Mod 更新提醒】\n\n今日暂无新内容");
  assert.deepEqual(digest.details, []);
});
