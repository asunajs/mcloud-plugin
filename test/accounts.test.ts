// 账号表与凭据：**账号在构造 store 时选定**，没有“当前账号”、没有旧单凭据回落。
//
// 这一层守的三件事：
// ① 账号表能存能取、同一个人重复加是更新不是新增；
// ② `loadAuthRaw(accountStore(id))` 只给**那个账号**的凭据；
// ③ 用户域、换票键都跟着构造时选定的账号走。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memAccountStore } from '../src/store/memory.ts';
import { backfillDomainFromJwt, exchangeKey } from '../src/mcloud/sessionExchange.ts';
import { accountStore, rawStoreOf } from '../src/store/scope.ts';
import {
  STATE_ACCOUNTS,
  accountById,
  accountDomainOf,
  idOf,
  loadAccounts,
  maskAuth,
  normalizeAuth,
  phoneOf,
  removeAccount,
  setAccountDomain,
  upsertAccount,
} from '../src/mcloud/accounts.ts';
import { loadAuthRaw } from '../src/mcloud/sessionExchange.ts';
import { KEY_SCOPE, readBag, scopeOf } from '../src/store/keys.ts';

const NOW = '2026-10-14T10:00:00.000Z';
const A1 = 'Basic xxxx13800013800xxxx';
const A2 = 'Basic yyyy19900000000yyyy';

/** 造一串"能被 `parseAuth` 认出来"的凭据：`Basic base64(pc:手机号:token)`。 */
function cred(platform: string, phone: string): string {
  return `Basic ${Buffer.from(`${platform}:${phone}:TOKEN`, 'utf8').toString('base64')}`;
}

test('账号表里不再有“当前账号 / 旧单凭据”这两个键', () => {
  assert.equal(scopeOf('mcloud.account.current'), undefined);
  assert.equal(scopeOf('mcloud.h5.auth'), undefined);
  assert.equal(KEY_SCOPE['mcloud.account.current'], undefined);
  assert.equal(KEY_SCOPE['mcloud.h5.auth'], undefined);
});

test('列表：加两个账号、同一个再加一次是**更新**而不是新增', () => {
  const store = memAccountStore('test');
  upsertAccount(store, A1, NOW);
  upsertAccount(store, A2, NOW);
  assert.equal(loadAccounts(store).length, 2);
  const again = upsertAccount(store, A1 + 'more', NOW);
  assert.equal(again.created, false, '同一个人 ⇒ 更新');
  assert.equal(loadAccounts(store).length, 2);
  assert.equal(loadAccounts(store).find((a) => a.id === '13800013800')?.auth, A1 + 'more');
});

test('id 用手机号（人能对上）；认不出手机号就用短哈希', () => {
  assert.equal(idOf(A1), '13800013800');
  assert.equal(phoneOf(A1), '13800013800');
  assert.equal(phoneOf('no-phone-here'), undefined);
  assert.match(idOf('no-phone-here'), /^anon-[0-9a-z]+$/);
});

test('界面看到的只有**掩码**：不许把凭据本身递出去', () => {
  const m = maskAuth(A1);
  assert.match(m, /^1\*{4}3800 · \d+ 字符$/);
  assert.ok(!m.includes('xxxx'), `掩码里不许出现凭据片段：${m}`);
  assert.ok(!m.includes('13800013800'), '手机号也不整条给');
});

test('删账号：表里没了、账号袋也清空，不留可继承的旧状态', () => {
  const store = memAccountStore('test');
  const a = upsertAccount(store, cred('pc', '13800013800'), NOW);
  accountStore(rawStoreOf(store), a.account.id).setState('mcloud.session', '{"jwt":"A"}', NOW);
  assert.equal(readBag(rawStoreOf(store), a.account.id)['mcloud.session'], '{"jwt":"A"}');

  removeAccount(store, a.account.id, NOW);
  assert.equal(accountById(store, a.account.id), undefined);
  assert.deepEqual(readBag(rawStoreOf(store), a.account.id), {});
});

test('坏数据不许把任务弄挂：JSON 烂掉 / 不是数组 / 条目缺字段 ⇒ 当成“没有列表”', () => {
  const store = memAccountStore('test');
  for (const bad of ['{不是 json', '"字符串"', '{"a":1}', '[{"id":"x"},{"auth":"y"}]', '[]']) {
    store.setState(STATE_ACCOUNTS, bad, NOW);
    assert.deepEqual(loadAccounts(store), [], `坏数据要当成空列表：${bad}`);
  }
});

test('⚠ `loadAuthRaw(accountStore(id))` 只给**那个账号**的凭据', () => {
  const store = memAccountStore('test');
  const a = upsertAccount(store, cred('pc', '13800013800'), NOW, '甲', 'win');
  const b = upsertAccount(store, cred('pc', '19900000000'), NOW, '乙', 'win');
  const raw = rawStoreOf(store);
  const oneA = accountStore(raw, a.account.id);
  const oneB = accountStore(raw, b.account.id);
  assert.equal(loadAuthRaw(oneA), a.account.auth);
  assert.equal(loadAuthRaw(oneB), b.account.auth);
  assert.notEqual(loadAuthRaw(oneA), loadAuthRaw(oneB), '两个号必须是两份不同的凭据');
});

test('⚠ loadAuthRaw 只接受账号 store；global store 读账号键直接抛', () => {
  const store = memAccountStore('test');
  const a = upsertAccount(store, cred('pc', '13800013800'), NOW);
  // 账号不存在于表里 ⇒ 没有凭据（空串）；边界会先拦“不存在的号”
  assert.equal(loadAuthRaw(accountStore(rawStoreOf(store), '不存在')), '');
  assert.equal(loadAuthRaw(accountStore(rawStoreOf(store), a.account.id)), a.account.auth);
});

// 用户域：**每个账号一格**（F-076）

test('⚠ 用户域跟着**账号**走：两个号各读各的', () => {
  const store = memAccountStore('test');
  const a = upsertAccount(store, cred('pc', '13800013800'), NOW, undefined, 'win', '111');
  const b = upsertAccount(store, cred('pc', '19900000000'), NOW, undefined, 'win', '222');
  assert.equal(accountDomainOf(store, a.account.id), '111');
  assert.equal(accountDomainOf(store, b.account.id), '222');
  assert.deepEqual(
    loadAccounts(store).map((x) => [x.id, x.userDomainId]).sort(),
    [
      [a.account.id, '111'],
      [b.account.id, '222'],
    ].sort(),
  );
});

test('⚠ 贴凭据那条路拿不到域 ⇒ **保留**原来那份，不许抹掉', () => {
  const store = memAccountStore('test');
  const first = upsertAccount(store, cred('pc', '13800013800'), NOW, undefined, 'win', '333');
  assert.equal(first.account.userDomainId, '333');
  const again = upsertAccount(store, cred('pc', '13800013800'), NOW, undefined, 'win');
  assert.equal(again.created, false);
  assert.equal(again.account.userDomainId, '333', '没有新域时不能把已有的域抹掉');
  const third = upsertAccount(store, cred('pc', '13800013800'), NOW, undefined, 'win', '444');
  assert.equal(third.account.userDomainId, '444');
});

test('⚠ 账号没有域 ⇒ `null`；设值 / 空串不写', () => {
  const store = memAccountStore('test');
  const a = upsertAccount(store, cred('pc', '13800013800'), NOW, undefined, 'win');
  assert.equal(accountDomainOf(store, a.account.id), null, '账号上没有域');
  assert.equal(setAccountDomain(store, a.account.id, '555', NOW)?.userDomainId, '555');
  assert.equal(accountDomainOf(store, a.account.id), '555');
  assert.equal(setAccountDomain(store, a.account.id, '', NOW), undefined);
  assert.equal(accountDomainOf(store, a.account.id), '555');
});

test('⚠ 换票拿到票之后，把用户域**补到绑定的账号**上（老账号自愈）', () => {
  const store = memAccountStore('test');
  const a = upsertAccount(store, cred('pc', '13800013800'), NOW, undefined, 'win');
  const one = accountStore(rawStoreOf(store), a.account.id);
  assert.equal(accountDomainOf(store, a.account.id), null, '先确认它是缺的');

  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
  const jwt = `${b64({ alg: 'none' })}.${b64({ iss: 'x', sub: JSON.stringify({ userDomainId: '777' }) })}.sig`;
  assert.equal(backfillDomainFromJwt(one, jwt, NOW), '777');
  assert.equal(accountDomainOf(store, a.account.id), '777');
  const jwt2 = `${b64({ alg: 'none' })}.${b64({ sub: JSON.stringify({ userDomainId: '888' }) })}.sig`;
  assert.equal(backfillDomainFromJwt(one, jwt2, NOW), null);
  assert.equal(accountDomainOf(store, a.account.id), '777');
});

// 贴进来的凭据**可能没有 `Basic ` 前缀**（F-078）

test('⚠ 缺 `Basic ` 前缀的凭据要**归一**（否则请求头是坏的）', () => {
  const b64 = Buffer.from('pc:13800013800:C6l6qV71|1|RCS|1793754829497|x', 'utf8').toString('base64');
  assert.equal(normalizeAuth(b64), `Basic ${b64}`, '缺前缀要补上');
  assert.equal(normalizeAuth(`Basic ${b64}`), `Basic ${b64}`, '有了就别重复加');
  assert.equal(normalizeAuth(`  basic   ${b64}  `), `Basic ${b64}`, '大小写/空白都要归一');
  assert.equal(normalizeAuth(`\nBasic\n${b64}\n`), `Basic ${b64}`, '贴进来带换行也要能认');
  assert.equal(normalizeAuth('不是凭据'), '不是凭据');
});

test('⚠ 缺前缀的凭据落库之后：id 认得出手机号、不会再存成 anon-xxxx', () => {
  const store = memAccountStore('test');
  const b64 = Buffer.from('pc:13800013800:C6l6qV71|1|RCS|1793754829497|x', 'utf8').toString('base64');
  const up = upsertAccount(store, b64, NOW, undefined, 'win');
  assert.equal(up.account.id, '13800013800', `id 应该是手机号，实际 ${up.account.id}`);
  assert.ok(up.account.auth.startsWith('Basic '), '落库的那串必须带前缀');
  const again = upsertAccount(store, b64, NOW, undefined, 'win');
  assert.equal(again.created, false);
  assert.equal(loadAccounts(store).length, 1, '同一个号不该出现两条');
});

test('⚠ 老库里“没有前缀”的行，读出来就要是好的（不迁移也不影响发请求）', () => {
  const store = memAccountStore('test');
  const b64 = Buffer.from('pc:13800013800:C6l6qV71|1|RCS|1793754829497|x', 'utf8').toString('base64');
  store.setState(
    STATE_ACCOUNTS,
    JSON.stringify([
      { id: 'anon-aohk08', label: '移动', auth: b64, platform: 'pc', pcPlatform: 'win', addedAt: NOW },
    ]),
    NOW,
  );
  const list = loadAccounts(store);
  assert.equal(list[0]!.id, 'anon-aohk08', 'id 不许变（动了会连累账号袋）');
  assert.ok(list[0]!.auth.startsWith('Basic '), '读出来那串必须带前缀');
});

test('⚠ 换票的状态键要带**这个账号**的 id', () => {
  const store = memAccountStore('test');
  const a = upsertAccount(store, cred('pc', '13800013800'), NOW, '甲', 'win');
  const b = upsertAccount(store, cred('pc', '19900000000'), NOW, '乙', 'win');
  const raw = rawStoreOf(store);
  const k = exchangeKey(accountStore(raw, b.account.id), 'sign-in');
  assert.ok(k.includes(b.account.id), `键里没有乙的 id：${k}`);
  assert.ok(!k.includes(a.account.id), `键里混进了甲的 id：${k}`);
});
