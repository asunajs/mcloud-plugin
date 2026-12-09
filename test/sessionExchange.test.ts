// H5 换票的**编排层**（`sessionExchange.ts`）—— 步骤机 + 可续期判据。
//
// 守的四条：
// · **一次调用只发一个请求**（面板预算 2000ms；三步要跳三次）
// · **SSO token 不留盘**（一次性，验证 4 分钟后就重放不了）
// · 失败**不每 2 分钟重试**（否则面板上刷一片红，真信息被淹）
// · 票新鲜时**一个请求都不发**（续票 cron 每 2 分钟一跳）

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  JWT_TTL_MS,
  RETRY_AFTER_MS,
  STATE_EXCHANGE,
  STATE_JWT,
  authStatus,
  clearAuth,
  isDuplicateExchange,
  jwtFresh,
  loadExchange,
  loadJwt,
  maskMobile,
  jwtKey,
  needExchange,
  runExchangeStep,
  startExchange,
} from '../src/mcloud/sessionExchange.ts';
import { SESSION_KEY, loadSession } from '../src/store/types.ts';
import { idOf, upsertAccount } from '../src/mcloud/accounts.ts';
import {
  FALLBACK_RECIPE,
  recipeFor,
  recipeParams,
} from '../src/mcloud/h5session.ts';
import { memAccountStore, memGlobalStore } from '../src/store/memory.ts';
import { accountStore, rawStoreOf } from '../src/store/scope.ts';
import type { Transport } from '../src/mcloud/client.ts';
import type { BuiltRequest } from '../src/mcloud/h5.ts';
import { setTestAuth, testAuth } from './helpers.ts';

const NOW = '2026-10-14T08:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const AUTH = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2Vu';

function fakeUpstream(over: { specFail?: boolean; login?: string } = {}) {
  const sent: BuiltRequest[] = [];
  const transport = (async (req: BuiltRequest) => {
    sent.push(req);
    if (req.url.includes('querySpecTokenV2')) {
      return {
        status: 200,
        headers: {},
        body: over.specFail
          ? JSON.stringify({ success: false, code: '0505', message: '凭据不认' })
          : JSON.stringify({ success: true, code: '0000', message: 'ok', data: { token: 'SSO' } }),
      };
    }
    if (req.url.includes('/api/timestamp')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, result: 1700000000000 }) };
    }
    // ④ smid 风控上报（换 `deviceId`）—— 它是**另一台主机**，判据也是数字码 1100
    if (req.url.includes('/deviceprofile/v4')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 1100, detail: { deviceId: 'MOCKDEV' } }) };
    }
    return {
      status: 200,
      headers: {},
      body: over.login ?? JSON.stringify({ code: 0, msg: 'ok', result: { token: 'JWT-1', mobile: '13800013800' } }),
    };
  }) as Transport;
  return { transport, sent };
}

async function drive(
  store: ReturnType<typeof memAccountStore>,
  transport: Transport,
  recipe: 'sign-in' | 'msg-push-on' = 'sign-in',
) {
  const notes: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const r = await runExchangeStep({ store, transport, nowIso: NOW }, recipe);
    notes.push(r.note);
    if (r.done) return { notes, last: r };
  }
  throw new Error(`跑了 6 步还没结束：\n${notes.join('\n')}`);
}

test('收凭据：只收下、**不发请求**；坏的输入什么都不写', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  // 注意： 起判据变了：**多一个空格不算坏输入**（"怎么贴都要接住"）。
  // 真正"坏"的是**认不出是凭据**的东西（中文、截图里的废话、只有 scheme）。
  const bad = startExchange(store, '这不是凭据', NOW);
  assert.equal(bad.ok, false);
  assert.equal(testAuth(store), null, '坏的输入不该留下凭据');

  // 脏但真是凭据 ⇒ 收下，而且**存的是归一后的形状**（多空格/大小写都被抹平）
  const store2 = memAccountStore('test');
  store2.ensureSchema();
  setTestAuth(store2, AUTH, NOW);
  const messy = startExchange(store2, '  basic    bW9iaWxlOjEzODAwMDAwMDAwOnRva2Vu  ', NOW);
  assert.equal(messy.ok, true, '多几个空格不该被拒');
  assert.equal(testAuth(store2), AUTH, '存进去的必须是归一后的 `Basic …`');

  setTestAuth(store, AUTH, NOW);
  const ok = startExchange(store, AUTH, NOW);
  assert.equal(ok.ok, true);
  assert.equal(testAuth(store), AUTH);
  assert.equal(loadExchange(store)!.step, 'spec-token', '收下 = 起一轮，但不推');

  // 只读状态**不回显凭据**
  const st = authStatus(store);
  assert.equal(st.present, true);
  assert.equal(st.fingerprint!.length, 16);
  assert.ok(!JSON.stringify(st).includes('bW9iaWxl'));
});

test('三步：一次调用一个请求，顺序固定，跑完存住票', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  const { transport, sent } = fakeUpstream();
  const { notes, last } = await drive(store, transport);

  assert.equal(last.ok, true, notes.join('\n'));
  assert.deepEqual(
    sent.map((r) => r.url.replace(/^https?:\/\/[^/]+/, '').split('?')[0]),
    [
      '/user/querySpecTokenV2',
      '/ycloud/api/timestamp',
      '/ycloud/auth-service/auth/tyrzLogin',
      // 注意：第四步是**另一条链**：换 `deviceId`（smid 风控上报）。
      // 没有它，领取类接口会回 615 而文案说"活动太火爆啦"（findings F-018）
      '/deviceprofile/v4',
    ],
  );
  assert.equal(loadSession(store)!.deviceId, 'BMOCKDEV', 'deviceId 要写进会话（前面拼了 B）');
  const rec = loadJwt(store)!;
  assert.equal(rec.jwt, 'JWT-1');
  assert.equal(rec.mobile, '13800013800');
  assert.ok(rec.referer.includes('token=SSO'), 'referer 是那一页的（带本次 SSO）');
  assert.equal(jwtFresh(store, NOW_MS), true);
});

test('⚠ SSO token **不留盘**（它是一次性的，留着只是"下次也许还能用"的错觉）', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  const { transport, sent } = fakeUpstream();
  // 走两步：SSO 换到了、还没换票
  await runExchangeStep({ store, transport, nowIso: NOW });
  await runExchangeStep({ store, transport, nowIso: NOW });
  assert.equal(loadExchange(store)!.ssoToken, 'SSO', '中途要用它，所以在状态里');

  await drive(store, transport);
  // 注意：判据是**字段没了**，不是"字符串里没有 SSO" —— referer 里本来就含 `token=SSO`
  assert.equal(loadExchange(store)!.ssoToken, undefined, '跑完就不该留着');
  assert.equal((loadExchange(store) as { ts?: string }).ts, undefined, '时间戳也一样');
  assert.equal(sent.length >= 3, true);
});

test('换到的票顺手补进**既有会话**（已配好 cookie 的人什么都不用改）', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(SESSION_KEY, JSON.stringify({ cookie: 'c=1', jwt: 'OLD', savedAt: NOW }), NOW);
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  const { transport } = fakeUpstream();
  await drive(store, transport);
  assert.equal(loadSession(store)!.jwt, 'JWT-1', '旧票该被换掉');
  assert.equal(loadSession(store)!.cookie, 'c=1', 'cookie 不是这条链管的');
});

test('⚠ 没有会话时要**新建**一个 —— 只贴原生凭据的人也必须能用', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  const { transport } = fakeUpstream();
  await drive(store, transport);
  // 这一条差点漏掉：只写 `STATE_JWT` 的话，任务读票走的是 `loadSession`，
  // 于是"换票成功却依然未登录" —— 而这正是这个功能的目标场景
  const sess = loadSession(store);
  assert.ok(sess, '换到票就该有一份会话');
  assert.equal(sess.jwt, 'JWT-1');
  assert.equal(sess.cookie, '', 'cookie 留空是合法的');
});

test('只有票、没有 cookie 也算一份会话（H5 那族本来就不发 cookie）', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  const { transport } = fakeUpstream();
  await drive(store, transport);
  store.setState(SESSION_KEY, JSON.stringify({ cookie: '', jwt: 'JWT-1', savedAt: NOW }), NOW);
  assert.equal(loadSession(store)!.jwt, 'JWT-1');
  store.setState(SESSION_KEY, JSON.stringify({ cookie: '', jwt: '', savedAt: NOW }), NOW);
  assert.equal(loadSession(store), null);
});

test('上游失败：如实说、且**结束这一轮**（不让界面的循环一直转）', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  const { transport } = fakeUpstream({ specFail: true });
  const r = await runExchangeStep({ store, transport, nowIso: NOW });
  assert.equal(r.ok, false);
  assert.equal(r.done, true);
  assert.match(r.note, /凭据不认/);
  assert.equal(loadExchange(store)!.ok, false);
  assert.equal(loadJwt(store), null, '失败了不该留下一张票');
});

test('HTTP 失败：停在**那一步**（不是从头再来）', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  let fail = true;
  const sent: BuiltRequest[] = [];
  const transport = (async (req: BuiltRequest) => {
    sent.push(req);
    if (fail) return { error: '请求失败: http status: 502' };
    return { status: 200, headers: {}, body: JSON.stringify({ success: true, data: { token: 'SSO' } }) };
  }) as Transport;
  const r = await runExchangeStep({ store, transport, nowIso: NOW });
  assert.equal(r.ok, false);
  assert.match(r.note, /502/);
  assert.equal(loadExchange(store)!.step, 'done');

  // 重新起一轮（等价于"再点一次换票"）
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  fail = false;
  const r2 = await runExchangeStep({ store, transport, nowIso: NOW });
  assert.equal(r2.ok, true);
  assert.equal(loadExchange(store)!.step, 'timestamp');
});

test('`needExchange`：没凭据/票新鲜 ⇒ 不发；过期/从没换过 ⇒ 换', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  assert.equal(needExchange(store, NOW_MS), false, '没凭据 —— 换不了，也别报错');

  setTestAuth(store, AUTH, NOW);

  startExchange(store, AUTH, NOW);
  assert.equal(needExchange(store, NOW_MS), true, '起了轮但还没跑完 ⇒ 接着走');

  const { transport } = fakeUpstream();
  await drive(store, transport);
  assert.equal(needExchange(store, NOW_MS), false, '票新鲜 ⇒ 一个请求都不发');
  // 过期后 ⇒ 该续
  assert.equal(jwtFresh(store, NOW_MS + JWT_TTL_MS + 1000), false);
  assert.equal(needExchange(store, NOW_MS + JWT_TTL_MS + 1000), true);
});

test('`needExchange`：失败之后**隔 30 分钟**才再试（否则每 2 分钟刷一片红）', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  const { transport } = fakeUpstream({ specFail: true });
  await runExchangeStep({ store, transport, nowIso: NOW });
  assert.equal(loadExchange(store)!.ok, false);

  assert.equal(needExchange(store, NOW_MS + 60_000), false, '刚失败过 ⇒ 别急着再试');
  assert.equal(needExchange(store, NOW_MS + RETRY_AFTER_MS + 1000), true, '隔够了就该再试');
});

test('清空：进度与票一起清（账号凭据由删账号清）', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  setTestAuth(store, AUTH, NOW);
  startExchange(store, AUTH, NOW);
  const { transport } = fakeUpstream();
  await drive(store, transport);
  clearAuth(store, NOW);
  assert.equal(loadExchange(store), null, '换票进度该被清掉');
  assert.equal(loadJwt(store), null, '票该被清掉');
  assert.equal(authStatus(store).present, true, '凭据是账号记录，不该被 clearAuth 抹掉');
});

test('没有待换票的任务时：一步都不发，直接 done', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  const { transport, sent } = fakeUpstream();
  const r = await runExchangeStep({ store, transport, nowIso: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.done, true);
  assert.equal(sent.length, 0);
});

test('手机号脱敏：只留前 3 后 4', async () => {
  assert.equal(maskMobile('13800013800'), '138****3800');
  assert.equal(maskMobile('123'), '***');
});

// 多账号：票**必须按账号分开**

test('⚠ 多账号：票不能串（B 的请求不能带 A 的票）', async () => {
  const store = memAccountStore('test');
  const A = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2VuQQ==';
  const B = 'Basic bW9iaWxlOjEzOTAwMDAwMDAwOnRva2VuQg==';
  upsertAccount(store, A, NOW, 'A 号');
  upsertAccount(store, B, NOW, 'B 号');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, idOf(A));
  const oneB = accountStore(raw, idOf(B));

  const a = fakeUpstream({ login: JSON.stringify({ code: 0, msg: 'ok', result: { token: 'JWT-A', mobile: '138' } }) });
  assert.equal(needExchange(oneA, NOW_MS), true, 'A 还没票 ⇒ 要换');
  startExchange(oneA, A, NOW);
  await drive(oneA, a.transport);
  assert.equal(loadJwt(oneA)?.jwt, 'JWT-A', 'A 换到了自己的票');
  assert.equal(jwtFresh(oneA, NOW_MS), true);

  assert.equal(loadJwt(oneB), null, 'B 名下不该有票（有的话就是拿到了 A 那张）');
  assert.equal(jwtFresh(oneB, NOW_MS), false, '⚠ B 的票不新鲜 ⇒ 必须去换');
  assert.equal(needExchange(oneB, NOW_MS), true, '⚠ 这里返回 false 就是串票那个 bug');

  const b = fakeUpstream({ login: JSON.stringify({ code: 0, msg: 'ok', result: { token: 'JWT-B', mobile: '139' } }) });
  startExchange(oneB, B, NOW);
  await drive(oneB, b.transport);
  assert.equal(loadJwt(oneB)?.jwt, 'JWT-B', 'B 换到的是 B 的票');
  assert.equal(loadJwt(oneA)?.jwt, 'JWT-A', '⚠ A 的票被 B 覆盖了');
  assert.equal(needExchange(oneA, NOW_MS), false, 'A 的票还新 ⇒ 不该重换');
});

test('⚠ 多账号：换票进度也要分开（否则 B 会接着 A 的半截进度走）', async () => {
  const store = memAccountStore('test');
  const A = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2VuQQ==';
  const B = 'Basic bW9iaWxlOjEzOTAwMDAwMDAwOnRva2VuQg==';
  upsertAccount(store, A, NOW, 'A');
  upsertAccount(store, B, NOW, 'B');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, idOf(A));
  const oneB = accountStore(raw, idOf(B));

  const a = fakeUpstream();
  startExchange(oneA, A, NOW);
  await runExchangeStep({ store: oneA, transport: a.transport, nowIso: NOW });
  const stepA = loadExchange(oneA);
  assert.ok(stepA, 'A 有进度');
  assert.notEqual(stepA.step, 'done', 'A 停在中间');

  assert.equal(loadExchange(oneB), null, '⚠ B 读到了 A 的半截进度');
  assert.deepEqual(loadExchange(oneA), stepA, 'A 的进度不该被动过');
});

test('⚠ 清票只清**绑定的账号**那两格（别顺手删了别人的）', async () => {
  const store = memAccountStore('test');
  const A = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2VuQQ==';
  const B = 'Basic bW9iaWxlOjEzOTAwMDAwMDAwOnRva2VuQg==';
  upsertAccount(store, A, NOW, 'A');
  upsertAccount(store, B, NOW, 'B');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, idOf(A));
  const oneB = accountStore(raw, idOf(B));

  for (const [one, tok] of [[oneA, 'JWT-A'], [oneB, 'JWT-B']] as const) {
    startExchange(one, one === oneA ? A : B, NOW);
    await drive(one, fakeUpstream({ login: JSON.stringify({ code: 0, result: { token: tok } }) }).transport);
  }

  clearAuth(oneA, NOW);
  assert.equal(loadJwt(oneA), null, 'A 的票清了');
  assert.equal(loadJwt(oneB)?.jwt, 'JWT-B', '⚠ B 的票被一起清了');
});

test('没有“裸键回落”：票的键一定带账号 id；global store 读会抛', () => {
  const store = memAccountStore('test');
  const one = accountStore(rawStoreOf(store), 'a');
  assert.equal(jwtKey(one), `${STATE_JWT}.a.${FALLBACK_RECIPE}`);
  const g = memGlobalStore();
  assert.throws(() => g.getState(STATE_JWT), /属于账号作用域/);
});

// 配方：每页一张票 + 公共票是兜底

test('⚠ 同一账号、两页：票**必须分开**（"票与票之间逐字节不等"）', async () => {
  // 参考实现的验证结论：「每个页面用自己的参数换自己的票，票与票之间逐字节不等」。
  // 不分的表现是**用错页面的票** —— 而"拿签到页那张去打开启通知页的接口行不行"
  // **没有样本**（参考实现自己标的是"反向未验证"）。
  // 分开放之后"哪一页该用哪张"就是确定的。
  const store = memAccountStore('test');
  store.ensureSchema();
  upsertAccount(store, AUTH, NOW, '一号');
  const one = accountStore(rawStoreOf(store), idOf(AUTH));

  startExchange(one, AUTH, NOW, 'sign-in');
  await drive(one, fakeUpstream({ login: JSON.stringify({ code: 0, result: { token: 'JWT-SIGNIN' } }) }).transport, 'sign-in');
  startExchange(one, AUTH, NOW, 'msg-push-on');
  await drive(one, fakeUpstream({ login: JSON.stringify({ code: 0, result: { token: 'JWT-MSGPUSH' } }) }).transport, 'msg-push-on');

  assert.equal(loadJwt(one, 'sign-in')?.jwt, 'JWT-SIGNIN');
  assert.equal(loadJwt(one, 'msg-push-on')?.jwt, 'JWT-MSGPUSH', '⚠ 两页的票串了');
  assert.notEqual(jwtKey(one, 'sign-in'), jwtKey(one, 'msg-push-on'), '键必须不同');
});

test('⚠ 一页的三枪打的是**同一页**的参数（不是签到页那套）', async () => {
  // 步骤是跨多次调用走的（面板预算 2000ms，三步要跳三次），所以"该次是哪一页"
  // 必须**存在状态里**，不能靠调用方每次都记得传对。
  //
  // 这里钉两件事：
  // ① 状态里记了配方（跨调用找得回来）
  // ② 打出去的参数确实是**那一页**的（不是签到页那套）
  const store = memAccountStore('test');
  store.ensureSchema();
  upsertAccount(store, AUTH, NOW, '一号');
  const one = accountStore(rawStoreOf(store), idOf(AUTH));
  startExchange(one, AUTH, NOW, 'msg-push-on');
  assert.equal(loadExchange(one, 'msg-push-on')?.recipe, 'msg-push-on');

  const up = fakeUpstream();
  await drive(one, up.transport, 'msg-push-on');

  // 注意：第一枪**两条配方是同一个** `toSourceId=001005` —— 这不是 bug：
  // 参考实现注明 `MsgPushOn` 的第一步沿用 `001005`（依据是旁证：Go 侧记的
  // 拍拍页两步流程第一步打的也是它）。所以差异在**第三枪**（`tyrzLogin`）。
  assert.equal(up.sent[0]?.body, '{"toSourceId":"001005"}', '第一枪两页相同');

  const login = up.sent.find((r) => r.url.includes('tyrzLogin'));
  assert.ok(login, '发了 tyrzLogin 那一枪');
  const lb = JSON.stringify(login.body ?? '');
  assert.ok(lb.includes('msgpushon'), `tyrzLogin 该带这一页的 marketName：${lb}`);
  assert.ok(lb.includes('1062'), `…和 sourceId：${lb}`);
  assert.equal(lb.includes('sign_in_3'), false, '⚠ 打成签到页那套了');

  // 注意：传错配方 = "没有待换的任务"（安全失败），不是"打错页" —— 这一点也要钉住，
  // 因为它决定了"调用方忘了传"的后果是**不发请求**而不是**发错请求**。
  const up2 = fakeUpstream();
  const r = await runExchangeStep({ store, transport: up2.transport, nowIso: NOW }, 'sign-in');
  assert.equal(up2.sent.length, 0, '⚠ 传错配方不该发任何请求');
  assert.equal(r.done, true);
});

test('兜底：不知道配方的页面走公共票（`recipeFor`）', async () => {
  // 「公共票是兜底」：参考实现只有两页拿到完整实拍，其余页面**映射到签到页那一套**。
  // 注意这是"不知道自己配方的走兜底"，**不是**"所有页面都用签到页那一套"。
  assert.equal(recipeFor('sign-in'), 'sign-in');
  assert.equal(recipeFor('msg-push-on'), 'msg-push-on', '这一页有实拍 ⇒ 用自己的');
  assert.equal(FALLBACK_RECIPE, 'sign-in');
  // 两页的参数确实不同（逐条都是实拍差异，不是"忘了填"）
  const a = recipeParams('sign-in');
  const b = recipeParams('msg-push-on');
  assert.equal(a.marketName, 'sign_in_3');
  assert.equal(b.marketName, 'msgpushon');
  assert.equal(a.sourceId, '1002');
  assert.equal(b.sourceId, '1062');
  assert.equal(a.h5AppId !== undefined, true, '签到页**有** appID');
  assert.equal(b.h5AppId, undefined, '⚠ 开启通知页**没有** appID（实拍如此，别顺手补齐）');
  assert.equal(a.portalPage, 'mobilecloud');
  assert.equal(b.portalPage, 'hcyview', '⚠ 两页的入口路径段不同');
  assert.equal(a.targetSourceId, '001005');
  assert.equal(b.targetSourceId, undefined, '⚠ 开启通知页**没有** targetSourceId');
});

test('⚠ `401 / 重复请求` 认作"这张 SSO 刚换过"，不是凭据坏了', async () => {
  // 现场：换 SSO 那一步对两个页面是同一枪（同口、同 Authorization、同 toSourceId），
  // 连打两次就回这个。判成失败会让整趟染红，而那一刻签到还在用旧票正常跑。
  const body = JSON.stringify({ code: 401, msg: '重复请求' });
  assert.equal(isDuplicateExchange(body), true);

  // 真正的凭据失效也是 401 —— 那种必须如实失败，不能被这条吞掉
  assert.equal(isDuplicateExchange(JSON.stringify({ code: 401, msg: 'ToKEN 非法' })), false);
  assert.equal(isDuplicateExchange(JSON.stringify({ code: 401 })), false);
  assert.equal(isDuplicateExchange(JSON.stringify({ code: 500, msg: '重复请求' })), false);
  assert.equal(isDuplicateExchange('not json'), false);
});

test('⚠ 换 SSO 被拒（重复请求）时沿用手上那张票，不判整趟失败', async () => {
  const store = memAccountStore('test');
  upsertAccount(store, AUTH, NOW, '一号');
  const one = accountStore(rawStoreOf(store), idOf(AUTH));
  // 先正常换到一张票
  startExchange(one, AUTH, NOW, 'sign-in');
  await drive(one, fakeUpstream().transport);
  const held = loadJwt(one, 'sign-in');
  assert.ok(held, '先换到一张票');

  // 再起一轮：tyrzLogin 回 401 重复请求
  startExchange(one, AUTH, NOW, 'sign-in');
  const up = fakeUpstream({ login: JSON.stringify({ code: 401, msg: '重复请求' }) });
  const r = await drive(one, up.transport);
  assert.equal(r.last.ok, true, `该沿用手上那张，实际：${r.last.note}`);
  assert.match(r.last.note, /重复请求/, '要说清为什么没换成');
  assert.ok(loadJwt(one, 'sign-in')?.jwt, '手上的票没被抹掉');
});

test('⚠ 手上**没有**票时，401 重复请求仍然算失败（不能假装有票）', async () => {
  const store = memAccountStore('test');
  upsertAccount(store, AUTH, NOW, '一号');
  const one = accountStore(rawStoreOf(store), idOf(AUTH));
  startExchange(one, AUTH, NOW, 'sign-in');
  const up = fakeUpstream({ login: JSON.stringify({ code: 401, msg: '重复请求' }) });
  const r = await drive(one, up.transport);
  assert.equal(r.last.ok, false, '没票就不能说"沿用了"');
});
