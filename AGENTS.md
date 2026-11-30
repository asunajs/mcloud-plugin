# AGENTS.md — mcloud-plugin

## 目录与路径

- 仓库根：`~/mobile/workspace/panel-plugins/mcloud-plugin`。旧路径
  `~/mobile/workspace/mcloud-plugin` 是软链，仅用于兼容旧环境。
- 面板仓：`~/mobile/workspace/panel-llrt`，相对仓库为 `../../panel-llrt`。
- 本机开发实例：`~/panel-3030`（launchd 服务 `dev.panel`，面板二进制
  `~/panel-3030/panel`）。部署或验证时可用 `PANEL_REPO`、`PANEL_BIN`、
  `PANEL_PLUGINS_DIR` 覆盖。
- `scripts/deploy-panel.sh`、`e2e-mock.sh`、`picks-e2e.sh` 会自动探测面板仓与二进制。
  显式指定优先于探测结果。

## 验证命令

在仓库根执行：

```bash
npm run all          # gen + check:types + typecheck + build + test + check:versions + check-build + check-layers
npm test             # 单测数量以输出为准
npm run deploy:panel -- --restart   # 构建、门禁、安装到本机实例并重启
PANEL_BIN=$HOME/panel-3030/panel ./scripts/e2e-mock.sh
PANEL_BIN=$HOME/panel-3030/panel bash scripts/picks-e2e.sh
PANEL_BIN=$HOME/panel-3030/panel bash scripts/e2e-prize.sh
```

三条 mock 全链路均使用合成账号，不接触真实账号。`e2e-mock.sh` 覆盖日常、签到、
算力、趣玩 AI、直播及单族执行；`picks-e2e.sh` 覆盖选奖品缓存；`e2e-prize.sh`
覆盖领奖链及本地 JPEG 滑块解码。

面板仓侧的门禁：

```bash
node ../../panel-llrt/scripts/check-plugin-style.mjs
node ../../panel-llrt/scripts/check-plugin-compat.mjs --strict
```

`check-plugin-style.mjs` 检查插件界面，`deploy:panel` 会自动执行。
`ui-check.mjs` 与 `ui-kit-check.mjs` 检查面板自身界面，必须在面板仓执行；它们依赖
`target/debug/panel` 与面板仓的 `plugins/webui-demo`，不适合在插件仓根执行。

CI（`.github/workflows/ci.yml`，推送 main 或 tag 时触发）执行：生成物可复现检查、
类型检查、单测、手机号泄露门禁、版本一致性、构建与产物检查。`check:types` 与
`check-plugin-style` 需要面板仓文件，CI 不提供该目录，发版前必须在本机执行。

补充检查：

```bash
npm run typecheck:standalone && npm run check-build:standalone
python3 scripts/ci_state_check.py loaded /tmp/state.json
python3 scripts/ci_state_check.py selftest /tmp/selftest.json
bash scripts/panel-supports-dir-plugins.sh $HOME/panel-3030/panel
```

## 仓库特有的约束

- **四个插件共用存储**：`<data>/plugin-data/mcloud/`，包含 `shared.json` 与
  `state/<账号>.json`。`shared.json` 的 `mcloud.accounts` 是 mgmusic 0.6.0 起的跨仓
  只读契约；位置、键名与字段由 `test/accountsContract.test.ts` 约束。
- **用户配置只有一份**：`plugin-data/mcloud/config.json`，以 `schema_version` 判幂等。
  绑定表位于 `src/store/userConfigKeys.ts`（`CONFIG_BINDINGS` / `RETIRED_BINDINGS`）；
  新增或迁移设置先改绑定表，业务代码通过 `scoped()` 读写。裸 store 写配置键会由
  `assertNotConfigKey` 拒绝，这是防止出现第二份配置的保护。
- **只暂存明确路径**：并行工作可能产生未提交文件，`git add -A` 会混入无关改动。
- **部署构建工作树而非 HEAD**：`scripts/deploy-panel.sh` 直接执行 `scripts/build.mjs`。
  部署前必须确认工作树只包含预期改动，否则未完成代码会进入实例。
- **`scripts/check-phone-leak.mjs` 是同步文件**：由 `scripts/sync-types.mjs` 从面板仓
  `tools/plugin-shared/` 同步。本地修改会导致 `check:types` 失败。默认只扫描已跟踪文件；
  扫描尚未暂存的新文件需加 `--all`。
- **迁移必须幂等**：`migrateUserConfig` 在 `makeStore` 中自动执行。并发首次启用由独立
  迁移锁 `.lock-migrate` 串行化；不能复用存储目录的 `.lock`，否则会自锁。

## 账号隔离与续期

- 每个账号独立运行、完全隔离：账号级数据（凭据、设备、模板、进度、缓存、运行记录）必须按账号键分区；
  模块级可变状态要么随账号重建，要么以账号 id 为键。不得让一个号为另一个号兜底，不得用 `list[0]` / `accounts[0]` 兜底。
- 由长期票换出的短期票，上游告知过期时必须当场换新票并重试原请求，用户无感。该过程只写 debug，
  不写 info，不弹界面提示；不得要求用户手动换可自动换的短期票。

## 注释与文档边界

只写为什么、契约和坑，不写来源与过程：

- 不写 `用户口径` / `用户原话` / `用户要求` / `用户指出` / `用户反馈`，也不引述某次发言。
- 不写日期流水账（`2026-11-28 改`、`第 N 轮`、`本次迭代`）；历史属于 git。
- 不写会话或执行者口吻（`我们决定`、`另一个会话`、`我早期实现`）；主语只指向代码实体。

自检：`git grep -nE '用户(口径|原话|要求|指出|反馈|说|报|截图)|第 ?[0-9]+ ?轮|另一个会话|本会话' -- src webui llrt scripts '*.md'`

## 手机号与凭据边界

判据只有一条：**这个字符串会不会随公开仓库一起被别人看到**。

- **属于泄漏**：源码、注释、文档、测试夹具、mock 数据、截图、提交信息里写死的可识别号码或凭据。
  样例只能用 `scripts/check-phone-leak.mjs` 的 `ALLOW` 占位号。
- **不属于泄漏**：WebUI 动态渲染的账号、日志与运行记录里按用户自己配置输出的账号、变量名与占位符。
  这些是产品功能，数据在用户自己的实例里，不得为了"看起来脱敏"去改运行时输出。

不得一刀切。多账号用例用两个占位号加非号码标识区分，不要为了过门禁把账号压成同号。

## 版本与发布

- 版本必须在以下四处一致：`package.json`、`src/version.ts`、`mcloud.panel.json` 与
  `plugins/mcloud-*.panel.json`。`npm run check:versions` 会在 `npm run all` 与 CI 中检查。
- tag 使用 `v<version>`。面板产物位于 `dist/panel-llrt/`，已 gitignore，由
  `npm run build` 重建。
