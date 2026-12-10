// 签到族任务共用的底座。
//
// 「共用」的范围刻意很窄：**只有管道**（会话检查 → 构造 → 发送 → cookie 回写 → 落盘）。
// **解析和判定一律各写各的** —— 原实现在这点上吃过亏：上游不同端点的 `result`
// 形状不同（数组 / 以 group 为键的对象），写一个「两种都吃」的兼容解析器，
// 等上游改形状时该链路**不会响**。所以底座只把「发出去、收回来」这段收掉，
// 每个任务自己决定「收回来的是什么意思」。
//
// 另一件事是**错过太久的不可逆动作不做**：原实现的任务表给每条任务标了
// catch-up / skip 两种语义（`docs/task-inventory.md`）：
// - 签到、领豆、翻倍 → catch-up（晚了也补做，上游自己有幂等）
// - 用复活卡 → **skip**（不可逆，晚了就别补）
// 本底座把这条做成 `skipIfLaterThanMs` + payload 里的 `lateMs`。
// 注意：手动触发时 `lateMs` 是**负数**（面板的已知问题，见 F-001）——
// 负数一律当「手动」处理，不参与跳过判断，否则点了「立即执行」反而什么都不做。


import { callOnce, mergeCookieJar } from '../client.ts';
import type { CallResult, Transport } from '../client.ts';
import type { SignInEnvelope } from '../envelope.ts';
/**
 * 注意：`WsFrame` 来自宿主 API 的**类型声明**（`src/host-api.d.ts`）——
 * 它描述的是宿主返回的形状，插件这边不自己另立一份（两处定义必然漂移）。
 */
import type { WsFrame } from '../../ports/ws.ts';
import { io } from '../../ports/io.ts';
import { CLIENT_QUERY, EP_METHOD, REFERER_SIGN_IN, SHOW_LOADING, buildH5Request, resolveUrl } from '../h5.ts';
import type { EndpointName } from '../h5.ts';
import { SESSION_KEY, loadSession, saveSession } from '../../store/types.ts';
import type { Session, Store } from '../../store/types.ts';
import type { AccountStore } from '../../store/scope.ts';
import { jwtExpiry } from '../session.ts';
import { exchangeOnce } from '../tokenGate.ts';
import type { SessionRecipe } from '../h5session.ts';

/**
 * 宿主的长连接那一族（`ws_*`）。**注入式**的理由与 `transport` 一样：
 * 插件里注入真的（`host-api` 的 `ws_open` 等），Node 测试里注入桩 ——
 * 否则"听弹幕"该链路在 Node 里根本跑不动（Node 没有宿主 API，适配器也只给桩）。
 * 注意：它**不进 `TaskDeps`**：只有听弹幕那一个任务要它（[`ListenDeps`]），
 * 塞进公共 deps 会让"宿主必须提供长连接"变成所有任务的隐含前提。
 */
export type { HostWs } from '../../ports/ws.ts';
import type { HostWs } from '../../ports/ws.ts';

/**
 * 业务主机的基址（`baseUrl` 空串 / 全空白 = 用真主机）。
 * 注意：不能写 `` `${deps.baseUrl ?? HOST}/ycloud/…` ``：`??` 只挡 `undefined`，
 * **空串会拼出相对 URL**，宿主那边报 `bad uri: /ycloud/… is missing scheme` ——
 * 而这句话在界面上看起来像"上游坏了"，其实是插件自身没给主机（F-081 故障现场）。
 * `h5.ts::resolveUrl` 早就是 `base ? … : …`，这里只是把同一条口径收成一处。
 */
export function hostBase(deps: { baseUrl?: string | undefined }, fallback: string): string {
  const b = (deps.baseUrl ?? '').trim();
  return b === '' ? fallback : b.replace(/\/+$/, '');
}


export interface TaskDeps {
  /** 构造时绑定的账号 store —— 账号不能在任务里换。 */
  store: AccountStore;
  transport: Transport;
  /** 当前时刻（ISO），注入是为了测试可复现 */
  nowIso: string;
  /** 覆盖上游基址（指到 mock 用）；空 = 用真地址 */
  baseUrl?: string | undefined;
  /** payload 里的 `lateMs`：本次触发比计划晚了多久（负数 = 手动触发，见 F-001） */
  lateMs?: number | undefined;
  /**
   * **调试运行**：忽略**所有用户开关**（任务开关 / 账号停用 / 代抽…）。
   * 注意：「哪里的配置都不能影响调试，调试是只读账号信息，
   * 不读其他开关」。所以调试页跑的时候，凡是"用户配的开关"一律当开。
   * 但**凭据、幂等、串行、间隔**这些不是开关，照旧。
  */
  force?: boolean | undefined;
  /**
   * 取当前毫秒时刻。**注入**是为了让"等待"能在测试里用假时钟跑 ——
   * 真等 20 秒的测试没人会跑。不注入就用 `Date.now()`。
  */
  nowMs?: (() => number) | undefined;
  /**
   * 自旋一小会儿（毫秒级等待用，沙箱里没有计时器）。
   * 注入的理由同上：测试里换成"把假时钟往前推"。
  */
  spin?: (() => void) | undefined;
  /**
   * 睡一会儿（**异步**）。领域层不许直接用引擎的计时器（R3：面板引擎里没有它），
   * 所以由组合根注入：面板侧接宿主的 `sleep`，Node 侧接自己的计时器。
   * 没注入时退回推进时钟（见 `waitMs`）。
   */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** 动作做完到复查上游之间等多久（毫秒）。默认 5 秒；测试传 0。 */
  settleMs?: number | undefined;
  /**
   * **两个任务之间的随机间隔**（毫秒区间，闭区间）。`undefined` = 不等
   * （手搓 deps 的测试就是这一档，不会莫名变慢；生产由 `taskDeps()` 给
   * `[500, 2000]`）。
   * 为什么要随机：固定间隔本身就是个"指纹"。而同一批任务连着打，间隔只有
   * 一次 RTT（验证 33–677ms），看起来就像机器在刷。
  */
  gapMs?: [number, number] | undefined;
  /**
   * **本次运行允许链上自旋等待多久**（毫秒）。`undefined` = 30 秒（`MAX_SPIN_MS`）。
   * 兑换链的"等到窗口/等到整点"用两档判：超过它就停靠（`idle`，交给下一次触发），
   * 没超过就自旋到点。定时那一趟是**一小时一拍 + 提前醒**（并集 cron + lead_ms），
   * 面板在窗口前 60~300 秒就派发、且整点没有第二拍 —— 入口已经决定"本次运行就是
   * 来等窗口的"，所以把整趟预算（减 10 秒余量）传进来，链内自旋到点。
   * 路由/干跑那类**交互**调用不给这一格 ⇒ 仍是 30 秒，不占着调用线程干等。
   * 注意：2026-11-17 之前这里没有这一格：链内恒用 30 秒判，而定时触发的缺口最小
   * 也有 40 秒 ⇒ 每次定时触发都停在 `warm-1`「交给下一次触发」，而下一次触发
   * 是下一个计划整点 —— 定时兑换一单都发不出去（findings F-145）。
  */
  waitBudgetMs?: number | undefined;
  /**
   * **手动档**：`true` ⇒ 链内**不按整点窗口等**，当场把这一单走到底（停在哪就如实报）。
   *
   * 「立即兑换」这个动作的语义是"现在就发"，不是"排到整点再发"。整点窗口
   * （`planWindowWait` / `planFireWait`）是**抢兑**的时序约束：它服务于
   * "压着整点那一枪"，而手动点击本来就不在整点上 —— 套上窗口只会让点击
   * 之后停在 `warm-1`「还没到窗口」并零请求退出，界面再把它说成"结束"，
   * 看起来像点了没反应。
   *
   * 只有定时那一趟（`exchangeRun`）该给 `false`/不填：它是被调度器按
   * `整点并集 cron + lead` 提前叫醒的，本来就该等到窗口。
   */
  immediate?: boolean | undefined;
}

/**
 * 睡一会儿（领域层唯一入口）。
 *
 * 走 `io().sleep`：那是**端口**，面板侧接宿主的 `sleep`、Node 侧接自己的计时器。
 * 领域层不直接碰引擎计时器（R3：面板引擎里没有它）。
 * 端口还没装（纯函数单测之类）时退化成"推进时钟"：等待变瞬时，而不是炸掉。
 */
async function hostSleep(ms: number): Promise<void> {
  let impl: { sleep(ms: number): Promise<void> } | undefined;
  try {
    impl = io();
  } catch {
    impl = undefined; // 端口没装：不睡
  }
  if (impl !== undefined) await impl.sleep(ms);
}

/** 默认的任务间随机间隔（毫秒）。**至少 500ms，最多 2000ms**。 */
export const DEFAULT_GAP_MS: readonly [number, number] = [500, 2000];

/**
 * 抽一个间隔毫秒数。
 * 注意：**缺省就是默认间隔，不是"不等"**：`undefined` 表示"调用方没想这件事"，
 * 而没想这件事的后果是"连着打上游"。所以默认走 `DEFAULT_GAP_MS`；
 * 真要关掉必须显式传 `[0, 0]`（测试就是这么写的）。
 * 这就是"不要假设未来不会发生"——将来新加的任务/入口不写这一格，也会被限速。
 */
export function gapDelayMs(deps: TaskDeps): number {
  const [lo, hi] = deps.gapMs ?? DEFAULT_GAP_MS;
  if (!(hi > 0) || hi < lo) return 0;
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

/** 在两个任务之间等一个**随机**间隔，返回等了多少毫秒（0 = 没等）。 */
export async function waitGap(deps: TaskDeps): Promise<number> {
  const ms = gapDelayMs(deps);
  if (ms > 0) await waitMs(deps, ms);
  return ms;
}

/** 取当前毫秒时刻（没注入就用真时钟）。 */
export function depsNowMs(deps: TaskDeps): number {
  return (deps.nowMs ?? Date.now)();
}

/**
 * 等一会儿（真 sleep，`await`）。
 *
 * # 为什么不是忙等
 *
 * 早先这里（以及调用它的 `spin`）是 `while (Date.now() - t0 < 2) {}` 自旋，理由是
 * 「面板是同步沙箱，没有计时器」—— 那适用于 llrt。现在插件跑 node/bun，
 * 引擎的计时器一直都有，而自旋会**占满事件循环**：host 的日志 flush 定时器停摆，
 * 等待期间一条日志都发不出去，长任务看起来像卡死（2026-12-07 实测 9 秒自旋，
 * 400ms 的 flush 零次触发）。
 *
 * # 等多久由调用方决定，这里不夹
 *
 * 曾经有过一道 `Math.min(ms, 10_000)` 的硬上限，理由是"会把执行预算吃光"。
 * 那个理由站不住：**预算的边界是面板给的 `budget_ms`**（日常缺省 600 秒，上限 12 小时），
 * 面板的看门狗按 `start + budget_ms` 判定。插件自己再夹一个 10 秒，等于**替上游砍掉
 * 本来能等到的结果** —— 而"等不到"和"不给等"是两件事。
 *
 * 真要保护预算，那是调用方的事：它知道这一趟还有多少活要干、这一步值不值得等。
 * 这里只负责"等这么久"。
 */
export async function waitMs(deps: TaskDeps, ms: number): Promise<void> {
  if (!(ms > 0)) return;
  // 注意：**钟不走就撤**。
  //
  // 单测注入假时钟（`nowMs`）+ `spin`：等待的语义是「把时钟往前拨」，一秒真时间都不花。
  // 所以这里按「时钟推进」判定，而不是按「有没有注入」：连续若干轮读到的还是同一个时刻
  // ⇒ 这个等待没有意义（假时钟没人推进 / 真时钟卡住），直接返回，别把用例挂死。
  const start = depsNowMs(deps);
  const end = start + ms;
  // 判据是「**时钟会不会自己走**」，不是「有没有注入」。
  //
  // · 注入了 `nowMs` ⇒ 时钟由调用方控制（单测的假钟）：只能靠 `spin` 推，睡觉没用，
  //   因为睡的是真时间、假钟一秒都不动。推不动就撤（连续读到同一时刻）。
  // · 没注入 ⇒ 真时钟：睡 20ms 再看一眼，事件循环照常转（日志能冲、请求能收发）。
  const fakeClock = deps.nowMs !== undefined;
  let frozen = 0;
  while (depsNowMs(deps) < end) {
    if (fakeClock) {
      deps.spin?.();
      if (depsNowMs(deps) === start) {
        frozen += 1;
        if (frozen > 5) return;
      }
      continue;
    }
    const left = Math.min(20, Math.max(1, end - depsNowMs(deps)));
    // 没注入 `sleep` ⇒ 退回**推进时钟**（`spin`）。
    // 不在这里直接调引擎计时器：领域层碰它就是 R3 违规（面板引擎里没有它），
    // 而"这一层不睡"比"这一层偷偷睡"更容易发现 —— 组合根漏注入时，
    // 表现是等待变成瞬时返回，而不是某个引擎上炸掉。
    if (deps.sleep !== undefined) await deps.sleep(left);
    else await hostSleep(left);
  }
}

export interface TaskOutcome {
  ok: boolean;
  /** 一行结果，进 runs 表的 note */
  note: string;
  /** 是否因为「错过太久」而主动跳过（不是失败） */
  skipped?: boolean;
  /**
   * 该次**什么都没做**（开关关着 / 已经跑完 / 没料）——
   * 调用方据此决定要不要记一笔 run。不标的话，"关着"会每 5 分钟刷一行噪声。
  */
  idle?: boolean;
  /** 动作做了、但还在等服务端确认（不是失败，也不该染红整趟）。 */
  pending?: boolean;
  /**
   * 这一拍**当场问到**的读数（只在本次调用内有效）。
   *
   * 有些事实是"上游每刻都能现答"的（比如直播门：现在谁在播），把它们存进
   * state 只会造出一个迟早过期的副本。这类结果就随返回值走 —— 谁要谁当场拿，
   * 拿不到就是没问，而不是"上次读到的那份"。
   */
  reading?: unknown;
}

export interface TaskSpec {
  /** 任务名，进日志 */
  task: string;
  /** 端点名（`EP` / `EP_METHOD` 的表键） */
  endpoint: EndpointName;
  /** 方法；默认按 `EP_METHOD` 表 */
  method?: 'GET' | 'POST';
  /** 追加到 URL 的 query（**不含** `?`）；`infoV3`/`startSignIn` 用 `CLIENT_QUERY` */
  query?: string | undefined;
  /** POST body（字符串） */
  body?: string | undefined;
  contentType?: string | undefined;
  isDeviceId?: boolean | undefined;
  /** `activityid` 用的市场名；默认 `sign_in_3`（签到页那一族） */
  marketName?: string | undefined;
  /** 快照落盘的 state 键（不落盘就不传） */
  stateKey?: string | undefined;
  /** 比计划晚超过这么多毫秒就**不做**（只给不可逆动作用）。负数/缺省 = 总是做 */
  skipIfLaterThanMs?: number | undefined;
  /**
   * 把**文案骗人的**上游失败码翻成人话（返回 `undefined` = 不翻，照原始文本报）。
   * 为什么需要它：`receiveV3` 的 615 回的是「活动太火爆啦，兑换失败」——
   * 那句话让人以为是限流，而抓包实证（`app-signin-samples.txt` §4.2）说它是
   * **请求没带 `deviceId`**；614 是 `deviceId` 内容无效，文案是「锁定失败」。
   * 照原始文本报的后果：一个**参数错误**被当成**瞬时失败**，于是无限重试。
  */
  explainFail?: ((env: SignInEnvelope | undefined, raw: string) => string | undefined) | undefined;
  /**
   * 上游回的**错误**里有些其实是"已经完成了"（例如复活卡的「已领取」）。
   * 给一个判据，命中时算成功、并把这个判据的说明写进 note。
   * 不这么做的后果：面板里每天多一条红，而实际上什么都没坏。
  */
  okWhenError?: ((error: string) => boolean) | undefined;
  /** 90001（票不认）时是否换一张票并重发本请求。只给幂等动作开启。 */
  replayOnAuthError?: boolean | undefined;
  /** 换票后按新会话重算请求字段；`deviceId` 同时出现在 query 与 body 时必须提供。 */
  retryRequest?: ((session: Session) => {
    query?: string | undefined;
    body?: string | undefined;
    isDeviceId?: boolean | undefined;
  }) | undefined;
  /** 换票用哪一页的配方；默认 `sign-in`。 */
  recipe?: SessionRecipe | undefined;
}

/** 落盘的失败原因的键前缀。 */
export const ERR_PREFIX = 'mcloud.last_error.';

/**
 * 跑了没成 / 跳过，都要写一份「最近一次怎么回事」——否则界面只能显示「失败」。
 * 靠 `note` 就够的事不再额外存（`runs` 表里已经有全量历史）。
 */
export function recordError(store: Store, task: string, note: string, nowIso: string): void {
  store.setState(`${ERR_PREFIX}${task}`, `${note} @ ${nowIso}`, nowIso);
}

export function clearError(store: Store, task: string, nowIso: string): void {
  store.setState(`${ERR_PREFIX}${task}`, '', nowIso);
}

/** 会话 → 请求头那几项。 */
export function sessionHeaders(s: Session): {
  jwt: string | undefined;
  deviceId: string | undefined;
  userAgent: string | undefined;
  cookie: string | undefined;
} {
  return { jwt: s.jwt, deviceId: s.deviceId, userAgent: s.userAgent, cookie: s.cookie };
}

/**
 * 执行一个任务：管道共用，判定交给调用方。
 * `judge` 拿到成功响应的信封，返回 `{ok, note, snapshot}`；
 * `snapshot` 会原样 JSON 落到 `spec.stateKey`（给界面/后续步骤读）。
 */
export async function runTask(
  deps: TaskDeps,
  spec: TaskSpec,
  judge: (env: SignInEnvelope, res: CallResult) => { ok: boolean; note: string; snapshot?: unknown },
): Promise<TaskOutcome> {
  // ① 错过太久就不做（只对不可逆动作设了这个阈值；手动触发的负数不算「晚」）
  const late = deps.lateMs ?? 0;
  if (spec.skipIfLaterThanMs !== undefined && late > spec.skipIfLaterThanMs) {
    const mins = Math.round(late / 60000);
    const note = `错过太久（晚了 ${mins} 分钟，阈值 ${Math.round(spec.skipIfLaterThanMs / 60000)} 分钟）→ 主动跳过`;
    recordError(deps.store, spec.task, note, deps.nowIso);
    return { ok: true, skipped: true, note };
  }

  // ② 没有会话就别打上游
  const session = loadSession(deps.store);
  if (!session) {
    const note = '还没有网页会话 —— 上面「换票」那一步说了原因';
    recordError(deps.store, spec.task, note, deps.nowIso);
    return { ok: false, note };
  }

  // ③ 构造（含签名）
  const method = spec.method ?? EP_METHOD[spec.endpoint] ?? 'GET';
  const url = resolveUrl(spec.endpoint, deps.baseUrl) + (spec.query ? `?${spec.query}` : '');
  const req = buildH5Request({
    url,
    method,
    body: spec.body,
    contentType: spec.contentType,
    referer: REFERER_SIGN_IN,
    showLoading: SHOW_LOADING,
    isDeviceId: spec.isDeviceId ?? method === 'POST',
    saltKey: 1,
    marketName: spec.marketName,
    session: sessionHeaders(session),
  });

  // ④ 发（一次调用只发一个请求 —— 执行预算只有 2000ms，见 README）
  let res = await callOnce(deps.transport, req);

  // ④b 票失效就换一张再发一次（用户无感）。只对 90001 且本步可安全重放时做；
  // 写类动作由 spec.replayOnAuthError 显式开启，默认不重放，避免重复下单/重复领取。
  if (!res.ok && res.env?.code === 90001 && spec.replayOnAuthError === true) {
    const gate = await exchangeOnce(deps, spec.recipe ?? 'sign-in');
    if (gate.ok) {
      const fresh = loadSession(deps.store);
      if (fresh) {
        const patch = spec.retryRequest?.(fresh) ?? {};
        const retryUrl = resolveUrl(spec.endpoint, deps.baseUrl)
          + ((patch.query ?? spec.query) ? `?${patch.query ?? spec.query}` : '');
        const retryReq = buildH5Request({
          url: retryUrl,
          method,
          body: patch.body ?? spec.body,
          contentType: spec.contentType,
          referer: REFERER_SIGN_IN,
          showLoading: SHOW_LOADING,
          isDeviceId: patch.isDeviceId ?? spec.isDeviceId ?? method === 'POST',
          saltKey: 1,
          marketName: spec.marketName,
          session: sessionHeaders(fresh),
        });
        res = await callOnce(deps.transport, retryReq);
      }
    }
  }

  // ⑤ 上游同时给的 cookie 要并回去（会话续期就靠这个）
  if (res.setCookies.length > 0) {
    const latest = loadSession(deps.store) ?? session;
    saveSession(
      deps.store,
      { ...latest, cookie: mergeCookieJar(latest.cookie, res.setCookies) },
      deps.nowIso,
    );
  }

  if (!res.ok) {
    // 注意：上游有些失败**文案是骗人的**：`receiveV3` 的 615 回「活动太火爆啦」，
    // 看着像限流，实际是**请求没带 `deviceId`**（另有 614 = `deviceId` 内容无效）。
    // 按原始文本归类会把"参数问题"当成"过一会儿再试"，于是重试到天荒地老也不成。
    // 所以给任务一个口子，把这类码翻成人话 —— 翻不了就照原始文本报（不猜）。
    const explained = spec.explainFail?.(res.env, res.error ?? '');
    if (explained !== undefined) {
      recordError(deps.store, spec.task, explained, deps.nowIso);
      return { ok: false, note: explained };
    }
    var note = res.error ?? '未知失败';
    // 注意：`90001` 在所有任务里长一个样（「未登录」），而它有两种完全不同的原因：
    // ① 手机端凭据（JWT）真的过期了 ⇒ 重新导入会话就好；
    // ② 这一环要的那张票过期了（H5 的 `jwttoken`）⇒ 同一句话，但重新拿票即可。
    // 不区分的话，用户看到的是"8 项没成 · 未登录"，只能猜。
    if (res.env?.code === 90001) {
      const exp = jwtExpiry(deps.store, deps.nowIso);
      // ISO → 本地 `H:MM`（只给人看，别把整串 ISO 糊到日志里）
      const clock = (iso: string): string => {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '刚才';
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      };
      note =
        exp !== null && exp.expired
          ? `凭据过期了（今天 ${clock(exp.atIso)} 就到期）—— 去「账号」页重新导入会话`
          : '这一环要的票没被认（不是账号被踢）—— 重新导入会话最快';
    }
    // 「上游说失败，其实是已经做过了」这一类：算完成，但把上游原始文本留在 note 里
    if (spec.okWhenError?.(note)) {
      clearError(deps.store, spec.task, deps.nowIso);
      // 注意：这句话是给**用户**看的：不写 `okWhenError` 这种代码里的名字，
      // 也不把 `code=500 msg=…` 原样糊上去（那是传输层的形状）。
      const plain = note.replace(/^code=(-?\d+)(?: msg=(.*))?$/, (_m, _c, msg: string | undefined) =>
        msg === undefined || msg.trim() === '' ? '' : msg.trim(),
      );
      return { ok: true, note: plain === '' ? '已经做过了' : `已经做过了（${plain}）` };
    }
    recordError(deps.store, spec.task, note, deps.nowIso);
    return { ok: false, note };
  }

  // ⑥ 判定（各任务自己的事）+ 落盘
  const verdict = judge(res.env as SignInEnvelope, res);
  if (verdict.snapshot !== undefined && spec.stateKey) {
    deps.store.setState(spec.stateKey, JSON.stringify({ at: deps.nowIso, lateMs: late, value: verdict.snapshot }), deps.nowIso);
  }
  if (verdict.ok) clearError(deps.store, spec.task, deps.nowIso);
  else recordError(deps.store, spec.task, verdict.note, deps.nowIso);
  return { ok: verdict.ok, note: verdict.note };
}

/** 常用：`infoV3`/`startSignIn` 那一族的 query（`client=app`，有设备号时再带一个）。 */
export function clientQuery(deviceId?: string | undefined): string {
  return deviceId ? `${CLIENT_QUERY}&deviceId=${encodeURIComponent(deviceId)}` : CLIENT_QUERY;
}

export { SESSION_KEY };
