// Store 的**作用域标记**。
//
// 账号在**构造 store 时**选定；这里的标记只读构造参数，**绝不读 state**。
// 这是与旧 `scoped()` 的分界线：旧实现每次读写键都去读全局 `mcloud.account.current`，
// 同一个 store 对象在不同时刻可能指向不同账号。
//
// 标记放在这个零依赖文件里：`keys.ts` 需要错误类，`scope.ts` 需要路由函数，
// 两边都只依赖这里，不会形成运行时循环。

import type { Store } from './types.ts';

/** 作用域标记（`'global'` / `'account'`）。 */
export const STORE_KIND = Symbol('mcloud.store.kind');
/** 账号 id（只有 account store 有）。 */
export const STORE_ACCT = Symbol('mcloud.store.account');
/** 被包住的裸 store。 */
export const STORE_RAW = Symbol('mcloud.store.raw');

export type StoreKind = 'global' | 'account';

/** 读到账号键、但手里是 global store —— 调用方漏了选号。 */
export class AccountScopeRequiredError extends Error {
  readonly key: string;
  constructor(key: string) {
    super(
      `状态键「${key}」属于账号作用域，但当前是 global store。`
        + '先用 accountStore(base, id) / hub.account(id) 选号，再读写这个键。',
    );
    this.name = 'AccountScopeRequiredError';
    this.key = key;
  }
}

/** `accountStore` 收到空 id。 */
export class AccountIdRequiredError extends Error {
  constructor() {
    super('accountStore 必须给一个非空的账号 id —— 账号只能在构造时选定。');
    this.name = 'AccountIdRequiredError';
  }
}

/** 账号表里没有这个 id（边界校验失败）。 */
export class AccountNotFoundError extends Error {
  readonly accountId: string;
  constructor(accountId: string) {
    super(`账号列表里没有这个账号：${accountId}`);
    this.name = 'AccountNotFoundError';
    this.accountId = accountId;
  }
}

/** 账号袋本身（`mcloud.acct.*`）只能由裸 store 读写。 */
export class RawStoreRequiredError extends Error {
  readonly key: string;
  constructor(key: string) {
    super(
      `状态键「${key}」是账号袋容器，只有裸 store 能读写；`
        + '业务代码请用 readBag/clearBag/moveBagKey，或从 hub.base 取裸 store。',
    );
    this.name = 'RawStoreRequiredError';
    this.key = key;
  }
}

export function storeKindOf(s: object): StoreKind | undefined {
  const v = (s as Record<symbol, unknown>)[STORE_KIND];
  return v === 'global' || v === 'account' ? v : undefined;
}

/** 构造时选定的账号 id；global / 裸 store ⇒ `null`。 */
export function accountIdOf(s: object): string | null {
  const v = (s as Record<symbol, unknown>)[STORE_ACCT];
  return typeof v === 'string' && v !== '' ? v : null;
}

/** 取回被包住的裸 store。业务代码**不许**用它绕过账号路由。 */
export function rawStoreOf<S extends object>(s: S): S {
  const raw = (s as Record<symbol, unknown>)[STORE_RAW];
  return (typeof raw === 'object' && raw !== null ? raw : s) as S;
}

export function markScoped<T extends Store>(s: T, kind: StoreKind, acct?: string): T {
  Object.defineProperty(s, STORE_KIND, { value: kind, enumerable: false });
  if (acct !== undefined) Object.defineProperty(s, STORE_ACCT, { value: acct, enumerable: false });
  return s;
}
