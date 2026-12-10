// `drain` 的测试 —— 「一次一步」→「一个函数从头跑到尾」的那个核心原语。
//
// # 为什么它值得单独一组测试
//
// 它是整个重写的支点：25 条任务能合成 3 条，全靠「一次触发里把状态机跑到走完」。
// 而它最容易错的地方**不是**循环本身，是**「什么时候算走完」**——
// 老的状态机不统一地表达这件事（有的用 `idle`、有的用 `skipped`、有的什么都不给），
// 判错的表现是「任务看着成功、其实只做了一半」。
//
// 最要命的那一条是**签到**：三段式「问状态 → 提交 → 回查」，
// 而**回查那一句才是成败判据**（动作响应会撒谎，见 sign.ts 文件头）。
// 如果只调一次：签到被提交出去、回查永远不跑，而 `runSign` 提交完返回 `ok: true`
// ⇒ 整趟被判成功 ⇒ 落「今天已完成」标记 ⇒ 回查**再也**不发生。
//
// 这个 bug 是重写时差点漏掉的（老的「一次一步 + 每 15 分钟」结构恰好绕开了它），
// 所以这里有一条测试专门钉住它。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drain } from '../src/drain.ts';
import { memAccountStore } from '../src/store/memory.ts';
import type { AccountStore } from '../src/store/scope.ts';
import type { TaskDeps, TaskOutcome } from '../src/mcloud/tasks/base.ts';

const NOW = '2026-10-15T01:00:00.000Z';

function deps(store: AccountStore = memAccountStore('test')): TaskDeps {
  return { store, transport: async () => ({ status: 200, headers: {}, body: '{}' }), nowIso: NOW };
}

const OPTS = { label: '测试', maxSteps: 10, deadlineMs: 60_000 };

// 三个出口

test('出口 ①：`idle` ⇒ 停下，步数记对', async () => {
  let n = 0;
  const r = await drain(
    () => {
      n++;
      return { ok: true, note: `第 ${n} 步` };
    },
    deps(),
    { ...OPTS, maxSteps: 10 },
  );
  // 没有 idle / skipped ⇒ 一直跑到步数上限
  assert.equal(r.steps, 10);
  assert.equal(r.ok, true);
  assert.equal(r.idle, false, '碰到步数上限不该报 idle —— 那是「还没走完」');
  // 到上限不说「没做完」（那是假话：刚好做完也长这样）；步数照样记对
  assert.ok(r.note.length > 0, '停下时也要有一句结论');
});

test('出口 ①：`idle` 立刻停下（App 任务做完一条就报 idle）', async () => {
  let n = 0;
  const r = await drain(
    () => {
      n++;
      return n >= 3 ? { ok: true, note: '走完了', idle: true } : { ok: true, note: `第 ${n} 步` };
    },
    deps(),
    OPTS,
  );
  assert.equal(r.steps, 3);
  assert.equal(r.idle, true);
  assert.match(r.note, /走完/);
});

test('出口 ②：`skipped` 也停下（receive / prizes 用它说「条件不成立」）', async () => {
  let n = 0;
  const r = await drain(
    () => {
      n++;
      return n >= 2
        ? { ok: true, note: '没有待领取的东西', skipped: true }
        : { ok: true, note: `第 ${n} 步` };
    },
    deps(),
    OPTS,
  );
  assert.equal(r.steps, 2, 'skipped 之后不该再调');
  assert.equal(r.idle, true, 'skipped 对 drain 来说也是「不用继续」');
});

test('`more()` 为 false 时**仍然先跑一次**（总得先跑一次才知道要干嘛）', async () => {
  let n = 0;
  const r = await drain(
    () => {
      n++;
      return { ok: true, note: '今日已签到' };
    },
    deps(),
    { ...OPTS, more: () => false },
  );
  assert.equal(n, 1, '一次都不跑的话，「今天要不要签到」永远判不出来');
  assert.equal(r.steps, 1);
  assert.equal(r.idle, true);
});

test('`more()` 一直在 true 时由 `maxSteps` 兜住（上游可能一直冒新待办）', async () => {
  let n = 0;
  const r = await drain(
    () => {
      n++;
      return { ok: true, note: `第 ${n} 步` };
    },
    deps(),
    { ...OPTS, maxSteps: 4, more: () => true },
  );
  assert.equal(n, 4);
  assert.equal(r.idle, false);
  // 到上限不说「没做完」（那是假话：刚好做完也长这样）；步数照样记对
  assert.ok(r.note.length > 0, '停下时也要有一句结论');
});

// 失败与上限

test('某一步报错 ⇒ **立刻停**，说清是第几步', async () => {
  let n = 0;
  const r = await drain(
    () => {
      n++;
      return n === 3 ? { ok: false, note: '上游 500' } : { ok: true, note: `第 ${n} 步` };
    },
    deps(),
    OPTS,
  );
  assert.equal(r.ok, false);
  assert.equal(r.steps, 3, '失败那一步也算跑过了');
  assert.equal(n, 3, '失败之后不该再调');
  assert.match(r.note, /第 3 步失败/);
  assert.match(r.note, /上游 500/);
});

test('某一步抛异常 ⇒ 也停，而且异常信息带得上步骤', async () => {
  let n = 0;
  const r = await drain(
    () => {
      n++;
      if (n === 2) throw new Error('boom');
      return { ok: true, note: `第 ${n} 步` };
    },
    deps(),
    OPTS,
  );
  assert.equal(r.ok, false);
  assert.equal(n, 2);
  assert.match(r.note, /第 2 步抛异常/);
  assert.ok(
    r.notes.some((x) => x.includes('boom')),
    `异常原文要留在 notes 里：${JSON.stringify(r.notes)}`,
  );
});

test('没有时间闸：步数跑满就停，不存在「走到时间上限」这一档', async () => {
  // `deadlineMs`/`startedAt` 已删 —— 它们只会砍掉本来能做完的步骤，
  // 而且两个参数语义相反（"还剩多久" vs "已过多久"），一进循环就成立 ⇒ 0 步。
  const r = await drain(() => ({ ok: true, note: '一步' }), deps(), { ...OPTS, maxSteps: 5 });
  assert.equal(r.steps, 5, '该跑满步数上限');
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.note, /时间上限/);
});

test('走满 `maxSteps` 且 `more()` 仍说还有 ⇒ **不算成功**（不许绿灯）', async () => {
  const r = await drain(() => ({ ok: true, note: '一步' }), deps(), {
    ...OPTS,
    maxSteps: 3,
    more: () => true,
  });
  assert.equal(r.steps, 3);
  assert.equal(r.ok, false, '没走完就是没走完');
  assert.match(r.note, /还没完/);
  assert.match(r.note, /点「现在跑一次」可以接着走/);
});

test('走满 `maxSteps` 但 `more()` 说没有了 ⇒ 正常收尾', async () => {
  let left = 2;
  const r = await drain(() => ({ ok: true, note: '一步' }), deps(), {
    ...OPTS,
    maxSteps: 5,
    more: () => left --> 0,
  });
  assert.equal(r.ok, true);
});

// 摘要的形状

test('`notes` 收齐每一步的原话（出问题时「走到哪一步」最要紧）', async () => {
  const r = await drain(
    (_d, ) => ({ ok: true, note: 'a' }),
    deps(),
    { ...OPTS, maxSteps: 3, more: () => true },
  );
  assert.equal(r.notes.length, 3);
  assert.deepEqual(r.notes, ['a', 'a', 'a']);
});

test('`note` 是一行摘要 —— 进 runs 表，不该是一大段', async () => {
  const r = await drain(() => ({ ok: true, note: '很长的原话'.repeat(50) }), deps(), {
    ...OPTS,
    maxSteps: 1,
    more: () => false,
  });
  assert.ok(r.note.length < 120, `摘要太长了（${r.note.length} 字）：${r.note}`);
  // 注意： 改口径：超长 note **截短**，不再折成「<label>：好了」——
  // 那句"好了"会把"没成"说成"成了"（任务拓展判 blocked 时就发生过）。
  // 留下来的仍是**开头那截原始文本**，所以这里只钉"没被拼成一大段"。
  assert.ok(r.note.startsWith('很长的原话'), `摘要该留原话开头：${r.note}`);
  assert.ok(!r.note.includes('很长的原话'.repeat(8)), '摘要不该把每步原话整段拼进来');
});

test('⚠ 连续重复的同一句只回调一次（轮询不再刷屏）', async () => {
  // aiTools 生成 / 3D 人偶这类轮询会一路回同一句「还在生成（status=2）—— 等下一轮」，
  // 12 次就是 12 行，信息量为零还把整屏刷满。
  const seen: string[] = [];
  let n = 0;
  const r = await drain(
    async () => {
      n += 1;
      if (n <= 5) return { ok: true, note: '还在生成（status=2）—— 等下一轮' };
      return { ok: true, idle: true, note: '生成好了（status=3）' };
    },
    deps(),
    { label: '轮询', maxSteps: 10, onStep: (note) => seen.push(note) },
  );
  assert.equal(r.ok, true);
  // 5 次重复只留 1 条，加上最后那条结论
  assert.deepEqual(seen, ['还在生成（status=2）—— 等下一轮', '生成好了（status=3）']);
});

test('⚠ 中间隔了别的话就不算重复（状态真的变了要打出来）', async () => {
  const seen: string[] = [];
  const seq = ['A', 'A', 'B', 'A'];
  let i = 0;
  await drain(
    async () => {
      const note = seq[i] ?? 'done';
      i += 1;
      return i > seq.length ? { ok: true, idle: true, note: '完' } : { ok: true, note };
    },
    deps(),
    { label: '交错', maxSteps: 10, onStep: (note) => seen.push(note) },
  );
  assert.deepEqual(seen, ['A', 'B', 'A', '完']);
});

test('⚠ 走完的那句不带步数 —— 步数是实现细节，用户要的是"成了什么"', async () => {
  // 现场：「验证「许愿好礼等你领」：有效（19****16 验的）—— 验「…」：10 步走完 —— 1 条口令领到 1 条」
  // 「10 步走完」不告诉任何人发生了什么，只把一行拉长。
  const d = deps();
  let n = 0;
  const r = await drain(
    async () => {
      n += 1;
      return { ok: true, note: n === 1 ? '读余额：180 朵' : '1 条口令领到 1 条，进账 10 朵' };
    },
    d,
    { label: '验口令', more: () => n < 2 },
  );
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.note, /\d+ 步/, `不许报步数：${r.note}`);
  assert.doesNotMatch(r.note, /步走完/, `不许出现"步走完"：${r.note}`);
  assert.equal(r.note, '1 条口令领到 1 条，进账 10 朵', '要留最后一步的原话');
});

test('⚠ `idle` 收尾也要把 `reading` 带出来', async () => {
  // 状态机常常"走完最后一步"就 idle（门的 rooms 步就是），结论正是那一步带回来的。
  // 漏了它，调用方拿到 undefined —— 门明明说在播，却被判成"没在播"。
  let n = 0;
  const r = await drain(
    async () => {
      n += 1;
      return { ok: true, idle: true, note: '开播了', reading: { active: true, liveCount: 1 } };
    },
    deps(),
    { label: '有没有开播' },
  );
  assert.equal(r.idle, true);
  assert.deepEqual(r.reading, { active: true, liveCount: 1 }, 'idle 那支也要带 reading');
});
