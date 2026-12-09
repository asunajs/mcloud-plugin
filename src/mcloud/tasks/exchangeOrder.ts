// 兑换下单 —— **写**，而且是该协议族里唯一不可逆的一步（真扣 AI 豆）。
//
// # 枪序照 mcloud 逐条搬
//
// ```text
// 1 GET exchangeList 清单：limit 与三个余量、价格（只读）
// 2 GET infoV3 余额（判"够不够"，也是成交后的**对照基准**）
// 2.5 ← 换 deviceId 注意：**在等待之前**取好（拿不到 id 时先白等再白打两枪）
// 3 POST visitlog ×2 预热：`…_to_exchange` → 等 500ms → `…_exchange_times`
// 4 POST getSlide 取滑块题面 + 本地算 offset
// 5 POST exchangeV3 下单（`514` 之后重取一题再来一枪，上限 `SLIDER_ROUNDS` 轮）
// 6 GET infoV3 复查余额差
// ```
//
// # 三条不许"同时改"的地方
//
// ① **算不出滑块就不发**。
//
// 注意：理由要**说准**：mcloud 那里写的是"拿 `0` 或上一次的答案去凑，是拿真豆去赌"，
// 这个说法插件按照抄过，但它**不对** —— offset 错了那一枪回 `514`，**根本不成交**，
// 也就**不扣豆**。所以代价不是豆，而是白耗一次题面（滑块接口计失败次数）。
//
// 真正的理由是**它不可能成功**：一枪确定失败的请求，发出去只是浪费。
// 而"扣豆"是**成交的标志**（扣了 = 拿到奖品了），是目标，不是损失 ——
// 把扣豆讲成损失，等于把成交讲成亏。这一点早期想反了。
// ② **判成功要看余额差**，不是看响应里那句话：该协议族没有幂等键，`oid` 由服务端生成，
// 所以"发出去就不收回来"—— 只有余额真的少了才算成交。
// ③ 两处逐接口的入参差异，**不是**一刀切：取滑块那条用 `application/x-www-form-urlencoded`，
// 下单那条**有** `isdeviceid: true`，而取滑块那条**没有**。
//
// 总方针：**优先发出去，所以干脆不判**
//
// 这是**方向**：既然本地判据永远不该挡住发送，那它就不该存在 ——
// **不挡路的判据是装饰**（算了不用，看的人还以为它在起作用）。
// 所以这一层里没有"能不能兑"的判定：
//
// · 清单那一步只做**选择**（按名字或 prizeId 找出目标那一件），不做判断；
// · 余额那一读**留着**，但它的身份是**成交复查的基准**（第 ⑥ 步拿它算差值），
// 不是"够不够"的判据 —— 原先那半段是死代码，删掉了。
//
// 理由：放不放行由**上游**说了算。不发 = 少一次机会；发了被拒 = 一次失败响应
// （失败不扣豆，扣豆只发生在成交那一刻）。
//
// 但**滑块**不属于这一类：算错了发出去是**无效的**，所以不发
//
// 这一条插件一度也按"倾向于发"改了（解不出来就用 `puzzleOffset: null` 发出去），
// 方向是错的：offset 错了，那一枪**不可能成功** —— 它只会回 `514`，
// 而且**白白消耗一次题面**（滑块接口计失败次数）。"发出去"在这里换不到任何机会，
// 只多一次确定的失败。所以滑块的处置仍然是**算不出就不发**。
//
// 判断标准是这一句：**发出去有没有可能成功？**
// 可能 ⇒ 倾向于发；不可能 ⇒ 不发（那不是"少一次机会"，是"多一次白打"）。
//
// # 为什么是"一次调用一个请求"的状态机
//
// 面板的执行预算默认 2000ms，而该链路有 7 枪 + 一次 500ms 等待 ⇒ 必须能被打断、
// 下次接着走。状态落在 SQLite 里，`step` 就是游标。


import {
  FIRE_LEAD_MS,
  NO_WAIT,
  hourKey,
  planFireWait,
  planWindowWait,
} from '../exchangeTiming.ts';
import type { Wait } from '../exchangeTiming.ts';
import type { Store } from '../../store/types.ts';
import { depsNowMs, hostBase, waitMs } from './base.ts';
import { callRawText } from '../client.ts';
import { REFERER_SIGN_IN, SHOW_LOADING, buildH5Request, MCLOUD_HOST } from '../h5.ts';
import { sessionHeaders } from './base.ts';
import { calcPuzzleOffset, usable } from '../slide.ts';
import { loadSession, SESSION_KEY } from '../../store/types.ts';
import { parseExchangeList } from './exchangeList.ts';
import type { ExchangePrize } from './exchangeList.ts';
import type { TaskDeps, TaskOutcome } from './base.ts';

export const STATE_STEP = 'mcloud.exchange.order.step';
export const STATE_PLAN = 'mcloud.exchange.order.plan';
export const STATE_BASE = 'mcloud.exchange.order.baseline';
export const STATE_ROUND = 'mcloud.exchange.order.round';
/**
 * 这一单的**结论**（成交 / 没成交 / 中止的那句话）。
 * 走完之后再被触发时靠它回答"到底成没成"—— 见 `runOrderStep` 的 `done` 分支。
 */
export const STATE_RESULT = 'mcloud.exchange.order.result';

/** mcloud 的 `SLIDER_ROUNDS`：只有 `514`（滑块算错）可以再来一轮，**上限 2 轮**。 */
export const SLIDER_ROUNDS = 2;
export const EXCHANGE_CLIENT_VERSION = '12.6.0';
/** 注意：取滑块那条的 content-type 是 **form**（不是 JSON）—— 逐接口的，不是一刀切。 */
export const SLIDE_FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded;charset=UTF-8';
export const VISIT_LOG_KEYWORD_EXCHANGE = 'newsignin_index_to_exchange';
export const VISIT_LOG_KEYWORD_EXCHANGE_TIMES = 'newsignin_index_exchange_times';
export const VISIT_LOG_MARKET_NAME = 'sign_in_3';
/** 滑块算错的那个业务码。**只有它**能触发重取一题。 */
export const CODE_SLIDER_WRONG = 514;
/** 预热那一枪与下一枪之间的等待（TS 的常量，照搬）。 */
export const PREHEAT_DELAY_MS = 500;

export type Step = 'list' | 'balance' | 'warm-1' | 'warm-2' | 'slide' | 'order' | 'verify' | 'done';

interface Plan {
  prizeId: number;
  prizeName: string;
  price?: number | undefined;
  query: string;
}

/** 取数字（`undefined` 就 `undefined`，**不编**）。 */
function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

interface OrderState {
  step: Step;
  round: number;
  plan?: Plan;
  /** 此前算出来的 offset（**只在同一次尝试里用**，不许跨授权重放）。 */
  offset?: number | undefined;
}

/**
 * 从原始响应文本里取 `result`（取不到就给整个对象）。
 * 注意：不用 `envelope.ts` 的 `resultObject`：那个要的是已经解析好的 `SignInEnvelope`，
 * 而该协议族要边解边看（解析失败也要能报出原文）。
 */
/**
 * 构造一枪**带签名**的请求。
 * 注意： 这一层不能省，也不能手搓：实际环境上不给签名时 `getSlide` 回
 * `{"code":501,"msg":"参数校验异常"}` —— 而那句话**不提示是签名的问题**，
 * 看起来像"参数传错了"，很容易往错的方向查（早期实现曾因此出错，绕过了
 * `buildH5Request` 自己拼 URL 与头）。
 * `saltKey = 1`、`marketName = sign_in_3`：与已经成功执行的 `exchangeList` 同一族
 * （mcloud 那边这两枪也都是 `h5(...)`）。
 */
function signedReq(
  deps: TaskDeps,
  spec: { url: string; method: 'GET' | 'POST'; body?: string | undefined; contentType?: string | undefined; isDeviceId?: boolean | undefined },
): ReturnType<typeof buildH5Request> {
  const session = loadSession(deps.store);
  return buildH5Request({
    url: spec.url,
    method: spec.method,
    body: spec.body,
    contentType: spec.contentType,
    referer: REFERER_SIGN_IN,
    showLoading: SHOW_LOADING,
    // 注意：`isDeviceId` 是**逐接口**的：下单那条要，取滑块那条**不要**（照实拍）
    isDeviceId: spec.isDeviceId ?? false,
    saltKey: 1,
    marketName: 'sign_in_3',
    session: session ? sessionHeaders(session) : {},
  });
}

function digResult(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    const r = v.result;
    return r && typeof r === 'object' ? (r as Record<string, unknown>) : v;
  } catch {
    return {};
  }
}

function loadState(deps: TaskDeps): OrderState | null {
  const raw = deps.store.getState(STATE_STEP);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as OrderState;
    return typeof v.step === 'string' ? v : null;
  } catch {
    return null;
  }
}

function saveState(deps: TaskDeps, st: OrderState): void {
  deps.store.setState(STATE_STEP, JSON.stringify(st), deps.nowIso);
}

/** 发单前那一次等待等了多久（毫秒）—— 给界面看"它真的压到整点了吗"。 */
export const STATE_LAST_WAIT = 'mcloud.exchange.order.last_wait';

/** 提前量（毫秒）。设置里可调 —— 网络慢的人该调大。 */
export const STATE_LEAD_MS = 'mcloud.exchange.order.lead_ms';

/**
 * **已经在这一小时发过单了**（值是那一小时的 `hourKey`）。
 * # 这道闸为什么必须有
 * 链上有一段自旋等待（预热 500ms、压整点十几秒）。自旋期间**排在后面的
 * 触发会积压**，等本次运行跑完之后立刻依次执行 —— 而那时它们看到的
 * 时间已经过了整点，`planFireWait` 会判定"不用等，现在就发"
 * ⇒ **每一枪都真的发出去**。
 * 下单是**不可逆消耗**：该协议族没有幂等键，发出去就扣真 AI豆。
 * 所以"多发的每一枪"都是真金白银 —— 这道闸不是优化，是必需品。
 * 注意：它记的是"**发过**"，不是"成功过"：第一次因为网络抖动失败了，
 * 这一小时也不再来第二枪。代价是"少一次机会"，而另一边是"多花一次钱"
 * —— 这个不对称是刻意的。
 */
export const STATE_ORDERED_HOUR = 'mcloud.exchange.order.ordered_hour';

/**
 * 提前量（毫秒），从设置里读。**导出**是为了让界面显示同一个值 ——
 * 界面显示 10 而链上用 50 是那种最难查的不一致。
 */
export function exchangeLeadMs(store: Pick<Store, 'getState'>): number {
  const raw = store.getState(STATE_LEAD_MS);
  const n = raw === undefined || raw === null || raw === '' ? Number.NaN : Number(raw);
  // 夹在 0 ~ 2000ms：负数是"整点后发"（那是另一个意思），
  // 而超过 2 秒就不是"传输补偿"了，是"提前跑"
  return Number.isFinite(n) ? Math.min(2000, Math.max(0, n)) : FIRE_LEAD_MS;
}

/**
 * 等到某个时刻，返回**实际等了多久**（毫秒）。
 *
 * # 必须是真 sleep，不能自旋
 *
 * 这里原来每 2ms 空转一次（理由是「沙箱里没有 setTimeout」，那是 llrt 的约束）。
 * 而上限是 `MAX_WAIT_MS` = **61 分钟** —— 也就是说兑换任务在等整点时，会把
 * 事件循环占满将近一小时：日志 flush 停摆、`/readiness` 之类全哑，界面看起来
 * 就是整个插件死了。node/bun 都有计时器，没有理由自旋。
 *
 * 上限仍然要有：`deps.nowMs` 是可注入的，测试里常是常量 —— 钟不走就永远等不到。
 * 上限用**墙钟**算，并且每次睡眠不超过 200ms，这样既省 CPU 又能及时看到钟在走。
 */
async function spinUntil(targetMs: number, deps: TaskDeps): Promise<number> {
  const nowFn = () => depsNowMs(deps);
  const started = nowFn();
  const hardDeadline = started + MAX_WAIT_MS;
  let frozen = 0;
  let last = started;
  while (true) {
    const now = nowFn();
    if (now >= targetMs) return Math.max(0, now - started);
    // 注入了 `nowMs` ⇒ 时钟由调用方控制（假钟）：只能靠 `spin` 推，睡觉没用。
    if (deps.nowMs !== undefined) {
      deps.spin?.();
      const after = nowFn();
      if (after === last) {
        frozen += 1;
        if (frozen > 5) return Math.max(0, after - started);
      } else {
        frozen = 0;
        last = after;
      }
      continue;
    }
    // 钟不走（真时钟卡住 / 目标算错）⇒ 放弃，别把这一趟挂死。
    if (now === last) {
      frozen += 1;
      if (frozen > 5) return Math.max(0, now - started);
    } else {
      frozen = 0;
      last = now;
    }
    // 兜底：等过头了（目标算错 / 时钟卡住）就放弃，不把这一趟占死
    if (now - started > MAX_WAIT_MS || now >= hardDeadline) {
      return Math.max(0, now - started);
    }
    // 一次最多睡 200ms：既不会把事件循环占住，也能及时响应时钟推进
    // （注入的假时钟要靠调用方推进，睡太久会让它多等很多轮）。
    // 走 `waitMs`：它已经处理了「真时钟睡 / 假时钟推进」两种情形，
    // 也把引擎计时器隔在领域层之外（R3：面板引擎里没有它）。
    await waitMs(deps, Math.min(200, Math.max(1, targetMs - now)));
  }
}

/**
 * 一次自旋等待的**上限**：一小时零一分钟。
 * 比"等下一个整点"最长的情形（59:40 之前进来要等约 59 分钟）再宽一点。
 * 它存在的意义是兜底，不是常态。
 */
export const MAX_WAIT_MS = 61 * 60_000;

/**
 * 超过这么久就不自旋，**交给下一次触发**——这是**缺省**等待预算。
 * # 这一条是设计，不只是护栏
 * 粗粒度等待是**调度器**的活，细粒度才是自旋的活 —— 自旋是为了把最后一枪
 * 压到 10ms，不是为了坐等几十分钟。缺省 30 秒管的是**交互调用**（路由/干跑）：
 * 窗口是 20 秒宽（59:40 → 整点），加上预热与取题，最多也就二十几秒。
 * 注意：定时那一趟**不走这个数**：任务挂的是「整点并集 cron + lead_ms 提前醒」，
 * 面板每个槽只发一拍（`next_fire − lead`，整点没有第二拍），入口把整趟预算
 * （`BUDGET_MS − 10s`）经 `deps.waitBudgetMs` 传进来，链内自旋到窗口/到整点。
 * 2026-11-17 之前链内恒用 30 秒判 ⇒ 定时触发的缺口（lead − 20s，最小 40s）
 * 永远超限 ⇒ 每次都停在 `warm-1`「交给下一次触发」—— 而下一次触发是下一个
 * 计划整点，照样停 ⇒ 定时兑换一单都发不出去（findings F-145）。
 * 注意：它也让测试**不会挂**：在任意时刻跑的测试离窗口多半超过 30 秒，
 * 于是链立刻返回而不是自旋到下一个整点。（早期实现没有这条，
 * `npm test` 直接挂住 —— 因为 `Date.now()` 是真时钟。）
 */
export const MAX_SPIN_MS = 30_000;

// 多账号：状态快照 / 恢复
//
// # 为什么需要它
//
// 整条链的状态是**一整块** blob（`STATE_STEP` 里那个 JSON）。多账号要
// **两阶段**跑：先把每个账号都推到"取完题、只差下单"，再等到整点依次发单。
// 而两阶段之间必须把每个账号的状态**分别存下来** —— 否则第二个账号的
// `startOrder` 会把第一个账号的进度覆盖掉。
//
// 比"给每个状态键加账号后缀"简单得多，而且不用改链上的任何一行。

/** 一条链的状态快照。**只含链自己那两块**（计划与基准是别的键）。 */
export interface OrderSnapshot {
  step: string | null;
  base: string | null;
}

export function snapshotOrder(store: Pick<Store, 'getState'>): OrderSnapshot {
  return {
    step: store.getState(STATE_STEP),
    base: store.getState(STATE_BASE),
  };
}

export function restoreOrder(store: Store, snap: OrderSnapshot, nowIso: string): void {
  if (snap.step === null) store.setState(STATE_STEP, '', nowIso);
  else store.setState(STATE_STEP, snap.step, nowIso);
  if (snap.base === null) store.setState(STATE_BASE, '', nowIso);
  else store.setState(STATE_BASE, snap.base, nowIso);
}

/** 链现在走到哪一步了（没在跑就 `null`）。多账号驱动靠它决定"该不该停"。 */
export function currentStep(store: Pick<Store, 'getState'>): Step | null {
  const raw = store.getState(STATE_STEP);
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    const v = JSON.parse(raw) as { step?: unknown };
    return typeof v.step === 'string' ? (v.step as Step) : null;
  } catch {
    return null;
  }
}

export function clearOrder(deps: TaskDeps): void {
  deps.store.setState(STATE_STEP, '', deps.nowIso);
  deps.store.setState(STATE_PLAN, '', deps.nowIso);
  deps.store.setState(STATE_BASE, '', deps.nowIso);
  deps.store.setState(STATE_ROUND, '', deps.nowIso);
  deps.store.setState(STATE_RESULT, '', deps.nowIso);
}

/** 起一单：只写计划，**一个请求都不发**。 */
export function startOrder(deps: TaskDeps, query: string): TaskOutcome {
  if (query.trim() === '') {
    return { ok: false, note: '兑换要指定奖品（名字或 prizeId）—— 没有它无从下手' };
  }
  saveState(deps, { step: 'list', round: 0 });
  deps.store.setState(STATE_PLAN, query.trim(), deps.nowIso);
  // 新一单从这里开始 ⇒ 上一单的结论必须清掉，否则跑完后被触发时会读到
  // 上一单的「✅ 成交」—— 那是**别人的**结果。
  deps.store.setState(STATE_RESULT, '', deps.nowIso);
  return { ok: true, note: `开始兑换「${query.trim()}」` };
}

/** 从清单里按**名字精确**或 `prizeId` 找出目标。 */
export function pickPrize(prizes: readonly ExchangePrize[], query: string): ExchangePrize | undefined {
  const q = query.trim();
  if (/^\d+$/.test(q)) return prizes.find((p) => String(p.prizeId) === q);
  // 注意：精确匹配，不做子串 —— 子串会让"钻石会员季卡"命中"钻石会员月卡"
  return prizes.find((p) => p.name === q);
}

/**
 * 每一步在日志/界面里的**动作名**（不带步骤编号，也不解释"为什么这一步存在"）。
 * 日志要读得像"谁做了什么"，不是"状态机走到第几格"；想了解枪序看文件头。
 */
export const STEP_TEXT: Record<Step, string> = {
  list: '读奖品清单',
  balance: '读账户余额',
  'warm-1': '预热',
  'warm-2': '预热（第二次）',
  slide: '取滑块并识别',
  order: '提交兑换',
  verify: '核对扣豆',
  done: '完成',
};

/** 推进一步。**一次调用只发一个请求**（`warm-1` → `warm-2` 之间还夹一次 500ms 等待）。 */
export async function runOrderStep(deps: TaskDeps): Promise<TaskOutcome> {
  const st = loadState(deps);
  if (!st) return { ok: true, idle: true, note: '没有在排队的兑换（先用 startOrder 起一单）' };
  const query = deps.store.getState(STATE_PLAN) ?? '';
  const step = st.step;
  const label = STEP_TEXT[step];

  const done = (note: string, ok = true): TaskOutcome => {
    saveState(deps, { ...st, step: 'done' });
    deps.store.setState(STATE_RESULT, note, deps.nowIso);
    return { ok, note };
  };

  if (step === 'done') {
    // 走完之后再被触发是常态（前端会多推一步确认），**不能**拿这句话当结论 ——
    // 结论在成交/失败那一步就已经产生了，存进 `STATE_RESULT` 带出来。
    // 只回「已经走完了」的话，界面拿到的最后一句就成了它，真正的
    // 「✅ 成交（扣了 1800 豆）」反而被覆盖掉。
    const said = deps.store.getState(STATE_RESULT) ?? '';
    return { ok: true, idle: true, note: said === '' ? '这一单已经走完了（要再来一单得重新起）' : said };
  }

  // ① 清单：读 + 判"该不该发"
  if (step === 'list') {
    const res = await callRawText(
      deps.transport,
      signedReq(deps, {
        url: `${hostBase(deps, MCLOUD_HOST)}/ycloud/signin/page/exchangeList?client=app&clientVersion=${encodeURIComponent(EXCHANGE_CLIENT_VERSION)}`,
        method: 'GET',
      }),
    );
    if (!res.ok) return { ok: false, note: `${label}：${res.error ?? '未知失败'}` };
    // 注意：复用 `exchangeList.ts` 的 `parseExchangeList` —— **不要**在这里自己walk一遍：
    // 早期实现按此分组，结果对着实际环境清单说"清单里没有这件奖品"，
    // 而清单里明明有（字段名与分组形状都与插件猜的不一样）。
    // 已经有一份**实际环境验过**的解析，就没有理由再写第二份 —— 两份迟早分叉。
    const { prizes } = parseExchangeList(digResult(res.text));
    const p = pickPrize(prizes, query);
    if (!p) return done(`${label}：清单里没有「${query}」—— 这一单不做（名字要**精确**匹配）`, false);
    // 严格判据：**只有 `ok` 才往下走**。
    //
    // 注意：插件一度把这里放宽成"只在明确否定时才拦"，理由是当时看到
    // "同一份数据在汇总里是 51/51 可兑，单独判这一件却是判不了"这个矛盾。
    // **那个矛盾是 bug，不是数据的问题**：插件第 ① 步当时从**原始对象**上读
    // `limit`（没有走 `parsePrize`）⇒ `limit === undefined` ⇒ `unknown`。
    // 换成 `parseExchangeList` 之后验证：51/51 全是 `limit: 0` ⇒ 全部 `ok`。
    //
    // 所以闸门收回严格：判不了就不发 —— 与"滑块算不出就不发"同一个方向。
    // 放宽它等于把"不确定"当成"可以花豆"。
    // 注意：这里**不做判定**（见文件头）：只把目标挑出来就往下走。
    // 本地算"能不能兑"没有意义 —— 它永远不该挡住发送，而挡不住的判据只会误导人。
    // 注意：取不到**数字** prizeId 就拒绝 —— 兜成 -1 会真把 `prizeId:-1` 发出去
    const prizeId = num(p.prizeId);
    if (prizeId === undefined) {
      return done(`${label}：清单里那条没有可用的 prizeId ⇒ 这一单不做（不许编一个数字发出去）`, false);
    }
    const plan: Plan = { prizeId, prizeName: String(p.name ?? ''), price: num(p.price), query };
    saveState(deps, { ...st, step: 'balance', plan });
    return { ok: true, note: `${label}：读到「${p.name}」（prizeId=${p.prizeId}）${p.price === undefined ? '' : `，${p.price} 豆`}` };
  }

  // ② 余额
  if (step === 'balance') {
    const res = await callRawText(
      deps.transport,
      signedReq(deps, { url: `${hostBase(deps, MCLOUD_HOST)}/ycloud/signin/page/infoV3?client=app`, method: 'GET' }),
    );
    if (!res.ok) return { ok: false, note: `${label}：${res.error ?? '未知失败'}` };
    let balance: number | undefined;
    try {
      const env = digResult(res.text);
      // 注意：余额字段是 **`total`**（验证：infoV3 的 result 里没有 `point`/`balance`）
      const v = env.total ?? env.point ?? env.balance;
      if (typeof v === 'number') balance = v;
      else if (typeof v === 'string' && /^\d+$/.test(v)) balance = Number(v);
    } catch {
      /* 余额读不出来不算致命：后面靠成交后的差值判，这里只做"够不够"的前置 */
    }
    // 注意：这一读**不是判据**，是**基准**：第 ⑥ 步要拿它算成交前后的差值
    // （成交判据是余额差 —— 上游没有幂等，"那句话"不算数）。
    // 原先这里还有一段"余额 < 价格就不做"，删掉：既不挡路，留着就是死代码。
    if (balance !== undefined) deps.store.setState(STATE_BASE, String(balance), deps.nowIso);
    saveState(deps, { ...st, step: 'warm-1' });
    return { ok: true, note: `${label}：${balance === undefined ? '没读到（照样往下走，它不是判据）' : `余额 ${balance} 豆`}` };
  }

  // ③ 预热两枪（中间夹 500ms，顺序是契约）
  if (step === 'warm-1' || step === 'warm-2') {
    // 预热之前：**先等到窗口打开**（hh:59:40）──────────────────────
    // 顺序是契约：`等到 59:40 → 预热 → 取题解算 → 等到整点−10ms → 下单`。
    // 提前预热的话服务端那边还没到活动时间，两枪都白打。
    // 手动档（`deps.immediate`）**不看窗口**：点是"现在就发"，不是"排到整点"。
    // 窗口是抢兑那一枪的时序约束，手动点击本来就不在整点上；套上去只会让
    // 点击之后停在「还没到窗口」并零请求退出。
    if (step === 'warm-1' && !deps.immediate) {
      const w = planWindowWait(depsNowMs(deps));
      if (w.needed) {
        // 还远 ⇒ **不自旋**，交给下一次触发（粗粒度等待是调度器的活）
        // 注意：预算是**调用方给的**（`deps.waitBudgetMs`）：定时那一趟（一小时一拍 +
        // 提前醒，整点没有第二拍）入口已把整趟预算传进来 ⇒ 链内自旋到窗口；
        // 交互调用（路由/干跑）不给预算 ⇒ 仍用 30 秒，不占着调用线程干等。
        if (w.ms > (deps.waitBudgetMs ?? MAX_SPIN_MS)) {
          return {
            ok: true,
            idle: true,
            note: `${label}：还没到窗口（还差 ${Math.round(w.ms / 1000)}s）—— 本次零请求，交给下一次触发`,
          };
        }
        const waited = await spinUntil(w.untilMs, deps);
        deps.store.setState(STATE_LAST_WAIT, String(Math.round(waited)), deps.nowIso);
      }
    }
    // 两枪之间**真等 500ms**
    // 老版本这一步靠"面板的下一次触发"来承担那 500ms，也就是把节拍交给了
    // 调度器（秒级）。现在链在一次触发里跑完，这 500ms 得自己等 ——
    // 它是契约的一部分（`task.ts:86-88`：两枪的顺序与间隔）。
    if (step === 'warm-2') await spinUntil(depsNowMs(deps) + PREHEAT_DELAY_MS, deps);
    const keyword = step === 'warm-1' ? VISIT_LOG_KEYWORD_EXCHANGE : VISIT_LOG_KEYWORD_EXCHANGE_TIMES;
    const res = await callRawText(
      deps.transport,
      signedReq(deps, {
        url: `${hostBase(deps, MCLOUD_HOST)}/ycloud/visitlog/journaling?module=uservisit&optkeyword=${encodeURIComponent(keyword)}&sourceid=1002&marketName=${encodeURIComponent(VISIT_LOG_MARKET_NAME)}`,
        method: 'POST',
        body: '',
      }),
    );
    // 注意：它只是埋点：**失败不挡路**（不该因为一次埋点失败就放弃这趟）
    const warn = res.ok ? '' : `（埋点失败但不挡路：${res.error ?? '未知'}）`;
    if (step === 'warm-1') {
      saveState(deps, { ...st, step: 'warm-2' });
      return { ok: true, note: `${label}：${keyword}${warn}` };
    }
    saveState(deps, { ...st, step: 'slide' });
    return { ok: true, note: `${label}：${keyword}${warn}` };
  }

  // ④ 取题面 + 本地解 ⇒ **解不出就不发**
  if (step === 'slide') {
    const res = await callRawText(
      deps.transport,
      signedReq(deps, {
        url: `${hostBase(deps, MCLOUD_HOST)}/ycloud/auth-service/slide/getSlide`,
        method: 'POST',
        // 注意：这一条用 **form** content-type（不是 JSON）—— 逐接口的，不是一刀切
        contentType: SLIDE_FORM_CONTENT_TYPE,
        body: '{}',
        isDeviceId: false,
      }),
    );
    if (!res.ok) return { ok: false, note: `${label}：${res.error ?? '未知失败'}` };
    let puzzle: string | undefined;
    let picture: string | undefined;
    try {
      const env = digResult(res.text);
      const pz = env.puzzleImg ?? env.puzzle ?? env.puzzleImage;
      const bg = env.pictureImg ?? env.picture ?? env.backgroundImg;
      if (typeof pz === 'string') puzzle = pz;
      if (typeof bg === 'string') picture = bg;
    } catch (e) {
      return { ok: false, note: `${label}：题面解析不了（${e instanceof Error ? e.message : String(e)}）` };
    }
    if (!puzzle || !picture) {
      return { ok: false, note: `${label}：题面上没有两张图（回 ${res.text.slice(0, 120)}）` };
    }
    // 注意：**算不出就不发** —— 这一枪发出去是**无效的**（见文件头）：offset 错了必然回
    // `514`、**不成交、也不扣豆**；代价是白耗一次题面。
    // （"扣豆"是成交的标志 —— 扣了就是拿到奖品了，那是目标，不是损失。）
    let solution;
    try {
      solution = calcPuzzleOffset(puzzle, picture);
    } catch (e) {
      return done(
        `${label}：图解码失败（${e instanceof Error ? e.message : String(e)}）⇒ 不下单` +
          '（偏移量错了这次不可能成功，只会白耗一次题面）',
        false,
      );
    }
    if (!usable(solution)) {
      return done(
        `${label}：算不出可用的 offset（解出 ${solution.offsetX}，置信度 ${solution.confidence.toFixed(2)}）` +
          '⇒ 不下单 —— 这次发出去是无效的，不是"少一次机会"而是"多一次白打"',
        false,
      );
    }
    saveState(deps, { ...st, step: 'order', offset: solution.offsetX });
    return { ok: true, note: `${label}：offset=${solution.offsetX}（置信度 ${solution.confidence.toFixed(2)}）` };
  }

  // ⑤ 下单
  if (step === 'order') {
    // 压着整点：等到 `整点 − 提前量`（默认 10ms）─────────────────────
    // 那 10ms 是**本地到云端的传输耗时补偿** —— 提前 10ms 发出，
    // 让请求**正好在整点抵达云端**。它不是"抢跑"。
    // 手动档**不等整点**：那一枪就是现在发。整点对齐只对抢兑有意义。
    const f: Wait = deps.immediate ? NO_WAIT : planFireWait(depsNowMs(deps), exchangeLeadMs(deps.store));
    if (f.needed) {
      // 到这一步还远 ⇒ 状态不对（前面的预热/取题该在窗口内完成），或者上一趟
      // 停在 `order`、这次触发来得太早。**不自旋过远**：占一条线程干等没意义。
      // 注意：预算同样是**调用方给的**（定时那一趟给整趟预算）—— 恢复到 `order` 的
      // 定时趟要能自旋到「整点 − 提前量」把那一枪发出去。
      if (f.ms > (deps.waitBudgetMs ?? MAX_SPIN_MS)) {
        return done(
          `${label}：离整点还有 ${Math.round(f.ms / 1000)}s —— 这一单的计划过期了（预热与取题该在窗口内做完），不发`,
          false,
        );
      }
      const waited = await spinUntil(f.untilMs, deps);
      deps.store.setState(STATE_LAST_WAIT, String(Math.round(waited)), deps.nowIso);
    }
    const plan = st.plan;
    if (!plan) return done('内部状态缺计划，这一单作废', false);
    const sess = loadSession(deps.store);
    const deviceId = sess?.deviceId ?? '';
    if (deviceId === '') {
      return done('没有 deviceId（它要现换，见 smid 链）—— 不带它下单会回 615，文案却像"活动太火爆"', false);
    }
    if (st.offset === undefined) return done('内部状态缺 offset，这一单作废（不发一个没算出来的数）', false);
    const body = `{"prizeId":${plan.prizeId},"client":"app","clientVersion":"${EXCHANGE_CLIENT_VERSION}","puzzleOffset":${st.offset},"smsCode":"","deviceId":"${deviceId}"}`;
    const req = signedReq(deps, {
      url: `${hostBase(deps, MCLOUD_HOST)}/ycloud/signin/page/exchangeV3`,
      method: 'POST',
      body,
      isDeviceId: true, // 这条**要** isdeviceid，而取滑块那条不要
    });
    req.headers.origin = MCLOUD_HOST;
    const res = await callRawText(deps.transport, req);
    if (!res.ok) return { ok: false, note: `${label}：${res.error ?? '未知失败'}` };

    let code: number | undefined;
    let said = '';
    let hasOid = false;
    try {
      const env = digResult(res.text);
      const c = env.code;
      code = typeof c === 'number' ? c : typeof c === 'string' && /^-?\d+$/.test(c) ? Number(c) : undefined;
      // 上游那句 `msg`（"您的云朵数不足"）：**拒绝原因**要原样带给用户，
      // "那句话不算数"说的是"它不能证明成交"，不是说"它没有信息量"。
      const m = env.msg ?? env.message;
      if (typeof m === 'string') said = m.trim();
      // 有 oid = 服务端生成了单号 = 可能已经成交，必须去查余额差。
      hasOid = env.oid !== undefined && env.oid !== null && String(env.oid) !== '';
    } catch {
      /* 交给下面的余额复查 */
    }
    if (code === CODE_SLIDER_WRONG) {
      const round = (st.round ?? 0) + 1;
      if (round > SLIDER_ROUNDS) {
        return done(`${label}：滑块连续 ${SLIDER_ROUNDS} 轮被判错 ⇒ 停手（上限 SLIDER_ROUNDS 轮）`, false);
      }
      // 514 是"滑块算错、**这一单没成立**" ⇒ 重取一题再来一枪是安全的
      // （参考实现里 `SLIDER_ROUNDS = 2` 就是这个意思）。
      // 所以这一支**不**动 `STATE_ORDERED_HOUR`：那一枪没被受理。
      saveState(deps, { ...st, step: 'slide', round, offset: undefined });
      return { ok: true, note: `${label}：514（滑块算错）⇒ 重取一题再试一次（第 ${round}/${SLIDER_ROUNDS} 轮），**没有重复下单**` };
    }
    // 上游**明确拒绝**（有非零业务码、也没给 oid）⇒ 这一单没成立，不必再查余额。
    // 只有"可能已经成交"（有 oid / 拿不到码）才需要查余额差 —— 那是唯一判据。
    if (code !== undefined && code !== 0 && !hasOid) {
      // 同样记"这一小时发过了"：拒绝也算发过一枪，避免下一拍重复打。
      deps.store.setState(STATE_ORDERED_HOUR, hourKey(depsNowMs(deps)), deps.nowIso);
      return done(
        `${label}：没换成 —— ${said === '' ? `服务端回 ${code}` : said}`,
        false,
      );
    }
    // 注意：不管成没成，**这一小时记下"发过了"** —— 见 `STATE_ORDERED_HOUR`
    deps.store.setState(STATE_ORDERED_HOUR, hourKey(depsNowMs(deps)), deps.nowIso);
    saveState(deps, { ...st, step: 'verify' });
    return { ok: true, note: `${label}：服务端受理了${said === '' ? '' : `（${said}）`}，去核对余额` };
  }

  // ⑥ 复查余额差 —— 这才是"成交"的判据
  if (step === 'verify') {
    const before = deps.store.getState(STATE_BASE);
    const res = await callRawText(
      deps.transport,
      signedReq(deps, { url: `${hostBase(deps, MCLOUD_HOST)}/ycloud/signin/page/infoV3?client=app`, method: 'GET' }),
    );
    if (!res.ok) return { ok: false, note: `${label}：${res.error ?? '未知失败'}` };
    let after: number | undefined;
    try {
      const env = digResult(res.text);
      // 注意：余额字段是 **`total`**（验证：infoV3 的 result 里没有 `point`/`balance`）
      const v = env.total ?? env.point ?? env.balance;
      if (typeof v === 'number') after = v;
    } catch {
      /* ignore */
    }
    // 注意：判"没基准"要用 **falsy**，不能只判 `''`：store 里没落过库时读出来是 **`null`**，
    // 只判空串的话会拿 `Number(null) = 0` 去算差值 ⇒ 得出"没成交"这个**错的结论**
    // （明明只是没读到基准，却被报成"确定没成交"）。
    if (!before || after === undefined) {
      return done(`${label}：拿不到余额差（基准「${before || '缺'}」/ 现在「${after ?? '缺'}」）⇒ 成交与否**不知道**，如实报`, false);
    }
    const delta = Number(before) - after;
    if (delta > 0) return done(`${label}：✅ 成交（余额 ${before} → ${after}，扣了 ${delta} 豆）`);
    return done(`${label}：❌ 没成交（余额 ${before} → ${after}，没扣豆）`, false);
  }

  return { ok: false, note: `不认识的步骤「${step}」` };
}

/** 排障用：把响应体里的 `result` 摘出来（失败时留原文）。 */
function env0(text: string): unknown {
  const r = digResult(text);
  return Object.keys(r).length > 0 ? r : text.slice(0, 140);
}

export { SESSION_KEY };
