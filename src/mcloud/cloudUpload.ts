// 网盘上传链的第一枪与凭据判据。施工图见 `docs/upload-chain.md`。
//
// # 三枪（mcloud 权威口径）
//
// ```text
// ① POST {PERSONAL_KD}/hcy/file/create 声明"插件要传一个文件" → fileId / uploadId / uploadUrl
// ② PUT <uploadUrl> 发**原始字节**（预签名直传，**另一台主机**）
// ③ POST {PERSONAL_KD}/hcy/file/complete 告诉上游这段传完了
// ```
//
// 相册自动备份支还有 ④ createSnapshot / ⑤ 再 PUT（`ot=system`，op 0/0）/ ⑥ completeSnapshot。
// 注意：② 与 ⑤ 是**同一口 URL 的两种形态**，参数不同，别混。
//
// # 本文件管什么
//
// 只放**纯构造与解析**（URL 与体的字节形状），以及那条**凭据判据**。
// 编排（状态机）在 `tasks/upload.ts` —— 面板一次调用只发一个请求，所以该链路必须可恢复。
//
// 注意：凭据**不在这里设**：由传输层按目标主机决定（见 `sendsAuthorizationTo`）。

import { sha256Hex } from '../crypto/index.ts';
import { utf8 } from '../crypto/bytes.ts';
import type { BuiltRequest } from './h5.ts';
import { parseAuthorization } from './authRefresh.ts';

/** 控制面主机（**是** `yun.139.com` 的子域 ⇒ 按判据**要**带凭据）。 */
export const PERSONAL_KD = 'https://personal-kd-njs.yun.139.com';
export const FILE_CREATE_PATH = '/hcy/file/create';
export const FILE_COMPLETE_PATH = '/hcy/file/complete';
export const BACKUP_CREATE_SNAPSHOT_PATH = '/hcy/backup/createSnapshot';
export const BACKUP_COMPLETE_SNAPSHOT_PATH = '/hcy/backup/completeSnapshot';

/**
 * 注意：逐字照抄，**别"统一"**：`oct-stream` 少一个 `et`，而且同一支里
 * `octet-stream` 也存在（抓包按 profile 分）。两个都是真值。
 */
export const CREATE_CONTENT_TYPE = 'application/oct-stream';
export const CREATE_CONTENT_TYPE_OCTET = 'application/octet-stream';
export const PUT_CONTENT_TYPE = 'application/octet-stream';

/**
 * 按扩展名给内容类型。**只认图片**（jpg/jpeg/png）——
 * # 为什么必须给图片单独定
 * 真跑：算力大作战「上传照片存云盘」的 PUT 回 **403**，
 * 而同一次 run 里 `.bin`（PC 上传/分享文件）的 PUT 都是 **200**。
 * 差别只在文件扩展名与内容类型：预签名地址是按 create 里声明的 `contentType`
 * 签的，而图片那一支（参照实现 `activity_actions.go` 的 `uploadPhotoFile`/
 * `performAlbumBackup`）create 与 PUT 都发 `image/jpeg`。
 * `.bin` / `.zip` / `.pdf` 保持缺省不变（那几支有真跑 200 的样本）。
 */
export function contentTypeOfName(name: string): string | undefined {
  const n = name.toLowerCase();
  if (n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'image/jpeg';
  if (n.endsWith('.png')) return 'image/png';
  return undefined;
}

/** PUT 那一枪的 origin/referer 是**云盘域**，不是 `m.mcloud.139.com`。 */
export const PUT_ORIGIN = 'https://yun.139.com';
export const PUT_REFERER = 'https://yun.139.com/';
/** 头名 `upload-complete`，值是**带问号**的 `?1`。 */
export const PUT_UPLOAD_COMPLETE = '?1';
export const PUT_UPLOAD_DRAFT_INTEROP_VERSION = '6';

export const HASH_ALGORITHM = 'SHA256';
export const FILE_TYPE_FILE = 'file';
export const FILE_TYPE_FOLDER = 'folder';

/** 渠道。mcloud 是**枚举** ⇒ 没有"未识别走 web 兜底"那种分支（仓库同样没有）。 */
export const CHANNEL_ANDROID = '10000023';
export const CHANNEL_PC = '10200153';

/** 四个改名模式（**不是**"要不要覆盖"两个）。 */
export const RENAME_AUTO = 'auto_rename';
export const RENAME_FORCE = 'force_rename';
export const RENAME_REFUSE_DUPLICATE_CONTENT = 'refuse_duplicate_content';
export const RENAME_REFUSE = 'refuse';

/**
 * 数据面 PUT 的 `x-yun-op-type` / `x-yun-sub-op-type`。
 * 注意：基础支是 `2 / 200`，备份支是 `0 / 0` —— 两套值，不是一套。
 */
export const OP_TYPE_UPLOAD = '2';
export const SUB_OP_TYPE_UPLOAD = '200';
export const OP_TYPE_BACKUP = '0';
export const SUB_OP_TYPE_BACKUP = '0';

/** Android 档的设备信息串（实拍逐字 —— 别"修"里面的 `127.0.0.1`）。 */
export const CLIENT_INFO_ANDROID =
  '1|127.0.0.1|1|12.6.0|Xiaomi|22041216C||02-00-00-00-00-00|android 14|1080X2360|zh||||032|0|';

/** 该协议族三种动作的 op 码（`android_op_codes`）。 */
export type CloudOp = 'upload' | 'backup' | 'snapshot';
export function androidOpCodes(op: CloudOp): { opType: string; subOpType: string } {
  const code = op === 'backup' ? 2 : op === 'upload' ? 1 : 0;
  return { opType: String(code), subOpType: String(code * 100) };
}

/**
 * 注意：该协议族的**头画像**（与别的族都不同）。
 * 实际环境教训：少了这几枚，`/hcy/file/create` 回 **HTTP 404** ——
 * 网关按这些头路由，缺了**看着就像"路径不存在"**（F-015 那个坑的第三次）。
 * 出处：mcloud 的 `cloud_file_op_headers`。
 */
/** PC 档的客户端画像（参考实现 `CLOUD_CLIENT_INFO_PC` 逐字）。 */
export const CLIENT_INFO_PC =
  '||11|8.3.3.20250521|PC|TGktMjAyNDA5MTcxMDA2||| Windows 11 (11.0)|1920X1020|Q2hpbmVzZSAoU2ltcGxpZmllZCk=|||';

export function cloudFileOpHeaders(op: CloudOp, channel: 'android' | 'pc' = 'android'): Record<string, string> {
  // 注意：**PC 档不是"安卓档换个数"**：头画像整组不同（参考实现 `app_cloud_upload.rs:405-438`）。
  // 113「使用PC客户端」要的就是这一组 —— 拿安卓档去传，上游当插件是手机，任务不翻。
  if (channel === 'pc') {
    return {
      'x-yun-api-version': 'v1',
      'x-yun-app-channel': CHANNEL_PC,
      'x-yun-op-type': '1',
      'x-yun-market-source': '001',
      'x-yun-module-type': '100',
      'x-yun-svc-type': '1',
      'x-yun-client-info': CLIENT_INFO_PC,
    };
  }
  const { opType, subOpType } = androidOpCodes(op);
  return {
    // base 三枚（三档都有）
    'x-yun-api-version': 'v1',
    'x-yun-app-channel': CHANNEL_ANDROID,
    'x-yun-op-type': opType,
    // Android 档那三枚
    'x-huawei-channelSrc': CHANNEL_ANDROID,
    'x-yun-client-info': CLIENT_INFO_ANDROID,
    'x-yun-sub-op-type': subOpType,
  };
}

/** 应带凭据的主机后缀。注意：照抄 mcloud 的 `AUTH_DOMAINS`（`endpoints.rs:6`）。 */
export const AUTH_DOMAINS: readonly string[] = [
  'yun.139.com',
  'mcloud.139.com',
  'feixin.10086.cn',
  'mail.10086.cn',
];

// 注意：`'yun.139.com'` 这一条**顺带覆盖了 `ai.yun.139.com`**（`endsWith` 判据）——
// 也就是 aiTools 那 9 件 H5 工具的 REST 接口（`/api/image/*`、`/api/outer/async/*`）。
// 它们要的 `Authorization` 就是 `mcloud.h5.auth` 那串（`Basic base64("mobile:号:ticket")`），
// 验证：拿 `jwttoken` / `ssoToken` / `Bearer` 去打全是 `01000002 鉴权失败`，
// 用 `auth` 直接 `0000`。
// ⇒ **走仓库的 `Transport` 就已经自动带上了**（`authorizeRequest` 会注入），
// 别像 那样手写 `fetch` 去试 —— 那会绕过自己的实现，得到"鉴权失败"的假结论。
// 三张票的选票口径见 `docs/auth-families.md` §5。

/**
 * 从 URL 里取主机名（小写）。取不到 ⇒ `''`。
 * 注意：不依赖 `new URL(...)`：插件沙箱里有没有它没验过，而这里只需要主机名。
 * 也刻意**不**做"宽松解析"（比如把 `://` 后的第一个 `/` 当结尾就够）——
 * 解析失败必须是"不给凭据"，而不是"猜一个主机"。
 */
export function hostOf(rawUrl: string): string {
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/.exec(rawUrl);
  if (!m) return '';
  let host = m[1]!.toLowerCase();
  // 去掉 userinfo 与端口
  const at = host.lastIndexOf('@');
  if (at >= 0) host = host.slice(at + 1);
  const colon = host.lastIndexOf(':');
  if (colon >= 0) host = host.slice(0, colon);
  return host;
}

/**
 * 这些主机的 `Authorization` **不是云盘账号凭据**，而是它自己的签名。
 *
 * `pesupport.mail.10086.cn`（PE 推送的日志上报）用
 * `Authorization: Basic <md5(时间戳 + PE_SECRET)>` —— 与账号无关。
 * 拿它跟账号凭据比必然不等 ⇒ 每一发都被判成串号（实测：每趟每号两条 debug）。
 *
 * ⚠ **`ai.yun.139.com` 不在此列**，尽管它的 AI 对话也带自己的票。
 * 那个主机上同时住着两种请求：
 * · aiTools 那 9 件 H5 工具（`/api/image/*`、`/api/outer/async/*`）：**不带** `Authorization`，
 *   指望传输层注入账号 `auth`（`docs/auth-families.md` §5.4 逐格试过：jwttoken / ssoToken /
 *   Bearer / 不带 全是 `01000002 鉴权失败`，只有 `auth` 通过）；
 * · AI 对话（`/api/outer/assistant/chat/v2/add`）：带 `Basic base64("mobile:号:<AI token>")`，
 *   那个 token 是 `queryUserToken` 当场换的。
 * 所以"该不该注入"与"要不要比对"在这个主机上是**两个答案** —— 见 `SKIP_AUTH_COMPARE_HOSTS`。
 */
const AUTH_SELF_SIGNED_HOSTS: readonly string[] = ['pesupport.mail.10086.cn'];

/**
 * 这些主机**照常注入**账号凭据（`sendsAuthorizationTo` 为真），
 * 但请求上**已经有** `Authorization` 时**不做串号比对**。
 *
 * 判据：那台主机上存在"同一账号的另一套票"，而且它长得和账号 `auth` 不一样。
 * 拿它去比不是"发现了串号"，只是**两套票本来就不同名**。
 *
 * `ai.yun.139.com` 是唯一一个：aiTools 要账号 `auth`（靠注入），
 * AI 对话要 `mobile:号:<AI token>`（自己带）。两者都是**同一个账号**的票。
 *
 * 注意：这不放松 R8 —— 串号的判据是"**账号不同**"，不是"票不同名"。
 * 真要串号，那台主机上也拿不到别的号的票（票是按账号分区存的）。
 */
const SKIP_AUTH_COMPARE_HOSTS: readonly string[] = ['ai.yun.139.com'];

/**
 * 这一枪该不该带凭据。**逐字照抄** mcloud 的 `sends_authorization_to`：
 * 解析不出主机就不带；主机与四条后缀做 `endsWith`。
 *
 * 例外见 `AUTH_SELF_SIGNED_HOSTS`（自己签名的主机，连注入都不该有）。
 */
export function sendsAuthorizationTo(rawUrl: string): boolean {
  const host = hostOf(rawUrl);
  if (host === '') return false;
  if (AUTH_SELF_SIGNED_HOSTS.some((exact) => host === exact)) return false;
  return AUTH_DOMAINS.some((suffix) => host.endsWith(suffix));
}

/** 这台主机上"已有 `Authorization`"是否跳过串号比对（仍照常注入）。 */
export function skipsAuthCompare(rawUrl: string): boolean {
  const host = hostOf(rawUrl);
  return host !== '' && SKIP_AUTH_COMPARE_HOSTS.some((exact) => host === exact);
}

/**
 * 发送层按主机后缀注入 `Authorization`。已显式带 Authorization 的请求不覆盖；
 * 存储主机的预签名 URL 不注入（与参考实现的 `sends_authorization_to` 同口径）。
 * 注意： **「已有就不覆盖」是一条隐含契约，多账号场景全靠它**：
 * 入口层那个 `transport`（`entries/shared.ts`）绑的是**当前账号**的凭据
 * （`loadAuthRaw` 拿不到 scoped 账号时会退回 `currentAccount()`）。
 * 所以凡是"按某个账号读/写"的调用方（比如领奖页选了另一个号），
 * **必须自己把这个号的 `Authorization` 塞进请求头** —— 只要塞了，这一层就不会再补当前账号那条。
 * 反例：领奖的 `sendOnce` 只带了 `jwttoken`（选中账号的），
 * 没带 `Authorization` ⇒ 这一层补上"当前账号"的那条 ⇒ **一个请求里混了两个号的凭据**。
 * 上游按 `Authorization` 认人，界面选「账号一」却读回「账号二」的待领取，
 * 领奖发短信也发到错的号上；GitHub issue #2 那个 `10010021 validateRisk` 就是它的后果。
 * 修法见 `tasks/prizeClaim.ts::sendOnce`。
 */
/** 请求上那些**属于账号**的头。串号就是指它们来自不同账号。 */
export const ACCOUNT_HEADERS: readonly string[] = ['authorization', 'jwttoken', 'cookie'];

/**
 * 把请求上所有账号凭据**清空**，只留这个账号的。返回新对象，不改入参。
 * 为什么要"先清再塞"，而不是"没有才塞"：`authorizeRequest` 那种"已有就不覆盖"
 * 实际上把"这个头该是谁的"交给了调用方自觉。调用方只要忘了对齐，
 * 两个账号的凭据就会混在一个请求里，而且**不报错** —— 上游按其中一个认人，
 * 于是读回别人的数据、短信发到别人的号上。
 */
export function bindAccountCredentials<T extends { headers: Record<string, string> }>(
  req: T,
  own: { auth?: string | undefined; jwt?: string | undefined; cookie?: string | undefined },
): T {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (ACCOUNT_HEADERS.includes(k.toLowerCase())) continue; // 别人的票，一律丢掉
    headers[k] = v;
  }
  if (own.auth !== undefined && own.auth !== '') headers['Authorization'] = own.auth;
  if (own.jwt !== undefined && own.jwt !== '') headers['jwttoken'] = own.jwt;
  if (own.cookie !== undefined && own.cookie !== '') headers['cookie'] = own.cookie;
  return { ...req, headers };
}

/**
 * 发送层按主机后缀注入 `Authorization`，并把**别人的票清掉**。
 *
 * # 为什么是"清洗"而不是"检查"
 *
 * 原来这里只做比对，不一致就抛错。那不算隔绝 —— 那是**事后报警**：
 * 请求已经组好了、里面塞着别人的票，任务当场失败，用户看到一行红字。
 * 真正要的是"这种请求根本发不出去，也不可能带着别人的票出去"。
 *
 * 现在的口径：**账号凭据只有一个来源**（本层的 `auth` 参数）。
 * 请求自己带的那一份，只有当它确实属于**同一个账号**时才留下，否则一律丢弃。
 *
 * # 怎么判"属于同一个账号"
 *
 * `Authorization` 是 `Basic base64("<端别>:<手机号>:<token>")`。解出手机号，
 * 与本层账号的手机号比：
 * · 相等 ⇒ 同一个号，留着（AI 对话那套 `mobile:号:<AI token>` 就是这种：票不同名，人是同一个）；
 * · 不等 ⇒ 别人的票，丢掉，换成本层的；
 * · 解不出手机号（`端别:token` 两段式 / 非 Basic）⇒ **不认**，丢掉换成本层的。
 *
 * 这就是"变量隔离"该有的样子：**不需要调用方自觉，也不会把错误留到运行时**。
 */
export function authorizeRequest<T extends { url: string; headers: Record<string, string> }>(
  req: T,
  auth: string,
): T {
  // 判据只认**这台主机该不该带账号凭据**。
  //
  // 不该带的主机（`sendsAuthorizationTo` 为假）上出现 `authorization`，那是**这个接口
  // 自己的票** —— 直播门户（`v.cmcc-cs.cn`）就是这种：`cmliveHeaders` 把当场换来的
  // JWT 放进 `authorization`。拿它跟账号凭据比必然不等，于是每一发都被判成串号，
  // 门永远失败、重握手再撞同一条错误，一天两次机会全耗在这上面。
  //
  // 反过来，该带凭据的主机上出现 `authorization` 才需要校验：那一层要么是同一个号，
  // 要么就是串号 —— 放过去等于让上游去决定"认哪个号"，而它只会认一个。
  if (!sendsAuthorizationTo(req.url)) return req;
  const key = Object.keys(req.headers).find((k) => k.toLowerCase() === 'authorization');
  const mine = key === undefined ? undefined : String(req.headers[key]);

  // 请求自己带的这份，是不是**同一个账号**的票？
  const keepMine = mine !== undefined && mine !== '' && sameAccount(mine, auth);
  if (keepMine) return req; // 同号的不同票族（例如 AI 对话那套），原样放行

  // 其余情况一律**清掉再塞本层的**：别人的票、解不出来的票、或者干脆没带。
  //
  // 三个账号头一起清：`authorization` / `jwttoken` / `cookie` 都属于账号
  // （`ACCOUNT_HEADERS`）。只清 `authorization` 是不够的 —— 只带着别人的
  // `jwttoken` 或 `cookie` 发出去，上游照样按那个号认人。
  // 只换 `authorization`，**不动 `jwttoken` / `cookie`**：
  // · `jwttoken` 是"票族"的载体（`play-ai` / `sign-in` 各一张），由构造器从
  //   scoped store 里取自己那张塞进来 —— 在这里清掉会把趣玩AI 打坏；
  // · `cookie` 由 `stripCookies` 统一清（那是纯串，判不了归属）。
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.toLowerCase() === 'authorization') continue;
    headers[k] = v;
  }
  if (auth !== '') headers['Authorization'] = auth;
  return { ...req, headers };
}

/**
 * 把请求上**属于账号的头**统一清掉，只留本层的。
 *
 * 与 `authorizeRequest` 的区别：那个还管"该不该注入"（按主机判），
 * 这个**无条件清**——给已经知道"这条链只该用本账号票"的调用方用。
 *
 * 为什么需要它：`jwttoken` / `cookie` 里看不出手机号（JWT 的 `account` 是密文），
 * 所以**没法判断"这个 jwttoken 是不是本账号的"**。既然判不了，就不能留 ——
 * 留一份来路不明的票，等于把"认哪个号"交给上游。
 *
 * ⚠ `jwttoken` **不在这里清**：它是"票族"的载体（`play-ai` / `sign-in` 各一张），
 * 归属由"构造器从 scoped store 里取自己那张"保证，而不是靠这一层猜。
 * 在这一层清掉会把趣玩AI 打坏（它只认 play-ai 页的票）。
 */
/**
 * 清掉 `cookie`。会话串，本层判不了归属（纯串，没有可解析的账号信息）⇒ 一律不留。
 *
 * `authorization` 不在这里清：它由 `authorizeRequest` 处理（那个要读原值判断归属）。
 * `jwttoken` 也不清：它是"票族"的载体，归属由"构造器从 scoped store 取"保证。
 */
export function stripCookies<T extends { headers: Record<string, string> }>(req: T): T {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.toLowerCase() === 'cookie') continue;
    headers[k] = v;
  }
  return { ...req, headers };
}

/**
 * 两份 `Authorization` 是不是**同一个账号**的。
 *
 * 判据是里面的手机号，不是整串相等 —— 同一个号会同时有多套票
 * （账号 `auth`、AI 对话的 `mobile:号:<AI token>`、续期后换出的新 token），
 * 它们整串不同，但人是同一个。拿整串比会把"同号不同票"误判成串号。
 *
 * 解不出手机号的一律判**不是**（宁可换成本层那份，也不放一份来路不明的票出去）。
 */
function sameAccount(a: string, b: string): boolean {
  // 整串相等 ⇒ 一定是同一个（最常见的一档，也覆盖"解不出手机号"的凭据）
  if (a === b) return true;
  // 整串不等：只有**两边都解得出手机号、且相等**才算同一个号。
  // 解不出就判否 —— 宁可换成本层那份，也不放一份来路不明的票出去。
  const pa = parseAuthorization(a)?.phone ?? '';
  const pb = parseAuthorization(b)?.phone ?? '';
  return pa !== '' && pa === pb;
}

// ① create

export interface CreateInput {
  /** 上传走哪一档（`android` 缺省 / `pc` 给 113 用）。 */
  channel?: 'android' | 'pc' | undefined;
  /** 文件名（含扩展名）。 */
  name: string;
  /** 字节数。 */
  size: number;
  /** 内容摘要（小写 hex）。 */
  contentHash: string;
  /** 定位：**两支用的是不同的键**（`parentFileId` 按 id / `parentPath` 按路径）。 */
  locate: { key: 'parentFileId' | 'parentPath'; value: string };
  contentType?: string | undefined;
  renameMode?: string | undefined;
  parallelUpload?: boolean | undefined;
  localCreatedAt?: string | undefined;
  /** 该协议族三种动作之一（默认 `backup` —— 与 PUT 那一枪的 `2/200` 一致）。 */
  op?: CloudOp | undefined;
}

/** 由内容算出 `contentHash`（第 ③ 枪要用**同一份**，所以先算好、落库）。 */
export function contentHashOf(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

/**
 * ① 的体。**逐枚插**、不是一个 `json!` —— 因为"哪些键会缺席"（尤其定位键）
 * 是这一枪的语义，写成一次性字面量会让它变成"读代码才看得见"。
 */
export function createBody(input: CreateInput): string {
  const body: Record<string, unknown> = {
    name: input.name,
    type: FILE_TYPE_FILE,
    size: input.size,
    fileRenameMode: input.renameMode ?? RENAME_FORCE,
    contentHash: input.contentHash,
    contentHashAlgorithm: HASH_ALGORITHM,
    contentType: input.contentType ?? CREATE_CONTENT_TYPE,
    parallelUpload: input.parallelUpload ?? false,
  };
  // 注意：定位键是**两支不同**的：按 id 传 `parentFileId`，按路径传 `parentPath`。
  // 两个都塞进去是错的（上游按哪一支认，另一个就是多余键）。
  body[input.locate.key] = input.locate.value;
  if (input.localCreatedAt !== undefined) body.localCreatedAt = input.localCreatedAt;
  // 注意：单片也是**数组**，且带 `parallelHashCtx.partOffset` —— 不是裸的 `{partNumber, partSize}`
  body.partInfos = [
    { parallelHashCtx: { partOffset: 0 }, partNumber: 1, partSize: input.size },
  ];
  return JSON.stringify(body);
}

export function buildCreateRequest(input: CreateInput): BuiltRequest {
  return {
    url: `${PERSONAL_KD}${FILE_CREATE_PATH}`,
    method: 'POST',
    // 注意：验证：这一口**要 `application/json`**。
    // 写成 `application/oct-stream` / `octet-stream` 会回 `04000018 请求体媒体格式不支持`。
    // 注意：早期把 404 归因成 content-type —— **认错了**：那次同时改了两样（头画像 +
    // content-type），而真因是**缺头画像**。一次只改一样才分得清。
    headers: {
      'Content-Type': 'application/json',
      ...cloudFileOpHeaders(input.op ?? 'backup', input.channel ?? 'android'),
    },
    body: createBody(input),
  };
}

/** ① 的响应。 */
export interface Created {
  fileId: string;
  uploadId: string;
  /** 注意：预签名直传地址 —— 按**凭据**对待：绝不进日志、夹具、错误文本。 */
  uploadUrl: string;
  rapidUpload: boolean;
  /**
 * `data.exist`：`true` = 撞上用户已有文件；`false` = 这次是插件造的；
 * `undefined` = 这一格缺席/形状变了。
 */
  exist?: boolean | undefined;
  /**
 * 这个 fileId 是不是**插件造的**（决定能不能进清理名单）。
 * `exist` 缺席/null 时按“有没有新上传会话”判：有 uploadId + (uploadUrl|秒传) 就算插件的。
 */
  ownedByUs?: boolean | undefined;
}

/** 解析 ① 的响应。`rapidUpload === true` ⇒ 秒传（**不用再 PUT**）。 */
export function parseCreate(body: string): { ok: boolean; created?: Created; error?: string } {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(body) as Record<string, unknown>;
  } catch (e) {
    return { ok: false, error: `create 响应不是 JSON：${e instanceof Error ? e.message : String(e)}` };
  }
  if (v.code !== undefined && v.code !== 0 && v.code !== '0000' && v.code !== '0') {
    const code = String(v.code);
    // 04000005 是云盘那族的**认证失败**（缺 Authorization / 凭据过期），不是文件名/容量问题。
    // 照原样报 code 会让人以为“文件传坏了”，实际要去账号页重导这个号。
    if (code === '04000005') {
      return { ok: false, error: 'create 失败：认证失败（code=04000005，Authorization 缺失或过期）' };
    }
    return { ok: false, error: `create 失败：code=${code}` };
  }
  const data = (v.data ?? v.result) as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object') return { ok: false, error: 'create 响应没有 data/result' };
  const fileId = data.fileId;
  const uploadId = data.uploadId;
  // 注意：**实际环境形状**：`uploadUrl` 在 **`data.partInfos[0].uploadUrl`** 里，
  // **不在** `data.uploadUrl`。实拍：
  // `{success:true,code:"0000",data:{fileId,type,fileName,rapidUpload:false,uploadId,
  // partInfos:[{partNumber:1,partSize:null,uploadUrl:"https://hcyykj-eos-….cmecloud.cn/…"}]}}`
  // 顶层那个键**根本不存在** —— 照顶层读的后果是"看着像成功了却没有地址可用"。
  const parts = Array.isArray(data.partInfos) ? (data.partInfos as unknown[]) : [];
  const first = parts[0];
  const nested =
    first !== null && typeof first === 'object'
      ? ((first as Record<string, unknown>).uploadUrl as string | undefined)
      : undefined;
  const uploadUrl = nested ?? (data.uploadUrl as string | undefined);
  const rapid = data.rapidUpload === true;
  // 注意：`exist` 三种状态要分清：true（用户的文件）/ false（插件造的）/ 读不出来。
  // 上游 起会把“没撞同名”回成 `null` ⇒ 不能把 null 当 false。
  // exist 判不了时用“有没有新上传会话”补判（与 Rust 的 owned_by_us 同一口径）。
  const existRaw = data.exist;
  const exist =
    existRaw === true ? true : existRaw === false ? false : undefined;
  const ownedByUs =
    exist === true
      ? false
      : exist === false
        ? true
        : typeof uploadId === 'string' && uploadId !== '' && (typeof uploadUrl === 'string' || rapid)
          ? true
          : undefined;
  if (typeof fileId !== 'string' || fileId === '') return { ok: false, error: 'create 响应缺 fileId' };
  if (!rapid) {
    if (typeof uploadId !== 'string' || uploadId === '') {
      return { ok: false, error: 'create 响应缺 uploadId（且不是秒传）' };
    }
    if (typeof uploadUrl !== 'string' || uploadUrl === '') {
      return { ok: false, error: 'create 响应缺 uploadUrl（且不是秒传）' };
    }
  }
  return {
    ok: true,
    created: {
      fileId,
      uploadId: typeof uploadId === 'string' ? uploadId : '',
      uploadUrl: typeof uploadUrl === 'string' ? uploadUrl : '',
      rapidUpload: rapid,
      exist,
      ownedByUs,
    },
  };
}

// ② PUT（数据面，另一台主机）

/**
 * ② 的请求。**这一枪不带凭据**（除非预签名地址恰好落在 `AUTH_DOMAINS` 里，
 * 而那按设计不该发生 —— 所以下面直接断言一次，让"凭据泄漏到存储主机"编不出来）。
 */
export function buildPutRequest(
  uploadUrl: string,
  bytes: Uint8Array,
  op: CloudOp | boolean = false,
  contentType?: string | undefined,
): { req: BuiltRequest; leaksCredential: boolean } {
  const kind: CloudOp = op === true ? 'backup' : op === false ? 'upload' : op;
  const codes =
    kind === 'backup'
      ? { op: OP_TYPE_BACKUP, sub: SUB_OP_TYPE_BACKUP }
      : kind === 'snapshot'
        ? { op: '0', sub: '0' }
        : { op: OP_TYPE_UPLOAD, sub: SUB_OP_TYPE_UPLOAD };
  const req: BuiltRequest = {
    url: uploadUrl,
    method: 'PUT',
    headers: {
      // 图片必须跟 create 里声明的一致（否则预签名校验 403，见 `contentTypeOfName`）
      'Content-Type': contentType ?? PUT_CONTENT_TYPE,
      origin: PUT_ORIGIN,
      referer: PUT_REFERER,
      // 注意：值是**带问号**的 `?1`
      'upload-complete': PUT_UPLOAD_COMPLETE,
      'upload-draft-interop-version': PUT_UPLOAD_DRAFT_INTEROP_VERSION,
      'x-yun-op-type': codes.op,
      'x-yun-sub-op-type': codes.sub,
    },
    // 二进制体：插件里用 latin1 字符串承载（每个字符一个字节）
    body: latin1FromBytes(bytes),
  };
  return { req, leaksCredential: sendsAuthorizationTo(uploadUrl) };
}

/**
 * 字节 → 每字符一字节的字符串（沙箱里没有 `Buffer`，也没有 `TextEncoder`）。
 * 注意：用 `String.fromCharCode.apply` 会在大体上抛 `RangeError`（沙箱验证十万实参就炸），
 * 所以分块拼。
 */
export function latin1FromBytes(bytes: Uint8Array): string {
  let out = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const end = Math.min(i + CHUNK, bytes.length);
    let s = '';
    for (let j = i; j < end; j += 1) s += String.fromCharCode(bytes[j]!);
    out += s;
  }
  return out;
}

// ③ complete

/** ③ 的体：4 键（抓包实拍 206 字节）。 */
export function completeBody(fileId: string, uploadId: string, contentHash: string): string {
  return JSON.stringify({
    fileId,
    uploadId,
    contentHash,
    contentHashAlgorithm: HASH_ALGORITHM,
  });
}

export function buildCompleteRequest(
  fileId: string,
  uploadId: string,
  contentHash: string,
  op: CloudOp = 'backup',
  channel: 'android' | 'pc' = 'android',
): BuiltRequest {
  return {
    url: `${PERSONAL_KD}${FILE_COMPLETE_PATH}`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...cloudFileOpHeaders(op, channel),
    },
    body: completeBody(fileId, uploadId, contentHash),
  };
}

/**
 * ③ 的判据：成交与否看 `code`（**该协议族有 idempotency 的吗？没有** —— 所以只要不是
 * 明确的成功码，就如实报失败，别当"大概成了"）。
 */
export function parseComplete(body: string): { ok: boolean; error?: string } {
  try {
    const v = JSON.parse(body) as Record<string, unknown>;
    const code = v.code;
    if (code === undefined || code === 0 || code === '0000' || code === '0') return { ok: true };
    return { ok: false, error: `complete 失败：code=${String(code)}` };
  } catch (e) {
    return { ok: false, error: `complete 响应不是 JSON：${e instanceof Error ? e.message : String(e)}` };
  }
}


// 备份快照（task-expansion 的后三枪）

/**
 * 最小合法 ZIP（只有 22 字节 EOCD）。mcloud 的 `EMPTY_ZIP` 逐字同值：
 * 快照体里装什么没有读数，只要求形状是合法 zip。
 */
export const EMPTY_ZIP = utf8('PK\x05\x06\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00');

const SNAPSHOT_CONTENT_TYPE = 'application/json;charset=UTF-8';

/**
 * 快照那两发的头画像：`x-yun-api-version: v2` + 服务标识 + App UA。
 * 与文件那三枪的 v1/六枚头**不是同一套**，别复用 `cloudFileOpHeaders`。
 */
function snapshotHeaders(): Record<string, string> {
  return {
    Pragma: 'no-cache',
    service_identifier_key: 'service_identifier_cloudDisk',
    'x-yun-api-version': 'v2',
    'x-yun-app-channel': CHANNEL_ANDROID,
    'x-huawei-channelSrc': CHANNEL_ANDROID,
    'x-yun-net-type': '1',
    'x-yun-svc-type': '1',
    'x-SvcType': '1',
    'x-UserAgent': '412|iPad|ios 26.6|12.6.0-200',
    'x-yun-user-agent': 'iPad|iPad|ios 26.6|mCloud12.6.0-200',
    'x-DeviceName': 'aVBhZA==',
    'Accept-Language': 'zh-CN',
    'Content-Type': SNAPSHOT_CONTENT_TYPE,
  };
}

export interface SnapshotCreateInput {
  fileExtension: string;
  count: number;
  size: number;
  contentHash: string;
  timestampMs: number;
}

export function snapshotCreateBody(input: SnapshotCreateInput): string {
  return JSON.stringify({
    fileExtension: input.fileExtension,
    count: input.count,
    contentHash: input.contentHash,
    contentHashAlgorithm: HASH_ALGORITHM,
    size: input.size,
    partInfos: [{ partNumber: 1, partSize: input.size }],
    timestamp: input.timestampMs,
  });
}

export function buildSnapshotCreateRequest(input: SnapshotCreateInput): BuiltRequest {
  return {
    url: `${PERSONAL_KD}${BACKUP_CREATE_SNAPSHOT_PATH}`,
    method: 'POST',
    headers: snapshotHeaders(),
    body: snapshotCreateBody(input),
  };
}

export function parseSnapshotCreate(
  body: string,
): { ok: boolean; created?: Created; error?: string } {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(body) as Record<string, unknown>;
  } catch (e) {
    return { ok: false, error: `createSnapshot 响应不是 JSON：${e instanceof Error ? e.message : String(e)}` };
  }
  const code = v.code;
  if (v.success === false || (code !== undefined && code !== '0000' && code !== 0 && code !== '0')) {
    return { ok: false, error: `createSnapshot 失败：code=${String(code)} ${String(v.msg ?? '')}`.trim() };
  }
  const data = v.data;
  if (!data || typeof data !== 'object') {
    return { ok: false, error: 'createSnapshot 响应没有 data 对象' };
  }
  const d = data as Record<string, unknown>;
  const fileId = d.fileId;
  if (typeof fileId !== 'string' || fileId === '') {
    return { ok: false, error: 'createSnapshot 响应缺 fileId' };
  }
  const rapid = d.rapidUpload === true;
  const uploadId = typeof d.uploadId === 'string' ? d.uploadId : '';
  const parts = Array.isArray(d.partInfos) ? (d.partInfos as unknown[]) : [];
  const first = parts[0];
  const uploadUrl =
    first !== null && typeof first === 'object'
      ? ((first as Record<string, unknown>).uploadUrl as string | undefined)
      : undefined;
  if (!rapid) {
    if (uploadId === '') return { ok: false, error: 'createSnapshot 缺 uploadId（且不是秒传）' };
    if (typeof uploadUrl !== 'string' || uploadUrl === '') {
      return { ok: false, error: 'createSnapshot 缺 partInfos[0].uploadUrl（且不是秒传）' };
    }
  }
  return {
    ok: true,
    created: {
      fileId,
      uploadId,
      uploadUrl: typeof uploadUrl === 'string' ? uploadUrl : '',
      rapidUpload: rapid,
    },
  };
}

export interface SnapshotCompleteInput {
  fileId: string;
  uploadId: string;
  count: number;
  contentHash: string;
  size: number;
  timestampMs: number;
}

export function buildSnapshotCompleteRequest(input: SnapshotCompleteInput): BuiltRequest {
  return {
    url: `${PERSONAL_KD}${BACKUP_COMPLETE_SNAPSHOT_PATH}`,
    method: 'POST',
    headers: snapshotHeaders(),
    body: JSON.stringify({
      fileId: input.fileId,
      uploadId: input.uploadId,
      count: input.count,
      contentHash: input.contentHash,
      contentHashAlgorithm: HASH_ALGORITHM,
      size: input.size,
      timestamp: input.timestampMs,
    }),
  };
}

/** 快照完成：`data:null` 也算成功 —— 只看信封。 */
export function parseSnapshotComplete(body: string): { ok: boolean; error?: string } {
  try {
    const v = JSON.parse(body) as Record<string, unknown>;
    const code = v.code;
    if (v.success === false) return { ok: false, error: 'completeSnapshot 失败：success=false' };
    if (code === undefined || code === '0000' || code === 0 || code === '0') return { ok: true };
    return { ok: false, error: `completeSnapshot 失败：code=${String(code)}` };
  } catch (e) {
    return { ok: false, error: `completeSnapshot 响应不是 JSON：${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 16 字节十六进制随机串（Math.random；沙箱没有更强随机源）。 */
export function randomHex(bytes = 16): string {
  let s = '';
  for (let i = 0; i < bytes; i += 1) {
    s += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
  }
  return s;
}

/**
 * 一个小的确定性文件体 —— `task-expansion` 只要"触发备份"，内容不必随机。
 * 注意：刻意**确定**（不是随机）：这样夹具、日志、`contentHash` 都可复现；
 * mcloud-sign 那边是随机内容，但随机对"触发备份"这件事没有额外好处。
 */
export function deterministicFile(seed: string, bytes = 1024): Uint8Array {
  const out = new Uint8Array(bytes);
  const base = utf8(seed);
  for (let i = 0; i < bytes; i += 1) {
    // 注意：**不许出现 NUL（0x00）**：该协议族把体当**字符串**交给宿主，
    // 而"字符串里的 NUL 能不能原样过到线上"**没验过** —— 实际环境验的时候
    // 就是因为体里有 NUL 才吃了一个 **403**（预签名覆盖了 `content-length`，
    // 而 NUL 在传输路径上被截断 ⇒ 长度与签名不符）。
    // 内容对"触发备份"这件事没有意义，所以取**可打印范围**（0x21–0x7E）。
    out[i] = 0x21 + (((base[i % base.length]! ^ (i & 0x7f)) - 0x21 + 94) % 94);
  }
  return out;
}
