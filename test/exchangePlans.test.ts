import assert from 'node:assert/strict';
import test from 'node:test';
import {
  duePlans,
  exchangeTargetMs,
  loadPlans,
  maxLeadMs,
  migrateLegacyPlan,
  nextPlanTargetMs,
  planSummary,
  planTarget,
  unionCron,
  type ExchangePlan,
} from '../src/mcloud/exchangePlans.ts';

function plan(over: Partial<ExchangePlan>): ExchangePlan {
  return {
    id: 'p1',
    accountId: 'a1',
    prizeId: 100,
    prizeName: '奖品',
    cron: '0 10 * * *',
    leadSec: 120,
    until: '',
    maxRuns: 0,
    enabled: true,
    ...over,
  };
}

function store(plans: ExchangePlan[]) {
  const m = new Map<string, string>([['mcloud.exchange.plans', JSON.stringify(plans)]]);
  return {
    getState: (k: string) => m.get(k) ?? null,
    setState: (k: string, v: string) => void m.set(k, v),
  };
}

test('并集 cron：只取启用计划的整点，去重排序', async () => {
  const plans = [
    plan({ id: 'a', cron: '0 20 * * *' }),
    plan({ id: 'b', cron: '0 10,20 * * *' }),
    plan({ id: 'c', cron: '0 9 * * *', enabled: false }),
  ];
  assert.equal(unionCron(plans), '0 10,20 * * *');
  assert.equal(unionCron([]), '0 10 * * *');
});

test('到点分发：只跑目标整点匹配且启用的计划', async () => {
  const plans = [
    plan({ id: 'a', cron: '0 10 * * *', prizeId: 111 }),
    plan({ id: 'b', cron: '0 20 * * *', prizeId: 222 }),
    plan({ id: 'c', cron: '0 10 * * *', prizeId: 333, enabled: false }),
  ];
  const at10 = new Date(2026, 9, 19, 10, 0, 0, 0).getTime();
  const at20 = new Date(2026, 9, 19, 20, 0, 0, 0).getTime();
  assert.deepEqual(duePlans(plans, at10).map((p) => p.id), ['a']);
  assert.deepEqual(duePlans(plans, at20).map((p) => p.id), ['b']);
  // 非整点不跑（cron 的分必须是 0）
  assert.deepEqual(duePlans(plans, at10 + 60_000), []);
});

test('提前量取最大；下一次目标取最早', async () => {
  const plans = [
    plan({ id: 'a', cron: '0 10 * * *', leadSec: 60 }),
    plan({ id: 'b', cron: '0 20 * * *', leadSec: 300 }),
    plan({ id: 'c', cron: '0 9 * * *', leadSec: 200, enabled: false }),
  ];
  assert.equal(maxLeadMs(plans), 300_000);
  const now = new Date(2026, 9, 19, 8, 0, 0, 0).getTime();
  assert.equal(nextPlanTargetMs(plans, now), new Date(2026, 9, 19, 10, 0, 0, 0).getTime());
});

test('目标：有 prizeId 用 id，没有才退回名字', async () => {
  assert.equal(planTarget(plan({ prizeId: 424242 })), '424242');
  assert.equal(planTarget(plan({ prizeId: undefined, prizeName: '旧名字' })), '旧名字');
});

test('老计划只迁移一次：有标记后不再看旧键', async () => {
  const s = store([]);
  s.setState('mcloud.exchange.schedule.plan', '旧目标');
  s.setState('mcloud.exchange.plans.migrated', '1');
  assert.equal(migrateLegacyPlan(s as never, new Date().toISOString()), false);
  assert.equal(loadPlans(s as never).length, 0);
});

test('摘要：条数 + 下次时间；全暂停说清楚', async () => {
  const now = new Date(2026, 9, 19, 8, 0, 0, 0).getTime();
  const s = store([plan({ cron: '0 10 * * *' }), plan({ id: 'p2', cron: '0 20 * * *' })]);
  assert.match(planSummary(s as never, now), /^2 个计划 · 下次 10-19 10:00$/);
  const off = store([plan({ enabled: false })]);
  assert.equal(planSummary(off as never, now), '1 个计划（都未启用）');
  assert.equal(planSummary(store([]) as never, now), '还没设定时计划');
});

test('提前唤醒早/晚几秒：scheduledAt 吸回那一场的整点，计划照样 due', async () => {
  const at10 = new Date(2026, 9, 19, 10, 0, 0, 0).getTime();
  const plans = [plan({ id: 'a', cron: '0 10 * * *' })];

  // 面板 09:59:57 唤醒（比整点早 3 秒）
  const early = exchangeTargetMs(at10 - 3000, false);
  assert.equal(early, at10, '09:59:57 要算 10:00 那一场');
  assert.deepEqual(duePlans(plans, early).map((p) => p.id), ['a']);

  // 晚 2 秒、提前 120 秒（lead 整段）也一样
  assert.equal(exchangeTargetMs(at10 + 2000, false), at10);
  assert.equal(exchangeTargetMs(at10 - 120_000, false), at10);
});

test('⚠ 老面板（0.10.12，early 写死 false）提前叫醒：吸附后照样 due', async () => {
  // 用户侧真实组合可能是「新插件 + 老面板」：0.10.12 的事件里 early 恒为 false，
  // 插件把 scheduledAt 合成成「醒来那一刻」（09:59:00 / 09:58:00），而 duePlans 按
  // cron 精确匹配（分钟必须 0）⇒ 一条计划都不 due，日志只剩「本次没有到点的计划」。
  // 这一条把「不吸附是什么样」和「吸附之后命中」并排钉住，别再退回 3.9.11。
  const at10 = new Date(2026, 9, 19, 10, 0, 0, 0).getTime();
  const plans = [plan({ id: 'a', cron: '0 10 * * *' })];
  for (const leadSec of [60, 120, 300]) {
    const wake = at10 - leadSec * 1000;
    assert.equal(duePlans(plans, wake).length, 0, '提前 ' + leadSec + 's 叫醒、不吸附时一条都不 due');
    const t = exchangeTargetMs(wake, false);
    assert.equal(t, at10, '提前 ' + leadSec + 's 叫醒要拉回 10:00 那一场');
    assert.deepEqual(duePlans(plans, t).map((p) => p.id), ['a']);
  }
});

test('⚠ 提前量拉到十几分钟：按 lead_ms 把计划时刻还原回来', async () => {
  // 面板允许把 lead_ms 改到 1 小时（`LEAD_MAX_MS`），而 3.9.12 的吸附只看「醒来的
  // 那一刻」±10 分钟：提前 15 分钟叫醒时 09:45 离哪个整点都远，`duePlans` 一条都不
  // 命中 —— 用户的日志里仍然只有「本次没有到点的计划」。
  // 现在 `exchangeTargetMs` 多收一个 `leadMs`：老面板（early 写死 false）合成的就是
  // 「醒来那一刻」，加回去正好是计划时刻。
  const at10 = new Date(2026, 9, 19, 10, 0, 0, 0).getTime();
  const plans = [plan({ id: 'a', cron: '0 10 * * *' })];
  for (const leadMs of [600_000, 900_000, 1_800_000, 3_600_000]) {
    const wake = at10 - leadMs;
    assert.equal(duePlans(plans, wake).length, 0, `提前 ${leadMs / 1000}s 叫醒、不换算时一条都不 due`);
    // 必须把计划表一起传进去：lead 恰好是整小时（3600s）时，`09:00` 与 `10:00`
    // 都压在整点上、误差并列，只靠时刻分不开，得由「哪一拍真有计划」裁决。
    const t = exchangeTargetMs(wake, false, leadMs, plans);
    assert.equal(t, at10, `提前 ${leadMs / 1000}s 叫醒要还原成 10:00`);
    assert.deepEqual(duePlans(plans, t).map((p) => p.id), ['a']);
  }
  // 新面板给的就是计划时刻：再加一次 lead 只会跑偏，必须逐条判掉
  for (const leadMs of [600_000, 1_800_000, 3_600_000]) {
    assert.equal(exchangeTargetMs(at10, false, leadMs, plans), at10, '新面板的 scheduledAt 本来就是整点');
  }
});

test('离整点很远不吸；手动触发不吸', async () => {
  const at10 = new Date(2026, 9, 19, 10, 0, 0, 0).getTime();
  assert.equal(exchangeTargetMs(at10 + 30 * 60_000, false), at10 + 30 * 60_000, '10:30 仍是 10:30');
  assert.equal(exchangeTargetMs(at10 - 3000, true), at10 - 3000, '手动落在整点外照旧按当时时刻匹配');
});
