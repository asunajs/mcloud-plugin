# 趣玩AI赢好礼（`National_playAI`）

> **状态：读取、登记、执行、回读验证已接入日常第 ④.7 步；抽奖默认关闭。**
> 判据来源：实际环境实拍，无第三方参考实现。

## 0. 证据（只有实拍，没有第三方实现）

1. `mcloud-capture/mcloud/capture/app-play-ai-samples.txt` —— 2026-09-25 三轮
  （进页 / 点任务 / 真做一件并抽了三次），原始 HAR 在那边 `har/2026-09-25-playai-*.har`。
2. `mcloud-capture/mcloud/capture/app-playai-2026-11-26-samples.txt` —— 2026-11-26 复核
  （进页 + 一次任务登记），原始 HAR `har/2026-11-26-playai-portal.har`。

注意：两次之间**任务表与主题模块都换过**（`2-260907-*` → `2-261104-*`，任务从 15 件到 15 件但内容不同），
所以代码里**没有任何 `moduleId` 常量**，一律现读。

注意：同一件任务会**同时出现在页面模块和主题模块**里（实拍：`004` 两处都有）。规则成文是
「相同任务只能获得 1 次」⇒ 挑任务时**按 taskId 去重**：任一模块里已完成、或今天在任一模块里
点过，就整件跳过。不这么做的话，换个 `moduleId` 再点一次是白发一发，回读不翻位还会给出
一个莫名其妙的 pending。

## 1. 端点

| 用途 | 方法 | 路径 |
| --- | --- | --- |
| 门户页模块（含任务表、次数） | GET | `/ycloud/funai/api/page/getmodule` |
| 主题/限时模块（数组） | GET | `/ycloud/funai/api/timed/getmodule` |
| 本活动奖品记录 | GET | `/ycloud/funai/api/page/prizes` |
| 邀请码 | GET | `/ycloud/funai/api/invite/getcode` |
| **点一件任务（写）** | POST | `/ycloud/funai/api/page/register`，body `{moduleId,taskId}` |
| **抽一次（写）** | POST | `/ycloud/funai/api/page/lottery`，body `{moduleId}` |
| 刮刮乐（写，**未接**） | POST | `/ycloud/funai/api/timed/lottery`，body `{moduleId}` |

头画像：`jwttoken` / `appversion` / `referer`（本页 H5）/ `cache-control: no-cache`；
写口另加 `content-type: application/json;charset=UTF-8` 与 `origin`。

- 注意：**`showloading` 逐口不同**：`page/getmodule` 与 `page/prizes` 是 `true`，
  `timed/getmodule` 是 `false`（两次实拍一致）。
- 注意：**`activityid` 不发**：它是壳层把 `localStorage.marketName` 原样写进请求头的
  （谁最后写过谁就赢），09-25 那轮是 `sign_in_3`、11-26 那轮是 `National_TokenPK`，
  同一批端点两次都 `code:0` ⇒ 上游不看它。编一个值就是猜。

## 2. 三条实现判据

1. **`taskSign` 决定走哪一口**（**已全部验证**，2026-11-27）：
  - `0` → `page/register`（点一件，然后要靠动作链做完）；
  - `1` → 邀请（分享链路，**不发上报**，要真人邀好友）；
  - `2` → `timed/transcriptioncompleted`（**独立完成口**，一发就完，见下）。
  ⇒ 只有邀请任务仍需手动完成。`taskSign=2` 已于 2026-11-26 在实际环境验证成功，
  不再属于未验证分支。
2. **`register` 的回执零信息**（`{"code":0,"msg":"success","result":0}`）：
  点了不等于做完。判据只有**回读 `getmodule` 看那条 `isComplete` 有没有翻位**
  （09-25 实拍：点了 003、也进了工具，8 小时里一直是 `0`；另一件 `aizhushou`
  是用户在 AI 助手里聊完 68 秒后才翻的）。
3. **`moduleId` 随周次变** ⇒ 现读，别写死。认"门户页那个模块"看的是**计数有没有值**
  （`drawTimes !== null`），不是 id 前缀。

次数口径（09-25 同日 11 个时刻闭环）：`todayGetLotteryCount == drawTimes + drawsUsed`
⇒ `drawTimes` **本身已是余额**，别再减 `drawsUsed`。规则成文：每日最多 5 次、
邮箱版与云盘版共用、**相同任务只算 1 次**、当日有效。

## 3. 状态机（`src/mcloud/tasks/playAi.ts`）

```text
list      读两个模块 → 落读数 → **活动还在吗**（endTime / flag）→ 挑**一件**
          （taskSign=0 + 未完成 + 今天未登记 + 插件已实现）
register  POST page/register → 记进 tried（不论成败）
act       复用算力族的动作层（stepAction），一次推一步
verify    再读一次 getmodule → **只有 isComplete 翻位才算做完**
          （动作**成了**且没翻位 ⇒ 等 3 秒**再读一次**；动作没成不等；
            两次都没翻才写「已上报，服务端还没认」）
draw      开了代抽且 drawTimes > 0 时抽一发（一趟最多一发）
```

- **活动结束就停**：`endTime` 过了或 `flag=0` ⇒ 不再点、不再抽，只留一句「已结束」。
  判据只用本来就读到的模块（**不多发请求**）；`endTime` 解析不出来时**当它还在** ——
  宁可多跑一趟，也不因为解析失败把好端端的活动停掉。
- 一趟最多执行 **3 件**（`PLAYAI_TASKS_PER_RUN`），`drain` 上限 **32** 步。
  达到步数上限时 `drain` 报告“未完成”，不能把“步骤预算耗尽”当成业务失败；
- **同一天第二趟会重开一轮**（否则 `phase='done'` 会把这一族当天封死），`tried` 带过来；
- **动作没成也照样回读** —— 那件事可能本来就算完成；失败那句进 `lines`。

### 支持的十三件任务

`PLAYAI_ACTION_KEYS` 登记 12 个动作键，AI 录音转写使用独立完成口，共支持 13 件。
其中 8 件图片工具已通过直接调用算法接口接入，不再依赖 `aiTools` H5 登录态：

| 趣玩AI 任务 | 动作 | 落盘 | 怎么找到的 |
| --- | --- | --- | --- |
| `aizhushou`（AI 助手） | `aiAssistant`（灵犀对话） | **不落盘**（09-25 实拍零 `hcy/file/create`） | `innerLink` 是 `aiAssistantGlobal` |
| `aixiangji`（AI 相机） | `aiCamera`（识图 → 对话） | 会落一张图，**已登记**，链尾清理会删（F-153） | `innerLink` 是 `main/aiCamera` |
| `204`（扫描文档） | `aiCamera` | 同上 | 同上（`target=document`） |
| `ailuyinzhuanxie`（AI 录音转写） | **独立完成口** `timed/transcriptioncompleted` | 不落盘 | 抓包 §7.8：`taskSign=2` 不走 `register` |
| `yunbiji`（AI 云笔记） | `createNote`（笔记鉴权 → 建 → 回读） | 建一条笔记 | `innerLink` 是 `featureServices?linkUrl=0|2040`；动作层早就有（算力族 107 号） |
| **`003`（智能抠图）** | **`aiToolsMatting`** → `/api/image/edit/portraitMatting` | 不落用户云盘 | 与头像同一套 body，只换路径与 `context.source` |
| **`008`（老图片修复）** | **`aiToolsRestore`** → `/api/image/edit/restore` | 同上 | 注意：**`supplierType` 必须是 8**（填 4 回「该功能尚未开发」） |
| **`009`（画质修复）** | **`aiToolsQuality`** → `/api/image/edit/qualityRestore` | 同上 | 同上（`supplierType: 8`） |
| **`034`（AI快照）** | **`aiToolsSnapshot`** → `/api/image/faceswap` | 同上 | 注意：**另一种 body**：`personList`（放一张脸）+ `extJson.templateImg`（固定模板图），不是那 7 个字段 |
| **`3Drenou`（3D人偶）** | **`aiToolsDoll`** → `/api/image/edit/faceAnime` | 同上 | 注意：与 AI漫画风**共用**同一路径，靠 `supplierType:"7"`（**字符串**）+ `style:"plastic_bubble_figure"`（风格**名**）+ `addWatermark:true` 区分 |
| **`006`（智能消除）** | **`aiToolsEraser`** → `/api/image/edit/erasure` | 同上 | 注意：要一张 `maskBase64`（涂抹蒙版）。插件没有触屏，内置一张**同尺寸固定蒙版**（中间一块方形）⇒ 效果是"去掉中间那块"，不是用户手涂的那块 |
| **`031`（AI表情包）** | **`aiToolsEmoji`** → `/api/image/emo` | 同上 | 注意：**第三种 body**：`templateUrl` 要用模板的 **`templateSamp`**（`.mov`），模板从广告位 `66344` 拉 |
| **`007`（AI 头像）** | **`aiToolsAvatar`**：直接调 `ai.yun.139.com/api/image/avatar/cartoon` 把图生成出来 | **不落用户云盘**（结果落在算法侧的签名 URL，24h 有效） | 2026-11-27 抓包 + 静态提取，见下节 |

挑的**偏好**：不落盘的排前面（`ACTION_RANK`）。`aiToolsAvatar` 默认排最后 ——
它**消耗算法额度**（`estimateTokenUsage` 7136），先把不耗额度的做完。

#### AI 头像（`007`）走的是**另一套**：aiTools，不是动作链

前面五件复用原生工具动作链；`007` 使用独立算法接口。生成成功后由服务端核对完成状态。
链路（2026-11-27 实际环境验证，某账号）：

```text
① POST ai.yun.139.com/api/image/avatar/cartoon   body 七个字段（缺一个就「参数错误」）
                                        → data.taskId
② POST /api/outer/async/task/result  {"taskId"}  → data.status 1 → 2 → **3 = 完成**
③ 回读 funai 的 page/getmodule                  → 007.isComplete 变 1
```

- **鉴权用 `auth`**（`Authorization: Basic …`），由传输层按 `AUTH_DOMAINS` 自动注入 ——
  见 `docs/auth-families.md` §5。不是 `jwttoken`、也不是 `ssoToken`；
- **图片默认用内置那张**（`src/mcloud/aiToolsPhoto.ts`，748×748 JPEG q85）：
  这类算法要**一张人脸照**，而插件没有相册读取权（面板运行时只有 `fs.existsSync`）；
- **`supplierType` 是唯一真正要紧的字段**（2026-11-27 验证）：同一个 `restore` 路径，
  填 `4` 回「该功能尚未开发」、填 `8` 就正常出 taskId ——
  **填错的表现像"上游没做"**，最容易误判；
- `imageExt` 与 base64 前缀**验证不影响成败**（`png`/`jpeg`、带不带 `data:image/jpeg;base64,`
  都能出 taskId）⇒ 代码里统一 `png` + 裸 base64，不给每件配这两格。
- **`034` AI快照是不同的形态**：它调的是 `/api/image/faceswap`（**换脸**），
  body 是 `personList: [{sendType, channelId, imageExt, base64}]` + `extJson: "{\"templateImg\":\"<素材 URL>\"}"`
  + `style: 1009` + `supplierType: 0` + `poseIdList: [0]`。
  模板是一张**固定素材图**（`material_media/20250116/…png`），抓包里只见过这一个。
  注意：换脸必须有一张**能检出人脸**的图，所以内置默认那张（人脸照）正好；纯色图会被拒
  （`face/analysis` 会回 `existFace: false`）。

#### 未接入的任务与算法边界

| taskId | 工具 | 原因 |
| --- | --- | --- |
| `004` | AI漫画风 | 参数正确仍返回 `10022001 该功能尚未开发`；另一次提交成功但算法状态为 `4`，上游未完成生成 |




注意：还有一个**队列上限**：连发到第 4 个会回 `10000112 您当前还有任务正在处理中`。
实现里没做并发，一趟串行做，所以正常路径碰不到；但**手动连着试**会撞上。

注意：**蒙版不是关键，`supplierType` 才是**：智能消除这一族要 **8**。
用 4 的时候一直回「Mask图不能为空」，看着像"缺参数"，其实是供应商填错了 ——
2026-11-27 从 `_buildEliminateParams()` 里才看出来。
蒙版本身的**内容不敏感**（全黑 / 全白 / 白框 / 带 alpha 的 RGBA 全都 `status=3`），
但**尺寸必须和照片一致**。

注意：**3D 人偶算得慢**：验证要 **9 次以上轮询**（30 秒开外），其余几件 1–2 次就好。
`AI_MAX_POLLS` 按最慢的给到 12（≈36 秒）；再慢就交给回读 —— 打满不算"没成"。

#### 图片工具接口边界

9 件任务的 `innerLink` 指向 `yun.139.com/aiTools/#/xxx?token=#ssoToken#`：
智能抠图、AI 头像、AI 快照、表情包、老图片修复、画质修复、智能消除、AI 漫画风、3D 人偶。
2026-11-27 对 `aiTools` 前端 bundle 的静态分析确认以下接口与加密方式：

```text
POST https://ai.yun.139.com/aitools/applet/content/createUploadTask
POST https://ai.yun.139.com/aitools/applet/task/getLastTaskRecordStatus
加密：AES-CBC/Pkcs7，key = appKey，iv = appKey 末 16 位 → base64
appKey：按 module 编号写在 bundle 中
```

这些 H5 接口要求独立的 `aiTools` token。该 token 需要
`auth-rebuild/permission/v1.0/login`、`mcloud-client: 10805`、`mcloud-skey` 与短信验证码；
使用仓库的 `jwttoken` 交换会返回 `05050009 非法的token！`。因此插件不复刻 H5 登录链，
而是使用现有鉴权直接调用已核实的图片生成接口，再回读趣玩 AI 的 `isComplete`。
`aiTools` bundle 不含趣玩 AI 引用，完成状态由服务端跨工具核对，不能仅凭接口请求成功判定。

其余任务要求工具内部的具体动作：`zhishiku` 复用 `aiAssistant` 后，即使完成对话，
两次回读 `isComplete` 仍未翻转；`invite` 需要真实好友登录。此类任务保持未接入，
不能把“再抓一次包”视为充分条件。

## 4. 抽奖

- `page/lottery` 判"中没中"**只看 `isWin`**。四份真样本（09-25 HAR）：
  `20云盘专属AI豆`（`prizeType:2`）、`30云盘专属AI豆`、`0.41元支付宝话费红包`（`prizeType:1`）、
  没中（`prizeId/prizeName/prizeUrl` 全 `null`，而 `prizeType` **还是 1**）
  ⇒ **`prizeType` 不是"有没有奖"的信号**。
- 回执没有 `isWin` 时既不写"中了"也不写"没中"，只写「判不出中没中」。
- 开关 `mcloud.playai.draw` **缺省关**（花的是用户的次数），入口在「数据」页那张卡上；
  按天账 `mcloud.playai.draw.state = {day,drawn,wins}` 只用来报数，**不卡次数**。

## 5. 验证结果（2026-11-26/27，三个真实账号）

| 检查项 | 结论 |
|---|---|
| `register → act → verify` 实际环境执行 | 通过；多个账号完成动作并回读翻转 |
| 灵犀对话是否计入 AI 助手任务 | 通过；`aizhushou` 对话后 `isComplete` 翻转 |
| 图片工具接入 | 8 件通过直接算法接口完成并回读；AI 漫画风受上游 `10022001` 限制 |
| 其余任务 | 需要工具内部具体动作，未接入；见 §3「未接入的任务与算法边界」 |
| 刮刮乐 `timed/lottery` 响应体 | 未验证；缺少真实中奖样本 |

### 多任务执行边界

- **一趟可以执行多件**：`PLAYAI_TASKS_PER_RUN = 3`；实际环境已验证同一账号连续完成 3 件并全部翻转。
- **单件未翻转不阻断后续任务**：`pending` 只表示该件未被服务端确认，当前实现继续选择下一件，
  避免 AI 云笔记、AI 录音转写等可完成任务被一并跳过。

### 剩余验证缺口

| 缺口 | 补充方式 |
|---|---|
| 刮刮乐 `timed/lottery` 的响应体 | 需要真实中奖样本；该操作消耗主题每期的一次机会 |

## 5.5 真跑之后怎么判读（三种结局，各代表什么）

日志里出现哪一句，就决定了下一步该做什么：

| 日志那一句 | 含义 | 下一步 |
| --- | --- | --- |
| `「X」做完了（回读已翻位）` | **成了**：服务端认这一句 | 可以接抽奖；再考虑接别的工具 |
| `「X」已上报，服务端还没认 —— …` | 点了、动作也做了，但 `isComplete` 两次回读都没翻 | 那件事**要在工具里真做完才算**（不是点了就行）；换动作前先抓一轮"在工具里真做一次"的包 |
| `做「X」那一步没成：…` | 动作链断在某一段（换票 / 邮箱登录 / 拿鉴权 / 对话） | 看冒号后面那一段：`querySpecTokenV2 失败` = 邮箱那条链的入口；`queryUserToken` 之后失败 = 鉴权派生 |
| `这个号还没参加许愿活动`（许愿码那一族） | 上游说「心愿记录不存在，请先许愿」 | **不是失败**：去 App 里许一次愿 |

注意：只有第三种是**仓库这边**没做成。第二种是**上游不认**（`AI知识库` 试过：聊了但不翻位，
说明它要的是知识库里真建了东西）—— 那是最有价值的信息，别当成"再试一次就好"。

## 6. 验证方法

```bash
# 面板：插件页 →「调试」→ 勾「趣玩AI」→ 选一个号 →「只跑这个号」
# CLI（同一份参数解析）：
mcloud-sign --only playAI --account <账号 id> --force
```

只看这三行就够：`趣玩AI：… 件可做 …`（读数）、`「AI助手」已上报 …`（点）、
`「AI助手」做完了（回读已翻位）` 或 `… 服务端还没认`（判）。
