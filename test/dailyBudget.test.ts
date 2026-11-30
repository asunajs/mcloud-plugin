// 「日常」单次预算的口径：**托管给面板**，插件不再自己夹上限。
//
// 守的是什么：2026-11-29 现场 —— 用户在插件配置里填 900 秒，任务仍按 600 跑。
// 根因之一就是这里写死了 `MAX_BUDGET_MS = 600_000`。这条测试钉住「插件不夹」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_BUDGET_S,
  MAX_BUDGET_S,
  MIN_BUDGET_S,
  dailyBudgetMs,
} from '../src/mcloud/dailyBudget.ts';

/** 造一个只认这一个键的最小 store。 */
function storeWith(v: string | number | null | undefined) {
  return { getState: (k: string) => (k === 'mcloud.daily.budget_s' ? (v as string) : null) };
}

test('填 900 秒就是 900 秒（不再被夹回 600）', () => {
  assert.equal(dailyBudgetMs(storeWith('900')), 900_000);
  assert.equal(dailyBudgetMs(storeWith(900)), 900_000);
});

test('上限跟着面板走：到 12 小时都照收', () => {
  assert.equal(MAX_BUDGET_S, 12 * 60 * 60, '面板 run.budget_max_ms 的最大值');
  assert.equal(dailyBudgetMs(storeWith(MAX_BUDGET_S)), MAX_BUDGET_S * 1000);
  assert.equal(dailyBudgetMs(storeWith(7200)), 7_200_000, '两小时也照收');
});

test('没配 / 不认识 / 低于下限 → 用缺省 600 秒', () => {
  assert.equal(DEFAULT_BUDGET_S, 600);
  for (const v of [null, undefined, '', 'abc', '0', 10, MIN_BUDGET_S - 1]) {
    assert.equal(dailyBudgetMs(storeWith(v as string)), DEFAULT_BUDGET_S * 1000, JSON.stringify(v));
  }
  assert.equal(dailyBudgetMs(storeWith(MIN_BUDGET_S)), MIN_BUDGET_S * 1000, '正好等于下限照收');
});

test('小数秒四舍五入到整秒（面板按毫秒存，别留 0.5 秒）', () => {
  assert.equal(dailyBudgetMs(storeWith('90.4')), 90_000);
  assert.equal(dailyBudgetMs(storeWith('90.6')), 91_000);
});
