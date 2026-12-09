// 日志着色：不是"该测试做成了什么"的行，不许涂成 success。
// 参考 mcloud-sign：info 是普通信息、debug 是过程、success 只给真正的成功。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { idleReason, lineLevel, stepTally, userLine } from '../src/mcloud/tasks/stepLog.ts';

test('lineLevel：做了事 + 明确拿到奖励才 success', async () => {
  assert.equal(lineLevel('签到：领到 3 云朵'), 'success');
  assert.equal(lineLevel('签到：网盘签到成功，获得 3 云朵'), 'success');
  // 参考 mcloud-sign：除第一次外，签到回的是「今日已签到」状态，不是 success
  assert.equal(lineLevel('签到：网盘今日已签到，获得 3 云朵'), 'info');
  assert.equal(lineLevel('签到：网盘今日已签到'), 'info');
  assert.equal(lineLevel('兑换：兑换成功！【10 元话费】'), 'success');
  assert.equal(lineLevel('领取AI豆：获得 1 个'), 'success');
  assert.equal(lineLevel('领取AI豆：领取到 146 个云朵'), 'success');
  // 只有“成功”两个字不算：动作发出去了，但没拿到东西
  assert.equal(lineLevel('签到：网盘签到成功'), 'info');
  assert.equal(lineLevel('分享文件成功'), 'info');
  assert.equal(lineLevel('领取AI豆：未获得奖励'), 'info');
});

test('lineLevel：普通读数/状态是 info，不是 success', async () => {
  assert.equal(lineLevel('AI豆快照：流水 0 条'), 'info');
  assert.equal(lineLevel('消息推送奖励（问状态）：暂无，已开启 10 天'), 'info');
  assert.equal(lineLevel('App 任务矩阵（只看）：已完成 11 条，另有 3 条没做完'), 'info');
  assert.equal(lineLevel('待领取奖品：无待领取奖品'), 'debug');
  assert.equal(lineLevel('今日云朵：今日获得2次云朵数量共：9'), 'info');
  assert.equal(lineLevel('AI豆快照：流水 0 条'), 'info');
  assert.equal(lineLevel('App 任务：这一趟做完了'), 'debug');
  assert.equal(lineLevel('任务拓展：这一趟已经走完'), 'debug');
  // 要用户在 App 里动手 ⇒ info（正常收尾，不是异常）
  assert.equal(
    lineLevel('消息推送奖励（问状态）：通知已被关闭，需要你在 App 里手动打开（这一步我们做不了）'),
    'info',
  );
});

test('每月一次的任务做过之后，日志不再反复出现', async () => {
  assert.equal(userLine({ name: '签到翻倍', ok: true, note: '这个月已经翻倍过了' }), null);
  assert.equal(userLine({ name: '复活卡', ok: true, note: '这个月已经领过复活卡了' }), null);
  assert.notEqual(userLine({ name: '复活卡', ok: true, note: '已用掉一张卡' }), null);
});

test('lineLevel：跳过/今天已经做过是 debug', async () => {
  assert.equal(lineLevel('签到：今天已经签过了'), 'debug');
  assert.equal(lineLevel('领取AI豆：今天没有可领的'), 'debug');
  assert.equal(lineLevel('备份好礼：跳过（今天领过了）'), 'debug');
});

test('等服务端确认不是失败：日志不许写没成、段尾不许算没成', async () => {
  const line = userLine({
    name: 'App 任务',
    ok: true,
    pending: true,
    note: '动作做完了，等服务端确认（还要 5 秒）',
  });
  assert.ok(line !== null && !line.includes('没成'), line ?? '');
  assert.notEqual(lineLevel(line!), 'fail');
  assert.deepEqual(stepTally([{ ok: true, pending: true, note: line! }]), { bad: 0, hard: 0 });
});

test('lineLevel：坏消息是 fail，要用户动手是 info（不是 warn）', async () => {
  // 句子里**不再写「没成」**（那是评价，成没成由级别表达）。
  // 所以判红要靠"说得出口的坏消息"特征词，不靠那个词。
  assert.equal(lineLevel('复活卡：2025年无云朵记录'), 'info', '上游说了句事实，不是坏消息');
  assert.equal(lineLevel('复活卡：领奖被拒（code=403）'), 'fail');
  assert.equal(lineLevel('App 任务：分享文件失败'), 'fail');
  // "要用户动手"是**正常收尾**：那一族本来就做不了，每次都这样 ⇒ info，别天天黄
  assert.equal(lineLevel('App 任务：请前往移动云盘手动完成'), 'info');
  assert.equal(lineLevel('请前往移动云盘手动完成：447'), 'info');
  assert.equal(
    lineLevel('算力大作战：执行任务1项；需手动：分享活动给好友（inviteFriend）；1项待服务端确认'),
    'info',
  );
  // 级联失败：根因已经单独一行红，这一行不重复红
  assert.equal(lineLevel('签到：还没有网页会话'), 'debug');
});

test('⚠ userLine：失败也不写「没成」，直接说该干什么', async () => {
  const { userLine } = await import('../src/mcloud/tasks/stepLog.ts');
  // `App 任务：请前往移动云盘手动完成` 已经说清了；
  // 前面再挂个"没成"只是复述一遍"这件事没做成"，而用户要的是"我该干什么"。
  assert.equal(
    userLine({ name: 'App 任务', ok: false, note: '请前往移动云盘手动完成' }),
    'App 任务：请前往移动云盘手动完成',
  );
  assert.equal(
    userLine({ name: '领取AI豆', ok: false, note: '2025年无云朵记录' }),
    '领取AI豆：2025年无云朵记录',
  );
  // 连原因都没有时才留一句"没拿到原因"（那是"没有信息"，不是评价）
  assert.equal(userLine({ name: 'X', ok: false, note: '' }), 'X：没拿到原因（这次连错都没报）');
});
// 「已经领取过不是错误；没有口令、口令错误才是错误」。
test('idleReason：已经领过 ≠ 错误；没有口令 / 口令无效 才是', async () => {
  assert.equal(
    idleReason('这一轮已跑完（1 条口令领到 1 条 · 进账 10 朵）；口令没变，不重复领（池里 1 条）'),
    'already',
    '已经领过是正常收尾',
  );
  assert.equal(idleReason('口令没变（2 条都是这个号领过的），本次没再发请求'), 'already');
  assert.equal(
    idleReason('没有口令可领（池里 0 条 / 这个号能领 0 条）—— 先抓主页或把口令填进输入框'),
    'none',
    '没有口令是错误',
  );
  assert.equal(idleReason('没捡到能用的口令（听了 30 拍）'), 'none');
  assert.equal(idleReason('口令无效（200108）'), 'invalid', '口令错误是错误');
  assert.equal(idleReason('没在播 —— 不听，也不看小红书'), 'other', '没开播不是错误');
  // 顺序：坏口令可能同时带着「没领到」的说法，不能被后一条吃掉
  assert.equal(idleReason('没有口令可领，而且口令无效'), 'invalid');
});

test('lineLevel：「本次没发请求」按原因上色（已领过灰、没口令/坏口令黄）', async () => {
  // 注意：这行里带着此前的「领到 1 条 · 进账 10 朵」—— 不许因此涂成绿色（「上次成功关调用方屁事啊」）。
  assert.equal(
    lineLevel('领小红花：本次没发请求 —— 这一轮已跑完（1 条口令领到 1 条 · 进账 10 朵）'),
    'debug',
    '已经领过是正常收尾',
  );
  assert.equal(lineLevel('领小红花：本次没发请求 —— 没有口令可领（池里 0 条）'), 'warn', '没有口令要黄');
  assert.equal(lineLevel('领小红花：本次没发请求 —— 口令无效'), 'warn', '口令无效要黄');
});

test('⚠ 动作做了但上游没确认 ⇒ warn（不是 info）', async () => {
  // 参考实现 `mcloud-sign` 的 `runVerdict` 给 `partial` 时用 `logger.warn`。
  // 判据：「发了请求」和「这件事真的成了」是两回事。
  // 只标 info 的话用户看到一片正常白字，而任务其实没做成 —— 比报错更糟。
  const { stepLevel } = await import('../src/mcloud/tasks/stepLog.ts');
  assert.equal(stepLevel({ ok: true, pending: true }), 'warn');
  // 不是 fail：插件该做的都做了，重试也未必成
  assert.notEqual(stepLevel({ ok: true, pending: true }), 'fail');
  // 真失败仍然是 fail
  assert.equal(stepLevel({ ok: false }), 'fail');
});

test('⚠ 失败句子里没有坏消息词时，靠文本猜会漏判 —— 所以级别要由步骤自己给', async () => {
  // 真实现场：`queryUserToken 没给全 account/token 或解不出手机号`。
  // 它不含"失败/被拒/超时"任何一个词，`lineLevel` 只能猜成非失败 ——
  // 于是两条失败在日志里是白字，用户看不出出了问题。
  const failedLine = '灵犀：queryUserToken 没给全 account/token 或解不出手机号';
  assert.notEqual(lineLevel(failedLine), 'fail', '这是兜底猜测的已知短板（断言它，说明为什么不能靠猜）');

  // 正路：步骤当场知道 `failed`，直接给级别。
  const { pkLine } = await import('../src/mcloud/tokenPkState.ts');
  const st = { lines: [] as string[], lineLevels: [] as string[] };
  pkLine(st as never, failedLine, 'fail');
  pkLine(st as never, '执行任务 1 项', 'success');
  assert.equal(st.lines.length, st.lineLevels!.length, '两个数组必须等长、下标对得上');
  assert.equal(st.lineLevels![0], 'fail');
  assert.equal(st.lineLevels![1], 'success');

  // 中间夹一行没给级别的：必须补位，否则后面的级别会错位到前一行上
  const st2 = { lines: [] as string[], lineLevels: [] as string[] };
  pkLine(st2 as never, 'a', 'fail');
  pkLine(st2 as never, 'b');
  pkLine(st2 as never, 'c', 'success');
  assert.deepEqual(st2.lineLevels, ['fail', '', 'success'], '没给级别的要占位');
});

test('⚠「门没问出来」要判成错误，不是正常收尾', async () => {
  // 门问不出"现在谁在播"，后面就抓不到任何有效口令 —— 那是环境/上游问题，
  // 不是"今天没播"这种正常收尾。判成 other 会被涂成白字，而它最该被看见。
  assert.equal(idleReason('门没问出来：② 换门户票：{}'), 'none');
  assert.notEqual(idleReason('门没问出来：超时'), 'other');
  // 对照：「今天没播」仍是正常收尾，不能被这条吃掉
  assert.equal(idleReason('没在播 —— 不听，也不看小红书'), 'other');
});
