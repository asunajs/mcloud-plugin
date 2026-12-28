// 兑换下单 —— 该协议族是**唯一不可逆**的一步（真扣豆），所以这里测的重点不是"能不能下单"，
//
// 口径（代码与这里必须一致）：
// ① **不判** —— 本地判据（清单那几档"不能兑"、余额够不够）**一律不参与走向**。
// 不挡路的判据是装饰：算了不用，看代码的人还会以为它在起作用。
// ⇒ 清单只做**选择**；余额那一读的身份是**成交复查的基准**，不是判据。
// ② **滑块不属这一类** —— offset 算错那一枪**不可能成功**（回 514、不成交也不扣豆），
// 所以算不出就不发。那一枪的代价是白耗一次题面，**不是豆**。
// （注意：扣豆是**成交的标志**，是目标不是损失 —— 这一点早期想反过。）
// ③ 成交判据是**余额差**，不是上游响应里那句话（该协议族没有幂等键，`oid` 由服务端生成）。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CODE_SLIDER_WRONG,
  SLIDE_FORM_CONTENT_TYPE,
  SLIDER_ROUNDS,
  STATE_BASE,
  STATE_ORDERED_HOUR,
  STATE_RESULT,
  STATE_STEP,
  STEP_TEXT,
  clearOrder,
  currentStep,
  pickPrize,
  restoreOrder,
  runOrderStep,
  snapshotOrder,
  startOrder,
} from '../src/mcloud/tasks/exchangeOrder.ts';
import { runExchange } from '../src/mcloud/tasks/exchangeRun.ts';
import { STATE_JWT, jwtKey } from '../src/mcloud/sessionExchange.ts';
import { SESSION_KEY } from '../src/store/types.ts';
import { memAccountStore } from '../src/store/memory.ts';
import type { BuiltRequest } from '../src/mcloud/h5.ts';
import type { TaskDeps } from '../src/mcloud/tasks/base.ts';
import { setTestAuth } from './helpers.ts';

const NOW = '2026-10-14T01:00:00.000Z';
const EXCHANGE_V3 = 'exchangeV3';

function mkStore(withDevice = true) {
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: '', jwt: 'J', ...(withDevice ? { deviceId: 'BDEV' } : {}), savedAt: NOW }),
    NOW,
  );
  return store;
}

// 注意：**必须注入时钟**：链上的"等窗口 / 压整点"读的是 `deps.nowMs()`，
// 不注入就落到真 `Date.now()` —— 而测试跑的任意时刻离窗口多半超过 30 秒，
// 链会如实返回"还没到窗口"。更要紧的是：早期实现没有注入时，
// 一个在 59:00 附近跑的测试会**自旋 40 分钟**（`npm test` 直接挂住）。
//
// `NOW` 取**正好整点**：此时窗口判定与整点判定都落在"上一场尾巴"那一档
// （整点后 15/20 秒内 ⇒ 都不等），所以链一路往下跑，一次都不自旋。
/**
 * 假时钟：自旋时**往前推**，模拟"时间过去了"。
 * 注意：不推的话自旋会真的转下去 —— 而链上**确实有一处必须自旋**：
 * 预热两枪之间那 500ms（契约的一部分，`task_preheat` 的顺序与间隔）。
 * 早期实现这里写的是"自旋就抛错"，于是它立刻抓到了那 500ms
 * —— 护栏起作用了，但用法错了：测试要的是"时间会走"，不是"不许等"。
 * 每次推 500ms：正好一步跨过预热间隔，同时不会让窗口/整点判定漂移
 * （`NOW` 取的是整点，那些判定本来就不触发）。
 */
function fakeClock(): { nowMs: () => number; spin: () => void } {
  let now = Date.parse(NOW);
  return {
    nowMs: () => now,
    spin: () => {
      now += 500;
    },
  };
}

const deps = (store: ReturnType<typeof mkStore>, transport: never): TaskDeps =>
  ({ store, transport, nowIso: NOW, baseUrl: undefined, ...fakeClock() }) as TaskDeps;

function upstream(routes: Record<string, unknown>) {
  const sent: BuiltRequest[] = [];
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    for (const [frag, body] of Object.entries(routes)) {
      if (req.url.includes(frag)) return { status: 200, headers: {}, body: JSON.stringify(body) };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ code: 0, result: {} }) };
  }) as never;
  return { transport, sent };
}

// 注意：夹具按**实际环境形状**摆（两个插件已知问题的点）：
// ① 分组是「键 → **数组**」（不是 `{prizeList: [...]}`）；
// ② 字段是 `prizeName` 与 `pOrder`（**不是** `name`/`price`）——
// 实际环境上 `price` 这个键根本不存在，而 `POrder`/`pOrder` 两种拼法并存。
// 夹具写错的表现很误导：不是"解析崩了"，而是"清单里没有这件奖品"。
const prize = (extra: Record<string, unknown> = {}) => ({
  prizeId: 42,
  prizeName: '钻石会员季卡',
  limit: 0,
  pOrder: 880,
  ...extra,
});
const LIST_HIT = { code: 0, result: { g1: [prize()] } };

/** 状态直接推到某一步（跳过前面的枪）。 */
function goto(store: ReturnType<typeof mkStore>, st: Record<string, unknown>) {
  store.setState(STATE_STEP, JSON.stringify(st), NOW);
}

const PLAN = { prizeId: 42, prizeName: 'x', query: 'x' };

// 选择（不是判定）

test('挑奖品：名字**精确**匹配，不做子串', async () => {
  const prizes = [
    { prizeId: 1, name: '钻石会员季卡', limit: 0 },
    { prizeId: 2, name: '钻石会员月卡', limit: 0 },
  ] as never[];
  assert.equal(pickPrize(prizes, '2')!.prizeId, 2, '数字当 prizeId');
  assert.equal(pickPrize(prizes, '钻石会员月卡')!.prizeId, 2);
  assert.equal(pickPrize(prizes, '钻石会员')!, undefined, '子串不匹配（否则会命中另一件）');
  assert.equal(pickPrize(prizes, '没有这件')!, undefined);
});

test('起一单**一个请求都不发**；没指定奖品就拒绝', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({});
  assert.equal((await runOrderStep(deps(store, transport))).idle, true, '没排队 ⇒ idle（不刷噪声）');
  assert.equal(startOrder(deps(store, transport), '  ').ok, false);
  assert.equal(sent.length, 0);
  assert.equal(startOrder(deps(store, transport), '钻石会员季卡').ok, true);
  assert.equal(sent.length, 0, '起单只是写字，不发请求');
});

test('清单里没有这件 ⇒ 如实说，且**只发那一枪只读清单**', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({ exchangeList: LIST_HIT });
  startOrder(deps(store, transport), '不存在的奖品');
  const out = await runOrderStep(deps(store, transport));
  assert.equal(out.ok, false);
  assert.match(out.note, /没有/);
  assert.equal(sent.length, 1);
});

// ① 不判

test('⚠ **不判**：清单那几档"不能兑"**完全不参与走向**（代码里没有判定）', async () => {
  for (const limit of [0, 1, 2, 4, 9, undefined] as const) {
    const store = mkStore();
    const { transport, sent } = upstream({
      exchangeList: { code: 0, result: { g1: [prize({ limit })] } },
      infoV3: { code: 0, result: { total: 5000 } },
    });
    startOrder(deps(store, transport), '钻石会员季卡');
    const out = await runOrderStep(deps(store, transport));
    assert.equal(out.ok, true, `limit=${String(limit)}：${out.note}`);
    // 这条比"照样发"更强：要求 note 里**没有判定用语**（判定根本不该被算出来）
    assert.doesNotMatch(out.note, /可兑|不能兑|判不了|已兑|明日/, `limit=${String(limit)}`);
    assert.equal(sent.length, 1);
  }
});

test('⚠ **不判**：余额低于价格**完全不参与走向**；那一读是**基准**不是判据', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({
    exchangeList: LIST_HIT,
    infoV3: { code: 0, result: { total: 100 } }, // 远低于 880
  });
  startOrder(deps(store, transport), '钻石会员季卡');
  await runOrderStep(deps(store, transport)); // ① 清单
  const out = await runOrderStep(deps(store, transport)); // ② 基准
  assert.equal(out.ok, true, out.note);
  assert.doesNotMatch(out.note, /不够|不足/, '不许出现"余额不够"这种判据用语');
  // 这一读的作用是**留基准**，断言落在行为上（落库 + 照常往下走），
  // 不绑文案措辞 —— 日志措辞会随可读性调整，契约不会。
  assert.match(out.note, /余额 100/, `该把那笔钱读出来：${out.note}`);
  assert.equal(sent.length, 2);
  assert.equal((JSON.parse(store.getState(STATE_STEP)!) as { step: string }).step, 'warm-1', '照常往下走');
  assert.equal(store.getState(STATE_BASE), '100', '基准要落库 —— ⑥ 靠它算差值，这才是这一读的作用');
});

test('⚠ 余额字段是 `total`（真机实测；写成 `point` 的现象是"没读到"）', async () => {
  const store = mkStore();
  const { transport } = upstream({ infoV3: { code: 0, result: { total: 9188, beforeTotal: 5392 } } });
  startOrder(deps(store, transport), '季卡');
  goto(store, { step: 'balance', round: 0, plan: { ...PLAN, price: 50 } });
  const out = await runOrderStep(deps(store, transport));
  assert.match(out.note, /9188/, `该读到 total=9188：${out.note}`);
  assert.equal(store.getState(STATE_BASE), '9188');
});

// 枪序

test('**主线**：一步一枪，顺序与枪序一致', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({
    exchangeList: LIST_HIT,
    infoV3: { code: 0, result: { total: 5000 } },
    journaling: { code: 0 },
    getSlide: { code: 0, result: {} },
  });
  startOrder(deps(store, transport), '钻石会员季卡');
  for (let i = 0; i < 4; i += 1) await runOrderStep(deps(store, transport));
  assert.equal(sent.length, 4);
  assert.ok(sent[0]!.url.includes('exchangeList'), sent[0]!.url);
  assert.ok(sent[1]!.url.includes('infoV3'), sent[1]!.url);
  assert.ok(sent[2]!.url.includes('optkeyword=newsignin_index_to_exchange'), sent[2]!.url);
  assert.ok(sent[3]!.url.includes('optkeyword=newsignin_index_exchange_times'), sent[3]!.url);
  assert.equal(sent[0]!.method, 'GET');
  assert.equal(sent[2]!.method, 'POST');
});

// ② 滑块：这一类**不发**

test('⚠ 滑块解不出来 ⇒ **不发 exchangeV3**（发出去也是无效的）', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({
    exchangeList: LIST_HIT,
    infoV3: { code: 0, result: { total: 5000 } },
    journaling: { code: 0 },
    getSlide: { code: 0, result: { puzzleImg: 'bm90YXBuZw==', pictureImg: 'bm90YXBuZw==' } },
  });
  startOrder(deps(store, transport), '钻石会员季卡');
  for (let i = 0; i < 4; i += 1) await runOrderStep(deps(store, transport)); // 清单/基准/预热×2
  const out = await runOrderStep(deps(store, transport)); // 取题 → 解不出
  assert.equal(out.ok, false, out.note);
  assert.match(out.note, /不下单/);
  assert.match(out.note, /不可能成功|白耗/, '理由要说"这次不可能成功"，不是"省豆"');
  assert.equal(sent.filter((r) => r.url.includes(EXCHANGE_V3)).length, 0, '一个字都不许发');
  assert.equal(sent.length, 5, '清单/基准/预热×2/取题 —— 就到取题为止');
});

// 下单的前置与形状

test('⚠ 没有 deviceId ⇒ 停在下单前（不回 615 让上游说"活动太火爆"）', async () => {
  const store = mkStore(false);
  const { transport, sent } = upstream({});
  goto(store, { step: 'order', round: 0, plan: PLAN, offset: 137 });
  const out = await runOrderStep(deps(store, transport));
  assert.equal(out.ok, false);
  assert.match(out.note, /deviceId/);
  assert.equal(sent.filter((r) => r.url.includes(EXCHANGE_V3)).length, 0);
});

test('内部状态缺 offset ⇒ 作废（**不发一个没算出来的数**）', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({});
  goto(store, { step: 'order', round: 0, plan: PLAN });
  const out = await runOrderStep(deps(store, transport));
  assert.equal(out.ok, false);
  assert.match(out.note, /缺 offset/);
  assert.equal(sent.length, 0);
});

test('下单那一枪的形状：六个键 + `isdeviceid` + origin，offset 原样带上', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({ exchangeV3: { code: 0, result: {} } });
  goto(store, { step: 'order', round: 0, plan: PLAN, offset: 137 });
  await runOrderStep(deps(store, transport));
  assert.equal(sent[0]!.headers.isdeviceid, 'true');
  assert.equal(sent[0]!.headers.origin, 'https://m.mcloud.139.com');
  const body = JSON.parse(sent[0]!.body!) as Record<string, unknown>;
  assert.equal(body.prizeId, 42);
  assert.equal(body.puzzleOffset, 137, 'offset 要**原样**带上（不是字符串）');
  assert.equal(body.deviceId, 'BDEV');
  assert.equal(body.client, 'app');
  assert.equal(body.clientVersion, '12.6.0');
  assert.equal(body.smsCode, '');
});

test('逐接口的入参差异：取滑块用 **form** 的 content-type', async () => {
  assert.equal(SLIDE_FORM_CONTENT_TYPE, 'application/x-www-form-urlencoded;charset=UTF-8');
});

// 514 与成交判据

test('`514` 才重取一题，上限 2 轮，且**不重复下单**', async () => {
  assert.equal(SLIDER_ROUNDS, 2);
  assert.equal(CODE_SLIDER_WRONG, 514);
  const store = mkStore();
  const sent: BuiltRequest[] = [];
  const t2 = ((req: BuiltRequest) => {
    sent.push(req);
    const isOrder = req.url.includes(EXCHANGE_V3);
    return {
      status: 200,
      headers: {},
      body: JSON.stringify(isOrder ? { code: 0, result: { code: 514 } } : { code: 0, result: {} }),
    };
  }) as never;
  goto(store, { step: 'order', round: 0, plan: PLAN, offset: 137 });
  const r1 = await runOrderStep(deps(store, t2));
  assert.equal(r1.ok, true);
  assert.match(r1.note, /514/);
  const st1 = JSON.parse(store.getState(STATE_STEP)!) as { step: string; round: number };
  assert.equal(st1.step, 'slide', '要回到取题那一步（重取一题）');
  assert.equal(st1.round, 1);
  assert.equal(sent.length, 1, '这一枪就是"重取一题"的起点，不是重复下单');
  // 到上限就得停手
  goto(store, { step: 'order', round: SLIDER_ROUNDS, plan: PLAN, offset: 137 });
  const r2 = await runOrderStep(deps(store, t2));
  assert.equal(r2.ok, false);
  assert.match(r2.note, /停手/);
});

test('⚠ 成交判据是**余额差**，不是响应里那句话', async () => {
  const store = mkStore();
  const transport = (() =>
    ({ status: 200, headers: {}, body: JSON.stringify({ code: 0, result: { total: 4120 } }) })) as never;
  goto(store, { step: 'verify', round: 0, plan: PLAN });
  store.setState(STATE_BASE, '5000', NOW);
  const out = await runOrderStep(deps(store, transport));
  assert.equal(out.ok, true, out.note);
  assert.match(out.note, /成交/);
  assert.match(out.note, /扣了 880 豆/);
});

test('⚠ 上游明确拒绝（没给 oid）⇒ 把原因说出来就收手，不再白查一次余额', async () => {
  // 真实现场：下单回 `{"code":1001,"msg":"您的云朵数不足"}`。
  // 这时单子根本没成立，再去查余额差没有意义；而拒绝原因本身就是最有用的信息。
  const store = mkStore();
  const { transport, sent } = upstream({ exchangeV3: { code: 1001, msg: '您的云朵数不足' } });
  goto(store, {
    step: 'order',
    round: 0,
    offset: 546,
    plan: { prizeId: 1, prizeName: '移动云盘黄金会员年卡', price: 12000, query: '移动云盘黄金会员年卡' },
  });
  const out = await runOrderStep({ ...deps(store, transport), immediate: true } as TaskDeps);
  assert.equal(out.ok, false, '被拒就是没换成');
  assert.match(out.note, /云朵数不足/, `要把上游原因原样带上：${out.note}`);
  assert.equal(sent.length, 1, '只发下单那一枪，不该再查余额');
  assert.equal(currentStep(store), 'done', '直接收尾');
});

test('⚠ 回非零码但**带了 oid** ⇒ 仍然要查余额差（可能已经成交）', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({ exchangeV3: { code: 200, msg: '系统繁忙', result: { oid: 123 } } });
  goto(store, {
    step: 'order',
    round: 0,
    offset: 546,
    plan: { prizeId: 1, prizeName: 'x', query: 'x' },
  });
  const out = await runOrderStep({ ...deps(store, transport), immediate: true } as TaskDeps);
  assert.equal(sent.length, 1);
  assert.equal(currentStep(store), 'verify', '有单号就一定要去核对');
});

test('没扣豆 ⇒ 如实报"没成交"（哪怕上游回了个成功码）', async () => {
  const store = mkStore();
  const transport = (() =>
    ({
      status: 200,
      headers: {},
      body: JSON.stringify({ code: 0, result: { total: 5000, msg: '兑换成功' } }),
    })) as never;
  goto(store, { step: 'verify', round: 0, plan: PLAN });
  store.setState(STATE_BASE, '5000', NOW);
  const out = await runOrderStep(deps(store, transport));
  assert.equal(out.ok, false);
  assert.match(out.note, /没成交/);
  // 断言落在**判据**上：充值那句话说的是"兑换成功"，但结论必须由余额差给出。
  assert.match(out.note, /没扣豆/, `余额没变就只能是没成交：${out.note}`);
  assert.doesNotMatch(out.note, /成功/, '不能把上游那句"成功"写进结论');
});

test('拿不到基准 ⇒ 如实说"不知道"，不自我安慰', async () => {
  const store = mkStore();
  const transport = (() =>
    ({ status: 200, headers: {}, body: JSON.stringify({ code: 0, result: { total: 5000 } }) })) as never;
  goto(store, { step: 'verify', round: 0, plan: PLAN }); // 基准没落库
  const out = await runOrderStep(deps(store, transport));
  assert.equal(out.ok, false);
  assert.match(out.note, /不知道/);
});

// 收尾

test('`clearOrder` 把这一单彻底清掉（再做一单不会续上旧的）', async () => {
  const store = mkStore();
  const { transport } = upstream({});
  startOrder(deps(store, transport), '季卡');
  assert.ok(store.getState(STATE_STEP));
  clearOrder(deps(store, transport));
  assert.equal(store.getState(STATE_STEP), '');
  assert.equal((await runOrderStep(deps(store, transport))).idle, true);
});

test('走完之后再触发 ⇒ idle（不重复走）', async () => {
  const store = mkStore();
  const { transport } = upstream({});
  goto(store, { step: 'done', round: 0, plan: PLAN });
  const out = await runOrderStep(deps(store, transport));
  assert.equal(out.idle, true);
  assert.match(out.note, /已经走完/);
});

test('⚠ 每一步的 note 只陈述发生了什么：不带"下一步 XXX"的推进旁白', async () => {
  // 日志读起来要像"谁做了什么"，不是状态机在自言自语。枪序在文件头讲一次就够。
  const store = mkStore();
  const { transport } = upstream({
    exchangeList: LIST_HIT,
    infoV3: { code: 0, result: { total: 10790 } },
    journaling: { code: 0 },
  });
  startOrder(deps(store, transport), '钻石会员季卡');
  for (let i = 0; i < 5; i += 1) {
    const out = await runOrderStep(deps(store, transport));
    assert.doesNotMatch(out.note, /下一步/, `不该出现推进旁白：${out.note}`);
  }
});

test('⚠ 成交之后再被触发 ⇒ 带回**成交那句**，不是「已经走完了」', async () => {
  // 界面会多推一步确认。那一步若只回「这一单已经走完了」，它就会成为
  // 界面看到的"最后一条"，真正的「✅ 成交（扣了 1800 豆）」被覆盖掉 ——
  // 用户看到的是流程状态，而不是"换到了什么"。
  const store = mkStore();
  const { transport, sent } = upstream({ infoV3: { code: 0, result: { total: 8990 } } });
  const d = deps(store, transport);
  goto(store, {
    step: 'verify',
    round: 0,
    plan: { prizeId: 1, prizeName: '网易云音乐VIP会员月卡', price: 1800, query: '网易云音乐VIP会员月卡' },
  });
  store.setState(STATE_BASE, '10790', NOW);
  const out1 = await runOrderStep(d);
  assert.equal(sent.length, 1, '复查余额发了一枪');
  assert.equal(out1.ok, true, out1.note);
  assert.match(out1.note, /成交/, out1.note);

  // 再触发一次（界面多推的那一步）
  const out2 = await runOrderStep(d);
  assert.equal(out2.idle, true, '第二次是空转');
  assert.match(out2.note, /成交/, `要把成交那句带回来，实际：${out2.note}`);
  assert.doesNotMatch(out2.note, /已经走完/, '不能只剩流程状态');
});

test('⚠ 新起一单 ⇒ 上一单的结论必须清掉（否则读到的是别人的成交）', async () => {
  const store = mkStore();
  const { transport } = upstream({});
  const d = deps(store, transport);
  store.setState(STATE_RESULT, '④ 复查余额差：✅ 成交（余额 10790 → 8990，扣了 1800 豆）', NOW);
  startOrder(d, '网易云音乐VIP会员月卡');
  assert.equal(store.getState(STATE_RESULT), '', '起新单时结论要清空');
});

test('clearOrder 也会清掉结论', async () => {
  const store = mkStore();
  const { transport } = upstream({});
  store.setState(STATE_RESULT, '✅ 成交', NOW);
  clearOrder(deps(store, transport));
  assert.equal(store.getState(STATE_RESULT), '');
});

test('⚠ 离窗口还远 ⇒ **不自旋**，如实返回 idle（粗粒度等待是调度器的活）', async () => {
  // 没有这一条的话，`@every 5s` 的任务在 59:00 被触发时会自旋 40 分钟：
  // 占住一条线程、面板上看是"卡住了"，而且中间那 8 次触发全排在后面。
  const store = mkStore();
  const { transport } = upstream({
    exchangeList: LIST_HIT,
    infoV3: { code: 0, result: { total: 5000 } },
    journaling: { code: 0 },
  });
  startOrder(deps(store, transport), '钻石会员季卡');
  // 先把链推到 `warm-1`（前两步要发请求，用正常时钟）
  await runOrderStep(deps(store, transport));
  await runOrderStep(deps(store, transport));

  // 现在把时钟拨到"整点后 5 分钟"—— 离 59:40 还有 55 分钟
  let now = Date.parse(NOW) + 5 * 60_000;
  let spins = 0;
  const before = now;
  const d = {
    store,
    transport,
    nowIso: NOW,
    nowMs: () => now,
    spin: () => {
      spins++;
      now += 1000;
    },
  } as unknown as TaskDeps;

  const out = await runOrderStep(d);
  assert.equal(out.idle, true, `该如实返回 idle，实际：${out.note}`);
  assert.equal(spins, 0, '一次都不该自旋');
  assert.equal(now, before, '时钟不该被推动');
  assert.ok(out.note.includes('还没到窗口'), out.note);
  assert.ok(out.note.includes('零请求'), `要说清本次没发请求：${out.note}`);
});

test('⚠ 手动档（`immediate`）**不等窗口**：离整点还早也当场把预热发出去', async () => {
  // 「立即兑换」的语义是"现在就发"。套上整点窗口的话，点击之后会停在
  // `warm-1`「还没到窗口」并零请求退出 —— 界面上就成了"点了没反应"。
  const store = mkStore();
  const { transport, sent } = upstream({
    exchangeList: LIST_HIT,
    infoV3: { code: 0, result: { total: 5000 } },
    journaling: { code: 0 },
  });
  startOrder(deps(store, transport), '钻石会员季卡');
  await runOrderStep(deps(store, transport));
  await runOrderStep(deps(store, transport));
  assert.equal(currentStep(store), 'warm-1', '前置：链已推到预热那一步');

  // 整点后 5 分钟：若按窗口判，离 59:40 还有 55 分钟
  let now = Date.parse(NOW) + 5 * 60_000;
  const d = {
    store,
    transport,
    nowIso: NOW,
    nowMs: () => now,
    spin: () => {
      now += 1000;
    },
    immediate: true,
  } as unknown as TaskDeps;

  const n = sent.length;
  const out = await runOrderStep(d);
  assert.equal(out.idle, undefined, `手动档不该 idle，实际：${out.note}`);
  assert.equal(sent.length, n + 1, `预热那一枪该发出去，实际：${out.note}`);
  assert.ok(!out.note.includes('还没到窗口'), `不该再说"还没到窗口"：${out.note}`);
  assert.equal(currentStep(store), 'warm-2', '预热成功就往下走');
});

test('⚠ 手动档（`immediate`）下单时**不压整点**：不该等、也不该被判"计划过期"', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({ exchangeV3: { code: 0, result: {} } });
  const d0 = deps(store, transport);
  startOrder(d0, '钻石会员季卡');
  goto(store, {
    step: 'order',
    round: 0,
    offset: 42,
    plan: { prizeId: 1, prizeName: '钻石会员季卡', price: 1800, query: '钻石会员季卡' },
  });

  // 整点后 5 分钟 ⇒ 按抢兑口径 `planFireWait` 会说"离整点还有 55 分钟"
  let now = Date.parse(NOW) + 5 * 60_000;
  const d = {
    store,
    transport,
    nowIso: NOW,
    nowMs: () => now,
    spin: () => {
      now += 1000;
    },
    immediate: true,
  } as unknown as TaskDeps;

  const out = await runOrderStep(d);
  assert.equal(sent.length, 1, `下单那一枪该当场发出去，实际：${out.note}`);
  assert.ok(out.ok, out.note);
  assert.equal(currentStep(store), 'verify', '发完就该去复查余额');
});

test('⚠ 发过单之后记下"这一小时发过了"（它是防重复花豆的闸）', async () => {
  // 链里那段自旋会让排在后面的触发**积压**，跑完之后它们立刻依次执行 ——
  // 而那时已经过了整点，`planFireWait` 会判"现在就发" ⇒ 每一枪都真花豆。
  // 所以发单之后必须留一个"这一小时发过了"的标记，让下一次触发零请求返回。
  const store = mkStore();
  const { transport, sent } = upstream({ exchangeV3: { code: 0, result: {} } });
  const d = deps(store, transport);
  assert.equal(store.getState(STATE_ORDERED_HOUR), null, '一开始没有这个标记');

  // 直接跳到下单那一步（走完整条链要一张能解码的滑块图，那不是这一条要测的）
  goto(store, { step: 'order', round: 0, plan: PLAN, offset: 137 });
  await runOrderStep(d);
  assert.ok(
    sent.some((r) => r.url.includes('exchangeV3')),
    '应该已经发过下单那一枪',
  );
  assert.equal(
    store.getState(STATE_ORDERED_HOUR),
    String(Date.parse(NOW) - (Date.parse(NOW) % 3_600_000)),
    '发单之后要记下这一小时',
  );
});

test('⚠ `514`（滑块算错）**不**记那个标记 —— 那一枪没被受理，重取一题再来是安全的', async () => {
  const store = mkStore();
  const { transport, sent } = upstream({ exchangeV3: { code: 514, msg: '滑块错误' } });
  const d = deps(store, transport);
  goto(store, { step: 'order', round: 0, plan: PLAN, offset: 137 });
  await runOrderStep(d);
  assert.ok(sent.some((r) => r.url.includes('exchangeV3')));
  assert.equal(
    store.getState(STATE_ORDERED_HOUR),
    null,
    '514 是"这一单没成立"，不该上闸（否则滑块那一轮白算）',
  );
});

// 多账号：状态快照 / 恢复

test('⚠ 快照/恢复：两个账号各自的进度**不能互相覆盖**', async () => {
  // 多账号是**两阶段**跑的：先把每个账号都推到"只差下单"，再等到整点依次发单。
  // 而链的状态是**一整块** blob（`STATE_STEP` 里那个 JSON）—— 不分别存下来的话，
  // 第二个账号的 `startOrder` 会把第一个账号的进度**覆盖掉**，
  // 表现是"第一个账号的滑块白算了，整点那一刻从头再取一次题"。
  const store = mkStore();
  const { transport } = upstream({ exchangeList: LIST_HIT, infoV3: { code: 0, result: { total: 5000 } } });
  const d = deps(store, transport);

  // 账号 A：推到只差下单
  startOrder(d, '钻石会员季卡');
  await runOrderStep(d);
  await runOrderStep(d);
  const snapA = snapshotOrder(store);
  assert.equal(currentStep(store), 'warm-1', `A 应该停在 warm-1，实际 ${currentStep(store)}`);

  // 账号 B：清掉再推
  clearOrder(d);
  startOrder(d, '钻石会员季卡');
  await runOrderStep(d);
  const snapB = snapshotOrder(store);
  assert.equal(currentStep(store), 'balance', 'B 的进度是它自己的');

  // 恢复 A ⇒ A 的进度必须回来（不是 B 的）
  restoreOrder(store, snapA, NOW);
  assert.equal(currentStep(store), 'warm-1', 'A 的进度被 B 覆盖了');
  assert.notEqual(snapA.step, snapB.step);

  // 恢复 B ⇒ 换回 B
  restoreOrder(store, snapB, NOW);
  assert.equal(currentStep(store), 'balance');
});

test('快照/恢复：空状态也能恢复（没跑过的账号）', async () => {
  const store = mkStore();
  const empty = snapshotOrder(store);
  assert.equal(empty.step, null);
  assert.equal(currentStep(store), null);
  // 恢复一个空快照不该炸
  restoreOrder(store, empty, NOW);
  assert.equal(currentStep(store), null);
});

test('⚠ `currentStep`：坏数据 ⇒ null（不让多账号驱动卡住）', async () => {
  const store = mkStore();
  store.setState(STATE_STEP, '这不是 JSON', NOW);
  assert.equal(currentStep(store), null);
  store.setState(STATE_STEP, '{"step":123}', NOW);
  assert.equal(currentStep(store), null, 'step 不是字符串就当没在跑');
});

test('步骤文案齐全（面板要靠它显示走到哪了）', async () => {
  for (const k of ['list', 'balance', 'warm-1', 'warm-2', 'slide', 'order', 'verify', 'done'] as const) {
    assert.ok(STEP_TEXT[k], `缺 ${k}`);
  }
});

test('⚠ waitBudgetMs 给足 ⇒ warm-1 **自旋到窗口**（不再停靠）—— 定时趟就靠这一格', async () => {
  // 定时那一趟是「整点并集 cron + lead_ms 提前醒」，面板每个槽只发一拍：
  // 在整点前 60~300 秒触发，缺口最小也有 40 秒 —— 恒大于缺省 30 秒。
  // 以前链内恒用 30 秒判 ⇒ 每次定时触发都停在 warm-1「交给下一次触发」，
  // 而下一次触发是下一个计划整点 ⇒ 定时兑换一单都发不出去（findings F-145）。
  const store = mkStore();
  const { transport } = upstream({
    exchangeList: LIST_HIT,
    infoV3: { code: 0, result: { total: 5000 } },
    journaling: { code: 0 },
  });
  startOrder(deps(store, transport), '钻石会员季卡');
  await runOrderStep(deps(store, transport));
  await runOrderStep(deps(store, transport));
  assert.equal(currentStep(store), 'warm-1');

  // 时钟拨到本小时的第 5 分钟 ⇒ 离 59:40 的缺口 ~54 分钟（哪个时区都一样），
  // 超过缺省 30 秒；但定时趟把整趟预算（这里用 1 小时代替）传进来 ⇒ 自旋等到窗口。
  let now = Date.parse(NOW) + 5 * 60_000;
  let spins = 0;
  const d = {
    store,
    transport,
    nowIso: NOW,
    nowMs: () => now,
    spin: () => {
      spins += 1;
      now += 500;
    },
    waitBudgetMs: 60 * 60_000,
  } as unknown as TaskDeps;
  const out = await runOrderStep(d);
  assert.ok(spins > 1000, `该自旋等到窗口再开枪，实际自旋 ${spins} 次：${out.note}`);
  assert.notEqual(out.idle, true, `不许停靠：${out.note}`);
  assert.equal(currentStep(store), 'warm-2', `预热那一枪要发出去：${out.note}`);
});

test('⚠ 停靠（没账号可发）必须把 `idle` 传到顶层 —— 吞掉它 maxRuns 会被空转消耗', async () => {
  // runExchange 收尾的 finish() 若把 drain 的 idle 丢了，编排层会把"一个请求都没发"
  // 的趟当成"动手了"：bumpPlanRuns 消耗次数、运行记录里躺着假绿（findings F-145）。
  const store = mkStore(false);
  // 一张新鲜的网页票：ensureToken 零请求通过，链直接走到"没有账号"。
  store.setState(
    STATE_JWT,
    JSON.stringify({ at: new Date().toISOString(), jwt: 'J', referer: 'r', fingerprint: 'f' }),
    NOW,
  );
  const { transport } = upstream({});
  // 注意：`targetHour: null` + 大 `maxWaitMs`：真时钟离窗口多半远，外层时间闸要放行
  // 才能走到"没有账号"那一支（闸自己的停靠另有一条 idle 出口，不用这里钉）。
  const r = await runExchange(deps(store, transport) as Parameters<typeof runExchange>[0], {
    target: '季卡',
    targetHour: null,
    maxWaitMs: 60 * 60_000,
  });
  assert.equal(r.idle, true, `没账号的趟要如实 idle，实际：${r.note}`);
  assert.match(r.note, /没有账号/);
});

test('上一单已经 done：下一场要重新起一单，不能拿旧结论当"本次没动手"', async () => {
  const store = mkStore();
  setTestAuth(store, `Basic ${Buffer.from('mobile:13800013800:token').toString('base64')}`, NOW);
  const { transport, sent } = upstream({
    exchangeList: LIST_HIT,
    infoV3: { code: 0, result: { total: 5000 } },
    journaling: { code: 0 },
  });
  store.setState(
    jwtKey(store),
    JSON.stringify({ at: new Date().toISOString(), jwt: 'J', referer: 'r', fingerprint: 'f' }),
    NOW,
  );
  // 模拟上一场（例如昨天 16:00 的 GK 失败）留下的 done。
  store.setState(STATE_STEP, JSON.stringify({ step: 'done' }), NOW);
  store.setState(STATE_RESULT, '上一单：提交兑换：没换成 —— 活动异常，请稍后重试！', NOW);
  const d = { ...deps(store, transport), nowMs: () => Date.parse(NOW) } as TaskDeps;

  // 注意：`targetHour` 必须按**这个固定时刻的本地小时**取，不能写死 9 ——
  //   写死之后在 UTC 的 CI 里「本地 01:00」离 09 点窗口还差 8 小时，外层时间闸
  //   直接放行成「还没到抢兑时间，本次零请求」，断言就变成「一条请求都没发」。
  //   这样取在哪个时区都成立：闸判的是同一时刻的同一个小时。
  const hour = new Date(Date.parse(NOW)).getHours();
  const r = await runExchange(d, { target: '钻石会员季卡', targetHour: hour, maxWaitMs: 60 * 60_000 });
  assert.ok(sent.length > 0, `必须重新起单并打请求，实际：${r.note}`);
  assert.ok(!/已经走完/.test(r.note), `不能把上一单的结论当本次：${r.note}`);
  assert.ok(sent.some((x) => x.url.includes('exchangeList')), '要重新读清单（新起一单），不是停在旧 done');
});
