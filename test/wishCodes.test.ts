// 「许愿活动」领抽奖码（`src/mcloud/tasks/wishCodes.ts`）。
//
// 判据都来自真号验证：
// - `task/list` 是 **GET**，且**必须**带 `platform/appVersion/channel`（少了回 404，不是 401）；
// - 每条任务带 `autoAdvanceable` / `clickAdvance` 两个上游自己标的布尔；
// - `task/auto-advance` 回 `{code:0,result:{advancedTasks:[{taskCode,…}]}}`。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  autoAdvanceRequest,
  parseAdvanced,
  parseWishTasks,
  runWishCodes,
  taskListRequest,
  WISH_QUERY,
} from '../src/mcloud/tasks/wishCodes.ts';
import { memAccountStore } from '../src/store/memory.ts';
import { jwtKey } from '../src/mcloud/sessionExchange.ts';
import type { BuiltRequest } from '../src/mcloud/h5.ts';
import type { TaskDeps } from '../src/mcloud/tasks/base.ts';
import { setTestAuth } from './helpers.ts';

const NOW = '2026-11-27T00:30:00.000Z';
const SESSION_KEY = 'mcloud.session';

function harness(handler: (url: string) => unknown) {
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: 'JWT', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  setTestAuth(store, 'Basic bW9iaWxlOjEzODAwMDEzODAwOnRva2Vu', NOW);
  store.setState(jwtKey(store), JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  const sent: BuiltRequest[] = [];
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    const r = handler(String(req.url));
    return { status: 200, headers: {}, body: JSON.stringify(r) };
  }) as never;
  const deps = { store, transport, nowIso: NOW, now: () => NOW, nowMs: () => Date.parse(NOW), baseUrl: undefined } as unknown as TaskDeps;
  return { deps, sent, store };
}

test('`task/list` 是 GET，且**必须**带 platform/appVersion/channel（少了回 404）', () => {
  const s = { jwt: 'J', cookie: '', userAgent: undefined };
  const req = taskListRequest(s);
  assert.equal(req.method, 'GET');
  const qs = new URL(String(req.url)).searchParams;
  assert.equal(qs.get('platform'), WISH_QUERY.platform);
  assert.equal(qs.get('appVersion'), WISH_QUERY.appVersion);
  assert.equal(qs.get('channel'), WISH_QUERY.channel);
  // 少了任何一个都不行 —— 这条钉住"别把它们当可选"
  for (const k of ['platform', 'appVersion', 'channel']) {
    assert.ok(qs.has(k), `缺了 ${k}`);
  }
});

test('`auto-advance` 是 POST，body 与 task/list 同参数', () => {
  const req = autoAdvanceRequest({ jwt: 'J', cookie: '', userAgent: undefined });
  assert.equal(req.method, 'POST');
  assert.deepEqual(JSON.parse(String(req.body)), { ...WISH_QUERY });
});

test('解析任务表：只取判据那几格，`autoAdvanceable` / `clickAdvance` 认布尔真值', () => {
  const got = parseWishTasks({
    tasks: [
      { taskId: 1016, taskCode: 'DAILY_CHECKIN', taskName: '每日打卡', taskState: 'WAIT', autoAdvanceable: true, clickAdvance: false },
      { taskId: 1011, taskCode: 'PC_UPLOAD', taskName: 'PC上传', taskState: 'WAIT', autoAdvanceable: false, clickAdvance: true },
      { taskId: 1004, taskCode: 'AI_LINGXI', taskName: '灵犀', taskState: 'FINISH', autoAdvanceable: false, clickAdvance: false },
      // 没有 taskId 的丢掉
      { taskCode: 'BROKEN' },
    ],
  });
  assert.equal(got.length, 3);
  assert.deepEqual(got[0], {
    taskId: 1016,
    taskCode: 'DAILY_CHECKIN',
    taskName: '每日打卡',
    taskState: 'WAIT',
    autoAdvanceable: true,
    clickAdvance: false,
    buttonAction: '',
  });
  assert.equal(got[1]!.clickAdvance, true);
  assert.equal(got[2]!.taskState, 'FINISH');
});

test('解析 auto-advance 回执：只取 taskCode', () => {
  assert.deepEqual(parseAdvanced({ advancedTasks: [{ taskCode: 'DAILY_CHECKIN' }, { taskCode: 'X' }] }), [
    'DAILY_CHECKIN',
    'X',
  ]);
  assert.deepEqual(parseAdvanced({}), []);
  assert.deepEqual(parseAdvanced(null), []);
});

test('既没有 auto 也没有 click ⇒ 一发写请求都不发（省流量）', async () => {
  const { deps, sent } = harness(() => ({
    code: 0,
    result: {
      tasks: [
        { taskId: 1004, taskCode: 'AI_LINGXI', taskState: 'FINISH', autoAdvanceable: false, clickAdvance: false },
        { taskId: 1015, taskCode: 'AI_ERASE', taskState: 'WAIT', autoAdvanceable: false, clickAdvance: false, button: { action: 'popjump' } },
      ],
    },
  }));
  const r = await runWishCodes(deps);
  assert.equal(r.ok, true);
  assert.equal(r.idle, true);
  assert.match(r.note, /没有能自动领/);
  assert.equal(sent.filter((x) => /auto-advance|page\/click/.test(String(x.url))).length, 0, '不该发写请求');
});

test('`clickAdvance` 的逐条点（body 四个键都要：platform/appVersion/channel/taskId）', async () => {
  const { deps, sent } = harness((url) => {
    if (url.includes('task/list')) {
      return {
        code: 0,
        result: {
          tasks: [
            { taskId: 1017, taskCode: 'CLOUD_SIGN_IN', taskState: 'WAIT', autoAdvanceable: false, clickAdvance: true, button: { action: 'popjump' } },
            { taskId: 1011, taskCode: 'PC_UPLOAD', taskState: 'WAIT', autoAdvanceable: false, clickAdvance: true, button: { action: 'popjump' } },
          ],
        },
      };
    }
    return { code: 0, result: { task: { taskState: 'FINISH' } } };
  });
  const r = await runWishCodes(deps);
  assert.equal(r.ok, true);
  assert.match(r.note, /领到 2 张许愿码/);
  const clicks = sent.filter((x) => String(x.url).includes('page/click'));
  assert.equal(clicks.length, 2, '两条 clickAdvance 各一发');
  const body = JSON.parse(String(clicks[0]!.body));
  assert.deepEqual(body, { ...WISH_QUERY, taskId: 1017 });
});

test('`popAdvanceJump` 那条**不能**走 page/click（页面 JS 明确排除它）', async () => {
  const { deps, sent } = harness((url) => {
    if (url.includes('task/list')) {
      return {
        code: 0,
        result: {
          tasks: [
            { taskId: 1099, taskCode: 'WEIRD', taskState: 'WAIT', autoAdvanceable: false, clickAdvance: true, button: { action: 'popAdvanceJump' } },
          ],
        },
      };
    }
    return { code: 0, result: {} };
  });
  const r = await runWishCodes(deps);
  assert.match(r.note, /没有能自动领/);
  assert.equal(sent.filter((x) => String(x.url).includes('page/click')).length, 0);
});

test('有可自动推进的 ⇒ 推一次，并把推进了哪几条说出来', async () => {
  const { deps, sent } = harness((url) => {
    if (url.includes('task/list')) {
      return {
        code: 0,
        result: {
          tasks: [
            { taskId: 1016, taskCode: 'DAILY_CHECKIN', taskState: 'WAIT', autoAdvanceable: true, clickAdvance: false },
            { taskId: 1004, taskCode: 'AI_LINGXI', taskState: 'FINISH', autoAdvanceable: false, clickAdvance: false },
          ],
        },
      };
    }
    return { code: 0, result: { advancedTasks: [{ taskCode: 'DAILY_CHECKIN' }] } };
  });
  const r = await runWishCodes(deps);
  assert.equal(r.ok, true);
  assert.match(r.note, /领到 1 张许愿码：DAILY_CHECKIN/);
  assert.equal(sent.filter((x) => String(x.url).includes('auto-advance')).length, 1);
});

test('上游拒绝时如实说（不假装领到）', async () => {
  const { deps } = harness((url) => {
    if (url.includes('task/list')) return { code: 0, result: { tasks: [{ taskId: 1016, autoAdvanceable: true, taskState: 'WAIT' }] } };
    return { code: 90001, msg: '未登录' };
  });
  const r = await runWishCodes(deps);
  assert.equal(r.ok, false);
  assert.match(r.note, /被拒/);
  assert.match(r.note, /未登录/);
});

test('没有会话 ⇒ 明说"票没换成"，不发请求', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  const sent: BuiltRequest[] = [];
  const deps = {
    store,
    transport: ((req: BuiltRequest) => {
      sent.push(req);
      return { status: 200, headers: {}, body: '{}' };
    }) as never,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => Date.parse(NOW),
    baseUrl: undefined,
  } as unknown as TaskDeps;
  const r = await runWishCodes(deps);
  assert.equal(r.ok, false);
  assert.match(r.note, /还没有网页会话/);
  assert.equal(sent.length, 0);
});

// 豆换码（已整个移除）────────────────────────────────────────────

test('豆换码那一路已删：**任何情况下都不发** `cloud-exchange` 请求', async () => {
  // 它花的是用户自己的 AI豆，而界面上已经没有入口了 —— 留着后端就是"没有开关的花钱路径"。
  // 这条钉住"删干净"：跑多少趟都不许再碰那一发。
  const { deps, sent } = harness((url) => {
    if (url.includes('task/list')) {
      return { code: 0, result: { tasks: [{ taskId: 1004, taskState: 'FINISH', autoAdvanceable: false, clickAdvance: false }] } };
    }
    return { code: 0, result: {} };
  });
  await runWishCodes(deps);
  assert.equal(
    sent.filter((x) => /cloud-exchange/.test(String(x.url))).length,
    0,
    '这个接口不该再被调用',
  );
  // 源码里也不许再出现（防"顺手加回来"）
  const src = (await import('node:fs')).readFileSync('src/mcloud/tasks/wishCodes.ts', 'utf8');
  assert.equal(/cloud-exchange/.test(src), false, '兑换的请求构造应该整段删掉');
});

test('快照：每趟都要落一份（界面读它，不发请求）', async () => {
  const { loadWishSnapshot, saveWishSnapshot } = await import('../src/mcloud/tasks/wishCodes.ts');
  const store = memAccountStore('test');
  store.ensureSchema();
  assert.equal(loadWishSnapshot(store), null, '没跑过就是 null（不是一份空壳）');
  saveWishSnapshot(store, { at: NOW, ok: true, line: '领到 1 张' }, NOW);
  const got = loadWishSnapshot(store);
  assert.deepEqual(got, { at: NOW, ok: true, line: '领到 1 张' });
});

test('跑完一趟后快照里就是那句结论（不是上一次的旧话）', async () => {
  const { loadWishSnapshot } = await import('../src/mcloud/tasks/wishCodes.ts');
  const { deps, store } = harness(() => ({
    code: 0,
    result: { tasks: [{ taskId: 1004, taskState: 'FINISH', autoAdvanceable: false, clickAdvance: false }] },
  }));
  const r = await runWishCodes(deps);
  const snap = loadWishSnapshot(store);
  assert.ok(snap !== null);
  assert.equal(snap!.line, r.note);
  assert.equal(snap!.ok, r.ok);
});

test('「心愿记录不存在，请先许愿」不算失败 —— 那是用户还没参加活动', async () => {
  // 真实账号故障现场（未许愿）：两条 page/click 都回这句，
  // 整趟被染成 `[fail]` —— 看起来像插件坏了。
  const { deps } = harness((url) => {
    if (url.includes('task/list')) {
      return {
        code: 0,
        result: {
          tasks: [
            { taskId: 1017, taskCode: 'CLOUD_SIGN_IN', taskState: 'WAIT', autoAdvanceable: false, clickAdvance: true, button: { action: 'popjump' } },
          ],
        },
      };
    }
    return { code: 500, msg: '心愿记录不存在，请先许愿' };
  });
  const r = await runWishCodes(deps);
  assert.equal(r.ok, true, '不该标成失败');
  assert.equal(r.idle, true);
  assert.match(r.note, /还没参加许愿活动/);
});

test('「攒码截止时间已过」也不算失败 —— 那是上游终态，不是插件坏了', async () => {
  // 上游在说"这个时间窗过去了"，而不是"你这个请求有问题"。
  // 标成 fail 会让人以为要修什么，而它下一趟还是这句 —— 天天红的东西等于没有信号。
  // 与 liveDraw 同口径：「本场已结束」不等于「口令无效」。
  const { deps } = harness((url) => {
    if (url.includes('task/list')) {
      return {
        code: 0,
        result: {
          tasks: [
            { taskId: 1017, taskCode: 'CLOUD_SIGN_IN', taskState: 'WAIT', autoAdvanceable: false, clickAdvance: true, button: { action: 'popjump' } },
          ],
        },
      };
    }
    return { code: 500, msg: '攒码截止时间已过' };
  });
  const r = await runWishCodes(deps);
  assert.equal(r.ok, true, '上游终态不该标成失败');
  assert.equal(r.idle, true);
  assert.match(r.note, /攒码时间已过/, `要说清是时间窗过去了：${r.note}`);
  // 上游原话要留着（排查要看得出是哪一条被拒）
  assert.match(r.note, /截止时间已过/);
});

test('真失败仍然标 fail（别把闸门一并松掉）', async () => {
  const { deps } = harness((url) => {
    if (url.includes('task/list')) {
      return {
        code: 0,
        result: {
          tasks: [
            { taskId: 1017, taskCode: 'CLOUD_SIGN_IN', taskState: 'WAIT', autoAdvanceable: false, clickAdvance: true, button: { action: 'popjump' } },
          ],
        },
      };
    }
    return { code: 500, msg: '系统繁忙' };
  });
  const r = await runWishCodes(deps);
  assert.equal(r.ok, false, '「系统繁忙」是真失败，照旧红');
  assert.match(r.note, /系统繁忙/);
});
