// 趣玩AI 的**做任务**那三段：`register` → `act` → `verify`。
//
// 这一篇只钉判据，不钉"能不能真做成"：
// · 判据**只有一条** —— 回读 `isComplete` 翻位。`register` 回 `{code:0,result:0}` 什么也不说明；
// · 没翻位 ⇒ `pending`（不是失败，也不是成功）；
// · 今天点过的、已完成的、`taskSign≠0` 的、插件不会做的 —— **一个字节都不发**。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

import {
  playAiStep,
} from '../src/mcloud/tasks/playAi.ts';
import { loadPlayAi } from '../src/mcloud/playAiState.ts';
import { STATE_JWT, jwtKey } from '../src/mcloud/sessionExchange.ts';
import { SESSION_KEY } from '../src/store/types.ts';
import { memAccountStore } from '../src/store/memory.ts';
import type { BuiltRequest } from '../src/mcloud/h5.ts';
import type { TaskDeps } from '../src/mcloud/tasks/base.ts';
import { setTestAuth } from './helpers.ts';

/** 测试自己的循环护栏（产品侧没有步数上限，见 R15）。撞上它就是状态机没收敛。 */
const TEST_LOOP_GUARD = 400;

const NOW = '2026-11-26T07:00:00.000Z';

function pageModule(
  complete: Record<string, number>,
  drawTimes = 0,
  todayGet = 0,
): Record<string, unknown> {
  const task = (id: string, name: string, sign: number) => ({
    id,
    taskName: name,
    taskSign: sign,
    isComplete: complete[id] ?? 0,
    innerLink: '',
  });
  return {
    code: 0,
    msg: 'success',
    result: {
      moduleId: '1-250730',
      subtitle: '趣玩AI赢好礼',
      drawTimes,
      drawsUsed: 0,
      todayGetLotteryCount: todayGet,
      taskIds: [
        task('003', '智能抠图，一键抠图超轻松', 0), // 会做：`aiToolsMatting`
        task('aizhushou', 'AI助手，打工人必备神器', 0), // ← 唯一会做的那件
        task('invite', '邀请好友，一起趣玩AI', 1), // taskSign 1 ⇒ 不点
        task('ailuyinzhuanxie', 'AI录音转写', 2), // taskSign 2 ⇒ 走完成口
      ],
    },
  };
}

/** 造一个"上游"：按 URL 分派，记录所有请求。`flip` = 回读时 aizhushou 是否已完成。 */
function harness(
  opts: {
    flip?: boolean;
    registerCode?: number;
    drawTimes?: number;
    draw?: boolean;
    isWin?: number | null;
    /** 起始的「今日已获得次数」；每点过一件会 +1，与上游一致 */
    todayGet?: number;
    /**
     * 主题模块（`2-…`）的刮刮乐夹具，形状照 2026-12-02 的实拍 HAR：
     * 任务全做完 + 没刮过 ⇒ 可刮一次；刮完 `drawTime` 有值。
     */
    theme?: { allDone?: boolean; drawn?: boolean; prize?: string } | undefined;
    /** 抽奖时服务端说"次数用完啦"（读到的余额比真实值大时会这样）。 */
    exhausted?: boolean;
  } = {},
) {
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: 'JWT', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  // ⚠ 趣玩AI 只认**本页票**（`play-ai` 配方）：`session()` 没有"退回别的页面的票"这条兜底。
  // 夹具必须把票写在 play-ai 名下，否则 `session()` 拿不到 → 状态机先去换票 → 假上游没有换票口 → 整条链断。
  const jwtRec = JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' });
  store.setState(jwtKey(store, 'play-ai'), jwtRec, NOW);
  store.setState(STATE_JWT, jwtRec, NOW);
  const sent: BuiltRequest[] = [];
  // 注意：按**任务**记翻位，不是一个全局布尔。
  // 原来一个开关管所有任务 ⇒ 一趟连做几件时，第二件刚 `register`、回读就把**所有**
  // 任务都报成"已完成"，`lines` 里于是全是"做完了"、一条"没成"都没有。
  // 夹具的假设过时了（那时一趟只做 1 件），不是代码错。
  const registered = new Set<string>();
  /** 已抽几发 —— 用来让 `drawTimes`（**余额**）跟着减，与上游一致。 */
  let drawnCount = 0;
  /** 主题模块刮了几次（刮刮乐每模块一次）。 */
  let timedDrawn = 0;
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    const url = String(req.url);
    if (url.includes('/funai/api/page/register') || url.includes('/funai/api/timed/transcriptioncompleted')) {
      // 注意：转写的完成口也要认（`taskSign=2`）：不认的话它会落到"动作链 500"那条默认分支，
      // 整条链当场断掉 —— 一趟连做几件时第二件就废了。
      try {
        const b = JSON.parse(String(req.body ?? '{}')) as { taskId?: string };
        registered.add(String(b.taskId ?? ''));
      } catch {
        /* body 不是 JSON 就算了 */
      }
      const code = opts.registerCode ?? 0;
      return {
        status: 200,
        headers: {},
        body: JSON.stringify(code === 0 ? { code: 0, msg: 'success', result: 0 } : { code, msg: '不行' }),
      };
    }
    if (url.includes('/funai/api/page/getmodule')) {
      // 只有**点过**才会翻位（真实行为就是这样：点过 ≠ 全做完）
      const done = registered.size > 0 && opts.flip === true ? 1 : 0;
      return {
        status: 200,
        headers: {},
        body: JSON.stringify(
          // 照上游：做完一件 ⇒ 余额 +1、今日已得 +1；抽一发 ⇒ 余额 -1、今日已得**不动**。
          pageModule(
            { aizhushou: done },
            Math.max(0, (opts.drawTimes ?? 0) + registered.size - drawnCount),
            (opts.todayGet ?? 0) + registered.size,
          ),
        ),
      };
    }
    if (url.includes('/funai/api/page/lottery')) {
      drawnCount += 1;
      // 模拟"读到的余额比真实值大"：服务端回「次数用完啦」
      if (opts.exhausted === true) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 500, msg: '抽奖次数用完啦' }),
        };
      }
      const win = opts.isWin === undefined ? 1 : opts.isWin;
      const result =
        win === null
          ? { id: 1, prizeType: 1 } // 没有 isWin 键
          : { id: 1, isWin: win, prizeName: win === 1 ? '30云盘专属AI豆' : null, prizeType: 1 };
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result }) };
    }
    if (url.includes('/funai/api/timed/getmodule')) {
      const result =
        opts.theme === undefined
          ? []
          : [
              {
                moduleId: '2-261104-1',
                title: '假日出行助手',
                subtitle: '假日出行助手',
                flag: 1,
                // 主题模块没有页面那套余额（实拍全是 null）
                drawTimes: null,
                drawsUsed: null,
                todayGetLotteryCount: null,
                drawTime: opts.theme.drawn === true ? '2026-12-02T09:15:45.332918' : null,
                drawResult: opts.theme.drawn === true ? '10云盘专属AI豆' : null,
                taskIds: [
                  { id: '003', taskName: '智能抠图', taskSign: 0, isComplete: opts.theme.allDone === false ? 0 : 1, innerLink: '' },
                ],
              },
            ];
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result }) };
    }
    if (url.includes('/funai/api/timed/lottery')) {
      timedDrawn += 1;
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          msg: 'success',
          result: { id: 1, isWin: 1, prizeName: opts.theme?.prize ?? '20G云空间年卡', prizeType: 2 },
        }),
      };
    }
    // 动作链（灵犀）：一律给"没成"，这样链会很快收尾 —— 这一篇不管它成不成
    return { status: 200, headers: {}, body: JSON.stringify({ code: 500, msg: '动作链不在本篇范围' }) };
  }) as never;
  // 注意：`waitMs` 是**忙等**：给一个每轮 +1000ms 的假时钟，等待就不花真秒数
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;
  return { deps, sent, store };
}

/** 一直推，直到 idle（`drain` 的语义）。 */
async function drainAll(deps: TaskDeps): Promise<{ notes: string[]; idle: boolean }> {
  const notes: string[] = [];
  // 测试自己的循环护栏（产品侧没有步数上限，见 R15）。
  // 真机上"转不停"由面板的执行预算掐掉；测试里没有那个预算，所以给一个够大的数，
  // 撞上它就是被测状态机没收敛 —— 那是 bug，不是预算不够。
  for (let i = 0; i < TEST_LOOP_GUARD; i++) {
    const r = await playAiStep(deps);
    notes.push(r.note);
    if (r.idle === true) return { notes, idle: true };
  }
  return { notes, idle: false };
}

test('挑中的是「AI 助手」那件：`taskSign≠0` / 插件不做的 / 已完成的都不点', async () => {
  const { deps, sent } = harness({ flip: true });
  await drainAll(deps);
  const regs = sent.filter((x) => String(x.url).includes('/page/register'));
  assert.ok(regs.length >= 1, '要真的点');
  // 注意：钉**行为**不钉数量：一趟能做几件是 `PLAYAI_TASKS_PER_RUN` 的事，另有一条测试管；
  // 这里管的是"第一件挑中的是谁"（偏好顺序 = 不落盘的先做）。
  assert.deepEqual(JSON.parse(String(regs[0]!.body)), { moduleId: '1-250730', taskId: 'aizhushou' });
  // 且**不许**点那几件插件明确不会做的（taskSign=1 邀请 / 已撤掉的 zhishiku / 上游未开发的）
  const pointed = regs.map((x) => String((JSON.parse(String(x.body)) as { taskId?: string }).taskId ?? ''));
  for (const bad of ['invite', 'zhishiku', '008', '009']) {
    assert.equal(pointed.includes(bad), false, `不该点「${bad}」`);
  }
});

test('回读翻位了 ⇒ 判"做完了"（唯一判据是回读，不是 register 的回执）', async () => {
  const { deps } = harness({ flip: true });
  const { notes, idle } = await drainAll(deps);
  assert.equal(idle, true, '要走到 idle');
  assert.ok(
    notes.some((n) => /做完了/.test(n)),
    `要有一句"做完了"：${notes.join(' | ')}`,
  );
});

test('回读没翻位 ⇒ 当场给结论「这次查不到」，且标 `pending`（不是失败）', async () => {
  const { deps } = harness({ flip: false });
  let last: { ok: boolean; pending?: boolean; idle?: boolean; note: string } | null = null;
  // 步数要够：做完任务后还要按 `PLAYAI_VERIFY_TRIES` 次重读（每次之间等一段）
  for (let i = 0; i < 60; i++) {
    const r = await playAiStep(deps);
    last = r;
    if (r.idle === true) break;
  }
  assert.ok(last, '要走到收尾');
  assert.equal(last!.ok, true, '该做的都做了 ⇒ 不是失败');
  assert.equal(last!.pending, true, '要标 pending —— 等服务端认');
  // **当场结论**：等满额度仍未翻位就说"这次查不到"，不写"下次再看"（R9）。
  assert.match(last!.note, /这次查不到/);
  assert.equal(/下次/.test(last!.note), false, `不许押在下次：${last!.note}`);
});

test('`register` 被拒 ⇒ 判失败，且**不再**往下做动作', async () => {
  const { deps, sent } = harness({ flip: true, registerCode: 40000 });
  let last: { ok: boolean; pending?: boolean; note: string } | null = null;
  for (let i = 0; i < 12; i++) {
    const r = await playAiStep(deps);
    last = r;
    // `drain` 的语义：`ok:false` 且不是 pending ⇒ **当场停**（不再推下一步）
    if (r.ok === false && r.pending !== true) break;
    if (r.idle === true) break;
  }
  assert.equal(last!.ok, false);
  assert.match(last!.note, /登记：服务端说|登记：/);
  // 动作链一发都不该发（那些是 ai.yun.139.com 的请求）
  assert.equal(sent.filter((x) => String(x.url).includes('ai.yun.139.com')).length, 0);
});

test('今天点过就不再点：同一天再跑一趟，同一件不点第二次', async () => {
  const { deps, sent } = harness({ flip: false });
  await drainAll(deps);
  const regsOf = (): string[] =>
    sent
      .filter((x) => String(x.url).includes('/page/register'))
      .map((x) => String((JSON.parse(String(x.body)) as { taskId?: string }).taskId ?? ''));
  const firstRound = regsOf();
  assert.ok(firstRound.length >= 1, '第一趟要真的点');
  assert.ok(firstRound.includes('aizhushou'), `第一趟该点 AI 助手：${firstRound.join(',')}`);
  // 同一天再跑一趟（状态还在）
  await drainAll(deps);
  // 注意：钉「同一件不再点」，不是「第二趟什么都不做」—— 第二趟会做别的（甚至别的族）
  const secondRound = regsOf().slice(firstRound.length);
  assert.equal(secondRound.includes('aizhushou'), false, `aizhushou 不该再点一次（第二趟点了 ${secondRound.join(',')}）`);
  const st = loadPlayAi(deps.store);
  assert.ok(Object.keys(st?.tried ?? {}).length >= 1, '点过的要记下来');
});

test('点完之后**真的进动作链**：第一发是灵犀的换票（`toSourceId=001003`）', async () => {
  // 注意：这一条钉的是"接线"，不是"能不能聊成"：动作链的第一步是 m.mcloud 上的
  // `querySpecTokenV2`（`mailSpecTokenRequest` → `specTokenRequest`），
  // 它发出来了就说明 `stepAction` 拿到了正确的 `PkAttempt`（key=aiAssistant / step=ai-mail-sso）。
  const { deps, sent } = harness({ flip: true });
  await drainAll(deps);
  // 注意：`toSourceId` 在 **body** 里（不是 query），别按 URL 找
  const sso = sent.filter(
    (x) => /querySpecToken/i.test(String(x.url)) && String(x.body ?? '').includes('001003'),
  );
  assert.equal(sso.length, 1, `要有一发灵犀换票（实际 ${sso.length}）`);
});

test('⚠ 做几件由"还差几次"和"还有没有活"决定，**不由件数决定**（R15）', async () => {
  // 攒够 5 次就停；没攒够就接着做，直到做无可做。
  const m = await import('../src/mcloud/tasks/playAi.ts');
  assert.equal(
    'PLAYAI_TASKS_PER_RUN' in m,
    false,
    '「一趟最多做几件」是件数上限，已删（R15）',
  );
  assert.equal('PLAYAI_DRAWS_PER_RUN' in m, false, '抽奖次数上限也删了：余额本身就是上限');

  // 行为：次数还差很多、可做的任务也够多 ⇒ 会连着做多件（不是一件一趟）
  const { deps, sent } = harness({ flip: true, drawTimes: 0, todayGet: 0 });
  await drainAll(deps);
  const registers = sent.filter((x) => String(x.url).includes('/page/register')).length;
  assert.ok(registers >= 2, `没攒够就该接着做（实际只登记了 ${registers} 件）`);
});

// 抽奖（step ③）──────────────────────────────────────────────────

test('⚠ 抽奖是「趣玩AI」任务里的**一步**：有次数就抽，任务内部不读开关', async () => {
  // 与 mcloud-sign 同口径：`playAiLotteryTask` 在 CLI 里**无条件调用**，
  // 任务内部一个开关都不读。开不开这一族只由入口判一次（`dailyRun` 的 `selected`）。
  //
  // 所以这里也**不设开关** —— 设了反而是在测一个不该存在的场景
  // （"关了还跑"）。任务被调用 = 该跑，有次数就该抽。
  const b = harness({ flip: true, drawTimes: 2, isWin: 0, todayGet: 5 });
  await drainAll(b.deps);
  assert.equal(
    b.sent.filter((x) => String(x.url).includes('/page/lottery')).length,
    2,
    '有几次就抽几次',
  );
});

test('开了代抽 + 有几次就抽几次；`isWin:1` 判中、`isWin:0` 判没中', async () => {
  // 「获取到次数就抽」。余额 2 ⇒ 一趟抽 2 次，不是 1 次。
  for (const [isWin, expect] of [[1, /抽中了/], [0, /没中/]] as const) {
    const { deps, sent, store } = harness({ flip: true, drawTimes: 2, draw: true, isWin, todayGet: 5 });
  // 抽奖现在缺省**关**，测试里显式打开
  await (await import('../src/mcloud/playAiState.ts')).setPlayAiDrawEnabled(store, true, NOW);
    const { notes } = await drainAll(deps);
    const draws = sent.filter((x) => String(x.url).includes('/page/lottery'));
    assert.equal(draws.length, 2, `余额 2 ⇒ 抽 2 次；实际 notes=${notes.join(' | ')}`);
    assert.deepEqual(JSON.parse(String(draws[0]!.body)), { moduleId: '1-250730' });
    assert.ok(notes.some((n) => expect.test(n)), `要有结论：${notes.join(' | ')}`);
  }
});

test('次数是 0 ⇒ 不抽（`drawTimes` 本身已是余额，不再减 `drawsUsed`）', async () => {
  const { deps, sent, store } = harness({ flip: true, drawTimes: 0, draw: true, isWin: 1, todayGet: 5 });
  // 抽奖现在缺省**关**，测试里显式打开
  await (await import('../src/mcloud/playAiState.ts')).setPlayAiDrawEnabled(store, true, NOW);
  await drainAll(deps);
  assert.equal(sent.filter((x) => String(x.url).includes('/page/lottery')).length, 0);
});

test('回执没有 `isWin` ⇒ 既不写"中了"也不写"没中"', async () => {
  const { deps, store } = harness({ flip: true, drawTimes: 1, draw: true, isWin: null, todayGet: 5 });
  // 抽奖现在缺省**关**，测试里显式打开
  await (await import('../src/mcloud/playAiState.ts')).setPlayAiDrawEnabled(store, true, NOW);
  const { notes } = await drainAll(deps);
  assert.ok(notes.some((n) => /判不出/.test(n)), `要如实说：${notes.join(' | ')}`);
  // 注意：别写成 `/没中$/`：那句「判不出中没中」正好以「没中」结尾，会误伤
  assert.equal(notes.some((n) => /抽中了/.test(n) || /^抽了一次，没中$/.test(n)), false);
});


test('动作那一步没成，也**照样回读**（判据只有回读，失败那一句进 lines）', async () => {
  // 夹具里动作链一律回 500 ⇒ 第一步就 fail；但回读仍要发生，且结论按 isComplete 走
  const { deps, sent } = harness({ flip: true });
  const { notes } = await drainAll(deps);
  // 回读至少两次：list 一次 + verify 一次
  const reads = sent.filter((x) => String(x.url).includes('/funai/api/page/getmodule')).length;
  assert.ok(reads >= 2, `list + verify 都要读（实际 ${reads} 次）`);
  assert.ok(
    notes.some((n) => /做完了/.test(n)),
    `动作失败不影响"回读已翻位"这个判据：${notes.join(' | ')}`,
  );
  const { loadPlayAi } = await import('../src/mcloud/playAiState.ts');
  const st = loadPlayAi(deps.store);
  assert.ok(
    (st?.lines ?? []).some((l) => /没成/.test(l)) || (st?.lines ?? []).some((l) => /做完了/.test(l)),
    `动作失败那一句要留在 lines 里（或被完成那句覆盖）；实际 lines=${JSON.stringify(st?.lines)} phase=${st?.phase} done=${st?.doneCount} notes=${notes.join(' | ')}`,
  );
});

// 同一天的第二趟（用户设几趟就该跑几趟）──────────────────────────

test('⚠ 同一天第二趟照样干活：上一趟 `done` 不能把这一族当天封死', async () => {
  const { deps, sent } = harness({ flip: true });
  await drainAll(deps);
  const reads1 = sent.filter((x) => String(x.url).includes('/page/getmodule')).length;
  // 第二趟（同一天、状态还在 phase='done'）
  await drainAll(deps);
  const reads2 = sent.filter((x) => String(x.url).includes('/page/getmodule')).length;
  assert.ok(reads2 > reads1, `第二趟也要读一遍（${reads1} → ${reads2}）`);
});

test('同一天跑第二趟：上一趟已经把次数抽完，就一发都不再抽', async () => {
  // 余额 3 ⇒ 第一趟抽 3 发把次数用光；第二趟读数还是 3（mock 不模拟服务端扣减），
  // 但 `drawnThisRun` 是**按趟**记的，所以第二趟会重新看到"有 3 次"…… ⇒
  // 真正拦住它的是**服务端**：真跑时第二趟的 `drawTimes` 会是 0。
  // 这条测试只钉"一趟里能连抽"，不钉跨趟行为（跨趟由服务端余额决定）。
  const { deps, sent, store } = harness({ flip: true, drawTimes: 3, draw: true, isWin: 1, todayGet: 5 });
  // 抽奖现在缺省**关**，测试里显式打开
  await (await import('../src/mcloud/playAiState.ts')).setPlayAiDrawEnabled(store, true, NOW);
  await drainAll(deps);
  const draws = sent.filter((x) => String(x.url).includes('/page/lottery')).length;
  assert.equal(draws, 3, `余额 3 ⇒ 一趟抽 3 发（实际 ${draws}）`);
});

test('有几次抽几次 —— 余额本身就是上限，不另设趟内上限（R15）', async () => {
  const { deps, sent, store } = harness({ flip: true, drawTimes: 9, draw: true, isWin: 1, todayGet: 5 });
  await (await import('../src/mcloud/playAiState.ts')).setPlayAiDrawEnabled(store, true, NOW);
  await drainAll(deps);
  const draws = sent.filter((x) => String(x.url).includes('/page/lottery')).length;
  assert.equal(draws, 9, `余额 9 就该抽 9 发（实际 ${draws}）—— 不许有趟内次数上限`);
});

test('入口步骤问动作层，不硬编（动作层换入口时这一族跟着走）', async () => {
  const { firstActionStep } = await import('../src/mcloud/tasks/tokenPkActions.ts');
  // 该协议族现在只接 AI 助手；它的入口是动作层说了算
  assert.equal(firstActionStep('aiAssistant'), 'ai-mail-sso');
  // 钉住"插件用的是动作层那个函数"而不是字面量
  const src = (await import('node:fs')).readFileSync('src/mcloud/tasks/playAi.ts', 'utf8');
  assert.match(src, /step: firstActionStep\(t\.actionKey\)/, '入口步骤要问动作层');
  assert.equal(/step: 'ai-mail-sso'/.test(src), false, '不许硬编入口步骤');
});

test('读失败时**保留上一份好读数**（别把可做清单一起擦掉）', async () => {
  const { deps, store } = harness({ flip: true });
  await drainAll(deps); // 先成功读一次
  const { loadPlayAiSnapshot } = await import('../src/mcloud/playAiState.ts');
  const good = loadPlayAiSnapshot(store);
  assert.ok(good?.ok === true && good.reading !== null, '先要有一份好读数');

  // 把**本页票**拿掉，模拟"换票没成"（`session()` 只认 `play-ai`）。
  // 换票链会失败（夹具没有换票口），于是 `playAiStep` 报"票换不到"。
  store.setState(jwtKey(store, 'play-ai'), '', NOW);
  store.setState(STATE_JWT, '', NOW);
  await playAiStep(deps);
  const after = loadPlayAiSnapshot(store);
  assert.equal(after?.ok, false, '这次是失败');
  // 措辞跟着 `playAiStep` 走：现在是"票换不到"（不再是"没有网页会话"）
  assert.match(String(after?.error), /票换不到|网页会话/);
  assert.equal(after?.line, good!.line, '读数那一行要保留上一份');
  assert.deepEqual(after?.reading, good!.reading, '可做清单也要保留');
});

// 调试运行的收尾（与 `only` 有关）────────────────────────────────

test('调试运行只点一族时，收尾那几步（领取AI豆 / 待领取奖品 / 清理 / 今日云朵）一个请求都不发', async () => {
  const { deps, sent } = harness({ flip: true });
  await drainAll(deps);
  // 收尾几发各自的特征端点
  const tails = ['/signin/page/infoV3', '/signin/public/record', '/signin/public/cloudRecordV2'];
  for (const t of tails) {
    assert.equal(
      sent.filter((x) => String(x.url).includes(t)).length,
      0,
      `${t} 是收尾读数，调试只跑一族时不该发`,
    );
  }
});

// 整条动作链（灵犀）走通一遍：这是唯一一处"真做那件事"的接线
//
// 注意：这一条**不碰真主机**：transport 是注入的假函数，按 URL 分派。
// 之所以现在能这么测，是因为 `desEncryptBase64` 也在仓库 —— `deriveAiAuth` 要
// 一份能解出 11 位手机号的 `account`，以前只能靠真号，现在可以自己造。

test('整条动作链：换票 → 邮箱登录 → 拿 AI 鉴权 → 聊一句 ⇒ 回读翻位算做完', async () => {
  const { desEncryptBase64 } = await import('../src/crypto/des.ts');
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: 'JWT', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  // ⚠ 趣玩AI 只认**本页票**（`play-ai` 配方）：`session()` 没有"退回别的页面的票"这条兜底。
  // 夹具必须把票写在 play-ai 名下，否则 `session()` 拿不到 → 状态机先去换票 → 假上游没有换票口 → 整条链断。
  const jwtRec = JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' });
  store.setState(jwtKey(store, 'play-ai'), jwtRec, NOW);
  store.setState(STATE_JWT, jwtRec, NOW);

  const sent: BuiltRequest[] = [];
  let registered = false;
  let chatted = false;
  const phone = '13800013800';
  const account = desEncryptBase64(phone, '139_mail');
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    const url = String(req.url);
    if (url.includes('/funai/api/page/register')) {
      registered = true;
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: 0 }) };
    }
    if (url.includes('/funai/api/page/getmodule')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify(pageModule({ aizhushou: chatted ? 1 : 0 })),
      };
    }
    if (url.includes('/funai/api/timed/getmodule')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: [] }) };
    }
    // ① 换邮箱 SSO
    if (url.includes('querySpecTokenV2')) {
      return { status: 200, headers: {}, body: JSON.stringify({ success: true, data: { token: 'SSO' } }) };
    }
    // ② 邮箱登录
    if (url.includes('inlogin.action')) {
      return { status: 200, headers: {}, body: JSON.stringify({ var: { sid: 'SID', rmkey: 'RMKEY' } }) };
    }
    // ③ queryUserToken（`account` 是 DES 密文，解出来才是手机号）
    if (url.includes('queryUserToken')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ var: { data: { data: { account, token: 'TOK', userDomainId: 'DOM' } } } }),
      };
    }
    // ④ 灵犀对话（SSE）
    if (url.includes('/assistant/chat/v2/add')) {
      chatted = true;
      const sse = [
        'data: {"code":"0000","message":"请求成功"}',
        'data: {"data":{"flowResult":{"outContent":"你好"}}}',
        'data: {"data":{"flowResult":{"outContent":"，我是灵犀。"}}}',
        'data: [DONE]',
      ].join('\n');
      return { status: 200, headers: {}, body: sse };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ code: 90001, msg: '未登录' }) };
  }) as never;
  // 注意：`waitMs` 是**忙等**：给一个每轮 +1000ms 的假时钟，等待就不花真秒数
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;

  const notes: string[] = [];
  for (let i = 0; i < 12; i++) {
    const r = await playAiStep(deps);
    notes.push(r.note);
    if (r.ok === false && r.pending !== true) break;
    if (r.idle === true) break;
  }
  assert.equal(registered, true, '要点那件任务');
  assert.equal(chatted, true, '要真的聊一句');
  // 四段动作都发了，且顺序固定
  const order = sent.map((x) => String(x.url));
  const iSso = order.findIndex((u) => u.includes('querySpecTokenV2'));
  const iLogin = order.findIndex((u) => u.includes('inlogin.action'));
  const iToken = order.findIndex((u) => u.includes('queryUserToken'));
  const iChat = order.findIndex((u) => u.includes('/assistant/chat/v2/add'));
  assert.ok(iSso >= 0 && iLogin > iSso && iToken > iLogin && iChat > iToken, `顺序不对：${order.join('\n')}`);
  assert.ok(notes.some((n) => /做完了/.test(n)), `回读翻位要判做完：${notes.join(' | ')}`);
});

test('`PLAYAI_ACTION_KEYS` 里的钥匙必须是动作层真认识的（写错就是静默什么都不做）', async () => {
  const { firstActionStep } = await import('../src/mcloud/tasks/tokenPkActions.ts');
  const { PLAYAI_ACTION_KEYS } = await import('../src/mcloud/tasks/playAi.ts');
  for (const [taskId, key] of Object.entries(PLAYAI_ACTION_KEYS)) {
    assert.notEqual(
      firstActionStep(key),
      'done',
      `任务 ${taskId} 映射到动作 ${key}，但动作层说它一步就完（等于什么都不做）`,
    );
  }
});

// 三件会做的任务：偏好"不写云盘"的先做

test('会做的有三件（AI助手 / AI相机 / 扫描文档）；一趟先挑**不落盘**的 AI 助手', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: 'JWT', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  // 趣玩AI 只认本页票（`play-ai` 配方），两处都写
  store.setState(jwtKey(store, 'play-ai'), JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  store.setState(STATE_JWT, JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  const sent: BuiltRequest[] = [];
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    const url = String(req.url);
    if (url.includes('/funai/api/page/register')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: 0 }) };
    }
    if (url.includes('/funai/api/page/getmodule')) {
      // 相机那两件排在 AI 助手**前面**（照 11-26 的真实顺序）
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          msg: 'success',
          result: {
            moduleId: '1-250730',
            drawTimes: 0,
            drawsUsed: 0,
            todayGetLotteryCount: 0,
            taskIds: [
              { id: 'aixiangji', taskName: 'AI相机，学习、翻译、问答全都有', taskSign: 0, isComplete: 0 },
              { id: '204', taskName: '扫描文档，纸质文件秒变电子档', taskSign: 0, isComplete: 0 },
              { id: 'aizhushou', taskName: 'AI助手，打工人必备神器', taskSign: 0, isComplete: 0 },
            ],
          },
        }),
      };
    }
    if (url.includes('/funai/api/timed/getmodule')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: [] }) };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ code: 500, msg: 'no' }) };
  }) as never;
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;

  await playAiStep(deps); // list
  const r = await playAiStep(deps); // register
  assert.ok(r.ok, r.note);
  const reg = sent.find((x) => String(x.url).includes('/page/register'))!;
  assert.deepEqual(JSON.parse(String(reg.body)), { moduleId: '1-250730', taskId: 'aizhushou' },
    '先挑不写云盘的那件');
});

test('挑到 AI 相机那件时：整条链走完、文件登记、回读翻位才算做完', async () => {
  const { desEncryptBase64 } = await import('../src/crypto/des.ts');
  const { ownedFileIds } = await import('../src/mcloud/tasks/ownedFiles.ts');
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: 'JWT', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  // 趣玩AI 只认本页票（`play-ai` 配方），两处都写
  store.setState(jwtKey(store, 'play-ai'), JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  store.setState(STATE_JWT, JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  const account = desEncryptBase64('13800013800', '139_mail');
  const sent: BuiltRequest[] = [];
  let chatted = false;
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    const url = String(req.url);
    if (url.includes('/funai/api/page/register')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: 0 }) };
    }
    if (url.includes('/funai/api/page/getmodule')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          msg: 'success',
          result: {
            moduleId: '1-250730',
            drawTimes: 0,
            drawsUsed: 0,
            todayGetLotteryCount: 0,
            taskIds: [
              { id: 'aixiangji', taskName: 'AI相机', taskSign: 0, isComplete: chatted ? 1 : 0 },
            ],
          },
        }),
      };
    }
    if (url.includes('/funai/api/timed/getmodule')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: [] }) };
    }
    if (url.includes('querySpecTokenV2')) {
      return { status: 200, headers: {}, body: JSON.stringify({ success: true, data: { token: 'SSO' } }) };
    }
    if (url.includes('inlogin.action')) {
      return { status: 200, headers: {}, body: JSON.stringify({ var: { sid: 'S', rmkey: 'R' } }) };
    }
    if (url.includes('queryUserToken')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ var: { data: { data: { account, token: 'T', userDomainId: 'D' } } } }),
      };
    }
    if (url.includes('aiRecognize')) {
      return { status: 200, headers: {}, body: JSON.stringify({ success: true, data: { fileId: 'IMG1', taskId: '9' } }) };
    }
    if (url.includes('assistant/chat/v2/add')) {
      chatted = true;
      return { status: 200, headers: {}, body: 'data: {"data":{"flowResult":{"outContent":"hi"}}}\n' };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ code: 90001, msg: '未登录' }) };
  }) as never;
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;

  const notes: string[] = [];
  for (let i = 0; i < 14; i++) {
    const r = await playAiStep(deps);
    notes.push(r.note);
    if (r.ok === false && r.pending !== true) break;
    if (r.idle === true) break;
  }
  assert.ok(sent.some((x) => String(x.url).includes('aiRecognize')), '要识图');
  assert.deepEqual(ownedFileIds(deps), ['IMG1'], '落的那张图要登记（否则永远不删）');
  assert.ok(notes.some((n) => /做完了/.test(n)), `回读翻位要判做完：${notes.join(' | ')}`);
});

test('相机链被打断时，那张图要算"还在用"—— 清理不能把它删了（否则下一趟没得用）', async () => {
  const { activePlayAiFileId } = await import('../src/mcloud/tasks/playAi.ts');
  const { savePlayAi } = await import('../src/mcloud/playAiState.ts');
  const store = memAccountStore('test');
  store.ensureSchema();
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport: (() => ({ status: 200, headers: {}, body: '{}' })) as never,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;

  // ① 识图完、还没对话 ⇒ 这张图"还在用"
  savePlayAi(
    store,
    {
      day: NOW.slice(0, 10),
      phase: 'act',
      modules: [],
      lines: [],
      at: NOW,
      target: { moduleId: '1-250730', taskId: 'aixiangji', name: 'AI相机', actionKey: 'aiCamera' },
      attempt: { taskId: 0, name: 'AI相机', key: 'aiCamera', step: 'ai-camera-chat', data: { fileId: 'IMG1' } },
    },
    NOW,
  );
  assert.equal(activePlayAiFileId(deps), 'IMG1');

  // ② 已经收尾 ⇒ 不算在用（该清就清）
  savePlayAi(
    store,
    {
      day: NOW.slice(0, 10),
      phase: 'done',
      modules: [],
      lines: [],
      at: NOW,
      attempt: { taskId: 0, name: 'AI相机', key: 'aiCamera', step: 'ai-camera-chat', data: { fileId: 'IMG1' } },
    },
    NOW,
  );
  assert.equal(activePlayAiFileId(deps), undefined);

  // ③ 不是相机该链路（AI 助手不落文件）⇒ 也不算
  savePlayAi(
    store,
    {
      day: NOW.slice(0, 10),
      phase: 'act',
      modules: [],
      lines: [],
      at: NOW,
      attempt: { taskId: 0, name: 'AI助手', key: 'aiAssistant', step: 'ai-chat', data: {} },
    },
    NOW,
  );
  assert.equal(activePlayAiFileId(deps), undefined);
});

test('动作没成 ⇒ 不等那 3 秒、也不多读一次（服务端不会因为等一会儿就翻位）', async () => {
  // 夹具里动作链一律回 500 ⇒ actOk=false
  // 注意： 起：一件没翻位**不再收工**，会接着挑下一件（夹具里会一直挑到做满或没得做）。
  // 所以这里不能钉"总共只读 2 次"——那个数会跟着做几件变。要钉的是**每一件**：
  // 动作没成时那件**只读一次**（list 一次 + verify 一次），不该出现"再读一次"。
  const { deps, sent } = harness({ flip: false });
  const notes: string[] = [];
  for (let i = 0; i < TEST_LOOP_GUARD; i++) {
    const r = await playAiStep(deps);
    notes.push(r.note);
    if (r.idle === true) break;
  }
  // 注意：转写（`taskSign=2`）**会**等一次：它是"提交完成口、服务端事后翻位"，
  // 与动作链"动作没成就不用等"不是一回事。所以这里只钉"动作链那几件不等"。
  const transcriptionPending = notes.some((n) => /AI录音转写/.test(n));
  if (!transcriptionPending) {
    assert.equal(notes.some((n) => /再读一次/.test(n)), false, '动作没成时不该出现"再读一次"');
  }
  // 注意：不钉"总共读几次"：一趟会连做几件、每件回 `list` 都要重读一次模块，
  // 总数是个会变的账（改件数就得改测试，而那时该守的判据没变）。
  // 真正要守的是**那句行为**：动作没成 ⇒ 那件不"再读一次"。
  // 上面已经断言过 `再读一次` 不出现（转写那件除外），这里只补一句"确实做过"，
  // 免得这条测试在"一件都没做"时也绿。
  assert.ok(
    sent.some((x) => String(x.url).includes('/funai/api/page/getmodule')),
    '至少读过一次模块表',
  );
});

test('同一件任务出现在两个模块里：任一模块完成/点过，就整件跳过（规则：相同任务只算 1 次）', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: 'JWT', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  // 趣玩AI 只认本页票（`play-ai` 配方），两处都写
  store.setState(jwtKey(store, 'play-ai'), JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  store.setState(STATE_JWT, JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  const sent: BuiltRequest[] = [];
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    const url = String(req.url);
    if (url.includes('/funai/api/page/register')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: 0 }) };
    }
    if (url.includes('/funai/api/page/getmodule')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          msg: 'success',
          result: {
            moduleId: '1-250730',
            drawTimes: 0,
            drawsUsed: 0,
            todayGetLotteryCount: 0,
            // 页面模块里 `aizhushou` **已完成**
            taskIds: [{ id: 'aizhushou', taskName: 'AI助手', taskSign: 0, isComplete: 1 }],
          },
        }),
      };
    }
    if (url.includes('/funai/api/timed/getmodule')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          msg: 'success',
          result: [
            {
              moduleId: '2-261104-1',
              subtitle: '假日出行助手',
              drawTimes: null,
              drawsUsed: null,
              todayGetLotteryCount: null,
              // 主题模块里同一件还是"未完成" —— 不许因为换了 moduleId 再点一次
              taskIds: [{ id: 'aizhushou', taskName: 'AI助手', taskSign: 0, isComplete: 0 }],
            },
          ],
        }),
      };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ code: 90001, msg: '未登录' }) };
  }) as never;
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;
  await playAiStep(deps); // list
  await playAiStep(deps);
  assert.equal(
    sent.filter((x) => String(x.url).includes('/page/register')).length,
    0,
    '任一模块里已完成 ⇒ 整件跳过，不该再点',
  );
});

test('活动已结束 ⇒ 不点、不抽，只留一句「已结束」', async () => {
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: 'JWT', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  // 趣玩AI 只认本页票（`play-ai` 配方），两处都写
  store.setState(jwtKey(store, 'play-ai'), JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  store.setState(STATE_JWT, JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  const sent: BuiltRequest[] = [];
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    const url = String(req.url);
    if (url.includes('/funai/api/page/getmodule')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          code: 0,
          msg: 'success',
          result: {
            moduleId: '1-250730',
            // 结束时间已经过了
            endTime: '2026-11-01T23:59:59',
            flag: 1,
            drawTimes: 3,
            drawsUsed: 0,
            todayGetLotteryCount: 3,
            taskIds: [{ id: 'aizhushou', taskName: 'AI助手', taskSign: 0, isComplete: 0 }],
          },
        }),
      };
    }
    if (url.includes('/funai/api/timed/getmodule')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: [] }) };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ code: 0 }) };
  }) as never;
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;
  // 代抽开着也不该抽

  const notes: string[] = [];
  for (let i = 0; i < 8; i++) {
    const r = await playAiStep(deps);
    notes.push(r.note);
    if (r.idle === true) break;
  }
  assert.equal(sent.filter((x) => String(x.url).includes('/page/register')).length, 0, '不该点任务');
  assert.equal(sent.filter((x) => String(x.url).includes('/page/lottery')).length, 0, '不该抽奖');
  assert.ok(notes.some((n) => /已结束/.test(n)), notes.join(' | '));
});

test('⚠ 失败时那一步的 note 必须是**失败原因**，不能是读数那一句', async () => {
  // 故障现场（用 scripts/check-playai.sh 翻实例日志）：
  // 「趣玩AI：没成 —— 4 个模块 · 24 件任务 · 22 件可做 …」
  // 读数是**成功**读到的，可它被当成了失败原因写出来 —— 真正的失败（上报被拒 / 动作链断在哪）
  // 被 `snap.line` 盖掉了。
  const { runDaily } = await import('../src/mcloud/dailyRun.ts');
  const store = memAccountStore('test');
  store.ensureSchema();
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: 'JWT', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  // 趣玩AI 只认本页票（`play-ai` 配方），两处都写
  store.setState(jwtKey(store, 'play-ai'), JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  store.setState(STATE_JWT, JSON.stringify({ at: NOW, jwt: 'JWT', referer: '', fingerprint: 'f' }), NOW);
  const transport = ((req: BuiltRequest) => {
    const url = String(req.url);
    if (url.includes('/funai/api/page/getmodule')) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify(pageModule({ aizhushou: 0 })),
      };
    }
    if (url.includes('/funai/api/timed/getmodule')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: [] }) };
    }
    if (url.includes('/funai/api/page/register')) {
      // 写口被拒
      return { status: 200, headers: {}, body: JSON.stringify({ code: 40000, msg: '不行' }) };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ code: 90001, msg: '未登录' }) };
  }) as never;
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;

  const r = await runDaily(deps, { only: ['playAI'], force: true });
  const step = r.steps.find((s) => s.name === '趣玩AI')!;
  assert.equal(step.ok, false, '写口被拒 ⇒ 这一步是失败');
  assert.match(step.note, /登记：|没成/, `note 要是失败原因：${step.note}`);
  assert.equal(/个模块 · .*件任务/.test(step.note), false, `note 不该是读数：${step.note}`);
});

test('⚠ 调试只跑趣玩AI 时，**必须**去换票（它读模块与点任务用的就是 sign-in 那张）', async () => {
  // 故障现场：日志是「读数 ok=True（24 件任务）」+「上报被拒：服务端说 未登录」。
  // 真因：`needTicket` 的名单里**漏了 playAI** ⇒ 调试只跑该协议族时整段换票被跳过，
  // 用的是残留的过期票；读口拿过期票也回数据，写口直接 `90001 未登录`。
  // 表现极容易带偏：看着像"写口要另一套鉴权"或"灵犀对话不算"。
  const { runDaily } = await import('../src/mcloud/dailyRun.ts');
  const store = memAccountStore('test');
  store.ensureSchema();
  // 只给会话与**原生凭据**、不给 H5 票 —— 换票该自己去换一张回来。
  // 注意：原生凭据不能少：`needExchange()` 第一条就是"没凭据 ⇒ 换不了，也别报错"。
  store.setState(
    SESSION_KEY,
    JSON.stringify({ cookie: 'c=1', jwt: '', deviceId: 'D1', userAgent: 'UA', savedAt: NOW }),
    NOW,
  );
  setTestAuth(store, 'Basic ZmFrZS1hdXRo', NOW);
  const sent: BuiltRequest[] = [];
  const transport = ((req: BuiltRequest) => {
    sent.push(req);
    const url = String(req.url);
    if (url.includes('/funai/api/page/getmodule')) {
      return { status: 200, headers: {}, body: JSON.stringify(pageModule({ aizhushou: 0 })) };
    }
    if (url.includes('/funai/api/timed/getmodule')) {
      return { status: 200, headers: {}, body: JSON.stringify({ code: 0, msg: 'success', result: [] }) };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ code: 90001, msg: '未登录' }) };
  }) as never;
  let fake = Date.parse(NOW);
  const deps = {
    store,
    transport,
    nowIso: NOW,
    now: () => NOW,
    nowMs: () => (fake += 1000),
    baseUrl: undefined,
  } as unknown as TaskDeps;

  const r = await runDaily(deps, { only: ['playAI'], force: true });
  // 换票那一步**不能**是「这次只跑了不需要它的族」
  const swap = r.steps.find((s) => s.name.startsWith('换票'));
  assert.ok(swap !== undefined, '要有换票那一步');
  assert.equal(
    /不需要它/.test(swap!.note),
    false,
    `只跑趣玩AI 时换票被跳过了：${swap!.note}`,
  );
  // 并且真的为它发过换票请求（`tyrzLogin` / `querySpecToken` 那一族）
  assert.ok(
    sent.some((x) => /tyrzLogin|querySpecToken/.test(String(x.url))),
    '没有为趣玩AI 发过换票请求',
  );
});

test('⚠ 每一步都要进 debug 日志（`onStep` 没给的话只看得到最后那句结论）', async () => {
  // debug 日志缺失：别的族（任务拓展 / App 任务 / 红包派对 /
  // 算力）都给了 `onStep`，只有趣玩AI 漏了 —— 日志里只有「4 个模块 · 24 件任务 …」
  // 这一句结论，中间「准备做 / 已上报 / 回读还没翻位 / 接着做下一件」全没了。
  const { playAiStepLine } = await import('../src/mcloud/dailyRun.ts');
  // 尾巴是读数 ⇒ 截掉
  assert.equal(
    playAiStepLine('准备做「AI助手」（4 个模块 · 24 件任务 · 22 件可做）'),
    '准备做「AI助手」',
  );
  assert.equal(
    playAiStepLine('「AI助手」已上报，服务端还没认 —— 4 个模块 · 24 件任务 · 22 件可做'),
    '「AI助手」已上报，服务端还没认',
  );
  // 尾巴是**真原因**（不是读数）⇒ 留着
  assert.equal(
    playAiStepLine('做「AI助手」那一步没成：灵犀：querySpecTokenV2 失败'),
    '做「AI助手」那一步没成：灵犀：querySpecTokenV2 失败',
  );
  // 没有 ` —— ` 的原样返回
  assert.equal(playAiStepLine('「AI相机」做完了（回读已翻位）'), '「AI相机」做完了（回读已翻位）');
});

test('⚠ 趣玩AI 的 `drain` 必须给 `onStep`（不给就只看得到最后那句结论）', async () => {
  // debug 日志缺失：`drain(playAiStep, …)` 没传 `onStep`，
  // 而任务拓展 / App 任务 / 红包派对 / 算力**都传了**。于是该协议族的日志里只有
  // 「4 个模块 · 24 件任务 …」，中间「准备做 / 已上报 / 回读还没翻位」全没了。
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('src/mcloud/dailyRun.ts', 'utf8');
  const at = src.indexOf('drain(playAiStep');
  assert.ok(at > 0, '找不到趣玩AI 的 drain 调用');
  const block = src.slice(at, at + 400);
  assert.match(block, /onStep:/, '趣玩AI 的 drain 要给 onStep —— 否则过程行不进日志');
  // 尾巴那串读数要截掉（结论行已经报过）—— 见 `playAiStepLine`
  assert.match(block, /playAiStepLine\(/, 'onStep 里要用 playAiStepLine 截掉读数尾巴');
});

test('⚠ CLI 也要把过程行打出来（面板一直有，两端该一致）', async () => {
  const { readFileSync } = await import('node:fs');
  const cli = readFileSync('src/standalone/mcloudSign.ts', 'utf8');
  assert.match(cli, /runDailyAll\(rt, \{[\s\S]{0,300}onNote:/, 'CLI 要把 onNote 接上');
  const daily = readFileSync('src/standalone/daily.ts', 'utf8');
  assert.match(daily, /onNote\?:/, '`runDailyAll` 要收 onNote');
  assert.match(daily, /opts\.onNote === undefined \? \{\} : \{ onNote: opts\.onNote \}/, '要把它传进 runOpts');
});

test('⚠ 抽奖前要打埋点（`visitlog/journaling`，form-urlencoded）', async () => {
  // 「记得埋点也调用一下，无所谓有没有作用，防患于未然」。
  // 实拍：`page/lottery` 前一条就是它。
  const { journalingRequest, lotteryJournalingKeywords, noPrizeContinueKeywords } = await import('../src/mcloud/playAi.ts');
  const sess = {
    jwt: 'JWT-X',
    cookie: 'JSESSIONID=ABC',
    userAgent: 'UA',
    userDomainId: '1039843588458815956',
    pageToken: 'YZsidssolgTEST',
  };
  const req = journalingRequest(sess, 'National_playAI_click_lottery_task');
  assert.match(String(req.url), /\/ycloud\/visitlog\/journaling$/);
  assert.equal(req.method, 'POST');
  assert.match(String(req.headers['content-type']), /x-www-form-urlencoded/);
  // ⚠ 埋点必须带**账号身份**，否则服务端收到的是匿名上报，记不进这个号的账
  assert.equal(req.headers['jwttoken'], 'JWT-X', '要有 jwttoken');
  // 注意：**不带**签到页的 `JSESSIONID`（`sess.cookie` 那条）—— 它是别的页面的会话，
  // 带上它服务端会按它查活动状态、查不到，抽奖静默不中。见 `playAiHeaders` 那段注释。
  assert.equal(
    /JSESSIONID/.test(String(req.headers['cookie'])),
    false,
    '不许把签到页会话塞进活动请求',
  );
  assert.match(String(req.headers['cookie']), /userDomainId=1039843588458815956/, '要有用户域');
  assert.match(String(req.headers['referer']), /token=YZsidssolgTEST/, 'referer 要带活动页 token');
  assert.equal(req.headers['activityid'], 'National_Getprize');
  const body = String(req.body);
  assert.match(body, /^module=uservisit&/);
  assert.match(body, /optkeyword=National_playAI_click_lottery_task/);
  assert.match(body, /sourceid=1044/);
  assert.match(body, /marketName=National_playAI/);
  // 注意：第一发与后续**事件名不同**（实拍核出来的；`click_lottery` 这个事件根本不存在）
  assert.deepEqual(lotteryJournalingKeywords(1), [
    'National_playAI_click_lottery_task',
    'National_playAI_click_lottery_task_notApp',
  ]);
  assert.deepEqual(lotteryJournalingKeywords(2), [
    'National_playAI_click_continueLottery',
    'National_playAI_click_continueLottery_notApp',
  ]);
  // 「没中继续」那条上游拼成 `noprize_tinue` —— 照抄，别"修"成 continue
  assert.deepEqual(noPrizeContinueKeywords(), [
    'National_playAI_click_noprize_tinue',
    'National_playAI_click_noprize_tinue_notApp',
  ]);
});

test('真抽一趟：埋点发在 lottery 之前，且每抽一次都重发', async () => {
  const { deps, sent, store } = harness({ flip: true, drawTimes: 2, draw: true, isWin: 1, todayGet: 5 });
  // 抽奖现在缺省**关**，测试里显式打开
  await (await import('../src/mcloud/playAiState.ts')).setPlayAiDrawEnabled(store, true, NOW);
  await drainAll(deps);
  const idx = (needle: string): number[] =>
    sent.map((x, i) => (String(x.url).includes(needle) ? i : -1)).filter((i) => i >= 0);
  const journals = idx('/visitlog/journaling');
  const draws = idx('/page/lottery');
  assert.equal(draws.length, 2, '抽 2 次');
  // 埋点分几批（进活动页 / 点任务 / 抽奖），**全部**要在抽奖之前。
  // 这里**不写死总数**：批次数会跟着"这趟做几件任务"变，写死只会让夹具一改就红。
  // 要钉的是两条契约：① 第一次埋点在第一次抽奖之前；② 每抽一发都重发一对。
  assert.ok(journals.length >= 4, `抽 2 发至少各有一对埋点（实际 ${journals.length}）`);
  assert.ok(journals[0]! < draws[0]!, '第一次埋点在第一次抽奖之前');
  // 抽奖前紧邻的那一对要在第二次抽奖之前
  const lastTwo = journals.slice(-2);
  assert.ok(lastTwo[1]! < draws[1]!, '第二次抽奖的埋点在它之前');
});

// intent：逐次"没中"只进 debug，info 里只留中奖 + 一条汇总。
// 现在有 `todayGet: 5` 可以让它直接进抽奖段，这条可以取消 skip —— 见下面那条同口径的用例。
test.skip('⚠ 抽奖日志分级：过程走 debug，info 只留中奖与一条汇总', async () => {
  // 用户看日志：「五次抽奖刷了五行 info，全是"没中"，噪声盖住了结论」。
  // ⇒ 逐次"抽了第 N 次（没中）"只走 `note`（`drain` 的 `onStep` → debug）；
  // `lines`（info）只留**中奖**那几条 + 一条本趟汇总。
  const { deps, store } = harness({ flip: true, drawTimes: 3, draw: true, isWin: 0 });
  // 抽奖现在缺省**关**，测试里显式打开
  await (await import('../src/mcloud/playAiState.ts')).setPlayAiDrawEnabled(store, true, NOW);
  await drainAll(deps);
  const { loadPlayAi } = await import('../src/mcloud/playAiState.ts');
  const st = loadPlayAi(store);
  const lines = st?.lines ?? [];
  // 一条都没中 ⇒ 不该有"抽了第 N 次"逐条
  assert.equal(lines.filter((l) => /抽了第 \d+ 次/.test(l)).length, 0, `全没中不该有逐条：${lines.join(' | ')}`);
  // 但要有汇总
  assert.ok(lines.some((l) => /抽完：共 3 发，中 0 个/.test(l)), `要有汇总：${lines.join(' | ')}`);

  // 中奖时，那一条要留（info 级给用户看）
  const win = harness({ flip: true, drawTimes: 2, draw: true, isWin: 1 });
  await drainAll(win.deps);
  const st2 = loadPlayAi(win.store);
  const lines2 = st2?.lines ?? [];
  assert.ok(
    lines2.filter((l) => /抽了第 \d+ 次（中了/.test(l)).length >= 1,
    `中奖要逐条留：${lines2.join(' | ')}`,
  );
  assert.ok(lines2.some((l) => /抽完：共 2 发/.test(l)), '汇总也要在');
});


// ══════════════════════ 按耗时排序 + 攒够 5 次就停 ══════════════════════

/** 一份"九件工具全可做"的页面模块：用来验排序。 */
function allToolsModule(todayGet = 0): Record<string, unknown> {
  const t = (id: string, name: string, sign = 0) => ({
    id,
    taskName: name,
    taskSign: sign,
    isComplete: 0,
    innerLink: '',
  });
  return {
    code: 0,
    msg: 'success',
    result: {
      moduleId: '1-250730',
      subtitle: '趣玩AI赢好礼',
      drawTimes: 0,
      drawsUsed: 0,
      todayGetLotteryCount: todayGet,
      taskIds: [
        // 故意按"最难在前"的顺序给，验的是排序**覆盖**输入顺序
        t('3Drenou', '3D人偶，立体形象'),
        t('031', 'AI表情包，斗图神器'),
        t('034', 'AI快照，换张脸'),
        t('aixiangji', '扫描文档，AI相机'),
        t('006', '智能消除，涂抹即消'),
        t('009', '画质修复，老图变清晰'),
        t('008', '老图片修复，焕然一新'),
        t('003', '智能抠图，一键抠图超轻松'),
        t('007', 'AI头像，动漫化'),
        t('yunbiji', 'AI云笔记'),
        t('ailuyinzhuanxie', 'AI录音转写', 2),
        t('aizhushou', 'AI助手，打工人必备神器'),
      ],
    },
  };
}

/** 把那份模块包成 `PlayAiModule[]`（`parseModules` 的正常形状）。 */
async function parseAllTools(todayGet = 0) {
  const { parseModules } = await import('../src/mcloud/playAi.ts');
  // ⚠ `parseModules` 收的是**内层 `result`**（整个响应对象进去会解析成空数组）
  const env = allToolsModule(todayGet) as { result: unknown };
  const m = parseModules(JSON.parse(JSON.stringify(env.result)));
  assert.ok(m.length === 1, `夹具要能被解析（实际 ${m.length} 个模块）`);
  return m;
}

test('⚠ 挑任务的顺序按**耗时从短到长**：秒级的先做，要模板/多轮轮询的垫底', async () => {
  const { pickTarget } = await import('../src/mcloud/tasks/playAi.ts');
  const modules = await parseAllTools();
  // 一件一件摘掉，看完整顺序
  const order: string[] = [];
  const tried: Record<string, string> = {};
  for (let i = 0; i < 12; i += 1) {
    const t = pickTarget(modules, tried);
    if (t === null) break;
    order.push(String(t.taskId));
    tried[`${t.moduleId}|${t.taskId}`] = NOW;
  }
  assert.deepEqual(order, [
    'aizhushou', // AI助手：一次对话，零落盘
    'ailuyinzhuanxie', // 录音转写：一发 POST
    'yunbiji', // 云笔记：建一条
    '007', // 头像：生成 + 1~2 轮询
    '003', // 抠图
    '008', // 老图修复
    '009', // 画质修复
    '006', // 消除：要 mask（内置）
    'aixiangji', // 相机：五步链 + 落一张图
    '034', // 快照：要拉模板 + 人脸
    '031', // 表情包：要拉模板 + 约 40 秒
    '3Drenou', // 3D 人偶：9 次以上轮询
  ]);
});

test('⚠ 今天已经攒够 5 次 ⇒ 一趟只读不做，一个动作请求都不发', async () => {
  const { deps, sent } = harness({ flip: true, drawTimes: 0, todayGet: 5 });
  // 只推一步就够：list 那一拍自己会判"够 5 次"收工
  const { playAiStep } = await import('../src/mcloud/tasks/playAi.ts');
  const r = await playAiStep(deps);
  assert.equal(r.ok, true);
  assert.equal(r.idle, true, '应该直接收工');
  assert.match(String(r.note), /攒够 5 次/, String(r.note));
  // 只有读模块那一发，没有任何 register / 生成调用
  assert.equal(
    sent.filter((x) => /page\/register|api\/image|transcriptioncompleted/.test(String(x.url))).length,
    0,
    '够 5 次了就不该再做任务',
  );
});

test('⚠ 差几个就补几个：到 5 次即停；不够就把能做的都做完', async () => {
  // 「做一件」有两条路：`taskSign:0` 走 `page/register`，
  // `taskSign:2`（录音转写）走 `timed/transcriptioncompleted` —— 两个都要数，漏一个就会
  // 把"做了两件"看成"只做了一件"。
  // 该夹具一共 3 件可做（AI助手 / 录音转写 / 智能抠图），所以起手 0 次做满 3 件就没了。
  const cases = [
    { todayGet: 3, expectDo: 2, why: '3 次起手 ⇒ 补 2 件到 5' },
    { todayGet: 4, expectDo: 1, why: '4 次起手 ⇒ 补 1 件到 5' },
    { todayGet: 0, expectDo: 3, why: '0 次起手 ⇒ 把能做的都做完（夹具里有 3 件可做）' },
  ];
  for (const c of cases) {
    const { deps, sent } = harness({ flip: true, drawTimes: 0, todayGet: c.todayGet });
    await drainAll(deps);
    const done = sent.filter((x) =>
      /page\/register|timed\/transcriptioncompleted/.test(String(x.url)),
    ).length;
    assert.equal(done, c.expectDo, `${c.why}（实际 ${done} 件）`);
  }
});

test('⚠ 埋点按**落地页实拍**发：pv 在登录前，client 三条在读完模块之后', async () => {
  // 实拍来自「浏览器打开落地页」这一路（`_landing.mts` 换口令 → headless 打开）：
  //   ① 活动配置 5 发只读 GET
  //   ② `National_playAI_pv`（登录之前）
  //   ③ `page/getmodule` + `timed/getmodule`
  //   ④ `National_playAI_cookie` / `_cookie_notApp` / `_cookie_isOts`
  //
  // 注意：`_client_isApp` **不发** —— 那是 App 内嵌 WebView 才有的分支，
  // 浏览器打开时实拍里没有它。`National_Activity_click` / `_35389` 也不在这条链上。
  const { enterPageJournalingKeywords, taskClickJournalingKeywords, lotteryJournalingKeywords } =
    await import('../src/mcloud/playAi.ts');
  assert.deepEqual(enterPageJournalingKeywords(), [
    'National_playAI_pv',
    'National_playAI_cookie_login',
    'National_playAI_cookie',
    'National_playAI_cookie_notApp',
    'National_playAI_cookie_isOts',
  ]);
  assert.deepEqual(taskClickJournalingKeywords(), [
    'National_playAI_click_task_btn',
    'National_playAI_click_task_btn_notApp',
  ]);
  assert.deepEqual(lotteryJournalingKeywords(1), [
    'National_playAI_click_lottery_task',
    'National_playAI_click_lottery_task_notApp',
  ]);
  const all = [
    ...enterPageJournalingKeywords(),
    ...taskClickJournalingKeywords(),
    ...lotteryJournalingKeywords(1),
  ];
  assert.equal(new Set(all).size, all.length, '事件名不许重复');
});

test('⚠ 读模块前先打活动配置那 5 发只读 GET（实拍：落地页每次都打）', async () => {
  const { marketPreflightRequests } = await import('../src/mcloud/playAi.ts');
  const reqs = marketPreflightRequests({ jwt: 'JWT', userDomainId: 'D1' });
  assert.equal(reqs.length, 5, `实拍是 5 发（实际 ${reqs.length}）`);
  const urls = reqs.map((r) => String(r.url));
  assert.ok(urls.some((u) => u.includes('commonMarketconfig/getByMarketName?marketName=National_playAI')));
  assert.ok(urls.some((u) => u.includes('manager/util/notice?marketName=National_playAI')));
  assert.ok(urls.some((u) => u.includes('commonMaintain/isMaintain?marketName=National_playAI')));
  // ⚠ 这条的 marketName 是 `login`，不是活动名（照抄实拍）
  assert.ok(urls.some((u) => u.includes('publicParam/getValue?marketName=login')));
  assert.ok(urls.some((u) => u.includes('/ycloud/api/timestamp')));
  // 全是只读 GET
  assert.ok(reqs.every((r) => r.method === 'GET'), '全是 GET，不写任何东西');
});

test('⚠ 抽奖间隔是 **2~4 秒随机** —— 照人手节奏，且不是定值', async () => {
  // 连抽 0.3 秒一发是机器特征；手动是 2~4 秒。服务端按频率给奖没有直接证据，
  // 但"人手不可能那么快"是硬事实 ⇒ 照人手节奏发。
  const { playAiDrawGapMs, PLAYAI_DRAW_GAP_MS } = await import('../src/mcloud/tasks/playAi.ts');
  assert.deepEqual([...PLAYAI_DRAW_GAP_MS], [2000, 4000], '区间必须是 2~4 秒');
  // 端点与边界
  assert.equal(playAiDrawGapMs(() => 0), 2000, 'rand=0 → 下界');
  assert.equal(playAiDrawGapMs(() => 0.999999), 4000, 'rand→1 → 上界');
  // 必须是**随机**：给一批不同的 rand，不能全等（定值本身也是机器特征）
  const got = new Set([0, 0.2, 0.4, 0.6, 0.8, 0.99].map((r) => playAiDrawGapMs(() => r)));
  assert.ok(got.size >= 5, `要随 rand 变化（实际 ${[...got].join(',')}）`);
  // 全部落在区间内
  for (let i = 0; i < 200; i += 1) {
    const v = playAiDrawGapMs();
    assert.ok(v >= 2000 && v <= 4000, `越界：${v}`);
  }
});

test('⚠ 日志只出**结论**：不逐件写"准备做/已上报/回读没翻位"，也不贴读数', async () => {
  // 参考实现（mcloud-sign）的口径：`网盘签到成功` / `本月复活奖励已领取，跳过` ——
  // 一句到底。逐件的"准备做 / 已上报 / 回读还没翻位"是**过程**，走 debug。
  const { deps, store } = harness({ flip: true, drawTimes: 0 });
  await drainAll(deps);
  const { takePlayAiLines } = await import('../src/mcloud/playAiState.ts');
  const lines = takePlayAiLines(store, NOW);

  // 不许出现过程句
  for (const bad of [/准备做/, /已上报/, /回读还没翻位/, /接着做下一件/]) {
    assert.equal(
      lines.some((l) => bad.test(l)),
      false,
      `不该有过程句 ${String(bad)}：${lines.join(' | ')}`,
    );
  }
  // 不许贴读数
  assert.equal(
    lines.some((l) => /个模块 · .*件任务/.test(l)),
    false,
    `不该贴读数：${lines.join(' | ')}`,
  );
  // 做了几件要有**一条**汇总
  const sum = lines.filter((l) => /^做完了 \d+ 件/.test(l));
  assert.equal(sum.length, 1, `要且只要一条汇总：${lines.join(' | ')}`);
});

test('⚠ 一件都没做成时不写"没做"那一行（没做就是没做，不占 info）', async () => {
  const { deps, store } = harness({ flip: false, drawTimes: 0 });
  await drainAll(deps);
  const { takePlayAiLines } = await import('../src/mcloud/playAiState.ts');
  const lines = takePlayAiLines(store, NOW);
  assert.equal(
    lines.some((l) => /^做完了/.test(l)),
    false,
    `没做成不该有"做完了"：${lines.join(' | ')}`,
  );
  // 查不到要**当场**说清（那是结论，不是过程）。
  // 措辞不许用「服务端还没认」那种黑话：用户不知道谁在认什么、要不要管。
  assert.ok(
    lines.some((l) => /这次查不到/.test(l)),
    `查不到要如实说：${lines.join(' | ')}`,
  );
  assert.equal(
    lines.some((l) => /服务端还没认/.test(l)),
    false,
    `「服务端还没认」是内部黑话，不该出现在给用户看的行里：${lines.join(' | ')}`,
  );
  // 不许把结论押在"下次"上 —— 插件不保证会跑第二次（R9）。
  assert.equal(
    lines.some((l) => /下次/.test(l)),
    false,
    `不许写"下次再看"：${lines.join(' | ')}`,
  );
});

test('⚠ 抽奖只出**一条**结论：不重复「抽了第 N 次」和「抽奖 N 发中 M 个」', async () => {
  // 同一件事印三遍比只印一遍糟：`lines` 一条、`note` 一条、结论再一条，
  // 用户看到的是三行说同一个奖品。
  const { deps, store } = harness({ flip: true, drawTimes: 1, isWin: 1 });
  const { notes } = await drainAll(deps);
  const { takePlayAiLines } = await import('../src/mcloud/playAiState.ts');
  const lines = takePlayAiLines(store, NOW);

  // `lines` 里不许有抽奖的过程句（那是 note 的活）
  assert.equal(
    lines.some((l) => /抽了第 \d+ 次|抽奖 \d+ 发/.test(l)),
    false,
    `lines 不该有抽奖过程句：${lines.join(' | ')}`,
  );
  // 结论只出现一次
  const hit = notes.filter((n) => /抽中了：/.test(n));
  assert.equal(hit.length, 1, `抽奖结论要且只要一条：${notes.join(' | ')}`);
});

test('⚠ 抽了几发都没中：结论说清次数，不让人以为只抽了一次', async () => {
  const { deps } = harness({ flip: true, drawTimes: 2, isWin: 0, todayGet: 5 });
  const { notes } = await drainAll(deps);
  assert.ok(
    notes.some((n) => /抽了 2 发，都没中/.test(n)),
    `要说清抽了几发：${notes.join(' | ')}`,
  );
});

test('⚠ 「做完了 N 件」里每件只出现一次（不许重复记账）', async () => {
  // 故障现场：「做完了 4 件：老图片修复、老图片修复、画质修复、画质修复」——
  // 同一个 `doneNames` 被 push 了两次（一行原写 `lines`、一行写 `doneNames`，
  // 改日志时只换前者没删后者）。
  const { deps, store } = harness({ flip: true, drawTimes: 0 });
  await drainAll(deps);
  const { takePlayAiLines } = await import('../src/mcloud/playAiState.ts');
  const lines = takePlayAiLines(store, NOW);
  const doneLine = lines.find((l) => /^做完了 \d+ 件/.test(l));
  assert.ok(doneLine !== undefined, `要有那条汇总：${lines.join(' | ')}`);
  const names = (doneLine.split('：')[1] ?? '').split('、');
  assert.equal(
    new Set(names).size,
    names.length,
    `同一件被记了两次：${doneLine}`,
  );
  // 件数也要与名字个数对得上
  const m = /做完了 (\d+) 件/.exec(doneLine);
  assert.notEqual(m, null, `件数取不到：${doneLine}`);
  assert.equal(Number(m?.[1]), names.length, `件数与列出来的名字个数对不上：${doneLine}`);
});


test('⚠ 趣玩AI 不许有步数上限（R15）：多次检查写内部循环', async () => {
  // 反例就在这：`PLAYAI_MAX_STEPS = 52` 按"每件 8~9 拍"手算，后来给回读加了
  // 4 次重试、每件多占 4 拍，预算没跟着改 ⇒ 步数中途见底 ⇒ **4 件做完了、一发没抽**，
  // 日志末尾还印了句没头没尾的「回读还没翻位」。
  //
  // 一个自己发明的数把本来能做完的活砍掉，是最难查的一类故障：
  // 日志上看不出是预算用完了，只看到"没成"。
  const src = readFileSync(resolve(root, 'src/mcloud/tasks/playAi.ts'), 'utf8');
  assert.equal(
    /PLAYAI_MAX_STEPS|PLAYAI_ACT_MAX_STEPS/.test(src),
    false,
    '步数上限已删，不许再加回来',
  );
  // 内部循环必须靠真实终态退出，不能靠计数器
  assert.equal(
    /guard\s*<\s*\w+_MAX_STEPS/.test(src),
    false,
    '内部循环不许用步数计数器当终止条件',
  );
  // 调用方也不许给它传 maxSteps
  const daily = readFileSync(resolve(root, 'src/mcloud/dailyRun.ts'), 'utf8');
  const block = daily.slice(daily.indexOf('const r = await drain(playAiStep'));
  assert.equal(
    block.slice(0, 400).includes('maxSteps'),
    false,
    '趣玩AI 的 drain 不该带 maxSteps',
  );
});

test('⚠ 做几件看"还差几次"；抽几发看"现在余额多少"—— 两件事分开算', async () => {
  // 起始已得 3 次、目标 5 次 ⇒ **还差 2 次** ⇒ 做 2 件就停手（不是做满 6 件）。
  //
  // 抽奖**不看做了几件**，只看那一刻的余额 `drawTimes`：夹具照上游来
  // （做完一件 +1、抽一发 -1）⇒ 起始 2 + 做 2 件 = **余额 4** ⇒ 抽 4 发。
  // 把"做了 2 件"当成"抽 2 发"是错的：用户攒下的次数跟这一趟做了几件没关系。
  const { deps, sent } = harness({ flip: true, drawTimes: 2, todayGet: 3 });
  await drainAll(deps);
  // 两个完成口都要数：`taskSign:0` 走 `page/register`，`taskSign:2` 走 `timed/transcriptioncompleted`
  const registers = sent.filter(
    (x) =>
      String(x.url).includes('/page/register') ||
      String(x.url).includes('/timed/transcriptioncompleted'),
  ).length;
  const draws = sent.filter((x) => String(x.url).includes('/page/lottery')).length;
  assert.equal(registers, 2, `还差 2 次就做 2 件（实际 ${registers} 件）`);
  assert.equal(draws, 4, `抽奖按余额（2 起始 + 2 件 = 4）抽（实际 ${draws} 发）`);
});

test('⚠ 做无可做也是停手条件：次数没攒够，但没活了 ⇒ 跳出并去抽', async () => {
  // 起始 0 次、目标 5 次 ⇒ 还差 5 次；但这套夹具里能做的只有 3 件。
  // 做完全部可做的之后必须**跳出**（不是空转到攒够，也不是报没成），并把已有的次数抽掉。
  const { deps, sent } = harness({ flip: true, drawTimes: 3, todayGet: 0 });
  await drainAll(deps);
  const registers = sent.filter(
    (x) =>
      String(x.url).includes('/page/register') ||
      String(x.url).includes('/timed/transcriptioncompleted'),
  ).length;
  const draws = sent.filter((x) => String(x.url).includes('/page/lottery')).length;
  assert.ok(registers >= 2, `该把能做的都做了（实际 ${registers} 件）`);
  // 关键：没活可做就停手，不许卡在那儿反复挑同一件
  assert.ok(registers <= 10, `不该反复挑同一件（实际 ${registers} 件）`);
  // 抽几发看**余额**：起始 3 + 做成的件数（夹具每件 +1）
  assert.equal(draws, 3 + registers, `按余额抽（起始 3 + ${registers} 件，实际 ${draws} 发）`);
});

test('⚠ 主题模块刮刮乐：任务全做完 + 没刮过 ⇒ 刮一次，先发埋点再发 lottery', async () => {
  // 形状照 2026-12-02 的实拍 HAR：两发埋点
  // （`National_playAI_click_scratch` / `_notApp`）与 `timed/lottery` 只隔 3 毫秒。
  const { deps, sent } = harness({ flip: true, drawTimes: 0, todayGet: 5, theme: { allDone: true } });
  await drainAll(deps);
  const kw = (n: string): number[] =>
    sent.map((x, i) => (String(x.body ?? '').includes(n) ? i : -1)).filter((i) => i >= 0);
  const lottery = sent.findIndex((x) => String(x.url).includes('/funai/api/timed/lottery'));
  assert.ok(lottery >= 0, '可刮就该刮');
  // 埋点必须在刮奖之前，且两条关键字都要有
  const scratchKw = kw('National_playAI_click_scratch');
  const scratchNotApp = kw('National_playAI_click_scratch_notApp');
  assert.ok(scratchKw.length >= 1, `要发 _click_scratch 埋点（实际 ${scratchKw.length} 条）`);
  assert.ok(scratchNotApp.length >= 1, `要发 _notApp 那条（实际 ${scratchNotApp.length} 条）`);
  assert.ok(Math.max(...scratchKw, ...scratchNotApp) < lottery, '埋点要发在刮奖之前');
  // body 只带 moduleId（实拍逐字）
  assert.deepEqual(JSON.parse(String(sent[lottery]!.body)), { moduleId: '2-261104-1' });
});

test('⚠ 主题模块：任务没全做完 或 已刮过 ⇒ 一发都不发', async () => {
  for (const [why, theme] of [
    ['任务没全做完', { allDone: false }],
    ['已经刮过（drawTime 有值）', { drawn: true }],
  ] as const) {
    const { deps, sent } = harness({ flip: true, drawTimes: 0, todayGet: 5, theme });
    await drainAll(deps);
    assert.equal(
      sent.filter((x) => String(x.url).includes('/funai/api/timed/lottery')).length,
      0,
      `${why} 时不该刮`,
    );
  }
});

test('⚠ 刮到的奖品要进 info（那是本趟的成绩），过程句只走 debug', async () => {
  const { deps, store } = harness({
    flip: true,
    drawTimes: 0,
    todayGet: 5,
    theme: { allDone: true, prize: '20G云空间年卡' },
  });
  const { notes } = await drainAll(deps);
  const { takePlayAiSummary } = await import('../src/mcloud/playAiState.ts');
  const sum = takePlayAiSummary(store, NOW);
  assert.ok(
    sum.lines.some((l) => /刮「假日出行助手」中了：20G云空间年卡/.test(l)),
    `奖品要进 lines：${sum.lines.join(' | ')}`,
  );
  assert.match(sum.conclusion, /刮了 1 个主题模块/, `结论要说刮了几个：${sum.conclusion}`);
  // 过程句里不许重复同一句奖品
  assert.equal(
    notes.filter((n) => /20G云空间年卡/.test(n)).length,
    0,
    `奖品不该在过程句里重复：${notes.join(' | ')}`,
  );
});

test('⚠ 「抽奖次数用完啦」是正常终态，不是失败', async () => {
  // 余额由服务端说了算：我们读到的 `drawTimes` 可能比真实值大（另一台设备刚抽过）。
  // 这时服务端回的就是这句 —— 那是"没有了"，不是"出错了"。
  // 标成 `[fail]` 会让整趟染红，用户以为插件坏了，而实际是"该领的都领完了"。
  const { deps, sent } = harness({ flip: true, drawTimes: 1, todayGet: 5, exhausted: true });
  await drainAll(deps);
  assert.ok(sent.some((x) => String(x.url).includes('/page/lottery')), '这一发该发出去');
  const { notes } = await drainAll(harness({ flip: true, drawTimes: 1, todayGet: 5, exhausted: true }).deps);
  // 结论里不许出现"没成/被拒"
  assert.equal(
    notes.some((n) => /没成|被拒/.test(n)),
    false,
    `次数用完不该说成失败：${notes.join(' | ')}`,
  );
});
