/**
 * keys.ts —— LLM 多密钥纯逻辑（解析、优先级提升、脱敏），所有 provider 通用。
 *
 * 只做无副作用的转换，便于单测；供 providers.ts 与 chat.ts 使用。
 */

/** 解析多密钥串：英文/中文逗号或空白分隔，逐项 trim、丢空、去重保首次出现顺序；空值返回空数组。 */
export function parseKeys(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,，\s]+/)) {
    const key = part.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

/** 把命中的密钥提升到队首（move-to-front），其余保持相对顺序；不在列表则返回副本。 */
export function promoteKey(keys: readonly string[], used: string): string[] {
  if (!keys.includes(used)) return [...keys];
  return [used, ...keys.filter((key) => key !== used)];
}

/** 密钥脱敏：只保留末尾 4 位，其余不出现；供日志使用，绝不泄露明文。 */
export function maskKey(key: string): string {
  return `***${key.slice(-4)}`;
}
