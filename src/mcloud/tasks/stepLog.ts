/**
 * 日志行的两个小工具（三块任务页共用）。
 *
 * 形状照参考实现（`mcloud-sign` 的 logger 有 `start/success/fail` 三种类型）：
 * `成功 签到` / `跳过 领取AI豆 —— 今天没有可领的` / `失败 领取AI豆 —— <真原因>`。
 */

/**
 * 这一步的 `note` 里有没有重复行首的信息。
 * 各步的 `note` 是给**运行记录**写的（那一行里没有步骤名，所以自带 `签到：`、
 * 还带 `第 1 步失败 —— `）。进了日志，行首已经有「失败 签到 —— 」，再抄一遍就是
 * `失败 签到 —— 签到：第 1 步失败 —— …`（同一件事说两遍）。
 */
export function trimNote(name: string, note: string): string {
  let t = note;
  // 名字可能带括注（`App 任务矩阵（只看）`），而 `note` 里写的是不带的那半截
  for (const n of [name, name.split('（')[0] ?? name]) {
    const pre = `${n}：`;
    if (t.startsWith(pre)) {
      t = t.slice(pre.length);
      break;
    }
  }
  // 还有一种重复：`note` 里的前缀是名字的**一部分**（`消息推送：…` vs
  // 名字 `消息推送奖励（问状态）`）。这种也要剥，否则一行里同一个词出现两次。
  const lead = /^([^：]{2,12})：/.exec(t);
  if (lead !== null && name.includes(lead[1] ?? '')) t = t.slice(lead[0].length);
  t = t.replace(/^(第 )?\d+ 步(失败|走完) —— /, '');
  // 传输层那句 `code=500 msg=2025年无云朵记录` 是给排查用的，日志里说人话：
  // 有 msg 就**只留 msg**，没有就老实说"只给了个编号"。
  //
  // 不写「服务端说：」这个前缀 —— 整条链除了用户自己，只有移动云盘会说话，
  // 加个主语等于每行都重复一遍谁在说。用户要的是那句话本身。
  const raw = /^code=(-?\d+)(?: msg=(.*))?$/.exec(t.trim());
  if (raw !== null) {
    const msg = (raw[2] ?? '').trim();
    t = msg === '' ? `没给原因（编号 ${raw[1]}）` : msg;
  }
  // `（服务端回 {"code":0,"msg":"success",…}）` → `（确认了）`
  t = t.replace(/（服务端回 \{[^）]*\}）/g, '（确认了）');
  return t.trim();
}

/**
 * 「走到步数上限，下一次接着走」—— 它不是成功，也不是失败（多段任务的一口气）。
 * 标成「成功」会让人以为那一步真的做完了。
 */
export function stepCap(note: string): boolean {
  // 注意：两种写法都认：`drain` 现在说的是「本次运行走到第 N 步就停了」，
  // 旧记录里还是「走到步数上限」。只认一种的话，改文案那天起
  // 「未完」会静默变回「成功」——而这两件事对用户意思相反。
  return (
    note.includes('步数上限') ||
    /走到第 \d+ 步就停了/.test(note) ||
    note.includes('还有没做完的')
  );
}

/**
 * **给用户看的一行**。用户只需要两件事：成了没有、没成是什么原因。
 * # 为什么不是「成功/跳过/未完/失败 + 步数」
 * 验证：「12 步是啥意思，用户只需要知道成功与否，失败是啥原因」。
 * 所以：
 * · 一行一个**他认得的任务**（签到 / 领取AI豆 / …），名字在前、结论在后；
 * · 结论直接说**结果**：`签到：网盘签到成功` / `复活卡：2025年无云朵记录`
 *   —— 不写「没成 —— <原因>」那种三段式（成没成由级别表达）；
 * · 「本次运行走到第 N 步就停了」这种内部机制**不写**——它是"还没做完"，
 * 说成「成了（还有没做完的）」就够了；
 * · **管道步骤**（换票 / 凭据续期）成功时**一行都不写**：用户不需要知道
 * 插件内部换了张票。只有它**失败**时才出现 —— 那时它是"为什么后面全没成"的原因。
 * 返回 `null` = 这一行不该出现在用户的日志里（运行记录里仍然有，排查用）。
 */
/**
 * 内部管道步骤：用户不需要知道"插件换了张票"。
 * 注意：只有**这里**知道哪些算管道；界面读的是运行记录里的 `plumb` 标记。
 */
const PLUMBING = ['换票', '凭据续期'];

/**
 * 这一步该用什么级别 —— 由**步骤本身**决定，不靠解析文本。
 *
 * 为什么：句子里已经不写"没成"了（见 `userLine`），再拿 `/没成/` 去判级别就判不出来。
 * 而且文本解析本来就脆：换个说法就漏判，`lineLevel()` 里那堆正则就是证据。
 * 用户行只有三种状态，一一对上即可。
 */
export function stepLevel(step: {
  ok: boolean;
  idle?: boolean | undefined;
  pending?: boolean | undefined;
  skipped?: boolean | undefined;
}): LineLevel {
  // 动作做了、但**上游没确认完成** ⇒ `warn`，不是 `info`。
  //
  // 判据照参考实现（`mcloud-sign` 的 `runVerdict` 给 `partial` 时用 `logger.warn`）：
  // 「发了请求」和「这件事真的成了」是两回事。只标 info 的话，用户看到一片正常的白字，
  // 而任务其实没做成 —— 那比报错更糟，因为他不会去补。
  //
  // 不是 `fail`：插件该做的都做了，重试也未必成（上游异步/跨月）。黄色是"你要看一眼"。
  if (step.pending === true) return 'warn';
  if (!step.ok) return 'fail';
  if (step.idle === true || step.skipped === true) return 'debug'; // 没做事，不占 info
  return 'success';
}

/** 这一步是不是内部管道（`userLine` 与运行记录都用它）。 */
export function isPlumbing(name: string): boolean {
  return PLUMBING.some((p) => name.startsWith(p));
}

/**
 * 同一趟日志里，**同一句解释只说一遍**。
 * 为什么：有些后缀是"整个账号族共用一个事实"，比如
 * `领小红花没开（要先在服务端那边开启）` —— 服务端那个开关不按账号分，
 * 三个账号连着三行把同一句解释抄三遍，读起来很啰嗦。
 * 第一次带解释，后面只留结论（`领小红花没开`）。
 * 注意：只对**下面这几个固定后缀**生效，不做"任意重复就去重" —— 那会把
 * `签到：今天已经签过了` 这种"每个账号各说一次才对"的行也吃掉。
 */
const ONCE_HINTS = ['（要先在服务端那边开启）'];

/** 把已经说过一次的解释去掉（`seen` 由调用方按**一趟运行**持有）。 */
export function onceHint(line: string, seen: Set<string>): string {
  for (const h of ONCE_HINTS) {
    if (!line.includes(h)) continue;
    if (seen.has(h)) return line.replace(h, '');
    seen.add(h);
  }
  return line;
}

export function userLine(step: {
  name: string;
  ok: boolean;
  idle?: boolean | undefined;
  pending?: boolean | undefined;
  note: string;
}): string | null {
  if (isPlumbing(step.name) && step.ok) return null; // 内部的事，成了就不提
  const why = trimNote(step.name, step.note);
  // 「签到翻倍 / 复活卡」是**每月一次**的事：已经做过之后，后面每趟都只是一句
  // 状态，不该在日志里反复出现（mcloud / mcloud-sign 也不会每趟都跑）。
  if (/^(签到翻倍|复活卡)$/.test(step.name) && /(这个月|本月)/.test(why)) return null;
  // 不写"成了/成功/跳过"这种抽象词（验证：「成了是啥啊」）——
  // 直接把这一步**发生了什么**说出来。
  //
  // 失败也**不写"没成 —— <原因>"**：那是"评价 + 转折 + 理由"三段式，
  // 读起来像机器在念报告。直接给**结果**：
  //   写 `领取AI豆：2025年无云朵记录`
  //   不写 `领取AI豆：没成 —— 服务端说 2025年无云朵记录`（评价 + 转折 + 主语，全是多余的）
  // 成没成由**级别**（红/灰）表达，不靠在句子里复述一遍。
  if (step.pending === true) return `${step.name}：${why === '' ? '等服务端确认' : why}`;
  // 失败也不带「没成」二字：`App 任务：请前往移动云盘手动完成` 已经说清了，
  // 前面再挂个"没成"只是复述一遍"这件事没做成"，而用户要的是"我该干什么"。
  if (!step.ok) return `${step.name}：${why === '' ? '没拿到原因（这次连错都没报）' : why}`;
  return `${step.name}：${why === '' ? '好了' : why}`;
}

/**
 * 用户日志的**着色类型**。与面板的 `start/success/fail/debug` 对齐。
 *
 * 规则只有一条：**根因失败**才红（`fail`）；被根因拖下水的步骤
 * （"还没有网页会话"）只是 `debug` —— 否则一个票过期会刷十几行红字，
 * 用户根本看不出哪一行才是真正要处理的。
 */
export type LineLevel = 'debug' | 'info' | 'success' | 'warn' | 'error' | 'fail' | 'fatal';

/**
 * 「本次运行没领到东西」的原因 —— 决定日志是普通信息还是**警告**。
 * 「**已经领取过不是错误；没有口令、口令错误才是错误**」。
 * 注意：以前不分：只要没领到就一律警告。于是「这个号今天已经领过了」也报警 ——
 * 而那是**正常收尾**：口令是共享的，一个号领过之后，后续运行当然没得领。
 * 一天里大部分趟次都长这样，警告就变成了噪声。
 */
export type IdleReason = 'already' | 'none' | 'invalid' | 'other';

export function idleReason(note: string): IdleReason {
  const t = String(note ?? '');
  // 先判「坏口令」：它可能同时带着「没领到」的说法，别被后面那条吃掉。
  if (/口令无效|无效口令|200108/.test(t)) return 'invalid';
  // 「没有口令」是**错误**：该抓没抓到、或者池子空着。
  // 「门没问出来」同属这一档：问不出"现在谁在播"，后面就抓不到任何有效口令 ——
  // 那是环境/上游的问题，不是"今天没播"这种正常收尾。判成 other 会被涂成白字，
  // 而它恰恰是最该看一眼的那条。
  if (/没有口令|没捡到|没有能用的|池里 0 条|门没问出来/.test(t)) return 'none';
  // 「已经领过」是**正常收尾**，不是错误。
  if (/已跑完|口令没变|都是这个号领过的|不重复领|已领过/.test(t)) return 'already';
  return 'other';
}

/**
 * 从**一行文本**猜级别。只给"没有步骤对象"的地方用（逐行读数、旧记录回放）。
 *
 * ⚠ 新增的用户行请走 `stepLevel(step)` —— 它按步骤成败判，不猜文本。
 * 句子里已经不再写「没成」了，所以这里**不能**靠那个词判红（判不出来）；
 * 下面这些是"说得出口的坏消息"的特征词，覆盖不到的情况会落到 `info`。
 */
export function lineLevel(line: string): LineLevel {
  // 级联失败：根因（换票 / 凭据续期）已经单独一行 fail
  if (/还没有网页会话|上面「换票」|没有会话|未登录|90001|票没被认/.test(line)) {
    return 'debug';
  }
  // 先判这两类**有专门口径**的，别被下面的通用坏消息词抢走：
  //
  // ①「本次没发请求」= 本次运行一步没发。原因不同，颜色不同：
  //    · 已经领过 ⇒ 正常收尾（灰）；
  //    · 没有口令 / 口令无效 ⇒ 是**错误**（黄）。
  //    也不能因为后面引用了此前的「领到 N 朵」就涂成绿色 ——
  //    此前成功不能作为本次运行的依据。
  if (line.includes('本次没发请求')) {
    const why = idleReason(line);
    return why === 'none' || why === 'invalid' ? 'warn' : 'debug';
  }
  // ②「需手动」是这一族的**正常收尾**（那一步插件本来就做不了，只能由人在 App 里点），
  //    不是异常。涂成黄色会让人以为出了岔子，而它每次都这样 ——
  //    天天黄的东西等于没有信号。info，不是 warn。
  if (/需手动|手动完成|需前往|需要你|手动打开|这一步我们做不了/.test(line)) return 'info';

  // 明确的坏消息：上游拒绝 / 发不出去 / 拿不到
  if (/被拒|拒绝|失败|发不出去|拿不到|过期|无效|不对|不够|超时|连不上/.test(line)) {
    return 'fail';
  }

  // 读数 / 状态：这些不是"本次运行做成了什么"，别涂成 success。
  // mcloud-sign 的日志里这类行是 info 或 debug，不是 success。
  if (
    /（只看）|快照|问状态|流水|本月排名|已开启|有效期|剩余|当前云朵|今日云朵|今日获得|登录账号|过期时间|已完成 \d+ 条|另有 \d+ 条/.test(
      line,
    )
  ) {
    return 'info';
  }

  // 「今日已签到」是状态，不是本次运行又做成了一次（参考 mcloud-sign 的 info）。
  if (/已签到|已经签到/.test(line)) return 'info';

  // success 的口径：**做了事情 + 明确拿到奖励**。
  // 只有「成功」两个字不算 —— 签到成功、分享成功、领取请求成功都只是"动作发出去了"，
  // 没有拿到东西就不能涂成 success。
  const gotReward =
    /(领到|领取到|获得|中奖|抽到|成功获得|兑换成功.*【)/.test(line) &&
    !/未获得|没获得|没领到|未领到/.test(line);
  if (gotReward) return 'success';

  // 「没有要清理的文件」「没有可领的」这类**没做事**的收尾句，不是结果也不是错。
  if (/跳过|已经|已领|没有可|没有要|没有能|无需|今天|未开启|没开|不发|不领|没问过|走完|做完了|暂无|无待领取|无可领|无.*可领|都领过了/.test(line)) {
    return 'debug';
  }
  // 其余是普通信息，不是成功 —— 这就是"大部分日志都是 success"的根因。
  return 'info';
}

/** 级联失败的那一行改成"跳过"：不要每行都把根因抄一遍。 */
export function lineText(line: string): string {
  if (line.includes('还没有网页会话') || line.includes('上面「换票」')) {
    // 取「步骤名：」之前那段。**不再依赖「没成 ——」这个形状** ——
    // 句子里已经不写它了（见 `userLine`），照旧按它匹配会一个都改不掉。
    const m = /^([^：]+)：/.exec(line);
    if (m !== null) return `${m[1]}：跳过（没有网页会话）`;
  }
  return line;
}

/**
 * 段尾的口径：`bad` 是全部没成的步数，`hard` 是**根因**（不是级联）。
 * 一个票过期会拖垮十步；段尾写「11 项没成」会让人以为要做 11 件事，
 * 实际只有「换票」那一件。分开报才读得懂。
 */
export function stepTally(steps: { ok: boolean; pending?: boolean; note: string }[]): {
  bad: number;
  hard: number;
} {
  const failed = steps.filter((x) => !x.ok && x.pending !== true);
  const hard = failed.filter(
    (x) => !/还没有网页会话|上面「换票」|没有会话|未登录|90001|票没被认/.test(x.note),
  ).length;
  return { bad: failed.length, hard };
}
