# mcloud-plugin

把 [mcloud](https://github.com/asunajs/mcloud)（中国移动云盘的 Rust 自动化服务）**用 JS/TS 重写一份**，
作为面板（panel-llrt，0.4.x / 0.5.x）的四个插件跑起来；同一份核心也能当 Node CLI 跑
（`mcloud-sign`，见 [`docs/standalone.md`](docs/standalone.md)）。

两个目标**同等重要**：

1. **功能**：mcloud 的任务与界面在插件形态下真的能用
2. **压力与优化**：用它验证面板边界，并在 [`docs/findings.md`](docs/findings.md) 记录
  验证方法、测量数据、根因与面板侧修复依据

## 它长什么样

**四条插件、三条任务、一个界面。**

| 插件 | 是什么 |
|---|---|
| `mcloud` | 界面 + 所有路由（读数 / 登录 / 配置）。**没有定时任务。** |
| `mcloud-daily` | **日常** —— 一次触发从头跑到尾 |
| `mcloud-exchange` | **兑换** |
| `mcloud-live` | **直播** |

界面是**菜单栏 + 一次一块**，七块：账号 / 日常 / 兑换 / 直播 / **领奖** / 数据 / **调试**。
每块第一行回答那个块的核心问题（「登录了吗」「今天跑了吗」「有几件待领取」），
**读数直接显示**，按钮使用用户可读文案（「现在跑一次」「贴进去领取」「扫码登录」「领取」）。

「调试」是**测试入口**：只运行指定的任务族，每次一个账号，**不读取或修改**子任务开关与
账号停用状态。详见下面「『调试』页」那一节。

「领奖」的流程是**选账号 → 查看未领取 → 点「领取」→ 填短信验证码**。
滑块由后端本地解（底图是 JPEG，见 [`docs/prize-claim.md`](docs/prize-claim.md)），
界面上没有滑块图、也没有让用户填像素的格子。

界面不提供「设置」页：六个地址口与自检只用于搭建测试环境，暴露给普通用户容易把
面板指向错误地址。要改基址请直接调用 `/plugins/mcloud/api/config`（`scripts/e2e-mock.sh` 即此用法）。

截图在 [`docs/shots/`](docs/shots/README.md)。

> **前一版（历史版本）**采用“25 条一次一步的任务 + 七张卡片平铺 + 高级开关 + 二十几个按钮”，
> 操作路径与状态来源都难以理解。当前设计决定及其理由见
> [`docs/redesign-plan.md`](docs/redesign-plan.md)，该文件不代表当前界面。

## 三个设计决定（其余都是它们的推论）

### ① 任务是**一次跑完**的，不是"一次一步"

前一版把每条流程拆成"一次调用一个请求"的状态机。那是被**面板的 2 秒执行预算**
逼出来的：预算打断不了正在阻塞的 `http_fetch`，所以只能保证"每次调用足够短"。

**2 秒执行上限不是业务需求**。解法依赖两条面板侧能力
（见下「面板为此补了什么」）：

- **长任务隔离 + 粗粒度共享**：抢兑与路由插件 `worker_hint('exclusive')`；
  日常/直播共享一条粗粒度 lane，面板自动抬到 4 条线程
- **按任务声明执行预算**：`register_cron(name, expr, handler, { budget_ms })`

有了这两条，「日常」就能是一条**从换票一路跑到收尾读数**的函数（十几步、几十个请求），
而不是 25 条任务互相接力。

### ② 登录必须分步，因为包含操作者交互

扫码与短信登录包含无法自动化的确认、验证码输入环节：

```text
扫码：服务端出码 → 手机扫码 → 手机确认 → 插件取得凭据
短信：服务端发码 → 操作者接收并提交 6 位验证码 → 插件取得凭据
账密：操作者提交手机号和口令 → 插件一次换取凭据
```

流程必须等待操作者完成交互，不能封装成持续等待的单次任务。因此登录通过路由执行，
由操作者触发；账号密码登录没有额外交互，可在一个路由内完成。

### ③ 查询是**读数**，不是任务

面板的日志是**环形 200 行**、混着所有插件。所以：

- 读数走**一个**聚合接口 `GET /plugins/mcloud/api/readings`，一次给全各区块
  （前一版是一个区块一个接口 ⇒ 每块各有各的加载/错误状态 ⇒ 没人知道该看哪个）
- 「一次运行」的结果**落一条读数**（日常把整趟的每一步结果存下来），界面读它
- 这个接口**只读**：一个上游请求都不发 ⇒ 打开页面永远不会因为上游慢而卡住
- 例外是**点了才取**的两格：「今日AI豆」(`/beans/today`) 与「待领取奖品」(`/prizes`)。
  它们每次都要真打移动云盘（按账号、还要翻页），塞进首屏聚合等于**替每个账号发一枪**
  才能打开页面 —— 所以进那一页才取，页面里写清"读到时间"。

## 先跑起来（不用真账号）

```bash
# ① 一整套本地验证：类型、测试、产物一致性、拆分检查
npm ci && npm run all

# ② 对着 mock 上游跑完整条链 —— **绝不碰真账号**，也不需要真实凭据
./scripts/e2e-mock.sh <面板可执行文件> 18900

# ③ 只跑「领奖」那条链：列表 → 自动过滑块（真 JPEG）→ 短信验证码 → 领取
./scripts/e2e-prize.sh <面板可执行文件> 18870
```

`e2e-mock.sh` 会起 mock 上游 + 一个面板实例，把上游指向 mock、导入一份假会话，
然后**三条任务各跑一次**，断言协议层逐字节正确：签到（提交一次 + 按日历判成败）、
领小红花六步链 11 个请求、H5 换票四步含 smid、WS 升级头、query 逐字节 ——
以及 **mock 侧的状态真的变了**（`todaySigned` / `curMonthBackupSignAccept` / 领取清单 / 通知）。
`e2e-prize.sh` 单独跑「领奖」：**滑块答案 282 必须由插件自己算出来**（不只是"发出去了"），
而且列表/日志里不许出现凭据与验证码摘要。

mock 链路与生产链路共用同一套脚本与协议断言，CI 也执行这些断言。

### 手工把「直播」插件指到 mock

直播链有**四个独立基址**（三套信封 + 第三方页 + WS），都指向同一个 mock 即可：

```bash
node mock/upstream.mjs 18080   # 起 mock
# POST /plugins/mcloud/api/config：
#   {"baseUrl":"http://127.0.0.1:18080",   # 小红花 /ycloud
#    "gateBase":"http://127.0.0.1:18080",  # 直播门 /cmlive + 换票
#    "imBase":"http://127.0.0.1:18080",    # IM member/apply
#    "wsBase":"ws://127.0.0.1:18080",      # 弹幕（注意 ws://）
#    "liveUrl":"http://127.0.0.1:18080/xhs/profile"}
```

弹幕默认带**自动随机流**：连上 WS 后每 1.5~4 秒推一条（八成闲聊、偶尔提问、偶尔口令），
比「一连上就发口令」更像真直播间；`/_debug/ws/auto` 可开关（e2e 从启动时关以保证确定性）。
失败/边界分支可用 `/_debug/live/behavior`、`/_debug/live/state`、`/_debug/ws/{heartbeat,close}` 注入，
详见 `mock/fixtures/README.md`；`test/mock-live-contract.test.ts` 直接对着这些口做契约断言。

## 安装到面板实例

以下命令中的面板路径与实例路径均为本机示例，实际部署应替换为对应路径：

```bash
# 面板的插件目录指向本仓库的 plugins/（静态二进制与目录，无运行时依赖）
# 面板默认不认明文令牌；使用摘要形态时，口令不离开浏览器：
PANEL_TOKEN_HASH="$(printf '%s' '<面板令牌>' | <面板二进制> hash-token)" \
  PLUGINS_DIR=/path/to/mcloud-plugin/plugins <面板二进制>
# 仅本机临时开发可启用明文令牌：
# PANEL_ALLOW_PLAIN_TOKEN=1 PANEL_TOKEN=<面板令牌> PLUGINS_DIR=… <面板二进制>
# 直播要求面板支持 CBC 套件；上游只提供 CBC，rustls 默认不实现这些套件。
# 面板默认 feature 已包含 legacy-tls；精简构建必须保留该 feature。
# 「自检 → 宿主支持 native TLS」用于检查编译结果。
```

登录页面会把口令先在浏览器里算成 `sha256("plugin-panel/v1:"+口令)` 再提交；
走接口的话，`{"token": "<那个摘要>"}`。

装好后：

* 面板侧边栏出现**「云盘」**入口，点进去就是七块界面
* 面板的任务列表里出现**两条**任务：日常 / 直播；**兑换不占面板任务列表** ——
  它是兑换功能的一部分，配置在「云盘 → 兑换 → 定时抢兑」里。一条计划 = 一个账号 +
  一个目标（`prizeId`）+ 一个整点；两个号换不同的东西/不同的时间就建两条计划。
  面板仍只有一条「兑换」任务，cron 取所有启用计划整点的**并集**（如 `0 10,20 * * *`），
  到点由插件按目标整点分发（面板只负责叫醒和记录）
* 日常的默认计划时间由插件注册（每天 8:00 / 20:00），可在**面板的任务页**修改、暂停或删除。
  该时间只是面板的默认计划，不承诺实际执行频率；完成状态与补签必须依据运行记录和上游状态
* 想让它立刻干活：界面上点「现在跑一次」，或者
  `curl -X POST -H 'X-Panel-Token: <令牌>' -H 'x-panel: 1' '<面板>/api/tasks/mcloud-daily/%E6%97%A5%E5%B8%B8/run'`

> 注意：写接口（POST）必须带 `-H 'x-panel: 1'` —— 面板的防跨站请求伪造要求，
> **插件自己注册的路由同样适用**（见 [`docs/findings.md`](docs/findings.md) F-007）。

## 面板为此补了什么

当前实现依赖面板侧**六项能力**（已并入 panel-llrt）：

| # | 能力 | 为什么这个插件非要 |
|---|---|---|
| ①-1 | **一个插件一条执行通道** | 抢兑和长路由不能被十几步的日常/直播拖住。注意：现在是面板的**默认行为**（每个插件一条 lane），不用声明；旧面板要 `worker_hint('exclusive')`，那个 op 在这里没有对应物 |
| ①-2 | **任务参数**（`register_cron(..., { params })`） | 脚本任务用；兑换的多计划走插件自己的计划表（一条计划一个账号），面板仍是一条任务 |
| ①-3 | **侧边栏入口**（`sidebar({title})`） | 插件得在面板上有个门。注意：旧面板那个 op 叫 `register_nav`，新面板改成 `sidebar`（旧名仍兼容） |
| ①-4 | **随机表达式**（`@every 5s -200ms` / cron 抖动） | 定时不该齐步走 |
| ①-5 | **`smtp_send`** | 10 个推送渠道里，邮件是唯一要发信的那条 |
| ①-6 | **按任务/路由声明执行预算**（`{ budget_ms }`） | **没有它三条任务一条都跑不起来** |

①-6 是那条"没有它整件事不成立"的：一个从头跑到尾的函数**必然**超过默认的 2 秒。

## 仓库结构

```
mcloud-plugin/
  src/                     TS 源码
    crypto/                纯 JS 密码学（md5/sha1/sha256/hmac/aes/**二维码**）
    mcloud/                上游层：签名、信封、H5、登录、会话、口令池、直播…
      tasks/               每条任务的协议逻辑
    entries/               四个插件入口（mcloud / daily / exchange / live）
  dist/                  构建产物（**gitignore，不进仓库**）：
    panel-llrt/            面板插件产物 —— `npm run build` 出单文件 `<name>.js`，
                           `npm run build:dir` 出目录式 `<name>/index.js`（部署到支持目录式的面板用这个）
    standalone/            CLI 产物（`mcloud-sign` 等）
  webui/                   WebUI 源码（原生 ESM + CSS，零依赖）→ 构建成 <产物>/mcloud.webui/
  mcloud.panel.json        主清单（版本/配置表单）；另外三份在 plugins/ 下平铺：
  plugins/mcloud-*.panel.json   daily / exchange / live 的清单
  mock/upstream.mjs        mock 上游（CI 全程只打它）
  scripts/                 构建、e2e、状态断言、截图
  docs/                    见下
```

## 配置只有一个文件

用户能改的东西全在 `<data>/plugin-data/mcloud/config.json`（带 `schema_version`）：
面板「插件 → 配置」、插件页的账号工具栏、CLI 的 `--config` 读写的是同一份文件。

- 面板清单里**只有 `mcloud` 声明配置表单**（日常预算 / 定时抢兑两格）；
  `mcloud-daily` / `mcloud-exchange` / `mcloud-live` 不再有独立表单 —— 同一格设置不会再有四个入口。
- 保存后**不用重载插件**：下一次读就是新值（按 `mtime+size` 失效缓存）。
- 账号凭据、session、进度、运行记录、日志**仍然在** `shared.json` / `state/<账号>.json` /
  `runs/`；`shared.json` 里的 `mcloud.accounts` 是咪咕插件读的跨仓契约，位置与字段不变。
- 旧的 `asign.json` / `asign.config.js|mjs` 可以一次性搬进统一文件：

```bash
mcloud-sign config:import --config asign.json --data-dir <面板的 plugin-data/mcloud> --dry-run
mcloud-sign config:import --config asign.json --data-dir <…>          # 真搬
```

  账号进 `mcloud.accounts`，`standalone.http|ws` 进 `cli.*`；旧文件原样留着（只读）。
  之后 `--config <…>/config.json` 就能直接跑，读到的是同一组设置。
- 第一次加载会自动迁移旧的 state 键与四份旧 `config.json`，写 `schema_version` 作幂等判据，
  迁移前把旧文件与旧键备份到 `<store>/backup/config-migration-<时间>/`。

边界一句话：**用户能改的 → `config.json`；程序自己写的 → `shared.json` / 账号袋。**

### 「调试」页：只跑一族 · 一个号

调试新任务族时无需执行全部 17 步：插件页第 7 个页签「调试」→ 选择任务族 → 选择**一个账号** → 「只跑这个号」。

- **不看**两样东西：账号设置里的子任务开关、以及账号是否停用（从调试页勾上/选中就照跑）。
  跑完**不改**开关、不改停用 —— 它是"临时放行"，不是"帮用户打开"。
- **只放宽这两层**：凭据自检、幂等键、串行、间隔、预算、脱敏一条都不放宽。
- 一次**只跑一个号**（要跑多个号请用「日常」页）；只跑一族时收尾的读数三步也跳过，
  但**清理临时文件照旧**（那一族可能往云盘写东西）。
- CLI 使用同一套参数：`mcloud-sign --only playAI --account <id> --force`。
  `mcloud-sign --help` 列出全部任务族与参数；`mcloud-sign --version` 只输出版本号。

### 趣玩AI 赢好礼（`National_playAI`）怎么跑的

```text
读   page/getmodule + timed/getmodule   → 几个模块 / 几件任务 / 几件可做 / 能抽几次
点   page/register {moduleId,taskId}    → 只登记「插件已实现」的任务
做   复用算力族与图片工具动作层           → 灵犀对话 / 识图 / 建笔记 / 图片生成
验   再读一次 getmodule                 → **只有 isComplete 翻位才算完成**
抽   page/lottery（body 只带 moduleId） → 默认关，有次数才抽，一趟最多 1 次
```

**支持 13 件**（AI 助手 / AI 相机 / 扫描文档 / AI 录音转写 / AI 云笔记，以及 8 件已接入的
图片工具）。AI 漫画风仍返回 `10022001 该功能尚未开发`；邀请、AI 知识库等任务要求工具内
的具体动作，未接入。判据与验证证据见 [`docs/play-ai.md`](docs/play-ai.md)「支持的任务」。

三条实现判据：

- **`register` 的回执零信息**（`{"code":0,"result":0}`）：点完不等于做完，判据只有回读。
  没翻位就写「已上报，服务端还没认」（`pending`），**不写成功**；
- **只点仓库会做的**：`PLAYAI_ACTION_KEYS` 里没有的任务（智能抠图 / AI头像 / 表情包…）
  一律不点也不做 —— 点了却做不了，等于把"看起来在干活"写进日志；
- **抽奖花的是用户自身的次数**：`mcloud.playai.draw` 缺省关，在「数据」页那张卡上开。

## 文档

| 文件 | 里面是什么 |
|---|---|
| [`docs/architecture.md`](docs/architecture.md) | **架构现状**：分层、import 规则、存储布局、产物、阶段状态 |
| [`docs/refactor-plan.md`](docs/refactor-plan.md) | **重构决策与阶段结果**：动因、架构决定、P0～P7 结果与验收契约 |
| [`docs/p3-async-plan.md`](docs/p3-async-plan.md) | **P3 异步化契约**：受影响层次、转换约束、已知边界与验收 |
| [`docs/redesign-plan.md`](docs/redesign-plan.md) | **上一版的设计总纲**（历史；现状看 `architecture.md`） |
| [`docs/findings.md`](docs/findings.md) | 面板边界与故障证据：测量方法、数据、根因和修复状态 |
| [`docs/howto-session.md`](docs/howto-session.md) | 使用者手册：怎么拿会话、怎么导入、失败了怎么看 |
| [`docs/ui-wording.md`](docs/ui-wording.md) | 界面用词规则（**对用户不许说"上游"**） |
| [`docs/live-spec.md`](docs/live-spec.md) | **直播（小红花）业务规格**：两条路、共享口令池、领取结果分类、哪些环节还没被证实 |
| [`docs/prize-claim.md`](docs/prize-claim.md) | **领奖（待领取奖品）**：领取链四段、滑块为什么必须本地解（底图是 JPEG）、验证码摘要规则、哪些还没被证实 |
| [`docs/app-task-parity.md`](docs/app-task-parity.md) | **App 任务对照表**：Rust mcloud 的 runner 哪些已实现、哪些未实现、日志如何报告 |
| [`docs/app-task-ids.md`](docs/app-task-ids.md) | **App 任务契约**：逐条 taskId 的实现状态、参考依据、失败隔离与已知边界 |
| [`docs/token-pk.md`](docs/token-pk.md) | **算力大作战（`National_TokenPK`）**：实拍出来的状态机与七个口、计划分类、动作矩阵、用户看到的汇总句；以及哪些还没实拍 |
| [`docs/play-ai.md`](docs/play-ai.md) | **趣玩AI赢好礼（`National_playAI`）**：实拍证据、任务选择判据、回读完成判据、13 件已支持任务、抽奖样本与未验证边界 |
| [`docs/wish-codes.md`](docs/wish-codes.md) | **全网许愿赢好礼（`National_MakeWish`）**：13 条任务里哪些能自动（上游自己标的 `autoAdvanceable` / `clickAdvance`）、豆换码为什么缺省关、以及**哪几条做不了且有验证依据** |
| [`docs/smid-chain.md`](docs/smid-chain.md) · [`docs/upload-chain.md`](docs/upload-chain.md) | 两条比较绕的链路的验证记录 |
| [`docs/shots/`](docs/shots/README.md) | 界面截图（各区块一张 + 扫码） |
| [`docs/standalone.md`](docs/standalone.md) | **面板外独立运行**：替代 mcloud-sign 的 CLI / 配置 / 导出函数 |
| [`docs/cli-vs-mcloud-sign.md`](docs/cli-vs-mcloud-sign.md) | **CLI 与 mcloud-sign 的差异清单**：默认每日任务、日志、退出码、换票 |
| [`docs/auth-families.md`](docs/auth-families.md) | **鉴权分族（抓包验证）**：哪些接口认 `jwttoken`、哪些认 `Authorization`；以及对齐判据是**用户看得见的行为**，不是"照抄实现" |
| [`docs/task-state.md`](docs/task-state.md) | **任务状态规则**：本地动作不算成功，只有服务端 FINISH 才算；每日/每月记录有效期，未确认可重试 |
| [`docs/design-history.md`](docs/design-history.md) | **实现前的设计稿**（历史记录；部分判断已被后续实现推翻，保留原因见文件头） |
| [`docs/acceptance-real.md`](docs/acceptance-real.md) | **实际环境验收清单**（只能在实际环境中执行；包含步骤与通过判据） |

## 起名即分组

面板把插件按**名字里第一个 `-` / `_` 之前那段**归拢显示（`mcloud-*` 一组、
`bilibili-*` 一组），每组带「全部重载 / 全部启用」。

所以四个插件**前缀都用 `mcloud`** —— 面板上它们聚成一块，而不是散成一排。

## 零运行时依赖

QuickJS 沙箱里没有 Node（没有 `fs` / `net` / `crypto` / npm 包），
`host-api` 由面板的 Resolver 提供。所以：

- 密码学、UTF-8、hex、base64、PNG 解码、二维码**全部自己写**
  （沙箱里连 `TextEncoder` / `Buffer` 都没有）
- 产物是**单文件**、零依赖；界面是原生 ESM + CSS，零构建

## 安全

- **上游账号不是测试资源**：CI 全程只打 mock；真账号只在本地手工验，且**优先只读任务**
- **凭据不进日志、不进读数、不进界面**：要给界面看的一律走 `maskAuth` / `maskPhone`
- 兑换会**花真 AI豆**（上游无幂等键）⇒ 界面上的「现在试一次」是显式动作，不自动跑
- 登录的**口令**先按协议哈希再发出去（`SHA1("fetion.com.cn:" + 口令)`，大写 hex），
  不上传明文；日志与错误信息里都不回显口令

> 面板里怎么装：[docs/install.md](docs/install.md)

## 面板契约（0.4）

面板侧的硬规则见面板仓 `docs/plugin-contract.md`（相对路径
`../../panel-llrt/docs/plugin-contract.md`）：

- **产物只进仓库 `dist/panel-llrt/`**，`PANEL_LLRT_PLUGINS` 也不许指向面板仓；
  面板仓的 `plugins/` 只有面板自己的 `webui-demo`（R1 / R2）。
- 上线是“仓库 → 实例插件目录”，不经面板仓中转；`~/panel-3030/plugins` 仅为本机示例。
- 只面向 0.4：不写 `atLeast('0.3.0')` 这类兼容分支，下限写进清单 `min_panel`（R5）。
- 缺能力在面板仓加 API，别在插件里造轮子（R6）。

## 发布（面板 0.4 的 zip）

资产名 `mcloud-plugin-<version>-panel<NN>.zip`（NN 由清单 `min_panel` 推，当前 0.7.0 → `panel07`），挂在
<https://github.com/asunajs/mcloud-plugin/releases>；同目录还有 `.sha256`。

```bash
npm run build                # 产物 → dist/panel-llrt/（4 个 .js + 4 个清单 + mcloud.webui/）
npm run build:dir            # 同上，但出**目录式**插件（四个入口 import 同一份 mcloud/lib/）
npm run pack                 # → dist/mcloud-plugin-<version>-panel<NN>.zip（+ .sha256、SHA256SUMS）
```

**必须从干净 worktree 或 tag 打包**：`scripts/zip.mjs` 固定 DOS 时间戳（1980-01-01），
相同输入产生相同 sha256。脏工作树会把未提交改动放入资产，导致发布哈希无法复现：

```bash
git worktree add /tmp/rel-vX.Y.Z vX.Y.Z
cd /tmp/rel-vX.Y.Z && npm ci && npm run build && npm run pack
```

**发完还要同步官方货架**（`asunajs/panel-single-plugins` 的 `catalog.json`）—— 那是「插件商店」
的目录，商店卡片上「版本」那一格读的就是它。漏了这一步，商店会一直显示旧版本 + 旧哈希：

```bash
# catalog.json 里 mcloud 那条改三处：version / asset / sha256（= Release 资产的 digest）
gh release view v<version> --json assets -q '.assets[].digest'   # 核对哈希
```

版本、资产名与 sha256 必须同批更新；任一字段残留旧值都会导致商店卡片显示旧版本或旧哈希。

面板 → 插件卡片 → **配置** 中的表单由 `mcloud.panel.json` 声明，只有主插件读取：

| 插件 | 配置项 | 存储位置 |
|---|---|---|
| `mcloud` | `daily_budget_s`（日常一趟的**建议**预算，60–43200 秒；上限跟着面板走，插件不再自己夹。改完要重载插件才重新注册，生效值在面板任务页改） | `mcloud.daily.budget_s` |
| `mcloud` | `exchange_enabled`（定时抢兑开关） | `mcloud.exchange.schedule.enabled` |
| （子任务开关的公共默认） | `task_signin` / `task_expansion` / `task_app_task` / `task_redpack` / `task_tokenpk` / `task_play_ai` | 见下「子任务开关」——**在插件页的账号工具栏改**，不在面板的插件配置里 |

### 子任务开关（按账号 + 公共默认）

「日常」一条任务里有六族互不相干的事，可以**逐个关**（关掉的那族一个请求都不发）：

| 开关 | 管什么 | 缺省 |
|---|---|---|
| 每日签到 | 签到 / 签到翻倍 / 复活卡 | 开 |
| 任务拓展 | 随机文件上传 + 快照（跑完自己清理） | 开 |
| App 任务 | App 任务清单与打卡、**分享领奖** | 开 |
| 云手机 | 红包派对（**会往用户的云机里装应用**） | **关** |
| 算力大作战 | 活动任务、阶段奖励、代抽 | 开 |
| 趣玩AI | 读模块与任务表；执行 AI 助手、AI 相机、扫描文档、AI 录音转写、AI 云笔记及已接入的图片工具；未接入任务不登记，理由见 `docs/play-ai.md`。抽奖另有**默认关**开关 | 开 |

注意：**「许愿码」不是第七个开关**：它跟着「日常」那一趟跑（第 ⑫ 步），没有单独的开关 id。
它只领上游标了「能自动推进」的那几条（每日打卡 / 云朵签到 / PC 上传），
「豆换码」另有**缺省关**的开关（花的是用户的 AI豆）。判据见 [`docs/wish-codes.md`](docs/wish-codes.md)。

取值三层，**账号那层赢**：

```text
账号层  mcloud.task.<id>.on        账号页 → 卡片「设置」→「这个号跑哪些任务」
公共层  config.json 的 task_<id>    账号页 → 工具栏「公共默认」
缺省    （见上表）
```

- 账号层写 `'1'`/`'0'`，**空串 = 没设过**（跟随公共层）。「跟随公共」按钮就是把这一格清空；
- 公共层**没写** = 用缺省（不往用户的 `config.json` 里塞默认值）；
- 老键 `mcloud.redpack.enabled` / `mcloud.tokenpk.enabled` 会在加载时**一次性**搬到
  `mcloud.task.redpack.on` / `mcloud.task.tokenpk.on`（值归一、旧键置空、幂等）。

### 从旧版 `asign.json` 导入

首次安装且只有旧版 mcloud-sign 的 `asign.json` 时：

- **面板**：账号页工具栏 →「导入旧配置」→ 粘贴整份 JSON →「先看看会搬什么」→「导入」；
- **CLI**：`mcloud-sign config:import --config asign.json --data-dir <面板的 plugin-data/mcloud> [--dry-run]`。

两端走**同一份**解析与落地（`src/mcloud/legacyImport.ts`）。会搬：账号、云手机/算力大作战的开关、
`standalone.http|ws.*` → `cli.*`；**不认识的键不搬**，会在结果里列出来。幂等、不改旧文件。

历史版本曾使用 `configOverlay.ts` 与 `mcloud.cfg.applied` 指纹合并多处配置来源。该机制已删除：
当前只有 `config.json` 一份配置，所有入口写同一位置，不再需要合并。迁移边界见
`src/host/fs/configMigrate.ts`。