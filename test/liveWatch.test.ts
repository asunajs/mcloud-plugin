// 直播该测试的三条口径：
// ① 不许把**上次**的结果当这次的结果播（"上次关调用方屁事"）
// ② 听到口令就立刻拿去领，不要空听满 600 秒
// ③ 够了 2 条有效就停，别再重复撞同一批弹幕
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { liveSource } from './helpers.ts';

const src = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('听弹幕：每拍都判"够了没有 / 有没有新口令"，够了立刻停', async () => {
  const d = liveSource();
  // 循环体里必须有这两道提前退出
  assert.match(d, /const tickPet = loadPoolFrom\(deps\.store, Date\.parse\(deps\.nowIso\)\)\.pool;/, '每拍要读一次池子（带时刻判过期）');
  assert.match(d, /if \(stopScraping\(tickPet\)\) \{/, '够 2 条有效就停');
  // 注意：听到新的口令是**去验证**，不是收工：万一口令是废的，收工就白听了
  assert.match(d, /firstSeenMs >= runStartMs && !verified\.has\(c\.value\)/, '新的没验过的才验');
  // 和小红书那条走**同一个函数**（verifyCode），口径是「听到的与主页给的一样对待」
  assert.match(d, /verifyCode\(deps, liveAccounts, code\)/, '当场拿这一条去领（领就是验证）');
  // **并行**：验证不许 await 在监听循环里 —— 验一条十几秒，串着等就是十几秒不收弹幕，
  // 而口令往往一条接一条发，串行等于主动丢帧。
  assert.match(d, /pending\.push\(/, '验证要挂到后台，不占监听循环');
  // 后台那段**内部**是 `await verifyCode(...)`（那是对的）；不许的是**监听循环直接等它**。
  // 注意：小红书那条（另一处 `await verifyCode`）本来就是串行的，它在循环之外 ——
  // 所以判据要落在"监听循环里那一处"，不能拿全文件的第一次出现去比。
  const loop = d.slice(d.indexOf('while (Date.now() < listenDeadline)'));
  const loopBody = loop.slice(0, loop.indexOf('const after = loadPoolFrom'));
  assert.ok(
    !/^\s{4}const v = await verifyCode\(/.test(loopBody),
    '⚠ 监听循环不许直接等验证（那样听弹幕会被堵住）',
  );
  assert.match(loopBody, /pending\.push\(/, '验证要挂到后台');
  // 收尾要等后台那几条跑完，否则"池里有几条有效的"会读到半截。
  assert.match(d, /await Promise\.all\(pending\)/, '收尾要等后台验证落定');
  // 窗口是"这一句到 continue 之间"，中间可以夹别的（追踪环就插在那里）——
  // 判据只有一条：**不许 break**。窗口给到 900 字是因为中间现在多了一段 traceStep。
  assert.ok(
    /验证「\$\{code\}」[\s\S]{0,900}continue;/.test(d),
    '验完要**接着听**（continue），不许 break',
  );
  assert.ok(
    !/验证「\$\{code\}」[\s\S]{0,900}break;/.test(d),
    '⚠ 验完不许 break（万一口令是废的，收工就白听了）',
  );
  // 停下要有话说，别让用户以为被截断
  assert.match(d, /listenStop/, '要说清为什么提前不听了');
  assert.match(d, /const verified = new Set<string>\(\);/, '同一条口令不重复验');
});

test('播报：不许再出现「上次：」这种把上一轮当这一轮的说法', async () => {
  const d = liveSource();
  assert.ok(!/prefix = replay \? '上次：'/.test(d), '旧的 replay 前缀必须删掉');
  assert.ok(!/`\$\{prefix\}/.test(d), '不许再拼那个前缀');
  // 注意： 改：判"该次有没有做事"**不许**用时间戳。
  // 时间戳是一次 run 里冻结的同一个值 ⇒ 猜不出这轮是不是新的；
  // 11:59:48 故障现场就是 14 行只跨 12 毫秒、却把此前结果当该次播了。
  assert.ok(!/st\.startedAt === deps\.nowIso/.test(d), '不许再用冻结时间戳判"本轮"');
  assert.match(d, /const didWork = r\.steps > 0 && !idleNoRequest;/, '按"真的走了几步 + 有没有发请求"判');
  assert.match(d, /本次没发请求/, '没发请求就要明说');
  // 收尾统计只算真做了事的账号（"3/3 个账号好了"不许把什么都不算进去）
  assert.match(d, /didWork !== false/, '收尾统计要排除没做事的账号');
});

test('领小红花：没得领时要把判据印出来（池/可领/上一轮/已领过）', async () => {
  const d = src('src/mcloud/tasks/liveDraw.ts');
  assert.match(d, /池里 \$\{pool\.codes\.length\} 条/, 'idle 时印池子条数');
  assert.match(d, /这个号能领 \$\{codes\.length\} 条/, '印这个号能领几条');
  assert.match(d, /上一轮 \$\{done\.length\} 条/, '印上一轮几条');
  // 那句改写 `drawReport(s)?.line`（统一措辞，含"已领过"那一栏）
  assert.match(d, /上次那轮：\$\{drawReport\(s\)\?\.line/, '口令没变时也要说清是"上次那轮"');
});

test('池子：2 条有效 = 够了（VALID_ENOUGH 是抓取停止的唯一判据）', async () => {
  const d = src('src/mcloud/koulingPool.ts');
  assert.match(d, /VALID_ENOUGH = 2/);
  assert.match(d, /validCount\(pool\) >= VALID_ENOUGH/, 'stopScraping 按 validCount 判');
});

test('小红书拿到口令就**先验**（不许攒着等窗口结束）', async () => {
  const d = liveSource();
  const iVerify = d.indexOf('先验 ${toVerify.length} 条口令');
  const iEnough = d.indexOf('const enough = stopScraping(poolNow)');
  const iLoop = d.indexOf('while (Date.now() < listenDeadline)');
  assert.ok(iVerify > 0, '小红书之后要有一段「先验」');
  assert.ok(iEnough > 0 && iLoop > 0, '后面还要有「够不够」和听弹幕循环');
  assert.ok(iVerify < iEnough, '验要在「够不够」之前 —— 否则小红书给的两条永远不算数');
  assert.ok(iVerify < iLoop, '验要在听弹幕之前 —— 否则还要空听满窗口');
  assert.match(d, /verifyCode\(deps, liveAccounts, one\.value\)/, '逐条验');
  assert.match(d, /labelOf\(store, v\.by\)/, '日志要说清是谁验的（记录操作者账号）');
});
