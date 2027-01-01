/**
 * tags.ts —— 「女性人物描述标签库 v8」采样器。
 *
 * 逐条复刻 v8 的 `tools/sample.py`（参考实现不随仓库分发，见 docs/today-girl-plan.md §3）：
 * 只读 `library_v8/*.csv`（跳过 `00_*` 目录文件）、只用 轴/子类/标签/中文译名/审美 五列，
 * 按审美加权抽标签，叠加硬冲突消解、依赖禁用、服装分支互斥与子类均衡，输出
 * `tags`（英文）/ `zh`（中文六段）/ `negative`。
 *
 * 有意偏差（其余照搬，含 RNG 消耗顺序）：
 * - `only` / `boost` 两个 CLI 玩具模式不实现。
 * - RNG 用 mulberry32，与 Python MT19937 + random.choices 不同；同 seed 只保证 TS 内部自洽。
 * - 库内 `档位=explicit` 行为 0 行，仍保留与 sample.py 一致的过滤；不再有别的过滤项。
 * - **`background` / `interaction` 概率置 0**（sample.py 是 photo.background 0.1、
 *   fullbody.background 0.15、scene.interaction 0.15）：今日女友的画像不能带背景/互动轴标签
 *   （计划 §11 的「配方外轴」约束）。保留条目而不是删掉，是为了 p=0.0 的 `take()` 照样消耗
 *   一次 `rng.random()`，RNG 消耗次数与 sample.py 一致。
 * - good 优先只保留在守审美的 6 个轴（body_type / skin_tone / face / eye_color / art_style / pose），
 *   其余外观轴（发色、发型、表情、妆容、光照、色调、视线、眼型）按 AES_W 加权抽样；EN_TAIL 去掉了
 *   detailed face；NEGATIVE 移出 asymmetric eyes / shiny skin / heavy makeup / harsh shadows。
 * - `axes.json` 只做完整性校验（存在、可解析、覆盖所有出现的轴），不参与采样。
 * - 辅助文件 `axes.json` / `conflicts.csv` / `blockers.csv` / `zh_fix.csv` 缺一即报错
 *   （sample.py 对后三者是「有则载入」，这里改为显式失败，避免静默丢约束）。
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/** 标签库错误：目录缺失/非目录、aux 文件损坏、CSV 表头不符、空数据文件、轴覆盖不全等。 */
export class TagLibraryError extends Error {}

export type TagRecipe = "photo" | "portrait" | "fullbody" | "scene";

/** 一次采样结果：配方、seed、英文 tag 串、中文描述、negative。 */
export type TagSample = { recipe: TagRecipe; seed: number; tags: string; zh: string; negative: string };

/** 标签库：recipes() 列出可用配方，sample() 按 seed 复现一次采样。 */
export type TagLibrary = {
  recipes(): TagRecipe[];
  sample(recipe: TagRecipe, seed: number): TagSample;
};

/** 库内一条标签（只用到的五列）。 */
type Row = {
  axis: string;
  sub: string;
  tag: string;
  zh: string;
  aes: string;
  /** `档位` 列，仅用于跳过 explicit（当前库无该值）。 */
  level: string;
};

/** 一次采样的槽位：axis -> 抽中的标签；`_addons` 是配饰叠加层。 */
type Chosen = { out: Map<string, Row>; addons: Row[] };

const AES_W: Record<string, number> = { good: 3.0, ok: 1.0, weak: 0.35 };

type RecipeCfg = { outfit: boolean; must: string[]; opt: Record<string, number> };

/** 配方：axis -> 抽取概率（1.0 = 必抽）；原样照搬 sample.py。 */
const RECIPES: Record<TagRecipe, RecipeCfg> = {
  photo: {
    outfit: true,
    must: [
      "body_type", "skin_tone", "hair_color", "hair_style",
      "eye_color", "eye_shape", "expression",
      "pose", "gaze", "space", "lighting", "shot", "art_style",
    ],
    opt: {
      bust: 0.35, proportion: 0.45, face: 0.55, eye_open: 0.25,
      makeup: 0.9, accessories: 0.75, pattern: 0.22,
      body_detail: 0.35, eye_feature: 0.08, hair_state: 0.2,
      legwear: 0.3, action: 0.35, palette: 0.55,
      camera: 0.3, fashion_style: 0.5, season: 0.08,
      environment: 0.3, prop: 0.2, interaction: 0.0,
      collar_type: 0.2, sleeve: 0.25, background: 0.0,
    },
  },
  portrait: {
    outfit: false,
    must: [
      "skin_tone", "face", "hair_color", "hair_style",
      "eye_color", "eye_shape", "expression", "makeup",
      "gaze", "shot", "art_style",
    ],
    opt: {
      eye_open: 0.5, eye_feature: 0.15,
      accessories: 0.45, lighting: 0.85, camera: 0.4,
      palette: 0.5, hair_state: 0.25, body_detail: 0.1,
      body_type: 0.0, pose: 0.0, space: 0.0,
      bust: 0.0, proportion: 0.0, pattern: 0.0,
      legwear: 0.0, action: 0.0, environment: 0.0,
      prop: 0.0, season: 0.0, fashion_style: 0.0,
      sleeve: 0.0, collar_type: 0.0, background: 0.0,
    },
  },
  fullbody: {
    outfit: true,
    must: [
      "bust", "body_type", "proportion", "skin_tone", "hair_color",
      "hair_style", "eye_color", "eye_shape", "expression",
      "pose", "gaze", "shot", "art_style"
    ],
    opt: {
      face: 0.8, makeup: 0.85, accessories: 0.85,
      pattern: 0.4, body_detail: 0.4, legwear: 0.65,
      lighting: 0.7, camera: 0.35, palette: 0.6,
      fashion_style: 0.7, sleeve: 0.5, collar_type: 0.4,
      space: 0.35, environment: 0.25, action: 0.3,
      prop: 0.3, eye_feature: 0.05, hair_state: 0.3,
      season: 0.05, background: 0.0, interaction: 0.0,
    },
  },
  scene: {
    outfit: true,
    must: [
      "bust", "skin_tone", "hair_color", "hair_style", "eye_color",
      "expression", "space", "lighting", "action", "pose",
      "shot", "art_style"
    ],
    opt: {
      body_type: 0.8, proportion: 0.5,
      face: 0.6, eye_shape: 0.7, makeup: 0.8,
      gaze: 0.8, camera: 0.6, palette: 0.7,
      environment: 0.75, prop: 0.65, season: 0.35,
      accessories: 0.6, pattern: 0.25, legwear: 0.35,
      fashion_style: 0.5, interaction: 0.0,
      body_detail: 0.3, eye_feature: 0.05, hair_state: 0.3,
      sleeve: 0.2, collar_type: 0.15, background: 0.0,
    },
  },
};

/** 守住中国审美的兜底轴：只有这些轴保持 good 优先；其余外观轴按 AES_W 加权抽样，避免脸千篇一律。 */
const CRITICAL = new Set([
  "body_type", "skin_tone", "face", "eye_color", "art_style", "pose",
]);

const OUTFIT_BRANCH = ["outfit_set", "tops", "bottoms"];

const EN_HEAD = "1girl, solo";
const EN_TAIL = "best quality, highres, natural skin texture";

const NEGATIVE =
  "lowres, bad anatomy, bad face, deformed face, disfigured, " +
  "doll, ugly, bad hands, missing fingers, extra digits, extra limbs, " +
  "malformed limbs, fused fingers, mutated hands, poorly drawn face, " +
  "cross-eyed, lazy eye, distorted proportions, " +
  "watermark, signature, username, text, logo, jpeg artifacts, " +
  "blurry, out of focus, grainy, oversaturated, overexposed, " +
  "plastic skin, extra people, multiple girls, cropped head, out of frame";

/** tags 的轴序，也决定 zh 里各段的取词顺序。 */
const ZH_ORDER = [
  "body_type", "proportion", "skin_tone", "hair_color", "hair_style",
  "hair_state", "face", "eye_color", "eye_shape", "eye_open", "eye_feature",
  "expression", "makeup", "body_detail",
  "outfit_set", "tops", "sleeve", "collar_type", "bottoms", "legwear",
  "shoes", "pattern", "accessories",
  "pose", "gaze", "action", "arm_position", "hand_gesture",
  "space", "environment", "lighting", "season", "prop",
  "shot", "camera", "focus", "visual_effect", "frame_rule",
  "art_style", "palette", "fashion_style", "format",
];

const REQUIRED_COLUMNS = ["轴", "子类", "标签", "中文译名", "审美"];

// ---------------------------------------------------------------------------
// RNG：mulberry32（seed >>> 0），对外只暴露 sample.py 用到的那几个方法。
// ---------------------------------------------------------------------------

type Rng = {
  random(): number;
  /** 含两端的整数。 */
  int(min: number, max: number): number;
  choice<T>(items: readonly T[]): T;
  choices<T>(items: readonly T[], weights: readonly number[]): T;
};

function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  const random = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    random,
    int(min: number, max: number): number {
      return min + Math.floor(random() * (max - min + 1));
    },
    choice<T>(items: readonly T[]): T {
      const item = items[Math.floor(random() * items.length)];
      if (item === undefined) throw new TagLibraryError("从空候选集抽样");
      return item;
    },
    choices<T>(items: readonly T[], weights: readonly number[]): T {
      let total = 0;
      for (const w of weights) total += w;
      // 累加区间取权重和；浮点误差时退到最后一个候选（与 random.choices 的兜底同义）。
      let r = random() * total;
      for (let i = 0; i < items.length; i++) {
        const w = weights[i] ?? 0;
        if (r < w) {
          const item = items[i];
          if (item === undefined) throw new TagLibraryError("抽样越界");
          return item;
        }
        r -= w;
      }
      const last = items[items.length - 1];
      if (last === undefined) throw new TagLibraryError("从空候选集加权抽样");
      return last;
    },
  };
}

// ---------------------------------------------------------------------------
// CSV：RFC4180 子集（双引号包裹、`""` 转义、字段内换行），剥 UTF-8 BOM。
// ---------------------------------------------------------------------------

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function parseCsv(text: string): string[][] {
  const src = stripBom(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const pushField = (): void => {
    row.push(field);
    field = "";
  };
  const pushRow = (): void => {
    pushField();
    // 跳过完全空白的行（Python csv 也跳过空行）。
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      i++;
      continue;
    }
    if (ch === ",") {
      pushField();
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      i += ch === "\r" && src[i + 1] === "\n" ? 2 : 1;
      pushRow();
      continue;
    }
    field += ch;
    i++;
  }
  if (field !== "" || row.length > 0) pushRow();
  return rows;
}

/** CSV 文本 -> 表头 + 数据行；表头缺必需列即抛错。 */
function readCsvTable(file: string, text: string): { header: Map<string, number>; rows: string[][] } {
  const rows = parseCsv(text);
  const headerRow = rows.shift();
  if (!headerRow) throw new TagLibraryError(`${basename(file)}：空文件（没有表头）`);
  const header = new Map<string, number>();
  headerRow.forEach((name, index) => {
    if (!header.has(name)) header.set(name, index);
  });
  const missing = REQUIRED_COLUMNS.filter((name) => !header.has(name));
  if (missing.length > 0) {
    throw new TagLibraryError(`${basename(file)}：表头缺少必需列 ${missing.join("/")}`);
  }
  return { header, rows };
}

/** 按列名取值，缺失列或短行一律视为空串。 */
function cell(row: string[], header: Map<string, number>, name: string): string {
  const index = header.get(name);
  return index === undefined ? "" : (row[index] ?? "");
}

/** 按 Unicode 码点比较（对齐 Python str 排序，避免 UTF-16 码元序）。 */
function compareCodePoints(a: string, b: string): number {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const an = ai.next();
    const bn = bi.next();
    if (an.done || bn.done) {
      if (an.done && bn.done) return 0;
      return an.done ? -1 : 1;
    }
    const ac = an.value.codePointAt(0) ?? 0;
    const bc = bn.value.codePointAt(0) ?? 0;
    if (ac !== bc) return ac - bc;
  }
}

// ---------------------------------------------------------------------------
// 装载
// ---------------------------------------------------------------------------

type AxesEntry = { axis: string; count: number; file: string };

function loadAxes(file: string): Map<string, AxesEntry> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    throw new TagLibraryError(`${basename(file)} 读取失败：${String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (error) {
    throw new TagLibraryError(`${basename(file)} 不是合法 JSON：${String(error)}`);
  }
  if (!Array.isArray(parsed)) throw new TagLibraryError(`${basename(file)} 顶层必须是数组`);
  const axes = new Map<string, AxesEntry>();
  parsed.forEach((item, index) => {
    if (typeof item !== "object" || item === null) {
      throw new TagLibraryError(`${basename(file)} 第 ${index + 1} 项不是对象`);
    }
    const record = item as Record<string, unknown>;
    const axis = record["axis"];
    if (typeof axis !== "string" || axis === "") {
      throw new TagLibraryError(`${basename(file)} 第 ${index + 1} 项缺少 axis`);
    }
    if (axes.has(axis)) throw new TagLibraryError(`${basename(file)} 轴 ${axis} 重复`);
    axes.set(axis, {
      axis,
      count: typeof record["count"] === "number" ? (record["count"] as number) : -1,
      file: typeof record["file"] === "string" ? (record["file"] as string) : "",
    });
  });
  if (axes.size === 0) throw new TagLibraryError(`${basename(file)} 没有任何轴`);
  return axes;
}

function readAuxRows(dir: string, name: string): { header: Map<string, number>; rows: string[][] } {
  const file = join(dir, name);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new TagLibraryError(`${name} 读取失败：${String(error)}`);
  }
  const rows = parseCsv(text);
  const headerRow = rows.shift();
  if (!headerRow) throw new TagLibraryError(`${name}：空文件（没有表头）`);
  const header = new Map<string, number>();
  headerRow.forEach((col, index) => {
    if (!header.has(col)) header.set(col, index);
  });
  return { header, rows };
}

/** 读一个必填列的辅助文件，返回 [第一列, 第二列] 对。 */
function readPairs(dir: string, name: string, left: string, right: string): Array<[string, string]> {
  const { header, rows } = readAuxRows(dir, name);
  for (const column of [left, right]) {
    if (!header.has(column)) throw new TagLibraryError(`${name}：表头缺少必需列 ${column}`);
  }
  const pairs: Array<[string, string]> = [];
  rows.forEach((row, index) => {
    const a = cell(row, header, left);
    const b = cell(row, header, right);
    if (a === "" || b === "") {
      throw new TagLibraryError(`${name} 第 ${index + 2} 行：${left}/${right} 为空`);
    }
    pairs.push([a, b]);
  });
  return pairs;
}

export function loadTagLibrary(dir: string): TagLibrary {
  const root = resolve(dir);
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new TagLibraryError(`标签库目录不存在或不是目录：${root}`);

  // axes.json 必须存在且可解析；只做完整性校验，不参与采样。
  const axes = loadAxes(join(root, "axes.json"));

  const libDir = join(root, "library_v8");
  let entries: string[];
  try {
    if (!statSync(libDir).isDirectory()) throw new Error("不是目录");
    entries = readdirSync(libDir);
  } catch (error) {
    throw new TagLibraryError(`library_v8 目录读取失败：${String(error)}`);
  }
  const csvFiles = entries
    .filter((name) => name.endsWith(".csv") && !name.startsWith("00_"))
    .sort(compareCodePoints);
  if (csvFiles.length === 0) throw new TagLibraryError(`library_v8 下没有任何非 00_ 前缀的 CSV`);

  // axes.json 里 count=0 的轴对应「有表头无数据行」的文件，是合法状态（format / head_feature）。
  const zeroCountFiles = new Set<string>();
  for (const entry of axes.values()) {
    if (entry.file === "" || entry.count !== 0) continue;
    zeroCountFiles.add(entry.file.split("/").pop() ?? entry.file);
  }

  const pool = new Map<string, Row[]>();
  for (const name of csvFiles) {
    let text: string;
    try {
      text = readFileSync(join(libDir, name), "utf8");
    } catch (error) {
      throw new TagLibraryError(`${name} 读取失败：${String(error)}`);
    }
    const { header, rows } = readCsvTable(name, text);
    if (rows.length === 0 && !zeroCountFiles.has(name)) {
      throw new TagLibraryError(`${name}：没有数据行（axes.json 也未声明该轴 count=0）`);
    }
    rows.forEach((row, index) => {
      const axis = cell(row, header, "轴");
      const tag = cell(row, header, "标签");
      if (axis === "" || tag === "") {
        throw new TagLibraryError(`${name} 第 ${index + 2} 行：轴或标签为空`);
      }
      const list = pool.get(axis);
      const record: Row = {
        axis,
        sub: cell(row, header, "子类"),
        tag,
        zh: cell(row, header, "中文译名"),
        aes: cell(row, header, "审美"),
        level: cell(row, header, "档位"),
      };
      if (list) list.push(record);
      else pool.set(axis, [record]);
    });
  }

  // axes.json 必须覆盖所有出现的轴；配方引用的每个轴都必须在库里有数据。
  for (const axis of pool.keys()) {
    if (!axes.has(axis)) throw new TagLibraryError(`axes.json 未声明库中出现的轴 ${axis}`);
  }
  const usedAxes = new Set<string>([
    ...CRITICAL,
    ...OUTFIT_BRANCH,
    "shoes",
    "accessories",
    ...Object.values(RECIPES).flatMap((cfg) => [...cfg.must, ...Object.keys(cfg.opt)]),
  ]);
  for (const axis of usedAxes) {
    if (!pool.has(axis)) throw new TagLibraryError(`配方引用的轴 ${axis} 在库里没有数据`);
  }

  // zh_fix：标签 -> 修正译名，加载时就地改写中文译名。
  const zhFix = new Map<string, string>();
  for (const [tag, zh] of readPairs(root, "zh_fix.csv", "标签", "修正译名")) {
    zhFix.set(tag, zh);
  }
  for (const list of pool.values()) {
    for (const row of list) {
      const fixed = zhFix.get(row.tag);
      if (fixed !== undefined) row.zh = fixed;
    }
  }

  // conflicts：只保留 hard（soft 在 sample.py 里也从不参与判定）。
  const conflictTable = readAuxRows(root, "conflicts.csv");
  for (const name of ["标签A", "标签B"]) {
    if (!conflictTable.header.has(name)) {
      throw new TagLibraryError(`conflicts.csv：表头缺少必需列 ${name}`);
    }
  }
  // 类型列缺失时按 sample.py 的默认值 hard 处理；有该列则只有精确等于 "hard" 才算硬冲突
  //（sample.py 是 `if kind != "hard": continue`，空值同样被跳过）。
  const hardConflicts: Array<[string, string]> = [];
  const hasKind = conflictTable.header.has("类型");
  conflictTable.rows.forEach((row, index) => {
    const a = cell(row, conflictTable.header, "标签A");
    const b = cell(row, conflictTable.header, "标签B");
    if (a === "" || b === "") {
      throw new TagLibraryError(`conflicts.csv 第 ${index + 2} 行：标签A/标签B 为空`);
    }
    if (hasKind && cell(row, conflictTable.header, "类型") !== "hard") return;
    hardConflicts.push([a, b]);
  });
  const blockerPairs = readPairs(root, "blockers.csv", "触发标签", "禁用轴");

  const hardConflict = (tag: string, chosen: Set<string>): boolean => {
    for (const [a, b] of hardConflicts) {
      if ((tag === a && chosen.has(b)) || (tag === b && chosen.has(a))) return true;
    }
    return false;
  };

  const blocked = (axis: string, chosen: Set<string>): boolean => {
    for (const [trigger, banAxis] of blockerPairs) {
      if (banAxis === axis && chosen.has(trigger)) return true;
    }
    return false;
  };

  const pick = (
    axis: string,
    rng: Rng,
    chosen: Set<string>,
    preferGood: boolean,
  ): Row | undefined => {
    const list = pool.get(axis) ?? [];
    let cand = list.filter(
      (row) => !chosen.has(row.tag) && row.level !== "explicit" && !hardConflict(row.tag, chosen),
    );
    if (cand.length === 0) return undefined;

    if (preferGood) {
      const good = cand.filter((row) => row.aes === "good");
      if (good.length > 0) cand = good;
    }

    // 子类均衡：仅当某一子类占比 >35% 时先选子类，避免「配饰里帽子刷屏」。
    const bySub = new Map<string, Row[]>();
    for (const row of cand) {
      const bucket = bySub.get(row.sub);
      if (bucket) bucket.push(row);
      else bySub.set(row.sub, [row]);
    }
    if (bySub.size > 1) {
      let biggest = 0;
      for (const bucket of bySub.values()) biggest = Math.max(biggest, bucket.length);
      if (biggest / cand.length > 0.35) {
        const sub = rng.choice([...bySub.keys()].sort(compareCodePoints));
        cand = bySub.get(sub) ?? cand;
      }
    }

    // 池内同档位时均匀抽（保证多样性）；跨档位混抽时按审美加权。
    // 空审美统一按 ok 计（对齐 sample.py 的 `r.get("审美", "ok")`）。
    const levels = new Set(cand.map((row) => row.aes || "ok"));
    if (levels.size === 1) return rng.choice(cand);
    return rng.choices(cand, cand.map((row) => AES_W[row.aes] ?? 1.0));
  };

  const sampleOne = (cfg: RecipeCfg, rng: Rng): Chosen => {
    const out = new Map<string, Row>();
    const addons: Row[] = [];
    const chosen = new Set<string>();

    const put = (axis: string, record: Row | undefined): void => {
      if (!record) return;
      out.set(axis, record);
      chosen.add(record.tag);
    };

    // RNG 消耗顺序照搬：先查已选、再查 blocked、最后 rng.random() > p。
    const take = (axis: string, p = 1.0): void => {
      if (out.has(axis)) return;
      if (blocked(axis, chosen)) return;
      if (rng.random() > p) return;
      put(axis, pick(axis, rng, chosen, CRITICAL.has(axis)));
    };

    for (const axis of cfg.must) take(axis, 1.0);

    // 服装分支：成套 XOR 上衣+下装（头像配方不出服装）。
    if (cfg.outfit) {
      if (rng.random() < 0.5) {
        take("outfit_set", 1.0);
      } else {
        take("tops", 1.0);
        take("bottoms", 0.75);
      }
      take("shoes", 0.8);
    }

    for (const [axis, p] of Object.entries(cfg.opt)) {
      if (OUTFIT_BRANCH.includes(axis)) continue;
      take(axis, p);
    }

    // 叠加层：配饰再抽 0–2 条，同一子类不重复（避免戴两顶帽子/两副眼镜）。
    const base = out.get("accessories");
    if (base) {
      const usedSub = new Set<string>([base.sub]);
      const extra = rng.int(0, 2);
      for (let n = 0; n < extra; n++) {
        const row = pick("accessories", rng, chosen, false);
        if (row && !usedSub.has(row.sub)) {
          usedSub.add(row.sub);
          chosen.add(row.tag);
          addons.push(row);
        }
      }
    }

    return { out, addons };
  };

  const toEn = (chosen: Chosen): string => {
    const parts = [EN_HEAD];
    for (const axis of ZH_ORDER) {
      const row = chosen.out.get(axis);
      if (row) parts.push(row.tag);
    }
    for (const row of chosen.addons) parts.push(row.tag);
    parts.push(EN_TAIL);
    return parts.join(", ");
  };

  const toZh = (chosen: Chosen): string => {
    type Getter = (axis: string) => string | undefined;
    const g: Getter = (axis) => {
      const row = chosen.out.get(axis);
      if (!row) return undefined;
      return row.zh !== "" ? row.zh : row.tag;
    };
    const seg: string[] = [];

    // 1) 人物本体
    const person: string[] = [];
    const bt = g("body_type");
    if (bt) person.push(bt.includes("身材") ? bt : `身材${bt}`);
    const proportion = g("proportion");
    if (proportion) person.push(proportion);
    const st = g("skin_tone");
    if (st) person.push(st.includes("肤") ? st : `肌肤${st}`);

    const head: string[] = [];
    const face = g("face");
    if (face) head.push(face);
    const hair = [g("hair_color"), g("hair_length"), g("hair_style")].filter(
      (part): part is string => part !== undefined,
    );
    if (hair.length > 0) {
      const joined = hair.join("");
      head.push(joined.endsWith("发") || joined.slice(-2).includes("发") ? joined : `${joined}发型`);
    }
    const hairState = g("hair_state");
    if (hairState) head.push(hairState);
    const eye = [g("eye_color"), g("eye_shape"), g("eye_open")].filter(
      (part): part is string => part !== undefined,
    );
    if (eye.length > 0) head.push(eye.join(""));
    const eyeFeature = g("eye_feature");
    if (eyeFeature) head.push(eyeFeature);

    const body = [...person, ...head].join("，");
    if (body !== "") seg.push(`一位${body}的东方女性`);

    // 2) 妆容与神情
    const face2 = [g("makeup"), g("expression"), g("body_detail")].filter(
      (part): part is string => part !== undefined,
    );
    if (face2.length > 0) seg.push(face2.join("，"));

    // 3) 服装
    const cloth: string[] = [];
    const outfit = g("outfit_set");
    if (outfit) {
      cloth.push(`身着${outfit}`);
    } else {
      const tops = g("tops");
      if (tops) cloth.push(`上身穿${tops}`);
      const sleeve = g("sleeve");
      if (sleeve) cloth.push(sleeve);
      const collar = g("collar_type");
      if (collar) cloth.push(collar);
      const bottoms = g("bottoms");
      if (bottoms) cloth.push(`下身穿${bottoms}`);
    }
    const legwear = g("legwear");
    if (legwear) cloth.push(`腿上${legwear}`);
    const shoes = g("shoes");
    if (shoes) cloth.push(`脚穿${shoes}`);
    const pattern = g("pattern");
    if (pattern) cloth.push(pattern);
    const acc: string[] = [];
    const accessories = g("accessories");
    if (accessories) acc.push(accessories);
    for (const row of chosen.addons) acc.push(row.zh !== "" ? row.zh : row.tag);
    if (acc.length > 0) cloth.push(`佩戴${acc.join("、")}`);
    if (cloth.length > 0) seg.push(cloth.join("，"));

    // 4) 姿态与动作
    const act = [g("pose"), g("action"), g("gaze"), g("hand_gesture")].filter(
      (part): part is string => part !== undefined,
    );
    if (act.length > 0) seg.push(act.join("，"));

    // 5) 环境与光线
    const env = [g("space"), g("environment"), g("season"), g("prop")].filter(
      (part): part is string => part !== undefined,
    );
    if (env.length > 0) seg.push(env.join("，"));
    const lighting = g("lighting");
    if (lighting) seg.push(lighting);

    // 6) 镜头与风格
    const lens = [g("shot"), g("camera"), g("focus"), g("visual_effect")].filter(
      (part): part is string => part !== undefined,
    );
    if (lens.length > 0) seg.push(lens.join("，"));
    const style = [g("art_style"), g("palette"), g("fashion_style")].filter(
      (part): part is string => part !== undefined,
    );
    if (style.length > 0) seg.push(style.join("，"));

    return `${seg.join("。")}。`;
  };

  return {
    recipes(): TagRecipe[] {
      return ["photo", "portrait", "fullbody", "scene"];
    },
    sample(recipe: TagRecipe, seed: number): TagSample {
      const cfg = RECIPES[recipe];
      if (!cfg) throw new TagLibraryError(`未知配方：${String(recipe)}`);
      // RNG 用 seed >>> 0（mulberry32 只要 32 位），回传的 seed 保持调用方原值便于回放/建档。
      const chosen = sampleOne(cfg, mulberry32(seed));
      const tags = toEn(chosen);
      const zh = toZh(chosen);
      if (tags === "" || zh === "") throw new TagLibraryError(`配方 ${recipe} 采样结果为空`);
      return { recipe, seed, tags, zh, negative: NEGATIVE };
    },
  };
}
