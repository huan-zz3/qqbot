/**
 * no-images.ts —— 当前 provider 不收图时的提醒（需要 logger，故不放在 providers.ts）。
 *
 * providers.ts 必须保持零 import（config.ts 要 import 它的 PROVIDERS，若它再经 logger 间接
 * 引入 config 就成环），所以这条日志辅助单独在此。
 */
import { logger } from "../logger.js";
import type { ResolvedLlm } from "./providers.js";

/**
 * 生图已启用但当前 provider 不收图时提醒一次：此时带参考图的请求会跳过导演、
 * 改用中文直拼（结果质量下降但不失败），用户需要能看见原因。
 *
 * @param resolved 当前 provider
 * @param genEnabled 生图总开关是否开启
 */
export function warnIfNoImages(resolved: ResolvedLlm, genEnabled: boolean): void {
  if (!genEnabled || resolved.supportsImages) return;
  // info 而非 warn：这是既定取舍（deepseek 不收图），不是错误，每次启动都会走到。
  logger.info(
    `[llm] ${resolved.provider.name} 不接受图像输入：带参考图的生图请求会跳过导演、改用中文直拼提示词（如需改图能力请换收图的 provider）`,
  );
}
