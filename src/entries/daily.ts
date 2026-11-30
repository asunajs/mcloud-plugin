// 插件 \`mcloud-daily\` —— 用户可见任务「日常」。
//
// 这个文件只做三件事：建 store / 建 transport、把面板「插件配置」并进 state、
// 注册任务（名字 + cron + 预算）。**编排**（逐账号跑、日志、运行记录、推送、卡片摘要）
// 在 \`src/app/daily/run.ts\` —— 原来这些都挤在这里，一条链要翻 300 行。
//
// 业务口径（每一步做什么、为什么这么切）见 \`docs/task-state.md\`；
// "每一趟都照跑、不讲今天跑过了"的来由在 run.ts 里。

// 三条任务的开场是同一套（建 store → 并配置 → 算预算 → 注册 → 写卡片），见 ./register.ts。
import { registerTask } from './register.ts';
import { dailyBudgetMs } from '../mcloud/dailyBudget.ts';
import { runDailyTask } from '../app/daily/run.ts';

// 预算托管给面板（口径见 ../mcloud/dailyBudget.ts 的文件头）：
// 这里报的只是注册时的建议值，生效值由面板的 `tasks.budget_ms` 决定。

await registerTask({
  plugin: 'mcloud-daily',
  name: '日常',
  // 这是插件**建议**的排期。真正跑几次、几点跑由面板（用户）决定 ——
  // 用户可能改成每天一次或每三小时一次，代码不得假设趟数。
  cron: '0 8,20 * * *',
  budgetMs: dailyBudgetMs,
  // 日常是"随时跑都安全"的环境型任务：面板任务列表里显示；没账号时是"未就绪"（灰）。
  surface: 'panel',
  run: runDailyTask,
});
