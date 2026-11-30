# 重构决策与阶段结果

> 重构动因与当前分层见 `docs/architecture.md`；故障现场见 `docs/findings.md` F-138～F-141。

## 1. 重构动因

插件最初面向 Node 与旧面板，核心使用同步 `http_fetch`、`sqlite_query_sync` 与忙等。
同一份代码通过适配层服务多个宿主，导致以下约束：

- 同步网络请求阻塞 JS 执行，面板执行位无法及时释放。
- 状态读写经过跨线程 RPC；`sync_bridge::run` 每次创建线程与 runtime。
- job 事件、cron 注册、`__handlers`、配置读写分散在四个入口。
- 直播链路同时依赖长连接、状态落地与任务编排，同步阻塞放大了故障排查难度。

## 2. 架构决定

| # | 决定 |
|---|---|
| 1 | 只面向 panel-llrt 与 Node CLI；老面板产物冻结在 tag `legacy-0.4.2-sync` |
| 2 | 保留四个插件；面板的一个插件只有一条 JS 执行通道 |
| 3 | 四个插件 import 同一份核心，不复制业务实现 |
| 4 | 用户配置与认证状态写入本地 JSON；面板与 CLI 共用存储实现 |

分层职责：

```text
src/mcloud/**        业务协议与任务逻辑，不依赖宿主
src/store/**         状态作用域与账号袋
src/ports/**         io / log / panel / ws 端口
src/host/panel/**    唯一 import 'panel:host' 的宿主层
src/host/fs/**       面板与 CLI 共用的 JSON 文件存储
src/entries/*.ts     四个插件入口
src/standalone/**    Node CLI
```

## 3. 阶段结果

| 阶段 | 内容 | 结果 |
|---|---|---|
| P0 | 基线、架构文档与历史 tag | 完成 |
| P1 | 移除老面板产物与打包目标 | 完成 |
| P2 | 宿主调用收进端口；`panel:host`、`__handlers` 与 SQLite 调用集中管理 | 完成 |
| P4 | 本地 JSON 存储与旧数据一次性导入；面板、CLI 共用实现 | 完成 |
| P7 | 目录式插件共享核心；按面板能力选择产物形状 | 完成 |
| P3 | HTTP transport 与任务调用链异步化 | 完成 |
| P5 | 统一 runner、呈现层、路由分组与任务编排 | 完成 |
| P6 | 直播整合为 collect / draw / run，并增加 trace 环与 `GET /api/live/trace` | 完成 |

P5 的落地边界：

- 统一 runner 位于 `src/entries/register.ts`。任务注册需要 `defineTask`，而
  `src/app/**` 按分层规则不得 import `host/`；注册因此留在入口层。
- 呈现逻辑统一使用 `src/mcloud/tasks/stepLog.ts`，包括 `lineLevel`、`lineText`、
  `userLine`、`onceHint`、`stepTally` 与 `trimNote`。没有第二份呈现实现。
- 路由位于 `src/app/routes/`；三条任务编排位于 `src/app/{daily,exchange,live}`。

P3 的变更约束：`Transport` 改为 Promise 后，client、业务模块、任务、`drain`、入口与
路由必须整体异步化。返回结构化错误的 `callRawText` / `callOnce` 不能改为抛异常，否则会
丢失“业务失败”与“环境异常”的区分。上游限流链路必须保持串行。

P4 与 P7 的存储和加载约束：

- 存储布局为 `<store>/meta.json`、`shared.json`、`state/<账号>.json`、`runs/<插件>.json`；
  写入使用原子替换与目录锁。`meta.json` 不存在时，从面板 SQLite 或旧 CLI `state.json`
  导入一次。
- 面板存储目录是 `plugin-data/mcloud`，四个插件指向同一位置；CLI 使用
  `MCLOUD_DATA_DIR`。
- 共享核心只能使用目录式插件。单文件产物不能解析相对 import；部署脚本按目标面板
  的目录式插件能力选择 `single` 或 `dir`。

## 4. F-143 复核

影子实例复核记录（2026-11-16）：“插件未加载时修改调度会静默失效”未复现：

| 检查 | 结果 |
|---|---|
| `/api/state` | 日常、兑换、直播三条任务均存在，cron 为插件注册值 |
| `POST /api/tasks/{plugin}/{name}/schedule` 修改为 `0 9 * * *` | HTTP 200，`cron` 与 `cron_override` 均更新 |
| 重启面板后读取 | `cron` 保留覆盖值 |

结论：任务行与调度独立落库，插件未加载不影响修改调度，插件侧无需额外回退。

面板侧仍有独立问题：重启后 `cron` 为覆盖值，但 `cron_override` 变为 `null`，界面因此
不显示“恢复默认”。该问题属于面板仓，不在本插件修复范围内。

## 5. 验收契约

| 项 | 判据 |
|---|---|
| 仓库门禁 | 类型检查、构建、单测、版本一致性、产物检查与分层检查通过 |
| mock 全链路 | 日常、兑换干跑、直播门与监听、领取、口令池、换票与定时分发符合协议断言 |
| CLI | 临时数据目录可创建 store；无有效会话时明确报告“没有网页会话” |
| 旧数据 | 首次导入按账号拆分状态、按任务归属运行记录，迁移可重复执行 |
| 部署 | 四个目录式插件均加载，存储位于实例的 `data/plugin-data/mcloud/` |

实际执行时间与次数由面板计划和实际运行记录决定，不能由 cron 表达式推算。
