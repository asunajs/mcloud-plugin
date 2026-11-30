// /h5/playai-page 路由：给调试页换一枚趣玩AI落地页口令（ssoToken）并拼好入口 URL。
//
// 判据来自抓包（mcloud-capture 仓 `app-playai-2026-11-27-samples.txt` §16~§18）：
// 入口 URL 形状 `…/portal/cloudCircle/v1/index.html?path=National_playAI&sourceid=1044
// &token=<ssoToken>&enableShare=1`，页面自己拿 ssoToken 去 tyrzLogin —— 所以这条路由
// 只走第 ① 步（querySpecTokenV2），**不碰**插件的换票状态机。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memStore } from '../src/store/memory.ts';
import { rawStoreOf, scoped } from '../src/store/scoped.ts';
import { mcloudRoutes } from '../src/mcloud/routes.ts';
import { selectAccount, upsertAccount } from '../src/mcloud/accounts.ts';
import { loadExchange } from '../src/mcloud/sessionExchange.ts';
import { testDeps } from './helpers.ts';
import type { Transport } from '../src/mcloud/client.ts';

const NOW = '2026-11-28T12:00:00.000Z';
const AUTH_A = 'Basic bW9iaWxlOjE5OTAwMDAwMDAwOnRva2Vu';
// 与 AUTH_A 不同的另一份凭据（形状相同、载荷不同）—— 测"用谁的身份去换"
const AUTH_B = 'Basic bW9iaWxlOjE5OTAwMDAwMDAwOnRva2VuMg==';
const SSO = 'YZsidssolg' + 'a'.repeat(32);

function routesWith(store: ReturnType<typeof memStore>, seen: { authorization: string }) {
  const transport = ((req: { url: string; headers: Record<string, string> }) => {
    if (req.url.includes('querySpecTokenV2')) {
      seen.authorization = req.headers.Authorization ?? '';
      return {
        status: 200,
        headers: {},
        // 双层信封：`code` 是字符串 "0000"（h5session.ts 头注 ③）
        body: JSON.stringify({ success: true, code: '0000', data: { token: SSO } }),
      };
    }
    throw new Error('意外请求：' + req.url);
  }) as unknown as Transport;
  return mcloudRoutes(testDeps(store, { transport, now: NOW })).find(
    (x) => x.path === '/plugins/mcloud/api/h5/playai-page' && x.method === 'POST',
  )!;
}

interface PageReply {
  ok?: boolean;
  error?: string;
  account?: string;
  label?: string;
  ssoToken?: string;
  url?: string;
  urlTemplate?: string;
  note?: string;
}

test('换到口令并拼好 URL；URL 形状与实拍一致（默认当前账号）', async () => {
  const store = memStore();
  store.ensureSchema();
  const a = upsertAccount(store, AUTH_A, NOW, 'A');
  assert.equal(selectAccount(store, a.account.id, NOW), true, '不选当前的话，`{}` 会正确地 400');
  const seen: { authorization: string } = { authorization: '' };
  const route = routesWith(store, seen);
  const r = JSON.parse(
    (await route.handler({ body: JSON.stringify({}) })).body,
  ) as PageReply;
  assert.equal(r.ok, true);
  assert.equal(r.ssoToken, SSO);
  // URL：`pageUrl(PLAY_AI_RECIPE, …)` 的形状 —— 门户段、path、sourceid、token、enableShare
  assert.equal(
    r.url,
    `https://m.mcloud.139.com/portal/cloudCircle/v1/index.html?path=National_playAI&sourceid=1044&token=${SSO}&enableShare=1`,
  );
  assert.equal(r.urlTemplate?.includes('#ssoToken#'), true, '模板里占位串还在');
  assert.equal(r.urlTemplate?.includes(SSO), false, '模板里不许混进真口令');
  assert.match(r.note ?? '', /一次性/);
});

test('指定账号时用**那个号**的凭据去换（多账号隔离）', async () => {
  const store = memStore();
  store.ensureSchema();
  const a = upsertAccount(store, AUTH_A, NOW, 'A');
  const b = upsertAccount(store, AUTH_B, NOW, 'B');
  const seen: { authorization: string } = { authorization: '' };
  const route = routesWith(store, seen);
  const r = JSON.parse(
    (await route.handler({ body: JSON.stringify({ id: b.account.id }) })).body,
  ) as PageReply;
  assert.equal(r.ok, true);
  assert.equal(r.account, b.account.id);
  assert.equal(seen.authorization, AUTH_B, 'Authorization 必须是指定那号的凭据');
  assert.notEqual(seen.authorization, a.account.auth);
  // 状态机全程没被碰：换票进度一格都没有，插件的票链不受这口令影响
  assert.equal(loadExchange(scoped(rawStoreOf(store), b.account.id)), null);
});

test('列表里没有的账号回 400，不发上游请求', async () => {
  const store = memStore();
  store.ensureSchema();
  const seen: { authorization: string } = { authorization: '' };
  const route = routesWith(store, seen);
  const res = await route.handler({ body: JSON.stringify({ id: 'ghost' }) });
  assert.equal(res.status, 400);
  const r = JSON.parse(res.body) as PageReply;
  assert.match(r.error ?? '', /没有这个账号/);
  assert.equal(seen.authorization, '', '400 就不该打上游（transport 没被碰过）');
});
