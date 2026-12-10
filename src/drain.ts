// 「一次一步」→「一个函数从头跑到尾」的核心原语。
//
// # 为什么要单独一个文件
//
// 它**不引 host-api**（纯逻辑，只依赖两个类型）—— 这样 Node 里的测试能直接
// import 它。放在 `entries/shared.ts` 里的话，那个文件为了 `http_fetch` / `ws_*`
// 引了 host-api，而 Node 里没有 `host-api` 这个模块 ⇒ 测试进不来 ⇒
// 这个最容易错的原语反而没有测试。
//
// # 它解决什么
//
// 老的 25 条任务里有一半是状态机（签到、领取、任务拓展、App 任务、领小红花、换票），
// 每次触发只推进一步 —— 因为全局执行预算是 2 秒，一次触发发不了几个请求。
// 于是「任务拓展」在面板上表现为一条**永远在跑**的任务，用户看不出它到底做完没有。
//
// 现在任务可以声明长预算（`{ budget_ms }`），就可以在一次触发里连跑多步，
// 直到状态机自己说「没得做了」。面板上就变成「一次运行 = 一条任务 = 一个结果」。
//
// # 为什么这里**没有**时间闸
//
// 以前有 `deadlineMs` + `startedAt`：跑到"还剩多少毫秒"就主动收手。它带来的是
// **纯麻烦**，没有一分好处：
//
// · 两个参数语义相反 —— 调用点传的是「还剩多久」（如 `runStart + 600s - now`），
// 而这里算的是 `now - startedAt`（「已经过了多久」）。前面步骤一多，
// 一进循环就成立 ⇒ **0 步**退出，却还返回 `ok: true`。
// 故障现场的「领小红花：走到时间上限（16166ms / 0 步）」+
// 「直播完成：3/3 个账号好了」就是它：三个号一步没做，日志说全好了。
// · 就算语义写对，它也只会**砍掉本来能做完的步骤**。
//
// 现在只剩一道护栏：`maxSteps`（**步数**，不是时间）。上游可能一直派新活
//（App 任务就是真实例子：做完一条，读数刷新后又冒一条），所以要有上限；
// 走满上限就**如实说没走完**，不假装成功。
//
// 运行时长由**面板的执行预算**管（`register_cron` / `register_route` 的 `budget_ms`），
// 那是外部的、看得见的；插件自己不再叠一层。

import { waitGap, type TaskDeps, type TaskOutcome } from './mcloud/tasks/base.ts';

/**
 * 把一条「一次一步」的状态机在**一次触发里**跑到走完。
 * # 什么时候算「走完」——三个出口，缺一不可
 * 老的状态机**不统一**地表达「做完了」，所以这里认三种信号：
 * | 信号 | 谁用 | 含义 |
 * | `idle: true` | taskExpansion · appTask · exchangeOrder · liveDraw | 「本次运行没得做了 / 已经走完」 |
 * | `skipped: true` | receive · prizes | 「条件不成立，不发请求」 |
 * | `more()` 返回 false | sign（唯一一个） | 调用方自己说「状态里还有没有未完成的段」 |
 * 注意：**`sign` 是那个必须给 `more` 的**：它是「问状态 → 提交 → 回查」三段式，
 * 而**回查那一句才是成败判据**（动作响应会撒谎，见 sign.ts 文件头）。
 * 只调一次的话，签到会被提交出去、然后回查永远不跑 —— 而 `runSign` 提交完
 * 返回的是 `ok: true`，于是整趟会被判成功、落「今天已完成」的标记，
 * 回查**再也**不会发生。签到等于没确认。
 * （这个 bug 是重写时差点漏掉的：老的「一次一步 + 每 15 分钟」结构恰好绕开了它。）
 * # 为什么**没有**步数上限（R15）
 *
 * 这里曾经有一道 `maxSteps`：走满就停。它砍掉的是**本来能做完的活**，而且现场
 * 看不出来 —— 日志上只有"没成"，没有"步数用完了"。
 *
 * 反例：`PLAYAI_MAX_STEPS = 52` 按"每件 8~9 拍"手算，后来给回读加了 4 次重试、
 * 每件多占 4 拍，预算没跟着改 ⇒ **4 件任务做完了、一发奖没抽**。
 *
 * 现在口径：**一步就是一件事**，需要多次检查就在这一步之内循环到底
 * （回读等服务端翻位、轮询生成结果、动作链的多段）。每步的循环都有真实终止条件
 * （拿到终态 / 上游明说失败 / 有上游依据的等待额度用完）。
 * 运行时长由**面板的执行预算**（`budget_ms`）管 —— 那是外部的、用户看得见的。
 *
 * 调用方仍可传 `maxSteps`（例如"这一步就是遍历 N 个市场"，N 是真实的迭代数）；
 * 不传就一直跑到终态。
 */
export async function drain(
  step: (d: TaskDeps) => TaskOutcome | Promise<TaskOutcome>,
  deps: TaskDeps,
  opts: {
    label: string;
    /**
     * 最多走几步。**只在"步数就是真实迭代次数"时给**（例如遍历 N 个市场）；
     * 拿它当"防止跑太久"的护栏是禁止的（见文件头 R15）。
     */
    maxSteps?: number | undefined;
    /**
     * 「状态里还有没做完的段吗」。给了就在每轮**开头**判（除外 ——
     * 总得先跑一次才知道要干嘛）。没给就只认 `idle` / `skipped`。
    */
    more?: () => boolean | Promise<boolean>;
    /**
     * 每步的原始文本（**立刻**回调）。给长状态机用：文件上传、任务重试这些过程
     * 要能在日志里看到，而不是等整趟 drain 结束只剩一句结论。
    */
    onStep?: ((note: string, step: number) => void) | undefined;
    /**
     * 每步之间**随机**隔一会儿（`deps.gapMs`，默认 0.5–2 秒）。
     * 什么时候该开：这一条 drain 的"一步"**就是**一个独立任务时（领取AI豆 是
     * "队列里一条一个请求"）—— 各条之间不该连着打。
     * 什么时候别开：一步只是同一条任务内部的一段（上传→确认→转换），
     * 开了会把整条拉长；那种要按**任务边界**等（见 `appTask.advance`）。
    */
    gap?: boolean | undefined;
  },
): Promise<DrainResult> {
  const notes: string[] = [];
  let steps = 0;
  // 上一步的原始文本。摘要里要带上它 —— 「2 步走完」不告诉任何人发生了什么，
  // 而最后一步的原始文本（「签到完成（回查确认）」）才是那行日志的价值所在。
  let lastNote = '';
  /** 各步带出来的读数（最后一个非空的胜出）。 */
  let lastReading: unknown;
  /** 上一次真正回调出去的 note（连续重复的就不再刷屏）。 */
  let lastShown: string | undefined;

  for (let i = 0; opts.maxSteps === undefined || i < opts.maxSteps; i++) {
    if (i > 0 && opts.gap === true) await waitGap(deps);
    if (i > 0 && opts.more && !(await opts.more())) {
      // 走完就说**最后一步自己的话**，不报"走了几步"：
      // 步数是状态机的实现细节（「10 步走完」），用户要的是"这件事成了没、成了什么"。
      // 一步都没走时才退回一句空结论 —— 那时确实没有可说的。
      return {
        ok: true,
        idle: true,
        steps,
        note: brief(lastNote, opts.label),
        notes,
        reading: lastReading,
      };
    }
    let r: TaskOutcome;
    try {
      r = await step(deps);
    } catch (e) {
      // 状态机设计上不抛；真抛了就是插件自己的 bug，要说出来而不是吞掉
      notes.push(`抛异常：${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, idle: false, steps, note: `${opts.label}：第 ${steps + 1} 步抛异常`, notes, reading: lastReading };
    }
    steps++;
    lastNote = r.note;
    if (r.reading !== undefined && r.reading !== null) lastReading = r.reading;
    notes.push(r.note);
    // 连续重复的**同一句话**只回调一次。
    //
    // 轮询型状态机（aiTools 生成、3D 人偶）会一路回「「AI表情包」还在生成（status=2）
    // —— 等下一轮」，12 次就是 12 行，把整屏刷满而信息量为零。
    // 判据是"与上一句完全相同"：中间隔了别的话就不算重复（那说明状态真的变了）。
    // `notes` 仍然逐条收着 —— 摘要和排查要用。
    if (r.note !== lastShown) {
      lastShown = r.note;
      opts.onStep?.(r.note, steps);
    }
    if (!r.ok && r.pending !== true) {
      return { ok: false, idle: false, steps, note: `${opts.label}：第 ${steps} 步失败 —— ${r.note}`, notes, reading: lastReading };
    }
    if (r.idle || r.skipped) {
      // 两种「不用继续」：`idle`（没得做/已经走完）、`skipped`（条件不成立）。
      // `pending` = 动作做了、等服务端确认 —— 也要停，但**不算失败**。
      return {
        ok: true,
        idle: true,
        pending: r.pending === true,
        steps,
        note: brief(r.note, opts.label),
        notes,
        // **这一格不能漏**：状态机常常"走完最后一步"就 `idle`（门的 rooms 步就是），
        // 而结论正是那一步带回来的。漏了它，调用方拿到 `undefined`，
        // 于是"门明明说在播"却被判成"没在播"。
        reading: lastReading,
      };
    }
  }

  // 走满 `maxSteps`。**区分两种**：调用方还有判据且仍说"还有" ⇒ 没走完，
  // 不许报成功（否则就是"跑了 40 步没做完"却绿灯）。
  if (opts.more !== undefined && (await opts.more())) {
    return {
      ok: false,
      idle: false,
      steps,
      // 没走完要**说出来**（不冒充成功），但说的是"没完"这件事，不是步数。
      note: `${opts.label}：还没完 —— 点「现在跑一次」可以接着走`,
      notes,
      reading: lastReading,
    };
  }

  return {
    ok: true,
    idle: false,
    steps,
    // 注意：这里**不说**"还有没做完的"。已知问题：领取AI豆的队列刚好在第 12 步领空，
    // 而"到上限"和"刚好做完"从这一步看不出区别 —— 于是旧实现每一趟都说"还有没做完的"，
    // 输出与实际队列状态不符。
    // 同样用最后一步自己的话（跑到上限时，它刚做完的那件事就是结论），
    // 但**截短**：这一格要进 runs 表当一行摘要，不能塞整段原始文本。
    note: brief(lastNote ?? '', opts.label),
    notes,
    reading: lastReading,
  };
}

/** 一行摘要的长度上限。超过就不是"一句话"了（是段原始文本/JSON），退回一句结论。 */
const BRIEF_MAX = 40;

function brief(s: string, label: string): string {
  const t = s.trim();
  // 注意：太长就**截短**，绝不能折成「好了」：长 note 往往是"没成"的详情
  // （评审：任务拓展判 `blocked` 那句 60 多字，被折成
  // 「任务拓展：好了」，跑一次记录里写着好了、而备份根本没开）。
  // `好了` 只留给"真的一句都没说"的那一档。
  if (t.length === 0) return `${label}：好了`;
  return t.length > BRIEF_MAX ? `${t.slice(0, BRIEF_MAX - 1)}…` : t;
}

export interface DrainResult {
  ok: boolean;
  /**
   * 各步返回值里带出来的 `reading`（取**最后一个非空**的）。
   * 给"这一拍当场问到的读数"用：它不落盘，只能顺着返回值传到这里。
   */
  reading?: unknown;
  /** 状态机说「没得做 / 已经走完」 */
  idle: boolean;
  /** 动作做了、还在等服务端确认（不是失败） */
  pending?: boolean;
  steps: number;
  /** 一行摘要（进 runs 表的 note） */
  note: string;
  /** 每一步的原始文本（进日志，方便出问题时看清走到哪一步） */
  notes: string[];
}
