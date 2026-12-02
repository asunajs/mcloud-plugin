// 趣玩AI赢好礼（`National_playAI`）的**状态层**：键、形状、读写、逐行账。全部按账号。
//
//
// 第①步只发三发只读请求（`page/getmodule` / `timed/getmodule` / `page/prizes`），
// 把读数落下来。写口（`page/register` / `page/lottery`）在下一轮接 —— 见 `playAi.ts` 文件头。
//
// # 为什么读数与台账分开
//
// `reading` 是**给界面看的最后一份读数**（覆盖写）；
// `state` 是**本次任务的进度**（一次 drain 里跨步活着：读了什么、下一步做什么）。
// 两者混在一起就会"读到一半被界面刷新覆盖掉"。

import type { Store } from '../store/types.ts';
import type { PlayAiModule, PlayAiReading } from './playAi.ts';

/** 本次任务的进度（可恢复：面板一次调用只有 2 秒预算）。 */
export const STATE_PLAYAI = 'mcloud.playai.state';
/**
 * 自动抽奖：`'1'` / `'0'`。**没写过 = 关**。
 *
 * 关着的理由与恢复条件见 `tasks/playAi.ts::shouldDraw` 那段 —— 这里不重复：
 * 两处各写一份理由，改的时候必然漏一处。
 */
export const STATE_PLAYAI_DRAW = 'mcloud.playai.draw';

export function playAiDrawEnabled(store: Pick<Store, 'getState'>): boolean {
  return (store.getState(STATE_PLAYAI_DRAW) ?? '') === '1';
}

export function setPlayAiDrawEnabled(store: Store, on: boolean, nowIso: string): void {
  store.setState(STATE_PLAYAI_DRAW, on ? '1' : '0', nowIso);
}

/** 今天的抽奖账（`{day, drawn, wins}`）—— 上限按天算，同一天再跑也不重置。 */
export const STATE_PLAYAI_DRAW_DAY = 'mcloud.playai.draw.state';

export interface PlayAiDrawDay {
  day: string;
  drawn: number;
  wins: number;
}

export function loadDrawDay(store: Pick<Store, 'getState'>, day: string): PlayAiDrawDay {
  const raw = store.getState(STATE_PLAYAI_DRAW_DAY) ?? '';
  if (raw.trim() !== '') {
    try {
      const v = JSON.parse(raw) as PlayAiDrawDay;
      if (v.day === day && typeof v.drawn === 'number') return v;
    } catch {
      // 坏格当新的一天
    }
  }
  return { day, drawn: 0, wins: 0 };
}

export function saveDrawDay(store: Store, v: PlayAiDrawDay, nowIso: string): void {
  store.setState(STATE_PLAYAI_DRAW_DAY, JSON.stringify(v), nowIso);
}

/** 最后一份读数（给界面/调试页）。 */
export const STATE_PLAYAI_READING = 'mcloud.playai.reading';

export type PlayAiPhase = 'list' | 'register' | 'act' | 'verify' | 'draw' | 'done';

/** 本次任务挑中的那件任务。 */
export interface PlayAiTarget {
  moduleId: string;
  taskId: string;
  /** 短名（上游给的是整句营销词，见 `playAi.shortTaskName`） */
  name: string;
  /** 走哪个动作（`aiAssistant` …）；空串 = 这一件插件不会做，只登记不动作 */
  actionKey: string;
}

export interface PlayAiState {
  /** UTC 日期（与其它族同一口径） */
  day: string;
  phase: PlayAiPhase;
  /** 页面模块与主题模块（原样留 —— 做任务要用 `(moduleId, taskId)` 这对） */
  modules: PlayAiModule[];
  /** 逐行账（给 `DailyStep.lines`）：一族一条、人话 */
  lines: string[];
  /** 本次运行读到的范围（`全部 / 只读`）—— 写进读数，排查时知道"这份读数是怎么来的" */
  at: string;
  /** 本次任务挑中的任务（`register` / `act` / `verify` 三段共用） */
  target?: PlayAiTarget | undefined;
  /**
   * **今天已经点过**的 `(moduleId|taskId)` → 时间。
   * 注意：为什么要记：`register` 的回执零信息，而"点过但没做成"再点一次也不会变
   * （服务端按任务去重，规则成文"相同任务只能获得 1 次"）⇒ 一天点一次就够，
   * 别每趟都拿同一件任务去撞。
  */
  tried?: Record<string, string> | undefined;
  /** 这一趟有没有发过"进活动页"那七条埋点。发过就不再发 —— 它们描述的是"到访"，
   *  每趟重发一遍没有意义（服务端按到访去重）。 */
  entered?: boolean | undefined;
  /** 进页面那一刻的时刻（`pv` 那一条的时间点）。 */
  enteredAt?: string | undefined;
  /** `client` 那三条发过没有。它们要排在**读完模块之后**（实拍顺序），
   *  所以和 `entered` 分开记：一个是"进去"，一个是"读到了"。 */
  clientSent?: boolean | undefined;
  /** 「做完任务回到活动页」那一轮埋点发过没有（`pv` + `cookie` 三条）。 */
  backLogged?: boolean | undefined;
  /** 动作层正在走的那一段（`tokenPkActions.PkAttempt` 的形状）。 */
  attempt?: unknown;
  /**
   * 本次运行已经抽了几次。上限 `PLAYAI_DRAWS_PER_RUN`（=5，与上游每日次数一致）。
   * 注意：「获取到次数就抽」。所以抽完不直接收工，还有次数就回 `draw` 再来一次。
  */
  drawnThisRun?: number | undefined;
  /** 本趟刮过奖的主题模块 id（每模块只刮一次，刮过就不再挑）。 */
  scratchedThisRun?: string[] | undefined;
  /** 本次运行已经回读了几次（见 `verify` 那段的"再读一次"）。 */
  verifyTries?: number | undefined;
  /** 动作那一步**成了没有**。没成的话不必等那 3 秒 —— 服务端不会因为等一会儿就翻位。 */
  actOk?: boolean | undefined;
  /**
   * 本次运行已经做完了**几件**（回读翻位的）。
   * 为什么要记：一趟现在会连做几件（`PLAYAI_TASKS_PER_RUN`），而每件之间要
   * `verify → list` 回到挑任务那一步。不记的话分不清"本次运行做了 3 件"和
   * "绕回 list 又挑了同一件"——后者会无限转（`tried` 只能防"点过的"，
   * 防不住"回读没翻位但也没记进 tried"那条路）。
   * 它与 `tried` 不是一回事：`tried` 是"点过"，这个是"**做成了**"。
  */
  doneCount?: number | undefined;
  /** 本次运行做成的任务名（给逐行账用，一件一行）。 */
  doneNames?: string[] | undefined;
  /** 上报了但服务端没认的那几件（回读没翻位）。末尾汇总用，不逐件写进 `lines`。 */
  pendingNames?: string[] | undefined;
}

export function loadPlayAi(store: Pick<Store, 'getState'>): PlayAiState | null {
  const raw = store.getState(STATE_PLAYAI) ?? '';
  if (raw.trim() === '') return null;
  try {
    const v = JSON.parse(raw) as PlayAiState;
    if (typeof v.day !== 'string' || typeof v.phase !== 'string') return null;
    return v;
  } catch {
    return null;
  }
}

export function savePlayAi(store: Store, st: PlayAiState, nowIso: string): void {
  store.setState(STATE_PLAYAI, JSON.stringify(st), nowIso);
}

export function newPlayAi(day: string, at: string): PlayAiState {
  return { day, phase: 'list', modules: [], lines: [], at };
}

/** 取走本次运行的逐行并清空（`dailyRun` 用它组 `DailyStep.lines`）。 */
/**
 * 取走本次运行的**结论行**。
 *
 * 只有结论进 info：做了几件、几件服务端没认、抽到什么。
 * 逐件的"准备做 / 已上报 / 回读还没翻位"是**过程**，走 `note`（debug）。
 *
 * 为什么在这里合并而不是每件写一行：用户要的是"这一趟成了没有"，
 * 不是任务流水。参考实现也是这个口径（`网盘签到成功` / `本月复活奖励已领取，跳过`）。
 */
/**
 * 收走这一趟的逐行账，并给一句**能当结论**的话。
 *
 * 为什么要单独给 `conclusion`：`drain` 最后一句 `note` 可能是**过程句**
 * （「回读还没翻位」）—— 把它当结论会印出一行 `info`，既不是成功也不是失败，
 * 用户看了不知道要干嘛。结论只能来自账本（做成几件 / 几件查不到）。
 */
export function takePlayAiSummary(
  store: Store,
  nowIso: string,
): { lines: string[]; conclusion: string } {
  const st = loadPlayAi(store);
  if (st === null) return { lines: [], conclusion: '' };
  const lines: string[] = [];
  const bits: string[] = [];

  const done = st.doneNames ?? [];
  const pending = st.pendingNames ?? [];
  if (done.length > 0) {
    lines.push(`做完了 ${done.length} 件：${done.join('、')}`);
    bits.push(`做完了 ${done.length} 件`);
  }
  // 「服务端还没认」是内部黑话：用户不知道"认"是什么、也不知道该怎么办。
  // 实情是**动作已经做了、等满了实测上界（68 秒）那边仍未把这个号标成完成**。
  //
  // **不留"下次再看"**：插件不保证会跑第二次。这一趟等到底、查不到就说查不到。
  if (pending.length > 0) {
    lines.push(
      `${pending.length} 件已经做了、等了 68 秒仍未确认完成（${pending.join('、')}）—— 这次查不到`,
    );
    bits.push(`${pending.length} 件这次查不到`);
  }
  // 主题模块的刮刮乐（每模块一次）—— 奖品在 `lines` 里逐条列，这里只说个数
  const scratched = st.scratchedThisRun ?? [];
  if (scratched.length > 0) bits.push(`刮了 ${scratched.length} 个主题模块`);
  // 本趟一件都没做（攒够了 / 没得做）：不写"没做"，那已经在别处说过。
  lines.push(...st.lines);

  savePlayAi(store, { ...st, lines: [], doneNames: [], pendingNames: [] }, nowIso);
  return { lines, conclusion: bits.join('，') };
}

/** 只要逐行账（结论由调用方自己拼时用）。 */
export function takePlayAiLines(store: Store, nowIso: string): string[] {
  return takePlayAiSummary(store, nowIso).lines;
}

/**
 * 这句是不是**过程**（不是结果）。
 *
 * 过程句不能当结论：`drain` 把最后一步的 `note` 当收尾句，而最后一步可能正停在
 * 「回读还没翻位」这种中间态上 —— 印成 `info` 会让人以为"插件报了个没头没尾的错"。
 */
export function isPlayAiProcessNote(note: string): boolean {
  return /回读还没翻位|正在做…|动作链走了 \d+ 步还没走完|^「[^」]+」已登记$/.test(note);
}

// 读数

export interface PlayAiSnapshot {
  at: string;
  ok: boolean;
  /** 送给界面的那一行（`3 个模块 · 18 件任务 · 2 件可做 …`） */
  line: string;
  reading: PlayAiReading | null;
  /** 读失败时的原因（成功时是空串） */
  error: string;
}

export function loadPlayAiSnapshot(store: Pick<Store, 'getState'>): PlayAiSnapshot | null {
  const raw = store.getState(STATE_PLAYAI_READING) ?? '';
  if (raw.trim() === '') return null;
  try {
    return JSON.parse(raw) as PlayAiSnapshot;
  } catch {
    return null;
  }
}

export function savePlayAiSnapshot(store: Store, snap: PlayAiSnapshot, nowIso: string): void {
  store.setState(STATE_PLAYAI_READING, JSON.stringify(snap), nowIso);
}
