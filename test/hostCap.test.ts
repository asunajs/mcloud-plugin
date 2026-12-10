import { test } from 'node:test';
import assert from 'node:assert/strict';

import { probeNativeTls } from '../src/mcloud/hostCap.ts';


test('⚠ 能力探测**恒为能**，不再发请求', async () => {
  // 请求现在走插件自己的 node:http(s)（OpenSSL 谈得了 CBC），
  // 早先那条"面板缺 legacy-tls 就不能直播"的限制已经不存在。
  // 留着旧实现会把整趟任务挡掉 —— 表现是 200 毫秒就结束、
  // 日志说"这个面板二进制缺直播要的 TLS 支持"，而实际什么都没试。
  let sent = 0;
  const transport = (async () => { sent += 1; return { error: 'x' }; }) as never;
  const r = await probeNativeTls(transport);
  assert.equal(r.verdict, 'yes');
  assert.equal(sent, 0, '一发请求都不该发');
});
