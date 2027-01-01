# 女性人物描述标签库 v8.1

面向**写实人像生图**的正交槽位库。从 Danbooru 系插画标签重构而来，并加了一层**中国大众审美审计**。

---

## 一、为什么要有 v8.1

v8 解决了「结构」问题：50 个正交轴、零跨轴重复、冲突矩阵、子类均衡。
但实拍验证暴露出第二个问题：**结构正确 ≠ 出图好看**。

抽样生成的图出现了：偏胖体型、苍白病态肤色、紫瞳、黑眼圈、惊愕表情、凌乱头发、手持啤酒、旋转木马背景。

根因很明确：**Danbooru 是插画站，它的 tag 语义锚点是「动漫」，不是「照片」**。

| 标签 | 动漫语义 | 写实语义 |
|---|---|---|
| `bags_under_eyes` | 可爱的疲惫感 | 憔悴、黑眼圈 |
| `plump` | 丰腴可爱 | 超重 |
| `pale_skin` | 白皙 | 病态惨白 |
| `wide-eyed` | 惊讶 | 惊恐呆滞 |
| `purple_eyes` | 异色瞳萌点 | 戴美瞳的怪人 |

v8.1 的处置不是简单删词，而是**在每条记录上加一个审美档位，并重写抽样策略**。

---

## 二、四个审美档位

全库每条记录带 `审美` 字段：

| 档位 | 含义 | 抽样权重 | 条数 |
|---|---|---|---|
| `good` | 东亚写实审美的正向词 | 3.0 | 654 |
| `ok` | 中性、可用 | 1.0 | 218 |
| `weak` | 可用但易跑偏 | 0.35 | 388 |
| `ban` | 移出主库，归档可查 | 0 | 3,910 |

`ban` 的判据只有一条：**会不会让图变丑或变怪**。不是内容分级。

被判 ban 的六类：

1. **语域错配**——只对插画成立的词：`*_pupils` 符号瞳、颜文字、简笔五官（`dot_nose`）、梗表情（`troll_face`、`kubrick_stare`）
2. **猎奇**——`intestine_hair`（肠发）、`snake_hair`、`blood_in_hair`、`tail`、`wings`、`tentacles`
3. **审美减分**——`plump`、`pale_skin`、`bags_under_eyes`、`tanlines`、`tattoo`、`muscular_female`、`broad_shoulders`
4. **负向表述**——`unworn_necktie`（未佩戴的领带）、`no_choker`、`adjusting_scarf`
5. **场景不适**——`morgue`（太平间）、`prison`、`graveyard`、`refinery`、`bunker`
6. **运动项目/事件**——`tennis`、`la_liga`、`wedding`、`dating`（进提示词只会让人拿球拍站球场）

被 ban 的条目已从仓库剥离。如需回溯某条为何被删，见 `女性人物描述标签库_v8_构建链存档.zip` 内的 `_quarantine/aesthetic_ban.csv`（含理由与使用量）。

---

## 三、补充了 121 条正向审美词

原库最大的缺口：**它没有「美」的词**。

Danbooru 有 243 万次 `blue_eyes`，但没有 `almond_eyes`（杏眼）、`double_eyelids`（双眼皮）、`fair_skin`（白皙）、`air_bangs`（空气刘海）——这些东亚写实人像的核心词在插画站不存在。

首批手工补入 121 条，已并入各轴 CSV 并标 `good`：

| 轴 | 补充示例 |
|---|---|
| 肤色 | `fair_skin` `porcelain_skin` `dewy_skin` `luminous_skin` |
| 脸型 | `oval_face`（鹅蛋脸）`v_shaped_jaw` `soft_jawline` `small_face` |
| 眼型 | `almond_eyes`（杏眼）`double_eyelids` `monolid` `hooded_eyes`（内双）`aegyo_sal`（卧蚕） |
| 表情 | `gentle_smile` `faint_smile` `calm` `serene` `soft_gaze` |
| 体型 | `slim` `slender` `average_build` `willowy` |
| 发型 | `straight_long_hair`（黑长直）`air_bangs` `see_through_bangs` `tucked_hair` |
| 妆容 | `natural_makeup` `clean_makeup` `dewy_makeup` `peach_makeup` `soft_makeup` |
| 光照 | `soft_lighting` `natural_light` `golden_hour` `diffused_light` `window_light` |
| 摄影 | `portrait_photography` `editorial_photography` `film_photography` `85mm_lens` |
| 气质 | `elegant` `graceful` `gentle_lady` `girl_next_door` `intellectual` `innocent_look` |

---

## 四、四套配方：不再「每个 CSV 抽一个」

「每类抽一条」是错误用法，会同时犯三个错：把叠加轴当单选轴、让 20 多条修饰互相稀释、把词数推到模型注意力预算外。

正确做法是**按任务定配额**：

| 配方 | 用途 | 必抽轴 | 总量 |
|---|---|---|---|
| `photo` | 写实人像（默认） | 体型·肤色·发色·发型·瞳色·眼型·表情·姿态·视线·空间·光照·景别·画风 | 14–18 |
| `portrait` | 头像 / 证件照 | 肤色·脸型·发色·发型·瞳色·眼型·表情·妆容·视线·景别 | 10–13 |
| `fullbody` | 全身立绘 / 角色卡 | 上表 + 比例 + 服装三件套 | 15–20 |
| `scene` | 场景叙事 | 人物 5 项 + 空间 + 光照 + 动作 | 13–17 |

```bash
python tools/sample.py                       # 默认 photo
python tools/sample.py --recipe portrait     # 头像
python tools/sample.py --recipe fullbody     # 全身
python tools/sample.py --recipe scene        # 场景
```

---

## 五、抽样器的四条硬约束

1. **关键轴优先 good 池（仓库版已按多样化调整）**：仅体型、肤色、脸型、瞳色、画风、姿态 6 个守审美轴只在 `good` 里抽（good 用尽才降级）；发色、发型、表情、妆容、光照、色调、视线、眼型改按审美权重抽样（`good 3.0 / ok 1.0 / weak 0.35`），避免「今日女友」的脸千篇一律。
2. **服装分支互斥**：`outfit_set`（成套）与 `tops + bottoms`（上装下装）二选一，不会出现「唐装配袴」。
3. **组合常识冲突**：`turtleneck × collared_shirt`、`closed_eyes × looking_at_viewer`、`sitting × walking` 等 37 条规则强制消解。
4. **子类均衡**：配饰先在子类（耳/发/颈/手/帽/包）间均匀选，再在子类内按审美加权，避免「每次出图都戴帽」。

---

## 六、输出三件套

```bash
python tools/sample.py --seed 20261129
```

**① 英文 tag**（SD / Flux / NovelAI）

```
1girl, solo, slender, fair_skin, black_hair, straight_long_hair,
brown_eyes, hooded_eyes, gentle_smile, natural_makeup,
turtleneck_dress, flats, soft_gaze_at_viewer,
bedroom, window_light, cowboy_shot, portrait_photography,
best quality, highres, detailed face, natural skin texture
```

**② negative prompt**（内置，必带）

```
lowres, bad anatomy, bad face, deformed face, disfigured, doll, ugly,
bad hands, missing fingers, extra digits, extra limbs, malformed limbs,
fused fingers, mutated hands, poorly drawn face, cross-eyed, lazy eye,
asymmetric eyes, distorted proportions, watermark, signature, text,
jpeg artifacts, blurry, out of focus, grainy, oversaturated, overexposed,
plastic skin, shiny skin, heavy makeup, harsh shadows,
extra people, multiple girls, cropped head, out of frame
```

写实人像的「丑」有一半来自缺失 negative。这张清单是必需项，不是可选项。

**③ 中文描述**（即梦 / 可灵 / MJ 中文）

> 一位身材纤细，白皙肌肤，黑发长直发的东方女性。自然裸妆，温婉微笑。身着高领连衣裙，脚穿平底鞋。温柔看向镜头。卧室。柔和窗光。七分身。人像摄影。

按「人物本体 / 妆容神情 / 服装 / 姿态 / 环境 / 镜头」六段分组，不是词条平铺。

**④ JSON**（含 seed，可复现）

```bash
python tools/sample.py --json
```

---

## 七、焦点轴：比扩库更有效的多样性手段

```bash
python tools/sample.py --boost hair_style --seed 1
```

指定一个轴作为焦点，其余轴取中性默认值。出图差异全部落在焦点上，便于横向对比。

这相当于把「随机组合」变成「单变量对照」——比把库做大 10 倍更能拉开差异。

---

## 八、目录结构

精简版只保留**条目**与**取样脚本**，构建链已剥离。

```
女性人物描述标签库_v8/
├── README.md
├── library_v8/                48 个轴 / 1259 条 / UTF-8 BOM
│   ├── 00_目录.csv            轴清单 + 每轴问句 + 条数
│   ├── 10_body_type_体型.csv
│   ├── 20_eye_color_瞳色.csv
│   └── ...（共 52 个 CSV）
├── tools/
│   └── sample.py              取样脚本（4 配方 / 审美加权 / 内置 negative）
├── axes.json                  轴元数据 + 中文模板（脚本依赖）
├── conflicts.csv              37 条组合冲突（脚本依赖）
├── blockers.csv               依赖禁用（脚本依赖）
└── zh_fix.csv                 153 条译名修正（脚本依赖）
```

`axes.json` / `conflicts.csv` / `blockers.csv` / `zh_fix.csv` 四个文件是 `sample.py` 的运行时依赖，不可删。

## 九、各轴实测条数

**L1 单选轴（25）**

| 轴 | 条数 | 轴 | 条数 |
|---|---|---|---|
| 体型 | 9 | 上装 | 66 |
| 胸围 | 5 | 下装 | 6 |
| 身材比例 | 8 | 内衣泳装 | 3 |
| 肤色 | 10 | 鞋履 | 22 |
| 脸型 | 20 | 姿态 | 16 |
| 瞳色 | 11 | 视线 | 13 |
| 眼型 | 8 | 表情 | 24 |
| 眼开合 | 5 | 空间 | 71 |
| 发长 | 6 | 景别 | 5 |
| 发型 | 76 | 机位 | 10 |
| 发色 | 11 | 画风 | 8 |
| 成套服装 | 15 | 时尚风格 | 15 |
| 色调 | 21 | | |

**L2 叠加轴（20）**

袖型 10 · 领型 14 · 配饰 135 · 图案 60 · 腿足 30 · 局部特征 12 · 道具 39 · 环境元素 31 · 光照 30 · 季节节日 5 · 眼部特征 4 · 头发状态 10 · 妆容 20 · 动作 48 · 互动 42 · 手臂位置 40 · 手势 5 · 背景 30 · 焦点 3 · 视觉特效 3

**L3 开关轴（3）**

暴露度 3 · 身体状态 3 · 画面约束 2

---

## 十、已知局限

1. **入库从 5050 降到 1259**。这不是损失，是筛掉了 77% 会拉低出图质量的词。
2. **组合常识无法穷举**。仍可能出现「汉服 + 短袜」这类跨轴荒诞组合。处理方式：保留 seed，人工过一眼；不满意换 seed 重抽，不要试图用规则覆盖所有情况。
3. **审美是主观的**。当前标准是「中国大众、日常、清秀、不俗艳」。若你要的是别的方向（成熟御姐 / 港风 / 冷艳），直接编辑 `library_v8/*.csv` 的 `审美` 列（good / ok / weak）即可，取样器会按新权重生效。
4. **`format` 与 `head_feature` 两轴已被清空**（作品载体格式、兽耳/角），保留空轴是为了结构完整。

---

## 十一、调整方式

仓库已冻结为「数据 + 取样器」两层，不需要构建脚本：

| 想改什么 | 改哪里 |
|---|---|
| 增删条目 | 直接编辑 `library_v8/*.csv` 对应轴，保持 UTF-8 BOM |
| 调整审美权重 | 改该行 `审美` 列：`good` / `ok` / `weak` |
| 加组合禁忌 | 往 `conflicts.csv` 追加 `标签A,标签B,类型,处理` |
| 改中文表达 | 往 `zh_fix.csv` 追加 `标签,修正译名` |
| 改造型配额 | 改 `tools/sample.py` 顶部的 `RECIPES` |

`library_v8/00_目录.csv` 记录每轴的问句，改完条目后可手工同步条数，不影响脚本运行。

---

## 仓库内使用说明（qqbot）

本目录是上述标签库的数据留档，随仓库分发。采样逻辑已用 TypeScript 复刻到 `src/gen/tags.ts`（`tools/sample.py` 不随仓库分发，仅作对照参考）。

- 采样只用 `library_v8/*.csv` 的 `轴` / `子类` / `标签` / `中文译名` / `审美` 五列；`角色` / `是否废弃` / `层级` / `原小类` / `冲突` / `标签页` / `使用量` 不参与（与 sample.py 一致，`是否废弃=是` 的行同样进池）。
- `negative` 是库内全局常量，不会传给生图 API，只作为「需要避免」交给导演模型融合进正向提示词。仓库版为多样化做了三处调整：good 优先只保留 6 个守审美轴、`EN_TAIL` 去掉 `detailed face`、`NEGATIVE` 移出 `asymmetric eyes` / `shiny skin` / `heavy makeup` / `harsh shadows`。
- 随机数发生器与 sample.py 不同（mulberry32 vs Python MT19937），**同 seed 与 sample.py 结果不一致**；seed 只保证 TS 内部自洽可复现。
- 运行时按 `TODAY_GIRL_TAG_DIR`（默认相对 cwd 的 `assets/today-girl-v8`）读取。
