// 路由的账号边界：单号接口缺 id ⇒ 400；全局/可选接口不偷偷读某个号。
//
// 这一层是“账号在构造 store 时选定”的用户可见面：没有服务端“当前账号”，
// 所以缺 id 必须明确拒绝，而不是回落到第一个号。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mcloudRoutes } from '../src/mcloud/routes.ts';
import { memAccountStore } from '../src/store/memory.ts';
import { upsertAccount } from '../src/mcloud/accounts.ts';
import { testDeps } from './helpers.ts';
import type { RouteEntry } from '../src/app/routes/support.ts';

const NOW = '2026-12-03T00:00:00.000Z';

function routes(store: ReturnType<typeof memAccountStore>): RouteEntry[] {
  return mcloudRoutes(testDeps(store, { now: NOW }));
}

function route(rs: RouteEntry[], method: string, path: string): RouteEntry {
  const r = rs.find((x) => x.method === method && x.path === path);
  assert.ok(r, `没有路由 ${method} ${path}`);
  return r;
}

async function call(r: RouteEntry, req: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await r.handler(req as never);
  return { status: res.status, body: res.body ? JSON.parse(res.body) : null };
}

test('单号接口缺 account ⇒ 400 AccountRequired（不回落到第一个号）', async () => {
  const store = memAccountStore('test');
  upsertAccount(store, 'Basic bW9iaWxlOjEzODAwMDEzODAwOnRva2Vu', NOW, 'A');
  const rs = routes(store);

  const cases: [string, string, Record<string, unknown>][] = [
    ['GET', '/plugins/mcloud/api/exchange', {}],
    ['GET', '/plugins/mcloud/api/matrix', {}],
    ['GET', '/plugins/mcloud/api/session', {}],
    ['GET', '/plugins/mcloud/api/live/raw', {}],
  ];
  for (const [method, path, req] of cases) {
    const out = await call(route(rs, method, path), { method, path, query: '', ...req });
    assert.equal(out.status, 400, `${method} ${path} 缺号应当 400，实际 ${out.status}`);
    assert.equal(out.body.code, 'AccountRequired', `${method} ${path} 的 code 不对：${out.body.code}`);
  }
});

test('/readings 不选号 ⇒ 200 空壳；选了号 ⇒ 账号块给那个号', async () => {
  const store = memAccountStore('test');
  const up = upsertAccount(store, 'Basic bW9iaWxlOjEzODAwMDEzODAwOnRva2Vu', NOW, 'A');
  const rs = routes(store);
  const rd = route(rs, 'GET', '/plugins/mcloud/api/readings');

  const none = await call(rd, { method: 'GET', path: rd.path, query: '' });
  assert.equal(none.status, 200);
  assert.equal(none.body.account.id, null);
  assert.equal(none.body.daily.last, null);

  const one = await call(rd, { method: 'GET', path: rd.path, query: `account=${up.account.id}` });
  assert.equal(one.status, 200);
  assert.equal(one.body.account.id, up.account.id);
  assert.ok(one.body.daily, '选了号就要给账号块');
});

test('账号 id 不存在 ⇒ 400 AccountNotFound（不静默换成别的号）', async () => {
  const store = memAccountStore('test');
  upsertAccount(store, 'Basic bW9iaWxlOjEzODAwMDEzODAwOnRva2Vu', NOW, 'A');
  const rs = routes(store);
  const out = await call(route(rs, 'GET', '/plugins/mcloud/api/matrix'), {
    method: 'GET',
    path: '/plugins/mcloud/api/matrix',
    query: 'account=ghost',
  });
  assert.equal(out.status, 400);
  assert.equal(out.body.code, 'AccountNotFound');
});
