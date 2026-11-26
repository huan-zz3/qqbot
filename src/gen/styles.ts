/**
 * styles.ts —— 风格库：扫描一个目录下的 .md/.txt 风格文件，供回复提示词按名选用。
 *
 * 目录相对路径相对进程启动目录（resolve() 规范成绝对路径）。
 * 规则：只认 .md/.txt（扩展名大小写不敏感），其余文件一律忽略；风格名 = 去扩展名，
 * 仅允许 /^[a-z0-9][a-z0-9_-]*$/；同名不同扩展算冲突；单文件上限 64KB；扫描后必须至少有一个风格。
 *
 * 文件格式：第一个 trim 后等于 `---` 的行是分隔符（容忍 CRLF）。分隔行之上是简介
 * （给回复模型挑风格用，list() 返回），之下是正文（给导演 LLM 改写用，read() 返回）；
 * 两段都必须非空，缺分隔行/简介空/正文空都算坏格式。
 *
 * 懒重扫：loadStyles 启动即扫描校验一次（含每个文件的格式解析，坏格式 fail-fast）；
 * 之后各方法先比目录 mtimeMs，变了才重扫。只有文件的增删/改名才改目录 mtime：文件内容
 * 修改不会触发重扫（由下方「内容不缓存、每次现读」兜底）；个别文件系统目录 mtime 精度
 * 粗到秒，同秒内的增删可能漏一次重扫，等下一次 mtime 变化时补上，可接受。
 * 任何校验失败抛 StyleError，由调用方（工具层）转成失败文本，
 * 进程不 crash；重扫失败不提交缓存（保持旧状态），下次调用再试。
 * 文件内容不缓存：read()/list() 每次从磁盘现读并重新 parse，运行期只改内容（不碰目录
 * mtime）也能立即生效；此时坏格式在调用 list()/read() 的当下抛 StyleError。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { logger } from "../logger.js";

/** 风格库错误：目录缺失/非目录、非法文件名、重名冲突、文件超限、空目录、未知风格名、格式非法。 */
export class StyleError extends Error {}

/** 风格简介：风格名 + 给回复模型挑选用的简介（分隔行之上那段）。 */
export type StyleInfo = { name: string; intro: string };

/** 风格库：names() 列风格名（字母序），list() 列风格名与简介，read(name) 读单个风格正文。 */
export type StyleBook = {
  /** resolve() 后的绝对路径。 */
  readonly dir: string;
  /** 当前目录里的风格名，按字母排序。 */
  names(): string[];
  /** 当前目录里的风格名与简介，按风格名字母排序；每次现读文件内容。 */
  list(): StyleInfo[];
  /** 读单个风格正文（分隔行之下、trim 后）；未知 name 抛 StyleError。 */
  read(name: string): string;
};

/** 单个风格文件字节上限（64KB）。 */
const MAX_STYLE_BYTES = 65536;
/** 风格名（去扩展名）唯一允许的形状：小写字母/数字开头，其后小写字母/数字/下划线/连字符。 */
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
/** 简介与正文的分隔行：trim 后等于它。 */
const SEPARATOR = "---";

/**
 * 按「简介 + --- + 正文」切分单个风格文件：第一个 trim 后等于 `---` 的行是分隔符，
 * 两段各自 trim。name 只用于错误信息（调用方传文件绝对路径以便定位）。
 */
export function parseStyle(name: string, raw: string): { intro: string; body: string } {
  // 按行切分（容忍 CRLF）；分隔行之前拼回简介，之后拼回正文。
  const lines = raw.split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim() === SEPARATOR);
  if (index < 0) {
    throw new StyleError(`风格文件缺少「---」分隔行：${name}`);
  }
  const intro = lines.slice(0, index).join("\n").trim();
  const body = lines.slice(index + 1).join("\n").trim();
  if (!intro) {
    throw new StyleError(`风格文件简介为空（「---」之上没有内容）：${name}`);
  }
  if (!body) {
    throw new StyleError(`风格文件正文为空（「---」之下没有内容）：${name}`);
  }
  return { intro, body };
}

/** StyleBook 的实现类：不导出，外部只认 StyleBook 形状与 loadStyles 工厂。 */
class Book implements StyleBook {
  // 上次成功扫描时的目录 mtimeMs；与当前不同（或从未扫过）就重扫。
  private scannedMtime: number | undefined;
  // 风格名 → 目录里的实际文件名（含扩展，大小写任意；读取时按它拼路径）。
  private files = new Map<string, string>();

  constructor(readonly dir: string) {}

  names(): string[] {
    this.ensureFresh();
    return this.sorted();
  }

  list(): StyleInfo[] {
    this.ensureFresh();
    // 内容不缓存：逐个现读现解析，坏格式在本次调用抛 StyleError。
    return this.sorted().map((name) => ({ name, intro: this.parse(name).intro }));
  }

  read(name: string): string {
    this.ensureFresh();
    // 只返回正文（分隔行之下）；简介不进导演 LLM 的提示词。
    return this.parse(name).body;
  }

  /** 按名字母序返回风格名。 */
  private sorted(): string[] {
    return [...this.files.keys()].sort();
  }

  /** 读取并解析单个风格文件（内容不缓存）；未知 name 抛 StyleError。 */
  private parse(name: string): { intro: string; body: string } {
    const file = this.files.get(name);
    if (file === undefined) {
      throw new StyleError(`未知风格名：${name}（可用：${this.sorted().join("、")}）`);
    }
    const full = join(this.dir, file);
    return parseStyle(full, readFileSync(full, "utf8"));
  }

  /** 目录 mtime 与上次扫描不同就重扫；目录被删（stat 失败）或路径非目录转成 StyleError。 */
  private ensureFresh(): void {
    const mtime = this.dirMtime();
    if (mtime !== this.scannedMtime) this.scan(mtime);
  }

  /** 取目录当前 mtimeMs；目录被删或路径不是目录都抛 StyleError（规格固定文案）。 */
  private dirMtime(): number {
    try {
      const info = statSync(this.dir);
      if (!info.isDirectory()) throw new StyleError(`风格目录不存在或不是目录：${this.dir}`);
      return info.mtimeMs;
    } catch (error) {
      // 自己抛的 StyleError（非目录）原样上抛，只包装 stat 的系统错误（目录被删等）。
      if (error instanceof StyleError) throw error;
      throw new StyleError(`风格目录不存在或不是目录：${this.dir}（${(error as Error).message}）`);
    }
  }

  /** 全量扫描：任何校验失败抛 StyleError 且不提交缓存（下次调用会再试）。 */
  private scan(mtime: number): void {
    const files = new Map<string, string>();
    for (const entry of readdirSync(this.dir, { withFileTypes: true })) {
      // 只认 .md/.txt（扩展名大小写不敏感）；子目录、符号链接与其它扩展一律忽略。
      const match = /\.(md|txt)$/i.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const name = entry.name.slice(0, entry.name.length - match[0].length);
      if (!NAME_PATTERN.test(name)) {
        throw new StyleError(`风格文件名非法（风格名只允许小写字母、数字、_、-）：${join(this.dir, entry.name)}`);
      }
      const prev = files.get(name);
      if (prev !== undefined) {
        throw new StyleError(`风格名重复：${join(this.dir, prev)} 与 ${join(this.dir, entry.name)} 同为「${name}」`);
      }
      const full = join(this.dir, entry.name);
      const size = statSync(full).size;
      if (size > MAX_STYLE_BYTES) {
        throw new StyleError(`风格文件超过 64KB 上限（${size} 字节）：${full}`);
      }
      // 扫描时解析一遍（丢弃结果）：启动/重扫即发现坏格式，fail-fast 而不是等到调用。
      parseStyle(full, readFileSync(full, "utf8"));
      files.set(name, entry.name);
    }
    if (files.size === 0) {
      throw new StyleError(`风格目录里没有任何 .md/.txt 文件：${this.dir}`);
    }
    this.files = files;
    this.scannedMtime = mtime;
    logger.info(`[styles] 扫描完成：${files.size} 个风格（${this.dir}）`);
  }
}

/** 装载风格库：立刻扫描校验一次（目录缺失/内容非法直接抛 StyleError），之后懒重扫。 */
export function loadStyles(dir: string): StyleBook {
  const book = new Book(resolve(dir));
  // 启动即扫描：带着坏状态静默运行不如当场抛错，由启动流程决定如何处理。
  book.names();
  return book;
}
