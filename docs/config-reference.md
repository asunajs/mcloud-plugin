# 配置字段与子任务开关

用户可配置内容集中在 `<data>/plugin-data/mcloud/config.json`（`schema_version` 标识结构版本）。
面板「插件 → 配置」、插件页账号工具栏、CLI `--config` 读写同一份文件；程序运行时状态不写这里。
字段归属以 `src/store/userConfigKeys.ts` 的 `CONFIG_BINDINGS` / `RETIRED_BINDINGS` 为准，裸写配置键会被拒绝。

## 面板清单字段

| 字段 | 默认值 | 含义 | 生效方式 |
|---|---|---|---|
| `daily_budget_s` | `600` | 日常一趟的建议预算，范围 60–43200 秒 | 注册时交给面板；实际生效值在面板「任务 → ⋯ → 计划 → 单次预算」改 |
| `exchange_enabled` | `true` | 定时抢兑总开关 | 保存后下一趟生效；关闭不影响手动下单 |

只有主插件 `mcloud` 声明这两个表单字段，另外三个插件没有独立配置表单。

## 配置结构示例

```json
{
  "schema_version": 1,
  "daily_budget_s": 600,
  "exchange_enabled": true,
  "exchange": { "plans": [] },
  "live": { "listen_seconds": 600 },
  "push": { "config": {}, "rules": [], "bindings": {} },
  "cli": { "http": { "timeout_ms": 20000 } },
  "task_signin": true,
  "accounts": { "1XX****": { "listen_seconds": 300, "listen_room": 147606 } }
}
```

示例中的手机号是占位；真实账号只在运行时状态里出现。

## 子任务开关

日常里的六族可逐族关闭，关掉的那族不发上游请求：

| 开关 id | 公共配置键 | 缺省 | 管什么 |
|---|---|---|---|
| `signin` | `task_signin` | 开 | 签到、签到翻倍、复活卡 |
| `expansion` | `task_expansion` | 开 | 随机文件上传与快照，跑完清理 |
| `appTask` | `task_app_task` | 开 | App 任务清单、打卡、分享领奖 |
| `redpack` | `task_redpack` | 关 | 云手机红包派对；会往云手机里装应用 |
| `tokenpk` | `task_tokenpk` | 开 | 算力大作战、阶段奖励、代抽 |
| `playAI` | `task_play_ai` | 开 | 趣玩AI任务；另有默认关的代抽开关 |

趣玩AI的抽奖开关默认关，在「数据」页那张卡上开；许愿码不是第七个开关，它跟着日常一趟跑。
豆换码也默认关，因为它花用户自身的 AI豆。业务判据见 `play-ai.md` / `wish-codes.md` / `token-pk.md`。

取值顺序：**账号 > 公共默认 > 缺省**。

- 账号层：账号袋里的 `mcloud.task.<id>.on`，值 `'1'` / `'0'`；空串表示没设过。
- 公共层：`config.json` 的 `task_<id>`；插件页账号工具栏的「公共默认」写这里。
- 账号层为空且公共层未写时，才用上表的缺省值。
- 老键 `mcloud.redpack.enabled` / `mcloud.tokenpk.enabled` 加载时一次性搬到账号层，旧键置空，幂等。

## 旧配置导入

```bash
mcloud-sign config:import --config asign.json --data-dir <data>/plugin-data/mcloud --dry-run
mcloud-sign config:import --config asign.json --data-dir <data>/plugin-data/mcloud
```

面板入口：账号页工具栏「导入旧配置」→ 粘贴 JSON →「先看看会搬什么」→「导入」。
会搬账号、活动开关与 `standalone.http|ws` → `cli.*`；不认识的键列出但不写。旧文件保持只读，导入幂等。
