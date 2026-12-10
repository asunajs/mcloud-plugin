// live 那一组路由（8 条）：/live · /live/draw/probe · /live/claim · /live/draw/step · /live/gate/step · /live/listen/step · /live/raw · /live/codes
//
// 由 mcloudRoutes 组合（见 ../index.ts）。

import { loadBaseUrl } from '../../../mcloud/session.ts';
import { EMPTY_SHELL_HINT_CHARS, clearLiveCodes, loadLiveCodes, loadLiveUrl, readLiveReading, readPoolSummary, saveLiveCodes } from '../../../mcloud/tasks/liveRoom.ts';
import { xiaohongshuProfileHeaders } from '../../../mcloud/liveKouling.ts';
import { localStamp } from '../../../mcloud/koulingPool.ts';
import { loadGateState, runLiveGate } from '../../../mcloud/tasks/liveGateTask.ts';
import { listenReadingLine, loadListenState, runLiveListen } from '../../../mcloud/tasks/liveListen.ts';
import { claimEnabled, collectCodes, loadDrawState, probeLiveRoom, runLiveDraw, setClaimEnabled } from '../../../mcloud/tasks/liveDraw.ts';
import { loadWakePlan, planTrusted } from '../../../mcloud/tasks/liveAutoTask.ts';
import { callRawText } from '../../../mcloud/client.ts';
import { readTrace } from '../../../mcloud/liveTrace.ts';
import { json, optionalAccount, readBody, reqAccount } from '../support.ts';
import type { RouteDeps, RouteEntry } from '../support.ts';
import type { AccountStore } from '../../../store/scope.ts';

/** live 组。deps 是路由依赖；base 是 /plugins/mcloud/api；verify 是「拿当前会话验一次」。 */
export function liveRoutes(deps: RouteDeps, base: string, verify: (one: AccountStore) => Promise<{ ok: boolean; note: string }>): RouteEntry[] {
  void verify;
  return [
{
      // 直播口令（只读那半）：自动抓到的读数 + **人给的口令**。
      // 界面要能看见 —— 否则"抓主页"就只是日志里的一行数。
      path: `${base}/live`,
      method: 'GET',
      handler: async (req) => {
        const pick = optionalAccount(deps, req);
        if (pick !== null && !pick.ok) return pick.response;
        const one = pick?.one ?? null;
        const nowMs = Date.parse(deps.now());
        const global = deps.store;
        // 口令/池/追踪是**共享资源**，全局键；账号读数只有选了号才给。
        const codes = loadLiveCodes(global);
        const pool = readPoolSummary(global, localStamp(nowMs), nowMs);
        if (one === null) {
          return json(200, {
            account: null,
            reading: null,
            codes,
            url: null,
            emptyShellHintChars: EMPTY_SHELL_HINT_CHARS,
            pool,
            gate: null,
            listen: null,
            auto: null,
            claim: null,
            note: '先选一个账号，才能看这个号的直播读数。',
          });
        }
        // 门读数**不缓存**：这里不给任何"上次读到的那份"。
        // 界面进页时会现问一次（`autoProbeGateOnce` → `/live/gate/step`），
        // 那一次拿到的才是"现在"。给缓存等于给一个迟早过期的结论 ——
        // 而"谁在播"是上游每刻都能现答的事实，没有存的意义。
        const gate = null;
        const listen = loadListenState(one);
        const plan = loadWakePlan(one);
        const sum = readPoolSummary(global, localStamp(nowMs), nowMs);
        return json(200, {
          account: pick?.id ?? null,
          reading: readLiveReading(one),
          codes,
          url: loadLiveUrl(one),
          emptyShellHintChars: EMPTY_SHELL_HINT_CHARS,
          pool,
          gate,
          listen: {
            reading: listen,
            line: listenReadingLine(listen),
          },
          auto: {
            nextStart: sum.nextStart ?? '',
            wakeAt: plan?.wakeAt ?? '',
            wakeInMs: plan === null ? 0 : Math.max(0, plan.wakeAtMs - nowMs),
            expr: plan?.expr ?? '',
            fromStart: plan?.fromStart ?? '',
            trusted: planTrusted(sum.scheduleAtMs, nowMs),
            line:
              plan === null
                ? sum.nextStart === undefined || sum.nextStart === ''
                  ? '没有日程 ⇒ 不排定时（门探到「下一场」才会排）'
                  : '日程太旧 ⇒ 不按它睡（等门下次探到再说）'
                : `下一次醒 ${plan.wakeAt}（= ${plan.fromStart} +1 小时）`,
          },
          note:
            '口令本身**没法自动化**（主播在弹幕/小红书发，那边无法鉴权）⇒ 要人给；' +
            '能自动的只有「抓主页 + 列出看到的口令」。',
          claim: {
            enabled: claimEnabled(one),
            codes: collectCodes(one, nowMs),
            state: loadDrawState(one),
          },
        });
      },
    },

{
      // **只读探针**：一枪 `user/info`，回答"该协议族能不能通"（不记账、不写状态）。
      // 没有它，"验请求头"得先有真口令，而口令只在直播那一小时有效。
      path: `${base}/live/draw/probe`,
      method: 'POST',
      handler: async (req) => {
        const pick = reqAccount(deps, req);
        if (!pick.ok) return pick.response;
        const one = pick.one;
        const r = await probeLiveRoom({
          store: one,
          transport: deps.transport,
          nowIso: deps.now(),
          baseUrl: loadBaseUrl(deps.store),
        });
        deps.log(`小红花探针：${r.note}`);
        return json(200, r);
      },
    },

{
      // 开关：领小红花（写）。默认关。
      path: `${base}/live/claim`,
      method: 'POST',
      handler: async (req) => {
        const body = readBody(req);
        const pick = reqAccount(deps, req, body);
        if (!pick.ok) return pick.response;
        const one = pick.one;
        if (typeof body.enabled !== 'boolean') {
          return json(400, { error: '需要 {"enabled": true|false}' });
        }
        setClaimEnabled(one, body.enabled, deps.now());
        deps.log(`领小红花：${body.enabled ? '已开启（会真往账号里写）' : '已关闭'}`);
        return json(200, { enabled: claimEnabled(one) });
      },
    },

{
      // **推进一步**（一次调用一个上游请求 —— 面板执行预算 2000ms，见 liveDraw.ts 文件头）。
      //
      // 为什么是"一步"而不是"跑完整条链"：一个从头发到尾的函数会在第 2、3 个请求处
      // 被判超时，而那时**上游的账已经记了**。界面上那个按钮是**浏览器循环调这里**
      // 直到 `done` —— 每步一次 HTTP，每次一个上游请求。
      path: `${base}/live/draw/step`,
      method: 'POST',
      handler: async (req) => {
        const pick = reqAccount(deps, req);
        if (!pick.ok) return pick.response;
        const one = pick.one;
        const out = await runLiveDraw(
          {
            store: one,
            transport: deps.transport,
            nowIso: deps.now(),
            baseUrl: loadBaseUrl(deps.store),
          },
          { force: true }, // 手动那一枪不受开关限制（开关只管 cron）
        );
        const state = loadDrawState(one);
        return json(200, {
          ok: out.ok,
          note: out.note,
          done: state?.step === 'done' || out.idle === true,
          state,
        });
      },
    },

{
      // 直播日程（门）：**推进一步**（handshake 步两发 / rooms 步两发，见 liveGateTask.ts）。
      // 与 `live/draw/step` 同一个形状：界面上的按钮是浏览器循环调这里直到 `done`。
      path: `${base}/live/gate/step`,
      method: 'POST',
      handler: async (req) => {
        const pick = reqAccount(deps, req);
        if (!pick.ok) return pick.response;
        const one = pick.one;
        const out = await runLiveGate({
          store: one,
          transport: deps.transport,
          nowIso: deps.now(),
        });
        const st = loadGateState(one);
        return json(200, {
          ok: out.ok,
          note: out.note,
          done: st?.step === 'done' || out.idle === true,
          step: st?.step ?? 'handshake',
          // 用**这一拍刚问到的**那份（`out.reading`），不读任何存下来的东西。
          reading: (out as { reading?: unknown }).reading ?? null,
          pool: readPoolSummary(deps.store, localStamp(Date.parse(deps.now())), Date.parse(deps.now())),
        });
      },
    },

{
      // 听弹幕推进一步（界面上的「听一拍」/ e2e 用）。
      // 注意：与门那个 step 口子同样的形状（`done` + `note` + `reading`），
      // 因为它们是**同一类**东西：一个按步骤推进的只读探针。
      path: `${base}/live/listen/step`,
      method: 'POST',
      handler: async (req) => {
        const pick = reqAccount(deps, req);
        if (!pick.ok) return pick.response;
        const one = pick.one;
        const st0 = loadListenState(one);
        if (deps.ws === undefined) {
          // 注意：宿主没有长连接能力时**明确说不**，而不是走到一半才发现
          // （Python / Node 适配器都是"函数存在、调用时抛"）。
          return json(503, { error: '宿主没有长连接能力（ws_*）—— 这一族只有嵌入式 JS 宿主有' });
        }
        const out = await runLiveListen({
          store: one,
          transport: deps.transport,
          host: deps.ws,
          nowIso: deps.now(),
          baseUrl: loadBaseUrl(deps.store),
          lateMs: 0,
        });
        const st = loadListenState(one);
        return json(200, {
          ok: out.ok,
          note: out.note,
          done: st?.step === 'done' || st?.step === undefined,
          step: st?.step ?? 'idle',
          reading: st,
          line: listenReadingLine(st),
          windowOpen: st0?.step === 'listen' || st0?.step === 'open',
        });
      },
    },

{
      // 调试口：原样返回小红书那个页面的 body。只读、无凭据；
      // 用户要核对“到底请求到了什么”时，不能只给字符数。
      // 注意：它**每次都现发一次请求**（不是读上次的缓存）—— 所以每点一次就是一次真实流量，
      // 没有缓存也没有节流。界面上没有入口，只能手敲 URL。
      path: `${base}/live/raw`,
      method: 'GET',
      handler: async (req) => {
        const pick = reqAccount(deps, req);
        if (!pick.ok) return pick.response;
        const url = loadLiveUrl(pick.one);
        const res = await callRawText(deps.transport, {
          url,
          method: 'GET',
          headers: xiaohongshuProfileHeaders(),
          body: undefined,
        });
        deps.log(`小红书原始页：HTTP ${res.status}，${res.chars} 字符`);
        return json(200, {
          url,
          status: res.status,
          ok: res.ok,
          chars: res.chars,
          error: res.error,
          text: res.text,
        });
      },
    },

{
      path: `${base}/live/codes`,
      method: 'POST',
      handler: async (req) => {
        const body = readBody(req);
        if (body.clear === true) {
          clearLiveCodes(deps.store, deps.now());
          deps.log('直播口令：已清空');
          return json(200, { cleared: true });
        }
        // `readBody` 对"不是 JSON 的 body"会兜成 `{session: 原文}`（让人少一步转换）
        // —— 这里顺着那个约定，贴纯文本也能存
        const raw =
          typeof body.codes === 'string'
            ? body.codes
            : typeof body.session === 'string'
              ? body.session
              : '';
        if (!raw.trim()) {
          return json(400, { error: '需要 {"codes": "<口令，一行一条>"} 或 {"clear": true}' });
        }
        const r = saveLiveCodes(deps.store, raw, deps.now());
        if (!r.ok) return json(400, { error: r.error ?? '解不出口令' });
        // 注意：口令不是账号凭据（它是**共享资源**，谁拿到都能用），所以这里如实回显
        deps.log(`直播口令：存了 ${r.codes.length} 条（${r.how}）`);
        return json(200, {
          saved: r.codes.length,
          codes: r.codes,
          how: r.how,
          stored: loadLiveCodes(deps.store),
        });
      },
    },

    {
      // **本次运行直播走到哪了**。出问题时第一眼看这里：
      // 每条一步（collect/查开播 · collect/小红书主页口令 · collect/verify · account · done），
      // 带时刻、成没成、一句话、耗时。环里永远是最近那一趟（见 mcloud/liveTrace.ts）。
      path: `${base}/live/trace`,
      method: 'GET',
      handler: async () => json(200, { at: deps.now(), entries: readTrace(deps.store) }),
    },
  ];
}
