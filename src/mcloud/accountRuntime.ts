// 账号循环与 TaskDeps 的装配 —— 不依赖 host-api，面板入口和独立入口共用。

import type { Store } from '../store/types.ts';
import { rawStoreOf, scoped, scopedAccountOf } from '../store/scoped.ts';
import { resolveTaskAccounts, type TaskAccountMode } from './taskAccounts.ts';
import { loadBaseUrl } from './session.ts';
import { loadAuthRaw } from './sessionExchange.ts';
import { authorizeRequest, bindAccountCredentials } from './cloudUpload.ts';
import { loadJwt } from './sessionExchange.ts';
import type { Transport } from './client.ts';
import { DEFAULT_GAP_MS, type TaskDeps } from './tasks/base.ts';
import { loadAccounts } from './accounts.ts';

export async function forEachTaskAccount<T>(
  base: Store,
  task: string,
  payload: { lateMs: number; manual?: boolean | undefined },
  transport: Transport,
  fn: (deps: TaskDeps, acctId: string, index: number, total: number) => T | Promise<T>,
  /** 省略 / `null` = 按任务自己的选择（auto/manual）；给了就**只跑这几个号**（调试用） */
  accounts?: string[] | null,
): Promise<{ acctId: string; result: Awaited<T> }[]>;
export async function forEachTaskAccount<T>(
  base: Store,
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
      ? resolveTaskAccounts(rawStoreOf(base), task, mode)
      : wanted.filter((id) => loadAccounts(rawStoreOf(base)).some((a) => a.id === id));
  const out: { acctId: string; result: Awaited<T> }[] = [];
  for (const [i, acctId] of targets.entries()) {
    // 注意：**每个账号一个 store**：`scoped(base, acctId)` 让本次运行里所有按账号的
    // 读写都落到那一条的袋里。不这么做的话，循环里第二次跑的还是第一个号的
    // 状态（"拿 A 的票发 B 的请求"），而那正是 F-048/F-049 那一类。
    const one = scoped(rawStoreOf(base), acctId);
    const deps = taskDeps(one, transport, payload);
    // 注意：一个账号一个账号**串行**跑：上游按账号限流，并发会互相撞
    out.push({ acctId, result: await fn(deps, acctId, i, targets.length) });
  }
  return out;
}

/** 只给**一个**账号造 deps（多计划里每条计划一个账号）。 */
export function depsForAccount(
  base: Store,
  acctId: string,
  payload: { lateMs: number },
  transport: Transport,
): TaskDeps {
  return taskDeps(scoped(rawStoreOf(base), acctId), transport, payload);
}

/**
 * **绑死某个账号**的 transport —— 多账号场景（路由层按 ?account= 读某个号）必须用它。
 * 注意：为什么不直接传入口层那个 `transport`：那个绑的是**当前账号**的凭据
 * （`loadAuthRaw` 拿不到 scoped 账号时退回 `currentAccount()`）。拿它去读另一个号，
 * 就会「请求里塞着 A 的票、transport 又补 B 的 Authorization」⇒ 串号。
 * 这一层的做法：① 把这个号的票塞进请求；② 再走 `authorizeRequest(…, 这个号的 auth)`，
 * 它带的闸门会**抛错**而不是放行 —— 也就是"串号发不出去"。
 */
/**
 * 同上，但账号从**已经 scoped 好的 store** 反查 —— 路由层大多是这种形状。
 * 拿不到账号时**抛错**：那说明调用方没 scoped，用它发请求就是串号。
 */
export function transportForStore(base: Store, one: Store, transport: Transport): Transport {
  const acctId = scopedAccountOf(one);
  if (acctId === undefined) {
    throw new Error('串号：这个 deps 没有绑定账号（store 没 scoped），不能拿它发按账号的请求');
  }
  return transportForAccount(base, acctId, transport);
}

export function transportForAccount(
  base: Store,
  acctId: string,
  transport: Transport,
): Transport {
  const one = scoped(rawStoreOf(base), acctId);
  const raw = loadAccounts(base).find((a) => a.id === acctId);
  return async (req) => {
    const jwtRec = loadJwt(one);
    const bound = bindAccountCredentials(req, {
      auth: raw?.auth ?? '',
      jwt: jwtRec?.jwt ?? '',
    });
    return transport(authorizeRequest(bound, raw?.auth ?? ''));
  };
}

export function taskDeps(
  store: Store,
  transport: Transport,
  payload: { lateMs: number },
): TaskDeps {
  // 云盘 / 邮箱那几族靠 `Authorization` 鉴权；构造器只给 x-yun-* 头。
  //
  // # 结构上不可能串号
  //
  // 参考实现（`mcloud-sign`）的做法是：**每个账号建一个 Http 实例**，
  // 票在构造时绑死，之后所有请求都走它 —— 业务代码没有机会塞别人的票，
  // 因为那个头不归它管。这里用同一套结构：
  //
  // ① `auth` 由本层的 store 读（`loadAuthRaw`），**不经过请求**；
  // ② 请求自带的 `authorization` / `jwttoken` / `cookie` 一律**先清掉**；
  // ③ 清完之后，只把"本账号、本票族"的那份塞回去。
  //
  // 为什么 ② 是"一律清"而不是"比对"：`jwttoken` 里看不出手机号（JWT 的 `account`
  // 是密文），`cookie` 更是纯串 —— 判不了归属就不能留。判不了还留着，
  // 等于把"上游认哪个号"交给运气。
  //
  // 票族（`play-ai` 那种同主机不同票）由调用方**显式声明**：它在 `SessionRecipe`
  // 里，不靠猜。这里只管"别人的一律不留"。
  const auth = loadAuthRaw(store);
  const authorized: Transport = async (req) => {
    // **只处理 `authorization`**，别的一个都不动。
    //
    // `cookie` 和 `jwttoken` 都是**票族**的载体：
    // · `cookie`：邮箱那几族靠它（`RMKEY=…; Os_Sso_Sid=…`），
    //   清掉 ⇒ `disk:queryUserToken` 回空 body ⇒ AI 对话整条链全挂（实测过）；
    // · `jwttoken`：`play-ai` / `sign-in` 各一张，清掉 ⇒ 趣玩AI 拿不到票（实测过）。
    //
    // 它们的归属由**结构**保证，不由这一层猜：构造器从 `deps.store`
    // （已按账号 scoped）里取自己那张。scoped store 里读不到别人的票 ——
    // 这才是"隔离变量"，而不是"看到一个可疑的头就清掉"。
    return transport(authorizeRequest(req, auth));
  };
  return {
    store,
    transport: authorized,
    nowIso: new Date().toISOString(),
    // 基址**每次触发时从 state 读**，不用启动时的快照 ——
    // 否则「刚把基址指到 mock，任务却还在打真上游」
    baseUrl: loadBaseUrl(store),
    lateMs: payload.lateMs,
    // 任务之间**随机**隔 0.5–2 秒（`gapMs` 缺省就是 `DEFAULT_GAP_MS`）。
    gapMs: [DEFAULT_GAP_MS[0], DEFAULT_GAP_MS[1]],
  };
}
