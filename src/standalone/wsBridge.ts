// 同步 WebSocket 客户端：Node worker 里跑异步 ws，主线程 Atomics.wait。
//
// 为什么需要它：任务层的 ws_open/ws_recv 是同步的（面板宿主 API 就是这样），
// 而 ws 是异步的。没有这一层，自动听直播和小红花都跑不起来。

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { WsFrame } from '../ports/io.ts';
import type { WsConfig } from './config.ts';

interface OpenOpts {
  headers?: Record<string, string>;
  timeout_ms?: number;
  tls?: 'rustls' | 'native';
}

interface WorkerReply {
  ok: boolean;
  error?: string;
  id?: number;
  frame?: WsFrame;
}

/** 同 `httpBridge`：单文件版把 ws worker 内嵌，运行时用 `data:` URL；否则退回文件。 */
declare const __MCLOUD_WS_WORKER__: string | undefined;

function wsWorkerUrl(): URL {
  const embedded = typeof __MCLOUD_WS_WORKER__ === 'string' ? __MCLOUD_WS_WORKER__ : undefined;
  if (embedded !== undefined && embedded !== '') {
    return new URL(`data:text/javascript;base64,${Buffer.from(embedded, 'utf8').toString('base64')}`);
  }
  return new URL('./wsWorker.mjs', import.meta.url);
}

export interface WsBridge {
  open(url: string, opts?: OpenOpts): Promise<number>;
  send(id: number, text: string): Promise<true>;
  recv(id: number, timeoutMs?: number): Promise<WsFrame>;
  close(id: number): Promise<true>;
  dispose(): void;
}

export function makeWsBridge(cfg: WsConfig): WsBridge {
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const dir = mkdtempSync(join(tmpdir(), 'mcloud-ws-'));
  let seq = 0;
  let dead: string | undefined;
  let worker: Worker;
  const spawn = (): Worker => {
    const w = new Worker(wsWorkerUrl(), {
      workerData: signal.buffer,
      // 不继承 --input-type/--test 这类只对主线程有意义的参数
      execArgv: [],
    });
    w.on('error', (e) => {
      if (w === worker) dead = String(e?.message ?? e);
    });
    w.on('exit', (code) => {
      if (w === worker) dead = `WebSocket worker 退出（${code}）`;
    });
    w.unref();
    return w;
  };
  worker = spawn();

  const restart = (): void => {
    const old = worker;
    dead = undefined;
    worker = spawn();
    try {
      void old.terminate();
    } catch {
      /* ignore */
    }
  };

  /**
   * 发一条命令给 worker，**异步**等结果。
   *
   * # 为什么不能用 `Atomics.wait`
   *
   * 那是**同步阻塞**：主线程停在 `Atomics.wait` 上时，整个 node 事件循环停摆 ——
   * 日志 flush 定时器不跑、HTTP 请求的回调进不来、`setTimeout` 全部冻结。
   * 插件跑在 node 里，表现就是"任务一直在跑、界面一条日志都没有"，
   * 而 CPU 是 0%（它在等条件变量，不是在算）。
   *
   * 所以这里用轮询 + `await`：每 2ms 看一眼 worker 有没有写回响应文件，
   * 期间事件循环照常转。worker 那侧仍然用 `Atomics.notify` 叫人，
   * 只是主线程改成"等一小会儿再看一眼"，不再把自己钉死。
   */
  const call = async (cmd: Record<string, unknown>, waitMs: number): Promise<WorkerReply> => {
    if (dead !== undefined) throw new Error(dead);
    seq += 1;
    const reqPath = join(dir, `req-${seq}.json`);
    const resPath = join(dir, `res-${seq}.json`);
    writeFileSync(reqPath, JSON.stringify(cmd));
    Atomics.store(signal, 0, 0);
    worker.postMessage({ ...cmd, reqPath, resPath });
    try {
      const deadline = Date.now() + waitMs;
      // 轮询：`Atomics.load` 是**非阻塞**读，看一眼就走。
      while (Atomics.load(signal, 0) === 0) {
        if (Date.now() >= deadline) {
          restart();
          throw new Error('WebSocket worker 超时（已重启）');
        }
        // 让出事件循环：日志能 flush、别的请求能回调。
        await new Promise<void>((r) => setTimeout(r, 2));
      }
      const reply = JSON.parse(readFileSync(resPath, 'utf8')) as WorkerReply;
      if (!reply.ok) throw new Error(reply.error ?? 'WebSocket 操作失败');
      return reply;
    } finally {
      rmSync(reqPath, { force: true });
      rmSync(resPath, { force: true });
    }
  };

  return {
    async open(url, opts = {}) {
      const timeout = opts.timeout_ms ?? cfg.timeoutMs;
      const r = await call(
        {
          cmd: 'open',
          url,
          headers: opts.headers ?? {},
          timeoutMs: timeout,
          insecure: cfg.insecure,
        },
        timeout + 10_000,
      );
      if (typeof r.id !== 'number') throw new Error('WebSocket worker 没返回句柄');
      return r.id;
    },
    async send(id, text) {
      await call({ cmd: 'send', id, text }, 10_000);
      return true;
    },
    async recv(id, timeoutMs = 1000) {
      const r = await call({ cmd: 'recv', id, timeoutMs }, timeoutMs + 10_000);
      if (r.frame === undefined) throw new Error('WebSocket worker 没返回帧');
      return r.frame;
    },
    async close(id) {
      await call({ cmd: 'close', id }, 10_000);
      return true;
    },
    dispose() {
      try {
        void worker.terminate();
      } catch {
        /* ignore */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
