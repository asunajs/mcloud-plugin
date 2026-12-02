// 趣玩AI赢好礼（`National_playAI`）的**只读**协议层：端点、请求构造、回执解析。纯函数。
//
// 形状来源：`mcloud-capture/mcloud/capture/app-play-ai-samples.txt`
// 与 `app-playai-2026-11-26-samples.txt`（2026-11-26 复核）。两份都是 iOS App WebView 实拍。
//
// # 该协议族与算力大作战的关系
//
// 同一个 `funai` 端点族、同一套 `jwttoken`、**同一张 `activityid: sign_in_3`**（跨页残留值）。
// 差别在页面与判据：
//
// ```text
// page/getmodule → 门户页模块（moduleId 1-250730；带 drawTimes/drawsUsed/todayGetLotteryCount）
// timed/getmodule → 主题/限时模块数组（moduleId 形如 2-261104-1，随周次变 ⇒ 不许写死）
// taskIds[] → 每个模块下的任务 {id, taskName, taskSign, isComplete, innerLink…}
// ```
//
// # 三条**验证**出来的判据（写代码前先记住，别"优化"掉）
//
// ① **`taskSign` 只认 `0` 才走 `page/register`**：`1` = 邀请（走分享链路）、
// `2` = AI录音转写 —— ** 已成功执行**（见下），走 `timed/transcriptioncompleted`。
// ⇒ 只有 `1`（邀请）仍「需手动」；`2` 现在会做。
// ② **`register` 的响应零信息**（`{"code":0,"result":0}`）：成败只能**回读 `getmodule`**
// 看那条 `isComplete` 有没有翻位（验证隔 68 秒才翻；点一下不等于完成）。
// ③ **`moduleId` 会变**（页面那个 `1-250730` 稳定，主题那批 `2-261104-*` 随周次换）
// ⇒ 一律从 `getmodule` 现取，代码里不许有 moduleId 常量。
//
// # 本文件只做"读"
//
// 写口（`page/register` / `page/lottery` / `timed/lottery`）在下一轮接，形状先按抓包写好常量，
// 但**不导出构造器** —— 免得有人同时调一个还没验证过的写口。

import { H5_APP_VERSION, rootOrDefault } from './h5.ts';
import type { BuiltRequest } from './h5.ts';
import { parseSignInEnvelope } from './envelope.ts';

/** 活动市场名（`activityid` 头与所有写口的 `marketName` 都用它）。 */
export const PLAYAI_MARKET = 'National_playAI';
/** 活动页路径与渠道号（实拍两次一致：`path=National_playAI&sourceid=1044`）。 */
export const PLAYAI_PAGE_PATH = 'portal/cloudCircle/v1/index.html';
export const PLAYAI_SOURCE_ID = '1044';
/** 活动页 URL（不含 `token=`；抓包里带的是页口令，插件不复用）。 */
export const PLAYAI_REFERER =
  `https://m.mcloud.139.com/${PLAYAI_PAGE_PATH}` +
  `?path=${PLAYAI_MARKET}&sourceid=${PLAYAI_SOURCE_ID}&enableShare=1`;

/** 活动页 URL：**带上 `token=`**（有才带）。
 *
 *  实拍：手动抽奖成功的每一发，referer 都是
 *  `…/cloudCircle/v1/index.html?path=National_playAI&sourceid=1044&enableShare=1&token=YZsidssolg…`
 *  —— 少了 `token` 只是一个能打开的普通页面地址，不是"这个活动页"。 */
export function playAiReferer(s: PlayAiSession): string {
  const base = PLAYAI_REFERER;
  return s.pageToken !== undefined && s.pageToken !== ''
    ? `${base}&token=${encodeURIComponent(s.pageToken)}`
    : base;
}

/** 端点（都在 `m.mcloud.139.com/ycloud` 下）。 */
export const PLAYAI_EP = {
  /** 门户页模块（含任务表） */
  page: '/ycloud/funai/api/page/getmodule',
  /** 主题/限时模块数组 */
  timed: '/ycloud/funai/api/timed/getmodule',
  prizes: '/ycloud/funai/api/page/prizes',
  /** 邀请码（**还没接**：`taskSign:1` 的邀请链路插件不做） */
  invite: '/ycloud/funai/api/invite/getcode',
  /** 写：点一件任务（该次**不接**） */
  register: '/ycloud/funai/api/page/register',
  lottery: '/ycloud/funai/api/page/lottery',
  /** 埋点（见 `journalingRequest`）。抽奖/点任务前发 —— 页面自己也是这么做的。 */
  journaling: '/ycloud/visitlog/journaling',
  /** `taskSign=2`（AI录音转写）的完成口 —— 在 cmcc-plugin 侧真成功执行后迁来 */
  transcriptionCompleted: '/ycloud/funai/api/timed/transcriptioncompleted',
  timedLottery: '/ycloud/funai/api/timed/lottery',
  /** 点完任务之后，页面用**这一发**换一枚 aiTools 的票（GET、无 body）。
   *  实拍：`?targetSourceId=001005`，紧跟在 `page/register` 之后、打开工具页之前。
   *  注意别与 `h5session` 的 `querySpecTokenV2` 混淆 —— 那是 POST 换 SSO，
   *  这个是 GET 换**工具站**的票，两个接口。 */
  specToken: '/ycloud/api/cloud/userdomain/v2/querySpecToken',
} as const;

/** 规则里写死的上限（`getByMarketName` 的 `result.rule` 第 (三) 条）。 */
export const PLAYAI_DAILY_CHANCE_CAP = 5;

/** 会话里与请求头有关的那几格（与算力/签到族同一个 `Session` 形状）。 */
export interface PlayAiSession {
  jwt: string;
  cookie?: string | undefined;
  userAgent?: string | undefined;
  /** 账号的用户域（`userInfo.userDomainId`）。服务端靠它认"这个用户的活动账" ——
   *  实拍的手动成功请求把它放在 **cookie** 里（`userDomainId=…`），不放头里。 */
  userDomainId?: string | undefined;
  /** 活动页 URL 里的 `token=`（SSO token）。实拍的手动成功请求 referer 带它。 */
  pageToken?: string | undefined;
}

/**
 * 该协议族的头画像。
 * 注意：两点**照实拍、别"统一"**：
 * · `activityid` 打的是 `sign_in_3`（跨页残留值，两次实拍 32/148 发里条条如此）；
 * · `showloading` 是**逐口不同**的：`page/getmodule` 实拍 `true`、`timed/getmodule` 实拍 `false`
 * （见 09-25 样本 §7.6）。所以它进参数，不写死。
 */
/** `appversion`。
 *
 *  两种实拍值，**都不影响成败**：
 *  · App 内嵌 WebView：`13.4.1.0`（真实 App 版本）；
 *  · 浏览器直接打开：`0.0.0.0`（页面拿不到 App 版本）。
 *  两者都有中奖记录 ⇒ 发哪个都行。这里跟 App 那个，因为插件的请求本来就在
 *  模拟 App 侧的调用（UA 也是 App 的）。 */
export const PLAYAI_APP_VERSION = '13.4.1.0';

/** 活动标识（`activityid` 头）。
 *
 *  ⚠ 这一格**没有证据说它必需**：浏览器里中奖的那一发**完全不带它**，
 *  而 App 内嵌 WebView 的实拍里它有两个不同值（`National_TokenPK` / `National_Getprize`）。
 *  它是壳层把 `localStorage.marketName` 原样写进头的，不是这一页设的。
 *
 *  保留它是因为"带上也没坏处"（三种情况都 `code:0`），不是因为它必需。
 *  别把它当判据：抽奖中不中与它无关。 */
export const PLAYAI_ACTIVITY_ID = 'National_Getprize';

export function playAiHeaders(
  s: PlayAiSession,
  opts: { showLoading?: boolean } = {},
): Record<string, string> {
  const h: Record<string, string> = {
    accept: '*/*',
    appversion: PLAYAI_APP_VERSION,
    referer: playAiReferer(s),
    jwttoken: s.jwt,
    // 下面这几个是"浏览器/壳层总会带"的。服务端要不要没有直接证据，但手动成功的每一发都在。
    origin: 'https://m.mcloud.139.com',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    'accept-language': 'zh-CN,zh-Hans;q=0.9',
    activityid: PLAYAI_ACTIVITY_ID,
  };
  if (opts.showLoading !== undefined) h.showloading = opts.showLoading ? 'true' : 'false';
  if (s.userAgent !== undefined && s.userAgent !== '') h['user-agent'] = s.userAgent;
  // cookie 不是"一条"，是**一组**。实拍里浏览器那发带了 10 条，其中账号相关的三条是
  // `JSESSIONID`、`jwtToken`（与头同值）、`userDomainId`。
  //
  // ⚠ 我们只发后两条，**不发** `loadSession` 里那条 `JSESSIONID`。
  //
  // 那条会话是**签到页**换票时建的（`path=newsignin`），不是活动页的。
  // 活动页自己有会话：实拍里 `visitlog/journaling` 的响应会下发一条
  // `set-cookie: JSESSIONID=…`，页面随后就用它 —— 两条会话不是一回事。
  //
  // 拿签到页的会话去抽奖，服务端按它查活动状态查不到，于是回 `isWin:0` 而**不报错**。
  // 反证：实拍可用的那个号（10 中 8）`session.cookie` 是**空串**，
  // 另外两个号都带着签到页会话，抽了十几发一发没中。
  //
  // 所以这里只放"账号身份"那两条，不放别人的会话。
  const jar: string[] = [`jwtToken=${s.jwt}`];
  if (s.userDomainId !== undefined && s.userDomainId !== '') {
    jar.push(`userDomainId=${s.userDomainId}`);
  }
  h.cookie = jar.join('; ');
  return h;
}

function playAiUrl(path: string, base: string | undefined): string {
  const root = rootOrDefault(base, 'https://m.mcloud.139.com').replace(/\/+$/, '');
  return `${root}${path}`;
}

/** 门户页模块（GET，无 query；实拍 12246 字节）。 */
export function pageModuleRequest(s: PlayAiSession, base?: string | undefined): BuiltRequest {
  return {
    url: playAiUrl(PLAYAI_EP.page, base),
    method: 'GET',
    // 实拍：这一口带 `showloading: true`
    headers: { ...playAiHeaders(s, { showLoading: true }), 'cache-control': 'no-cache' },
    body: undefined,
  };
}

/** 主题/限时模块（GET，无 query；实拍 8870 字节）。**`showloading: false`**。 */
export function timedModuleRequest(s: PlayAiSession, base?: string | undefined): BuiltRequest {
  return {
    url: playAiUrl(PLAYAI_EP.timed, base),
    method: 'GET',
    headers: { ...playAiHeaders(s, { showLoading: false }), 'cache-control': 'no-cache' },
    body: undefined,
  };
}

/** 本活动的奖品记录（GET）。实拍（11-26）：`showloading: true`。 */
export function prizesRequest(s: PlayAiSession, base?: string | undefined): BuiltRequest {
  return {
    url: playAiUrl(PLAYAI_EP.prizes, base),
    method: 'GET',
    headers: { ...playAiHeaders(s, { showLoading: true }), 'cache-control': 'no-cache' },
    body: undefined,
  };
}

/**
 * 点一件任务（**写**）：`{moduleId,taskId}` 两键，回 `{"code":0,"result":0}`。
 * 注意：回执**零信息**（`result` 是数字 0）：这一次算不算数，只能回读 `getmodule`
 * 看那条 `isComplete` 有没有翻位（见文件头 ②）。
 */
export function registerRequest(
  s: PlayAiSession,
  moduleId: string,
  taskId: string,
  base?: string | undefined,
): BuiltRequest {
  return {
    url: playAiUrl(PLAYAI_EP.register, base),
    method: 'POST',
    headers: {
      ...playAiHeaders(s, { showLoading: true }),
      'content-type': 'application/json;charset=UTF-8',
      origin: 'https://m.mcloud.139.com',
      'cache-control': 'no-cache',
    },
    body: JSON.stringify({ moduleId, taskId }),
  };
}

/**
 * 报「AI录音转写做完了」（**写**）：`taskSign=2` 的完成口。
 * 在 cmcc-plugin 侧验证：POST 这个端点后，回读 `getmodule` 该条任务从
 * 「可完成」消失（`isComplete` 翻位）。隔壁原先标的是「走法零样本 ⇒ 需手动」，
 * 这条把那个空白补上了。
 * body 与 `register` 同形：`{moduleId,taskId}`。
 */
export function transcriptionCompletedRequest(
  s: PlayAiSession,
  moduleId: string,
  taskId: string,
  base?: string | undefined,
): BuiltRequest {
  return {
    url: playAiUrl(PLAYAI_EP.transcriptionCompleted, base),
    method: 'POST',
    headers: {
      ...playAiHeaders(s, { showLoading: true }),
      'content-type': 'application/json;charset=UTF-8',
      origin: 'https://m.mcloud.139.com',
      'cache-control': 'no-cache',
    },
    body: JSON.stringify({ moduleId, taskId }),
  };
}

/**
 * 落地页在**读模块之前**会先打这几发「活动配置」请求（实拍顺序，全部 `code:0`）：
 *
 * ```text
 * GET /ycloud/manager/commonMarketconfig/getByMarketName?marketName=National_playAI
 * GET /ycloud/manager/util/notice?marketName=National_playAI
 * GET /ycloud/manager/commonMaintain/isMaintain?marketName=National_playAI
 * GET /ycloud/manager/publicParam/getValue?marketName=login&paramName=loginSwitch
 * GET /ycloud/api/timestamp
 * ```
 *
 * 为什么值得发：这几发是页面**加载配置**的固定动作，服务端拿它们把"这个 market 这次到访"
 * 记下来。实拍里能抽中的号都是走过这条链的；只发读模块 + 抽奖的号十几发全空。
 * 它们全是只读 GET，不写任何东西，发错也不会有副作用。
 *
 * 注意 `getValue` 那条的 `marketName` 是 **`login`**（不是 `National_playAI`），照抄实拍。
 */
export function marketPreflightRequests(
  s: PlayAiSession,
  base?: string | undefined,
): BuiltRequest[] {
  const m = PLAYAI_MARKET;
  const paths = [
    `/ycloud/manager/commonMarketconfig/getByMarketName?marketName=${m}`,
    `/ycloud/manager/util/notice?marketName=${m}`,
    `/ycloud/manager/commonMaintain/isMaintain?marketName=${m}`,
    '/ycloud/manager/publicParam/getValue?marketName=login&paramName=loginSwitch',
    '/ycloud/api/timestamp',
  ];
  return paths.map((path) => ({
    url: playAiUrl(path, base),
    method: 'GET' as const,
    headers: playAiHeaders(s),
    body: undefined,
  }));
}

/**
 * 点完任务后换工具站票那一发（GET、无 body）。
 *
 * 实拍时序（浏览器里点一件任务）：
 * ```text
 * POST /ycloud/funai/api/page/register          ← 上报"我要做这件"
 * GET  /ycloud/api/timestamp                    ← 取服务器时间
 * GET  /ycloud/api/cloud/userdomain/v2/querySpecToken?targetSourceId=001005
 * GET  https://yun.139.com/aiTools/…            ← 拿这枚票打开工具页真正做
 * ```
 * 少了这一发，工具页就没有票可用 —— 而**上报已经发出去了**，于是服务端记着
 * "这个号点了任务"，但工具那边从没真的做过。抽奖时它对不上账。
 */
export function taskSpecTokenRequest(s: PlayAiSession, base?: string | undefined): BuiltRequest {
  return {
    url: playAiUrl(`${PLAYAI_EP.specToken}?targetSourceId=001005`, base),
    method: 'GET' as const,
    headers: playAiHeaders(s),
    body: undefined,
  };
}

/**
 * 埋点（`visitlog/journaling`）。**form-urlencoded**，不是 JSON。
 * 实拍（`page/lottery` 前一条）：
 * ```text
 * POST /ycloud/visitlog/journaling
 * module=uservisit&optkeyword=National_playAI_click_lottery_task&sourceid=1044&marketName=National_playAI
 * ```
 * 注意：页面在"点任务/抽奖"前后都会打一发，且关键事件常常**成对**（`_notApp` 后缀那一份）。
 * 上游**要不要**它没有证据（直播族那边有"少发埋点整条链被静默拒掉"的先例，
 * 见 `liveFlower.ts` 头注）。这里选择先发送；失败不影响主链，调用方自行吞掉错误。
 */
export function journalingRequest(
  s: PlayAiSession,
  optkeyword: string,
  base?: string | undefined,
): BuiltRequest {
  return {
    url: playAiUrl(PLAYAI_EP.journaling, base),
    method: 'POST',
    headers: {
      // ⚠ 埋点必须**带账号身份**（`jwttoken` + cookie + referer）。
      //
      // 实拍：页面的每一发埋点都带着这三样。只发 `content-type` + `accept` 时，
      // 服务端收到的是**匿名**上报 —— 记不进这个号的账上，于是抽奖那一步查不到
      // "这个号确实在活动里点过抽奖"，回 `isWin:0` 而**不报错**。
      // 反证：一个在 App 里真打开过、埋点记录完整的号，同样的抽奖请求一发就中。
      ...playAiHeaders(s),
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      accept: '*/*',
    },
    body:
      'module=uservisit' +
      `&optkeyword=${encodeURIComponent(optkeyword)}` +
      '&sourceid=1044' +
      '&marketName=National_playAI',
  };
}

/**
 * 进活动页那一批 —— 实拍自**浏览器打开落地页**（不是 App 内嵌 WebView，两者不同）。
 *
 * 顺序固定，但**分在两处发**（调用方按实拍切）：
 * ```text
 * National_playAI_pv             ← 登录之前
 * National_playAI_cookie_login   ← 登录成功
 *   （page/getmodule + timed/getmodule）
 * National_playAI_cookie         ← 读完模块之后
 * National_playAI_cookie_notApp
 * National_playAI_cookie_isOts
 * ```
 *
 * 注意三处与"看起来该有的"不同：
 * · 是 **`cookie`** 不是 `client` —— `_client` 那一族事件名根本不存在；
 * · 后缀是 **`_notApp`**（浏览器分支），不是 `_app`；发 `_app` 等于谎报自己在 App 里；
 * · `National_Activity_click` / `_35389` / `_client_isApp` **不在这条链上** ——
 *   那是 App 内嵌 WebView 的分支，浏览器打开时没有它们。
 *
 * 少了这些不会报错（回包一律 `code:0`），但服务端拼不出"这个号来过这个活动"的到访记录。
 */
export function enterPageJournalingKeywords(): string[] {
  return [
    // 实拍（浏览器打开落地页）：`pv` 在**登录之前**就发了，其余三条在登录之后。
    // 调用方按这个顺序发即可；中间那次 `tyrzLogin` 由换票链负责。
    'National_playAI_pv',
    // 登录成功那一条（实拍在 `pv` 之后、`cookie` 三条之前）
    'National_playAI_cookie_login',
    'National_playAI_cookie',
    'National_playAI_cookie_notApp',
    'National_playAI_cookie_isOts',
  ];
}

/**
 * 点一件任务时那**一对**（实拍 `[257]` / `[258]`，在 `lottery` 埋点之前）。
 * 与进页面那批**分开**：它是"点了哪个按钮"，不是"来过这个活动"。
 */
export function taskClickJournalingKeywords(): string[] {
  return ['National_playAI_click_task_btn', 'National_playAI_click_task_btn_notApp'];
}

/**
 * 抽奖前那对埋点。**第一次和后续不一样** —— 这是实拍核出来的，不是猜的：
 * | 第几发 | `optkeyword` |
 * | --- | --- |
 * | 第 1 发 | `National_playAI_click_lottery_task`（+ `_app`） |
 * | 第 2 发及以后 | `National_playAI_click_continueLottery`（+ `_app`） |
 * | 没中之后再抽 | `National_playAI_click_noprize_tinue`（+ `_app`）—— 注意：`tinue` 是**上游拼错**的，照抄 |
 * 注意：早期实现曾写成 `click_lottery`，该事件不存在。一次抽奖包含两条埋点，
 * 真实顺序（`playai-lottery.har`）：
 * ```text
 * 401 journaling [lottery_task]        ← 第 1 发，两条之间夹了 5 张转盘图
 * 407 journaling [lottery_task_app]
 * 408 page/lottery
 * 413 page/getmodule                   ← 回读余额
 * 414 journaling [continueLottery_app] ← 第 2 发，`_app` 反而在前
 * 415 journaling [continueLottery]
 * 416 page/lottery
 * ```
 * ⇒ 两条都要发；**先后顺序不稳定**（不同发里相反），别当成契约。
 * `round` 从 1 开始：1 ⇒ `lottery_task`，2+ ⇒ `continueLottery`。
 */
export function lotteryJournalingKeywords(round = 1): string[] {
  const base =
    round <= 1 ? 'National_playAI_click_lottery_task' : 'National_playAI_click_continueLottery';
  return [base, `${base}_notApp`];
}

/** 「没中，继续抽」那对（上游拼成 `noprize_tinue`，照抄别修）。 */
export function noPrizeContinueKeywords(): string[] {
  return ['National_playAI_click_noprize_tinue', 'National_playAI_click_noprize_tinue_notApp'];
}

/** 点一件任务时打的那一对。`taskId` 是趣玩AI 的 id（`007` / `aizhushou` …）。 */
export function taskJournalingKeywords(taskId: string): string[] {
  // 实拍（浏览器里点底部任务卡）：
  //   `National_playAI_click_bottomtask_3Drenou`
  //   `National_playAI_click_bottomtask_034`
  // 那两段**就是 API 返回的 `taskIds[].id` 原值**，一个字符都没动 ——
  // 所以这里也照原样拼，不做任何清洗。
  //
  // 注意：**不许自己"归一化"** id（去符号 / 转小写 / 补零）。
  // 埋点事件名是服务端按 id 逐字对表的，改一个字符就变成一条不存在的事件，
  // 而回包照样 `code:0` —— 那种错查不出来。
  // 若哪天出现含特殊字符的 id，先拿实拍确认它在那条事件名里怎么出现，再决定怎么拼。
  return [`National_playAI_click_bottomtask_${taskId}`, `National_playAI_click_bottomtask_${taskId}_notApp`];
}

/**
 * 抽一次（**写**）：body 只带 `moduleId`（实拍七发逐字 `{"moduleId":"1-250730"}`）。
 * 注意：判"中没中"**只看 `isWin`**：`isWin:0` 时 `prizeId/prizeName/prizeUrl` 三键都是 `null`，
 * 但 `prizeType` **有值**（`1`）—— 拿 `prizeType` 当"有没有奖品"的信号会判错。
 */
export function lotteryRequest(
  s: PlayAiSession,
  moduleId: string,
  base?: string | undefined,
): BuiltRequest {
  return {
    url: playAiUrl(PLAYAI_EP.lottery, base),
    method: 'POST',
    headers: {
      ...playAiHeaders(s, { showLoading: true }),
      'content-type': 'application/json;charset=UTF-8',
      origin: 'https://m.mcloud.139.com',
      'cache-control': 'no-cache',
    },
    body: JSON.stringify({ moduleId }),
  };
}

/**
 * 刮奖前的埋点（实拍 2026-12-02：`National_playAI_click_scratch` 两发，
 * 紧跟其后就是 `timed/lottery` —— 中间只隔 3 毫秒）。
 *
 * 与抽奖那对（`_click_lottery_task` / `continueLottery`）是**不同的关键字**：
 * 刮刮乐是"点击刮奖"，抽奖是"点击抽奖任务"。别混用。
 */
export function scratchJournalingKeywords(): string[] {
  return ['National_playAI_click_scratch', 'National_playAI_click_scratch_notApp'];
}

/**
 * 主题模块**刮奖**（写）：`POST /ycloud/funai/api/timed/lottery`，body `{"moduleId":"2-…"}`。
 *
 * 与 `page/lottery` 是**两条独立的线**：页面模块（`1-…`）按 `drawTimes` 余额抽；
 * 主题模块（`2-…`）是**一次性刮刮乐**，每模块一次、刮完记 `drawTime`。
 * 实拍（2026-12-02）这一发中了 10云盘专属AI豆。
 *
 * 注意 `moduleId` **必须现取**（`2-261104-1` 这种随周次变），不许写死。
 */
export function timedLotteryRequest(
  s: PlayAiSession,
  moduleId: string,
  base?: string | undefined,
): BuiltRequest {
  return {
    url: playAiUrl(PLAYAI_EP.timedLottery, base),
    method: 'POST',
    headers: {
      ...playAiHeaders(s, { showLoading: true }),
      'content-type': 'application/json;charset=UTF-8',
      origin: 'https://m.mcloud.139.com',
    },
    body: JSON.stringify({ moduleId }),
  };
}

/**
 * 这个主题模块现在能不能刮。
 *
 * 判据逐字照页面 JS（`National_playAI.*.js` 的渲染条件）：
 * ```js
 * de.drawTime
 *   ? 显示结果
 *   : de.isCompleteTask && !de.drawTime ? 显示刮奖按钮 : 不显示
 * ```
 * `isCompleteTask` 是页面自己算的：`taskIds` **全部** `isComplete === 1`。
 *
 * 三条缺一不可：① 是主题模块（有任务、没有 `drawTimes` 那套余额）；
 * ② 任务全做完；③ 还没刮过（`drawTime` 空）。
 */
export function canScratch(m: PlayAiModule): boolean {
  if (m.drawTime !== '') return false;
  if (m.tasks.length === 0) return false;
  // 页面模块（1-…）走 `page/lottery`，不是刮刮乐
  if (m.drawTimes !== null) return false;
  return m.tasks.every((t) => t.isComplete === true);
}

/** 一次抽奖的结果（只留判据格 + 奖品名）。 */
export interface PlayAiDraw {
  /** `isWin === 1` 才算中；没有这个键 ⇒ `null`（判不出来就别当成功） */
  win: boolean | null;
  prizeName: string;
  prizeType: number | null;
}

export function parseDraw(result: unknown): PlayAiDraw {
  const o = (typeof result === 'object' && result !== null ? result : {}) as Record<string, unknown>;
  const raw = o['isWin'];
  // 注意：只认 1/0（数字或数字串）。缺键 / 别的值 ⇒ null，**不当成功也不当没中**
  const win = raw === 1 || raw === '1' ? true : raw === 0 || raw === '0' ? false : null;
  return {
    win,
    prizeName: typeof o['prizeName'] === 'string' ? o['prizeName'] : '',
    prizeType: typeof o['prizeType'] === 'number' ? o['prizeType'] : null,
  };
}

// 解析

/** 一件任务（**原样留几个判据格**，别把整条对象塞进状态）。 */
export interface PlayAiTask {
  /** 任务 id（`003` / `aizhushou` / `204` …；跨族共享，判据是 `(moduleId, taskId)` 这一对） */
  id: string;
  name: string;
  /** `0` = 走 `page/register`；`1` = 邀请（不做）；`2` = AI录音转写（走 `timed/transcriptioncompleted`） */
  taskSign: number;
  /** 服务端的事后翻位 —— **完成判据只看这一格** */
  isComplete: boolean;
  /** `taskDesc` 原始文本（写着奖励，例如「抽奖次数+1」） */
  desc: string;
  /** 深链（`mcloud://…` 或 `https://yun.139.com/aiTools/#/…`） */
  innerLink: string;
  /** 归属模块（`1-250730` / `2-261104-1` …） */
  moduleId: string;
}

/** 一个模块（门户页那一个 / 主题那三个）。 */
export interface PlayAiModule {
  moduleId: string;
  subtitle: string;
  /** 活动窗口（`2025-05-28T00:00:00` 这种墙钟串；主题模块没有） */
  startTime: string;
  endTime: string;
  /** 活动开关位（实拍 `1` = 开）。`0` 时页面自己也不让做。 */
  flag: number | null;
  /** 页面模块才有；主题模块是 `null`（实拍如此，别当成 0） */
  drawTimes: number | null;
  drawsUsed: number | null;
  todayGetLotteryCount: number | null;
  /**
   * 主题模块的**刮奖时间**（页面模块是 `null`）。有值 = 这个模块已经刮过了。
   *
   * 页面 JS 的判据（`National_playAI.*.js`）：
   * ```js
   * de.drawTime
   *   ? 显示刮奖结果（drawResult / 谢谢参与）
   *   : de.isCompleteTask && !de.drawTime ? 显示刮奖按钮 : 不显示
   * ```
   * ⇒ **每个主题模块只能刮一次**，条件是"它的任务全做完 + 没刮过"。
   */
  drawTime: string;
  /** 刮出来的奖品名（没中时是空串） */
  drawResult: string;
  tasks: PlayAiTask[];
}

/** 读一份 `getmodule` 的 `result`（单个对象或数组，两口同形）。 */
export function parseModules(result: unknown): PlayAiModule[] {
  const one = (raw: unknown): PlayAiModule | null => {
    if (typeof raw !== 'object' || raw === null) return null;
    const o = raw as Record<string, unknown>;
    const moduleId = typeof o['moduleId'] === 'string' ? o['moduleId'] : '';
    if (moduleId === '') return null;
    const num = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? v : v === null || v === undefined ? null : Number(v);
    const tasks: PlayAiTask[] = [];
    for (const t of Array.isArray(o['taskIds']) ? o['taskIds'] : []) {
      const it = (typeof t === 'object' && t !== null ? t : {}) as Record<string, unknown>;
      const id = it['id'] === undefined || it['id'] === null ? '' : String(it['id']);
      if (id === '') continue;
      tasks.push({
        id,
        name: typeof it['taskName'] === 'string' ? it['taskName'] : '',
        // 注意：缺省给 `9`（"未知档"）而不是 `0`：`0` 会被当成"可以 register"
        taskSign: typeof it['taskSign'] === 'number' ? it['taskSign'] : 9,
        isComplete: it['isComplete'] === 1 || it['isComplete'] === true || it['isComplete'] === '1',
        desc: typeof it['taskDesc'] === 'string' ? it['taskDesc'] : '',
        innerLink: typeof it['innerLink'] === 'string' ? it['innerLink'] : '',
        moduleId,
      });
    }
    const s = (k: string): string => (typeof o[k] === 'string' ? (o[k] as string) : '');
    return {
      moduleId,
      subtitle: s('subtitle') || s('title'),
      startTime: s('startTime'),
      endTime: s('endTime'),
      flag: typeof o['flag'] === 'number' ? o['flag'] : null,
      drawTimes: num(o['drawTimes']),
      drawsUsed: num(o['drawsUsed']),
      todayGetLotteryCount: num(o['todayGetLotteryCount']),
      drawTime: typeof o['drawTime'] === 'string' ? o['drawTime'] : '',
      drawResult: typeof o['drawResult'] === 'string' ? o['drawResult'] : '',
      tasks,
    };
  };
  if (Array.isArray(result)) return result.map(one).filter((x): x is PlayAiModule => x !== null);
  const single = one(result);
  return single === null ? [] : [single];
}

/** 一条负责"读"的汇总（只读；不碰任何写口）。 */
export interface PlayAiReading {
  modules: PlayAiModule[];
  /** 页面模块（`1-…`）与主题模块合在一起的任务总数 */
  total: number;
  /** 已完成 / 可登记（`taskSign:0` 或 `2` 且未完成）/ 需手动（`taskSign:1` 邀请） */
  done: number;
  runnable: number;
  manual: number;
  /**
   * **今日获得**（`todayGetLotteryCount`）= `drawTimes + drawsUsed`。
   *
   * 三个数各归一位（抓包 11 个时刻闭环，见 `mcloud-capture` 的
   * `app-play-ai-samples.txt` §7.10）：
   * · `drawTimes`  —— **可抽奖**（余额）。完成任务 +1，抽一次 -1；
   * · `drawsUsed`  —— **已使用**。抽一次 +1；
   * · `todayGetLotteryCount` —— **今日获得**。完成任务 +1，**抽奖不动**。
   *
   * 所以它不会因为抽奖变小：判"今天攒够没有"用它，判"现在能不能抽"用 `canDraw`。
   * 拿 `drawTimes - drawsUsed` 当余额是**重复扣**（`drawTimes` 本身就已经是余额）。
   */
  todayGot: number | null;
  /** **可抽奖**次数（`drawTimes`）。它本身已经是余额，别再减 `drawsUsed`。 */
  canDraw: number | null;
}

/**
 * 活动还在不在（**只读**：用插件本来就读到的模块判断，不多发请求）。
 * 注意：为什么要判：活动结束之后，该协议族会每天照读照点 —— 日志上看着在干活，
 * 其实什么也拿不到。R9 那条"错过就等下一个窗口、不假装补上了"同样适用：
 * 结束了就说结束了，别每天刷一遍"0 件任务"。
 * `flag === 0` 也算结束（页面自己也不让做）。`endTime` 是墙钟串（`2026-12-31T23:59:59`），
 * 解析不出来就**当它还在**（宁可多跑一趟，也不因为解析失败把好端端的活动停掉）。
 */
export function activityState(
  modules: readonly PlayAiModule[],
  nowMs: number,
): { live: boolean; why: string } {
  const page = pageModule(modules);
  if (page === undefined) return { live: false, why: '没读到门户页模块' };
  if (page.flag === 0) return { live: false, why: '活动已下线（flag=0）' };
  if (page.endTime !== '') {
    const end = Date.parse(page.endTime);
    if (Number.isFinite(end) && nowMs > end) {
      return { live: false, why: `活动已结束（${page.endTime.slice(0, 10)}）` };
    }
  }
  return { live: true, why: '' };
}

/**
 * 门户页那个模块（带 `drawTimes/drawsUsed/todayGetLotteryCount` 的那一个）。
 * 注意：判据是**计数是不是 `null`**，不是 `moduleId` 的前缀：主题模块的这三个格子实拍全是
 * `null`，而页面模块有值。按 `2-` 前缀猜是能跑，但那是在猜 id 的命名规则 ——
 * 上游哪天换前缀就会静默认错模块（抽奖的 `moduleId` 也跟着错）。
 */
export function pageModule(modules: readonly PlayAiModule[]): PlayAiModule | undefined {
  return modules.find((m) => m.drawTimes !== null) ?? modules[0];
}

export function summarize(modules: readonly PlayAiModule[]): PlayAiReading {
  const tasks = modules.flatMap((m) => m.tasks);
  const page = pageModule(modules);
  return {
    modules: [...modules],
    total: tasks.length,
    done: tasks.filter((t) => t.isComplete).length,
    runnable: tasks.filter((t) => !t.isComplete && (t.taskSign === 0 || t.taskSign === 2)).length,
    manual: tasks.filter((t) => !t.isComplete && t.taskSign !== 0 && t.taskSign !== 2).length,
    todayGot: page ? page.todayGetLotteryCount : null,
    // 注意：`drawTimes` 已经是"还剩几次"（实拍 11 个时刻：todayGet = drawTimes + drawsUsed）
    canDraw: page ? page.drawTimes : null,
  };
}

/**
 * 任务名的**短名**：上游给的是整句营销名（「智能抠图，一键抠图超轻松」），
 * 日志里只需要逗号前那一段。
 */
export function shortTaskName(name: string): string {
  const head = name.split(/[，,]/)[0] ?? '';
  return (head.trim() === '' ? name : head).trim();
}

/**
 * 给界面/日志的一行读数。
 * 注意：措辞有两处讲究（`stepLog.lineLevel` 按词着色）：
 * · 用「**要手动**」而不是「需手动」—— 后者会命中"需要用户动手"那条规则被涂成**黄**，
 * 可这一行是**读数**（跟「今日云朵」一类），不是待调用方执行的动作；
 * · 不出现 `moduleId`（`1-250730` 这种）—— 那是插件内部的对号用的，用户不认。
 */
export function readingLine(r: PlayAiReading): string {
  const bits = [`${r.modules.length} 个模块`, `${r.total} 件任务`];
  if (r.done > 0) bits.push(`${r.done} 件已完成`);
  if (r.runnable > 0) bits.push(`${r.runnable} 件可做`);
  if (r.manual > 0) bits.push(`${r.manual} 件要手动`);
  if (r.canDraw !== null && r.canDraw > 0) bits.push(`可抽 ${r.canDraw} 次`);
  // 注意：写「今日」不写「今天」：`lineLevel` 里「今天」是**过程信息**（灰）的触发词，
  // 而这一行是读数（跟「今日云朵」同一类），要 info。
  else if (r.todayGot !== null) {
    // 带上规则里的日上限 —— 只写「已得 0 次」看不出还剩多少空间
    bits.push(`今日已得 ${r.todayGot} 次（上限 ${PLAYAI_DAILY_CHANCE_CAP}）`);
  }
  return bits.join(' · ');
}

/**
 * 调一次 `getmodule` 并把信封解开（**只读**）。
 * 与算力族同一个口径：`{code,msg,result}`，`code` 数字或数字串都见过。
 */
export function parseEnvelope(
  text: string,
): { ok: true; result: unknown } | { ok: false; error: string } {
  let env: ReturnType<typeof parseSignInEnvelope>;
  try {
    env = parseSignInEnvelope(text);
  } catch (e) {
    // 非 JSON / 形状不对：如实报（别当成"没有任务"）
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!env.ok) return { ok: false, error: `服务端说 ${env.message || `code=${env.code}`}` };
  return { ok: true, result: env.result };
}
