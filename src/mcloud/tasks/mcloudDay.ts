// 会员日（`National_MCloudDay`）任务层：读状态、抽盲盒、把礼品那一格如实交出去。
//
// 协议层见 `../mcloudDay.ts`（形状来源与「零实拍」的说明都在那份文件头）。
//
// # 这一族只有一半能自动化
//
// ```text
// 读：activityInfo / gift/list / blindbox/lotteryInfo   ← 只读，已用真实票复验
// 写：blindbox/lottery                                  ← 抽盲盒，能自动
// 写：gift/verify → gift/receive                        ← 礼品，**卡在短信验证码**
// ```
//
// 礼品领取绕不开短信：`gift/verify` 回 `code:0` 之后页面必弹验证码窗，
// 而 `gift/receive` 的 `smsCode` 是必填（4/6 位数字）。那是 R2 说的
// 「必须由用户在产品路径完成」的一类 ⇒ 本任务**只做到 verify**，
// 拿到「有资格」就说清"去 App 里领"，不尝试代填。
//
// # 抽盲盒为什么不留状态
//
// `blindbox/lotteryInfo` 的 `lotteryCount` **本身就是余额**（抽一次服务端减一）。
// 所以"该抽几次"每趟现读现算即可 —— 不需要按天记"今天抽过没有"，
// 也就没有"状态和上游对不上"这一类问题。这是趣玩AI 那一族（要按天记上限）的反面。
//
// # 间隔
//
// 连抽之间给随机间隔（`MCLOUDDAY_DRAW_GAP_MS`）：真人不会一秒抽十次。
// 次数上限来自上游（`lotteryCount`），不自己另设一道闸。

import { callRawText } from '../client.ts';
import { loadSession } from '../../store/types.ts';
import {
  MCLOUDDAY_KW,
  activityInfoRequest,
  blindboxInfoRequest,
  blindboxLotteryRequest,
  giftListRequest,
  giftVerifyRequest,
  mcloudDayJournalingKeywords,
  mcloudDayJournalingRequest,
  parseActivityInfo,
  parseBlindboxDraw,
  parseBlindboxInfo,
  parseGiftList,
} from '../mcloudDay.ts';
import type { MCloudDaySession } from '../mcloudDay.ts';
import { waitMs } from './base.ts';
import type { TaskDeps, TaskOutcome } from './base.ts';

/** 连抽之间的随机间隔（毫秒）。人手节奏，不是机器节奏。 */
export const MCLOUDDAY_DRAW_GAP_MS: readonly [number, number] = [2000, 4000];

export function mcloudDayDrawGapMs(rand: () => number = Math.random): number {
  const [lo, hi] = MCLOUDDAY_DRAW_GAP_MS;
  return lo + Math.floor(rand() * (hi - lo + 1));
}

/** 一趟最多抽几次 —— 保险丝。真正的判据是 `lotteryCount`。 */
export const MCLOUDDAY_MAX_DRAWS = 10;

function sessionOf(deps: TaskDeps): MCloudDaySession | undefined {
  const sess = loadSession(deps.store);
  if (sess === null) return undefined;
  const jwt = sess.jwt ?? '';
  if (jwt === '') return undefined;
  const deviceId = deps.store.getState('mcloud.smid.deviceId') ?? '';
  return {
    jwt,
    userAgent: sess.userAgent,
    deviceId: deviceId === '' ? undefined : deviceId,
  };
}

/** 埋点：发一组关键字。失败一律吞掉 —— 埋点不该让任务停下来。 */
async function journaling(
  deps: TaskDeps,
  s: MCloudDaySession,
  suffix: string,
): Promise<void> {
  for (const kw of mcloudDayJournalingKeywords(suffix)) {
    await callRawText(deps.transport, mcloudDayJournalingRequest(s, kw, deps.baseUrl));
  }
}

export async function runMCloudDay(deps: TaskDeps): Promise<TaskOutcome> {
  const s = sessionOf(deps);
  if (s === undefined) {
    // 没有票：这一族做不了，但也不是"失败"—— 会话过期是上游决定的
    return { ok: false, note: '还没有可用的 H5 票（先去换票或重新登录）' };
  }

  // ① 开放状态。读不到就如实说，不猜「没开」。
  const infoRes = await callRawText(deps.transport, activityInfoRequest(s, deps.baseUrl));
  if (!infoRes.ok) return { ok: false, note: `会员日状态没读到：${infoRes.error ?? '未知失败'}` };
  const info = parseActivityInfo(infoRes.text);
  if (info === null) return { ok: false, note: '会员日状态回执解析不了（没有 result）' };

  // ② 礼品列表 + 盲盒状态。两个都读，好拼一句完整读数。
  const giftRes = await callRawText(deps.transport, giftListRequest(s, deps.baseUrl));
  const prizes = giftRes.ok ? (parseGiftList(giftRes.text) ?? []) : [];
  const boxRes = await callRawText(deps.transport, blindboxInfoRequest(s, deps.baseUrl));
  const box = boxRes.ok ? parseBlindboxInfo(boxRes.text) : null;

  const parts: string[] = [];
  parts.push(
    `主活动${info.online ? '开' : '关'}、额外礼包${info.extGiftOnline ? '开' : '关'}、盲盒${
      info.blindboxOnline ? '开' : '关'
    }`,
  );
  if (!info.isMember) parts.push('这个号不是会员');

  // ③ 礼品：只挑「有货 + 没领过」的。领不了（要短信），所以只报数。
  const claimable = prizes.filter((p) => p.hasStock && !p.receiveFlag);
  if (prizes.length > 0) {
    // 一句话说清"有没有可领的"，别把「0/24 件可领」和「没有可领的」各写一遍 ——
    // 那是同一件事说两次（日志只留结论的口径）。
    parts.push(claimable.length > 0 ? `礼品 ${claimable.length} 件可领` : '礼品没货或都领过了');
  }

  // ④ 盲盒：`lotteryCount` 是余额，现读现抽。
  let drawn = 0;
  const won: string[] = [];
  if (box !== null) {
    if (box.lotteryCount > 0) {
      await journaling(deps, s, MCLOUDDAY_KW.lotteryClick);
      const times = Math.min(box.lotteryCount, MCLOUDDAY_MAX_DRAWS);
      for (let i = 0; i < times; i += 1) {
        if (i > 0) {
          // 连抽之间等一会儿：照人手节奏（见文件头）。
          await waitMs(deps, mcloudDayDrawGapMs());
          await journaling(deps, s, MCLOUDDAY_KW.lotteryAgain);
        }
        const r = await callRawText(
          deps.transport,
          blindboxLotteryRequest(s, deps.baseUrl),
        );
        if (!r.ok) {
          parts.push(`盲盒第 ${i + 1} 抽没发出去：${r.error ?? '未知失败'}`);
          break;
        }
        const d = parseBlindboxDraw(r.text);
        drawn += 1;
        if (d.win === true) won.push(d.prizeName === '' ? '（没给名字）' : d.prizeName);
        // 回执里没有 isWin 也要记账 —— 次数已经花掉了
        if (d.win === null) {
          parts.push(`盲盒第 ${i + 1} 抽的回执没有 isWin，判不出中没中`);
        }
      }
      if (drawn > 0) {
        parts.push(won.length > 0 ? `盲盒抽 ${drawn} 次，中：${won.join('、')}` : `盲盒抽 ${drawn} 次，没中`);
      }
    } else if (info.blindboxOnline) {
      parts.push('盲盒没有可抽次数');
    }
  }

  // ⑤ 礼品那一格：有资格就交给用户（要短信验证码）。
  //
  // 只对**第一件**可领的做 verify —— 多发没有意义（都是同一道短信闸），
  // 而且 verify 本身是写口（会占住那一件的领取资格）。
  if (info.extGiftOnline && claimable.length > 0) {
    const first = claimable[0];
    if (first !== undefined) {
      await journaling(deps, s, MCLOUDDAY_KW.giftClick);
      await journaling(deps, s, MCLOUDDAY_KW.giftPrize);
      await journaling(deps, s, MCLOUDDAY_KW.giftPrizeOf(first.prizeId));
      const v = await callRawText(
        deps.transport,
        giftVerifyRequest(s, first.prizeId, deps.baseUrl),
      );
      if (v.ok && /"code"\s*:\s*0/.test(v.text)) {
        parts.push(`「${first.prizeName}」有资格 —— 要去 App 里领（要短信验证码，插件不代填）`);
      } else if (v.ok) {
        // 非 0 码：把上游原话带上，别自己解释成"没资格"
        const m = /"msg"\s*:\s*"([^"]*)"/.exec(v.text);
        parts.push(`「${first.prizeName}」校验没通过${m === null ? '' : `：${m[1]}`}`);
      }
    }
  }

  const note = parts.join('；');
  // 一件写动作都没发 ⇒ `idle`：调用方据此不把它记成一趟"跑过了"。
  const didWrite = drawn > 0;
  return { ok: true, note, idle: !didWrite };
}
