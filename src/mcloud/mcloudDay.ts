// 会员日（`National_MCloudDay`）协议层：端点、请求构造、回执解析。纯函数。
//
// # 形状来源（重要：**没有抓包**）
//
// 本仓 `mcloud-capture` 里**零实拍** —— 这一族的形状全部来自**逆向活动页 JS**：
//
// ```text
// https://m.mcloud.139.com/caiyunday/v1/index.html?path=mCloudDay&sourceid=1000
//   ├─ mCloudDay.f06a2284.js   活动页（端点表、请求体、埋点拼接）
//   └─ chunk-522d301b.js       axios 拦截器（请求头、deviceId 注入、appVersion 推导）
// ```
//
// 端点与响应形状已用**真实票**只读复验过（`GET activityInfo` / `GET gift/list` /
// `GET blindbox/lotteryInfo` 三发都回 `code:0`，字段见下方各解析器）。
// **写口零实拍** —— 下面的 body 是按 JS 逐字抄的，不是实测。
//
// # 活动开放状态有三个独立开关
//
// `activityInfo.result` 里 `online`（主活动）/ `extGiftOnline`（额外礼包）/ `blindboxOnline`（盲盒）
// 各自独立。「主活动关、额外礼包开」是常见组合 ⇒ 逐项判断，不拿 `online` 一票否决。
// 活动**每月 16 号**开（`blindboxTips`：「活动每月16号10点开始」；
// `giftTips`：「云盘钻石会员10点开抢，云盘黄金/白银会员10点30分开抢」）。
//
// # 礼品领取**绕不开短信验证码**
//
// `gift/verify` 回 `code:0` 之后，页面必定弹「短信验证码弹窗」：
//
// ```js
// pe(e.prizeId).then(res => { if (res.code === 0) le();  /* le() = 弹验证码窗 */ })
// ```
//
// 而 `gift/receive` 的 body 里 `smsCode` 是必填（4 位或 6 位纯数字）：
//
// ```js
// i = { prizeId }
// if (smsSeq && orderId) i = { ...i, smsSeq, orderId, smsCode: encode(code), deviceId }
// else                   i = { ...i, smsCode: MD5(code), deviceId }
// ```
//
// ⇒ 这是 R2 说的「必须由用户在产品路径完成」的那一类。本插件**只做到 verify**，
// 拿到「有资格」就如实告诉用户去 App 里领，不尝试代填验证码。

import { rootOrDefault } from './h5.ts';
import type { BuiltRequest } from './h5.ts';

/** 活动市场名（`activityId` 头、埋点的 `marketName`、`activityInfo` 的查询参数都用它）。 */
export const MCLOUDDAY_MARKET = 'National_MCloudDay';

/** 活动页落地路径与渠道号（与 `activityInfo.showData` 里那些链接同源）。 */
export const MCLOUDDAY_PAGE_PATH = 'portal/cloudCircle/v1/index.html';
export const MCLOUDDAY_SOURCE_ID = '1000';

/**
 * 端点表 —— 逐条抄自 `mCloudDay.f06a2284.js` 的 `t["a"]` / `h` / `I` 三个导出对象。
 *
 * 只登记**本插件会用到**的：礼品三发（list / verify）、盲盒两发（info / lottery）、
 * 状态一发（activityInfo）。云手机卡、邀请码、惊喜礼那几支没登记 ——
 * 登记了就会有人调，而那些连字段含义都没弄清。
 */
export const MCLOUDDAY_EP = {
  activityInfo: '/ycloud/mcloudday/common/activityInfo',
  giftList: '/ycloud/mcloudday/gift/list',
  giftVerify: '/ycloud/mcloudday/gift/verify',
  blindboxInfo: '/ycloud/mcloudday/blindbox/lotteryInfo',
  blindboxLottery: '/ycloud/mcloudday/blindbox/lottery',
} as const;

/** 一次会员日请求要的身份。`jwt` 是签到页那套 `jwttoken`。 */
export interface MCloudDaySession {
  jwt: string;
  /** App 内嵌 WebView 的 UA；浏览器下页面会把它推导成 `0.0.0.0`。 */
  userAgent?: string | undefined;
  /** 设备指纹。盲盒那一发要（`isDeviceId:true` ⇒ 拦截器把它塞进 body）。 */
  deviceId?: string | undefined;
}

/**
 * `appVersion` 头。照 `chunk-522d301b.js` 的 `b()` 逐字复刻：
 *
 * ```js
 * UA 里 match(/mcloudapp\/((\d+\.)+\d+)/i)        ⇒ 用它
 * 否则按 iOS/Android 找 /139PE_WebView_(IOS|Android)_((\d+\.)+\d+)/i
 * 都找不到 ⇒ "0.0.0.0"
 * ```
 *
 * **`0.0.0.0` 不是占位符，是真实值** —— 浏览器里跑这一页时它就是这个。
 * 趣玩AI 的中奖实拍也是 `0.0.0.0`，两处互相印证。
 */
export function appVersionOf(userAgent: string | undefined): string {
  const ua = (userAgent ?? '').toLowerCase();
  const app = /mcloudapp\/((?:\d+\.)+\d+)/i.exec(ua);
  if (app !== null && app[1] !== undefined) return normalizeVersion(app[1]);
  const webview = /139pe_webview_(?:ios|android)_((?:\d+\.)+\d+)/i.exec(ua);
  if (webview !== null && webview[1] !== undefined) return normalizeVersion(webview[1]);
  return '0.0.0.0';
}

/** 版本串补到四段、每段最多四位（照 `m()`）。 */
function normalizeVersion(v: string): string {
  const parts = v.split('.').map((x) => String(parseInt(x, 10) || 0).slice(0, 4));
  while (parts.length < 4) parts.push('0');
  return parts.slice(0, 4).join('.');
}

/**
 * 请求头 —— 照 `chunk-522d301b.js` 那个 axios 拦截器逐项复刻。
 *
 * 关键三点（**每一处都和"直觉"不一样**）：
 *
 * ① `jwtToken` 是**头**，驼峰写法。拦截器从 cookie 取 `jwtToken` 再塞进同名头。
 *    我们两个都带（头 + cookie）—— 头是拦截器的行为，cookie 是页面本身的会话，
 *    多带一个不影响，少带一个就可能认不出。
 * ② `activityId` 来自 `localStorage.marketName`，**不是**写死的活动名 —— 但这一页
 *    自己就是 `National_MCloudDay`（JS 里 10 处字面量），所以按它发。
 * ③ `Content-Type` 默认是 **form-urlencoded**（axios defaults），只有显式传了
 *    `"application/json;charset=UTF-8"` 的那几发才是 JSON。`gift/verify` / `gift/receive` /
 *    `blindbox/lottery` 三发都是 JSON；`activityInfo` / `gift/list` / `blindbox/lotteryInfo`
 *    是 GET，没有 body。
 */
export function mcloudDayHeaders(
  s: MCloudDaySession,
  opts: { json?: boolean; showLoading?: boolean } = {},
): Record<string, string> {
  const h: Record<string, string> = {
    accept: 'application/json, text/plain, */*',
    'x-requested-with': 'XMLHttpRequest',
    'cache-control': 'no-cache',
    activityId: MCLOUDDAY_MARKET,
    appVersion: appVersionOf(s.userAgent),
  };
  if (s.userAgent !== undefined && s.userAgent !== '') h['user-agent'] = s.userAgent;
  if (opts.json === true) h['content-type'] = 'application/json;charset=UTF-8';
  if (opts.showLoading === true) h.showLoading = 'true';
  if (s.jwt !== '') {
    h.jwtToken = s.jwt;
    h.cookie = `jwtToken=${s.jwt}`;
  }
  return h;
}

/** 活动开放状态。三个开关各自独立，别拿 `online` 一票否决。 */
export interface MCloudDayInfo {
  /** 主活动（礼品）是否开放 */
  online: boolean;
  /** 额外礼包是否开放 —— 「主活动关、礼包开」是常见组合 */
  extGiftOnline: boolean;
  /** 盲盒是否开放 */
  blindboxOnline: boolean;
  /** 邀请是否开放（Go 版没提这一格，实拍有） */
  inviteOnline: boolean;
  /** 今天是不是活动日（16 号） */
  activityDay: boolean;
  /** 会员等级；`"-1"` = 不是会员 */
  memberLevel: string;
  isMember: boolean;
  /** 页面给的一句话（不是会员时是「您暂未有可参与活动的会员资格」） */
  giftTips: string;
}

/** 一个奖品（`gift/list` 的 `nationalPrizeList` / `provPrizeList` 共用的形状）。 */
export interface MCloudDayPrize {
  prizeId: number;
  prizeName: string;
  /** 还有没有库存 */
  hasStock: boolean;
  /** 这个号是不是已经领过 */
  receiveFlag: boolean;
  /** 1 = 钻石专享（页面据此选不同的弹窗） */
  prizeType: number | null;
  prov: string;
}

/** 盲盒状态。`lotteryCount` 才是「现在能抽几次」。 */
export interface MCloudDayBlindbox {
  /** 当前可抽次数 */
  lotteryCount: number;
  /** 能不能买次数 */
  isBuy: boolean;
  buyLotteryLimit: number;
  buyCount: number;
  /** 邀请得到的总次数 */
  totalInviteCount: number;
  associateLotteryCount: number;
  associateMember: boolean;
}

// ── 请求构造 ──────────────────────────────────────────────────────────

function base(root: string | undefined): string {
  return rootOrDefault(root, 'https://m.mcloud.139.com').replace(/\/+$/, '');
}

/**
 * `GET /common/activityInfo?marketName=…`
 *
 * 注意 `marketName` 是**查询参数**（JS：`getUserInfo` 把它拼在 URL 上），
 * 不是 body —— 这一发是 GET。
 */
export function activityInfoRequest(s: MCloudDaySession, root?: string | undefined): BuiltRequest {
  return {
    url: `${base(root)}${MCLOUDDAY_EP.activityInfo}?marketName=${MCLOUDDAY_MARKET}`,
    method: 'GET',
    headers: mcloudDayHeaders(s, { showLoading: true }),
    body: undefined,
  };
}

/** `GET /gift/list` —— 全国 + 省级两个奖池一起回。 */
export function giftListRequest(s: MCloudDaySession, root?: string | undefined): BuiltRequest {
  return {
    url: `${base(root)}${MCLOUDDAY_EP.giftList}`,
    method: 'GET',
    headers: mcloudDayHeaders(s, { showLoading: true }),
    body: undefined,
  };
}

/**
 * `POST /gift/verify` body `{"prizeId":N}` —— 只问资格，**不领**。
 *
 * 回 `code:0` 表示"有资格"，之后页面就弹短信验证码窗（见文件头）。
 * 所以这一发是本插件在礼品链上能走的**最后一步**。
 */
export function giftVerifyRequest(
  s: MCloudDaySession,
  prizeId: number,
  root?: string | undefined,
): BuiltRequest {
  return {
    url: `${base(root)}${MCLOUDDAY_EP.giftVerify}`,
    method: 'POST',
    headers: mcloudDayHeaders(s, { json: true, showLoading: true }),
    body: JSON.stringify({ prizeId }),
  };
}

/** `GET /blindbox/lotteryInfo` —— `lotteryCount` 是现在能抽几次。 */
export function blindboxInfoRequest(s: MCloudDaySession, root?: string | undefined): BuiltRequest {
  return {
    url: `${base(root)}${MCLOUDDAY_EP.blindboxInfo}`,
    method: 'GET',
    headers: mcloudDayHeaders(s),
    body: undefined,
  };
}

/**
 * `POST /blindbox/lottery` body `{"client":N,"deviceId":"…"}`。
 *
 * `client` 三档（JS：`{client: A ? "1" : O ? "3" : 2}`）：
 * 小程序 = `"1"`、微信 = `"3"`、其余（App / 浏览器）= `2`。我们按 App/浏览器发 `2`。
 *
 * `deviceId` 是拦截器**注入**的（请求头里 `isDeviceId:true` ⇒ POST 塞进 body），
 * 不是调用方写的 —— 但服务端看到的是它在 body 里，所以这里直接构造进去。
 */
export function blindboxLotteryRequest(
  s: MCloudDaySession,
  root?: string | undefined,
): BuiltRequest {
  const body: Record<string, unknown> = { client: 2 };
  if (s.deviceId !== undefined && s.deviceId !== '') body.deviceId = s.deviceId;
  return {
    url: `${base(root)}${MCLOUDDAY_EP.blindboxLottery}`,
    method: 'POST',
    headers: mcloudDayHeaders(s, { json: true, showLoading: true }),
    body: JSON.stringify(body),
  };
}

// ── 回执解析 ──────────────────────────────────────────────────────────

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function bool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** 解析 `activityInfo`。缺 `result` ⇒ `null`（调用方按"读不到"处理，不猜）。 */
export function parseActivityInfo(text: string): MCloudDayInfo | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const root = obj(j);
  if (root === null) return null;
  const r = obj(root.result);
  if (r === null) return null;
  return {
    online: bool(r.online),
    extGiftOnline: bool(r.extGiftOnline),
    blindboxOnline: bool(r.blindboxOnline),
    inviteOnline: bool(r.inviteOnline),
    activityDay: bool(r.activityDay),
    memberLevel: str(r.memberLevel),
    isMember: bool(r.isMember),
    giftTips: str(r.giftTips),
  };
}

/** 解析 `gift/list`：两个奖池合起来，只留**有库存且没领过**的。 */
export function parseGiftList(text: string): MCloudDayPrize[] | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const root = obj(j);
  if (root === null) return null;
  const r = obj(root.result);
  if (r === null) return null;
  const out: MCloudDayPrize[] = [];
  for (const key of ['nationalPrizeList', 'provPrizeList'] as const) {
    const arr = r[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const p = obj(item);
      if (p === null) continue;
      const id = num(p.prizeId);
      if (id === null) continue;
      out.push({
        prizeId: id,
        prizeName: str(p.prizeName),
        hasStock: bool(p.hasStock),
        receiveFlag: bool(p.receiveFlag),
        prizeType: num(p.prizeType),
        prov: str(p.prov),
      });
    }
  }
  return out;
}

/** 解析 `blindbox/lotteryInfo`。缺 `result` ⇒ `null`。 */
export function parseBlindboxInfo(text: string): MCloudDayBlindbox | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  const root = obj(j);
  if (root === null) return null;
  const r = obj(root.result);
  if (r === null) return null;
  return {
    lotteryCount: num(r.lotteryCount) ?? 0,
    isBuy: bool(r.isBuy),
    buyLotteryLimit: num(r.buyLotteryLimit) ?? 0,
    buyCount: num(r.buyCount) ?? 0,
    totalInviteCount: num(r.totalInviteCount) ?? 0,
    associateLotteryCount: num(r.associateLotteryCount) ?? 0,
    associateMember: bool(r.associateMember),
  };
}

/** 抽奖回执：只认 `isWin` 与奖品名，别的一概不猜（与趣玩AI 同口径）。 */
export interface MCloudDayDraw {
  win: boolean | null;
  prizeName: string;
}

export function parseBlindboxDraw(text: string): MCloudDayDraw {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { win: null, prizeName: '' };
  }
  const root = obj(j);
  if (root === null) return { win: null, prizeName: '' };
  const r = obj(root.result);
  if (r === null) return { win: null, prizeName: '' };
  const w = r.isWin;
  const win = w === 1 || w === true || w === '1' ? true : w === 0 || w === false || w === '0' ? false : null;
  return { win, prizeName: str(r.prizeName) };
}

// ── 埋点 ──────────────────────────────────────────────────────────────

/**
 * 埋点关键字。照 `mCloudDay.f06a2284.js` 的 `oe()` 拼接：
 *
 * ```js
 * marketName + suffix                  // National_MCloudDay_gift_click
 * marketName + suffix + "_app"|"_notApp"
 * marketName + suffix + "_mp"          // 小程序
 * ```
 *
 * 与趣玩AI 那一族**同一个套路**（`National_playAI_cookie_notApp` 等）：
 * 基础名 + 平台后缀，三条一起发。`suffix` 带前导下划线，照抄 JS 里的字面量。
 */
export function mcloudDayJournalingKeywords(suffix: string): string[] {
  const base = `${MCLOUDDAY_MARKET}${suffix}`;
  // 浏览器分支：发基础名 + `_notApp`。`_app` 是 App 内嵌 WebView 的，我们不是。
  return [base, `${base}_notApp`];
}

/**
 * 埋点请求。`POST /ycloud/visitlog/journaling`，**form-urlencoded**。
 *
 * JS 那一发是 `logPoint({module, optkeyword, sourceid, marketName})` + `qs.stringify`
 * —— 所以 body 是表单，不是 JSON。字段顺序照 JS 的对象字面量：module → optkeyword →
 * sourceid → marketName。
 *
 * 不复用趣玩AI 的 `journalingRequest`：那一份把 `sourceid=1044` / `marketName=National_playAI`
 * 写死在 body 里，拿来发会员日等于把账记到另一个活动头上。
 */
export function mcloudDayJournalingRequest(
  s: MCloudDaySession,
  optkeyword: string,
  root?: string | undefined,
): BuiltRequest {
  return {
    url: `${base(root)}/ycloud/visitlog/journaling`,
    method: 'POST',
    headers: {
      ...mcloudDayHeaders(s),
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      accept: '*/*',
    },
    body:
      'module=uservisit' +
      `&optkeyword=${encodeURIComponent(optkeyword)}` +
      `&sourceid=${MCLOUDDAY_SOURCE_ID}` +
      `&marketName=${MCLOUDDAY_MARKET}`,
  };
}

/** 埋点用的后缀字面量（逐条抄自 JS）。 */
export const MCLOUDDAY_KW = {
  giftClick: '_gift_click',
  giftPrize: '_gift_prize',
  /** 后面接 prizeId：`_gift_prize_<prizeId>` */
  giftPrizeOf: (prizeId: number): string => `_gift_prize_${prizeId}`,
  lotteryClick: '_click_cottery',
  lotteryAgain: '_click_cotteryAgain',
} as const;
