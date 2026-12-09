// 账号循环与 TaskDeps 的装配 —— 不依赖 host-api，面板入口和独立入口共用。

import {
  accountIdOf,
  rawStoreOf,
  type AccountStore,
  type StoreHub,
} from '../store/scope.ts';
import { resolveTaskAccounts, type TaskAccountMode } from './taskAccounts.ts';
import { loadBaseUrl } from './session.ts';
import { loadAuthRaw, loadJwt } from './sessionExchange.ts';
import { authorizeRequest, bindAccountCredentials } from './cloudUpload.ts';
import type { Transport } from './client.ts';
import { DEFAULT_GAP_MS, type TaskDeps } from './tasks/base.ts';
import { accountById } from './accounts.ts';

export async function forEachTaskAccount<T>(
  hub: StoreHub,
  task: string,
  payload: { lateMs: number; manual?: boolean | undefined },
  transport: Transport,
  fn: (deps: TaskDeps, acctId: string, index: number, total: number) => T | Promise<T>,
  /** 省略 / `null` = 按任务自己的选择（auto/manual）；给了就**只跑这几个号**（调试用） */
  accounts?: string[] | null,
): Promise<{ acctId: string; result: Awaited<T> }[]>;
export async function forEachTaskAccount<T>(
  hub: StoreHub,
  task: string,
  payload: { lateMs: number; manual?: boolean | undefined },
  transport: Transport,
  fn: (deps: TaskDeps, acctId: string, index: number, total: number) => T | Promise<T>,
  accounts: string[] | null = null,
): Promise<{ acctId: string; result: Awaited<T> }[]> {
  // 注意：`all` 在**这里**展开（不是存的时候）—— 以后新登录的账号也进得来。
  const mode: TaskAccountMode =
    payload.manual === true || payload.lateMs < 0 ? 'manual' : 'auto';
  // **调试**：明确点名了就只跑那几个号 —— 既不走 auto/manual，也**不过滤停用**
  // （停用是"定时别拿它跑"，不是"调试不许碰它"）。不存在的 id 当场跳过并记一行。
  const wanted = accounts === null ? [] : accounts;
  const targets =
    accounts === null
      ? resolveTaskAccounts(hub.global, task, mode)
      : wanted.filter((id) => accountById(hub.global, id) !== undefined);
  const out: { acctId: string; result: Awaited<T> }[] = [];
  for (const [i, acctId] of targets.entries()) {
    // 每个账号一个**构造时绑定**的 store：本趟所有按账号的读写都落到这一条。
    const one = hub.account(acctId);
    const deps = taskDeps(one, transport, payload);
    // 一个账号一个账号**串行**跑：上游按账号限流，并发会互相撞。
    out.push({ acctId, result: await fn(deps, acctId, i, targets.length) });
  }
  return out;
}

/** 只给**一个**账号造 deps（多计划里每条计划一个账号）。id 必填且必须存在。 */
export function depsForAccount(
  hub: StoreHub,
  acctId: string,
  payload: { lateMs: number },
  transport: Transport,
): TaskDeps {
  if (acctId.trim() === '') throw new Error('depsForAccount 需要账号 id');
  if (accountById(hub.global, acctId) === undefined) {
    throw new Error(`账号列表里没有这个账号：${acctId}`);
  }
  return taskDeps(hub.account(acctId), transport, payload);
}

/**
 * **绑死某个账号**的 transport —— 多账号场景必须用它。
 * 账号从 store 的构造标记里取；拿不到直接抛，而不是退回“当前账号”。
 */
export function transportForStore(one: AccountStore, transport: Transport): Transport {
  const acctId = accountIdOf(one);
  if (acctId === null) {
    throw new Error('串号：这个 deps 没有绑定账号（store 不是 accountStore），不能拿它发按账号的请求');
  }
  const raw = accountById(rawStoreOf(one), acctId);
  return async (req) => {
    const jwtRec = loadJwt(one);
    const bound = bindAccountCredentials(req, {
      auth: raw?.auth ?? '',
      jwt: jwtRec?.jwt ?? '',
    });
    return transport(authorizeRequest(bound, raw?.auth ?? ''));
  };
}

export function transportForAccount(
  hub: StoreHub,
  acctId: string,
  transport: Transport,
): Transport {
  return transportForStore(hub.account(acctId), transport);
}

export function taskDeps(
  store: AccountStore,
  transport: Transport,
  payload: { lateMs: number },
): TaskDeps {
  // 云盘 / 邮箱那几族靠 `Authorization` 鉴权；构造器只给 x-yun-* 头。
  //
  // # 结构上不可能串号
  //
  // ① `auth` 由**构造时绑定的账号 store** 读（`loadAuthRaw`），不经过请求；
  // ② 请求自带的 `authorization` / `jwttoken` / `cookie` 一律先清掉；
  // ③ 清完之后，只把"本账号、本票族"的那份塞回去。
  const auth = loadAuthRaw(store);
  const authorized: Transport = async (req) =>
    transport(authorizeRequest(req, auth));
  return {
    store,
    transport: authorized,
    nowIso: new Date().toISOString(),
    // 基址**每次触发时从 state 读**，不用启动时的快照。
    baseUrl: loadBaseUrl(store),
    lateMs: payload.lateMs,
    // 任务之间**随机**隔 0.5–2 秒（`gapMs` 缺省就是 `DEFAULT_GAP_MS`）。
    gapMs: [DEFAULT_GAP_MS[0], DEFAULT_GAP_MS[1]],
  };
}
