/**
 * proxy.ts —— 把 .env 里配置的 PROXY_URL 应用到全局出网。
 *
 * Node 内置 fetch（undici）不会自动读取 *_proxy 环境变量，必须显式安装 dispatcher。
 * 在进程启动最早期调用一次 installProxy()，本项目所有 fetch（deepseek、MCP 搜索、
 * 图片下载）以及 decider（内部用 globalThis.fetch）都会走同一个代理。
 * PROXY_URL 留空则不安装，保持直连。
 * 内网/私网目标不能经代理出（本地服务经代理反而连不上）：dispatcherFor 为这类 URL
 * 返回直连 dispatcher，需要绕过的调用方用 undici 包的 fetch 消费它（协议墙见
 * directAgent 的注释）；公网请求仍走全局 fetch 与全局代理。
 */
import { Agent, ProxyAgent, setGlobalDispatcher, type Dispatcher } from "undici";

import { config } from "./config.js";
import { logger } from "./logger.js";

/** 永远不经过代理的本机地址。 */
const LOCAL_HOSTS = ["127.0.0.1", "localhost", "::1"];

/**
 * 本机/私网请求专用的直连 dispatcher（npm undici 的 Agent，模块级单例，连接池跨请求复用）。
 * 协议墙（Node 24 实测）：npm undici（8.x）与 Node 内置 undici（7.29）的 fetch/dispatcher
 * handler 协议不兼容——此实例只能交给 undici 包自己的 fetch 消费（见 gen/client.ts、
 * gen/director.ts）；直接放进全局 fetch 的 init 会报 invalid onRequestStart method。
 */
const directAgent = new Agent();

/**
 * hostname 是否本机/私网：localhost、::1、*.local、127.*、10.*、192.168.*、172.16-31.*。
 * 注意：WHATWG URL 的 IPv6 hostname **保留方括号**（Node v24 实测
 * `new URL("http://[::1]:1").hostname === "[::1]"`），比较前先剥掉首尾方括号，
 * `::1` 等分支才能命中。IPv4-mapped（`[::ffff:10.0.0.1]`）与 ULA（`[fd00::…]`）
 * 剥后**不**匹配任何私网规则、会走代理——现网未见此用例，需要时再扩。
 */
function isPrivateHost(hostname: string): boolean {
  // IPv6 hostname 带 [ ]（见上），剥掉后再判断；非 IPv6 字面量不受影响。
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
  }
  return (
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname.endsWith(".local") ||
    hostname.startsWith("127.") ||
    hostname.startsWith("10.") ||
    hostname.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname)
  );
}

/**
 * 按单次请求的 URL 选择 dispatcher：配了代理且目标主机是本机/私网时返回直连
 * dispatcher（directAgent），调用方须用 undici 包的 fetch 消费（协议墙见其注释）；
 * 其余返回 undefined，沿用全局 dispatcher——公网仍走代理，没配代理时全局本就是直连。
 * URL 非法同样返回 undefined，报错留给 fetch 本身。
 *
 * @param url 完整请求 URL。
 * @param proxyUrl 代理地址；默认取 config.proxy.url，留空视为未配代理（恒返回 undefined）。
 */
export function dispatcherFor(url: string, proxyUrl: string = config.proxy.url): Dispatcher | undefined {
  if (!proxyUrl) return undefined;
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return undefined;
  }
  return isPrivateHost(hostname) ? directAgent : undefined;
}

/**
 * 按给定 URL 安装全局代理：url 非空时设为全局 dispatcher，返回是否启用。
 * url 非法时 ProxyAgent 会抛错——让启动直接失败，避免「配了却没走代理」被静默忽略。
 */
export function installProxy(url: string): boolean {
  if (!url) return false;
  setGlobalDispatcher(new ProxyAgent(url));
  logger.info(`网络代理已启用：${url}`);
  return true;
}

/** 把本机地址并入 no_proxy（保留原有条目），返回合并后的逗号串。 */
export function mergeNoProxy(existing: string = process.env.no_proxy ?? process.env.NO_PROXY ?? ""): string {
  const entries = new Set(existing.split(",").map((item) => item.trim()).filter(Boolean));
  for (const host of LOCAL_HOSTS) entries.add(host);
  return [...entries].join(",");
}

/**
 * 为子进程构造代理环境变量增量：PROXY_URL 非空时注入 http/https/all_proxy（大小写都写），
 * 并始终把本机地址并入 no_proxy/NO_PROXY。
 *
 * 为什么需要它：bot 自身的出网靠本模块的 undici dispatcher，只作用于本进程、且**不写回
 * process.env**；而 systemd 起的服务环境里没有 *_proxy，子进程继承到的就是「无代理」环境，
 * 会表现为直连外网超时（见 cron-exec.ts、opencode/env.ts）。故凡是要出网的子进程都须补上。
 *
 * @param proxyUrl 代理地址；默认取 config.proxy.url，留空则维持直连（仍会排除本机）。
 * @returns 供 spawn/exec 合并进子进程 env 的对象。
 */
export function proxyEnv(proxyUrl: string = config.proxy.url): NodeJS.ProcessEnv {
  const merged = mergeNoProxy();
  const env: NodeJS.ProcessEnv = { no_proxy: merged, NO_PROXY: merged };
  const proxy = proxyUrl.trim();
  if (proxy) {
    env.http_proxy = env.HTTP_PROXY = proxy;
    env.https_proxy = env.HTTPS_PROXY = proxy;
    env.all_proxy = env.ALL_PROXY = proxy;
  }
  return env;
}
