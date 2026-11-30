# CLI 默认每日任务 vs mcloud-sign：差异清单

日期：2026-10-23
范围：**无参数默认入口**（每日任务），不含直播导出。
基准：参考实现 `~/mobile/workspace/mcloud-sign`（2.1.0，`packages/cli/src/index.ts`）。
仓库：commit `883b139` + 当前未提交改动。

## 先定判据：对齐的是**用户看得见的东西**

这份清单里的每一条"差异"，判据都是用户在屏幕上/推送里/账号上看到的：

- 日志里出现哪些行、每行怎么说；
- 一个账号/一趟任务最后算成还是没成；
- 推送正文里有什么；
- CLI 的退出码；
- 账号上的数据（云朵/AI豆、文件、奖品）变成什么样了。

**不是**对齐参考实现的内部写法。实现细节（拆几个函数、用哪个状态键、发哪几枚头、
甚至调哪个端点）可以不同 —— 否则重写就没有意义。
所以"参考实现也是这么做的"**不能**当作保留一个用户可见差异的理由；
反过来，它也不能当作"照抄旧端点"的理由：端点有新旧之分，认的是当前客户端在打的那一支。

鉴权与端点的验证读数（哪些接口认 `jwttoken`、哪些认 `Authorization`、
「今日云朵」为什么从旧 `cloudRecord` 换成 `cloudRecordV2`）记在
[`auth-families.md`](auth-families.md)。

## 0. 先说结论

默认入口两边都是每日任务，这一点一致。不一致在后面三层：

1. **任务集**：参考实现的每日入口包含 AI 头像、春日拍拍、AI 抽奖、云朵大作战等条件任务；仓库的日常没有这些实现（有些在 `groups.ts` 里明确标了 `implemented: false`）。红包派对已在 2026-10-23 接进日常（第 ④.5 步）；**算力大作战**在 2026-11-01 接进来（第 ④.6 步，参照 `caiyun` 的 `tokenpk` + 当天的 iOS WebView 抓包，见 [`token-pk.md`](token-pk.md)）；**趣玩AI赢好礼**在 2026-11-26 接进来（第 ④.7 步，**只有实拍、没有参照实现**，见 [`play-ai.md`](play-ai.md)）；直播口令仍只在默认日常之外提供导出。
2. **日志形状**：已对齐——CLI 现在也是 `[info] HH:MM:SS` + 账号段头 + 账号完成行，不再每行带 `[账号]` 前缀；颜色由 `common.colorize` 控制。面板日志没有跟着改（仍走 `host-api` / `userLine`）。日常尾部已补「今日云朵」与「清理临时文件」，两边共用同一条 `runDaily`，所以面板日志和运行结束推送也会带上这两行。
3. **换票与退出码**：两边的换票都已验证通过（参考实现的旧地址已在 2026-10-23 换到新地址）；退出码仍不同：参考实现单账号任务失败仍退出 0，仓库会退出 1。

## 1. 真实运行读数

### 仓库 CLI（默认入口，真实账号，临时 state）

```text
[info] 22:40:05 配置文件: /tmp/.../asign.json
[info] 22:40:05 共 1 个账号
[info] 22:40:11 ------ 账号 1 (账号1) ------
[success] 22:40:11 签到：网盘签到成功，获得 3 云朵
[debug] 22:40:11 任务拓展：这一趟已经走完
[info] 22:40:11 App 任务矩阵（只看）：已完成 11 条，另有 3 条没做完
[info] 22:40:11 App 任务：没有能替你做的了，另有 5 条还没搬
[info] 22:40:11 App 任务状态：4 条在跟
[info] 22:40:11 备份文件领好礼：本月已完成，下月再来
[info] 22:40:11 连续31天开启云盘APP通知：已开启 29/31 天
[debug] 22:40:11 领取AI豆：下月可领取（324 个）—— 今天不发请求
[debug] 22:40:11 待领取奖品：无待领取奖品
[info] 22:40:11 清理临时文件：没有要清理的文件
[info] 22:40:11 今日云朵：今日获得2次云朵数量共：9
[info] 22:40:11 账号 1 执行完成
[info] 22:40:11 全部执行完成
```

退出码 0。完整日志：`logs/cli-real-daily-cloudrecordv2-2026-10-23.log`（22:40 真跑，
已经是 `cloudRecordV2` 那条链；临时 config/state 跑完即删，日志里没有任何凭据）。

「今日云朵」这一行三次真实运行后才整合，两次都是**插件自身的错判**：

1. 先只发 `Authorization` ⇒ `code=90001 未登录`。这一族接口认的是 `jwttoken`（见
  [`auth-families.md`](auth-families.md)）。
2. 补上会话头后打了参考实现那支 `mrp…/market/signin/public/cloudRecord`，12:21 的日志
  （`logs/cli-real-daily-todaycloud2-2026-10-23.log`）拿到「2 次 / 9 朵」—— 数字对，
  但**那是个过时的端点**：当前客户端打的是 `m.mcloud.139.com/ycloud/signin/public/cloudRecordV2`。
  插件选旧的那支，理由只是"参考实现这么写的"，这正是上面判据要排除的那种理由。
3. 换成 V2（复用面板「今日AI豆」那条 `readDayForAccount`）后重跑 ⇒ 用户可见的那一行
  与参考实现**逐字相同**（「2 次 / 9 朵」），端点却是当前那一支。

CLI 不打印步数总结，参考实现也没有。

### 参考实现（同一份 config；换票使用新地址，2026-10-23 验证）

```text
[info] 11:15:31 ------ 账号 1 (账号1) ------
[info] 11:15:31 登录过期时间 2026/11/18 20:47:23 (26.4天后)
[info] 11:15:32 当前云朵：10529
[info] 11:15:32 当前红花：280
[info] 11:15:32 网盘今日已签到获得3云朵
...
[info] 11:15:39 账号 1 执行完成
[info] 11:15:39 全部执行完成
```

退出码 0。修复前它在 `initAccount` 就因旧 `tyrzLogin.action` 404 而一条任务都没跑；新地址已落到 `packages/core/src/auth/index.ts` 的 `fetchJwtToken`。
它的单账号任务异常仍被 `executeAccount` 吞掉（`packages/cli/src/index.ts:155`），不会设置退出码；`run()` 只在配置加载失败 / 没有账号 / 外层异常时 `setExitCode(1)`。

## 2. 入口、配置与退出码

| 维度 | 参考实现 | 仓库 CLI | 状态 |
|---|---|---|---|
| 无参数默认 | 每日任务 | 每日任务 | 一致 |
| `--config` | `run(configPath?)` 是导出参数；主入口本身不解析 argv | 解析 `--config` / `--config=` | 仓库多一个入口 |
| 配置查找 | cwd → cwd/config → 可执行文件目录 | 同左 | 一致 |
| JS/MJS 配置 | 自动转成 `asign.json` 并写回，打 warning | 直接 import，不写回 | 行为不同 |
| `mcloud.auth.json` | 合并后写回配置，打 warning | 只在内存里按手机号合并，不写回 | 行为不同 |
| banner / 设备信息 | 有（`printBanner` / `printDeviceInfo`） | 无 | 不同 |
| 登录过期时间 | 有（`登录过期时间 ... (N天后)`） | 无 | 不同 |
| `common.colorize` | 控制 console 颜色 | 控制 CLI console 颜色 | 一致 |
| 单账号任务失败 | 账号内 catch，整体仍退出 0 | 任一步 `!ok` ⇒ 退出 1 | 判据不同 |
| 配置加载异常 | 退出 1 | 退出 2（`mcloudSign.ts:79`） | 不同 |
| `message` 推送 | 运行结束按配置发送 | `message` 被解析，但 standalone 没有发送实现 | 缺实现 |
| 账号段头 | `------ 账号 1 (账号1) ------` | `------ 账号 1 (账号1) ------` | 一致 |
| 每行前缀 | 无 | 无 | 一致 |
| 时间/级别 | `[info] 11:04:00 ...`（可着色） | `[info] 11:04:00 ...`（可着色） | 一致 |

## 3. 每日任务逐项对照

参考实现的顺序来自 `packages/cli/src/index.ts:127-152`；仓库顺序来自 `src/mcloud/dailyRun.ts`。

| 参考实现 | 仓库对应 | 状态 / 依据 |
|---|---|---|
| `initAccount` 换 jwtToken | 换票（`sign-in` / `msg-push-on`） | 目的相同，路径各自验证通过（参考实现于 2026-10-23 验证新地址） |
| `signIn`（内含翻倍） | 签到 + 签到翻倍 | 等价，拆成两步 |
| `revivalRewardTask` | 复活卡 | 等价 |
| `taskExpansionTask` | 任务拓展 | 等价 |
| `aiAvatarTask`（`AI新头像.开启`） | 无 | 未实装；`groups.ts:269` 标 `implemented:false`，evidence `dead` |
| `playAiSpecialTask`（`春日拍拍大作战.开启`） | 无 | 未实装；`groups.ts:221` 标 `implemented:false` |
| `playAiLotteryTask`（无条件调用） | 无 | 未实装；`groups.ts:210`（`fun-ai`）标 `implemented:false`，evidence `no-ticket` |
| `cloudPhoneRedpackTask`（`红包派对.开启`） | 红包派对（日常第 ④.5 步） | **2026-10-23 已接**；`groups.ts` 那条标 `implemented:true`、evidence `ran-elsewhere`（仓库零抓包，逐行文案照参照实现那次真跑留档的产出）。开关同名、默认开 |
| `tokenPkTask`（caiyun 的 `token_pk`，`DefaultEnabled: true`） | 算力大作战（日常第 ④.6 步） | **2026-11-01 已接**；判据＝2026-10-24/11-01 的 iOS WebView 抓包（`click` 在动作之前、`openUrl` 只认 click、`RESERVE` 成功后不领）+ `caiyun` 的计划分类与汇总句。**mcloud-sign 没有这一族**，所以这一行只在 `caiyun` 那条线有对照 |
| `liveRoomKoulingTask`（`直播口令.开启`） | 默认日常不跑；只提供导出 | 刻意不同（`docs/standalone.md:59` 写明无参数不碰直播）；参考实现可配进每日 |
| `appTask` | App 任务矩阵（只读）+ App 任务 + **App 任务状态** | 部分；仓库自己报「另有 5 条还没搬」 |
| ~~`msgPushOnTask`~~ / ~~`noticeTask`~~ / ~~`backupGiftTask`~~ | **2026-11-01 已删** | 新版 taskList 由服务端自己记账，挣到的云朵进 `receiveList` 自动领；仓库只播报状态（`docs/findings.md` F-124/F-125） |
| `hc1tTask`（`云朵大作战.开启`） | 无 | 未在 `groups.ts` 找到对应条目 |
| `printPendingPrizes` | 待领取奖品 | 等价 |
| `receiveTask`（单发领取） | 领取AI豆（队列 + 延期领取） | 语义相近，实现不同 |
| `afterTask`（今日云朵 / 续期 / 清理临时文件） | 凭据续期 + 今日云朵 + 链尾清理 | 已补齐；**用户可见的那一行相同**（「今日获得N次云朵数量共：X」），但仓库打的是当前客户端在用的 `cloudRecordV2`，不是参考实现那支过时的 `cloudRecord`（见 [`auth-families.md`](auth-families.md)）；清理改成"任务自己收尾 + 链尾兜底" |
| 运行结束推送 | 无 | 缺实现 |

仓库多出来的两步：App 任务矩阵（参考实现没有单独的只读矩阵步）、凭据续期（参考实现放在 `afterTask` 里）。

## 4. 日志形状

参考实现（源码可确认的格式）：

```text
[info] 11:04:00 配置文件: ...
[info] 11:04:00 共 1 个账号
[debug] 11:04:00 [account] === 账号 1 开始 ===
[info] 11:04:00 ------ 账号 1 (账号1) ------
[info] 11:04:xx 网盘签到成功
[info] 11:04:xx 账号 1 执行完成
[info] 11:04:xx 全部执行完成
```

仓库真实运行（见 §1）：

```text
[info] 11:27:33 ------ 账号 1 (账号1) ------
[success] 11:27:33 签到：网盘签到成功，获得 3 云朵
...
[info] 11:27:33 账号 1 执行完成
[info] 11:27:33 全部执行完成
```

已对齐：时间/级别、账号段头（带序号与 label）、账号完成行、去掉每行 `[账号]` 前缀、`common.colorize` 控制颜色。
仍未对齐：

- 没有 banner / 设备信息 / 登录过期时间；
- 任务原始文本仍带任务名前缀（`签到：网盘签到成功，获得 3 云朵`），参考实现那几行常是 `网盘签到成功`；
- 非 TTY 或 `colorize:false` 时没有颜色（这是有意的，日志落盘时不该带 ANSI）。

## 5. 不能照搬的部分

1. **旧换票路径**：参考实现原来打 `caiyun.feixin.10086.cn/portal/auth/v2/tyrzLogin.action`，真账号回 404；2026-10-23 已换成 `m.mcloud.139.com/ycloud/auth-service/auth/tyrzLogin`，别再回退。仓库走 H5 三段换票，两边现在都能成功执行。
2. **任务失败仍退出 0**：参考实现的账号内 catch 是历史行为，不适合当成 CLI 契约；仓库退出 1 更利于 cron/CI 判断。
3. **JS/MJS 自动写回**：参考实现会把配置转换成 JSON、把旧 auth 写回文件；仓库目前只读不改。要不要写回是产品决策，不是单纯的对齐。
4. **旧推送配置**：仓库有完整的 `src/mcloud/push.ts`，但 standalone 没接线；`docs/standalone.md:103` 却写着“HTTP 推送渠道可用”。要么接线，要么改文档，别维持现状。

## 6. 建议的处理顺序

1. **先定任务集范围**：默认日常要不要补参考实现的条件任务（AI 头像 / 春日拍拍 / AI 抽奖 / 云朵大作战 / 直播口令）。其中 AI 头像、AI 抽奖、春日拍拍在 `groups.ts` 已标未实装或上游证据不足，不能按"缺了就补"处理。红包派对不在此列——它已在 2026-10-23 接进日常，缺的是**第一次真跑的读数**，不是实现。
2. **日志形状（2026-10-23 验证）**：CLI 使用 `[级别] 时间` 形式，不带每行 `[账号]` 前缀，并输出账号完成行；面板侧未改。剩余 banner / 设备信息 / 登录过期时间 / 任务原始文本前缀，待任务集确定后处理。
3. **补推送或改文档**：`message` 目前是静默丢弃，必须二选一。
4. **定退出码契约**：单账号任务失败到底该不该让整个 CLI 退出非 0，写成明确规则并加一条测试。

日志形状已按本清单落地（只动 CLI 表现层）；任务集、推送、退出码尚未动。
