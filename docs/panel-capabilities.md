# 面板能力（本插件用到的部分）

> 面板能力真源：`panel-llrt/scripts/panel-capabilities.mjs`。插件声明 `min_panel: 0.8.3`，当前面板 `0.9.8`。
> 这份只列本插件与 README 相关的能力；新增能力或改 `min_panel` 前，以真源和面板仓的兼容检查为准。

## 插件运行模型

- 每个插件默认一条 lane，按插件隔离；三个任务插件不会互相抢执行通道。
- 任务可按任务声明执行预算，路由可按路由声明预算；长任务不再需要拆成多条“一步一调用”的任务。
- 面板调度决定实际运行时间与次数；插件注册的 cron 只是默认计划，可被用户改、暂停、删除或手动触发。
- 侧边栏入口用 `sidebar({ title })` 声明；旧名 `register_nav` 只是兼容别名。
- `worker_hint` 不需要声明；旧面板的独占 worker 写法不是当前契约。

## 本插件用到的能力

| 能力 | 用途 | 能力表中的面板版本 |
|---|---|---|
| 清单 `version` | 商店和界面识别已装版本 | 0.6.0 |
| `http` / `sqlite` / `notify` 清单能力 | 上游请求、插件状态与通知 | 既有宿主能力 |
| `host.run_once` | 任务结果后触发一次性宿主调用 | 0.7.0 |
| `host.set_job_paused` | 新装兑换在计划建好前暂停 | 0.4.0 |
| `host.ws_open` | 直播弹幕长连接 | 0.6.0 |
| `host.smtp_send` | 邮件推送渠道 | 0.6.0 |
| `ui.p-sms-code` | 短信验证码输入格 | 0.4.0 |
| `ui.p-log` | 实时日志块 | 0.7.0 |
| `ui.p-plugin-ver` / `PanelUI.pluginVersion` | 界面显示插件版本 | 0.8.3 |
| `PanelUI.confirm` / `PanelUI.prompt` | 用户确认与输入 | 0.7.0 |
| `PanelUI.mask` / `fmtTime` / `hint` / `api` | 脱敏、时间格式、提示与接口调用 | 0.8.0 |
| `runtime.fs.existsSync` / `CompressionStream` / `DecompressionStream` | 文件与压缩运行时能力 | 0.8.0 |
| `webui.x-panel-csp` / `host.log.debug` | 插件页 CSP 与 debug 日志 | 0.8.2 |

完整列表与版本来源见面板仓 `scripts/panel-capabilities.mjs`；发版前在面板仓跑 `node scripts/check-plugin-compat.mjs --strict`。

## 与旧说法的对应

- “2 秒预算逼出一步一调用”属于历史：当前面板支持按任务预算和长任务。
- “每个插件要 `worker_hint('exclusive')`”属于历史：现在默认按插件 lane 隔离。
- “侧边栏只能 `register_nav`”属于历史：当前用 `sidebar`。
- “运行时没有 fs/crypto 所以不能做 X”不是当前判断：LLRT 运行时已有部分 fs、压缩与 TLS 能力；插件的密码学实现是协议与 reproducibility 选择，不是因为“沙箱什么都没有”。

历史决策保留在 `redesign-plan.md` / `design-history.md`，不作为当前能力说明。
