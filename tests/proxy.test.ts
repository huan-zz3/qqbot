/**
 * proxy.test.ts —— src/proxy.js 的 installProxy() / dispatcherFor() 测试。
 *
 * installProxy 覆盖：
 * - 传空字符串 → 不启用（返回 false），全局 dispatcher 保持不变（直连）；
 * - 传代理地址 → 启用（返回 true），全局 dispatcher 被换成 ProxyAgent。
 *
 * dispatcherFor 覆盖（默认读 config.proxy.url，故 PROXY_URL 必须在动态 import 之前设置）：
 * - 配了代理时，本机/私网主机返回非 undefined（直连 dispatcher，绕过全局代理）；
 * - 配了代理时，公网主机（含 172.16-31 之外的 172.*）返回 undefined，走全局代理；
 * - 没配代理（proxyUrl 显式传空——config 已按非空 PROXY_URL 固化，用参数模拟未配置）
 *   时内网地址也返回 undefined：全局本就是直连，无需绕过；
 * - 非法 URL 返回 undefined，报错留给 fetch 本身。
 *
 * installProxy 的入参是 URL 字符串（不读 config），本可直接静态 import；但
 * dispatcherFor 读 config.proxy.url，config 在 import 时固化 env，所以整个文件
 * 统一走「先设 env 再动态 import」（同 gate.test.ts）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { getGlobalDispatcher, ProxyAgent } from "undici";

// dispatcherFor 默认读 config.proxy.url，而 config.ts 在 import 时固化 env——先设再动态引入。
process.env.PROXY_URL = "http://127.0.0.1:7897";

const { installProxy, mergeNoProxy, proxyEnv, dispatcherFor } = await import("../src/proxy.js");

// 先测 no-op：确认空 URL 不会改动全局 dispatcher。
test("empty url is a no-op (keeps the default dispatcher)", () => {
  const before = getGlobalDispatcher();
  assert.equal(installProxy(""), false);
  assert.equal(getGlobalDispatcher(), before);
});

// 再测启用：非空 URL 会把全局 dispatcher 换成 ProxyAgent。
test("non-empty url installs a global ProxyAgent dispatcher", () => {
  assert.equal(installProxy("http://127.0.0.1:7890"), true);
  assert.ok(getGlobalDispatcher() instanceof ProxyAgent);
});

// 代理地址非空：注入 http/https/all_proxy（大小写都写）。
test("proxyEnv injects http/https/all proxy (both cases) when a proxy is set", () => {
  const env = proxyEnv("http://127.0.0.1:7890");
  for (const key of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
    assert.equal(env[key], "http://127.0.0.1:7890", `${key} should be the proxy url`);
  }
});

// 代理地址留空：不注入任何代理变量（维持直连），但本机排除仍在。
test("proxyEnv adds no proxy variables when the proxy url is empty", () => {
  const env = proxyEnv("");
  for (const key of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) {
    assert.equal(env[key], undefined, `${key} should not be set`);
  }
  const hosts = String(env.no_proxy).split(",").map((item) => item.trim());
  for (const host of ["127.0.0.1", "localhost", "::1"]) assert.ok(hosts.includes(host));
});

// mergeNoProxy：覆盖本机地址并保留原有条目。
test("mergeNoProxy always excludes local hosts and keeps existing entries", () => {
  const hosts = mergeNoProxy("example.com, 10.0.0.1").split(",").map((item) => item.trim());
  for (const host of ["127.0.0.1", "localhost", "::1", "example.com", "10.0.0.1"]) {
    assert.ok(hosts.includes(host), `no_proxy should include ${host}`);
  }
});

// dispatcherFor：配了代理（PROXY_URL 已在 import 前设置）时，本机/私网返回直连 dispatcher。
// IPv6 环回 [::1]：WHATWG URL 的 hostname 保留方括号，isPrivateHost 剥掉后才能命中 ::1 分支。
test("dispatcherFor bypasses the proxy for local/private hosts", () => {
  for (const url of [
    "http://10.10.10.21:1234/v1",
    "http://127.0.0.1:1234",
    "http://localhost:1234",
    "http://192.168.1.2",
    "http://172.20.0.1",
    "http://[::1]:1234/v1",
  ]) {
    assert.ok(dispatcherFor(url) !== undefined, `${url} 应返回直连 dispatcher`);
  }
});

// dispatcherFor：公网主机走全局代理；172.16-31 之外的 172.* 不算私网；
// IPv6 非环回地址（[::2]）剥方括号后仍不匹配任何私网规则，不误判。
test("dispatcherFor keeps the global proxy for public hosts", () => {
  for (const url of ["https://api.example.com", "http://172.15.0.1", "http://172.32.0.1", "http://[::2]:1234"]) {
    assert.equal(dispatcherFor(url), undefined, `${url} 应返回 undefined`);
  }
});

// dispatcherFor：没配代理（proxyUrl 显式传空）时内网地址也返回 undefined——全局本就是直连。
test("dispatcherFor returns undefined for everything when no proxy is configured", () => {
  assert.equal(dispatcherFor("http://10.10.10.21:1234/v1", ""), undefined);
  assert.equal(dispatcherFor("https://api.example.com", ""), undefined);
});

// dispatcherFor：非法 URL 返回 undefined，报错交给 fetch 本身。
test("dispatcherFor returns undefined for invalid URLs", () => {
  assert.equal(dispatcherFor("not a url"), undefined);
});
