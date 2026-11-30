// 「日常」单次预算的**唯一口径**（秒）。
//
// 预算托管给面板：这里算出来的是**注册时交给面板的建议**，生效值由面板的
// `tasks.budget_ms` 决定（人在「任务 → ⋯ → 计划 → 单次预算」里改，存
// `override_budget_ms`，插件重载和面板重启都不回退）。
//
// # 为什么上限跟着面板走，而不是自己写死
//
// 写死过一次（600 秒），现场就是「在插件配置里填 900，任务仍按 600 跑」——
// 面板那边其实是 90 分钟，插件夹这一道纯属自伤。现在天花板 = 面板的
// `run.budget_max_ms` 最大值（12 小时），插件不再自己更紧。
//
// 下限 60 秒留着：低于它连一个账号都跑不完，那是填错了（不是「想省时间」）。

/** 面板 `run.budget_max_ms` 的**最大值**（12 小时）。插件侧按它校验，不自己写更小的数。 */
export const MAX_BUDGET_S = 12 * 60 * 60;

/** 一个账号跑不完的最小值：低于它肯定是填错了。 */
export const MIN_BUDGET_S = 60;

/** 没配过时的建议值。多账号 + 任务间间隔，300 秒不够（故障现场 08:05）。 */
export const DEFAULT_BUDGET_S = 600;

/** 把配置里那格（秒）读成毫秒建议值：不认识 / 越下限就用缺省，上限交给面板。 */
export function dailyBudgetMs(store: { getState(k: string): string | null | undefined }): number {
  const raw = store.getState('mcloud.daily.budget_s');
  const n = raw === null || raw === undefined ? NaN : Number(String(raw).trim());
  const sec = Number.isFinite(n) && n >= MIN_BUDGET_S ? Math.round(n) : DEFAULT_BUDGET_S;
  return sec * 1000;
}
