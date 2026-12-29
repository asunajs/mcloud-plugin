// 「定时抢兑」的计划表：一条计划 = 一个账号 + 一个目标 + 一个整点。
//
// # 为什么不是一条计划多账号
//
// 验证：是“两个号兑换不同的 id / 时间也不同”。一条计划多账号只能表达
// “这些号换同一个东西、同一个时间”；要支持不同目标/时间，最清楚的模型就是
// **一条计划一个账号**。界面上一行就是“谁、换什么、几点、提前多久”。
//
// # 为什么面板还是一条任务
//
// 面板的调度单位是“一条任务一个 cron”。这里把所有启用计划的整点取**并集**
// （`0 10,20 * * *`），到点后插件按目标整点分发：10 点只跑计划 A，20 点只跑计划 B。
// 面板任务列表里仍然只有一条「兑换」，不会变成 N 条。

import { loadAccounts } from './accounts.ts';
import { resolveTaskAccounts } from './taskAccounts.ts';
import { cronMatchesAt, nextCronTargetMs, parseCron } from './scheduleCron.ts';
import { routeUpdate } from '../store/keys.ts';
import type { ReadableState, UpdatableState, WritableState } from '../store/keys-types.ts';

export const STATE_PLANS = 'mcloud.exchange.plans';
export const STATE_PLAN_RUNS = 'mcloud.exchange.plan.runs';
/** 老单计划只迁移一次。没有它，用户把计划全删了、插件一重载又会把旧计划变回来。 */
export const STATE_PLANS_MIGRATED = 'mcloud.exchange.plans.migrated';

export interface ExchangePlan {
  /** 本地 id；编辑时不变，用来关联每号已跑次数。 */
  id: string;
  accountId: string;
  /** 稳定的兑换 id；老数据可能没有，只有名字。 */
  prizeId?: number;
  prizeName: string;
  /** 整点 cron（分必须是 0，见 scheduleCron.ts）。 */
  cron: string;
  /** 提前多少秒醒（60~300）。 */
  leadSec: number;
  /** 截止日期（YYYY-MM-DD / YYYY-MM-DDTHH:mm；空 = 不限）。 */
  until: string;
  /** 每个账号最多真正发起几次（0 = 不限）。 */
  maxRuns: number;
  enabled: boolean;
}

export function newPlanId(): string {
  return 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
}

export function loadPlans(store: ReadableState): ExchangePlan[] {
  const raw = (store.getState(STATE_PLANS) ?? '').trim();
  if (raw === '') return [];
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is ExchangePlan => {
      if (x === null || typeof x !== 'object') return false;
      const p = x as Record<string, unknown>;
      return (
        typeof p.id === 'string' &&
        typeof p.accountId === 'string' &&
        typeof p.prizeName === 'string' &&
        typeof p.cron === 'string' &&
        typeof p.leadSec === 'number' &&
        typeof p.until === 'string' &&
        typeof p.maxRuns === 'number' &&
        typeof p.enabled === 'boolean'
      );
    });
  } catch {
    // 手改坏了：当作没有计划，不让整个兑换页崩掉。
    return [];
  }
}

export function savePlans(store: WritableState, plans: readonly ExchangePlan[], nowIso: string): void {
  store.setState(STATE_PLANS, JSON.stringify(plans), nowIso);
}

export function planTarget(plan: ExchangePlan): string {
  return plan.prizeId !== undefined ? String(plan.prizeId) : plan.prizeName;
}

export function enabledPlans(plans: readonly ExchangePlan[]): ExchangePlan[] {
  return plans.filter((p) => p.enabled);
}

/** 所有启用计划整点的并集。没有计划时给默认整点（任务本身会 paused）。 */
export function unionCron(plans: readonly ExchangePlan[]): string {
  const hours = new Set<number>();
  for (const p of plans) {
    if (!p.enabled) continue;
    try {
      for (const h of parseCron(p.cron).hours) hours.add(h);
    } catch {
      // 坏计划不参与并集；界面保存时已经校验过，这里只是兜底。
    }
  }
  if (hours.size === 0) return '0 10 * * *';
  return '0 ' + [...hours].sort((a, b) => a - b).join(',') + ' * * *';
}

export function maxLeadMs(plans: readonly ExchangePlan[]): number {
  let ms = 60_000;
  for (const p of plans) {
    if (!p.enabled) continue;
    ms = Math.max(ms, Math.min(300, Math.max(60, p.leadSec)) * 1000);
  }
  return ms;
}

/** 下一条启用计划的整点（毫秒）；没有返回 null。 */
export function nextPlanTargetMs(plans: readonly ExchangePlan[], afterMs: number): number | null {
  let best: number | null = null;
  for (const p of plans) {
    if (!p.enabled) continue;
    const t = nextCronTargetMs(p.cron, afterMs);
    if (t === null) continue;
    if (best === null || t < best) best = t;
  }
  return best;
}

/** 这一拍的目标时刻，哪些计划该跑。 */
export function duePlans(plans: readonly ExchangePlan[], targetMs: number): ExchangePlan[] {
  return plans.filter((p) => {
    if (!p.enabled) return false;
    try {
      return cronMatchesAt(p.cron, targetMs);
    } catch {
      return false;
    }
  });
}

/** 换算误差超过这个数就不认（原样返回）：抖动的量级是秒，分钟级已经算离谱。 */
const NEAR_BEAT_MS = 10 * 60 * 1000;

/** 本地整点（按本地时区分小时，不是 UTC —— UTC+5:30 那种时区的整点在 epoch 上不对齐）。 */
function localHourStart(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 0, 0, 0).getTime();
}

/** `ms` 最近的本地整点，以及离它多远。 */
function nearestBeat(ms: number): { beat: number; err: number } {
  const hs = localHourStart(ms);
  const next = hs + 60 * 60 * 1000;
  const errNow = Math.abs(ms - hs);
  const errNext = Math.abs(next - ms);
  return errNext < errNow ? { beat: next, err: errNext } : { beat: hs, err: errNow };
}

/**
 * 一次派发能读成哪几个整点（升序、去重）。
 *
 * 两种解读，取决于面板怎么合成过 `scheduledAt`：
 * ① 面板（0.10.13 起）事件里带真实 `early`，提前量那一拍的 `scheduledAt` 就是**计划时刻**；
 * ② 更老的面板把 `early` 写死 `false` ⇒ 合成出来的是**醒来的那一刻**，计划时刻要加回
 *    `lead_ms`（面板在「计划时刻 − lead_ms」叫醒）。
 * 两个都算出来，谁更合理交给 `exchangeTargetMs` 用计划表判。
 */
function beatCandidates(scheduledMs: number, leadMs: number): number[] {
  const out: number[] = [];
  const onTime = nearestBeat(scheduledMs);
  if (onTime.err <= NEAR_BEAT_MS) out.push(onTime.beat);
  if (leadMs > 0) {
    const early = nearestBeat(scheduledMs + leadMs);
    if (early.err <= NEAR_BEAT_MS && !out.includes(early.beat)) out.push(early.beat);
  }
  return out.sort((a, b) => a - b);
}

/** 一组时刻里离 `ms` 最近的那个。空数组不进这里（调用方先判空）。 */
function nearestOf(list: readonly number[], ms: number): number {
  let best = list[0]!;
  for (const c of list) {
    if (Math.abs(c - ms) < Math.abs(best - ms)) best = c;
  }
  return best;
}

/**
 * 把面板给的 `scheduledAt` 还原成**那一场的整点**。
 *
 * 为什么必须还原：`duePlans` 按 cron 精确匹配（分钟必须是 0），而 `scheduledAt` 可能是
 * 「醒来的那一刻」（09:59:00、09:45:00）或带几秒抖动（09:59:57）—— 不还原就一条计划
 * 都不 due，日志只剩「本次没有到点的计划」。
 *
 * 还原成哪一个，按这个顺序判：
 * 1. 传了计划表、且只有一个候选真有计划 due ⇒ 就是它（提前量恰好是整小时时两种解读
 *    都压在整点上，只能靠计划表分开）；
 * 2. 都 due / 都没 due / 没传计划 ⇒ 取离 `scheduledAt` 最近的那个；
 * 3. 一个候选都没有（离整点都超 ±10 分钟）⇒ 原样返回，照旧不分发。
 *
 * 手动触发（`manual`）不做任何换算：F-145 的口径是手动跑按当时的时刻匹配。
 */
export function exchangeTargetMs(
  scheduledMs: number,
  manual: boolean,
  leadMs = 0,
  plans: readonly ExchangePlan[] = [],
): number {
  if (!Number.isFinite(scheduledMs) || manual) return scheduledMs;
  const lead = Number.isFinite(leadMs) && leadMs > 0 ? leadMs : 0;
  const cands = beatCandidates(scheduledMs, lead);
  if (cands.length === 0) return scheduledMs;
  if (plans.length > 0) {
    const hit = cands.filter((c) => duePlans(plans, c).length > 0);
    if (hit.length === 1) return hit[0]!;
    if (hit.length > 1) return nearestOf(hit, scheduledMs);
  }
  return nearestOf(cands, scheduledMs);
}


function fmtLocal(ms: number): string {
  const d = new Date(ms);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:00`;
}

/** 面板卡片上的一行人话。 */
export function planSummary(store: ReadableState, nowMs: number = Date.now()): string {
  const plans = loadPlans(store);
  const on = enabledPlans(plans);
  if (on.length === 0) return plans.length === 0 ? '还没设定时计划' : `${plans.length} 个计划（都未启用）`;
  const next = nextPlanTargetMs(on, nowMs);
  const head = `${on.length} 个计划`;
  return next === null ? head : `${head} · 下次 ${fmtLocal(next)}`;
}

/** 每号已跑次数：`{planId: n}`。计划是“一条一个账号”，所以不需要再按账号分。 */
export function loadPlanRuns(store: ReadableState): Record<string, number> {
  return parsePlanRuns((store.getState(STATE_PLAN_RUNS) ?? '').trim());
}

function parsePlanRuns(raw: string | null | undefined): Record<string, number> {
  if (raw === undefined || raw === null || raw === '') return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v !== null && typeof v === 'object' ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function planRuns(store: ReadableState, planId: string): number {
  return loadPlanRuns(store)[planId] ?? 0;
}

export function bumpPlanRuns(store: WritableState, planId: string, nowIso: string): void {
  // 注意：**锁内读改写**：这一格是全局键，编排层每发一单就 +1。读出来改一点再整份
  // 写回的话，两条计划同场收尾时会互相覆盖计数（maxRuns 白白多放行几次 ——
  // 兑换不可逆，多放行就是多发一枪，findings F-145）。
  if (typeof (store as UpdatableState).update === 'function') {
    routeUpdate(store, STATE_PLAN_RUNS, (raw) => {
      const all = parsePlanRuns(raw);
      all[planId] = (all[planId] ?? 0) + 1;
      return JSON.stringify(all);
    });
    return;
  }
  const all = loadPlanRuns(store);
  all[planId] = (all[planId] ?? 0) + 1;
  store.setState(STATE_PLAN_RUNS, JSON.stringify(all), nowIso);
}

export function resetPlanRuns(store: WritableState, planId: string, nowIso: string): void {
  if (typeof (store as UpdatableState).update === 'function') {
    routeUpdate(store, STATE_PLAN_RUNS, (raw) => {
      const all = parsePlanRuns(raw);
      delete all[planId];
      return JSON.stringify(all);
    });
    return;
  }
  const all = loadPlanRuns(store);
  delete all[planId];
  store.setState(STATE_PLAN_RUNS, JSON.stringify(all), nowIso);
}

/** 界面用：计划 + 账号名 + 下一次目标。 */
export function planViews(store: ReadableState): Record<string, unknown>[] {
  const accounts = loadAccounts(store as never);
  const runs = loadPlanRuns(store);
  return loadPlans(store).map((p) => {
    const a = accounts.find((x) => x.id === p.accountId);
    const next = nextCronTargetMs(p.cron, Date.now());
    return {
      id: p.id,
      accountId: p.accountId,
      accountLabel: a?.label ?? p.accountId,
      accountOk: !!a && a.disabled !== true,
      prizeId: p.prizeId ?? null,
      prizeName: p.prizeName,
      cron: p.cron,
      leadSec: p.leadSec,
      until: p.until,
      maxRuns: p.maxRuns,
      enabled: p.enabled,
      runs: runs[p.id] ?? 0,
      nextRun: p.enabled && next !== null ? new Date(next).toISOString() : '',
    };
  });
}

/** 老库一次性迁移：旧单计划按当时选的账号拆成多条计划。 */
export function migrateLegacyPlan(store: WritableState, nowIso: string): boolean {
  if (store.getState(STATE_PLANS_MIGRATED) === '1') return false;
  if (loadPlans(store).length > 0) {
    store.setState(STATE_PLANS_MIGRATED, '1', nowIso);
    return false;
  }
  const target = (store.getState('mcloud.exchange.schedule.plan') ?? '').trim();
  if (target === '') {
    store.setState(STATE_PLANS_MIGRATED, '1', nowIso);
    return false;
  }
  const name = (store.getState('mcloud.exchange.schedule.plan_name') ?? '').trim();
  const cron = (store.getState('mcloud.exchange.schedule.cron') ?? '').trim() || '0 10 * * *';
  const leadSec = Number(store.getState('mcloud.exchange.lead_sec') ?? '120') || 120;
  const until = (store.getState('mcloud.exchange.schedule.until') ?? '').trim();
  const maxRuns = Number(store.getState('mcloud.exchange.schedule.max_runs') ?? '0') || 0;
  const enabledKey = (store.getState('mcloud.exchange.schedule.enabled') ?? '').trim();
  const enabled = enabledKey === '1' || (enabledKey === '' && target !== '');
  // 老库可能没有“兑换任务账号”这一格（上一版默认全部）⇒ 退回全部启用账号，
  // 不能因为读不到选择就把老用户的计划静默丢掉。
  let accounts = resolveTaskAccounts(store, '兑换');
  if (accounts.length === 0) {
    accounts = loadAccounts(store as never)
      .filter((a) => a.disabled !== true)
      .map((a) => a.id);
  }
  const plans: ExchangePlan[] = accounts.slice(0, 8).map((accountId) => ({
    id: newPlanId(),
    accountId,
    ...(/^\d+$/.test(target) ? { prizeId: Number(target) } : {}),
    prizeName: name !== '' ? name : target,
    cron,
    leadSec,
    until,
    maxRuns,
    enabled,
  }));
  store.setState(STATE_PLANS_MIGRATED, '1', nowIso);
  if (plans.length === 0) return false;
  savePlans(store, plans, nowIso);
  return true;
}
