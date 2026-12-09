// meta 那一组路由（5 条）：/caps · /runs · /log/tail · /groups · /tasks
//
// 由 mcloudRoutes 组合（见 ../index.ts）。

import { STATE_LAST_TASKLIST, TASK_NAMES } from '../../../mcloud/tasks/taskList.ts';
import { groupView } from '../../../mcloud/groups.ts';
import { hasBigInt, sandboxCaps } from '../../../mcloud/caps.ts';
import { parseQuery } from '../../../mcloud/query.ts';
import { readRun, readRunsOf, recentRuns } from '../../../mcloud/runLog.ts';
import { readRing } from '../../../mcloud/logRing.ts';
import { json, optionalAccount } from '../support.ts';
import type { RouteDeps, RouteEntry, RouteRequest } from '../support.ts';
import type { AccountStore } from '../../../store/scope.ts';
import { TASK_SWITCHES } from '../../../mcloud/tasks/taskSwitches.ts';

/** meta 组。deps 是路由依赖；base 是 /plugins/mcloud/api；verify 是「拿当前会话验一次」。 */
export function metaRoutes(deps: RouteDeps, base: string, verify: (one: AccountStore) => Promise<{ ok: boolean; note: string }>): RouteEntry[] {
  void verify;
  return [
{
      // 沙箱能力（**随时可问**，不用等 5 分钟一跳的自检）
      path: `${base}/caps`,
      method: 'GET',
      handler: () => json(200, { caps: sandboxCaps(), hasBigInt: hasBigInt() }),
    },

{
      // 某一次运行的**步骤**。列表只给摘要，点开才取这个 ——
      // 理由见 `runLog.ts` 的 `RunSummary`。
      // 注意：走**查询串**而不是 `/runs/:id`：宿主给的是 `req.query`，
      // 没有路径参数（见 `host-api.d.ts` 的 `RouteRequest`）。
      path: `${base}/runs`,
      method: 'GET',
      handler: (req) => {
        // 注意：`req.query` 是**原始字符串** —— 要 `parseQuery` 才能按名取
        // （见 host-api.d.ts 里那段验证记录）
        const id = parseQuery(req.query)['id'] ?? '';
        if (id === '') return json(400, { error: '要带一个 id' });
        const r = readRun(deps.store, id);
        // 找不到就 404，**不返回空对象** —— 界面据此显示"这次记录已经过期了"
        // （运行记录只留最近 N 次，用户手上那个 id 可能已经被挤掉了）
        if (r === null) return json(404, { error: `没有这次运行（可能已经被新记录挤掉了）：${id}` });
        return json(200, r);
      },
    },

{
      // 运行日志的**历史**（最近 N 行）。
      //
      // 终端面板平时靠面板的日志流（SSE），可那条流的底子是内存环 ——
      // **面板一重启就空**。所以插件自己留了一份副本（`logRing.ts`），
      // 界面首屏先读这一份，再接流看新的。
      //
      // 注意：这是"上一次跑到哪"的答案，不是日志系统本身：没有级别过滤、没有续传，
      // 只留最近 400 行。别拿它当审计。
      path: `${base}/log/tail`,
      method: 'GET',
      handler: (req) => {
        const q = parseQuery(req.query);
        const want = Number(q.limit ?? '200');
        const limit = Number.isFinite(want) ? Math.min(Math.max(Math.trunc(want), 1), 400) : 200;
        const all = readRing(deps.store);
        return json(200, {
          lines: all.slice(Math.max(0, all.length - limit)),
          total: all.length,
        });
      },
    },

{
      // **调试页**要的那一排小卡：每族最近一条结果（读运行记录，**不新造状态**）。
      //
      // 注意：这不是"子任务开关"的读数，也不是"今天跑了几趟"：它回答的是
      // "该协议族上次跑成了没有、什么时候、结论那句是什么"。
      path: `${base}/debug/last`,
      method: 'GET',
      handler: () => {
        // 注意：用 `readRunsOf`（带 `steps` 的原始记录），`recentRuns` 是**摘要**、没有 steps
        // 注意：窗口别给太小：**一次触发 = 每个账号一条记录**。3 个号时 12 条只等于最近 4 次触发，
        // 某族要是前几次被关掉了，这里就会显示「还没跑过」—— 那是**假的**。
        // 60 条 ≈ 20 次触发，够覆盖"最近一次跑过它"。
        const runs = readRunsOf(deps.store, 'daily').slice(0, 60);
        // 运行记录里每一步都有 `name`；按族名找到它最近一次出现的那一步。
        // 注意：步骤名与开关的 label **不是同一个词**：开关叫「每日签到」，而 `dailyRun`
        // push 的步骤名是「签到」、还有「签到翻倍 / 复活卡」；算力那一族叫「算力大作战」；
        // 云手机那一族在记录里叫「红包派对」。下面这张表是**一一对应**的唯一出处。
        const STEP_NAMES: Record<string, string[]> = {
          // 注意：只写**步骤名**（`push({name})` / `push(await once('…'))` 里那个词）。
          // 「签到翻倍」「复活卡」是签到那一步**里面的行**，不是步骤 —— 写在这里永远匹配不上。
          signin: ['签到'],
          expansion: ['任务拓展'],
          appTask: ['App 任务', 'App 任务状态', '分享领奖'],
          redpack: ['红包派对'],
          tokenpk: ['算力大作战'],
          // 趣玩AI 的步骤名与开关 label 恰好同名，但仍写出来 —— 以后改 label 时不会静默失配
          playAI: ['趣玩AI'],
        };
        const out: Record<string, { at: string; state: 'done' | 'failed' | 'idle' | 'skipped'; note: string } | null> = {};
        for (const spec of TASK_SWITCHES) {
          out[spec.id] = null;
          const names = STEP_NAMES[spec.id] ?? [spec.label];
          for (const r of runs) {
            // "上次该协议族到底成了没有"要按最差的算，不能拿成功的那一步盖住失败。
            const hits = (r.steps ?? []).filter((st) => names.includes(st.name));
            if (hits.length === 0) continue;
            // 注意：四态，**不能只看 `ok`**：`ok` 为真有三种完全不同的意思 ——
            // ① 真做成了；② 跑了但没事可做（idle，"这个月已经翻倍过了"）；
            // ③ 本次运行根本没轮到它（skipped，"这次不跑（调试只点了别的）"）。
            // 只按 `ok` 画的话 ②③ 都显示成「成了」—— 用户点「只跑趣玩AI」，
            // 调试页告诉他六族全成了，那一页因此给不出任何结论。
            // 优先级：没成 > 没跑 > 没事可做 > 成了（越靠前越"值得看一眼"）。
            const bad = hits.find((st) => !st.ok);
            const skipped = hits.find((st) => st.skipped === true);
            const state = bad !== undefined
              ? 'failed'
              : skipped !== undefined
                ? 'skipped'
                : hits.every((st) => st.idle === true)
                  ? 'idle'
                  : 'done';
            out[spec.id] = { at: r.at, state, note: (bad ?? skipped ?? hits[0]!).note };
            break;
          }
        }
        return json(200, { tasks: out, switches: TASK_SWITCHES.map((t) => ({ id: t.id, label: t.label })) });
      },
    },

{
      // 分组视图：把 20 条云盘任务按**风险与依赖**分组，附每条的实际状态。
      // 界面（M4）直接吃这个; 现在也能 curl 看。
      path: `${base}/groups`,
      method: 'GET',
      handler: (req) => {
        const pick = optionalAccount(deps, req);
        if (pick !== null && !pick.ok) return pick.response;
        return json(200, groupView(deps.store, pick?.one ?? null));
      },
    },

{
      path: `${base}/tasks`,
      method: 'GET',
      handler: (req) => {
        const pick = optionalAccount(deps, req);
        if (pick !== null && !pick.ok) return pick.response;
        let last: unknown = null;
        const raw = deps.store.getState(STATE_LAST_TASKLIST);
        try {
          last = raw ? JSON.parse(raw) : null;
        } catch {
          last = { broken: true };
        }
        // 每条任务各自的最近失败原因（base.ts 写的 `mcloud.last_error.<任务名>`）。
        // 给界面用，也让 CI 能断言「这一批任务都没报错」——如果没有这个字段，
        const lastErrorByTask: Record<string, string> = {};
        for (const t of TASK_NAMES) {
          const v = pick?.one.getState(`mcloud.last_error.${t}`) ?? '';
          if (v) lastErrorByTask[t] = v;
        }
        return json(200, {
          lastTaskList: last,
          lastErrorByTask,
          lastErrorAccount: pick?.id ?? '',
          recent: deps.store.recentRuns(20),
        });
      },
    }
  ];
}
