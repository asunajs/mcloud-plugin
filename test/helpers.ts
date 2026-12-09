// 测试共用的小工具。
//
// # 为什么要有 `testDeps`
//
// `RouteDeps` 会随着插件长出新能力而变多（`ws` / `pushDeps` …），
// 而每个测试都自己写一遍字面量 ⇒ **每加一个字段就要改十几个测试文件**。
// 抽成一个函数之后，只有这一处要改。
//
// 注意：这些字段在类型上是**必填**的（有意的）：真入口忘了注入的话，
// 对应的功能会当场崩，而不是静默失效。测试里给的是桩。

import { readFileSync, readdirSync } from 'node:fs';
import type { RouteDeps } from '../src/mcloud/routes.ts';
import type { Transport } from '../src/mcloud/client.ts';
import type { Store } from '../src/store/types.ts';
import { accountIdOf, accountStore, globalStore, rawStoreOf, type AccountStore } from '../src/store/scope.ts';
import { accountById, loadAccounts, saveAccounts } from '../src/mcloud/accounts.ts';

/** 一个什么都不发的 transport（路由层的测试用不到真请求时用这个）。 */
export const noopTransport: Transport = async () => ({ status: 200, headers: {}, body: '' });

/** 造一份 `RouteDeps`。只传调用方用得到的，其余给桩。 */
export function testDeps(
  store: Store,
  opts: {
    transport?: Transport | undefined;
    now?: string | undefined;
    log?: ((m: string) => void) | undefined;
    ws?: RouteDeps['ws'];
    pushDeps?: RouteDeps['pushDeps'] | undefined;
  } = {},
): RouteDeps {
  const now = opts.now ?? '2026-10-15T00:00:00.000Z';
  const log = opts.log ?? ((): void => {});
  const raw = rawStoreOf(store);
  return {
    // RouteDeps 的 `store` 是全局作用域；账号键必须经 `account(id)` 构造。
    store: globalStore(raw),
    account: (id: string) => accountStore(raw, id),
    transport: opts.transport ?? noopTransport,
    now: () => now,
    log,
    ...(opts.ws !== undefined ? { ws: opts.ws } : {}),
    pushDeps: opts.pushDeps ?? {
      http: async () => ({ ok: true, status: 200, body: '{}', error: undefined }),
      smtp: async () => ({ ok: true, response: '250 ok' }),
      nowMs: () => Date.parse(now),
      log,
    },
  };
}

/**
 * **整份**路由源码（拼起来）。
 * 路由从 3400 行的 `mcloud/routes.ts` 拆成了 `src/app/routes/`（每组一个文件）。
 * 有些断言是"看源码里有没有这条路由/这行注释"——那种断言要读**全部**组文件，
 * 只读某一个文件会在拆组之后假红（或者更糟：以为还在）。
 */
export function routesSource(): string {
  const top = ['src/app/routes/index.ts', 'src/app/routes/support.ts', 'src/app/routes/readings.ts'];
  const groups = readdirSync(new URL('../src/app/routes/groups/', import.meta.url))
    .filter((n) => n.endsWith('.ts'))
    .sort()
    .map((n) => 'src/app/routes/groups/' + n);
  return [...top, ...groups]
    .map((rel) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8'))
    .join('\n');
}

/**
 * **整份**直播源码（入口 + app/live/*）。
 * P6 把编排从 `entries/live.ts` 搬到了 `src/app/live/`（入口只剩注册）。
 * 那些"源码里要有这一手"的断言要读**整份**，只读入口会假红。
 */
export function liveSource(): string {
  return sourceOf('src/entries/live.ts', 'src/app/live/');
}

/** 读一份任务源码：直播那块已经拆到 app/live/，所以要走 {@link liveSource}。 */
export function taskSource(rel: string): string {
  if (rel === 'src/entries/live.ts') return liveSource();
  if (rel === 'src/entries/daily.ts') return dailySource();
  if (rel === 'src/entries/exchange.ts') return exchangeSource();
  return readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
}

/** **整份**日常源码（入口 + app/daily/*）。同 {@link liveSource}：入口只剩注册。 */
export function dailySource(): string {
  return sourceOf('src/entries/daily.ts', 'src/app/daily/');
}

/** 入口 + 某个 app/ 子目录里所有 .ts，拼成一份可 grep 的源码。 */
export function sourceOf(entryRel: string, dirRel: string): string {
  const dir = new URL('../' + dirRel, import.meta.url);
  const parts = readdirSync(dir).filter((n) => n.endsWith('.ts')).sort();
  return [entryRel, ...parts.map((n) => dirRel + n)]
    .map((rel) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8'))
    .join('\n');
}

/** **整份**兑换源码（入口 + app/exchange/*）。 */
export function exchangeSource(): string {
  return sourceOf('src/entries/exchange.ts', 'src/app/exchange/');
}

/**
 * 测试辅助：把凭据放进**这个 store 绑定的账号**（不再有 `mcloud.h5.auth` 那一格）。
 * 账号 id 用 store 的构造标记（通常是 `'test'`），这样 `loadAuthRaw(store)` 能读到。
 */
export function setTestAuth(store: AccountStore, auth: string, nowIso: string): void {
  const id = accountIdOf(store);
  if (id === null) throw new Error('setTestAuth 需要 accountStore');
  const list = loadAccounts(store).filter((a) => a.id !== id);
  list.push({
    id,
    label: id,
    auth,
    platform: '',
    addedAt: nowIso,
    disabled: false,
  });
  saveAccounts(store, list, nowIso);
}

/** 测试辅助：读这个 store 绑定的账号的凭据（没有 ⇒ `null`）。 */
export function testAuth(store: AccountStore): string | null {
  const id = accountIdOf(store);
  if (id === null) return null;
  return accountById(store, id)?.auth ?? null;
}
