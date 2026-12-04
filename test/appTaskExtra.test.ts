// 专用动作的纯解析层 —— 没有网络也能钉住形状。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  firstField,
  mailCode,
  parseLinkIds,
  parseMailSession,
  parseQueryUserToken,
  parseSse,
  peActiveReportRequest,
} from '../src/mcloud/tasks/appTaskExtra.ts';
import { desEncryptBase64 } from '../src/crypto/des.ts';

test('getOutLink：收集 linkID（深一层也收）', async () => {
  const body = JSON.stringify({
    code: '0',
    data: { getOutLinkRes: { getOutLinkResSet: [{ linkID: 'a' }, { linkID: 'b' }] } },
  });
  assert.deepEqual(parseLinkIds(body), ['a', 'b']);
  assert.deepEqual(parseLinkIds('{}'), []);
  assert.deepEqual(parseLinkIds('not json'), []);
});

test('firstField：XML 属性式与 JSON 式两种都收', async () => {
  assert.equal(firstField('<string name="mid">123</string>', 'mid'), '123');
  assert.equal(firstField('{"mid":"456"}', 'mid'), '456');
  assert.equal(firstField('<string name="mid"></string>', 'mid'), undefined);
  assert.equal(firstField('{}', 'mid'), undefined);
});

test('mailCode：只有 S_OK 算成', async () => {
  assert.equal(mailCode('{"code":"S_OK"}').ok, true);
  assert.equal(mailCode('{"code":"E_FAIL","summary":"x"}').ok, false);
  assert.equal(mailCode('not json').ok, false);
});

test('queryUserToken：只取字段，不再派生 Authorization（整串从 store 读）', async () => {
  // `Authorization` 从登录起就整串存在 store 里；这里再去 DES 解 `account` 重拼一遍，
  // 只会多出一个「手机号解不出来 ⇒ 整个 AI 任务判死」的失败点，而那段手机号
  // 只是身份声明（上游未登录时自己发的就是 `mobile:(null):(null)`）。
  const body = JSON.stringify({ var: { data: { data: { account: 'X', token: 'T', userDomainId: 'D' } } } });
  const t = parseQueryUserToken(body);
  assert.ok(t);
  assert.equal(t!.token, 'T');
  assert.equal(t!.userDomainId, 'D');
  assert.equal(parseQueryUserToken('{}'), undefined);
});

test('SSE：收 flowResult.outContent，事件数为 0 视为没成', async () => {
  const body = 'data: {"data":{"flowResult":{"outContent":"你"}}}\n\ndata: {"data":{"outContent":"好"}}\n\n';
  const r = parseSse(body);
  assert.equal(r.events, 2);
  assert.equal(r.text, '你好');
  const empty = parseSse('');
  assert.equal(empty.events, 0);
  assert.equal(empty.text, '');
  // 注意：光有 events 没用：故障现场 只印得出「events=1」，说不出为什么没内容。
  // 信封里的 code/message 要留下来（Rust 的 `SseChat` 就是这么留的）。
  const err = parseSse('data: {"code":"40000001","message":"内容审核未通过"}\n\n');
  assert.equal(err.events, 1);
  assert.equal(err.text, '');
  assert.equal(err.code, '40000001');
  assert.equal(err.message, '内容审核未通过');
});

test('parseMailSession：必须同时有 sid/rmkey', async () => {
  assert.deepEqual(parseMailSession('{"var":{"sid":"s","rmkey":"r"}}'), { sid: 's', rmkey: 'r' });
  assert.equal(parseMailSession('{"var":{"sid":"s"}}'), undefined);
  assert.equal(parseMailSession('{}'), undefined);
});

test('PE 活跃上报（1004 发邮件后的那一枪）：头/体照参考实现', async () => {
  // 故障现场：光"发信 + 打卡"，1004 一直停在第 1 步；补上这一枪才翻 FINISH。
  // 参考实现把体 gzip 了，插件发明文 —— 验证同一个口回 S_OK（见函数注释）。
  const req = peActiveReportRequest({ sid: 'S1', rmkey: 'R1' }, 'CG1', Date.UTC(2026, 10, 1, 6, 30, 0));
  assert.equal(req.method, 'POST');
  assert.ok(req.url.startsWith('https://pesupport.mail.10086.cn/logreport/s?func=user:activeAction'));
  assert.ok(req.url.includes('sid=S1'));
  assert.ok(req.url.includes('cguid=CG1'));
  assert.match(req.headers['Authorization'] ?? '', /^Basic [0-9a-f]{32}$/);
  assert.equal(req.headers['Cookie'], 'RMKEY=R1');
  const body = JSON.parse(req.body ?? '{}') as { body?: { logDatas?: { eventType?: string; eventTime?: string }[] } };
  assert.equal(body.body?.logDatas?.[0]?.eventType, '3', 'eventType 3 = 发邮件');
  assert.equal(body.body?.logDatas?.[0]?.eventTime, '2026-11-01 14:30:00', '东八区墙钟');
});

test('firstField：键是**单引号**也要认（1029 账单的 mid 就长这样）', async () => {
  // 验证 `mbox:searchMessages`：{'code':'S_OK','var':[{'mid':"d4864e…",…}]}
  // 只认 `"mid":"…"` 的话账单那条永远"取不到 mid"。
  const body = "{'code':'S_OK','var':[{'mid':\"d4864e05ed3c2dcf00000001\",'fid':1}]}";
  assert.equal(firstField(body, 'mid'), 'd4864e05ed3c2dcf00000001');
  // 标准 JSON 与 XML 那两种老形状照旧
  assert.equal(firstField('{"mid":"abc"}', 'mid'), 'abc');
  assert.equal(firstField('<object><string name="mid">xyz</string></object>', 'mid'), 'xyz');
});

test('firstField：值里带撇号不能截半截、无引号值要认、XML 要 trim', async () => {
  assert.equal(firstField('{"subject":"it\'s mine","mid":"a"}', 'subject'), "it's mine");
  assert.equal(firstField('{\'mid\':"abc"}', 'mid'), 'abc');
  // 参考实现的第三支：值不带引号（实拍的壳混着用）
  assert.equal(firstField('{"mid":12345,"fid":1}', 'mid'), '12345');
  assert.equal(firstField('<string name="mid"> 123 </string>', 'mid'), '123');
});

test('mailCode：值里带撇号也要认 S_OK；0000 不算成（参考实现只认 S_OK）', async () => {
  assert.deepEqual(mailCode("{'code':'S_OK','summary':\"can't\"}").ok, true);
  assert.equal(mailCode('{"code":"0000"}').ok, false, '0000 不是 S_OK');
  assert.equal(mailCode("{'code':'E_FAIL','summary':'boom'}").ok, false);
  assert.match(mailCode('not json at all').summary, /响应不是 JSON/);
});

test('⚠ queryUserToken 解析失败时要说清是哪一种（形状 / 字段空 / 解不出手机号）', async () => {
  const { diagnoseQueryUserToken, parseQueryUserToken } = await import('../src/mcloud/tasks/appTaskExtra.ts');
  // 原来三种原因挤在同一句「没给全 account/token 或解不出手机号」，
  // 排查时看不出方向：形状不对要改解析，字段空要看上游，解不出要看密钥。
  const flat = JSON.stringify({ var: { data: { account: 'AAAA', token: 'T' } } });
  assert.equal(parseQueryUserToken(flat), undefined, '平铺形状当前解析不了');
  assert.match(diagnoseQueryUserToken(flat), /平铺在 var\.data 上/, '要说清是形状问题');

  const noVar = JSON.stringify({ result: {} });
  assert.match(diagnoseQueryUserToken(noVar), /没有 var/);

  const notJson = '<html>busy</html>';
  assert.match(diagnoseQueryUserToken(notJson), /不是 JSON/);

  const emptyAcc = JSON.stringify({ var: { data: { data: { account: '', token: 'T' } } } });
  assert.match(diagnoseQueryUserToken(emptyAcc), /account 长度 0/, '要说清哪个字段空');

  // 密文但不解不出：报长度不对，不报明文
  const bad = JSON.stringify({ var: { data: { data: { account: 'AAAA', token: 'T' } } } });
  assert.match(diagnoseQueryUserToken(bad), /解不出/);

  // 诊断**不许把密文/凭据写进日志**
  const secret = JSON.stringify({ var: { data: { data: { account: 'SECRETCIPHER', token: 'SECRETTOKEN' } } } });
  const d = diagnoseQueryUserToken(secret);
  assert.ok(!d.includes('SECRETCIPHER'), '不许回显 account 密文');
  assert.ok(!d.includes('SECRETTOKEN'), '不许回显 token');
});
