// 「日常」这条任务的**状态键与读数字形**。
//
// # 为什么单独一个文件
//
// 写它的是 `entries/daily.ts`（插件入口，引 `host-api`），读它的是
// `mcloud/routes.ts`（路由层，**故意不引 host-api** —— 见 routes.ts 文件头，
// 那样它才能在 Node 里被测）。
//
// 如果 routes.ts 直接从 entries/ 里 import 这两个键，就会把 host-api 一起拖进来，
// 于是路由层再也测不了。键名与形状放这里，两边各自 import 这个文件。


import type { Store } from '../store/types.ts';

/**
 * 「今天已经整趟成功」的标记（值是 UTC 日期）的**裸键**。
 * 注意：用它之前先问一句：**这个标记属于某一个账号吗？** 属于 ⇒ 用
 * {@link dailyDoneKey} / {@link dailyLastKey}（按账号分），不要直接用裸键。
 * 为什么要分：这两个标记原来是全局的，于是多账号下
 * 账号 A 跑完日常 → 落 `done_date = 今天`
 * 账号 B 的日常 → 看到"今天跑过了" ⇒ **整个被跳过**
 * 也就是**第二个账号的日常一次都不跑**，而界面显示"今天已完成"（看着是对的）。
 * 见 F-050。
 */
export const DAILY_DONE_KEY = 'mcloud.daily.done_date';

/** 最近一次运行的**每一步结果**（见 `DailyRun`）的裸键。 */
export const DAILY_LAST_KEY = 'mcloud.daily.last_run';

// 注意：这两个键**按账号分** —— 但分法在 `store/scope.ts`：构造出来的 account store 会把
// 按账号的键落到当前账号的袋里。所以这里就是键名本身，不需要再包一层。
// （曾经有 `dailyDoneKey(store)` 这种"拼账号 id"的助手，现在删掉了 ——
// 留着会让"分账号"出现两个来源，而两个来源迟早不一致。）

/** 一趟里的一个步骤。 */
export interface DailyStep {
  /** 步骤名（人话，直接显示在界面上） */
  name: string;
  ok: boolean;
  note: string;
  /** 这一步什么都没做（条件不成立）—— 界面据此把它显示成灰色而不是绿勾 */
  idle: boolean;
  /**
   * 该协议族本次没有执行（开关关闭 / 调试只选了其他族）。
   * 必须与 `idle` 区分：`idle` 是执行了但没有可做事项，属于正常结果；
   * `skipped` 是本次运行未轮到它，不是结果。两者 `ok` 都为 true，
   * 只按 `ok` 渲染会把「未执行」显示成「已完成」。
   */
  skipped?: boolean;
  /** 动作做了、等服务端确认（不是失败；界面不要打红） */
  pending?: boolean;
  /**
   * 这一步**逐行**给用户看的话（一行一个用户认得的条目）。
   * 为什么要有它：有些族的结果不是一句话，而是一张表 —— 红包派对一条任务一行
   * （`已完成: 每日签到` / `需手动完成: 在云手机里安装应用 (无云手机)`），
   * 把它们凝成一句「3 条做了、2 条要手动」就把用户真正要看的那几行丢了。
   * 注意：独立于 `drain` 的 `notes`：那是**每一步的原始文本**（内部机制，走 debug），
   * 这里是**给用户看的行**（与参照实现的日志同格）。
   * 运行记录里带上它们，历史那一页才看得到"该协议族今天看到了什么"。
  */
  lines?: string[];
  /**
   * 与 `lines` 一一对应的级别（'' = 没给，按 `lineLevel` 兜底猜）。
   * 步骤本身知道成没成，就该直接给它 —— 从句子里反推漏一个词，
   * 失败那一行就变成白字（比文案难看严重得多）。
   */
  lineLevels?: string[];
}

/**
 * 一次运行的结果。**这是「按一次运行组织的日志」的落点**：
 * 面板的环形日志是滚动窗口，而运行的结果是一条读数。
 */
export interface DailyRun {
  at: string;
  ok: boolean;
  /** 一行摘要 */
  note: string;
  steps: DailyStep[];
}

/**
 * 读最近一次运行。没有过就返回 `null`（不是空对象 —— 界面要能分清
 * 「还没跑过」和「跑了但没步骤」）。
 */
export function readDailyRun(store: Pick<Store, 'getState'>): DailyRun | null {
  const raw = store.getState(DAILY_LAST_KEY);
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    const v = JSON.parse(raw) as DailyRun;
    if (typeof v !== 'object' || v === null || !Array.isArray(v.steps)) return null;
    return v;
  } catch {
    // 库里那段 JSON 坏了（手改过库 / 老版本写的）⇒ 当作"还没跑过"，
    // 而不是让整个读数接口 500（那会让界面全白）
    return null;
  }
}
