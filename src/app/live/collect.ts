// 获取口令：**整趟只执行一次**（门 → 小红书 → 听弹幕）。
//
// 注意：这一支**不按账号分**：口令是共享资源，一个账号听到所有人都能用；
// 分着听就是 3 倍请求、3 倍时间，还重复撞同一批弹幕。
// 用的是**第一个账号**的凭据（换票/门/WS 都要一张票，随便哪张都行）。

import { drain } from '../../drain.ts';
import { runAuthRefresh } from '../../mcloud/authRefresh.ts';
import { capNote, hostNativeTls } from '../../mcloud/hostCap.ts';
import { KOULING_ANCHOR, loadFreshPool, loadPoolFrom, stopScraping, validCount } from '../../mcloud/koulingPool.ts';
import { maskCode, traceStep } from '../../mcloud/liveTrace.ts';
import { logBoth } from '../../mcloud/log.ts';
import { labelOf, resolveTaskAccounts } from '../../mcloud/taskAccounts.ts';
import type { RunStep } from '../../mcloud/runLog.ts';
import { rawStoreOf } from '../../store/scope.ts';
import type { TaskDeps, TaskOutcome } from '../../mcloud/tasks/base.ts';
import { runLiveGate } from '../../mcloud/tasks/liveGateTask.ts';
import { clearListenCooldown, clearListenState, loadListenSeconds, runLiveListen } from '../../mcloud/tasks/liveListen.ts';
import type { ListenDeps } from '../../mcloud/tasks/liveListen.ts';
import { runLiveRoom } from '../../mcloud/tasks/liveRoom.ts';
import { verifyCode, type VerifyOutcome } from '../../mcloud/tasks/liveVerify.ts';
import { userLine } from '../../mcloud/tasks/stepLog.ts';
import { logTo } from '../../ports/log.ts';
import type { LiveCtx } from './ctx.ts';

/** 一趟直播。 */
/**
 * 整趟**只执行一次**：获取口令（门 → 小红书 → 听弹幕）。
 * 注意： **口令是共享的**：一个账号听到，所有账号都能拿去领（
 * 「一个听到其他人就能用了」）。所以这一支**不按账号分**，也不该把听窗口的
 * 预算按账号摊 —— 那样 3 个账号就是 3 倍请求、3 倍时间，还会重复撞同一批弹幕。
 * 用**第一个账号**的凭据（换票/门/WS 都要一张票，随便哪张都行）。
 */

/**
 * 把一次验证的领取记进本次运行的账。
 * 只记**真领到**的（`valid` 且有账号）：无效口令本来就没进账，`unknown` 连
 * 谁验的都没有 —— 记进去会让收尾把没发生的事算成发生。
 */
function noteClaimed(
  claimed: Map<string, { codes: string[]; gained: number }>,
  v: VerifyOutcome,
  code: string,
): void {
  for (const c of v.claims) {
    if (c.state !== 'valid' || c.account === '') continue;
    const acc = claimed.get(c.account) ?? { codes: [], gained: 0 };
    acc.codes.push(code);
    acc.gained += c.gained ?? 0;
    claimed.set(c.account, acc);
  }
}

/** 听弹幕要的 deps：在 TaskDeps 上加**全局**的长连接与弹幕回调。 */
function listenDeps(ctx: LiveCtx, deps: TaskDeps): ListenDeps {
  return {
    ...deps,
    host: ctx.host,
    // 照 mcloud-sign：`[WS] 弹幕: ...` 只放 debug —— 用户能看到听到了什么，
    // 又不至于把正常日志刷成 info。
    onDanmaku: (text) => logBoth(ctx.store, 'debug', `弹幕：${text}`, new Date().toISOString()),
    // 进池是一条**结论**（比弹幕原文有用）：用 info，让它在日志里看得见。
    onPoolNote: (text) => logBoth(ctx.store, 'info', text, new Date().toISOString()),
  };
}

export async function collectOnce(
  ctx: LiveCtx,
  deps: TaskDeps,
  runStartMs: number,
  /**
 * 用哪一份账号选择去验（要与 `forEachTaskAccount` 同一档，否则「谁验的」
 * 和收尾的账号 id 对不上，验证时的进账就并不进那个号的账里）。
 */
  mode: 'auto' | 'manual' = 'auto',
): Promise<{
  steps: RunStep[];
  detail: string[];
  ok: boolean;
  note: string;
  stopped: boolean;
  /** 验证阶段**真的领到了**的账号 → 本次运行的条数与进账（给收尾用）。 */
  verified: Map<string, { codes: string[]; gained: number }>;
}> {
  const store = ctx.store;
  const host = ctx.host;
  const steps: RunStep[] = [];
  const step = async (name: string, fn: () => TaskOutcome | Promise<TaskOutcome>): Promise<TaskOutcome> => {
    // 注意：追踪在**这一处**记录：获取口令阶段每一步都经过这里，确保没有遗漏。
    // 注意：时刻用**真实的现在**（F-137 第 3 条同一条口径）：`deps.nowIso` 是一次 run
    // 里冻结的同一个值，环里每一行都长一个时刻就失去"带时刻"的意义了。
    const t0 = Date.now();
    const traceAt = () => new Date().toISOString();
    try {
      const r = await fn();
      steps.push({ name, ok: r.ok, note: r.note, idle: r.idle === true });
      traceStep(deps.store, traceAt(), 'collect/' + name, r.note, { ok: r.ok, ms: Date.now() - t0 });
      return r;
    } catch (e) {
      const note = `抛异常 ${e instanceof Error ? e.message : String(e)}`;
      steps.push({ name, ok: false, note, idle: false });
      traceStep(deps.store, traceAt(), 'collect/' + name, note, { ok: false, ms: Date.now() - t0 });
      return { ok: false, note };
    }
  };
  /**
 * 验证阶段**真的领到了**的账号 → 本次运行的条数与进账。
 * 注意：验证就是领取（领就是验）。所以后面「领取」那一段说「没发请求」时，
 * 不代表这个号本次运行没做事 —— 收尾要把这里的账算进去。
 * 故障现场：小号验证时领了 2 次共 10 朵，收尾只报最后一次的 5 朵、
 * 还算成「2/3 个账号好了」。
 */
  const claimed = new Map<string, { codes: string[]; gained: number }>();
  const done = (ok: boolean, note: string, stopped = false) => ({
    steps,
    detail: steps.map((s) => userLine(s)).filter((x): x is string => x !== null),
    ok,
    note,
    stopped,
    verified: claimed,
    // 听口令那一支不发领取请求 ⇒ 这里明确"没做事"，收尾统计不算"好了"
    didWork: false,
  });

  logBoth(store, 'start', '直播口令：开始查开播', deps.nowIso);

  // ⓪ 原生 token 先判一次：到期自动续；不新鲜时门和 WS 都会一起失败。
  const auth = await step('凭据续期', async () => await runAuthRefresh(deps));
  // 管道步骤成功时不进用户日志；这里给排查留一行 debug，证明自动判过。
  logTo('debug', `凭据续期：${auth.note}`);

  // ⓪ 先问一次**这个面板构建支不支持直播**。
  //
  // 为什么放在最前面：不支持的时候，后面每一条（门、小红书、弹幕）都会
  // 以同一条 TLS 报错收场，而那条报错用户改不了、也看不懂。
  // 问一次、记住、然后**什么都不做** —— 一天两次的机会不该花在注定失败的路上。
  const cap = await hostNativeTls(deps.store, deps.nowIso, deps.transport);
  if (cap.verdict === 'no') {
    // 注意：这里不再单独 `error()` 一次：这一段会由下面的段尾统一印成**一行** error
    // （同一句话说三遍比说一遍糟 —— 见 F-097 的同一条口径）。
    steps.push({ name: '这个面板能不能直播', ok: false, note: capNote(cap.verdict), idle: false });
    return done(false, capNote(cap.verdict), true);
  }

  // ① 先验开播 —— 没开播时抓到的口令一定是无效的，所以"先验开播"是判据，不是限制。
  const gateOut = await drain(runLiveGate, deps, {
    label: '有没有开播',
  });
  // 门的结论**只从这一拍的返回值取**（`gateOut.reading`）。
  // 不读任何存下来的副本：那份迟早会过期，而"现在谁在播"是上游每刻都能现答的。
  // 只有口令才落盘（那是用户自己攒的业务数据）。
  const gate = (gateOut.reading ?? null) as { active?: boolean; liveCount?: number } | null;
  const liveCount = gate === null ? 0 : Number(gate.liveCount ?? 0);

  // 门自己失败 ⇒ **这一趟到此为止**。
  //
  // 以前这里是"警告一句、继续试"（照参考实现 `hasActiveLiveRoom` 的写法：
  // 验证失败返回 true，怕因临时故障漏掉口令）。代价是：门都问不出来的时候，
  // 后面照样去打小红书、照样去听弹幕，日志上是一串注定拿不到东西的请求，
  // 而真正的原因（门为什么失败）被埋在后面那堆噪声里。
  //
  // 判据只有一条：**没有"现在在播"这个前提，就不该去听**。抓到的口令一定无效
  // （口令当场才有效），小红书也只是一次无谓的抓取。门失败要**说出来**，
  // 不是拿下游的一堆空跑盖住它。
  if (!gateOut.ok) {
    steps.push({ name: '有没有开播', ok: false, note: gateOut.note, idle: false });
    return done(false, `门没问出来：${gateOut.note}`, true);
  } else if (gate === null || gate.active !== true) {
    steps.push({
      name: '有没有开播',
      ok: true,
      idle: true,
      note:
        liveCount === 0
          ? '今天没有直播（谁都没在播）'
          : `有 ${liveCount} 间在播，但没有一间是「${KOULING_ANCHOR}」的`,
    });
    return done(true, '没在播 —— 不听，也不看小红书', true);
  } else {
    steps.push({
      name: '有没有开播',
      ok: true,
      idle: false,
      note: `「${KOULING_ANCHOR}」开播了（${liveCount} 间在播）`,
    });
    logBoth(
      store,
      'start',
      `开播了，先看小红书，再听弹幕（窗口 ${loadListenSeconds(deps.store)} 秒）`,
      deps.nowIso,
    );
    // 注意：门刚说"在播" ⇒ 把此前留下的冷却清掉。冷却的本意是"没在播就别反复探门"，
    // 它是**与门的结论绑着**的；上一趟的冷却可能还挂着（能一睡到下一场），
    // 矛盾时信**新的**门。不清的话，下面的听弹幕循环第一拍就被过期冷却
    // `idle` 收手 —— 一场在播的直播被一个过期的"没在播"跳过（F-145）。
    // 清错了也没事：roomBeat 会自己发现没聊天室、把冷却重新种回去（自愈）。
    if (clearListenCooldown(deps.store, deps.nowIso)) {
      logTo('debug', '上一轮的「没在听」冷却与本次门的结论矛盾 —— 已清，照常听');
    }
  }

  // ② 小红书（公开 GET，封控要求 ≥30 分钟一次）
  // 先单独打一行“开始看”，否则这一枪慢/被限流时用户只看到听弹幕，
  // 会以为根本没请求小红书。
  logBoth(store, 'start', '小红书：开始看口令发布方主页', deps.nowIso);
  const xhsAt = Date.now();
  const xhs = await step('小红书主页口令', async () => await runLiveRoom(deps));
  logBoth(store, 'debug', `小红书：这一步用了 ${Math.round((Date.now() - xhsAt) / 1000)} 秒`, deps.nowIso);

  // ②' **拿到就验**（第 3 条「获取到口令就用账号验证是否可用」）。
  //
  // 为什么不能攒着等窗口结束：小红书往往一次就给两条，攒着不验就要**空听满窗口**
  // （最坏 600 秒）才动，而「够 2 条就不听」这条判据也就永远不成立。
  // 为什么「领」就是「验」：一条口令的唯一判据就是拿去领一次 —— 上游回 `claimed` 或
  // `alreadyClaimed` 都算有效（「已使用也算有效」）。
  const liveAccounts = resolveTaskAccounts(rawStoreOf(ctx.store), '直播', mode);
  const afterXhs = loadFreshPool(deps.store, Date.parse(deps.nowIso)).pool;
  const toVerify = afterXhs.codes.filter((c) => c.state === 'unknown' && c.firstSeenMs >= runStartMs);
  if (toVerify.length > 0) {
    logBoth(store, 'start', `先验 ${toVerify.length} 条口令（领就是验，不等窗口）`, deps.nowIso);
    for (const one of toVerify) {
      const v = await verifyCode(deps, liveAccounts, one.value);
      noteClaimed(claimed, v, one.value);
      // 「谁验的」要写出来：「应该记录操作者账号」
      const by = v.by === '' ? '' : `（${labelOf(store, v.by)} 验的）`;
      const say = v.state === 'valid' ? '有效' : v.state === 'invalid' ? '无效' : '没结论';
      logBoth(
        store,
        v.state === 'invalid' ? 'warn' : v.state === 'valid' ? 'success' : 'info',
        `验「${one.value}」：${say}${by} —— ${v.note}`,
        deps.nowIso,
      );
      steps.push({ name: `验口令「${one.value}」`, ok: v.state !== 'invalid', note: `${say}${by}`, idle: false });
    }
  }

  // ③ 听弹幕 —— 池里够 2 条有效就不听了（再听只是重复撞同一批）
  const poolNow = loadFreshPool(deps.store, Date.parse(deps.nowIso)).pool;
  const enough = stopScraping(poolNow);
  if (enough) {
    steps.push({
      name: '听弹幕',
      ok: true,
      idle: true,
      note: `手里已经有 ${validCount(poolNow)} 条能用的口令，不用再听`,
    });
    return done(true, '口令够了，没再听');
  }

  let frames = 0;
  let listenNote = '';
  let listenPushed = false;
  /** 为什么提前不听了（够 2 条有效）—— 要有话说，别让用户以为被截断。 */
  let listenStop = '';
  /** 本次运行已经拿去验过的口令（同一个口令不重复验：重复领只会回 200112）。 */
  const verified = new Set<string>();
  /**
   * 正在后台验证的口令。**验证与听弹幕并行**：验一条要十几秒（读余额→埋点→
   * 进房→口令→复活花→回读），串着等就是十几秒不收弹幕 —— 而那正是口令
   * 一条接一条发的时候，串行等于主动丢帧。
   *
   * 这里只记"谁在跑"，收尾时统一等；验出结论就写进池（`verifyCode` 自己写）。
   */
  const pending: Array<Promise<void>> = [];
  // **新的一趟，从头听**：清掉上一次留下的进度。
  //
  // 进度只活在进程内存里（见 `liveListen.loadListenState` 那段说明），但同一进程
  // 里连着跑两趟时它还在 —— 上一趟收尾在 `listen`/`done`，这一趟读回来就会
  // 以为"已经在听"，然后一拍都不发。口令池该跨趟保留，执行状态不该。
  clearListenState(deps.store, deps.nowIso);
  const ld = listenDeps(ctx, deps);
  // 听满用户设的窗口。**不按账号数扣减**：
  // 原来那套"25 秒/号 + 10 秒底"的预留，本意是给后面的领取留时间，代价却是
  // 把听弹幕本身截短 —— 预算一紧张，`Math.max(0, 预算 − 预留)` 直接落到 0，
  // 循环一次都不进，日志写成「听了 0 拍」，看起来像"压根没去听"。
  // 窗口该多长是用户设的（`listen_seconds`），预算够不够由面板那条任务自己管，
  // 不该在"听"这一步替"领"做减法。
  const listenDeadline = runStartMs + loadListenSeconds(deps.store) * 1000;
  while (Date.now() < listenDeadline) {
    // 注意：这里**不能**用 `step()`：它每拍都往 `steps` 里塞一条，30 拍就是 30 行
    // 「听弹幕：正在听…」——用户看到的是刷屏，不是进度。只在收尾时落一条。
    let r: TaskOutcome;
    try {
      r = await runLiveListen(ld);
    } catch (e) {
      const note = `抛异常 ${e instanceof Error ? e.message : String(e)}`;
      steps.push({ name: '听弹幕', ok: false, note, idle: false });
      listenPushed = true;
      break;
    }
    listenNote = r.note;
    if (!r.ok || r.idle) {
      steps.push({ name: '听弹幕', ok: r.ok, note: r.note, idle: r.idle === true });
      listenPushed = true;
      break;
    }
    frames++;
    // 注意：**每拍都要判"够了没有"**。原先只在"开始听之前"判一次 `stopScraping`，
    // 于是明明已经听到 2 条能用的口令，还要**空听满 600 秒**才去领
    // （–14:52 故障现场：听了 600 秒，池里 2 条口令却在 14:52 才动）。
    // 两件事都要在这里断：
    // ① 已经有 2 条**验证过**的口令 ⇒ 再听只是重复撞同一批弹幕；
    // ② 出现了**新的、还没验过**的口令 ⇒ 立刻停下，拿去领就是验证，
    // 不用等窗口结束（「获取到一条口令就立刻测试」）。
    const tickPet = loadPoolFrom(deps.store, Date.parse(deps.nowIso)).pool;
    if (stopScraping(tickPet)) {
      listenStop = `已经有 ${validCount(tickPet)} 条能用的口令，不再听`;
      break;
    }
    // 听到一条**还没验过**的口令 ⇒ **当场拿去领一次**（领就是验证），
    // 然后**接着听** —— 不能因为"来了一条"就收工：口令无效时仍需继续监听其他口令，
    // 否则本次运行会白听。
    const fresh = tickPet.codes.find(
      (c) => c.state !== 'invalid' && c.state !== 'valid' && c.firstSeenMs >= runStartMs && !verified.has(c.value),
    );
    if (fresh !== undefined) {
      verified.add(fresh.value);
      logBoth(store, 'start', `听到口令「${fresh.value}」—— 后台去验证，继续听`, deps.nowIso);
      // **不 await**：验证那十几秒里监听要接着跑（口令往往一条接一条发）。
      // 结论由 `verifyCode` 自己写回池子，这里只负责把日志说清楚。
      const code = fresh.value;
      pending.push(
        (async () => {
          try {
            // 和小红书那条同一个函数（口径：听到的与主页给的**一样对待**）。
            const v = await verifyCode(deps, liveAccounts, code);
            noteClaimed(claimed, v, code);
            const by = v.by === '' ? '' : `（${labelOf(store, v.by)} 验的）`;
            const say = v.state === 'valid' ? '有效' : v.state === 'invalid' ? '无效' : '没结论';
            logBoth(
              store,
              v.state === 'invalid' ? 'warn' : v.state === 'valid' ? 'success' : 'info',
              `验证「${code}」：${say}${by} —— ${v.note}`,
              deps.nowIso,
            );
            // 追踪环里记**脱敏**的：口令原文会留在池里（那是业务数据），
            // 环是"上一趟走到哪"的快照，没必要再存一份明文。
            traceStep(
              deps.store,
              new Date().toISOString(),
              'collect/verify',
              maskCode(code) + ' → ' + say + by,
              { ok: v.state === 'valid' },
            );
          } catch (e) {
            // 一条验失败不该把整趟拖垮：它没验成，池里那条还是 unknown，
            // 收尾时按"待验证"如实说。
            logBoth(
              store,
              'warn',
              `验证「${code}」没跑完：${e instanceof Error ? e.message : String(e)}`,
              deps.nowIso,
            );
          }
        })(),
      );
      // 注意：这里**不 break**：继续听，直到"够 2 条有效"或听满窗口。
      continue;
    }
    // 长连接是同步循环，不在这里打点的话界面上整段时间一行日志都没有 ——
    // 用户只能看到一个「跑着呢 70s」，以为卡死了。每 5 拍报一次进度。
    if (frames === 1 || frames % 5 === 0) {
      logBoth(
        store,
        'debug',
        `听弹幕中：第 ${frames} 拍（已听约 ${Math.round((Date.now() - runStartMs) / 1000)} 秒）`,
        deps.nowIso,
      );
    }
  }
  if (frames > 0 && !listenPushed) {
    steps.push({
      name: '听弹幕',
      ok: true,
      note: listenStop !== '' ? `${listenStop}（听了 ${frames} 拍）` : listenNote || `听了 ${frames} 轮`,
      idle: false,
    });
  }
  // 收尾前把后台那几条验证等完 —— 不等的话，"池里有几条有效的"会读到半截：
  // 验证刚打出去、结论还没写回池子。等待本身不占日志，也不重发请求。
  if (pending.length > 0) {
    logBoth(store, 'debug', `等 ${pending.length} 条后台验证收尾`, deps.nowIso);
    await Promise.all(pending);
  }
  const after = loadPoolFrom(deps.store, Date.parse(deps.nowIso)).pool;
  const valid = validCount(after);
  // 注意：未知 ≠ 无效：池里的 unknown 就是“抓到了但还没验过”，验证的唯一途径
  // 就是拿去领（mcloud-sign 也是这么做）。只要还有非无效候选，就该继续；
  // 否则会把刚听到的口令永远晾在池里。
  const candidates = after.codes.filter((c) => c.state !== 'invalid');
  if (candidates.length === 0) {
    return done(false, `没捡到能用的口令（听了 ${frames} 拍）`, true);
  }
  return done(
    true,
    valid > 0
      ? `池里现在有 ${valid} 条已验证的口令`
      : `池里现在有 ${candidates.length} 条待验证口令（拿去领就会验）`,
  );
}
