// 「日常」整趟逻辑 —— 面板入口与 Node 独立入口共用。
//
// 这里只放**不依赖 host-api** 的任务编排；账号循环、cron、日志落盘留在入口。

import { drain } from '../drain.ts';
import { isPlumbing, lineLevel, stepLevel, stepTally, userLine } from './tasks/stepLog.ts';
import type { LineLevel } from './tasks/stepLog.ts';
import { waitMs } from './tasks/base.ts';
import type { TaskDeps, TaskOutcome } from './tasks/base.ts';
import type { DailyStep } from './dailyState.ts';
import type { SessionRecipe } from './h5session.ts';
import {
  loadAuthRaw,
  loadExchange,
  needExchange,
  runExchangeStep,
  startExchange,
} from './sessionExchange.ts';
import { runAppTaskMatrix } from './tasks/appTaskMatrix.ts';
import { activeAppTaskFileId, appTaskFresh, runAppTaskStep, startAppTask } from './tasks/appTask.ts';
import { appTaskStatusLines } from './tasks/appTaskStatus.ts';
import { runShareClaim } from './tasks/shareClaim.ts';
import { runMultiple } from './tasks/multiple.ts';
import { runPrizes } from './tasks/prizes.ts';
import { redpackStep } from './tasks/redpack.ts';
import { redpackDay, redpackSummary, takeRedpackLines } from './tasks/redpackState.ts';
import { tokenPkStep, tokenPkSummary } from './tasks/tokenPk.ts';
import { takeTokenPkLinesWithLevels } from './tokenPkState.ts';
import { runReceive } from './tasks/receive.ts';
import { runRevival } from './tasks/revival.ts';
import { runSign } from './tasks/sign.ts';
import { activeExpansionFileId, readBackupOn, runExpansionStep, startExpansion } from './tasks/taskExpansion.ts';
import { loadQueue } from './tasks/receive.ts';
import { runAuthRefresh } from './authRefresh.ts';
import { runOwnedCleanup } from './tasks/ownedFiles.ts';
import { runTodayCloud } from './tasks/todayCloud.ts';
import { runCloudActs } from './tasks/cloudActs.ts';
import { runWishCodes } from './tasks/wishCodes.ts';
import { runMCloudDay } from './tasks/mcloudDay.ts';
import { TASK_SWITCH_BY_ID, type TaskSwitchId, taskOn } from './tasks/taskSwitches.ts';
import { activePlayAiFileId, playAiStep } from './tasks/playAi.ts';
import { isPlayAiProcessNote, takePlayAiSummary } from './playAiState.ts';
import { loadPlayAiSnapshot } from './playAiState.ts';

/**
 * 本次运行要跑的族**分别落在哪一页** —— 一页一张票，所以按页换。
 * 注意：这里列的是"本次运行真的会用到票的页"。多列一页的代价是每次多三枪；
 * 少列一页的代价是那一族**用错页面的票**（而"行不行"没有样本）。
 */
// 注意：`msg-push-on` 那张票去掉了：它唯一的用户是旧的「消息推送奖励」任务。
// 少换一张票 = 每趟少三枪；换票 UI 里也不再列这一页。
// 趣玩AI 用**自己的**票（`play-ai` 配方）：它的 `tyrzLogin` 带
// `marketName=National_playAI` + `sourceId=1044`，服务端据此发这个活动自己的会话。
// 用签到页那套票去读没问题，但抽奖/上报这种写口按活动维度认账 —— 两张票不能互相顶替。
const DAILY_PAGES: readonly SessionRecipe[] = ['sign-in', 'play-ai'];

/**
 * 两页换票之间的间隔（毫秒）。
 *
 * 换 SSO 那一步对两个页面是**同一枪**：同一个口、同一份 `Authorization`、
 * 同一个 `toSourceId`（`001005` 是"哪一类 H5 票"的编号，不含页面信息）。
 * 连发两次 ⇒ 上游回 `{code:401, msg:"重复请求"}` —— 而 SSO 本身
 * "换到 4 分钟后重放已被拒"（`h5session.ts` ④）。
 *
 * 取 5 秒：够把两枪错开（上游从"同一瞬间两次"变成"先后两次"），
 * 又远小于 `JWT_TTL_MS`（100 分钟），不会拖慢整趟。真正省掉这一枪的
 * 是 `needExchange`（票还新就不换）—— 这里只兜住"两页都确实要换"那一档。
 */
export const TICKET_GAP_MS = 5_000;

/** 界面上的名字。用"哪一族"而不是配方编号 —— 用户不认 `sign-in`。 */
const PAGE_LABEL: Record<SessionRecipe, string> = {
  'sign-in': '签到族',
  'msg-push-on': '消息推送',
  'play-ai': '趣玩AI',
};
/**
 * 一步的调度：跑一次 `step`，把结果收进 `steps` 数组。
 * 为什么不让每一步自己 try/catch：那会把「哪一步抛了」这件事埋进 14 个地方。
 * 集中在这里，异常信息里带得上步骤名。
 */
interface StepResult {
  name: string;
  ok: boolean;
  note: string;
  idle?: boolean;
  /**
   * 该协议族**这次没跑**（开关关着 / 调试只点了别的）—— 与 `idle` 分开：
   * `idle` 是"跑了没事做"（正常结果），`skipped` 是"没轮到它"（不是结果）。
  */
  skipped?: boolean;
  /** 动作做了、等服务端确认（不是失败） */
  pending?: boolean;
  /** 内部管道步骤（成功时不进用户日志）—— 见 `tasks/stepLog.ts` */
  plumb?: boolean;
  /** 这一步**逐行**给用户看的话（见 `dailyState.ts::DailyStep.lines`） */
  lines?: string[];
  /** 与 `lines` 一一对应的级别（'' = 没给，按文本兜底猜） */
  lineLevels?: string[];
}

async function once(
  name: string,
  fn: (d: TaskDeps) => TaskOutcome | Promise<TaskOutcome>,
  deps: TaskDeps,
): Promise<StepResult> {
  try {
    const r = await fn(deps);
    // `skipped` 也是「这一步什么都没做」—— 运行记录里要显示成灰色，不是绿勾。
    // 注意：但要**单独留一个标记**：界面要能区分"跑了没事做"（idle，是正常结果）
    // 与"这趟没轮到它"（skipped，不是结果）。只看 `ok` 的话两者都会被画成「成了」。
    return {
      name,
      ok: r.ok,
      note: r.note,
      idle: r.idle === true || r.skipped === true,
      ...(r.skipped === true ? { skipped: true } : {}),
      pending: r.pending === true,
    };
  } catch (e) {
    return { name, ok: false, note: `抛异常：${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * 趣玩AI 每一步的日志行：**截掉尾巴那串读数**。
 * 该协议族的 note 里常带「—— 4 个模块 · 24 件任务 · 22 件可做 …」，而那句在
 * `push` 的结论行里已经报过一遍。每步都带，日志会被读数刷满，反而看不见
 * 「准备做 / 已上报 / 回读还没翻位」这些**过程**。
 * 只在 ` —— ` 之后接的是读数形状（含「个模块」）时才截，别把真原因也砍掉。
 */
/**
 * 这一族的**结论**：一句话。
 *
 * 三种结局：做完了 / 攒够了不用做 / 没做成（带原因）。
 * 读数（模块数、任务数、可抽次数）不进结论 —— 那是快照的活。
 */
export function playAiConclusion(
  r: { ok: boolean; note: string; idle?: boolean },
  fromState = '',
): string {
  if (!r.ok) return r.note;
  // 过程句不能当结论（「回读还没翻位」既不是成功也不是失败，印成 info 让人无从下手）。
  // 结论只能来自账本：做成几件、几件查不到。
  if (isPlayAiProcessNote(r.note)) return fromState !== '' ? fromState : '跑完了';
  // 攒够次数这件事**已经在 `note` 里说过一遍**（debug），结论这行不再重复同一句话，
  // 只说结果：不用做。
  if (/攒够/.test(r.note)) return '不用做';
  if (/没有我会做的可做任务/.test(r.note)) return '没有能自动做的任务了';
  // 抽奖那三种结局本身就是结论，原样用（不再加工，否则会与过程句撞车）
  if (/抽中了：/.test(r.note)) return r.note;
  if (/抽了一次，没中|抽了 \d+ 发，都没中/.test(r.note)) return r.note;
  if (/判不出/.test(r.note)) return r.note;
  if (/做满/.test(r.note)) return '做满了，收工';
  // 说清"发生了什么"，别用「上报」「认」这种内部黑话 ——
  // 用户不知道谁在认什么，也不知道要不要管。实情是：动作已经做了，
  // 等满了 68 秒（实测上界）移动云盘那边仍未把这个号标成完成。
  //
  // **不留"下次再看"**：插件不保证会跑第二次，把结论押在下一次等于永远没有结论。
  // 这一趟等到底、查不到就说查不到 —— 那也是结论。
  if (/已上报/.test(r.note)) return '动作做了，等了 68 秒移动云盘仍未确认完成 —— 这次查不到';
  if (r.note === '') return '跑完了';
  // 其余形状（"做完了 N 件"这类）原样用 —— 它本身就是结论
  return r.note.replace(/[（(][^（()）]*个模块[^（()）]*[）)]\s*$/, '').replace(/ —— .*$/, '').trim();
}

export function playAiStepLine(note: string): string {
  // 两种形状都见过：
  // ① `准备做「AI助手」（4 个模块 · …）` —— 读数在**全角括号**里
  // ② `「X」已上报，服务端还没认 —— 4 个模块…` —— 读数在**破折号**后面
  const paren = note.replace(/[（(][^（()）]*个模块[^（()）]*[）)]\s*$/, '');
  if (paren !== note) return paren.trimEnd();
  const at = note.indexOf(' —— ');
  if (at < 0) return note;
  const tail = note.slice(at + 4);
  return /\d+\s*个模块/.test(tail) ? note.slice(0, at) : note;
}

/** 一趟日常。返回一行结果 + 每一步的结果（落盘给界面读，同时进日志）。 */
export async function runDaily(
  deps: TaskDeps,
  opts: {
    /**
     * 一行给用户看的话 + 它该用的级别。
     * 级别由**步骤本身**（`stepLevel`）给，不靠解析文本 —— 句子里已经不写"没成"了。
     */
    onLine?: (line: string, level: LineLevel) => void;
    onPhase?: (phase: string) => void;
    /** 长状态机的逐步原始文本（上传 / 打卡 / 重试）—— 不等整步结束。 */
    onNote?: (note: string) => void;
    /** **调试运行**：只跑这几族（`null` = 全跑）。见 `taskSwitches.parseTaskRunParams`。 */
    only?: TaskSwitchId[] | null;
    /** 调试运行：忽略**子任务开关**与**账号停用**这两层门（别的一概不放宽）。 */
    force?: boolean;
  } = {},
): Promise<{
  ok: boolean;
  note: string;
  detail: string[];
  /**
   * 与 `detail` **一一对应**的级别。
   *
   * 为什么单列：级别由步骤本身定（`stepLevel`），不该从句子反推 ——
   * 句子已经不写"没成"了，而 `lineLevel` 那套正则还会把
   * 「没有新**领到**许愿码」判成 `success`（`领到` 命中奖励口径）。
   * CLI 直接拿这个数组着色，与面板同一个来源。
   */
  detailLevels: LineLevel[];
  steps: DailyStep[];
}> {
  // 真实起点：最后那行「用时 X 秒」用它算（**不是**日志时间戳用的那个冻结值）
  const started = Date.now();
  const steps: StepResult[] = [];
  const detail: string[] = [];
  const detailLevels: LineLevel[] = [];

  const push = (r: StepResult): StepResult => {
    // 注意：每一行都打 `plumb` 标记（管道步骤成功时界面不显示）——
    // 只给 `shape()` 打的话，换票那两行（本函数自己 push 的）会漏掉。
    const one: StepResult = isPlumbing(r.name) ? { ...r, plumb: true } : r;
    steps.push(one);
    // 注意：**先**交逐行、**再**交这一步的小结：那一族给用户看的是一张表
    // （红包派对一条任务一行），而小结是"本次运行看完了"的整合句。
    // 顺序反过来会把表压在小结后面，读的人先看到结论、再看到一堆过程。
    // CLI 只打 `detail`（`standalone/mcloudSign.ts`），所以逐行**必须**进 detail，
    // 否则用户在 CLI 上只能看到一句小结 —— 那就是改动可见输出。
    const givenLines = one.lines ?? [];
    for (let i = 0; i < givenLines.length; i += 1) {
      const line = givenLines[i]!;
      detail.push(line);
      // 级别**优先用步骤自己给的**（它当场就知道成没成）；没给才按文本兜底。
      // 历史教训：靠正则猜时，「queryUserToken 没给全…」不含任何坏消息词，
      // 于是被判成白字 —— 失败了却看不出失败。
      const given = one.lineLevels?.[i] ?? '';
      const lv = given === '' ? lineLevel(line) : (given as ReturnType<typeof lineLevel>);
      detailLevels.push(lv);
      opts.onLine?.(line, lv);
    }
    // 一行一个用户认得的任务（`userLine` 里定了口径：成了 / 没成+原因 / 跳过）。
    // 注意：管道步骤（换票）成功时不出现；「走到第 N 步」这种内部机制也不出现。
    //
    // **没轮到它的一族不进日志**：调试只点了一族时，其余每一族都会产出
    // 「这次不跑（调试只点了别的）」—— 十来个族就是十来行，而用户要看的是
    // "谁跑了、结果如何"，不是"谁没跑"。`skipped` 的步骤只留在 `steps` 里
    // （运行记录按它画灰色），不上屏。
    if (one.skipped === true) return one;
    const line = userLine(one);
    if (line !== null) {
      detail.push(line);
      const lv = stepLevel(one);
      detailLevels.push(lv);
      // 边跑边打：面板的日志流是实时的，但以前要等 `runDaily` 整趟返回
      // 才在入口统一打印，任务一慢就只剩开头三行。
      opts.onLine?.(line, lv);
    }
    return one;
  };

  // 本次运行跑不跑某一族。**两句话不一样**，运行记录要能区分：
  // · 「已关闭」= 用户在账号设置里关了它；
  // · 「这次不跑」= 调试运行只点了别的族。
  //
  // 注意：`only !== null` 时**不看开关**（调试就是这么用的：从调试页打开它，而不是去改配置），
  // 但 `force` 只放宽"开关/停用"这两层 —— 凭据、幂等、串行、间隔一律照旧。
  const only = opts.only ?? null;
  const force = opts.force === true;
  // 注意：调试是只读账号信息，不读用户开关。
  // `force` 要放宽**所有**用户开关 —— 只放宽一部分的话，没覆盖到的族照样被挡住，
  // 而调用方看不出来。⇒ 凡是要读用户开关的族，统一拿这一份（开关维度恒为"开"）。
  const depsForced: TaskDeps = force ? { ...deps, force } : deps;
  // 注意：返回值带 `skipped: true`：该协议族**这次根本没跑**（开关关着 / 调试只点了别的）。
  // 它和 `idle`（跑了、但没事可做）都是 `ok: true`，只看 `ok` 会把两者都画成「成了」。
  const selected = (id: TaskSwitchId): { run: boolean; skipped?: boolean; skipNote?: string } => {
    if (only !== null) {
      return only.includes(id) ? { run: true } : { run: false, skipped: true, skipNote: '这次不跑（调试只点了别的）' };
    }
    if (force) return { run: true };
    return taskOn(deps.store, id)
      ? { run: true }
      : {
          run: false,
          skipped: true,
          skipNote: `「${TASK_SWITCH_BY_ID.get(id)?.label ?? id}」已关闭（账号设置里可以开）`,
        };
  };

  // ⓪ 凭据续期（原生 token 约 30 天）：**先于所有任务**判一次。
  // 之前放在最后一步，票到期那天前面所有任务先集体失败、最后才续上；
  // 现在先续，当前任务就能用新 token。离过期还远时一个请求都不发。
  opts.onPhase?.('凭据续期');
  push(await once('凭据续期', async (d) => await runAuthRefresh(d), deps));

  // ① 换票（H5 的 jwttoken 约 2 小时即废）。票新鲜时 `needExchange` 直接说不用。
  //
  // 注意：**一页一张票**，所以这里按页循环。参考实现的验证结论是
  // 「每个页面用自己的参数换自己的票，票与票之间逐字节不等」。
  //
  // 之后日常只剩 `sign-in` 一页：旧的「消息推送奖励」任务删了，
  // `msg-push-on` 那张票没有用户了。哪天要再接那一族的读/写，把它加回
  // `DAILY_PAGES` 即可（配方还在 `h5session.ts`）。
  //
  // 注意： 这里必须用 `deps.store`，**不能用模块级那个 `store`**。
  // 模块级那份是"没作用在某个账号上"的（`scopedAccountOf` 得到 undefined），
  // 于是 `loadAuthRaw` 会回落到**当前账号**、`needExchange` 读的也是当前账号的票。
  // 表现：多账号跑的时候，B 的票过期了，判据却在看 A 的票 —— A 刚续过就说"不用换"，
  // B 的票就这么一直烂着，整段任务「code=90001 未登录」。
  // （故障现场：移动的票 15:33 过期，而「测试」16:31 刚续过 ⇒ 判"还新"，
  // 移动那 8 步全废。与 F-081 同一族。）
  opts.onPhase?.('正在检查登录票');
  //
  // 注意：调试运行（`only !== null`）里，如果点名的族**一个都不需要这张票**（只跑云手机之类），
  // 就整段跳过：换票本身是两发上游请求，调试不该为没用到的票多打两枪。
  //
  // 注意： **趣玩AI 也在名单里**：它读模块与点任务用的就是 `sign-in` 那套
  // `jwttoken`（`tasks/playAi.ts::session()` 走 `loadJwt()` 的缺省配方）。
  // 漏了它的后果不是"少换一张票"，而是**读写表现不一致**：
  // 读口（`getmodule`）拿过期票也回数据，写口（`page/register`）直接 `code:90001 未登录`
  // ⇒ 日志上看着"读到了 24 件任务"，然后"上报被拒：服务端说 未登录"，方向会被带偏到
  // "灵犀对话不算"或"写口要另一套鉴权"上去。
  const needTicket =
    only === null
    || only.some((id) => id === 'signin' || id === 'appTask' || id === 'tokenpk' || id === 'playAI');
  if (!needTicket) {
    push({ name: '换票（签到）', ok: true, note: '这次只跑了不需要它的族', idle: true });
  }
  let exchangedOne = false;
  for (const page of DAILY_PAGES) {
    if (!needTicket) break;
    opts.onPhase?.(`换票（${PAGE_LABEL[page]}）`);
    if (needExchange(deps.store, Date.now(), page)) {
      // **两页之间必须留间隔**：换 SSO 那一步打的是同一个口、同一份凭据、
      // 同一个 `toSourceId`（`001005` 是"哪一类 H5 票"的编号，不区分页面），
      // 背靠背发两枪 → 上游回 `{code:401, msg:"重复请求"}`。
      // 而 SSO 本身"换到 4 分钟后重放已被拒"（见 `h5session.ts` ④），
      // 所以第二页要么等一等，要么认到自己手上那张。
      if (exchangedOne) waitMs(deps, TICKET_GAP_MS);
      // 注意：`runExchangeStep` 只**接着走**已有那一轮，它不会**开始**一轮 ——
      // 参考实现里换票是任务自己做的事，没有"让用户去点某个按钮"这一步。
      // 少了这一句，新登录的号永远是「没有会话」，而日志里只说"没有会话"、
      // 不说为什么（因为压根没试）。
      // 注意：两种情况都要**开一轮新的**：
      // ① 从来没换过（`null`）；
      // ② 此前已经 `done`（票过期了要再换一张）—— 只判 `null` 的话，
      // 票过期之后 `runExchangeStep` 只会回"没有待换票的任务"，
      // 于是整趟任务全部 `code=90001 未登录`（故障现场：13:30 那一趟）。
      const st = loadExchange(deps.store, page);
      if (st === null || st.step === 'done') {
        startExchange(deps.store, loadAuthRaw(deps.store), deps.nowIso, page);
      }
      // 注意：`runExchangeStep` 返回的是 `{ok, note, done}`，不是 `TaskOutcome` ——
      // 它用 `done` 而不是 `idle` 表示「本轮换票走完了」。包一层对上 drain 的契约。
      const r = await drain(
        async (d) => {
          const x = await runExchangeStep(d, page);
          return { ok: x.ok, note: x.note, idle: x.done };
        },
        deps,
        { label: `换票（${PAGE_LABEL[page]}）` },
      );
      push({ name: `换票（${PAGE_LABEL[page]}）`, ok: r.ok, note: r.note, idle: r.idle });
      // 只有**真发了换票请求**才算"刚换过"：走到这里 `needExchange` 为真，
      // 说明这一页确实缺票、确实打上游了（不论成败）。
      exchangedOne = true;
    } else {
      push({ name: `换票（${PAGE_LABEL[page]}）`, ok: true, note: '还新，不用换', idle: true });
    }
  }

  // ② 签到族。
  //
  // 注意：该协议族里三条是**多段**的，必须在一次触发里 drain 到走完 —— 见 shared.ts
  // 里 `drain` 那段表格。最要命的是「签到」：它是「问状态 → 提交 → 回查」，
  // 而**回查那一句才是成败判据**。只调一次的话签到会被提交出去、回查永远不跑，
  // 而提交返回的是 ok ⇒ 整趟被判成功 ⇒ 落「今天已完成」标记 ⇒ 回查再也不发生。
  //
  // 判据从状态键读，不从返回值猜：`runSign` 提交完和回查完都是 ok。
  // 注意：同样按账号（多账号下读模块级 store 会读到别的号那一格）
  opts.onPhase?.('签到');
  const signSel = selected('signin');
  if (!signSel.run) {
    // 关掉/没选中该协议族的仍留一行（灰）：运行记录要能回答"本次运行为什么没签"
    push({ name: '签到', ok: true, note: signSel.skipNote ?? '', idle: true, skipped: true });
  } else {
    // 签到自己提交一次、看一眼状态就完事，不能 drain（每次执行独立）。
    push(await once('签到', runSign, deps));
    // 这两条是单发动作（各自只有一个状态键，没有多段）
    for (const [name, fn] of [
      ['签到翻倍', runMultiple],
      ['复活卡', runRevival],
    ] as const) {
      push(await once(name, fn, deps));
    }
  }

  // ③ 任务拓展（状态机：读 → 随机文件+快照触发备份 → 清理自己造的；不再领云朵）
  // 注意：不能只看“键在不在”：`done` 是**当天**的完成标记，跨天必须重新起。
  const expSel = selected('expansion');
  const expKick = expSel.run ? startExpansion(deps) : { ok: true, idle: true, note: expSel.skipNote ?? '' };
  if (expKick.idle) {
    push({ name: '任务拓展', ok: true, note: expKick.note, idle: true, ...(expSel.skipped === true ? { skipped: true } : {}) });
  } else {
    push(
      await (async () => {
        const r = await drain(runExpansionStep, deps, {
          label: '任务拓展',
          onStep: (note) => opts.onNote?.(`任务拓展：${note}`),
        });
        return { name: '任务拓展', ok: r.ok, note: r.note, idle: r.idle };
      })(),
    );
  }

  // ④ App 任务：先读矩阵（只读），再做（写，且 `task/click` **不可回滚**）
  // 矩阵一步读完所有市场（遍历在 `runAppTaskMatrix` 内部）。一轮没读满时待办列表
  // 是**不全**的，App 任务就会漏做 —— 所以这里要整一轮，而"整一轮"是那个函数
  // 自己的职责，不是靠 drain 走几拍。
  const appSel = selected('appTask');
  if (!appSel.run) {
    push({ name: 'App 任务', ok: true, note: appSel.skipNote ?? '', idle: true, skipped: true });
  } else {
  push(
    await (async () => {
      // 一步读完全部市场（遍历在 `runAppTaskMatrix` 内部，见 R15），这里不给步数上限。
      const r = await drain(runAppTaskMatrix, deps, { label: 'App 任务矩阵' });
      // 对界面来说它是**只读**，不是本次运行做成了什么 ⇒ 运行记录里标 idle。
      return { name: 'App 任务矩阵（只看）', ok: r.ok, note: r.note, idle: true };
    })(),
  );
  // 没有在跑的就起一趟（起单只写字、不发请求）。
  // 注意：起不出来时**用它自己的话**（「另有 4 条要在 App 里手动做」）——
  // 这里硬写"没有待办"会和上一行「还能做 4 条」自相矛盾（这个矛盾会直接暴露在读数里）。
  // 注意：跨天的 `done` 不算「今天已经起过」—— 只看键在不在，昨天的「做完了」会把今天
  // 永远挡在门外（故障现场：移动的 apptask.state 停在 10-17，连续几天一个任务都没做）。
  const kick = appTaskFresh(deps) ? null : startAppTask(deps);
  if (kick !== null && kick.idle) {
    push({ name: 'App 任务', ok: true, note: kick.note, idle: true });
  } else {
    const r = await drain(runAppTaskStep, deps, {
      label: 'App 任务',
      // 注意：20 步是"一条没成整趟停"那会儿的数：那时候每次最多做到第 10 步就收工了。
      // 现在逐条失败**不再中止**，
      // 十来条各自 2~6 步 ⇒ 20 步会在半路截断（截断不报错，下一次接着走，
      // 但界面显示的是"本次运行只做了一半"）。现在没有时间闸，只受步数上限约束。
      // 注意：60 秒是**没有任务间间隔**时的数。现在每条之间随机隔 0.5–2 秒
      // （`gapMs`，十几条就是 10–25 秒）⇒ 预算必须跟着放宽，否则会被硬闸截在半路
      // （截断不报错，界面显示的是"本次运行只做了一半"）。
      // 上传 / 访问日志 / 打卡 / 重试逐步打出来；否则日志只剩最后一句
      // 「本次运行没有全确认」，看不到文件到底传没传。
      onStep: (note) => opts.onNote?.(`App 任务：${note}`),
    });
    push({ name: 'App 任务', ok: r.ok, note: r.note, idle: r.idle, pending: r.pending === true });
  }

  // ④b App 任务状态：这几条（备份好礼 / 两个 31 天通知 / 分享）由**服务端自己记账**，
  // 插件既不点也不领 —— 但用户要知道"现在到哪了"：开了几天、是不是下月再来。
  // 读的是刚刷新的矩阵读数（`buttonOutText` 就是 App 上那个按钮的字），一个请求都不发。
  // 旧的三条任务已删除，理由见 docs/findings.md F-124。
  const statusLines = appTaskStatusLines(deps.store, { backupOn: readBackupOn(deps.store), nowIso: deps.nowIso });
  if (statusLines.length > 0) {
    push({
      name: 'App 任务状态',
      ok: true,
      idle: true,
      note: `${statusLines.length} 条在跟`,
      lines: statusLines,
    });
  }

  // ④c 分享文件领好礼（434）攒满 7/7 后的「领20豆」。
  // 与 ④ 的攒份数**不是同一件事**：那一档服务端只收一发
  // `GET task/click?key=task&id=434`（抓包 2026-11-14），不走建外链。
  // 注意：放在 ④ 的 appTask drain **之后**：矩阵读数是 ④ 开头刷新的，
  // 这一步读的是同一份读数；而且 ④ 若今天刚把 6/7 推到 7/7，
  // 这一步仍要等下一次矩阵刷新才会看到（不赌「本地刚做完就算数」）。
  // 注意：放在 ⑤ 领取AI豆 **之前**：那一族只认 `receiveList` 账本，
  // 这 20 豆不走它（抓包里 `receiveList` 只有 `cloudType=2` 下月可领）。
  push(await once('分享领奖', runShareClaim, deps));
  }  // ← appTask 开关的 else 到这里结束（矩阵/做任务/状态/分享领奖同属一档）

  // ④.5 红包派对（移动云手机的活动站）—— 另一台主机、**另一套凭据**。
  //
  // 放在 App 任务之后、消息推送之前：参照实现也是这个相对位置，而且它之后
  // 还有五步要跑。
  //
  // 注意：该协议族的成败判据**不在 `drain` 的 `note` 上**：一条任务一行，那些行由任务层
  // 写进台账（`redpackState.takeRedpackLines`），这里取出来交给日志与运行记录。
  // 注意：`selected()` 已经把"要不要跑该协议族"判过了；内层 `*Gate()` 会**再看一次开关**
  // （调试的 force 就过不去）。所以这里放行时给一个"不拦"的闸，别调内层那个。
  const rpSel = selected('redpack');
  const rpKick = rpSel.run ? { ok: true, idle: false, note: '' } : { ok: true, idle: true, skipped: true, note: rpSel.skipNote ?? '' };
  if (rpKick.idle === true || rpKick.skipped === true) {
    push({ name: '红包派对', ok: true, note: rpKick.note, idle: true, skipped: true });
  } else {
    const r = await drain(redpackStep, deps, {
      label: '红包派对',
      // 「进行中: X」这种内部进度走 debug（逐行的用户读数是上面那条通道）
      onStep: (note) => opts.onNote?.(`红包派对：${note}`),
    });
    // 注意：小结用**台账**那一句话，不用 `r.note`：`drain` 会把超过 40 字的原始文本折成
    // 「红包派对：好了」（那是给"每步一句"的 runs 表定的口径），而该协议族的结论
    // 就是那几张计数 —— 被折掉就什么都没说了。
    const tally = redpackSummary(deps.store, redpackDay(deps.nowIso));
    push({
      name: '红包派对',
      ok: r.ok,
      note: r.ok && tally !== undefined ? tally : r.note,
      idle: r.idle,
      lines: takeRedpackLines(deps.store, deps.nowIso),
    });
  }

  // ④.6 算力大作战（`National_TokenPK`）—— 另一个活动站，与「待领取奖品」不是同一个口。
  //
  // 位置三条理由：
  // ① 与红包派对同属"活动站"，挨着读；
  // ② 它会往网盘写文件（上传/备份/分享），必须在 ⑨「清理临时文件」之前 ——
  // `ownedFiles` 那条兜底会把它造的文件在链尾删掉；
  // ③ 它**自带领奖**（`task/step/receivePrize`），不依赖第 ⑤ 步的 receiveList。
  //
  // 判据：抓包 2026-11-01（`mcloud-capture/.../app-tokenpk-playai-samples.txt` §8）+ 参照实现
  // `caiyun/tasks/tokenpk.go`；**抓包有的以抓包为准**（`click` 在动作之前、`openUrl` 只认 click、
  // `RESERVE` 成功后不再领）。
  //
  // 注意：小结同样用**台账**那句（`drain` 的 note 会在 40 字处截断，该协议族的结论就是几张计数）。
  const pkSel = selected('tokenpk');
  const pkKick = pkSel.run ? { ok: true, idle: false, note: '' } : { ok: true, idle: true, skipped: true, note: pkSel.skipNote ?? '' };
  if (pkKick.idle === true || pkKick.skipped === true) {
    push({ name: '算力大作战', ok: true, note: pkKick.note, idle: true, skipped: true });
  } else {
    const r = await drain(tokenPkStep, deps, {
      label: '算力大作战',
      // 「已登记 X —— 下一步 Y」这种内部进度走 debug；用户读数是下面那些逐行
      onStep: (note) => opts.onNote?.(`算力大作战：${note}`),
    });
    const tally = tokenPkSummary(deps.store);
    push({
      name: '算力大作战',
      ok: r.ok,
      note: r.ok && tally !== undefined ? tally : r.note,
      idle: r.idle,
      pending: r.pending === true,
      ...(() => {
        const t = takeTokenPkLinesWithLevels(deps.store, deps.nowIso);
        return { lines: t.lines, lineLevels: t.levels };
      })(),
    });
  }

  // ④.7 趣玩AI赢好礼（`National_playAI`）—— 与算力同一个 `funai` 端点族、同一张 H5 票。
  //
  // 注意：**早期实现只读**：读门户页模块 + 主题模块，落读数（几个模块 / 几件任务 / 几件可做 / 能抽几次）。
  // 写口（`page/register` / `page/lottery`）下一轮接 —— 理由是"点了不等于完成、判据要回读"，
  // 得先有稳定的读（见 `src/mcloud/playAi.ts` 文件头）。
  //
  const paSel = selected('playAI');
  if (!paSel.run) {
    push({ name: '趣玩AI', ok: true, note: paSel.skipNote ?? '', idle: true, skipped: true });
  } else {
    // 注意：用 `drain`（不是 `once`）：该协议族是 list → register → act → verify 四段，
    // 一次调用只推一步。`maxSteps` 给宽一点（动作链本身也要走好几段）。
    //
    // 注意：**必须给 `onStep`**。别的族（任务拓展 / App 任务 / 红包派对 /
    // 算力）都给了，只有该协议族漏了 —— 于是日志里只看得到最后那句结论，
    // 中间「准备做 / 已上报 / 回读还没翻位 / 接着做下一件」全没了。
    // 这正是此前缺少 debug 日志的原因。
    // 尾巴那串读数（`—— 4 个模块 · 24 件任务 …`）截掉：它在结论那一行已经报过，
    // 每步都带一遍只会把日志刷满。
    const r = await drain(playAiStep, depsForced, {
      label: '趣玩AI',
      onStep: (note) => opts.onNote?.(`趣玩AI：${playAiStepLine(note)}`),
    });
    // 小结用**读数那一句**（`drain` 会把超过 40 字的原始文本折成一句，该协议族的结论是几个计数）。
    // 注意：**失败时不能用读数**：`userLine()` 会把它渲染成「趣玩AI：没成 —— 4 个模块 · 24 件任务 …」，
    // 看起来像"读数是失败原因"，真正的失败原因（上报被拒 / 动作链断在哪）被盖掉了。
    // （用 `scripts/check-playai.sh` 翻实例日志时看见的。）
    // 结论一句话，**不贴读数**。
    //
    // 读数（`4 个模块 · 24 件任务 · 12 件已完成 …`）是排查用的，不是结论 ——
    // 它一行能占满屏，而用户要的是"成了没有"。读数仍然落快照、界面能看。
    // 口径照参考实现：`网盘签到成功` / `本月复活奖励已领取，跳过`，一句到底。
    //
    // 结论与逐行账**同源**（都来自账本）：`drain` 最后那句 `note` 可能停在
    // 中间过程上（「回读还没翻位」），拿它当结论会印出一行没头没尾的 info。
    const summary = takePlayAiSummary(deps.store, deps.nowIso);
    push({
      name: '趣玩AI',
      ok: r.ok,
      note: playAiConclusion(r, summary.conclusion),
      idle: true,
      // `pending`：有「查不到」的件时标上（不是失败，也不该染红整趟）
      pending: r.ok && summary.conclusion.includes('查不到') ? true : undefined,
      lines: summary.lines,
    });
  }

  // ⑤ 领取类必须放在**所有会产生奖励的动作之后**：签到/任务拓展/App 任务
  // 都会往 `receiveList` 里放新条目，先领就会漏掉本次运行刚挣到的。
  //
  // 注意： 删掉三条旧任务：备份好礼 / 开启通知领AI豆 / 消息推送奖励。
  // 它们完成与否**由服务端按新版 taskList 自己记账**，插件不发任何动作；
  // 挣到的云朵会进 `receiveList`，由下面这一步领走（每趟重读，不用改）。
  // 现在还需要知道的是那几条**现在什么状态** —— 见后面的「App 任务状态」。
  // 「做完了」信号是 `skipped: true`，所以不给 `more`。
  // 注意：**调试运行（`only !== null`）跳过整段收尾**：领取AI豆 / 待领取奖品 / 清理 /
  // 今日云朵 都是"完整日常运行"的收尾，只跑一族时它们一个都不该发（调试未选中它们）。
  const tailSkip = only !== null ? '这次不跑（调试只点了别的）' : '';
  for (const [name, fn] of [['领取AI豆', runReceive]] as const) {
    if (tailSkip !== '') {
      push({ name, ok: true, note: tailSkip, idle: true, skipped: true });
      continue;
    }
    const r = await drain(fn, deps, {
      label: name,
      // 注意：领取这一类是"队列里一条一个请求"：**队列空了就停**（`more`），
      // 而不是靠步数上限兜 —— 靠上限兜的表现是"刚好领完"也被说成"没做完"。
      // 跑到 45 秒被截，而后面那一步的"剩余预算"早已过 ⇒ 0 步（时间闸已删，见 F-137），
      // 这一天剩下的 AI豆 一颗都没领。150 秒 = 前面全跑满也还能领。
      // 注意：这一条 drain 的"一步"**就是一个独立条目**（队列里一条一个请求）⇒
      // 条与条之间要隔（`gapMs`，0.5–2 秒），否则就是一串连发。
      gap: true,
      ...(name === '领取AI豆' ? { more: () => loadQueue(deps.store).length > 0 } : {}),
    });
    push({ name, ok: r.ok, note: r.note, idle: r.idle });
  }

  // ⑧ 收尾读数
  // 收尾几发都是**只读**：它们回答"现在有什么"，不是"本次运行做成了什么"。
  if (tailSkip !== '') {
    push({ name: '待领取奖品', ok: true, note: tailSkip, idle: true, skipped: true });
  } else {
    const prizeStep = await once('待领取奖品', runPrizes, deps);
    push({ ...prizeStep, idle: true });
  }
  // mcloud 起把 `cloud-snapshot` / `task-list` 从任务注册里摘掉，
  // 读数改由「上游状态 / 数据」页按需取 —— 这里不再作为日常一步跑。

  // ⑨ 清理本账号由插件上传的文件。
  //
  // 照参考实现 `afterTask` 的「【清理临时文件】」：任务自己收尾成功时会注销，
  // 这里兜的是**没收尾的**——上传完链路被打断、跨天状态被重置、或某条路径
  // 忘了收尾。登记表按账号存，所以昨天的遗留今天还能清。
  // 注意：只登记 `ownedByUs === true` 的 fileId；撞上用户已有文件的那一档绝不进来。
  // 注意：当天任务还在用的文件（任务尚未收尾）跳过：现在删了，后续运行就没有那枚文件了。
  const inUse = [activeAppTaskFileId(deps), activeExpansionFileId(deps), activePlayAiFileId(deps)].filter(
    (x): x is string => x !== undefined,
  );
  // 注意：清理**不跟着调试跳过**：调试跑的那一族也可能往云盘写东西（AI 相机 / 上传 / 备份），
  // 跳过清理就等于"调试一次留一份垃圾"。而它没有东西要清时**一个请求都不发**，
  // 所以对"只跑一族"的请求数没有影响。
  push(await once('清理临时文件', async (d) => await runOwnedCleanup(d, { skip: inUse }), deps));

  // ⑩ 今日云朵（参考实现 `afterTask::printTodayCloud` 那一行，但数据源用当前端点）。
  // 走 `cloudRecordV2`（与面板「今日AI豆」同一条链），不是参考实现的旧 `cloudRecord`；
  // 理由与真跑读数见 `tasks/todayCloud.ts` 文件头。
  // 走 `push` ⇒ 面板日志、CLI 日志、运行结束推送三处都会带上这一行。
  if (tailSkip !== '') {
    push({ name: '今日云朵', ok: true, note: tailSkip, idle: true, skipped: true });
  } else {
    push(await once('今日云朵', runTodayCloud, deps));
  }

  // ⑪ 云盘活动面（只读）：许愿 / 奖品 / 推送任务 / 美图备份 / AI通讯邀请。
  // 5 个端点全 GET，没有写口。从 cmcc-plugin 迁来。
  // 与「今日云朵」一样是**读数**，失败不染红整趟。
  if (tailSkip !== '') {
    push({ name: '云盘活动', ok: true, note: tailSkip, idle: true, skipped: true });
  } else {
    push(await once('云盘活动', runCloudActs, deps));
  }
  // ⑫ 许愿码（`National_MakeWish`）：让上游把「能自动推进」的那几条推成完成，拿抽奖码。
  //
  // 与上一步的区别：`云盘活动` 是**只读**（5 个 GET 拼一行），这一步是**写**
  // （`task/auto-advance`）。分开是因为口径不同 —— 只读失败不染红，写口失败要说清哪一条。
  //
  // 注意：只做 `autoAdvanceable` 那几条（上游自己标的）。`clickAdvance` 的**不碰**：
  // 它们要"真的先做那件事"（登录 PC 传文件、去云朵中心签到），点一下不算。
  if (tailSkip !== '') {
    push({ name: '许愿码', ok: true, note: tailSkip, idle: true, skipped: true });
  } else {
    push(await once('许愿码', runWishCodes, depsForced));
  }

  // ⑬ 会员日（`National_MCloudDay`）：读开放状态 + 抽盲盒。
  //
  // 礼品那一格**只到 verify**：`gift/verify` 回 `code:0` 之后页面必弹短信验证码窗，
  // 而 `gift/receive` 的 `smsCode` 是必填 ⇒ 那是用户在产品路径里做的一步（R2）。
  // 插件拿到「有资格」就如实说"去 App 领"，不代填。
  //
  // 活动每月 16 号开，平时 `online`/`blindboxOnline` 都是 false —— 那种日子这一步
  // 只发三发 GET、一行读数，不刷屏。
  const mdSel = selected('mcloudDay');
  if (!mdSel.run) {
    push({
      name: '会员日',
      ok: true,
      note: mdSel.skipNote ?? '',
      idle: true,
      ...(mdSel.skipped === true ? { skipped: true } : {}),
    });
  } else {
    push(await once('会员日', runMCloudDay, depsForced));
  }

  // 注意：`pending` 不是失败：动作做了、服务端还没确认，不能把整趟染红。
  const pendingCount = steps.filter((s) => s.pending === true).length;
  const failed = steps.filter((s) => !s.ok && s.pending !== true);
  const elapsed = Date.now() - started;
  const done = steps.filter((s) => !s.idle && s.pending !== true).length;

  const shape = (r: StepResult): DailyStep => ({
    name: r.name,
    ok: r.ok,
    note: r.note,
    idle: r.idle === true,
    ...(r.skipped === true ? { skipped: true } : {}),
    pending: r.pending === true,
    // 逐行读数也要进运行记录（历史那一页得能看到"该协议族今天看到了什么"），
    // 但**空的就不带** —— 一堆 `lines: []` 会让记录里的每一步长得一样，
    // 而"这一步没有逐行"本身就是信息。
    ...(r.lines && r.lines.length > 0 ? { lines: r.lines } : {}),
    ...(isPlumbing(r.name) ? { plumb: true } : {}),
  });

  if (failed.length === 0) {
    return {
      ok: true,
      note:
        pendingCount > 0
          ? `${steps.length} 步都有结果（${done} 步有动作，${pendingCount} 项等服务端确认，用时 ${(elapsed / 1000).toFixed(1)}s）`
          : `${steps.length} 步全部完成（${done} 步有动作，用时 ${(elapsed / 1000).toFixed(1)}s）`,
      detail,
      detailLevels,
      steps: steps.map(shape),
    };
  }
  return {
    ok: false,
    // 注意：不再把失败的名字串成一句：那是一张表塞进一行话里，
    // 而"哪几步"已经在 `steps` 里、日志里也一行一步了。
    // chip 上显示的就是这一句；不提步数（用户不看那个）
    // 注意：全是「未登录」的时候要说一句 —— 但那句话是**给用户下一步**，
    // 不是解释内部机制（票多长、什么时候到期，他既管不了也不需要知道）。
    // 正常情况下本次运行根本不该走到这里：票由任务自己续（见上面 ① 换票）。
    // 真走到这里 = 自动续票也没成（凭据废了），这时唯一有意义的动作就是重新导入。
    note: (() => {
      const { bad, hard } = stepTally(steps);
      const skipped = bad - hard;
      const base = `${steps.length - bad - pendingCount} 项好了、${hard} 项没成${
        pendingCount > 0 ? `、${pendingCount} 项等服务端确认` : ''
      }${skipped > 0 ? `、${skipped} 项跳过` : ''}`;
      const allLogin = failed.every((x) => /未登录|没登录|90001|凭据过期|票没被认/.test(x.note));
      if (!allLogin) return base;
      return `${base} —— 登录状态失效了，去「账号」页重新导入会话`;
    })(),
    detail,
    detailLevels,
    steps: steps.map(shape),
  };
}
