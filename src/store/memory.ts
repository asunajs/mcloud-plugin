// 纯逻辑层用的内存 Store —— **不 import host-api**，所以能在 Node 里跑。
//
// 有了它，签到族的步骤机可以在 Node 里做全套测试（推进、幂等、重入、错误路径），
// 真 SQL 由「真面板 E2E」覆盖。两边各测自己擅长的部分，不用互相将就。
//
// 这里刻意**不做** SQL：接口语义（尤其是 `lateStats` 的分位数口径）要和宿主实现一致，
// 所以两边都按同一份接口文档实现，并由同一批测试断言同样的行为。

import { storeHub, type AccountStore, type GlobalStore, type StoreHub } from './scope.ts';
import type { RunRecord, RunStat, SqlParam, Store, UserConfigPort } from './types.ts';
import { assertNotConfigKey, getPath, setPath, type ConfigDoc } from './userConfigKeys.ts';

interface Row extends RunRecord {
  id: number;
}

function makeRaw(): Store {
  // 注意：与生产**同一条路由**（见 scoped.ts 文件头）——不然"测试里对、实际环境里错"。
  const state = new Map<string, string>();
  const runs: Row[] = [];
  let seq = 0;

  // 唯一用户配置文件（内存版）：与生产**同一套路由**，只是落在对象里而不是磁盘。
  const configDoc: ConfigDoc = {};
  const userConfig: UserConfigPort = {
    path: '',
    read: (path) => getPath(configDoc, path),
    write: (path, value) => setPath(configDoc, path, value),
    replace: (doc) => {
      for (const k of Object.keys(configDoc)) delete configDoc[k];
      Object.assign(configDoc, doc);
    },
    snapshot: () => JSON.parse(JSON.stringify(configDoc)) as ConfigDoc,
  };

  return {
    ensureSchema: () => {},
    userConfig,

    getState: (key) => state.get(key) ?? null,

    setState: (key, value) => {
      // 注意：用户设置**不属于 state**（见 `userConfigKeys.ts`）：它要走 `accountStore()/globalStore()` 的
      // 路由才能落到配置文件。裸 store 上写这些键 = 又造出第二个家 ⇒ 直接报错。
      assertNotConfigKey(key);
      state.set(key, value);
    },

    // 与 fileStore 同语义：锁内读改写在内存版就是"直接改"（单进程，天然原子）。
    // 注意：有了它，测试与生产走**同一条** routeUpdate 路径 —— 不然"测试里读改写
    // 是原子的、实际环境上不是"这种差异永远测不出来。
    update: (key, fn) => {
      const next = fn(state.get(key) ?? null);
      if (next === null) state.delete(key);
      else state.set(key, next);
    },

    recordRun: (r) => {
      seq += 1;
      runs.push({ ...r, id: seq });
      return seq;
    },

    lateStats: (task, lastN = 500) => {
      // 与宿主实现同口径：按 id 取最近 lastN 条，**排除负延迟**，
      // 分位数按**值**排序取（不是按 id）
      const window = runs.filter((r) => r.task === task).slice(-lastN);
      const vals = window
        .filter((r) => r.lateMs >= 0)
        .map((r) => r.lateMs)
        .sort((a, b) => a - b);
      const pick = (q: number): number => {
        if (vals.length === 0) return 0;
        const i = Math.min(vals.length - 1, Math.max(0, Math.ceil(vals.length * q) - 1));
        return vals[i]!;
      };
      return {
        task,
        n: vals.length,
        lateP50: pick(0.5),
        lateP99: pick(0.99),
        lateMax: vals.length ? vals[vals.length - 1]! : 0,
        excluded: window.filter((r) => r.lateMs < 0).length,
      } satisfies RunStat;
    },

    recentRuns: (limit = 20) =>
      runs
        .slice(-limit)
        .reverse()
        .map((r) => ({
          task: r.task,
          runs: r.runs,
          fired_at: r.firedAt,
          late_ms: r.lateMs,
          ok: r.ok ? 1 : 0,
          note: (r.note ?? null) as SqlParam,
        })),
  };
}

/** 一份全新的内存后端（裸 store）。 */
export function memHub(): StoreHub {
  return storeHub(makeRaw());
}

/** 全局作用域 store：账号键会抛。 */
export function memGlobalStore(): GlobalStore {
  return memHub().global;
}

/** 指定账号的 store（独立后端）。需要共享后端时用 `memHub().account(id)`。 */
export function memAccountStore(accountId: string): AccountStore {
  return memHub().account(accountId);
}

