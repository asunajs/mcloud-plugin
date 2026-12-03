// 上传链的纯构造/解析层 —— 见 `docs/upload-chain.md` 与 `src/mcloud/cloudUpload.ts`。
//
// 这一层最该钉住的不是"体长什么样"（照抄就有），而是**两条安全规则**：
// ① 凭据**不许**跟着上存储主机（`sendsAuthorizationTo`）
// ② `uploadUrl` 按**凭据**对待（不许进日志/夹具/错误文本）
// 以及几个"少一个字母就错"的常量（`oct-stream` 少个 `et`）。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTH_DOMAINS,
  CHANNEL_ANDROID,
  CHANNEL_PC,
  CREATE_CONTENT_TYPE,
  CREATE_CONTENT_TYPE_OCTET,
  FILE_CREATE_PATH,
  HASH_ALGORITHM,
  PERSONAL_KD,
  PUT_ORIGIN,
  PUT_UPLOAD_COMPLETE,
  RENAME_FORCE,
  authorizeRequest,
  buildCompleteRequest,
  buildCreateRequest,
  buildPutRequest,
  buildSnapshotCompleteRequest,
  buildSnapshotCreateRequest,
  parseSnapshotComplete,
  parseSnapshotCreate,
  snapshotCreateBody,
  completeBody,
  contentHashOf,
  createBody,
  deterministicFile,
  hostOf,
  latin1FromBytes,
  parseComplete,
  parseCreate,
  sendsAuthorizationTo,
} from '../src/mcloud/cloudUpload.ts';
import { sha256Hex } from '../src/crypto/index.ts';

test('⚠ 凭据判据：控制面带、**存储主机不带**（逐字照 mcloud 的 sends_authorization_to）', async () => {
  assert.equal(AUTH_DOMAINS.length, 4);
  // 控制面：personal-kd-njs.yun.139.com 是 yun.139.com 的子域 ⇒ 带
  assert.equal(sendsAuthorizationTo(`${PERSONAL_KD}${FILE_CREATE_PATH}`), true);
  assert.equal(sendsAuthorizationTo('https://m.mcloud.139.com/ycloud/signin/page/infoV3'), true);
  assert.equal(sendsAuthorizationTo('https://caiyun.feixin.10086.cn/market/backupgift/info'), true);
  // 存储主机：预签名直传那口**不是**这四个域 ⇒ 绝不带
  assert.equal(sendsAuthorizationTo('https://oss-cn-xyz.aliyuncs.com/bucket/key?X-Amz-Signature=x'), false);
  assert.equal(
    sendsAuthorizationTo('https://kd-njs-storage.139.com/put/abc'),
    false,
    '139.com 但不是那四个后缀（**许不许**看后缀，不是看"像不像"）',
  );
  // 解析不出来 ⇒ 不带（**不许猜一个主机**）
  assert.equal(sendsAuthorizationTo(''), false);
  assert.equal(sendsAuthorizationTo('不是 URL'), false);
  assert.equal(sendsAuthorizationTo('/relative/path'), false);
  assert.equal(hostOf('https://u:p@Host.Example.com:8443/x'), 'host.example.com', '去 userinfo 与端口、转小写');
});

test('发送层注入 Authorization：控制面带、存储主机不带、显式的不覆盖', async () => {
  const auth = 'Basic abc';
  const create = authorizeRequest(
    { url: `${PERSONAL_KD}${FILE_CREATE_PATH}`, headers: {} as Record<string, string> },
    auth,
  );
  assert.equal(create.headers.Authorization, auth);
  const storage = authorizeRequest(
    { url: 'https://oss-cn-xyz.aliyuncs.com/b/k', headers: {} as Record<string, string> },
    auth,
  );
  assert.equal(storage.headers.Authorization, undefined);
  // 注意： 改了语义：显式带的 Authorization 必须**与本层账号一致**。
  // 同一个号 ⇒ 放行（不重复塞）；**别的号 ⇒ 抛错**（禁止串号，见 noCrossAccount.test.ts）。
  const same = authorizeRequest(
    { url: `${PERSONAL_KD}${FILE_CREATE_PATH}`, headers: { authorization: auth } as Record<string, string> },
    auth,
  );
  assert.equal(same.headers.authorization, auth, '同一个号：原样放行');
  // 别的号：**清掉换成本账号的**（不是抛错）。
  // 抛错是"事后报警"——请求已经组好了、任务当场失败。清洗是"根本发不出去"。
  const other = authorizeRequest(
    { url: `${PERSONAL_KD}${FILE_CREATE_PATH}`, headers: { authorization: 'Basic other' } as Record<string, string> },
    auth,
  );
  assert.equal(other.headers['Authorization'] ?? other.headers['authorization'], auth, '别人的票必须被换成本账号的');
});

test('⚠ 非账号主机上的 `authorization` 是它**自己的票**，不是账号凭据 —— 不许当串号拦', async () => {
  // 直播门（`v.cmcc-cs.cn`）把这一页自己换来的**门户 JWT** 放进 `authorization` 头。
  // 那台主机不在 `AUTH_DOMAINS` 里 ⇒ 这一层本来就不给它注入账号凭据 ⇒
  // 请求自带的那一条与账号凭据无关，比较它必然不相等，于是每一发都被误判成串号。
  // 表现：门永远失败、重握手再撞同一条错误，一天两次机会全耗在这上面。
  const AUTH = 'Basic 账号凭据';
  const PORTAL_JWT = 'eyJhbGciOiJIUzI1NiJ9.门户票';
  const req = {
    url: 'https://v.cmcc-cs.cn/api/channel/channel/tabContentList?tabId=127&contentType=0&pageNo=1',
    headers: { authorization: PORTAL_JWT } as Record<string, string>,
  };
  // 判据：这台主机**不该带账号凭据**，所以请求自带的那条原样放行。
  const out = authorizeRequest(req, AUTH);
  assert.equal(out.headers.authorization, PORTAL_JWT, '自己的票要原样留着（不能清掉、也不能换成账号凭据）');
  assert.notEqual(out.headers.authorization, AUTH, '不许把账号凭据塞进这一枪');

  // 反面：账号主机上带**别人的**凭据必须被换掉（串号隔离不能因此松掉）。
  const swapped = authorizeRequest(
    { url: `${PERSONAL_KD}${FILE_CREATE_PATH}`, headers: { authorization: 'Basic 别的号' } as Record<string, string> },
    AUTH,
  );
  assert.equal(swapped.headers['Authorization'] ?? swapped.headers['authorization'], AUTH, '账号主机 + 别人的凭据：换成本账号的');
  // 反面：账号主机上带**自己的**凭据放行（不重复塞）。
  const same = authorizeRequest(
    { url: `${PERSONAL_KD}${FILE_CREATE_PATH}`, headers: { authorization: AUTH } as Record<string, string> },
    AUTH,
  );
  assert.equal(same.headers.authorization, AUTH);
});

test('⚠ `uploadUrl` 是**另一台主机**，PUT 那一枪必须被认出来"不带凭据"', async () => {
  const bytes = deterministicFile('seed', 16);
  const { req, leaksCredential } = buildPutRequest(
    'https://storage.example.net/k?X-Amz-Signature=abc',
    bytes,
  );
  assert.equal(leaksCredential, false);
  assert.equal(req.method, 'PUT');
  assert.equal(req.headers.Authorization, undefined, '构造层不许设 Authorization');
  assert.equal(req.headers.authorization, undefined);
});

test('图片的 PUT 可以显式给 `image/jpeg`（缺省仍是 octet-stream）', async () => {
  const { req } = buildPutRequest('https://storage.example.net/k', deterministicFile('s', 8), 'upload', 'image/jpeg');
  assert.equal(req.headers['Content-Type'], 'image/jpeg');
  assert.equal(
    buildPutRequest('https://storage.example.net/k', deterministicFile('s', 8)).req.headers['Content-Type'],
    'application/octet-stream',
  );
});

test('数据面那一枪的头：`upload-complete: ?1`（**带问号**）、origin 是**云盘域**', async () => {
  const { req } = buildPutRequest('https://storage.example.net/k', deterministicFile('s', 8));
  assert.equal(req.headers['upload-complete'], '?1');
  assert.equal(PUT_UPLOAD_COMPLETE, '?1');
  assert.equal(req.headers.origin, PUT_ORIGIN);
  assert.equal(req.headers.origin, 'https://yun.139.com', '不是 m.mcloud.139.com');
  assert.equal(req.headers['upload-draft-interop-version'], '6');
  // 注意：基础支与备份支是**两套** op 值
  assert.equal(req.headers['x-yun-op-type'], '2');
  assert.equal(req.headers['x-yun-sub-op-type'], '200');
  const { req: b } = buildPutRequest('https://storage.example.net/k', deterministicFile('s', 8), true);
  assert.equal(b.headers['x-yun-op-type'], '0');
  assert.equal(b.headers['x-yun-sub-op-type'], '0');
});

test('① 的体：定位键是**两支不同**的（按 id / 按路径）', async () => {
  const base = { name: 'a.txt', size: 3, contentHash: 'x'.repeat(64) };
  const byId = JSON.parse(createBody({ ...base, locate: { key: 'parentFileId', value: 'F1' } })) as Record<string, unknown>;
  const byPath = JSON.parse(createBody({ ...base, locate: { key: 'parentPath', value: '/' } })) as Record<string, unknown>;
  assert.equal(byId.parentFileId, 'F1');
  assert.equal(byId.parentPath, undefined, '不该同时塞两个定位键');
  assert.equal(byPath.parentPath, '/');
  assert.equal(byPath.parentFileId, undefined);
  // 其余键
  assert.equal(byId.type, 'file');
  assert.equal(byId.contentHashAlgorithm, HASH_ALGORITHM);
  assert.equal(byId.contentHashAlgorithm, 'SHA256');
  assert.equal(byId.fileRenameMode, RENAME_FORCE, '默认力改名');
  assert.equal(byId.parallelUpload, false);
  // 注意：partInfos 是**数组**且带 parallelHashCtx.partOffset —— 不是裸的 {partNumber, partSize}
  assert.deepEqual(byId.partInfos, [
    { parallelHashCtx: { partOffset: 0 }, partNumber: 1, partSize: 3 },
  ]);
});

test('⚠ create 的 content-type 是 `oct-stream`（少个 `et`），而 `octet-stream` 也是真值', async () => {
  assert.equal(CREATE_CONTENT_TYPE, 'application/oct-stream');
  assert.equal(CREATE_CONTENT_TYPE_OCTET, 'application/octet-stream');
  assert.notEqual(CREATE_CONTENT_TYPE, CREATE_CONTENT_TYPE_OCTET, '两个不是一个值，别"统一"');
  const req = buildCreateRequest({
    name: 'a',
    size: 1,
    contentHash: 'h',
    locate: { key: 'parentFileId', value: '/' },
  });
  assert.ok(req.url.startsWith(PERSONAL_KD));
  assert.ok(req.url.endsWith(FILE_CREATE_PATH));
  assert.equal(req.method, 'POST');
  // 注意：实际环境教训：这一口**要 `application/json`**。
  // 写成 `oct-stream`/`octet-stream` 会回 `04000018 请求体媒体格式不支持`。
  // 而缺**头画像**（`x-yun-*` 那几枚）会回 **404** —— 两者看着都像"路径不对"。
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.equal(req.headers['x-yun-api-version'], 'v1', '⚠ 少了这几枚就 404');
  assert.equal(req.headers['x-yun-app-channel'], '10000023');
  assert.equal(req.headers['x-yun-op-type'], '2', '默认 backup ⇒ 2/200（与 PUT 那一枪一致）');
  assert.equal(req.headers['x-yun-sub-op-type'], '200');
  assert.equal(req.headers['x-huawei-channelSrc'], '10000023');
});

test('⚠ ① 的响应解析：`uploadUrl` 在 **`partInfos[0]`** 里（真机形状）', async () => {
  // 实拍逐字（2026-10-14）：顶层**没有** `uploadUrl` 这个键
  const real = parseCreate(
    JSON.stringify({
      success: true,
      code: '0000',
      message: '请求成功',
      data: {
        parentFileId: '/',
        fileId: 'FuR4D61uTT5bQEOB2pt5GwayDNk2ik1mW',
        type: 'file',
        fileName: 'panel-probe.txt',
        rapidUpload: false,
        uploadId: '2~qkl9PoEfEL5_KckuyVzeF1mi7R4QNwm',
        partInfos: [
          { partNumber: 1, partSize: null, uploadUrl: 'https://hcyykj-eos-hhht5-01.eos.huhehaote-8.cmecloud.cn/x?partNumber=1' },
        ],
      },
    }),
  );
  assert.equal(real.ok, true, real.error);
  assert.ok(real.created!.uploadUrl.includes('cmecloud.cn'), '地址要从 partInfos[0] 里取出来');
  assert.equal(real.created!.fileId, 'FuR4D61uTT5bQEOB2pt5GwayDNk2ik1mW');
  assert.equal(real.created!.uploadId, '2~qkl9PoEfEL5_KckuyVzeF1mi7R4QNwm');
  // 存储主机不在应带凭据的域里 ⇒ 凭据不会跟着上对象存储
  assert.equal(sendsAuthorizationTo(real.created!.uploadUrl), false);
});

test('① 的响应解析：正常 / 秒传（不用 PUT）/ 缺件 / 错码', async () => {
  const ok = parseCreate(
    JSON.stringify({ code: 0, data: { fileId: 'F', uploadId: 'U', partInfos: [{ uploadUrl: 'https://s/k' }], rapidUpload: false } }),
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.created!.fileId, 'F');
  assert.equal(ok.created!.rapidUpload, false);
  // 秒传：没有 uploadId/uploadUrl 也**算成功**（那一枪不用发了）
  const rapid = parseCreate(JSON.stringify({ code: 0, data: { fileId: 'F', rapidUpload: true } }));
  assert.equal(rapid.ok, true);
  assert.equal(rapid.created!.rapidUpload, true);
  // 非秒传但缺 url ⇒ 失败（别拿空串去 PUT）
  assert.equal(parseCreate(JSON.stringify({ code: 0, data: { fileId: 'F', rapidUpload: false } })).ok, false);
  assert.equal(parseCreate(JSON.stringify({ code: 0, data: {} })).ok, false);
  assert.equal(parseCreate(JSON.stringify({ code: 400 })).ok, false);
  const authFail = parseCreate(JSON.stringify({ code: '04000005' }));
  assert.equal(authFail.ok, false);
  assert.match(authFail.error ?? '', /认证失败.*Authorization/);
  assert.equal(parseCreate('不是 JSON').ok, false);
});

test('③ 的体是 4 键；判据看 code', async () => {
  const body = JSON.parse(completeBody('F', 'U', 'H')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ['contentHash', 'contentHashAlgorithm', 'fileId', 'uploadId']);
  assert.equal(body.contentHashAlgorithm, 'SHA256');
  const req = buildCompleteRequest('F', 'U', 'H');
  assert.ok(req.url.endsWith('/hcy/file/complete'));
  assert.equal(parseComplete('{"code":0}').ok, true);
  assert.equal(parseComplete('{"code":"0000"}').ok, true);
  assert.equal(parseComplete('{"code":9}').ok, false);
  assert.equal(parseComplete('{}').ok, true, '没有 code 就按成功（这一族如此）');
});

test('`contentHash` 与 sha256 同源（夹具与日志要能复现）', async () => {
  const bytes = deterministicFile('seed', 32);
  assert.equal(contentHashOf(bytes), sha256Hex(bytes));
  assert.equal(bytes.length, 32);
  // 确定：同 seed 两次一样（这样夹具可复现 —— 刻意不用随机）
  assert.deepEqual(Array.from(deterministicFile('s', 8)), Array.from(deterministicFile('s', 8)));
  assert.notDeepEqual(Array.from(deterministicFile('a', 8)), Array.from(deterministicFile('b', 8)));
});

test('⚠ `deterministicFile` **不许产出 NUL**（体当字符串过宿主，NUL 会截断 ⇒ 403）', async () => {
  for (const n of [1, 8, 256, 1024]) {
    const b = deterministicFile('seed', n);
    assert.equal(b.length, n);
    assert.equal(b.includes(0), false, `${n} 字节里有 NUL`);
    for (const v of b) assert.ok(v >= 0x21 && v <= 0x7e, `字节 ${v} 不在可打印范围`);
  }
  // 仍然是确定的
  assert.deepEqual(Array.from(deterministicFile('s', 16)), Array.from(deterministicFile('s', 16)));
  assert.notDeepEqual(Array.from(deterministicFile('a', 16)), Array.from(deterministicFile('b', 16)));
});

test('`latin1FromBytes`：每字符一字节，且**大体不炸**（沙箱里 apply 十万实参抛 RangeError）', async () => {
  const big = new Uint8Array(100_000);
  for (let i = 0; i < big.length; i += 1) big[i] = i & 0xff;
  const s = latin1FromBytes(big);
  assert.equal(s.length, big.length);
  assert.equal(s.charCodeAt(0), 0);
  assert.equal(s.charCodeAt(255), 255);
  assert.equal(s.charCodeAt(65_537), 65_537 & 0xff);
  assert.equal(latin1FromBytes(new Uint8Array(0)), '');
});

test('渠道是枚举的两个真值（没有"未识别走 web 兜底"那一档）', async () => {
  assert.equal(CHANNEL_ANDROID, '10000023');
  assert.equal(CHANNEL_PC, '10200153');
});


test('⚠ 快照 createSnapshot：体 7 键，partInfos 没有 parallelHashCtx', async () => {
  const body = JSON.parse(
    snapshotCreateBody({
      fileExtension: 'zip',
      count: 1,
      size: 22,
      contentHash: 'H',
      timestampMs: 123,
    }),
  ) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), [
    'contentHash',
    'contentHashAlgorithm',
    'count',
    'fileExtension',
    'partInfos',
    'size',
    'timestamp',
  ]);
  assert.equal(body.contentHashAlgorithm, HASH_ALGORITHM);
  assert.deepEqual(body.partInfos, [{ partNumber: 1, partSize: 22 }]);
  const req = buildSnapshotCreateRequest({
    fileExtension: 'zip',
    count: 1,
    size: 22,
    contentHash: 'H',
    timestampMs: 123,
  });
  assert.equal(req.method, 'POST');
  assert.match(req.url, /\/hcy\/backup\/createSnapshot$/);
  assert.equal(req.headers['x-yun-api-version'], 'v2');
});

test('快照 create 解析：三格必须齐；complete 的 data:null 也算成功', async () => {
  const create = parseSnapshotCreate(
    JSON.stringify({
      code: '0000',
      data: { fileId: 'S', uploadId: 'U', rapidUpload: false, partInfos: [{ uploadUrl: 'https://s/x' }] },
    }),
  );
  assert.equal(create.ok, true, create.error);
  assert.equal(create.created?.fileId, 'S');
  const bad = parseSnapshotCreate(JSON.stringify({ code: '0000', data: { fileId: 'S', rapidUpload: false } }));
  assert.equal(bad.ok, false, '缺 uploadId/uploadUrl 必须报错');
  assert.equal(parseSnapshotComplete(JSON.stringify({ code: '0000', data: null })).ok, true);
  assert.equal(parseSnapshotComplete(JSON.stringify({ code: '500', data: null })).ok, false);
});

test('快照 PUT：op 0/0（不是照片的 2/200）', async () => {
  const { req } = buildPutRequest('https://s/x', new Uint8Array([1]), 'snapshot');
  assert.equal(req.headers['x-yun-op-type'], '0');
  assert.equal(req.headers['x-yun-sub-op-type'], '0');
});

test('⚠ create 的 exist：true=用户的 / false=本插件生成的 / null 看有没有新上传会话', async () => {
  const base = { fileId: 'F', uploadId: 'U', rapidUpload: false, partInfos: [{ uploadUrl: 'https://s/x' }] };
  const own = parseCreate(JSON.stringify({ code: 0, data: { ...base, exist: false } }));
  assert.equal(own.created?.ownedByUs, true);
  const user = parseCreate(JSON.stringify({ code: 0, data: { ...base, exist: true } }));
  assert.equal(user.created?.ownedByUs, false);
  const nil = parseCreate(JSON.stringify({ code: 0, data: { ...base, exist: null } }));
  assert.equal(nil.created?.ownedByUs, true, 'null + 新上传会话 ⇒ 本插件生成的');
  const none = parseCreate(JSON.stringify({ code: 0, data: { fileId: 'F', rapidUpload: true, exist: null } }));
  assert.equal(none.created?.ownedByUs, undefined, '没有 uploadId 就判不了，按不删');
});

test('⚠ 自己签名的主机连注入都没有（PE 上报）', async () => {
  // 故障现场：每趟每号一条 debug
  //   `邮件已发送到 …（PE 上报 ：请求没发出去：串号：这个请求带了别的账号的 Authorization）`
  // `pesupport.mail.10086.cn` 落在 `mail.10086.cn` 后缀里，但它的
  // `Authorization: Basic <md5(时间戳+PE_SECRET)>` 是 PE 自己的签名，与账号无关。
  //
  // 注意：**只有这一台**。`ai.yun.139.com` 虽然也有自己的票，但它必须照常注入
  // （aiTools 靠它补账号 `auth`）—— 见下一条。
  const { sendsAuthorizationTo } = await import('../src/mcloud/cloudUpload.ts');
  assert.equal(sendsAuthorizationTo('https://pesupport.mail.10086.cn/logreport/s'), false);
  // 真账号主机照旧要带凭据（别把闸门一起松掉）
  assert.equal(sendsAuthorizationTo('https://m.mcloud.139.com/ycloud/x'), true);
  assert.equal(sendsAuthorizationTo('https://yun.139.com/x'), true);
  assert.equal(sendsAuthorizationTo('https://mail.10086.cn/x'), true);
  assert.equal(sendsAuthorizationTo('https://feixin.10086.cn/x'), true);
});

test('⚠ 注入 与 比对 是两件事：ai.yun.139.com 要注入，但不比对', async () => {
  // 同一个主机上住着两种请求，答案不同：
  // · aiTools（`/api/image/*`）：**不带** Authorization，靠传输层注入账号 `auth`；
  // · AI 对话（`/api/outer/assistant/chat/v2/add`）：带 `Basic mobile:号:<AI token>`，
  //   那个 token 是 `queryUserToken` 当场换的，与账号 `auth` **不同名但同一个号**。
  //
  // 一刀切的两种错法：
  // · 整个主机不注入 ⇒ aiTools 回 `01000002 鉴权失败`；
  // · 整个主机不比对 ⇒ 掩盖不了任何问题，但也没必要（它是同一个号）。
  const { sendsAuthorizationTo, skipsAuthCompare, authorizeRequest } = await import(
    '../src/mcloud/cloudUpload.ts'
  );
  const AUTH = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOnRr';
  const AI_TOOLS = 'https://ai.yun.139.com/api/image/avatar/cartoon';
  const AI_CHAT = 'https://ai.yun.139.com/api/outer/assistant/chat/v2/add';

  // ① aiTools 不带 Authorization ⇒ 注入
  assert.equal(sendsAuthorizationTo(AI_TOOLS), true, '要注入');
  assert.equal(skipsAuthCompare(AI_TOOLS), true, '但也不比对（同一主机）');
  const r1 = authorizeRequest({ url: AI_TOOLS, method: 'POST', headers: {} as Record<string, string> }, AUTH);
  assert.equal(r1.headers['Authorization'], AUTH, 'aiTools 必须拿到账号 auth');

  // ② AI 对话带自己的票 ⇒ 不抛串号，也不被覆盖
  const own = 'Basic bW9iaWxlOjEzODAwMDAwMDAwOkFJ';
  const r2 = authorizeRequest({ url: AI_CHAT, method: 'POST', headers: { Authorization: own } }, AUTH);
  assert.equal(r2.headers['Authorization'], own, '它自己的票要留着');

  // ③ PE 上报：连注入都没有
  assert.equal(sendsAuthorizationTo('https://pesupport.mail.10086.cn/logreport/s'), false);

  // ④ 隔离没松：真账号主机上带别人的票必须被**换成本账号的**
  assert.equal(skipsAuthCompare('https://m.mcloud.139.com/ycloud/x'), false);
  const swapped = authorizeRequest(
    { url: 'https://m.mcloud.139.com/ycloud/x', method: 'GET', headers: { Authorization: 'Basic OTHER' } },
    AUTH,
  );
  assert.equal(swapped.headers['Authorization'], AUTH, '别人的票必须被换掉（不是抛错，是根本发不出去）');
});
