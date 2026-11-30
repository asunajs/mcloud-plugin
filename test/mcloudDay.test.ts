// 会员日（`National_MCloudDay`）协议层：解析器与请求形状。
//
// 这些断言的值全部来自**真实回执**（用真实票只读复验过三发 GET），不是编的：
// 端点与字段见 `src/mcloud/mcloudDay.ts` 文件头那张来源表。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MCLOUDDAY_KW,
  MCLOUDDAY_MARKET,
  activityInfoRequest,
  appVersionOf,
  blindboxInfoRequest,
  blindboxLotteryRequest,
  giftVerifyRequest,
  mcloudDayHeaders,
  mcloudDayJournalingKeywords,
  mcloudDayJournalingRequest,
  parseActivityInfo,
  parseBlindboxDraw,
  parseBlindboxInfo,
  parseGiftList,
} from '../src/mcloud/mcloudDay.ts';

const S = { jwt: 'JWT', userAgent: 'UA', deviceId: 'DEV' };

test('`activityInfo` 的三个开关各自独立 —— 主活动关、礼包开是常见组合', () => {
  // 真实回执（不带票的那一发就是这一组值）
  const real = JSON.stringify({
    code: 0,
    msg: 'success',
    result: {
      online: false,
      extGiftOnline: true,
      blindboxOnline: false,
      inviteOnline: false,
      activityDay: false,
      memberLevel: '-1',
      isMember: false,
      giftTips: '您暂未有可参与活动的会员资格~',
    },
  });
  const info = parseActivityInfo(real);
  assert.notEqual(info, null);
  assert.equal(info?.online, false);
  assert.equal(info?.extGiftOnline, true, '礼包开着 —— 不能拿 online 一票否决');
  assert.equal(info?.blindboxOnline, false);
  assert.equal(info?.memberLevel, '-1');
  assert.equal(info?.isMember, false);
});

test('`activityInfo` 缺 result ⇒ null（不猜"没开"）', () => {
  assert.equal(parseActivityInfo('{"code":0}'), null);
  assert.equal(parseActivityInfo('不是 JSON'), null);
  assert.equal(parseActivityInfo('{"result":null}'), null);
});

test('`gift/list`：两个奖池合起来，`hasStock` 与 `receiveFlag` 各自照实读', () => {
  const real = JSON.stringify({
    code: 0,
    result: {
      nationalPrizeList: [
        { prizeId: 260415002, prizeName: '肯德基20元优惠满减券', hasStock: false, receiveFlag: false, prizeType: 1, prov: '全网' },
        { prizeId: 261111003, prizeName: '10元支付宝话费红包', hasStock: true, receiveFlag: false, prizeType: 1, prov: '全网' },
      ],
      provPrizeList: [
        { prizeId: 251231143, prizeName: '湖北2GB流量包', hasStock: true, receiveFlag: true, prizeType: null, prov: '湖北' },
      ],
    },
  });
  const list = parseGiftList(real);
  assert.equal(list?.length, 3, '两个池都要收');
  const kfc = list?.find((p) => p.prizeId === 260415002);
  assert.equal(kfc?.hasStock, false);
  const flow = list?.find((p) => p.prizeId === 261111003);
  assert.equal(flow?.hasStock, true);
  // 省级那件领过了
  const hubei = list?.find((p) => p.prizeId === 251231143);
  assert.equal(hubei?.receiveFlag, true);
  assert.equal(hubei?.prizeType, null, '`prizeType` 可以是 null（省级那批就有）');
});

test('`blindbox/lotteryInfo`：`lotteryCount` 是余额（现在能抽几次）', () => {
  const real = JSON.stringify({
    code: 0,
    result: {
      lotteryCount: 0,
      isBuy: false,
      buyLotteryLimit: 5,
      buyCount: 0,
      nonInvite: false,
      associateMemberType: '-1',
      associateMember: false,
      associateLotteryCount: 0,
      totalInviteCount: 0,
      surpriseBoxPrizeList: [],
    },
  });
  const box = parseBlindboxInfo(real);
  assert.equal(box?.lotteryCount, 0);
  assert.equal(box?.buyLotteryLimit, 5);
  assert.equal(box?.totalInviteCount, 0);
});

test('抽奖回执：只认 `isWin`，判不出就留 null（不编"没中"）', () => {
  assert.deepEqual(parseBlindboxDraw('{"code":0,"result":{"isWin":1,"prizeName":"某奖品"}}'), {
    win: true,
    prizeName: '某奖品',
  });
  assert.equal(parseBlindboxDraw('{"code":0,"result":{"isWin":0}}')?.win, false);
  assert.equal(parseBlindboxDraw('{"code":0,"result":{}}')?.win, null, '没有 isWin ⇒ null');
  assert.equal(parseBlindboxDraw('坏 JSON').win, null);
});

test('请求形状：`activityInfo` 是 GET + `marketName` 查询参数', () => {
  const r = activityInfoRequest(S, 'https://m.example.com');
  assert.equal(r.method, 'GET');
  assert.ok(r.url.includes(`marketName=${MCLOUDDAY_MARKET}`), `URL 要带 marketName：${r.url}`);
  assert.equal(r.body, undefined, 'GET 没有 body');
});

test('请求形状：`gift/verify` 是 POST JSON，body 只有 `{prizeId}`', () => {
  const r = giftVerifyRequest(S, 261111003, 'https://m.example.com');
  assert.equal(r.method, 'POST');
  assert.deepEqual(JSON.parse(String(r.body)), { prizeId: 261111003 });
  assert.equal(r.headers['content-type'], 'application/json;charset=UTF-8');
});

test('请求形状：盲盒 body 是 `{client:2, deviceId}` —— `deviceId` 在 body 里不在头里', () => {
  const r = blindboxLotteryRequest(S, 'https://m.example.com');
  assert.equal(r.method, 'POST');
  assert.deepEqual(JSON.parse(String(r.body)), { client: 2, deviceId: 'DEV' });
  // 没有 deviceId 时就不带这一格，不写空串（空串是一个具体的、错误的值）
  const noDev = blindboxLotteryRequest({ jwt: 'JWT' }, 'https://m.example.com');
  assert.deepEqual(JSON.parse(String(noDev.body)), { client: 2 });
});

test('请求头：`jwtToken` 是**驼峰头**、`activityId` 是活动名、`appVersion` 照 UA 推导', () => {
  const h = mcloudDayHeaders(S);
  assert.equal(h.jwtToken, 'JWT', '拦截器从 cookie 取 jwtToken 再塞同名头');
  assert.equal(h.cookie, 'jwtToken=JWT');
  assert.equal(h.activityId, MCLOUDDAY_MARKET);
  assert.equal(h['x-requested-with'], 'XMLHttpRequest');
  assert.equal(h.appVersion, '0.0.0.0', '非 App WebView 下就是 0.0.0.0（真实值，不是占位符）');
});

test('`appVersionOf`：照 `b()` 逐档复刻', () => {
  // App 内嵌：`mcloudapp/13.4.1.0`
  assert.equal(appVersionOf('Mozilla/5.0 mcloudapp/13.4.1.0'), '13.4.1.0');
  // iOS WebView
  assert.equal(
    appVersionOf('Mozilla/5.0 (iPhone) 139PE_WebView_IOS_13.4.1'),
    '13.4.1.0',
    '三段要补成四段',
  );
  // Android WebView
  assert.equal(appVersionOf('Mozilla/5.0 139PE_WebView_Android_12.1.0.2'), '12.1.0.2');
  // 都没有
  assert.equal(appVersionOf('Mozilla/5.0 (Macintosh)'), '0.0.0.0');
  assert.equal(appVersionOf(undefined), '0.0.0.0');
});

test('埋点：关键字是 `市场名 + 后缀`，再加 `_notApp`（浏览器分支）', () => {
  assert.deepEqual(mcloudDayJournalingKeywords(MCLOUDDAY_KW.giftClick), [
    'National_MCloudDay_gift_click',
    'National_MCloudDay_gift_click_notApp',
  ]);
  assert.equal(MCLOUDDAY_KW.giftPrizeOf(261111003), '_gift_prize_261111003');
});

test('埋点请求：form-urlencoded，`marketName` 是**会员日**不是趣玩AI', () => {
  const r = mcloudDayJournalingRequest(S, 'National_MCloudDay_gift_click', 'https://m.example.com');
  assert.equal(r.method, 'POST');
  assert.equal(r.headers['content-type'], 'application/x-www-form-urlencoded;charset=UTF-8');
  const body = String(r.body);
  assert.ok(body.includes('module=uservisit'));
  assert.ok(body.includes('optkeyword=National_MCloudDay_gift_click'));
  assert.ok(body.includes('marketName=National_MCloudDay'), '不许串到 National_playAI');
  assert.equal(body.includes('National_playAI'), false);
});
