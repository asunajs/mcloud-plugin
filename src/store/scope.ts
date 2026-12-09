// **构造 store 时选账号**。
//
// 只有两种可路由 store：
// · `globalStore(base)` —— 只读全局键；读到账号键直接抛。
// · `accountStore(base, id)` —— 账号键落到这个 id 的袋；全局键照常可读。
//
// 没有"当前账号"，也没有默认袋。账号 id 是构造参数，标记写在 store 上，
// 之后所有按账号的读写都只认这个标记（`mark.ts::accountIdOf`）。
//
// 调用点拿不到"没选号也能用"的 store：这正是旧 `scoped(base)` 那条路要根除的。

import type { Store } from './types.ts';
import { routeGet, routeSet, routeUpdate } from './keys.ts';
import {
  AccountIdRequiredError,
  AccountScopeRequiredError,
  STORE_ACCT,
  STORE_KIND,
  STORE_RAW,
  accountIdOf,
  markScoped,
  rawStoreOf,
  storeKindOf,
  type StoreKind,
} from './mark.ts';

export { accountIdOf, rawStoreOf, storeKindOf };
export { AccountIdRequiredError, AccountNotFoundError, AccountScopeRequiredError, RawStoreRequiredError } from './mark.ts';
export type { StoreKind };

/** 全局作用域的 store：账号键一律抛。 */
export type GlobalStore = Store & { readonly [STORE_KIND]: 'global' };
/** 绑定到某个账号的 store：账号键落该账号袋，全局键可读。 */
export type AccountStore = Store & {
  readonly [STORE_KIND]: 'account';
  readonly [STORE_ACCT]: string;
};
export type ScopedStore = GlobalStore | AccountStore;

function wrap(base: Store, kind: StoreKind, acct: string | undefined): Store {
  if (storeKindOf(base) !== undefined) {
    throw new Error(
      'store 已经被构造过一次了 —— 双重包装会让 `mcloud.acct.*` 也去查登记表然后抛错。'
        + '要换账号请用 rawStoreOf(one) 重新构造。',
    );
  }
  const raw = rawStoreOf(base);
  const routed: Store = {
    ...raw,
    getState: (key) => routeGet(raw, key, acct ?? null),
    setState: (key, value, nowIso) => routeSet(raw, key, value, nowIso, acct ?? null),
    // 不透传 base.update：那会把账号键直接写成全局共享键。
    ...(typeof raw.update === 'function'
      ? {
          update: (key: string, fn: (prev: string | null) => string | null, nowIso?: string) =>
            routeUpdate(raw, key, fn, nowIso ?? '', acct ?? null),
        }
      : {}),
  };
  markScoped(routed, kind, acct);
  Object.defineProperty(routed, STORE_RAW, { value: raw, enumerable: false });
  return routed;
}

/** 全局 store：只能读写全局键 / 全局配置键。 */
export function globalStore(base: Store): GlobalStore {
  return wrap(base, 'global', undefined) as GlobalStore;
}

/** 账号 store：id **必填**；账号键落这个 id 的袋。 */
export function accountStore(base: Store, accountId: string): AccountStore {
  if (accountId.trim() === '') throw new AccountIdRequiredError();
  return wrap(base, 'account', accountId) as AccountStore;
}

/** 断言这是账号 store；global store 传进来时抛出带调用方名字的错误。 */
export function assertAccountStore(store: Store, caller: string): AccountStore {
  if (accountIdOf(store) === null) throw new AccountScopeRequiredError(caller);
  return store as AccountStore;
}

/**
 * 一个目录一条 store 通道：全局 store + 按 id 缓存的账号 store。
 * 缓存只省构造开销；每个账号 store 都是无状态的键路由，不共享可变身份。
 */
export interface StoreHub {
  /** 裸 store：只给迁移 / readBag / 测试。业务代码用 global / account。 */
  readonly base: Store;
  readonly global: GlobalStore;
  account(id: string): AccountStore;
}

export function storeHub(base: Store): StoreHub {
  const raw = rawStoreOf(base);
  const global = globalStore(raw);
  const cache = new Map<string, AccountStore>();
  return {
    base: raw,
    global,
    account(id: string): AccountStore {
      let one = cache.get(id);
      if (one === undefined) {
        one = accountStore(raw, id);
        cache.set(id, one);
      }
      return one;
    },
  };
}
