// 拿到口令就验：拿它去「领」一次 —— 领就是验（已使用也算有效）。
//
// 三条口径：
// ① 「获取到口令就用账号验证是否可用」—— 不许攒着等窗口结束；
// ② **验证成功后，所有选中账号依次领**（每个号用自己的凭据、串行）：验证那一次只是
//    第一个号的领取，不能拿它替别的号；领取记录按账号各记各的。
// ③ 默认账号不是唯一账号：它登录失败/给不出结论 ⇒ 顺延下一个号重试；
//    口令被判无效（200108）就停，不必再打别的号。

import { drain } from '../../drain.ts';
import { accountStore, rawStoreOf } from '../../store/scope.ts';
import { loadFreshPool } from '../koulingPool.ts';
import type { TaskDeps } from './base.ts';
import { loadDrawState, runLiveDraw } from './liveDraw.ts';

/** 一个账号对一条口令的领取结果。 */
export interface VerifyClaim {
  /** 账号 id（空串 = 没有账号维度的调试袋）。 */
  account: string;
  state: 'valid' | 'invalid' | 'unknown';
  /** 这个号这次真领到几朵；`undefined` = 没走完，算不出差值。 */
  gained?: number;
}

export interface VerifyOutcome {
  code: string;
  /** `unknown` = 试遍了也没结论（票坏了/上游回了没见过的码）—— 不当判据。 */
  state: 'valid' | 'invalid' | 'unknown';
  /** 第一个验出结论的账号（空串 = 没结论）。 */
  by: string;
  note: string;
  /** `by` 那个号这次真领到几朵。 */
  gained?: number;
  /** 每个真发过请求的账号的结果 —— 收尾按账号记账要用。 */
  claims: VerifyClaim[];
}

/**
 * 验一条口令：按 `accounts` 的顺序**逐个号去领**（领就是验）。
 * 验出有效就继续把后面的号也领一遍（验证成功后全员依次领）；判无效（200108）就停；
 * 某个号给不出结论（没票/没见过的码）就顺延下一个号。
 * 注意：`maxSteps` / `gap` 必须给足：一条口令的链是「读余额 → 埋点 → 进房 → 领 → 回读余额」，
 * 掐在半路会让下一轮拿旧基准算差值，进账数字是废的（F-137 / F-145 的教训）。
 */
export async function verifyCode(
  base: TaskDeps,
  accounts: readonly string[],
  code: string,
): Promise<VerifyOutcome> {
  const baseStore = rawStoreOf(base.store);
  const order = accounts.length > 0 ? accounts : [''];
  const claims: VerifyClaim[] = [];
  let best: 'valid' | 'invalid' | 'unknown' = 'unknown';
  let by = '';
  let gained: number | undefined;
  let last = '';
  for (const id of order) {
    const deps = id === '' ? base : { ...base, store: accountStore(baseStore, id) };
    // 注意：`runLiveDraw` 是**一次一步**的状态机：单调用只发第一个请求（读余额），
    // 推完整条链要 `drain`。早先直接调一次 = 只发了读余额那一枪、什么结论都没有。
    // 注意：`fresh: true` 绕开「这号领过这批 ⇒ 不发请求」那条捷径 —— 验要的就是那一枪。
    // 注意：步数按「读余额 1 + 埋点 5 + 进房 1 + 口令 N + 复活花 1 + 回读余额 1」给足，
    // 掐在半路会让下一轮拿旧基准算差值（F-137 / F-145）。
    const r = await drain(
      async (d) => await runLiveDraw(d, { codes: [code], fresh: true }),
      deps,
      {
        // label 只用于**出错时**的兜底文案（`drain` 的长 note 会截短成一句）。
        // 不写口令名：调用方那一行已经写了「验证「X」」，再带一遍就成了
        // 「验证「X」：有效 —— 验「X」：…」。
        label: '验口令',
        // 注意：`more()` 必须看**这一步写进去的那个袋**（`deps.store`，不是外层 base 的袋）：
        // 两个袋不是同一个的时候，它读到的是旧状态（done）⇒ 立刻说"没得做了"，
        // 整条链只发第一枪，结论永远是「没结论」。
        more: () => {
          const s = loadDrawState(deps.store);
          return s !== null && s.step !== 'done';
        },
        gap: true,
      },
    );
    last = r.note;
    const { pool } = loadFreshPool(deps.store, Date.parse(deps.nowIso));
    const state = pool.codes.find((c) => c.value === code)?.state ?? 'unknown';
    // 该次真领到几朵：余额差是唯一可信的数（`flowerNum` 只是奖品面额，
    // 而且 200110/200112 那几支根本没有）。没走完就不给数，别拿半路的值充数。
    const st = loadDrawState(deps.store);
    const got =
      st !== null && st.step === 'done' && st.balanceBefore !== undefined && st.balanceAfter !== undefined
        ? st.balanceAfter - st.balanceBefore
        : undefined;
    claims.push({ account: id, state, gained: got });
    if (state === 'invalid') {
      // 口令不存在（200108）⇒ 再打别的号也是同一个结论。
      best = 'invalid';
      if (by === '') by = id;
      break;
    }
    if (state === 'valid' && best !== 'valid') {
      best = 'valid';
      by = id;
      gained = got;
    }
    // `unknown` ⇒ 这个号给不出结论，顺延下一个号重试。
  }
  return { code, state: best, by, note: last, gained, claims };
}

/** 一批口令逐个验。返回每条的结论（顺序与入参一致）。 */
export async function verifyCodes(
  base: TaskDeps,
  accounts: readonly string[],
  codes: readonly string[],
): Promise<VerifyOutcome[]> {
  const out: VerifyOutcome[] = [];
  for (const code of codes) out.push(await verifyCode(base, accounts, code));
  return out;
}
