// panel:host 的**唯一**使用者。
//
// 把面板的 async op 收成端口：
// · 日志 → info / warn / error（async，发出去就不等：日志是旁路）
// · Http → fetch（异步 op；P3 之后只剩它，http_fetch 不再用）
// · 存储 → sqlite_*_sync（P4 换成本地 JSON，这一条就没了）
// · 注册 → register_cron / register_web / sidebar / set_job_*
// · 配置 → self_config
//
// 这里不写任何业务判断，也不 import 业务代码 —— 它只做"形状翻译"。

import panelHost from 'panel:host';
import type { Io, FetchOutcome, SmtpOptions, WsFrame } from '../../ports/io.ts';
import { isNotLoadedYet } from '../../ports/panel.ts';
import { makeWsBridge } from '../../standalone/wsBridge.ts';
import type { PanelEvent, PanelHost, RouterRequest, TaskDef, TaskHandler } from '../../ports/panel.ts';
import type { LogLevel } from '../../ports/log.ts';

// 面板的模块没有类型声明，一次性收成 any；本文件之外不许再出现 panel:host。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const host = panelHost as any;

function text(msg: unknown): string {
  if (typeof msg === 'string') return msg;
  try {
    return JSON.stringify(msg);
  } catch {
    return String(msg);
  }
}

/**
 * 面板的日志 op 是 async；调用方是同步代码 ⇒ 发出去就不管。
 * 日志失败不该让插件炸掉（面板的语义也是"日志是旁路"）。
 */
function emit(op: string, msg: string): void {
  try {
    void Promise.resolve(host[op](msg)).catch(() => {});
  } catch {
    // 宿主不在（单测）就静默
  }
}

export function panelLogger(level: LogLevel, msg: string): void {
  switch (level) {
    case 'debug':
      emit('info', '[debug] ' + msg);
      return;
    case 'warn':
      emit('warn', msg);
      return;
    case 'error':
      emit('error', msg);
      return;
    case 'fatal':
      emit('error', '[fatal] ' + msg);
      return;
    case 'start':
      emit('info', '[start] ' + msg);
      return;
    case 'success':
      emit('info', '[ok] ' + msg);
      return;
    case 'fail':
      emit('warn', '[fail] ' + msg);
      return;
    default:
      emit('info', msg);
  }
}

// I/O（同步 op；P3/P4 会缩到只剩 ws + smtp）────────────────────────

/** 插件进程自己的 WS 桥（懒建：不用 WS 的任务不白起 worker 线程）。 */
let _ws: ReturnType<typeof makeWsBridge> | undefined;
function wsBridge() {
  if (_ws === undefined) _ws = makeWsBridge({ insecure: false, timeoutMs: 15000 });
  return _ws;
}

/**
 * 用**插件进程自己的** HTTP 栈发一个请求（`node:http(s)`，OpenSSL）。
 *
 * # 为什么不用全局 `fetch`
 *
 * runner 的 `load()` 会调 `installFetch()`，把全局 `fetch` 换成"走面板"的那一份。
 * 面板侧是 rustls，**不实现 CBC 套件**；而移动云盘直播那两台主机
 * （`v.cmcc-cs.cn`、`videoim.cmcc-cs.cn:20102`）只给 `ECDHE-RSA-AES128-SHA`。
 * 面板 0.10.1 又把 `tls:"native"` 删了，于是那条链在面板里没有路可走 ——
 * 表现是请求回一个空对象，日志里只剩 `② 换门户票：{}`。
 *
 * 插件本来就跑在 node 上，`node:https` 用 OpenSSL 谈 CBC 毫无问题。
 *
 * # 代价（必须知道）
 *
 * 这条路径**不读**面板的 `net.proxy`，也不受面板的出站规则约束 ——
 * 这正是宿主默认把全局 `fetch` 换成"走面板"那一份的原因。
 * 目前只有直播那两台 CBC 主机需要它；其它请求仍走 `fetch`（面板那条）。
 */
async function nodeFetch(
  url: string,
  o: { method?: string; headers?: Record<string, string>; body?: string | undefined },
  ms: number,
): Promise<FetchOutcome> {
  const { request } = await import('node:https');
  const { request: requestHttp } = await import('node:http');
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const send = isHttps ? request : requestHttp;
  const port = u.port === '' ? (isHttps ? 443 : 80) : Number(u.port);
  return await new Promise<FetchOutcome>((resolve) => {
    const req = send(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port,
        path: `${u.pathname}${u.search}`,
        method: o.method ?? 'GET',
        headers: o.headers ?? {},
        // 证书链必须验：不验等于把中间人放进来看账号密码
        ...(isHttps ? { rejectUnauthorized: true } : {}),
        timeout: ms,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
          }
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`超时（${ms}ms）`)));
    req.on('error', (e: Error) => resolve({ error: e.message }));
    if (o.body !== undefined && o.body !== '') req.write(o.body);
    req.end();
  });
}

export const panelIo: Io = {
  async fetch(url, opts) {
    // ⚠ **不能用全局 `fetch`**：runner 的 `load()` 会调 `installFetch()`，
    // 把全局 fetch 换成"走面板"的那一份（面板侧是 rustls）。
    // 写 `await fetch(...)` 看着像"插件自己发"，实际还是打面板 ——
    // 而面板谈不了 CBC 套件，直播那两台主机（`v.cmcc-cs.cn` / `videoim.cmcc-cs.cn`）
    // 的请求会被回一个空对象，最后表现成 `② 换门户票：{}`。
    //
    // 所以这里直接用 `node:http(s)`：那是插件进程自己的 OpenSSL，不经面板。
    const o = opts ?? {};
    const ms = typeof o.timeout_ms === 'number' && o.timeout_ms > 0 ? o.timeout_ms : 20_000;
    try {
      return await nodeFetch(url, o, ms);
    } catch (e) {
      // 失败返回 {error}（不是抛）—— 业务侧到处在判 res.error
      return { error: text(e) } as FetchOutcome;
    }
  },
  async sql(sql, params) {
    return await host.sqlite_query(sql, params ?? []);
  },
  async exec(sql, params) {
    return await host.sqlite_exec(sql, params ?? []);
  },
  async smtp(opts) {
    // 形状 { ok, response }；失败抛错（文本是服务器原始文本）
    const r = await host.smtp_send(opts as SmtpOptions);
    return { ok: r?.ok === true, response: String(r?.response ?? '') };
  },
  // WS：面板代管的那条也删了（面板不再向插件提供网络）。
  // 用插件进程自己的 WS（standalone 同款：worker 里跑 ws 包，主线程 Atomics.wait）。
  // 连接的生命周期 = 插件进程的生命周期：直播听窗口跑多久连接活多久，够用。
  async wsOpen(url, opts) {
    return wsBridge().open(url, opts ?? {});
  },
  async wsSend(id, t) {
    return wsBridge().send(id, t);
  },
  async wsRecv(id, timeout_ms) {
    return wsBridge().recv(id, timeout_ms) as WsFrame;
  },
  async wsClose(id) {
    return wsBridge().close(id);
  },
  // 宿主本来就提供 `sleep`（面板的 host 核心那个）。领域层碰不到它，
  // 只能经这个端口取 —— 见 `ports/io.ts` 的说明。
  async sleep(ms) {
    await host.sleep(ms);
  },
};

// 路由：面板只给「一个插件的兜底 handler」，路径分派在插件侧

interface RouteEntry {
  path: string;
  method: string;
  handler: (req: RouterRequest) => unknown;
  budgetMs?: number;
}

const routes: RouteEntry[] = [];
let webRegistered = false;

function dispatchRoute(evt: unknown): unknown {
  const e = (evt ?? {}) as Record<string, unknown>;
  const method = String(e.method ?? 'GET').toUpperCase();
  const path = String(e.path ?? '');
  for (const r of routes) {
    const want = r.method.toUpperCase();
    if (want !== method && want !== 'ANY' && want !== '*') continue;
    if (r.path !== path) continue;
    try {
      const out = r.handler({
        method,
        path,
        query: String(e.query ?? ''),
        headers: (e.headers ?? {}) as Record<string, string>,
        body: String(e.body ?? ''),
      });
      return out ?? { status: 204, body: '' };
    } catch (err) {
      emit('error', '路由 ' + method + ' ' + path + ' 抛了: ' + text(err));
      return {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ error: text(err) }),
      };
    }
  }
  return {
    status: 404,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ error: '没有这条路由: ' + method + ' ' + path }),
  };
}

/** 打 `set_job_*` 的失败。**对方插件还没加载**这类降成 debug（见 isNotLoadedYet）。 */
function jobFail(op: string, e: unknown): void {
  const t = text(e);
  if (isNotLoadedYet(t)) {
    emit('debug', '[job] ' + op + ' 跳过：对方插件还没加载（' + t.slice(0, 80) + '）');
    return;
  }
  emit('warn', '[job] ' + op + ' 失败: ' + t);
}

function jobCall(op: string, ...args: unknown[]): void {
  try {
    void Promise.resolve(host[op](...args)).catch((e: unknown) => {
      jobFail(op, e);
    });
  } catch (e) {
    jobFail(op, e);
  }
}

// 任务

/** 面板的 handler 表（引擎建好的那个全局对象）。**只有 task.ts 用**。 */
export function handlersTable(): Record<string, (e: PanelEvent) => unknown> {
  const g = globalThis as unknown as { __handlers?: Record<string, (e: PanelEvent) => unknown> };
  if (g.__handlers === undefined) {
    g.__handlers = Object.create(null) as Record<string, (e: PanelEvent) => unknown>;
  }
  return g.__handlers;
}

export const panel: PanelHost = {
  async registerTask(def: TaskDef, handler: TaskHandler): Promise<void> {
    handlersTable()[def.name] = handler as (e: PanelEvent) => unknown;
    const opts: Record<string, unknown> = {};
    if (def.params !== undefined) opts.params = def.params;
    if (typeof def.lead_ms === 'number') opts.lead_ms = def.lead_ms;
    try {
      await host.register_cron(def.name, def.cron, def.budget_ms, Object.keys(opts).length > 0 ? opts : undefined);
    } catch (e) {
      // 注意：**要抛**：register_cron 的失败只有三种 —— cron 写错（开发者的错）、
      // lead_ms 超限（同）、调度器已退出（面板正在关）。哪种都意味着这条任务
      // **永远不会跑也不会重试**，而吞掉的话插件看起来装好了、卡片也写了，
      // 只有日志里一条 error（F-143 之前的启动期 6 条 warn 就是这种混在里面）。
      // 抛出去 = 插件加载失败 = /readyz 的 failed_plugins 里看得见
      // （F-142 的教训：静默失败要让它显形，deploy 脚本抓的就是这个）。
      emit('error', '注册任务 ' + def.name + '（' + def.cron + '）失败: ' + text(e));
      throw e;
    }
  },

  registerRoute(path, method, handler, budgetMs) {
    routes.push({ path, method, handler, ...(budgetMs !== undefined ? { budgetMs } : {}) });
    if (webRegistered) return;
    webRegistered = true;
    try {
      // 先登记 dispatch 再声明"这个插件自己处理路由" —— 反过来的话第一个请求
      // 可能落在一个还不存在的 handler 上。
      void Promise.resolve(host.register_web(dispatchRoute)).catch((e: unknown) =>
        emit('error', '登记路由失败: ' + text(e)),
      );
    } catch (e) {
      emit('error', '登记路由失败: ' + text(e));
    }
  },

  sidebar(opts) {
    const payload: Record<string, unknown> = {};
    if (typeof opts.title === 'string' && opts.title.trim() !== '') payload.title = opts.title.trim();
    if (typeof opts.order === 'number' && Number.isFinite(opts.order)) payload.order = opts.order;
    try {
      void Promise.resolve(host.sidebar(payload)).catch((e: unknown) =>
        emit('error', '侧栏注册失败: ' + text(e)),
      );
    } catch (e) {
      emit('error', '侧栏注册失败: ' + text(e));
    }
  },

  async selfConfig(): Promise<Record<string, unknown>> {
    try {
      // 面板的垫片已经 JSON.parse 过了；字符串那支留给别家宿主（已知问题：只认字符串 ⇒ 永远 {}）
      const v = (await host.self_config()) as unknown;
      const obj = typeof v === 'string' ? (JSON.parse(v) as unknown) : v;
      return obj !== null && typeof obj === 'object' && !Array.isArray(obj)
        ? (obj as Record<string, unknown>)
        : {};
    } catch (e) {
      emit('warn', '读插件配置（plugin-data/config.json）失败: ' + text(e));
      return {};
    }
  },

  setJobSummary(name, t) {
    jobCall('set_job_summary', name, t ?? '');
  },
  setJobBlockers(name, list) {
    jobCall('set_job_blockers', name, list ?? []);
  },
  setJobPaused(name, paused) {
    jobCall('set_job_paused', name, !!paused);
  },
  setJobSchedule(name, opts) {
    jobCall('set_job_schedule', name, opts ?? {});
  },

  version: () => String(host.panel_version()),
  atLeast: (v: string): boolean => host.panel_at_least(String(v)) === true,
  pluginDataDir: async () => String(await host.plugin_data_dir()),
  pluginDir: async () => {
    const d = await host.plugin_dir();
    return typeof d === 'string' && d !== '' ? d : null;
  },
};
