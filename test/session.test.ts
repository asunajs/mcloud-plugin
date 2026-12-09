// 会话层测试：解析、归一化、脱敏、体检、以及路由接口。
//
// 两条是**安全断言**，不是功能断言：
// ① `sessionStatus()` 的返回值里不能出现凭据原文（它会被接口回显）
// ② `redact()` 对短凭据也不能吐出内容（短到一定程度，前 4 位就是全部）
// 这两条如果松了，表现是「凭据悄悄出现在界面/日志里」，而且没人会立刻发现。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  importSession,
  normalizeCookie,
  parseSessionInput,
  redact,
  sessionStatus,
  verifySession,
} from '../src/mcloud/session.ts';
import { mcloudRoutes } from '../src/mcloud/routes.ts';
import { testDeps } from './helpers.ts';
import { SESSION_KEY, loadSession, saveSession } from '../src/store/types.ts';
import { idOf, upsertAccount } from '../src/mcloud/accounts.ts';
import { DAILY_DONE_KEY, DAILY_LAST_KEY, readDailyRun } from '../src/mcloud/dailyState.ts';
import { STATE_LAST_TASKLIST } from '../src/mcloud/tasks/taskList.ts';
import { SHOW_LOADING } from '../src/mcloud/h5.ts';
import { memAccountStore, memGlobalStore } from '../src/store/memory.ts';
import { accountStore, rawStoreOf } from '../src/store/scope.ts';
import { generateSignature } from '../src/mcloud/sign.ts';
import type { Transport } from '../src/mcloud/client.ts';

const NOW = '2026-10-13T01:00:00.000Z';
const COOKIE = 'SESSIONID=abcdef1234567890; UID=998877';

const okTransport: Transport = async () => ({ status: 200, headers: {}, body: '{"code":0,"msg":"success"}' });
const logNothing = () => {};

test('解析：cookie 串 / JSON / 包一层 / cookies 数组 / jwt 别名', async () => {
  // ① 纯 cookie 串
  const a = parseSessionInput(COOKIE, NOW);
  assert.equal(a.ok, true);
  assert.equal(a.ok && a.session.cookie, COOKIE);

  // ② JSON
  const b = parseSessionInput(
    JSON.stringify({ cookie: COOKIE, jwt: 'J', deviceId: 'D', userAgent: 'UA' }),
    NOW,
  );
  assert.equal(b.ok && b.session.jwt, 'J');
  assert.equal(b.ok && b.session.deviceId, 'D');

  // ③ 包一层（脚本传参常见形状）
  const c = parseSessionInput(JSON.stringify({ session: JSON.stringify({ cookie: COOKIE }) }), NOW);
  assert.equal(c.ok && c.session.cookie, COOKIE);

  // ④ cookies 数组（devtools 复制常见）
  const d = parseSessionInput(JSON.stringify({ cookies: ['a=1', 'b=2', 'bad'] }), NOW);
  assert.equal(d.ok && d.session.cookie, 'a=1; b=2');

  // ⑤ jwt 的几种叫法
  for (const key of ['jwt', 'jwttoken', 'JWT_TOKEN']) {
    const r = parseSessionInput(JSON.stringify({ cookie: COOKIE, [key]: 'T' }), NOW);
    assert.equal(r.ok && r.session.jwt, 'T', `${key} 应当被认出来`);
  }

  // 失败路径要给人话
  assert.equal(parseSessionInput('', NOW).ok, false);
  assert.equal(parseSessionInput('随便一句话', NOW).ok, false);
  assert.equal(parseSessionInput('{', NOW).ok, false);
  assert.equal(parseSessionInput('[1,2]', NOW).ok, false);
  assert.equal(parseSessionInput('{"deviceId":"D"}', NOW).ok, false);
  const noCookie = parseSessionInput('{"deviceId":"D"}', NOW);
  assert.match(noCookie.ok ? '' : noCookie.reason, /cookie/);
});

test('归一化：属性段不该出现在 cookie 头里', async () => {
  assert.equal(
    normalizeCookie('SESSIONID=abc; Path=/; Domain=.139.com; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure'),
    'SESSIONID=abc',
  );
  assert.equal(normalizeCookie('  a=1 ;; b=2 ; '), 'a=1; b=2');
  assert.equal(normalizeCookie('Path=/'), '', '只剩属性就是空');
});

test('脱敏：短凭据也不能吐内容，长凭据只给前 4 位', async () => {
  assert.equal(redact(undefined), '（无）');
  assert.equal(redact(''), '（无）');
  const short = redact('abc');
  assert.equal(short.includes('abc'), false, '太短的不能显示内容');
  const long = redact(COOKIE);
  assert.equal(long.includes(COOKIE), false);
  assert.ok(long.startsWith(COOKIE.slice(0, 4)), '前 4 位是允许的');
  assert.match(long, /共 \d+ 字符/);
});

test('安全断言：状态里没有凭据原文', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  importSession(
    store,
    { cookie: COOKIE, jwt: 'JWT-SECRET-VALUE', savedAt: NOW },
    NOW,
  );
  const st = sessionStatus(store, NOW);
  const asText = JSON.stringify(st);
  assert.equal(asText.includes(COOKIE), false, 'cookie 原文不能出现在状态里');
  assert.equal(asText.includes('JWT-SECRET-VALUE'), false, 'jwt 原文不能出现在状态里');
  assert.equal(st.present, true);
  assert.equal(st.ageHours, 0);
  assert.equal(st.lastCheckOk, null, '刚导入还没验 → 不是 true 也不是 false');

  // 年龄会随 now 走
  const later = sessionStatus(store, '2026-10-13T13:00:00.000Z');
  assert.equal(later.ageHours, 12);
});

test('体检：没有会话时一个请求都不发', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  let called = 0;
  const r = await verifySession({
    store,
    transport: async () => {
      called += 1;
      return { status: 200, headers: {}, body: '{}' };
    },
    nowIso: NOW,
  });
  assert.equal(r.ok, false);
  assert.match(r.note, /没有会话/);
  assert.equal(called, 0);
});

test('体检：发出去的请求形状正确，成功与失败都记录在案', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  importSession(store, { cookie: COOKIE, jwt: 'J', deviceId: 'D', savedAt: NOW }, NOW);

  // 用桩**捕获**发出去的请求：体检这条路径的验重点是「构造对不对」，
  // 真 HTTP 往返由 tasklist 那条用例覆盖（那里有 mock 上游）
  let sent: { url: string; method: string; headers: Record<string, string>; body?: string } | null = null;
  const capture: Transport = async (req) => {
    sent = req;
    return { status: 200, headers: {}, body: '{"code":0,"msg":"ok"}' };
  };

  const ok = await verifySession({ store, transport: capture, nowIso: NOW });
  assert.equal(ok.ok, true);
  assert.match(ok.note, /会话有效/);

  const req = sent as unknown as { url: string; method: string; headers: Record<string, string>; body?: string };
  assert.ok(req, '应当发过一次请求');
  // 精确到 query：`infoV3` 是 **GET + ?client=app**（POST 写错过，真面板回了 405）——
  // 所以这里连 query 一起钉住，免得哪天被"同时"改回 POST
  assert.equal(req.url, 'https://m.mcloud.139.com/ycloud/signin/page/infoV3?client=app');
  assert.equal(req.method, 'GET');
  assert.equal(req.body, undefined, 'GET 不该有 body');
  assert.equal(req.headers.jwttoken, 'J', '体检也要带凭据');
  assert.equal(req.headers.cookie, COOKIE);
  assert.equal(req.headers.deviceid, 'D');
  // 原实现这一口也是 `showloading: "true"` —— 早期实现按「体检应该安静点」写成 '0'，
  // 那是脑补，不是事实（同族错误见 h5.ts 的 EP_METHOD 表那段注释）
  assert.equal(req.headers.showloading, SHOW_LOADING);
  // 签名自洽：用发出去的值重算
  assert.equal(
    req.headers['x-signature'],
    generateSignature(req.headers['x-request-id']!, req.headers['x-timestamp']!, req.headers['x-nonce']!, 1, ''),
  );

  const check = JSON.parse(store.getState('mcloud.session.last_check')!);
  assert.equal(check.ok, true);
  assert.equal(check.at, NOW);

  // 上游说凭据过期 → 记为失效，并把上游原始文本留在 note 里
  const bad = await verifySession({
    store,
    transport: async () => ({ status: 200, headers: {}, body: '{"code":4001,"msg":"登录已过期"}' }),
    nowIso: NOW,
  });
  assert.equal(bad.ok, false);
  assert.match(bad.note, /登录已过期/);
  assert.equal(JSON.parse(store.getState('mcloud.session.last_check')!).ok, false);
});

test('路由：状态不回显凭据、导入后立刻真验、坏输入 400、能清空', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  const { account } = upsertAccount(store, 'Basic bW9iaWxlOjEzODAwMDEzODAwOnRva2Vu', NOW, 'A');
  const routes = mcloudRoutes(
    testDeps(store, { transport: okTransport, now: NOW, log: logNothing }),
  );
  const call = async (method: string, path: string, body?: string) => {
    const r = routes.find((x) => x.method === method && x.path === path);
    assert.ok(r, `没有这条路由：${method} ${path}`);
    return await r.handler({ method, path, query: `account=${account.id}`, body });
  };

  // GET 状态：空的时候也 200，且不泄漏
  const g0 = await call('GET', '/plugins/mcloud/api/session');
  assert.equal(g0.status, 200);
  assert.equal(JSON.parse(g0.body).present, false);

  // 导入：坏输入 → 400 且带上人话
  const bad = await call('POST', '/plugins/mcloud/api/session', '随便一句话');
  assert.equal(bad.status, 400);
  assert.ok(JSON.parse(bad.body).error);

  // 导入：cookie 串 → 200 + 真验通过
  const imp = await call('POST', '/plugins/mcloud/api/session', JSON.stringify({ session: COOKIE }));
  assert.equal(imp.status, 200);
  const impBody = JSON.parse(imp.body);
  assert.equal(impBody.imported, true);
  assert.equal(impBody.verified, true);
  assert.equal(imp.body.includes(COOKIE), false, '导入响应里不能回显 cookie');

  // 再取状态：这次 present=true
  const g1 = JSON.parse((await call('GET', '/plugins/mcloud/api/session')).body);
  assert.equal(g1.present, true);
  assert.equal(g1.lastCheckOk, true);

  // 主动验一次
  const v = await call('POST', '/plugins/mcloud/api/session/verify');
  assert.equal(JSON.parse(v.body).verified, true);

  // 清空
  const c = await call('POST', '/plugins/mcloud/api/session', JSON.stringify({ clear: true }));
  assert.equal(JSON.parse(c.body).cleared, true);
  assert.equal(JSON.parse((await call('GET', '/plugins/mcloud/api/session')).body).present, false);

  // 基址配置：默认真上游、坏值 400、设了立刻生效（体检会打到那个地址）
  assert.equal(JSON.parse((await call('GET', '/plugins/mcloud/api/config')).body).baseUrl, '(真主机)');
  const badBase = await call('POST', '/plugins/mcloud/api/config', JSON.stringify({ baseUrl: 'ftp://x' }));
  assert.equal(badBase.status, 400);
  await call('POST', '/plugins/mcloud/api/config', JSON.stringify({ baseUrl: 'http://127.0.0.1:9/' }));
  assert.equal(
    JSON.parse((await call('GET', '/plugins/mcloud/api/config')).body).baseUrl,
    'http://127.0.0.1:9',
    '结尾斜杠要去掉',
  );
  // 设了基址之后，导入会话的体检必须打到那个地址（而不是真上游）
  try {
    let url = '';
    const routes2 = mcloudRoutes(testDeps(store, {
      transport: async (req) => {
        url = req.url;
        return { status: 200, headers: {}, body: '{"code":0,"msg":"ok"}' };
      },
      now: NOW,
      log: logNothing,
    }));
    const h = routes2.find((x) => x.method === 'POST' && x.path.endsWith('/session'))!;
    await h.handler({ method: 'POST', query: `account=${account.id}`, body: JSON.stringify({ session: COOKIE }) });
    assert.equal(url, 'http://127.0.0.1:9/ycloud/signin/page/infoV3?client=app');
  } finally {
    await call('POST', '/plugins/mcloud/api/config', JSON.stringify({ baseUrl: '' }));
  }

  // 任务侧状态
  store.setState(STATE_LAST_TASKLIST, JSON.stringify({ at: NOW, lateMs: 0, value: { total: 3, done: 2 } }), NOW);
  const t = JSON.parse((await call('GET', '/plugins/mcloud/api/tasks')).body);
  assert.equal(t.lastTaskList.value.total, 3);
  assert.deepEqual(t.lastErrorByTask, {}, '没有失败时是空对象');

  // 注意：这条是**真断言**：先写一条失败原因，接口必须把它读出来 ——
  // 如果接口不返回这个字段（早期实现曾因此出错），上面那句 deepEqual({}) 会**永远通过**，
  // 等于没测。负向验证：往 state 里塞一条，必须出现在结果里。
  accountStore(rawStoreOf(store), account.id).setState('mcloud.last_error.prizes', 'code=90001 未登录 @ ' + NOW, NOW);
  const t2 = JSON.parse((await call('GET', '/plugins/mcloud/api/tasks')).body);
  assert.match(t2.lastErrorByTask.prizes ?? '', /90001/);
});

// 会话按账号分（F-049）══════════════════

test('⚠ 多账号：会话不能串（A 的 store 不能读到 B 的票）', () => {
  const store = memAccountStore('test');
  const A = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2VuQQ==';
  const B = 'Basic bW9iaWxlOjEzOTAwMDAwMDAwOnRva2VuQg==';
  upsertAccount(store, A, NOW, 'A 号');
  upsertAccount(store, B, NOW, 'B 号');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, idOf(A));
  const oneB = accountStore(raw, idOf(B));

  saveSession(oneA, { cookie: '', jwt: 'JWT-A', savedAt: '' }, NOW);
  saveSession(oneB, { cookie: '', jwt: 'JWT-B', savedAt: '' }, NOW);
  assert.equal(loadSession(oneA)?.jwt, 'JWT-A');
  assert.equal(loadSession(oneB)?.jwt, 'JWT-B');
  assert.notEqual(loadSession(oneA)?.jwt, loadSession(oneB)?.jwt, '两个账号必须读到不同的会话');
});

test('没有“裸键回落”：global store 读会话直接抛', () => {
  const g = memGlobalStore();
  assert.throws(() => g.getState(SESSION_KEY), /属于账号作用域/);
});

test('⚠ 多账号：「今天跑完了」的标记不能是全局的（否则第二个账号被整个跳过）', () => {
  const store = memAccountStore('test');
  const A = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2VuQQ==';
  const B = 'Basic bW9iaWxlOjEzOTAwMDAwMDAwOnRva2VuQg==';
  upsertAccount(store, A, NOW, 'A');
  upsertAccount(store, B, NOW, 'B');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, idOf(A));
  const oneB = accountStore(raw, idOf(B));

  const today = NOW.slice(0, 10);
  oneA.setState(DAILY_DONE_KEY, today, NOW);
  assert.equal(oneA.getState(DAILY_DONE_KEY), today, 'A 落下了标记');
  assert.notEqual(oneB.getState(DAILY_DONE_KEY), today, '⚠ B 读到了 A 的标记');
});

test('⚠ 多账号：「上次跑成什么样」也不能是全局的', () => {
  const store = memAccountStore('test');
  const A = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2VuQQ==';
  const B = 'Basic bW9iaWxlOjEzOTAwMDAwMDAwOnRva2VuQg==';
  upsertAccount(store, A, NOW, 'A');
  upsertAccount(store, B, NOW, 'B');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, idOf(A));
  const oneB = accountStore(raw, idOf(B));

  oneA.setState(DAILY_LAST_KEY, JSON.stringify({ at: NOW, ok: true, note: 'A 的结果', steps: [] }), NOW);
  assert.equal(readDailyRun(oneB), null, '⚠ B 读到了 A 的“上次结果”');
});

test('配置类的键**不**按账号分（分了反而错）', () => {
  const store = memAccountStore('test');
  const A = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2VuQQ==';
  upsertAccount(store, A, NOW, 'A');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, idOf(A));
  const oneB = accountStore(raw, idOf('19900000000'));
  oneA.setState('mcloud.exchange.target_hour', '10', NOW);
  assert.equal(oneB.getState('mcloud.exchange.target_hour'), '10', '配置不按账号分 ⇒ 两个 store 都生效');
});
