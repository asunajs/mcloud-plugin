# mcloud-plugin

移动云盘的面板插件：四条插件（`mcloud`、`mcloud-daily`、`mcloud-exchange`、`mcloud-live`）、三条任务、一个界面；同一套核心也能作为独立 CLI 运行。

## 能做什么

- 登录：在「账号」里扫码、短信或账密登录；多账号各自隔离运行。
- 日常：一趟跑完签到、任务拓展、App 任务、云手机（默认关）、算力大作战、趣玩AI，并顺带处理许愿码。
- 兑换：按账号配置目标奖品和整点，定时抢兑；手动下单由按钮显式触发。
- 直播：开播期间贴口令直接领小红花；定时运行也可监听弹幕、从口令池领取。
- 领奖：查看待领取奖品，点「领取」后填短信验证码；滑块由后端本地处理。
- 读数：余额、AI豆、奖品、运行记录等走一个聚合只读接口；耗时项在对应页面按需加载。
- 调试：只跑一个任务族、一个账号；不改子任务开关与账号停用状态。
- CLI：同一套协议逻辑可用 `mcloud-sign --config ...` 独立运行。
- 调度：任务默认计划在面板任务页可改；实际执行次数以面板调度和运行记录为准。

## 安装

面板侧：下载 Release 里最新 zip，在「插件管理」上传整包，打开侧边栏「移动云盘」。细节见 [docs/install.md](docs/install.md)。
CLI 一行：`npm ci && npm run build:standalone && node dist/standalone/mcloud-sign.mjs --help`（详见 [docs/standalone.md](docs/standalone.md)）。

插件版本 3.8.1，`min_panel` 0.8.3。面板能力以 `panel-llrt/scripts/panel-capabilities.mjs` 为真源；本插件关心的能力见 [docs/panel-capabilities.md](docs/panel-capabilities.md)。

## 登录与读数

- 扫码：插件出码，手机 App 扫码并确认。
- 短信：发码后由操作者填入验证码。
- 账密：提交口令后一次换取凭据。
- 贴会话串：适合已有会话的脚本或迁移场景，见 [docs/howto-session.md](docs/howto-session.md)。
- 读数：界面首屏调用一个聚合接口 `GET /plugins/mcloud/api/readings`；它不发上游请求，打开页面不会因为上游慢而卡住。
- 一次运行的结果写成一条读数或运行记录；「今日AI豆」「待领取奖品」这类需要实时数据的格在对应页面按需读取，并显示读取时间。

## 配置

- `config.json` 是唯一用户配置：面板「插件 → 配置」、插件页账号工具栏、CLI `--config` 读写同一份 `<data>/plugin-data/mcloud/config.json`。
- 面板清单里只有两格：日常建议预算和定时抢兑开关。生效预算以面板任务页为准，插件注册值只是建议。
- 子任务开关按「账号 > 公共默认 > 缺省」取值，账号层在账号袋，公共默认在 `config.json`。
- 凭据、session、进度、口令池、运行记录和日志不是配置：它们放在 `shared.json` / `state/<账号>.json` 等运行时状态里。
- 旧 `asign.json` 可一次性导入；字段、缺省值与迁移边界见 [docs/config-reference.md](docs/config-reference.md)，存储布局见 [docs/architecture.md](docs/architecture.md)。

## 隐私

- 凭据、token、cookie 和口令不进日志、读数、界面或仓库；界面只显示脱敏后的账号信息。
- CI 只打 mock 上游；真账号只用于本机显式验证，且优先只读任务。
- 兑换会花 AI 豆、领奖会提交验证码：这两个动作只在显式点击后执行。
- 文档和夹具只使用合成号；本机状态放 `plugin-data/`，权限 `0600` 且已忽略。

## 开发者

```bash
npm run all                              # 生成、类型、构建、单测、版本、产物、分层门禁
node scripts/check-phone-leak.mjs --all  # 隐私门禁：含未跟踪文件
npm test                                 # 单测
```

构建产物（**gitignore，不进仓库**）放在 `dist/`，由 `npm run build` 重建。

发版一句话：四处版本（`package.json`、`src/version.ts`、`mcloud.panel.json`、`plugins/mcloud-*.panel.json`）一致后 `npm run build && npm run pack`，发布后同步商店 `catalog.json`。仓库规则见 [AGENTS.md](AGENTS.md)。

### 当前能力对照（原「面板为此补了什么」）

| # | 能力 | 现在怎么用 |
|---|---|---|
| ①-1 | 一个插件一条执行通道 | 面板默认按插件 lane 隔离，不再声明 `worker_hint` |
| ①-2 | 任务参数 | 脚本任务可用；兑换的多计划由插件自己的计划表管理 |
| ①-3 | 侧边栏入口 | `sidebar({ title })` 声明「移动云盘」入口 |
| ①-4 | 随机表达式 | 计划可用抖动，实际时间由面板调度 |
| ①-5 | `smtp_send` | 邮件推送渠道使用宿主接口 |
| ①-6 | 按任务 / 路由声明执行预算 | 长任务一次跑完；注册值是建议，生效值以面板任务页为准 |

完整能力表见 [docs/panel-capabilities.md](docs/panel-capabilities.md)。

## 文档

| 文件 | 内容 |
|---|---|
| [docs/install.md](docs/install.md) | 安装、升级、Release zip 与手动部署 |
| [docs/config-reference.md](docs/config-reference.md) | 配置字段、子任务开关、旧配置导入 |
| [docs/architecture.md](docs/architecture.md) | 当前架构、存储布局与产物 |
| [docs/panel-capabilities.md](docs/panel-capabilities.md) | 本插件用到的面板能力与版本 |
| [docs/howto-session.md](docs/howto-session.md) | 会话导入与登录态检查 |
| [docs/standalone.md](docs/standalone.md) | CLI、导出函数与独立运行 |
| [docs/play-ai.md](docs/play-ai.md) | 趣玩AI任务、回读判据与抽奖边界 |
| [docs/wish-codes.md](docs/wish-codes.md) | 许愿码可自动推进的任务与豆换码边界 |
| [docs/token-pk.md](docs/token-pk.md) | 算力大作战状态机与动作矩阵 |
| [docs/live-spec.md](docs/live-spec.md) | 直播口令池、领取与探测规则 |
| [docs/prize-claim.md](docs/prize-claim.md) | 领奖滑块、短信验证码与响应约定 |
| [docs/acceptance-real.md](docs/acceptance-real.md) | 实际环境验收清单 |
| [docs/app-task-ids.md](docs/app-task-ids.md) | 逐条 App 任务契约 |
| [docs/app-task-parity.md](docs/app-task-parity.md) | Rust mcloud 与插件的任务对照 |
| [docs/auth-families.md](docs/auth-families.md) | 鉴权分族与对齐判据 |
| [docs/cli-vs-mcloud-sign.md](docs/cli-vs-mcloud-sign.md) | CLI 与 mcloud-sign 的差异 |
| [docs/design-history.md](docs/design-history.md) | 早期设计稿（历史，部分判断已被推翻） |
| [docs/p3-async-plan.md](docs/p3-async-plan.md) | P3 异步化契约与验收 |
| [docs/redesign-plan.md](docs/redesign-plan.md) | 界面重做决策（历史） |
| [docs/refactor-plan.md](docs/refactor-plan.md) | 重构决策与阶段结果 |
| [docs/smid-chain.md](docs/smid-chain.md) | smid 链路验证记录 |
| [docs/task-state.md](docs/task-state.md) | 任务状态规则 |
| [docs/ui-wording.md](docs/ui-wording.md) | 界面用词规则 |
| [docs/upload-chain.md](docs/upload-chain.md) | 上传链路验证记录 |
| [docs/findings.md](docs/findings.md) | 验证方法、故障证据与根因 |
