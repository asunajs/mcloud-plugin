// 趣玩AI 的任务体：**读 → 点一件 → 做那件事 → 回读判完成**。
//
// # 三段，一次跑完（不跨趟）
//
// ```text
// list 读门户页 + 主题模块，挑**一件**可做的（做几件见 shouldKeepGoing）
// register POST page/register {moduleId,taskId} ← 抓包里官方顺序就是"先点后做"
// act 把那件事**真的做一遍**（复用算力族已有的动作层）
// verify 回读 getmodule，看那条 isComplete 有没有翻位
// ```
//
// 注意：**判据只有一条：回读翻位**。`register` 回 `{"code":0,"result":0}` 什么也不说明
// （2026-09-25 实拍：点了 003、也进了工具，8 小时里 `isComplete` 一直是 0）。
// 所以"点了"只写「已上报」，翻位了才写「做完了」，没翻就 `pending`（不是失败，也不是成功）。
//
// # 为什么只做「AI 助手」这一件
//
// 动作层（`tokenPkActions.stepAction`）现在实现了这些工具：上传照片 / 分享 / 备份 /
// 云笔记 / 外链 / **灵犀对话（aiAssistant）** / **AI 相机识图（aiCamera）** / 智能相册。
// 但只有 `aiAssistant` 这一条**不往云盘写文件**（2026-09-25 实拍：AI 助手那一趟
// 一次 `hcy/file/create` 都没有），所以先接它 —— 不产生需要收尾的垃圾。
// 其余任务（智能抠图 / AI头像 / 扫描文档 …）要各自进工具页做图，形状还没抓，
// 一律**不点也不做**，只在日志里说"要调用方自己做"。
//
// # 预算
//
// 一次运行只做**一件**：`register` 是写口，动作链要发十来发，做多了既慢又难查。
// 想做下一件就再跑一趟（调试页/「现在跑一次」都行）。

import { callRawText } from '../client.ts';
import type { Transport } from '../client.ts';
import { loadSession } from '../../store/types.ts';
import {
  jwtFresh,
  loadExchange,
  loadJwt,
  needExchange,
  runExchangeStep,
  startExchange,
  loadAuthRaw,
} from '../sessionExchange.ts';
import { accountById } from '../accounts.ts';
import { accountIdOf } from '../../store/scope.ts';
import {
  activityState,
  pageModuleRequest,
  parseEnvelope,
  canScratch,
  pageModule,
  parseModules,
  readingLine,
  journalingRequest,
  taskSpecTokenRequest,
  enterPageJournalingKeywords,
  taskClickJournalingKeywords,
  taskJournalingKeywords,
  lotteryJournalingKeywords,
  lotteryRequest,
  timedLotteryRequest,
  scratchJournalingKeywords,
  parseDraw,
  registerRequest,
  transcriptionCompletedRequest,
  shortTaskName,
  summarize,
  timedModuleRequest,
} from '../playAi.ts';
import type { PlayAiModule, PlayAiSession, PlayAiTask } from '../playAi.ts';
import {
  loadDrawDay,
  loadPlayAi,
  loadPlayAiSnapshot,
  newPlayAi,
  saveDrawDay,
  savePlayAi,
  savePlayAiSnapshot,
} from '../playAiState.ts';
import type { PlayAiState, PlayAiTarget } from '../playAiState.ts';
import { firstActionStep, stepAction } from './tokenPkActions.ts';
import { waitMs } from './base.ts';
import type { TaskDeps, TaskOutcome } from './base.ts';

/**
 * 一趟最多做几件（**真的会做这么多**， 起）。
 * 原来是 1：做完一件回读就 `idle` 收工。真号验证之后改成"做满 N 件再收工"——
 * 用户一趟只想跑一次，而该协议族有二十来件可做，一件一趟等于要手动点二十次。
 * 注意：三道边界，别只看到这一个数：
 * · 每件之间**不等**：`register → act → verify` 本身就是十来发请求，
 * 再叠一层等待只会把预算吃光（面板的执行预算是外部的，见 `drain` 文件头）；
 * · 做过的任务记在 `tried`（`(moduleId|taskId) → 时刻`）里，**同一趟不会再挑**；
 * · **没有步数上限**（R15）：一步就是一件事，内部请求在一步之内循环到底；
 *   运行时长归面板的执行预算。
 * 动作链本身失败（换票/登录/对话没成）时**立刻收工**：那种情况下再挑一件也一样做不成，
 * 继续撞只会把同一段错误刷 N 遍。
 */
/**
 * 今天攒够几次就不再做任务。
 *
 * 5 = 上游每天给的抽奖上限。判据用页面的 `todayGetLotteryCount`（今日已获得 = 剩余 + 已用），
 * **不是** `drawTimes`：后者只是"还剩几次可抽"，抽过之后会归零，用它判会把
 * "今天已经抽满 5 次"误当成"还能再攒"。
 */
export const PLAYAI_TARGET_DRAWS = 5;

/**
 * 两次抽奖之间的间隔（毫秒区间，闭区间）。
 *
 * 为什么要有：手点的时候两发之间天然隔 2~4 秒，而连抽时是 0.3~0.4 秒
 * （实拍 `lotteryTime`：手动 18:50:23.10 → 26.44 → 28.77；插件 22:05:57.871 → 58.244 → 58.616）。
 * 服务端按频率给奖这件事没有直接证据，但"人手不可能那么快"是硬事实 ——
 * 照人手的节奏发，是唯一能确定的"不自我暴露"的做法。
 * 取**随机**而不是定值：固定间隔本身也是一种机器特征。
 */
export const PLAYAI_DRAW_GAP_MS: readonly [number, number] = [2000, 4000];

/** 该等多久（区间内均匀随机）。抽出来单独一个函数，测试才好钉区间。 */
export function playAiDrawGapMs(rand: () => number = Math.random): number {
  const [lo, hi] = PLAYAI_DRAW_GAP_MS;
  return lo + Math.floor(rand() * (hi - lo + 1));
}

/**
 * 做完任务后回读几次算"这次查不到"。
 *
 * 服务端翻位是**事后异步**的：抓包里做完任务到 `isComplete` 翻位隔了 **68 秒**。
 * 所以回读一次就下结论必然错 —— 要么误判成功，要么把问题推给"下次"（而插件不保证
 * 会跑第二次）。
 *
 * 取 `PLAYAI_VERIFY_GAP_MS × PLAYAI_VERIFY_TRIES` ≈ 68 秒，正贴着抓包那个数
 * （4 × 17s）。额度用完仍未翻位时**当场**给结论（「这次查不到」），
 * 不留"下次再确认" —— 插件不保证会跑第二次。
 *
 * 节奏取 17 秒而不是 6 秒：回读本身要发请求，太密就是拿请求量换时间；
 * 而 68 秒是**实测的上界**，不是平均，等够它就不会把"其实成了"判成"没成"。
 */
export const PLAYAI_VERIFY_GAP_MS = 17_000;
export const PLAYAI_VERIFY_TRIES = 4;

/**
 * 趣玩AI 的任务 → 动作层认识的那把钥匙。
 * 注意：只登记**实拍确认过**的对应关系：
 * · `aizhushou`（AI 助手）→ `aiAssistant`：09-25 §7.9 就是用户进 AI 助手聊了一轮，
 * 68 秒后 `isComplete` 从 0 翻到 1、`todayGetLotteryCount` 0→1；
 * · `aixiangji` / `204`（AI 相机 / 扫描文档）→ `aiCamera`：**形状没抓过该协议族**
 * （它会往云盘写文件），先不接；
 * · 其余（智能抠图 / AI头像 / AI快照 / 表情包 / 老图片修复 / 画质修复 / 3D人偶 /
 * AI漫画风 / 智能消除 / AI知识库 / 云笔记）→ 没有对应动作，一律"要调用方自己做"。
 * 表里没有的 taskId 就是"插件不会做"，`actionKey` 留空。
 */
export const PLAYAI_ACTION_KEYS: Record<string, string> = {
  aizhushou: 'aiAssistant',
  // `yunbiji`（AI云笔记）的 `innerLink` 是 `mcloud://main/featureServices?linkUrl=0|2040`
  // —— 就是"打开云笔记页"。动作层里已有 `createNote`（建一条笔记的完整链：
  // 笔记鉴权 → 建 → 回读），算力族那 107 号任务走的就是它。
  // 注意：只登记**动作层真的会做**的那件：这里登记了却没有 case 的话，`firstActionStep`
  // 会拿不到入口，表现是"挑中了但一步也走不动"。
  yunbiji: 'createNote',
  // 注意：`zhishiku`（AI知识库）**登记过又被撤掉**：
  // 它的 `innerLink` 是 `mcloud://main/aiAssistantGlobal?params={jumpConfig:{tab:'aiKnowledge'}}`
  // —— 与 AI助手同一个原生页，所以试过复用 `aiAssistant`（灵犀对话）。
  // 结果：点了、也聊了，回读 `isComplete` **两次都没翻**。
  // ⇒ "同一个页面"不等于"同一件任务"：它要的是**知识库里真的建了东西**。
  // 登记了却没做成，只会把"看起来在干活"写进日志（`已上报，服务端还没认`）——
  // 那比不登记更糟：用户会以为这条路是通的。
  // 这两件的 `innerLink` 都是 `mcloud://main/aiCamera`（扫描文档也是那一台相机），
  // 与 App 任务的 585/618 是同一个工具 ⇒ 复用同一个动作（识图 → 对话）。
  // 注意：这条会**往用户云盘落一张图**：`tokenPkActions` 里已登记成"插件造的"，
  // 链尾「清理临时文件」会删掉它（见 findings F-153）。
  aixiangji: 'aiCamera',
  '204': 'aiCamera',
  // 注意：`007`（AI头像）走**另一套**：它不是"进工具里做个动作"，而是直接调
  // `ai.yun.139.com/api/image/avatar/cartoon` 把图生成出来（生成成功上游就认）。
  // 用仓库凭据复成功执行过：status=3、回读 `isComplete` 翻到 1。
  // 其余 8 件的路径已查明（`mcloud-capture/mcloud/upstream/aitools.md`），
  // 但**每件 body 形状不同**、只有头像验过，所以先只登记这一件。
  '007': 'aiToolsAvatar',
  // `003` 智能抠图：和头像**同一套 7 字段 body**，只换生成口与 `context.source`。
  // 验证：生成成功、回读翻位（那号从 6 件变 8 件）。
  '003': 'aiToolsMatting',
  // `008` 老图片修复 / `009` 画质修复：走 aiTools 的 `restore` / `qualityRestore`，
  // 注意：这两件要用 `supplierType: 8`（填 4 会回「该功能尚未开发」，像上游没做）。
  // 验证：生成成功、`status=3`、`algorithmCode` 与 taskId 一致。
  '008': 'aiToolsRestore',
  '009': 'aiToolsQuality',
  // `034` AI快照：走 `/api/image/faceswap`（**换脸**，不是生成），
  // body 是另一套形态（`personList` + `extJson.templateImg`）。
  // 验证：用内置那张人脸照样出 `status=3`、`algorithmCode=034`。
  '034': 'aiToolsSnapshot',
  // `3Drenou` 3D人偶：和 AI漫画风共用 `/edit/faceAnime`，靠 `supplierType:"7"` +
  // `style:"plastic_bubble_figure"` + `addWatermark:true` 区分。
  // 验证：生成成功、`status=3`（`algorithmCode` 回 "004" —— 上游那两件撞号）。
  '3Drenou': 'aiToolsDoll',
  // `006` 智能消除：要一张 `maskBase64`（涂抹蒙版）。插件没有触屏涂抹，
  // 内置一张同尺寸的固定蒙版（中间一块方形）。
  // 注意：该协议族的 `supplierType` 必须是 **8** —— 用 4 会一直回「Mask图不能为空」。
  '006': 'aiToolsEraser',
  // `031` AI表情包：`/api/image/emo`（**第三种 body**）。模板从广告位 `66344` 拉，
  // `templateUrl` 用模板的 **`templateSamp`**（`.mov`）—— 用 `templatePic`/`emojiUrl` 会 `status=4`。
  '031': 'aiToolsEmoji',
};

/**
 * 挑任务的偏好：**按耗时从短到长**。
 *
 * 为什么按耗时：每天只认 5 次抽奖机会（`PLAYAI_TARGET_DRAWS`），攒够就停。
 * 先做秒级的那几件，5 次往往在前四五件就齐了，慢的（拉模板 / 多轮轮询）根本轮不到 ——
 * 那正是目的：同样拿 5 次，别把时间花在 40 秒的表情包上。
 *
 * 依据（`mcloud-capture/mcloud/upstream/aitools.md` 的实测）：
 * · `aiAssistant` 状态机一次对话，零落盘；
 * · `transcription` 一发 POST，不走动作层；
 * · `createNote` 建一条笔记；
 * · `aiTools*` 一律「生成 + 1~2 次轮询」，几秒；
 * · `aiCamera` 是**五步链**（换票 → 邮箱登录 → 拿鉴权 → 识图 → 对话）＋落一张图再清，比生成重；
 * · `aiToolsSnapshot` / `aiToolsEmoji` 要先拉广告位模板，后者实测约 40 秒；
 * · `aiToolsDoll` 最慢，实测 9 次以上轮询（30 秒开外）。
 *
 * 注意：`aiCamera` 原来排第 2（"不写云盘的排前面"）。那一档已不适用 ——
 * 相机链本身就要落一张图再清，比 aiTools 的生成链更重。
 */
const ACTION_RANK: Record<string, number> = {
  aiAssistant: 0,
  transcription: 1, // 纯 POST，不走动作层
  createNote: 2,
  aiToolsAvatar: 3,
  aiToolsMatting: 4,
  aiToolsRestore: 5,
  aiToolsQuality: 6,
  aiToolsEraser: 7,
  aiCamera: 8, // 五步链 + 落一张图
  aiToolsSnapshot: 9, // 要拉模板 + 人脸
  aiToolsEmoji: 10, // 要拉模板 + 约 40 秒
  aiToolsDoll: 11, // 9 次以上轮询
};

/** 从一条 H5 页面 URL 里取 `token=`（活动页的 SSO token）。
 *  取不到就给 `undefined` —— referer 照发，只是不带 token（不编一个假值）。 */
function tokenOfUrl(url: string | undefined): string | undefined {
  if (url === undefined || url === '') return undefined;
  const m = /[?&]token=([^&]+)/.exec(url);
  if (m === null) return undefined;
  const v = m[1] ?? '';
  return v === '' ? undefined : decodeURIComponent(v);
}

/**
 * 让这个号持有一份**趣玩AI 自己的** H5 票。
 *
 * 为什么要有这一步：`tyrzLogin` 的 body 带 `marketName` + `sourceId`，服务端据此发
 * **这个活动自己的** ticket 与会话。用签到页那套换来的票去读页面没问题，
 * 但抽奖是"会发东西"的动作 —— 背后有没有按活动维度的风控没有证据，只能照实拍走。
 *
 * 换票是"一步一步"的状态机（收凭据 → 换 SSO → 取时间戳 → `tyrzLogin`），
 * 这里用小循环推完：**不能再套一层 `drain`**（本函数就在 `drain` 的步里跑）。
 * 换不成不算失败：调用方退回默认票继续读，只是抽奖那一步会被跳过。
 */
async function ensureOwnTicket(deps: TaskDeps): Promise<boolean> {
  const nowMs = Date.parse(deps.nowIso);
  if (!needExchange(deps.store, nowMs, 'play-ai')) return true;
  const st = loadExchange(deps.store, 'play-ai');
  if (st === null || st.step === 'done') {
    const started = startExchange(deps.store, loadAuthRaw(deps.store), deps.nowIso, 'play-ai');
    if (!started.ok) return false;
  }
  for (let i = 0; i < 4; i += 1) {
    const x = await runExchangeStep(deps, 'play-ai');
    if (x.done) return x.ok;
    if (!x.ok) return false;
  }
  return false;
}

/** 会话：H5 票（`jwttoken`）+ cookie + UA —— 与算力族同一张票，不另换活动站票。 */
function session(deps: TaskDeps): PlayAiSession | undefined {
  const sess = loadSession(deps.store);
  if (sess === null) return undefined;
  // 只认**这一页自己的**票（`play-ai` 配方），并且**必须还新**。
  //
  // ⚠ 这里**没有**"退回默认票"的兜底：`sign-in` 票的 referer 是 `?path=newsignin`，
  // 它的 `token` 是签到页的口令 —— 拿它冒充活动页口令，服务端按它认不出这是趣玩AI，
  // 而且那口令几分钟就过期。`取不到就换一个` 正是串号/冒充的来源，不做。
  //
  // 票过期由调用方处理：`playAiStep` 在拿到 `undefined` 时会先 `ensureOwnTicket()`
  // 当场换票（无感，只写 debug），换完重新取会话；换不到就如实报错、这一族这次不做。
  if (!jwtFresh(deps.store, Date.parse(deps.nowIso), 'play-ai')) return undefined;
  const rec = loadJwt(deps.store, 'play-ai');
  if (rec === null || rec.jwt === '') return undefined;
  // 用户域：账号级（换号不会串）。没有就不带 —— 不编一个。
  const acctId = accountIdOf(deps.store);
  const acct = acctId === null ? undefined : accountById(deps.store, acctId);
  return {
    jwt: rec.jwt,
    cookie: sess.cookie,
    userAgent: sess.userAgent,
    userDomainId: acct?.userDomainId,
    pageToken: tokenOfUrl(rec.referer),
  };
}

async function readModules(
  transport: Transport,
  s: PlayAiSession,
  base: string | undefined,
): Promise<{ ok: true; modules: PlayAiModule[] } | { ok: false; error: string }> {
  const out: PlayAiModule[] = [];
  for (const req of [pageModuleRequest(s, base), timedModuleRequest(s, base)]) {
    const res = await callRawText(transport, req);
    if (!res.ok) return { ok: false, error: `读不到模块：${res.error ?? '未知失败'}` };
    const env = parseEnvelope(res.text);
    if (!env.ok) return { ok: false, error: env.error };
    out.push(...parseModules(env.result));
  }
  return { ok: true, modules: out };
}

/**
 * 挑一件：`taskSign===0` + 没完成 + **今天没点过** + 插件**会做**（有动作钥匙）。
 * 注意：三档过滤缺一不可：
 * · `taskSign!==0`（邀请 / 录音转写）—— 点了也不会走 `register`，服务端不认；
 * · `isComplete` —— 已完成再点是白发一发；
 * · `tried` —— 今天点过就别再撞（回执零信息，重复点只是浪费）；
 * · 没有动作钥匙的 —— **不点**。点了却做不了那件事，等于把"看起来在干活"写进日志。
 */
export function pickTarget(modules: readonly PlayAiModule[], tried: Record<string, string>): PlayAiTarget | null {
  const all: PlayAiTask[] = modules.flatMap((m) => m.tasks);
  // 注意：同一件任务会**同时出现在页面模块和主题模块**里（实拍：`004` 两处都有）。
  // 规则成文是「相同任务只能获得 1 次」⇒ 只要它在**任一模块**里已完成，就整件跳过；
  // 今天在**任一模块**里点过，也别换个 moduleId 再点一次（那是白发一发，
  // 而且回读不翻位时会给用户一个莫名其妙的 pending）。
  const doneIds = new Set(all.filter((t) => t.isComplete).map((t) => t.id));
  const triedIds = new Set(Object.keys(tried).map((k) => k.split('|')[1] ?? ''));
  const cands: PlayAiTarget[] = [];
  for (const t of all) {
    if (doneIds.has(t.id)) continue;
    if (triedIds.has(t.id)) continue;
    // `taskSign=2`（AI录音转写）：有**独立完成口**（`timed/transcriptioncompleted`），
    // 不走动作层、也不需要 `PLAYAI_ACTION_KEYS` 里那条。
    // 在 cmcc-plugin 侧验证：POST 之后回读该条任务翻位。
    if (t.taskSign === 2) {
      if (!cands.some((c) => c.taskId === t.id)) {
        cands.push({
          moduleId: t.moduleId,
          taskId: t.id,
          name: shortTaskName(t.name),
          actionKey: 'transcription',
        });
      }
      continue;
    }
    if (t.taskSign !== 0) continue;
    const actionKey = PLAYAI_ACTION_KEYS[t.id] ?? '';
    if (actionKey === '') continue;
    // 同一 taskId 在多个模块里出现时只留第一条（顺序已按 ACTION_RANK 之外的偏好排）
    if (cands.some((c) => c.taskId === t.id)) continue;
    cands.push({ moduleId: t.moduleId, taskId: t.id, name: shortTaskName(t.name), actionKey });
  }
  // 偏好按 `ACTION_RANK`（不写云盘的先做）；同档按任务表原顺序，保证可预测
  cands.sort((a, b) => (ACTION_RANK[a.actionKey] ?? 9) - (ACTION_RANK[b.actionKey] ?? 9));
  return cands[0] ?? null;
}

/** 日期键（与其它族同一口径：`nowIso` 的 UTC 日）。 */
function dayKey(deps: TaskDeps): string {
  return deps.nowIso.slice(0, 10);
}

/**
 * 现在该不该抽一发。
 * 四个条件缺一不可：① 用户**显式开了**代抽（缺省关）；② 页面模块说**还有次数**
 * （`drawTimes > 0` —— 它本身已经是余额，别再减 `drawsUsed`）；
 * ③ 当天还没抽满本次运行的上限；④ 本次运行还没抽过（`drawn` 按天记）。
 */
function shouldDraw(deps: TaskDeps, modules: readonly PlayAiModule[], drawnSoFar = 0): boolean {
  // **这里不判开关**：抽奖是这个任务里的一步，不是独立功能。
  //
  // 开不开这一族由调用方判（`dailyRun` 的 `selected('playAI')`）。在这里再判一次是错的：
  // 那个判据读的是**原始 store**，而调用方传进来的是 `depsForced`（`force` 时开关维度
  // 恒为"开"，调试"只跑这一族"就是这么用的）。两边口径不一致的结果是
  // **任务跑了、抽奖被拦住** —— 攒了次数不抽，等于白做。
  //
  // ⚠ **验证状态如实记在这里**：中奖记录全部来自**之前被浏览器打开过活动页**的号 ——
  // 服务端可能记着那次访问，而"插件自己发请求能不能中"在**从未访问过活动页的号**上
  // 一次都没验过。当成可用是产品决定（先发出去让用户实测），不是验证结论。
  // 真出现"程序抽一直空、手动抽就中"，第一个要查的就是这条链有没有缺页面访问那一步。
  //
  // 注意：`PLAYAI_DRAW_GAP_MS` 的 2~4 秒间隔是**节奏**，与"开不开"无关，别混进来。
  const page = pageModule(modules);
  if (page === undefined) return false;
  if (page.drawTimes === null || page.drawTimes <= 0) return false;
  if (page.drawTimes - drawnSoFar <= 0) return false;
  return true;
}

/**
 * 该不该进「领奖段」（抽页面模块 + 刮主题模块）。
 *
 * 两条独立的线，任一成立就去：
 * · 页面模块还有余额（`shouldDraw`）；
 * · 有主题模块可刮（`canScratch` 且本趟还没刮过）。
 *
 * 分开写是因为它们**互不依赖**：主题模块的刮刮乐不看 `drawTimes`（那是页面模块的余额）。
 */
function shouldEnterAward(
  deps: TaskDeps,
  modules: readonly PlayAiModule[],
  drawnSoFar: number,
  scratched: readonly string[],
): boolean {
  if (shouldDraw(deps, modules, drawnSoFar)) return true;
  return modules.some((m) => canScratch(m) && !scratched.includes(m.moduleId));
}

/**
 * 还**需不需要**再做任务。
 *
 * 只有一个判据：**今天攒够没有**（`todayGetLotteryCount >= PLAYAI_TARGET_DRAWS`）。
 * 攒够了就停手去抽，没攒够就接着做 —— 做几件由"还差几次"和"还有没有可做的"决定，
 * **不由件数决定**（R15：不许拿"最多做几件"当循环条件）。
 *
 * 次数来自页面模块（它本身已是"今日已获得 = 剩余 + 已用"），读不到时**不拦**
 * （宁可多做一件，也不因为读不到次数就停手）。
 *
 * 为什么不用件数判：一件任务未必换来一次抽奖机会（`taskDesc` 写着「抽奖次数+1」
 * 的才是），所以只能拿回读到的次数说话。
 */
function shouldKeepGoing(modules: readonly PlayAiModule[]): boolean {
  const got = pageModule(modules)?.todayGetLotteryCount ?? null;
  if (got !== null && got >= PLAYAI_TARGET_DRAWS) return false;
  return true;
}

function save(deps: TaskDeps, st: PlayAiState): void {
  savePlayAi(deps.store, st, deps.nowIso);
}

function snapshot(deps: TaskDeps, modules: readonly PlayAiModule[], ok: boolean, error: string): string {
  const reading = summarize(modules);
  const line = ok ? readingLine(reading) : error;
  savePlayAiSnapshot(deps.store, { at: deps.nowIso, ok, line, reading: ok ? reading : null, error }, deps.nowIso);
  return line;
}

/**
 * 读失败时**保留上一份好读数**，只把错误挂上去。
 * 注意：别用 `snapshot(..., false, ...)` 覆盖：那会把"上次读到的那几件任务"一起擦掉，
 * 卡片变成只剩一句错误 —— 用户本来能照着那张单子去 App 里做，现在连单子都没了。
 */
function snapshotError(deps: TaskDeps, error: string): void {
  const prev = loadPlayAiSnapshot(deps.store);
  const keep = prev !== null && prev.ok === true && prev.reading !== null;
  savePlayAiSnapshot(
    deps.store,
    {
      at: deps.nowIso,
      ok: false,
      line: keep ? prev.line : error,
      reading: keep ? prev.reading : null,
      error,
    },
    deps.nowIso,
  );
}

/**
 * 当前任务**还在用**的那个文件（AI 相机识图落的那张图）。
 * 注意：为什么要有它：清理那一步会把"插件造的"文件全删。若相机链被打断
 * （识图完了、对话还没发），后续运行要接着用那枚 `fileId` —— 先删了就只能重来。
 * 与 `activeAppTaskFileId` / `activeExpansionFileId` 是同一类护栏。
 */
export function activePlayAiFileId(deps: TaskDeps): string | undefined {
  const st = loadPlayAi(deps.store);
  if (st === null || st.day !== dayKey(deps)) return undefined;
  if (st.phase !== 'act') return undefined;
  const attempt = st.attempt as { key?: string; step?: string; data?: Record<string, string> } | undefined;
  if (attempt === undefined) return undefined;
  if (attempt.key !== 'aiCamera') return undefined;
  // 只有"已经识图完、还没对话"那一段才需要留着那张图
  if (attempt.step !== 'ai-camera-chat') return undefined;
  return attempt.data?.['fileId'];
}

/** 推进一步。**一次调用最多一发上游请求**（动作链自己也是这个粒度）。 */
export async function playAiStep(deps: TaskDeps): Promise<TaskOutcome> {
  const day = deps.nowIso.slice(0, 10);
  const prev = loadPlayAi(deps.store);
  // 注意：同一天**第二趟**：上一趟已经 `done` ⇒ 必须重开一轮。
  // 不重开的话 `phase === 'done'` 会一直落到 `default:` 分支，该协议族当天就再也不干活了
  // —— 那正好违反"用户设几趟就跑几趟、每一趟都是独立的"这条口径。
  // 重开时把 `tried`（今天点过的）带过来：点过的不再点。
  const st =
    prev === null || prev.day !== day
      ? newPlayAi(day, deps.nowIso)
      : prev.phase === 'done'
        ? { ...newPlayAi(day, deps.nowIso), tried: prev.tried }
        : prev;

  // 取会话。票过期/没有时**当场换一次**再取 —— 这是 R4 的"到期主动更换"，
  // 不是"取不到就换一个账号/换一张别页的票"。
  // 换票本身要发几发请求，所以只在真的没票时做，不会每拍都换。
  let s = session(deps);
  if (s === undefined) {
    await ensureOwnTicket(deps);
    s = session(deps);
  }
  if (s === undefined) {
    const error = '趣玩AI 的票换不到（凭据失效或被拒绝）—— 这一族这次没做';
    snapshotError(deps, error);
    return { ok: false, note: error };
  }

  switch (st.phase) {
    // ① 读一遍，挑一件
    case 'list': {
      // 进活动页那批埋点的**前半**（`pv` + `cookie_login`）：每趟第一条时补一次。
      // 服务端拿它们拼"这个号今天来过这个活动"的到访记录；只发抽奖那两条时，
      // 抽奖回 `isWin:0` 而**不报错**（实拍反证见 `enterPageJournalingKeywords`）。
      if ((st.doneCount ?? 0) === 0 && st.target === undefined && st.entered !== true) {
        // 只有 `pv` 和 `cookie_login` 在这一批：实拍里 `pv` 在**登录之前**，
        // `cookie_login` 紧跟登录成功；剩下那三条 `cookie*` 要等读完模块。
        // 两批都从同一个清单里取，但要**按名字切**，不能整份发两遍。
        for (const kw of ['National_playAI_pv', 'National_playAI_cookie_login']) {
          await callRawText(deps.transport, journalingRequest(s, kw, deps.baseUrl));
        }
        st.entered = true;
        save(deps, st);
      }
      const got = await readModules(deps.transport, s, deps.baseUrl);
      if (!got.ok) {
        const line = `读不到趣玩AI：${got.error}`;
        snapshotError(deps, got.error);
        st.phase = 'done';
        save(deps, st);
        return { ok: false, note: line };
      }
      const line = snapshot(deps, got.modules, true, '');
      st.modules = got.modules;

      // `cookie` 三条在**读完模块之后**（实拍顺序：pv → getmodule → cookie×3）。
      // 名字是 `cookie` 不是 `client` —— `_client` 那一族事件名不存在。
      if (st.clientSent !== true) {
        for (const kw of ['National_playAI_cookie', 'National_playAI_cookie_notApp', 'National_playAI_cookie_isOts']) {
          await callRawText(deps.transport, journalingRequest(s, kw, deps.baseUrl));
        }
        st.clientSent = true;
        save(deps, st);
      }
      // 活动结束了就**到此为止**：不再点、不再抽、不再每天刷一遍"0 件任务"。
      // （判据只用插件本来就读到的模块，不多发请求。）
      const live = activityState(got.modules, Date.parse(deps.nowIso));
      if (!live.live) {
        st.phase = 'done';
        st.lines = [live.why];
        save(deps, st);
        // 注意：快照也要说清"结束了"：卡上显示的是 `line`，只存读数的话
        // 用户看到的还是「4 个模块 · 24 件任务 …」，像一切正常。
        savePlayAiSnapshot(
          deps.store,
          {
            at: deps.nowIso,
            ok: true,
            line: `${live.why} —— ${line}`,
            reading: summarize(got.modules),
            error: '',
          },
          deps.nowIso,
        );
        return { ok: true, idle: true, note: `${live.why} —— 这一族不再往下做（${line}）` };
      }
      // 本次运行做满了就收工（`verify` 那边已经判过一次，这里再判一道 —— 因为
      // `list` 也可能是本次运行的第一拍：上一趟 `done` 之后重开、而 `doneCount` 没清）。
      if (!shouldKeepGoing(got.modules)) {
        const why = `今天已经攒够 ${PLAYAI_TARGET_DRAWS} 次了，不再做任务`;
        // 注意：**"不做任务"不等于"不抽"**。攒够次数正是为了抽 —— 这里要是直接 `done`，
        // 次数就永远躺在账上（实跑现场：日志说"已经攒够 5 次了"，然后一趟结束，一发没抽）。
        if (shouldEnterAward(deps, got.modules, st.drawnThisRun ?? 0, st.scratchedThisRun ?? [])) {
          st.phase = 'draw';
          save(deps, st);
          return { ok: true, note: `${why}，去抽 —— ${line}` };
        }
        st.phase = 'done';
        save(deps, st);
        return { ok: true, idle: true, note: `${why} —— ${line}` };
      }
      const target = pickTarget(got.modules, st.tried ?? {});
      if (target === null) {
        // 没有会做的任务 ⇒ 直接看能不能抽（次数是之前攒下的）
        // 注意：**追加**不是覆盖：一趟会连做几件，覆盖的话前面几件的成绩全没了
        // （验证故障现场：做完「AI助手」之后下一件点不动，账上只剩"没有插件会做的"）。
        st.lines = [...(st.lines ?? []), `没有我会做的可做任务（${line}）`];
        if (shouldEnterAward(deps, got.modules, st.drawnThisRun ?? 0, st.scratchedThisRun ?? [])) {
          st.phase = 'draw';
          save(deps, st);
          return { ok: true, note: `没有要做的任务（${line}）` };
        }
        st.phase = 'done';
        save(deps, st);
        return { ok: true, idle: true, note: `没有我会做的可做任务 —— ${line}` };
      }
      st.target = target;
      st.phase = 'register';
      save(deps, st);
      return { ok: true, note: `准备做「${target.name}」（${line}）` };
    }

    // ② 点它（写）
    case 'register': {
      const t = st.target;
      if (t === undefined) {
        st.phase = 'done';
        save(deps, st);
        return { ok: true, idle: true, note: '没有挑中的任务' };
      }
      // 点任务那**四条**，顺序照实拍：
      //   `click_task_btn` / `click_task_btn_notApp`        ← 点了底部任务区
      //   `click_bottomtask_<id>` / `..._notApp`            ← 点的是**哪一件**
      // 注意后两条才是"这个号做了哪件任务"的凭据：只发前两条时，
      // 服务端只知道"有人点了任务按钮"，不知道点的是哪件。
      for (const kw of taskClickJournalingKeywords()) {
        await callRawText(deps.transport, journalingRequest(s, kw, deps.baseUrl));
      }
      for (const kw of taskJournalingKeywords(String(t.taskId))) {
        await callRawText(deps.transport, journalingRequest(s, kw, deps.baseUrl));
      }
      // `taskSign=2`（AI录音转写）不是「先点后做」，而是**一发完成口**。
      // 所以这里分流：直接 POST `timed/transcriptioncompleted`，然后进 verify 回读。
      const isTranscription = t.actionKey === 'transcription';
      const res = await callRawText(
        deps.transport,
        isTranscription
          ? transcriptionCompletedRequest(s, t.moduleId, t.taskId, deps.baseUrl)
          : registerRequest(s, t.moduleId, t.taskId, deps.baseUrl),
      );
      // 注意：点过就记下（**不论成败**）：成败都不该在当天再点一次
      st.tried = { ...(st.tried ?? {}), [`${t.moduleId}|${t.taskId}`]: deps.nowIso };
      if (!res.ok) {
        st.phase = 'done';
        save(deps, st);
        return { ok: false, note: `「${t.name}」上报没成：${res.error ?? '未知失败'}` };
      }
      const env = parseEnvelope(res.text);
      if (!env.ok) {
        st.phase = 'done';
        save(deps, st);
        return { ok: false, note: `「${t.name}」登记：${env.error}` };
      }
      // 转写已经「做完」了（那一发就是完成口）⇒ 直接回读判据，不进动作层
      if (isTranscription) {
        st.phase = 'verify';
        // 注意：这里**不给** `actOk`（保持 undefined ⇒ 会等一次）：
        // 转写是"提交完成口、服务端事后翻位"，跟动作链那种"动作没成就不用等"不是一回事。
        // 验证：转写提交后回读确实要等一下才翻（抓包里页面版隔了几十秒）。
        save(deps, st);
        return { ok: true, note: `「${t.name}」完成口已提交` };
      }
      // 上报成功之后，照实拍换一枚**工具站**的票再去做。
      // 浏览器在这一步之后就是拿这枚票打开 `yun.139.com/aiTools/…` 真正干活的；
      // 少了它，服务端记着"点了任务"，工具那边却没票可用。
      // 失败不拦：动作层自己会换票（`tokenPkActions` 那条链），这里只是把
      // 页面本来会发的那一发补上，多一发只读请求没有副作用。
      await callRawText(deps.transport, taskSpecTokenRequest(s, deps.baseUrl));

      // 动作钥匙在挑的时候就定下了；没有钥匙的不会被挑中
      st.phase = 'act';
      // 注意：入口步骤**问动作层**，别硬编 `'ai-mail-sso'`：动作层哪天换入口，
      // 硬编的那一份会静默走错分支（`stepAction` 会一路落到默认 done）。
      // 注意：`PkAttempt.taskId` 是 **number**（算力族那边就是数字），而趣玩AI 的 taskId 是
      // **字符串**（`'007'` / `'aixiangji'` / `'3Drenou'`）⇒ 那边传 0，真正的那个放进 `data`，
      // 动作层要用就从 `data.aiTask` 取（`aiTools` 那条要拿它和 `algorithmCode` 对拍）。
      st.attempt = {
        taskId: 0,
        name: t.name,
        key: t.actionKey,
        step: firstActionStep(t.actionKey),
        data: { aiTask: String(t.taskId) },
      };
      save(deps, st);
      return { ok: true, note: `「${t.name}」已登记` };
    }

    // ③ 真的做一遍（复用算力族的动作层）
    case 'act': {
      const t = st.target;
      if (t === undefined || st.attempt === undefined) {
        st.phase = 'verify';
        save(deps, st);
        return { ok: true, note: '没有要做的动作 —— 直接回读' };
      }
      // 动作层要的那份会话形状（与算力族同一个 `PkSession`）
      const attempt = st.attempt as Parameters<typeof stepAction>[2];
      const pk = { jwt: s.jwt, cookie: s.cookie, userAgent: s.userAgent };
      // 动作链在**这一步里**跑完，不再一拍走一小步。
      //
      // 为什么：`drain` 的 `maxSteps` 是**保险丝**，不是进度条。让每个内部小步
      // （换 SSO → 登录邮箱 → 拿鉴权 → 对话、生成后轮询 12 次）各占一拍，
      // 一件任务就能吃掉十几步 —— 几件下来步数见底，**抽奖那一段永远走不到**
      // （故障现场：4 件做完了，一发没抽）。
      //
      // 内部小步的进度不丢：`attempt.step` 一直记着走到哪；失败时 `r.note` 带出原因。
      // 循环到 `finished` 为止 —— 那是动作层自己的终态（成功或失败），
      // 不另设步数上限（R15）。真转不停，面板的执行预算会掐掉这一趟。
      let r = await stepAction(deps, pk, attempt);
      while (!r.finished) {
        r = await stepAction(deps, pk, attempt);
      }
      st.attempt = attempt;
      st.attempt = undefined;
      st.actOk = r.ok;
      st.phase = 'verify';
      // 动作没做成也**照样回读**：那一件事可能本来就算完成（或者上一趟已经做完了），
      // 判据只有回读。失败那一句进 `lines`（运行记录里看得到），不吞掉。
      if (!r.ok) st.lines = [...(st.lines ?? []), `做「${t.name}」那一步没成：${r.note}`];
      save(deps, st);
      // 只报动作本身的结果。**不挂"回读看服务端认不认"** —— 那是把结论推给下一步，
      // 而 `verify` 就在下一拍、当场就给结论（成功 / 没成 / 这次查不到）。
      return { ok: true, note: r.note };
    }

    // ④ 回读：**唯一**的完成判据
    case 'verify': {
      const t = st.target;
      // 做完任务**回到活动页**那一轮埋点（实拍 `14:02:18`，紧接在工具页返回之后）：
      // `pv` + `cookie` 三条。浏览器是从工具页跳回来的，跳回来第一件事就是这个；
      // 少了它，服务端看到的是"点了任务、但从没回来过"。
      // 只在**动作链真的走完**（`st.actOk !== undefined`）时补，避免每拍回读都发一遍。
      if (st.actOk !== undefined && st.backLogged !== true) {
        // 实拍（`14:02:18`）只有 `pv` + `cookie` 三条 —— **没有** `cookie_login`：
        // 那是登录成功才有的，回活动页时不会再登录一次。
        for (const kw of [
          'National_playAI_pv',
          'National_playAI_cookie',
          'National_playAI_cookie_notApp',
          'National_playAI_cookie_isOts',
        ]) {
          await callRawText(deps.transport, journalingRequest(s, kw, deps.baseUrl));
        }
        st.backLogged = true;
        save(deps, st);
      }
      let got = await readModules(deps.transport, s, deps.baseUrl);
      if (!got.ok) {
        st.phase = 'done';
        save(deps, st);
        return { ok: false, note: `回读没成：${got.error}` };
      }
      // 没翻位就在**这一步里**等+重读，直到翻位或额度用完（同动作链的理由：
      // 一拍一小步会把 `maxSteps` 吃光，抽奖那段就走不到了）。
      //
      // 服务端翻位是事后异步的 —— 抓包里隔 68 秒；`PLAYAI_VERIFY_GAP_MS ×
      // PLAYAI_VERIFY_TRIES` ≈ 68 秒正是照它定的。
      {
        const target = st.target;
        const flipped = (mods: readonly PlayAiModule[]): boolean =>
          mods
            .flatMap((m) => m.tasks)
            .find((x) => x.id === target?.taskId && x.moduleId === target?.moduleId)?.isComplete === true;
        if (!flipped(got.modules) && st.actOk !== false) {
          for (let i = 0; i < PLAYAI_VERIFY_TRIES; i += 1) {
            await waitMs(deps, PLAYAI_VERIFY_GAP_MS);
            const again = await readModules(deps.transport, s, deps.baseUrl);
            if (!again.ok) break;
            got = again;
            if (flipped(again.modules)) break;
          }
        }
      }
      const line = snapshot(deps, got.modules, true, '');
      st.modules = got.modules;
      // 注意：**先别**把 `phase` 写成 `done`：下面"再读一次"那条路要停在 `verify`。
      // 写成 done 的后果验证过：下一拍会被当成"上一趟已走完 ⇒ 重开一轮"，
      // 于是它回去重新 `list`、报「没有插件会做的可做任务」，pending 那句永远出不来。
      const now = got.modules.flatMap((m) => m.tasks).find((x) => x.id === t?.taskId && x.moduleId === t?.moduleId);
      if (t === undefined) {
        st.phase = 'done';
        st.lines = [];
        save(deps, st);
        return { ok: true, idle: true, note: line };
      }
      if (now?.isComplete === true) {
        // 做成了 ⇒ 记一笔，然后看"本次运行还做不做下一件"。
        //
        // 只记**一处**：`doneNames` 是末尾那条汇总（「做完了 3 件：A、B、C」）的原料。
        // 之前这里连着 push 了两次（一行写 `lines`、一行写 `doneNames`，改日志时只换了
        // 前者没删后者），于是每件都被记两遍、汇总里出现「老图片修复、老图片修复」。
        const doneCount = (st.doneCount ?? 0) + 1;
        st.doneCount = doneCount;
        // 注意：**追加**不是覆盖：一趟会连做几件，覆盖的话前面几件的成绩就没了。
        st.doneNames = [...(st.doneNames ?? []), t.name];
        // 次数应该 +1 ⇒ 抽奖排在"本次运行做完所有能做之后"，别每件后面插一发
        // 还差次数、且**还有活可干** ⇒ 接着做；否则去抽（做无可做也是停手条件）
        const more = shouldKeepGoing(got.modules) && pickTarget(got.modules, st.tried ?? {}) !== null;
        if (more) {
          // 注意：回 `list` 继续挑下一件，**不返回 `idle`** —— `idle` 是 `drain` 的出口，
          // 一返回本次运行就收工了（那就又变成"一件一趟"）。
          st.phase = 'list';
          st.target = undefined;
          st.verifyTries = 0;
          st.actOk = undefined;
          st.attempt = undefined;
          save(deps, st);
          const gotNow = pageModule(got.modules)?.todayGetLotteryCount ?? null;
          const prog = gotNow !== null ? `今天 ${gotNow}/${PLAYAI_TARGET_DRAWS} 次` : `${doneCount} 件`;
          return { ok: true, note: `「${t.name}」做完了（${prog}）` };
        }
        if (shouldEnterAward(deps, got.modules, st.drawnThisRun ?? 0, st.scratchedThisRun ?? [])) {
          st.phase = 'draw';
          save(deps, st);
          return { ok: true, note: `「${t.name}」做完了` };
        }
        st.phase = 'done';
        save(deps, st);
        return { ok: true, idle: true, note: `「${t.name}」做完了 —— ${line}` };
      }
      // 等到额度用完仍未翻位：**当场结论**。这不是失败（插件该做的都做了），
      // 也不是成功（服务端没认），而是"这次查不到"。
      st.pendingNames = [...(st.pendingNames ?? []), t.name];
      // 注意：**这一件没翻位，不代表别的也做不成** —— 接着挑下一件（真号故障现场：
      // 挑中「扫描文档」回读没翻位，整趟就收工了，而后面「AI云笔记」「AI录音转写」
      // 本来都做得成）。`tried` 已经记下这件，不会重复点它。
      // 挑不到下一件时才收工。
      const next = pickTarget(got.modules, st.tried ?? {});
      if (shouldKeepGoing(got.modules) && next !== null) {
        st.phase = 'list';
        st.target = undefined;
        st.verifyTries = 0;
        st.actOk = undefined;
        st.attempt = undefined;
        save(deps, st);
        return { ok: true, pending: true, note: `「${t.name}」做了，等了 68 秒仍未确认完成` };
      }
      // 没有下一件了：要是前面做成过、次数也在，抽奖照样给机会
      if (
        (st.doneCount ?? 0) > 0 &&
        shouldEnterAward(deps, got.modules, st.drawnThisRun ?? 0, st.scratchedThisRun ?? [])
      ) {
        st.phase = 'draw';
        save(deps, st);
        return { ok: true, pending: true, note: `「${t.name}」做了，等了 68 秒仍未确认完成` };
      }
      st.phase = 'done';
      save(deps, st);
      return { ok: true, pending: true, idle: true, note: `「${t.name}」做了，等了 68 秒仍未确认完成 —— 这次查不到 —— ${line}` };
    }

    // ⑤ 抽一发（**写**：花次数）。只在"开了代抽 + 今天还有次数"时才走到这里
    case 'draw': {
      const page = pageModule(st.modules);
      // 主题模块的刮刮乐先做（每模块一次，判据照页面 JS，见 `canScratch`）。
      // 它与页面模块的抽奖是**两条独立的线**：一个按余额抽，一个一次性刮。
      const scratchable = (st.modules ?? []).filter(
        (m) => canScratch(m) && !(st.scratchedThisRun ?? []).includes(m.moduleId),
      );
      if (page === undefined && scratchable.length === 0) {
        st.phase = 'done';
        save(deps, st);
        return { ok: true, idle: true, note: '没有可领的（页面模块没次数，主题模块也都刮过了）' };
      }
      // 抽奖是"会发东西"的动作，必须用**这一页自己的**票与会话。
      // 换票失败就不抽：拿别的页面的票去抽，拿到的可能是空奖而不是报错 ——
      // 那种失败看不见，比抽不成更糟。
      if (!(await ensureOwnTicket(deps))) {
        st.phase = 'done';
        save(deps, st);
        return {
          ok: true,
          idle: true,
          note: '换不到趣玩AI 自己的票，这次不抽（不拿别的页面的票去试）',
        };
      }
      // ⚠ 换完票**必须重取会话**。
      //
      // `s` 是本步开头取的（`const s = session(deps)`），那时手里还是旧票；
      // `ensureOwnTicket` 刚把新票写进 store，但 `s.jwt` 不会自己变。
      // 不重取的话，抽奖带的是**旧票** —— 服务端回 `90001 未登录`，
      // 而日志上看起来"票换成功了"，两头都对不上。
      const sNow = session(deps);
      if (sNow === undefined) {
        st.phase = 'done';
        save(deps, st);
        return { ok: true, idle: true, note: '换完票却取不到会话 —— 这次不抽' };
      }
      s.jwt = sNow.jwt;
      s.pageToken = sNow.pageToken;
      s.userDomainId = sNow.userDomainId;
      // ⓪ 主题模块的刮刮乐（每模块一次）。**埋点先发**：实拍那两发
      //    `National_playAI_click_scratch` / `_notApp` 与 `timed/lottery` 只隔 3 毫秒。
      const sm = scratchable[0];
      if (sm !== undefined) {
        for (const kw of scratchJournalingKeywords()) {
          await callRawText(deps.transport, journalingRequest(s, kw, deps.baseUrl));
        }
        const res = await callRawText(deps.transport, timedLotteryRequest(s, sm.moduleId, deps.baseUrl));
        st.scratchedThisRun = [...(st.scratchedThisRun ?? []), sm.moduleId];
        const who = sm.subtitle !== '' ? sm.subtitle : sm.moduleId;
        if (!res.ok) {
          st.phase = 'done';
          save(deps, st);
          return { ok: false, note: `刮「${who}」没发出去：${res.error ?? '未知失败'}` };
        }
        const env = parseEnvelope(res.text);
        if (!env.ok) {
          st.phase = 'done';
          save(deps, st);
          // 「已经刮过了」也是**正常终态**：我们读到的 `drawTime` 可能比真实值旧
          // （另一台设备刚刮过）。那不是出错，是"没有了"。
          if (/已刮|已经刮|重复|已抽|次数用完/.test(env.error)) {
            return { ok: true, idle: true, note: `「${who}」已经刮过了` };
          }
          return { ok: false, note: `刮「${who}」：${env.error}` };
        }
        const d = parseDraw(env.result);
        // 重读模块：让 `drawTime` 反映出来（也决定还有没有下一个可刮的）
        const again = await readModules(deps.transport, s, deps.baseUrl);
        if (again.ok) st.modules = again.modules;
        // 刮到的结果进 `lines`：它和"做完了 N 件"一样是**本趟的成绩**，
        // 必须出现在汇总里，否则用户只看到后面那句（还可能是"没成"）。
        // 奖品进 `lines`（info —— 那是**本趟的成绩**，用户要看"拿到了什么"）；
        // `note` 只留过程句（debug）。两处都写同一句就是重复印两遍。
        const got =
          d.win === true
            ? `刮「${who}」中了：${d.prizeName || '（没给名字）'}`
            : d.win === false
              ? `刮「${who}」没中`
              : `刮「${who}」的回执没有 isWin —— 判不出中没中`;
        if (d.win === true || d.win === false) st.lines = [...(st.lines ?? []), got];
        save(deps, st);
        return { ok: true, note: `刮了「${who}」` };
      }

      // 没得刮了 ⇒ 看页面模块还有没有次数；没有就收工。
      // 不判这一道的话，刮完会接着拿 0 余额去撞 `page/lottery`，
      // 服务端回「抽奖次数用完啦」，整趟被染成失败 —— 而这一趟其实是成的。
      if (!shouldDraw(deps, st.modules, st.drawnThisRun ?? 0)) {
        st.phase = 'done';
        save(deps, st);
        return { ok: true, idle: true, note: '没有可领的了' };
      }

      // ① 埋点先发 —— 「记得埋点也调用一下，无所谓有没有作用，防患于未然」。
      // 注意：失败一律吞掉：埋点不该让抽奖停下来（直播族的注释里也写着"少发可能被静默拒"，
      // 但那是推测；宁可多发一条，不能因为埋点挂了就抽不成）。
      // 第一发与后续用不同事件名（实拍：`lottery_task` vs `continueLottery`）
      // 埋点照发，但**不接它的 `set-cookie`**。
      //
      // 实拍：埋点响应确实会 `set-cookie: JSESSIONID=…`，而且每一发都换一条新的；
      // 但**浏览器没采纳** —— 紧接着的抽奖用的仍是埋点之前那条会话
      // （262 收到 `9403DF…`，263 抽奖带的却是 `9F6973…`）。
      // 所以"收下新会话"是把好会话换成一条没经过登录的匿名会话，抽奖会静默不中。
      for (const kw of lotteryJournalingKeywords((st.drawnThisRun ?? 0) + 1)) {
        await callRawText(deps.transport, journalingRequest(s, kw, deps.baseUrl));
      }
      if (page === undefined) {
        // 只剩主题模块、没有页面模块：刮完就收工
        st.phase = 'done';
        save(deps, st);
        return { ok: true, idle: true, note: '主题模块刮完了（页面模块没有次数）' };
      }
      const res = await callRawText(deps.transport, lotteryRequest(s, page.moduleId, deps.baseUrl));
      const day = loadDrawDay(deps.store, dayKey(deps));
      if (!res.ok) {
        st.phase = 'done';
        save(deps, st);
        return { ok: false, note: `抽奖没发出去：${res.error ?? '未知失败'}` };
      }
      const env = parseEnvelope(res.text);
      if (!env.ok) {
        st.phase = 'done';
        save(deps, st);
        // 「次数用完啦」是**正常终态**，不是失败。
        //
        // 余额由服务端说了算：我们读到的 `drawTimes` 可能比真实值大一点（另一台设备刚抽过、
        // 或者上一发刚把最后一发花掉）。这时候服务端回的就是这句 —— 那是"没有了"，
        // 不是"出错了"。把它标成 `[fail]` 会让整趟染红，用户以为插件坏了，
        // 而实际结果是"该领的都领完了"。
        //
        // 与许愿码「攒码截止时间已过」同口径：上游明说时间/次数过去了，当场给正常结论。
        if (/次数用完|次数已用完|用完啦|次数不足|没有抽奖次数/.test(env.error)) {
          return { ok: true, idle: true, note: '抽奖次数用完了' };
        }
        return { ok: false, note: `抽奖被拒：${env.error}` };
      }
      const d = parseDraw(env.result);
      // 账要记：抽了就是抽了（**不论中没中**，次数已经花掉）
      saveDrawDay(deps.store, { day: day.day, drawn: day.drawn + 1, wins: day.wins + (d.win === true ? 1 : 0) }, deps.nowIso);
      const drawn = (st.drawnThisRun ?? 0) + 1;
      st.drawnThisRun = drawn;
      // ② 「获取到次数就抽」⇒ 还有剩余次数就**接着抽**，别一趟只抽一发。
      // `page.drawTimes` 是**读模块时**的余额，抽了 `drawn` 次后剩这么多：
      const left = (page.drawTimes ?? 0) - drawn;
      const what = d.win === true ? `中了「${d.prizeName || '没给名字'}」` : d.win === false ? '没中' : '判不出中没中';
      // 逐次**只走 `note`**（→ `onStep` → debug）：那是过程，不是结论。
      // 不进 `lines` —— 进了就会与末尾那条结论重复（同一件事被印两遍）。
      if (left > 0) {
        // 照人手节奏：2~4 秒随机。放在**返回之前**等 —— 状态机下一拍进来才发下一发，
        // 所以等在这里等于"两发之间隔这么久"。
        const gap = playAiDrawGapMs();
        await waitMs(deps, gap);
        st.phase = 'draw';
        save(deps, st);
        return { ok: true, note: `抽了第 ${drawn} 次（${what}）—— 还剩 ${left} 次，${Math.round(gap / 1000)} 秒后接着抽` };
      }
      // 本次运行**只出一条结论**（info）。三种结局：
      //   中奖 ⇒ `抽中了：<奖品名>`（几发几次由 note 里的过程说，不在这里重复）
      //   全没中 ⇒ `抽了一次，没中` / `抽了 N 发，都没中`
      //   判不出 ⇒ 单独一句，去活动页看
      // 不再另写"抽了第 N 次"和"抽奖 N 发中 M 个"—— 那两句与结论重复，
      // 同一件事印三遍比只印一遍糟。
      st.phase = 'done';
      if (d.win === null) {
        // 判不出来 ⇒ 既不写"中了"也不写"没中"
        st.lines = [...(st.lines ?? []), '抽了一次，但回执里没有 isWin —— 中了没中判不出来，去活动页看一眼'];
        save(deps, st);
        return { ok: true, idle: true, note: '抽了一次，但回执判不出中没中' };
      }
      save(deps, st);
      if (d.win === true) return { ok: true, idle: true, note: `抽中了：${d.prizeName || '（没给名字）'}` };
      // 没中：说清抽了几发（`drawn` 是本趟的次数），别让用户以为只抽了一次。
      return {
        ok: true,
        idle: true,
        note: drawn > 1 ? `抽了 ${drawn} 发，都没中` : '抽了一次，没中',
      };
    }

    default: {
      const line = summarize(st.modules).modules.length > 0 ? readingLine(summarize(st.modules)) : '这次已经走完';
      return { ok: true, idle: true, note: line };
    }
  }
}
