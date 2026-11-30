# 界面截图

使用 `node scripts/shots.mjs <面板地址> <令牌> [输出目录]` 生成。脚本启动 headless 浏览器，
设置面板会话 cookie，打开插件页并逐块截图。

静态测试只能检查元素 id、菜单项与控件约束，无法判断布局、文字密度和操作路径是否清楚。
这些截图用于检查菜单栏与单块布局、读数层级、按钮文案、面板主题与嵌入效果。

## 与历史界面的区别

| 项目 | 历史版本 | 当前版本 |
|---|---|---|
| 布局 | 七张卡片平铺 | 菜单栏，一次显示一块 |
| 首屏信息 | 同时展示多张卡片 | 一行回答当前区块的核心问题 |
| 按钮 | 只验证、换票、推进一步、算一次、现在探一次 | 现在跑一次、贴进去领取、扫码登录 |
| 高级设置 | 独立开关 | 无高级开关；测试基址不进入用户界面 |
| 单次操作 | 每次推进一步 | 一次触发运行完整任务 |
| 读数 | 每块独立接口与错误状态 | 聚合读数接口 |
| 文字 | 直接展示接口字段 | 按操作者需要了解的问题组织 |

## 截图清单

| 文件 | 区块 | 检查点 |
|---|---|---|
| `01-account.png` | 账号 | 登录状态 |
| `01b-qr.png` | 账号 | 添加账号弹窗中的二维码 |
| `08-daily-recent.png` | 日常 | 每账号结果胶囊与运行日志 |
| `02-daily.png` | 日常 | 当日运行状态 |
| `03-exchange.png` | 兑换 | 目标、余量与窗口状态 |
| `04-live.png` | 直播 | 口令池状态 |
| `05-data.png` | 数据 | 只读市场读数 |
| `06-debug.png` | 调试 | 单族、单账号执行边界 |
| `09-dark.png` | 数据 | 深色主题 |
| `10-embed.png` | 账号 | iframe 嵌入与主题参数 |
| `11-in-panel.png` | 账号 | 面板侧栏入口 |

`07-settings.png` 与 `06-push.png` 属于已删除区块，不再生成。`shots.mjs` 不遍历不存在的区块，
避免在数据页重复截图。

## 生成约束

截图必须使用 mock 上游与合成账号，不能使用真实凭据。本机示例：

```bash
PANEL_BIN=$HOME/panel-3030/panel ./scripts/e2e-mock.sh ../panel-llrt/target/release/panel 18899
node scripts/shots.mjs http://127.0.0.1:18899 e2e-mock-token docs/shots
node scripts/shot-in-panel.mjs http://127.0.0.1:18899 e2e-mock-token docs/shots
```

账号页至少需要一个合成账号，否则账号卡片不可见。`11-in-panel.png` 由 `shot-in-panel.mjs`
生成：必须从面板侧栏进入；先直接打开插件页会让面板恢复到 `#plugin:mcloud`，侧栏路径无法复现。

`05-data.png` 与 `09-dark.png` 的趣玩 AI 读数来自临时实例中的合成种子，不是 mock 上游响应。
种子取自 `test/fixtures/playai-getmodule-20261126.json`（2026-11-26 的脱敏报文），写入临时
`state/<账号>.json` 的 `mcloud.playai.reading`。其余区块由 mock 链路实际生成。

界面使用主面板的 `/css/theme.css` 与 `/css/components.css`，不自带独立配色。`boot.js`
读取面板主题；截图必须同时检查浅色与深色，并确认按钮、卡片、徽章、弹窗和字段使用面板组件。
