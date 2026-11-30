# P3：同步调用异步化的契约

`Transport` 与 `Io.fetch` 返回 Promise 后，调用链、任务编排、`drain`、路由与测试必须整体
异步化。局部修改会留下 Promise 被当作同步值使用、回调未等待等问题。

## 1. 受影响层次

1. **端口**：`src/ports/io.ts` 的 `Io.fetch` 返回 `Promise<FetchOutcome>`。面板实现使用
  异步 `host.fetch`，不再使用每次创建线程与 runtime 的同步 `http_fetch`。
  `sql`、`smtp` 与 `ws_*` 仍为同步端口：它们没有异步替代，且不在 HTTP 热路径上。
2. **协议层**：`src/mcloud/client.ts` 的 `Transport` 返回
  `Promise<HostFetchResult>`；`callRawText` / `callOnce` 为 async。
  `accountRuntime/shared.ts` 的 `authorized` 与 `hostCap.ts` 的 `probeNativeTls` 同步异步化。
3. **业务层**：所有依赖上述函数的声明改为 async，返回类型改为 `Promise<T>`，调用点
  必须等待。测试中的任务调用与假 transport 桩也遵循同一签名。

## 2. 转换约束

- 按 import 关系解析调用目标，不能只按函数名匹配；同名函数可能来自不同模块。
- `void` 即发即忘的注册调用不能机械添加 `await`。
- `forEach` / `map` 中的 async 回调会并发执行。上游限流链路必须改为 `for…of` 串行等待。
- `drain()` 的步数上限、预算和顺序不变；等待必须放在循环体内。
- `callRawText` 继续返回结构化 `{status, json, text, error}`，不改为抛异常。业务失败与
  环境异常需要分别报告。
- 测试框架支持 async 用例，无需更换框架。

## 3. 已知边界

- 面板 `ws_recv` 是带超时的同步调用。`liveListen` 虽变为 async，不能据此假设 WS 异步收包；
  HTTP 异步化不改变直播监听窗口的阻塞形状。
- Node CLI 直接等待 Node `fetch`，不再需要 worker 与 `Atomics` 同步桥。
- 共享辅助函数只保留领域层实现，入口层仅 re-export，避免异步与同步两份实现漂移。

## 4. 验收

| 项 | 判据 |
|---|---|
| 类型与单测 | 源码、测试与 standalone 类型检查通过，全部单测通过 |
| 协议行为 | 日常、兑换、直播的读数与日志和异步化前一致 |
| 非阻塞 | 日常任务执行期间，`/api/readings` 不被任务阻塞 |
| 计时 | trace 与运行记录中的耗时用于观察，不把异步化视为性能优化 |
| 产物 | 构建、产物检查、版本检查与分层检查通过 |

该变更没有数据迁移；回滚不需要修改 store。WS 与 SMTP 的同步边界仍需按面板实际能力处理。
