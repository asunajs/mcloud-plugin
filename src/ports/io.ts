// 宿主 I/O 端口。
//
// # 现在的形状（P3 / P4 之后）
//
// · fetch —— **异步**（面板的 `host.fetch` 是真 async op；Node 侧是 fetch）
// · sql —— 只剩"从旧面板的库里搬一次"用（P4 之后状态在本地 JSON 里）
// · smtp / ws_* —— 仍是同步：面板没给异步版，而它们不在热路径上
//
// 也就是说：**网络热路径已经全是异步的**，剩下这两条同步的是有意的例外。
//
// # 为什么用"配一次再取"
//
// 端口没法逐层传（调用点遍布业务层）。所以在组合根
// （四个 entry / CLI main）里 install 一次，业务层通过 io() 取。
// 这是**唯一**允许的宿主单例，而且 P3/P4 之后它会缩到很小。

export interface FetchResult {
  status: number;
  headers: Record<string, string>;
  /** 正文（面板按 lossy UTF-8 给；要二进制走 binary: true 的 body_base64） */
  body: string;
}

/** 失败形状：`{error}` —— **不是**异常，也**没有** status/headers/body（F-006）。 */
export interface FetchError {
  error: string;
}

export type FetchOutcome = FetchResult | FetchError;

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout_ms?: number;
  binary?: boolean;
}

export type WsFrame =
  | { type: 'text'; data: string }
  | { type: 'binary'; hex: string }
  | { type: 'timeout' }
  | { type: 'close'; reason: string }
  | { type: 'error'; message: string };

export interface SmtpOptions {
  host: string;
  port?: number;
  /** starttls（默认）/ implicit / none。注意：面板**拼错会报错**，不会默认成 none。 */
  tls?: string;
  user?: string;
  pass?: string;
  from: string;
  to: string | string[];
  subject?: string;
  text?: string;
  html?: string;
  timeout_ms?: number;
}

export interface Io {
  /**
   * 发一个请求。**异步**（P3）：面板侧是 `host.fetch`，Node 侧是 `fetch`。
   * 注意：为什么必须是异步：同步 op（`http_fetch`）背后是 `sync_bridge` ——
   * 每次调用新起一个线程 + 新 runtime，而且**阻塞整个插件线程**：上游一慢，
   * 这个插件的日志/界面/别的任务全排在后面。异步之后同一个线程可以继续干活。
  */
  /**
   * 发一个 HTTP 请求 —— **插件自己的网络**（node 18+ 的原生 fetch，undici/OpenSSL）。
   *
   * 0.10 立项时就定了「面板不向插件提供网络」：host.fetch / http_fetch / ws_* 都删了。
   * 顺带消灭了 tls 选项：以前面板用 rustls 谈不了 CBC 套件，直播那两台主机
   * （v.cmcc-cs.cn、videoim.cmcc-cs.cn）必须走 fetchNative 那条口子；
   * node 的 OpenSSL 谈 CBC 毫无问题（实测直接握上），这个选项连同 fetchNative 一起删。
   *
   * 失败形状：{error} —— **不是**异常（F-006），调用方判 res.error。
   */
  fetch(url: string, opts?: FetchOptions): Promise<FetchOutcome>;
/** 查询：行数组；宿主出错时给 `{error}`（保持宿主的形状，由调用方判） */
  sql(sql: string, params?: unknown[]): Promise<unknown>;
  exec(sql: string, params?: unknown[]): Promise<unknown>;
  smtp(opts: SmtpOptions): Promise<{ ok: boolean; response: string }>;
  wsOpen(url: string, opts?: { headers?: Record<string, string>; timeout_ms?: number; tls?: 'rustls' | 'native' }): Promise<number>;
  wsSend(id: number, text: string): Promise<true>;
  wsRecv(id: number, timeout_ms?: number): Promise<WsFrame>;
  wsClose(id: number): Promise<true>;
  /**
   * 睡一会儿。**领域层不许直接用引擎计时器**（R3：面板引擎里没有它），
   * 所以计时这件事也走端口：面板侧接宿主的 `sleep`，Node 侧接自己的计时器。
   */
  sleep(ms: number): Promise<void>;
}

let installed: Io | null = null;

export function installIo(impl: Io): void {
  installed = impl;
}

export function io(): Io {
  if (installed === null) {
    throw new Error('宿主 I/O 还没装：组合根要先 installIo(...)（面板 entry / CLI main）');
  }
  return installed;
}
