// 状态键作用域：**结构性**测试。
//
// 判据只有一条：账号 A 写进去，账号 B 读到会不会做出**错的**决定？
// 新模型里“选哪个账号”是 store 的**构造参数**，不再是每次读写去读全局指针。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  ACCT_PREFIX,
  PLUGIN_NS,
  KEY_PREFIX_SCOPE,
  KEY_SCOPE,
  UnregisteredKeyError,
  acctBagKey,
  clearBag,
  readBag,
  routeGet,
  routeUpdate,
  scopeOf,
} from '../src/store/keys.ts';
import {
  AccountScopeRequiredError,
  RawStoreRequiredError,
  globalStore,
  accountStore,
  rawStoreOf,
} from '../src/store/scope.ts';
import { memAccountStore, memGlobalStore } from '../src/store/memory.ts';
import { idOf, removeAccount, upsertAccount } from '../src/mcloud/accounts.ts';

const NOW = '2026-10-15T08:00:00.000Z';
const A = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRva2VuQQ==';
const B = 'Basic bW9iaWxlOjEzOTAwMDAwMDAwOnRva2VuQg==';

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** 扫一遍源码里出现的所有状态键字面量。 */
function scannedKeys(): Set<string> {
  const files = [...walk('src'), ...walk('test'), ...walk('scripts')].filter(
    (f) => !f.endsWith('keys.test.ts'),
  );
  const found = new Set<string>();
  for (const f of files) {
    for (const m of readFileSync(f, 'utf-8').matchAll(/'(mcloud\.[a-zA-Z0-9_.]*)'/g)) {
      const k = m[1]!;
      if (k.endsWith('.com') || k.endsWith('.cn')) continue;
      if (/\.(json|md|js|ts|txt)$/.test(k)) continue;
      if (k === ACCT_PREFIX) continue;
      if (k === PLUGIN_NS) continue;
      // 已删除的旧键（测试里断言“不再登记”）与 store 内部 symbol 名
      if (k === 'mcloud.account.current' || k === 'mcloud.h5.auth') continue;
      if (k.startsWith('mcloud.store.')) continue;
      found.add(k);
    }
  }
  return found;
}

test('⚠ 源码里出现的每一个 `mcloud.*` 键都**登记过**（漏登记 = 下次多账号串号）', () => {
  const unregistered = [...scannedKeys()].filter((k) => scopeOf(k) === undefined).sort();
  assert.deepEqual(
    unregistered,
    [],
    `这些键没登记作用域（去 store/keys.ts 的 KEY_SCOPE / KEY_PREFIX_SCOPE 里加）：\n  ${unregistered.join('\n  ')}`,
  );
});

test('登记表里的键都**真的存在**于源码（改名留下的尸体要清掉）', () => {
  const all = scannedKeys();
  const stale = Object.keys(KEY_SCOPE).filter((k) => !all.has(k)).sort();
  assert.deepEqual(stale, [], `这些键在源码里已经不存在了：\n  ${stale.join('\n  ')}`);
});

test('没登记的键**抛**，不许静默当全局', () => {
  const raw = { getState: () => null };
  assert.throws(() => routeGet(raw, 'mcloud.没登记过'), UnregisteredKeyError);
  assert.throws(() => routeGet(raw, 'mcloud.没登记过'), /mcloud\.没登记过/);
});

test('⚠ 两账号各写同一个键 ⇒ 各读各的；global store 读账号键直接抛', () => {
  const store = memAccountStore('test');
  upsertAccount(store, A, NOW, 'A');
  upsertAccount(store, B, NOW, 'B');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, idOf(A));
  const oneB = accountStore(raw, idOf(B));

  oneA.setState('mcloud.daily.done_date', '2026-10-15', NOW);
  oneA.setState('mcloud.session', '{"jwt":"JWT-A"}', NOW);
  assert.equal(oneB.getState('mcloud.daily.done_date'), null, '⚠ B 读到了 A 的标记');
  assert.equal(oneB.getState('mcloud.session'), null, '⚠ B 读到了 A 的会话');
  oneB.setState('mcloud.daily.done_date', '2026-10-16', NOW);
  assert.equal(oneA.getState('mcloud.daily.done_date'), '2026-10-15', 'A 的还在');
  assert.equal(oneB.getState('mcloud.daily.done_date'), '2026-10-16', 'B 的是自己的');

  const global = globalStore(raw);
  assert.throws(() => global.getState('mcloud.session'), AccountScopeRequiredError);
  assert.throws(() => global.setState('mcloud.session', 'x', NOW), /属于账号作用域/);
});

test('⚠ 写一个字段**不会抹掉袋里别的任务的键**', () => {
  const one = memAccountStore('a');
  one.setState('mcloud.smid.deviceId', 'DEV-1', NOW);
  one.setState('mcloud.daily.done_date', '2026-10-15', NOW);
  one.setState('mcloud.session', '{"jwt":"X"}', NOW);
  assert.equal(one.getState('mcloud.smid.deviceId'), 'DEV-1', '⚠ 被后来那次写抹掉了');
  assert.equal(one.getState('mcloud.daily.done_date'), '2026-10-15');
  assert.equal(one.getState('mcloud.session'), '{"jwt":"X"}');
});

test('global store 仍然能读全局键；没有“默认袋”这条路', () => {
  const g = memGlobalStore();
  g.setState('mcloud.accounts', '[]', NOW);
  assert.equal(g.getState('mcloud.accounts'), '[]');
  assert.throws(() => g.setState('mcloud.session', '{"jwt":"x"}', NOW), AccountScopeRequiredError);
  assert.throws(() => g.getState('mcloud.session'), AccountScopeRequiredError);
});

test('配置类不跟账号走，而且**不在 state 里**（落唯一配置文件）', () => {
  const one = memAccountStore('a');
  upsertAccount(one, A, NOW, 'A');
  one.setState('mcloud.exchange.target_hour', '10', NOW);
  assert.equal(one.getState('mcloud.exchange.target_hour'), '10');
  const raw = rawStoreOf(one);
  assert.equal(raw.getState('mcloud.exchange.target_hour'), null, 'state 里不许有同名字段');
  const doc = raw.userConfig?.snapshot() ?? {};
  assert.equal((doc['exchange'] as Record<string, unknown>)['target_hour'], '10');
});

test('⚠ 账号绑定的配置键在 global store 上也要抛', () => {
  const g = memGlobalStore();
  assert.throws(() => g.getState('mcloud.live.url'), AccountScopeRequiredError);
  const one = accountStore(rawStoreOf(g), 'a');
  one.setState('mcloud.live.url', 'https://x', NOW);
  assert.equal(one.getState('mcloud.live.url'), 'https://x');
});

test('⚠ 裸 store 上写配置键要报错（否则又造出第二个家）', () => {
  const one = memAccountStore('a');
  assert.throws(
    () => rawStoreOf(one).setState('mcloud.daily.budget_s', '300', NOW),
    /属于 config.json/,
  );
});

test('⚠ 裸 store 才能读写账号袋容器；scoped store 上抛', () => {
  const one = memAccountStore('a');
  const k = acctBagKey('a');
  assert.throws(() => one.getState(k), RawStoreRequiredError);
  assert.throws(() => one.setState(k, '{}', NOW), RawStoreRequiredError);
});

test('⚠ 删账号要能**一键清干净**', () => {
  const store = memAccountStore('test');
  upsertAccount(store, A, NOW, 'A');
  const one = accountStore(rawStoreOf(store), idOf(A));
  for (const k of ['mcloud.session', 'mcloud.daily.done_date', 'mcloud.live.draw']) {
    one.setState(k, 'x', NOW);
  }
  const raw = rawStoreOf(store);
  assert.equal(Object.keys(readBag(raw, idOf(A))).length, 3);
  clearBag(raw, idOf(A), NOW);
  assert.equal(one.getState('mcloud.session'), null, '删完读不到');
  assert.deepEqual(readBag(raw, idOf(A)), {}, '袋是空的');
});

test('⚠ 删账号会**连袋一起清**（否则同号重加会继承旧状态）', () => {
  const store = memAccountStore('test');
  upsertAccount(store, A, NOW, 'A');
  const one = accountStore(rawStoreOf(store), idOf(A));
  one.setState('mcloud.exchange.order.ordered_hour', '2026-10-15T08', NOW);

  removeAccount(store, idOf(A), NOW);
  assert.deepEqual(readBag(rawStoreOf(store), idOf(A)), {});

  upsertAccount(store, A, NOW, 'A');
  const again = accountStore(rawStoreOf(store), idOf(A));
  assert.equal(again.getState('mcloud.exchange.order.ordered_hour'), null);
});

test('坏袋当空袋（不让插件在加载时炸掉）', () => {
  const one = memAccountStore('bag');
  const raw = rawStoreOf(one);
  raw.setState(acctBagKey('bag'), '{不是 JSON', NOW);
  assert.deepEqual(readBag(raw, 'bag'), {});
  assert.equal(one.getState('mcloud.session'), null);
});

test('前缀式键也认（`mcloud.last_error.<任务>` / `mcloud.h5.jwt.<配方>`）', () => {
  assert.equal(scopeOf('mcloud.last_error.sign'), 'account');
  assert.equal(scopeOf('mcloud.h5.jwt.sign-in'), 'account');
  assert.equal(scopeOf('mcloud.h5.jwt.msg-push-on'), 'account');
  assert.ok(KEY_PREFIX_SCOPE.length > 0);
  const one = memAccountStore('a');
  one.setState('mcloud.last_error.sign', '失败了', NOW);
  assert.equal(one.getState('mcloud.last_error.sign'), '失败了');
});

test('⚠ 票按配方分：一页一张，互不覆盖', () => {
  const one = memAccountStore('a');
  one.setState('mcloud.h5.jwt.sign-in', '{"jwt":"签到那张"}', NOW);
  one.setState('mcloud.h5.jwt.msg-push-on', '{"jwt":"推送那张"}', NOW);
  assert.equal(one.getState('mcloud.h5.jwt.sign-in'), '{"jwt":"签到那张"}');
  assert.equal(one.getState('mcloud.h5.jwt.msg-push-on'), '{"jwt":"推送那张"}');
});

test('⚠ 空串要**照原样往返**', () => {
  const one = memAccountStore('a');
  one.setState('mcloud.session', 'x', NOW);
  assert.equal(one.getState('mcloud.session'), 'x');
  one.setState('mcloud.session', '', NOW);
  assert.equal(one.getState('mcloud.session'), '', '读回来还要是空串，不是 null');
});

test('⚠ 不许包两次', () => {
  const one = memAccountStore('a');
  assert.throws(() => accountStore(one, 'b'), /已经.*构造过一次/);
  assert.throws(() => globalStore(one), /已经.*构造过一次/);
  assert.throws(() => accountStore(rawStoreOf(one), ''), /非空/);
});

test('袋的物理键形状固定（换实现时老数据要能读）', () => {
  assert.equal(acctBagKey('abc'), `${ACCT_PREFIX}abc`);
  assert.equal(ACCT_PREFIX, 'mcloud.acct.');
});

test('⚠ 锁内读改写：update 只动一个字段，袋里**别的字段不丢**', () => {
  const one = memAccountStore('a');
  one.setState('mcloud.session', JSON.stringify({ cookie: 'c=1', jwt: 'j', savedAt: NOW }), NOW);
  one.setState('mcloud.live.gate', 'G', NOW);

  routeUpdate(rawStoreOf(one), 'mcloud.live.gate', () => 'G2', '', 'a');
  assert.equal(one.getState('mcloud.live.gate'), 'G2');
  assert.equal(
    one.getState('mcloud.session'),
    JSON.stringify({ cookie: 'c=1', jwt: 'j', savedAt: NOW }),
    '同一个袋里的 session 不许被抹掉',
  );

  routeUpdate(rawStoreOf(one), 'mcloud.live.gate', () => null, '', 'a');
  assert.equal(one.getState('mcloud.live.gate'), null);
  assert.ok(one.getState('mcloud.session') !== null, '删一个字段不许把整袋清掉');

  one.setState('mcloud.run.log', '[{"id":"a"}]', NOW);
  routeUpdate(rawStoreOf(one), 'mcloud.run.log', (prev) => JSON.stringify([...JSON.parse(prev!), { id: 'b' }]));
  assert.deepEqual(JSON.parse(one.getState('mcloud.run.log')!), [{ id: 'a' }, { id: 'b' }]);
});
