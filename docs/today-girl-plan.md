# 今日女友（TODAY_GIRL）实现计划

状态：oracle 审核后修正版（2026-11-30，v2）

## 1. 目标行为

每天，按**人**发放一次「今日女友」：

1. 某人当天在 `TODAY_GIRL_GROUPS` 里的**第一条**消息到达时触发（跨群按人去重：同一天同一个人只拿一份）。
2. 触发后从「女性人物描述标签库 v8」随机采样出生图素材：**英文 tag 串 / 中文六段描述 / negative** + 随机 style（可配列表）+ 随机配方（photo / fullbody 之一，可配列表）。
3. 三件套 + 风格正文一起交给**导演 LLM**（现有 `gen/director.ts`），按 `GEN_DIRECTOR_PROMPT` 改写成最终英文生图提示词；导演失败回退中文直拼。
4. 出图（现有 `gen/client.ts` 全局串行队列，无参考图）→ 群里发一条 **引用触发消息** 的 `[reply(触发消息), TODAY_GIRL_TEXT, 图片(base64)]`（不再 @ 发言人；配文支持昵称变量 `{name}`，默认 `{name}宝，今日份的女友，只此一日～`）。
5. 记当日档案（文字，不落图片）。本批发言人里有当日档案的人，其档案进入**回复模型**上下文（不进 decider、不进记忆）。

配额：**每群 × 时间段** 各自限额（默认各群相同，由 `TODAY_GIRL_QUOTA` 定义；`TODAY_GIRL_<n>_GROUPS` / `TODAY_GIRL_<n>_QUOTA` 可给个别群换独立配额，见 §9）。配额耗尽则该群该时段不再发放；未建档的人在其他群/时段仍可触发。

「日」= `Asia/Shanghai`，`TODAY_GIRL_DAY_START_HOUR`（默认 4）为切日点：04:00 之前算前一天。

## 2. 资产：标签库

- 解压 `女性人物描述标签库_v8.zip`（仓库根，未跟踪）→ `assets/today-girl-v8/`（**受版本控制**）：
  `library_v8/*.csv`（51 个）、`axes.json`、`conflicts.csv`、`blockers.csv`、`zh_fix.csv`、`README.md`（数据说明留档）。
- **删除仓库根的 zip**（解压后的 CSV 是真源，不留双份）。
- **不保留 `tools/sample.py`**：留两套采样实现必然分叉；TS 采样器是唯一实现，README 注明来源与"已 TS 复刻"。
- 读取路径相对 **cwd**（与 `GEN_STYLE_DIR` 同一约定）。生产是 SEA 单文件 + `WorkingDirectory=/home/huanzze/Dev/qqbot`，所以更新库 = 拉仓库 + 重启。README/AGENTS 明确写出。

## 3. 采样器：`src/gen/tags.ts`

```ts
export type TagRecipe = "photo" | "portrait" | "fullbody" | "scene";
export type TagSample = { recipe: TagRecipe; seed: number; tags: string; zh: string; negative: string };
export type TagLibrary = {
  recipes(): TagRecipe[];
  sample(recipe: TagRecipe, seed: number): TagSample;   // 内部用 mulberry32(seed) 复现（TS 内部自洽）
};
export class TagLibraryError extends Error {}
export function loadTagLibrary(dir: string): TagLibrary;  // 启动即扫描校验，坏数据抛错
```

必须逐条对齐 `sample.py`（参考实现，不随仓库分发）：

- **只读 `library_v8/*.csv`，跳过 `00_*` 前缀**（`00_目录.csv`）。当前库 **51 个 CSV**。
- **不按任何列过滤**：`角色`/`是否废弃`/`层级`/`原小类`/`冲突`/`标签页`/`使用量` 全不参与（`是否废弃=是` 的 8 行照 sample.py 一样进池）。这是**有意偏差的话必须写进 README**；当前决定：照搬不过滤。
- `档位=explicit` 仍照 sample.py 过滤（当前库 0 行，等于无行为差异）。
- 只用列：`轴`/`子类`/`标签`/`中文译名`/`审美`。
- **剥 UTF-8 BOM**（源 CSV 是 `utf-8-sig`）；支持双引号转义。
- 审美加权 `good 3.0 / ok 1.0 / weak 0.35`；`CRITICAL` 只保留 6 个守审美的轴（`body_type`/`skin_tone`/`face`/`eye_color`/`art_style`/`pose`）优先 good 池，其余外观轴（`eye_shape`/`hair_color`/`hair_style`/`expression`/`makeup`/`lighting`/`palette`/`gaze`）走加权抽样（**有意偏差**：原 14 轴 good 优先会把脸锁成同一张）；`conflicts.csv` 硬冲突消解；`blockers.csv` 依赖禁用；服装分支互斥（`outfit_set` XOR `tops+bottoms`）；`pick()` 的子类均衡（最大子类占比 >35% 时先随机选子类，`rng.choice(sorted(by_sub))` 顺序照搬）；配饰在基础条之外再额外抽 `rng.randint(0, 2)` 条（共 1–3 条）且同子类不重复（并入 tags 尾部与 zh「佩戴」段，**不外露明细**）。
- **RNG 消耗顺序照搬**（`take()` 对 p=0.0 的轴也消耗一次 `rng.random()`），TS 用 mulberry32。
- **RNG 不跨语言互通**：mulberry32 ≠ Python MT19937 + `random.choices`，同 seed 与 `sample.py` 输出**不会一致**；README 注明「已 TS 复刻、seed 只保证 TS 内部自洽」。
- **tags 串固定首尾**：`1girl, solo` … `best quality, highres, natural skin texture`（已去掉 `detailed face`）；轴序用 `ZH_ORDER`。
- **`to_zh` 六段逻辑完整移植**：本体（身材/比例/肌肤 + 脸型/发色+发型补「发型」/眼部）、妆容神情、服装（`outfit_set` 与 上装+下装 分支、袖型/领型/腿足/鞋/图案/配饰「佩戴A、B」）、姿态动作、环境光线、镜头风格；外壳「一位…的东方女性」+ `。` 连接；`zh_fix.csv` 修译名**必须保留**（它直接决定注入上下文的中文质量）。
- `negative` 为库内全局常量（见 sample.py `NEGATIVE`；仓库版移出 `asymmetric eyes` / `shiny skin` / `heavy makeup` / `harsh shadows`，避免与多样性标签互殴）。
- **有意偏差（必须写进 README）**：`background`（photo 0.1 / fullbody 0.15）与 `interaction`（scene 0.15）的概率**置 0**。`sample.py` 确实抽这两轴，我们为了让出图保持单人、背景干净而裁掉；条目保留、`take()` 仍消耗一次随机数（RNG 顺序不变）。
- 不做 `only`/`boost`（CLI 玩具，有意舍弃，README 注明）。
- `axes.json` 必查但**不参与采样语义**（sample.py 载入未用），只做完整性校验。
- 启动校验（`exit(1)`，不静默）：目录缺失/非目录、`axes.json` 坏、CSV 头不符、某轴为空、`conflicts/blockers/zh_fix` 解析失败。
- **`negative` 不会传给生图 API**（`buildGenerationBody` 只有 prompt）；它只作为「需要避免」段喂导演、被融合进正向提示词。README 写明。

## 4. 日切与配额（纯逻辑，可单测）

`src/today-girl/day.ts`
```ts
export function dayKey(now: number, startHour: number): string;      // "YYYY-MM-DD"（Asia/Shanghai，4 点切日）
export function slotIndexOf(now: number, startHour: number, slots: QuotaSlot[]): number; // -1 = 不在任何时段
```
`src/today-girl/quota.ts`
```ts
export type QuotaSlot = { startMinute: number; endMinute: number; count: number; label: string };
export function parseQuota(raw: string): QuotaSlot[];   // "08:00-12:00:3,12:00-18:00:3"；非法即抛
```
- 语法 `HH:MM-HH:MM:COUNT`，逗号分隔；`endMinute` 可写 `24:00`（=1440）。
- 区间为**贪心顺序**：第 i 个时段覆盖 `[start, end)`；时段必须**按序、不重叠、均在 00:00–24:00 内**，否则启动报错（不静默忽略）。
- 不在任何时段的分钟数 → 配额 0（`slotIndexOf` 返回 -1）。

## 4.5 竞态与日切（v2 修正，必须实现）

- **per-person in-flight claim**：`run` 入口第一个 `await` 之前，做一段**无 await 的同步区**：
  `has(qq)` 复查 → `Set<number>` claim（已 claim 直接返回）→ `reserveQuota`。
  Node 单线程下同步区天然原子，不需要锁。
  （实现时未额外做「`record` 前再复查 `has`」：claim 保证同一 QQ 只有一个 run 走到 `record`，复查分支不可达。）
- **读路径惰性轮转**：算出 `dayKey` 后立刻比对 `archive.day`，不等写操作：
  不一致就同步「内存清空 + 落新文件 + 删旧文件」。读写都走同一个「确保是今天」入口。
- **启动只加载当日文件**：`<dayKey>` 之外的 `.json` 只归档删除，绝不入内存。

## 5. 档案：`src/today-girl/archive.ts`

文件：`data/today-girl/<dayKey>.json`（内存为唯一权威，文件只做重启恢复；兼任「谁已领过」「各群各时段已用配额」）

```json
{
  "day": "2026-11-30",
  "people": {
    "12345": { "qq": 12345, "name": "群名片", "groupId": 2167078726, "style": "…", "recipe": "photo",
               "seed": 42, "tags": "…", "zh": "…", "prompt": "导演最终英文提示词", "createdAt": 1790000000000 }
  },
  "quota": { "2167078726": { "480": 1, "720": 0 } }
}
```
- **配额按时段起点分钟（`startMinute`）为键存 used**，不按下标：`TODAY_GIRL_QUOTA` 热重载改了时段定义后，未匹配的时段从 0 起算，已用计数不会静默安到错误时段。
- 图片**不落盘**。
- **落盘用同步写**（`writeFileSync` + `renameSync`，`0o600`）：单文件、约 1KB/人，阻塞可忽略（在后台 run 里，不在 WS 回调热路径），换来「已发图未落盘→重启重发」窗口归零。写失败只 warn。
- 启动与每次轮转扫描 `data/today-girl/`，删除**非当前 dayKey** 的 `.json`（隔日即删，无定时器）；启动只加载当日文件。
- 文件损坏或**读取失败**（除 `ENOENT`）→ warn + 改名 `<name>.corrupt-<ts>` 归档 + 按空档案继续工作（可见、不静默、不停摆）。读取失败也必须改名：否则紧随其后的 `persist()` 会直接覆盖原文件，当日数据不可逆丢失且无证据。目录清理在读取前执行，顺带删 `.json.corrupt-*` 与崩溃残留的 `.json.<pid>.tmp`（跳过本进程当前 tmp）；该目录不支持多进程并发写同一档案。
- 提供：`has(qq)`、`get(qq)`、`describe(pending) → string[]`（仅本批发言人、虚构声明）、`reserveQuota(groupId, slotStartMinute, limit) → boolean`、`record(entry)`、`ensureDay(dayKey)`（惰性轮转入口）。
- 配额语义：**该群该时段的「发放尝试次数」上限**，预扣不回滚（失败的尝试确实占了全局生图队列容量）；失败后此人无档案，下一条消息会再次触发并再扣一次，日志必须可见。

## 6. 触发：放进 `RuntimeDeps.todayGirl`，在 `runtime.handle` 里调用

集成点只有一处：`RuntimeDeps` 增加 `todayGirl?: TodayGirl`，`ChatRuntime.handle()` 在白名单与自身检查之后、组装记录之前调 `this.deps.todayGirl?.handle(event)`。

- **过滤只有一份**：群 ∩ `BOT_GROUPS`、电源开关、bot 自身、封禁（index 层早退）都沿用 runtime 既有逻辑；today-girl 不复制、不再查名单来源。
- 触发条件：`event.message_type === "group"` 且在生效群内。
- `handle` 同步返回，后台 `void this.run(...)`（run 内部 catch，不产生未处理拒绝）。

`run` 步骤（v2）：

1. `ensureDay(dayKey)`（惰性轮转，见 §4.5）；`slotIndexOf` < 0 → info 跳过（不在配额时段）。
2. **同步区（无 await）**：`has(qq)` → in-flight claim → `record` 前复查占位；`reserveQuota(groupId, slot.startMinute, slot.count)` 失败 → info 跳过（每个群每个时段只记一次，之后静默）。
3. 采样（recipe + style 随机）→ `styles.read(style)` → **`reserve()` 先占生图队列名额**（`QueueFullError` 无 ticket，直接 warn 返回，不调导演）→ 导演（失败回退直拼）→ `generate`。
4. **出图成功即建档**（发送失败不删档案）。
5. 发送 `[reply(触发消息), TODAY_GIRL_TEXT, image]`；`TODAY_GIRL_TEXT` trim 为空则 `[reply, image]`。发送失败只 warn。
6. 全程不写会话历史、不归零 `sinceBot`、不参与记忆学习（引用段只用于标识触发本次生成的那条消息，与 welcome 的 @ 结构不同）。

## 7. 注入回复模型：`ReplyContext.todayGirl?: string[]` + `todayGirlPrompt?: string`

### 7.1 画像段（`todayGirl`）

- `runtime.reply()` 里调 `deps.todayGirl?.describe([...pending])`（**只取本批 `pending`**，被 @ 的人不算——与「触发=第一次发言」同口径），放进 `ReplyContext` 新字段。`records` 是模型窗口，会带出前几批的人，不用。
- `buildSystemPrompt` 新增独立段落（位置：记忆之后、materials 之前）：
  ```
  今天的「一日画像」（系统按标签库随机生成，纯属虚构，不是对方的真实信息，不得据此断言或调侃其外貌/身份）：
  - 昵称（QQ 12345）：风格 chinese_aesthetic；画像：一位身材纤细，白皙肌肤，黑发长直发的东方女性。…
  ```
- 每人一行；`zh` 截断 `TODAY_GIRL_NOTE_MAX_CHARS`（默认 300）。
- 无档案则整段消失。
- **不进 decider**（`gate.buildState` 结构性读不到），**不进记忆**（`memory.learn` 只读 `ChatRecord`）。
- 已知残余：模型把画像复述进回复后，该回复会进历史/记忆——虚构声明是缓解，不消除。

### 7.2 功能说明段（`todayGirlPrompt`，`TODAY_GIRL_PROMPT`）

动机：模型原先完全不知道这个功能存在，被问「这是什么图 / 谁画的 / 为什么发我」只能瞎猜。

- `TodayGirl.activeIn(groupId)`：`TODAY_GIRL_ENABLED` 与生效群（`TODAY_GIRL_GROUPS` 空则回退 `BOT_GROUPS`）判定的**唯一来源**；`handle()` 与 `runtime.reply()` 都调它，`handle` 不再单独查 `enabled`。
- `runtime.reply()`：`session.scope === "group" && target.groupId !== undefined && activeIn(groupId)` 时传 `config.todayGirl.prompt`。**私聊不注入**（功能只作用于群）；**强制生图轮（`forcedImage`）不注入**——那轮被要求「只画图、不写正文」，塞「会出图发到群里」的机制说明会诱导它写解释。
- **与本批 `pending` 的画像段相互独立**：即使本批没人拿到画像，只要该群启用就注入，否则「模型知道有这个机制」这件事只在恰好有人领到画像时才成立。
- 内置默认 `DEFAULT_TODAY_GIRL_PROMPT` 只给事实 + 与画像段同措辞的护栏（「纯属虚构，不是对方的真实外貌或身份，不得据此断言或调侃其外貌/身份」），**不写行为指令**——本项目约定内置提示词只给事实，写规则模型会照抄。
- `buildSystemPrompt` 中位置：记忆段之后、「一日画像」段之前。
- 同样**不进 decider / 不进记忆**（`todayGirlPrompt` 只在 `ReplyContext` 里，`ChatRecord` 不加字段）。

## 8. 导演扩展：`src/gen/director.ts`（隔离，不动现有两条路径）

- `DirectorInput` 增可选 `tags?: string`、`negative?: string`。
- **只有传了 `tags`/`negative` 时才走独立模板**（user 文本含「英文标签」「需要避免」段），否则现 user 文本逐字节不变。
- **只有带新字段时才用独立默认 system prompt**（`DEFAULT_TODAY_GIRL_DIRECTOR_PROMPT`，四段说明）；现有 `DEFAULT_DIRECTOR_PROMPT` 一字不改，`generate_image` 与入群欢迎图零漂移；用户自定义的 `GEN_DIRECTOR_PROMPT` 继续只作用于旧路径，今日女友用它自己的默认（可再加 `TODAY_GIRL_DIRECTOR_PROMPT` 覆盖，留空用内置默认）。
- `buildFallbackPrompt(styleText, userPrompt, tags?, negative?)`：按段拼，末尾 `需要避免：…`；缺段整段消失（兼容两个旧调用点）。
- `shouldSkipDirector` 不变（今日女友无参考图，永不跳过）。

## 9. 配置（`src/config.ts` 的 `todayGirl`）

| 变量 | 默认 | 热生效 | 说明 |
| --- | --- | --- | --- |
| `TODAY_GIRL_ENABLED` | false | 重启 | 总开关（组件实例启动期创建） |
| `TODAY_GIRL_GROUPS` | 空 | 热 | 生效群；与编号组群取并集；空且无编号组时回退 `BOT_GROUPS`；启动期必须 ⊆ `BOT_GROUPS` |
| `TODAY_GIRL_<n>_GROUPS` | 空 | 热 | 编号组（可跳号、按编号升序）的群号；与 `TODAY_GIRL_<n>_QUOTA` 成对；只覆盖配额 |
| `TODAY_GIRL_<n>_QUOTA` | 空 | 热 | 该编号组群的配额；未覆盖的群用 `TODAY_GIRL_QUOTA` |
| `TODAY_GIRL_DAY_START_HOUR` | 4 | 重启 | 切日点（整数 0–23） |
| `TODAY_GIRL_QUOTA` | 空 | 热 | 默认配额 `HH:MM-HH:MM:COUNT` 逗号分隔；启用时必填且至少一个 count>0 |
| `TODAY_GIRL_STYLES` | 空 | 热 | 风格名列表（`list()`，逗号/空白）；空→`GEN_DEFAULT_STYLE`→风格库首项；每次随机取一 |
| `TODAY_GIRL_RECIPES` | `photo` | 热 | 配方列表（`list()`）；每次随机取一 |
| `TODAY_GIRL_TEXT` | `{name}宝，今日份的女友，只此一日～` | 热 | 配文；支持昵称变量 `{name}`（任意位置/多次，缺失置空）；trim 空则只发图 |
| `TODAY_GIRL_NOTE_MAX_CHARS` | 300 | 热 | 注入上下文的画像截断 |
| `TODAY_GIRL_DIR` | `data/today-girl` | 重启 | 档案目录 |
| `TODAY_GIRL_TAG_DIR` | `assets/today-girl-v8` | 重启 | 标签库目录（启动装载） |
| `TODAY_GIRL_DIRECTOR_PROMPT` | （内置默认） | 热 | 今日女友专用导演 system 提示词；留空用内置四段默认 |
| `TODAY_GIRL_PROMPT` | （内置默认） | 热 | 给回复模型看的功能说明；按群注入（私聊与强制生图轮不注入） |

均为「相对 cwd」。

运行期口径：生效群由 `config.todayGirl.effectiveGroups` 现读（`buildConfig` 里的 `effectiveTodayGirlGroups` 派生）：`TODAY_GIRL_GROUPS` 非空则并上编号组群；为空且有编号组时**只用编号组群、不回退 `BOT_GROUPS`**；两者都空才回退。**「含 `BOT_GROUPS` 外的项就取交集并 warn」不实现**：启动与 `/重载` 都直接拒绝（`config-validate` 报错），运行期不可能出现越界项，再加一条不可达分支没有意义。配额按群解析（覆盖 ?? 默认），`TodayGirl.slots(groupId)` 的缓存按签名（默认串 + 各群覆盖）失效。

## 10. 校验（`config-validate.ts` + `index.ts`）

`TODAY_GIRL_ENABLED=true` 时全部满足才启动，否则 `exit(1)`（沿用项目「不静默失效」）：
- `GEN_ENABLED=true`（复用生图后端与风格库）。
- `TODAY_GIRL_QUOTA` 解析成功、至少一个 count>0。
- 编号组：`_GROUPS` 与 `_QUOTA` 都非空且 `_GROUPS` 至少一个合法群号；`_QUOTA` 解析成功且至少一个 count>0；群在 `BOT_GROUPS` 内；同一群不能被两个编号组认领。任一不满足即错误（`config.todayGirl.quotaProblems` → `validateConfig`），覆盖默认组不算冲突。
- `TODAY_GIRL_STYLES` 每项都在风格库；`TODAY_GIRL_RECIPES` 每项在 `recipes()` 内。
- 生效群（回退后）非空，且 ⊆ `BOT_GROUPS`。
- `TODAY_GIRL_DAY_START_HOUR` 为 0–23 整数；`TODAY_GIRL_NOTE_MAX_CHARS > 0`。
- `TODAY_GIRL_DIR`/`TODAY_GIRL_TAG_DIR` 非空；标签库装载成功。
- `RESTART_ONLY_KEYS` 增加：`TODAY_GIRL_ENABLED`、`TODAY_GIRL_DAY_START_HOUR`、`TODAY_GIRL_DIR`、`TODAY_GIRL_TAG_DIR`。

## 11. 测试（新增 `tests/today-girl-*.test.ts`）

- `day`：0 点/4 点切日、03:59→前一天、04:00→当天、月末/年末跨日、上海时区与 UTC 输入。
- `quota`：合法解析、重叠/乱序/越界/非数字/count≤0 报错、分钟归属与 `-1`、跨 04:00 的时段。
- `tags`：真实资产上四配方均抽得出、必抽轴齐备、tags 以 `1girl, solo` 开头并以固定尾结尾、zh 以「一位」开头、negative 非空；同 seed 同结果（TS 内部）；坏目录（空/缺 axes.json/CSV 头错）抛 `TagLibraryError`；BOM 剥离；`00_*` 跳过；tags 永不含配方外轴（内衣/暴露度/身体状态/互动/背景/画幅/头部非人特征）。
- `archive`：首读写、损坏归档、隔日文件清理、启动只加载当日文件、配额按时段起点为键（热重载改时段后计数不错位）、超限返回 false。
- `today-girl`：同人跨群并发只发一份（in-flight claim）、04:00 后读路径轮转（昨日档案不拦人）、配额耗尽不再触发。
- `gen-director.test.ts` 扩展：旧调用点 user 文本逐字节不变；带 `tags`+`negative` 时走独立模板；`buildFallbackPrompt` 新旧参数。
- `reply.test.ts` 扩展：`todayGirl` 段落在场/缺席；虚构声明在场；截断生效；只取 `pending`；`todayGirlPrompt` 在场/缺席。

## 12. 文档

- `README.md`：新增「今日女友（可选）」章节 + 变量表 + 与 welcome 的差异（不带头像、配额、档案）+ 三条部署/口径说明（BOM、`00_*`、SEA 依赖 cwd 下 `assets/today-girl-v8/`）。
- `AGENTS.md`：新增条目（触发口径、配额、日切、档案权威与竞态、注入边界、导演四段隔离扩展、资产随 cwd 部署、RNG 不跨语言互通）。
- `.env.example`：新增 `TODAY_GIRL_*` 段落（含配额语法示例）。
- `docs/today-girl-plan.md`：保留为设计留档。

## 13. 风险与取舍（已定）

- 独立旁路 → 可能与 gate 文字回复先后交错（已确认接受）。
- 配额 = 每群每时段「尝试次数」上限，预扣不回滚；失败后此人可再触发并再扣。
- 无参考图 → 不下载头像，不涉及 `GEN_DIRECTOR_BASE_URL` 的带图例外。
- 档案只存文字：模型看不了图，图片是即时产物。
- 时段允许跨 04:00 切日点（如 02:00–06:00），届时轮转会中途清零配额——合理语义，文档写明。

## 14. 可观测性（必须逐条有日志）

触发成功（seed/recipe/style/群/时段）、每个跳过原因（已建档 / in-flight 冲突 / 不在时段 / 配额耗尽 / 队列满 / 群不在名单）、导演回退、出图失败、发送失败、落盘失败、损坏归档、惰性轮转。
