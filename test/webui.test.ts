// 插件界面（`webui/index.html` + `app.js` + `style.css`）的**静态**一致性。
//
// # 守的是哪几类错
//
// ① **id 对不上**。`app.js` 里到处是 `$('some-id')`（= `document.getElementById`）。
// 一旦 id 写错（改名、复制粘贴、大小写），浏览器里**不报错、不白屏** ——
// 只是那一段渲染静默不生效（例如「今天跑了吗」那行永远是空的）。
// 这种错在仓库里没有任何测试看得见（面板只检查自己的 web 资产，插件界面归插件管）。
//
// ② **按钮没挂处理器**。挂错了点下去没反应 —— 而「点了没反应」正是用户
// 抱怨过的现象之一（旧版二十几个按钮各写一遍，有的忘了绑）。
//
// ③ **样式里的孤儿 id 选择器**（改名留下的死规则）。
//
// ④ **界面又开始一个区块一个接口**。这一条是**设计约束**，不是卫生问题：
// 旧版每块各有各的加载/错误状态，用户看到「有的块有数、有的块空着、
// 有的块报错」，而没人知道该看哪个。读数必须**只走一个**聚合接口。
//
// ⑤ **菜单栏与区块一一对应**。七个词、七块、一次一块 —— 这是「极简界面」
// 那条需求的结构本身。少一块就是有东西用户点不到；多一块就是有东西
// 没进菜单（等于藏起来了，正是旧版「高级」开关的毛病）。
//
// 语法/渲染本身**测不了**（要 DOM）—— 这一点如实写在这里，不假装覆盖到了。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dailySource, exchangeSource, liveSource, routesSource, taskSource } from './helpers.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const dir = new URL('../webui/', import.meta.url);
const html = readFileSync(new URL('index.html', dir), 'utf8');
const js = readFileSync(new URL('app.js', dir), 'utf8');
const css = readFileSync(new URL('style.css', dir), 'utf8');

/** 读一份 src 下的源码（日志/触发这些事发生在后端那侧）。 */
const srcOf = (rel: string) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

/**
 * 去掉注释后的 HTML。
 * 必须去掉这一版 index.html 的开头有一大段**解释旧版哪里难用**的注释，
 * 里面会提到「高级」开关、「推进一步」这些**被删掉的**词。
 * 不剥注释的话，那些断言会被自己的文档判红 —— 早期实现曾因此出错。
 */
function stripComments(t: string): string {
  return t.replace(/<!--[\s\S]*?-->/g, '');
}


/** 一个文件里出现的所有 `id="x"`（模板串里也算 —— 那是运行时会插进 DOM 的）。 */
function idsIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/id="([A-Za-z0-9_-]+)"/g)) out.add(m[1] as string);
  return out;
}

/** `app.js` 里所有 `$('x')` 取用的 id。 */
function idsUsed(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)) out.add(m[1] as string);
  return out;
}

// ① id 对得上

test('`app.js` 取用的每个 id 都真的存在（写错 = 那段渲染静默不生效）', async () => {
  const declared = idsIn(html);
  const dynamic = idsIn(js);
  const used = [...idsUsed(js)].sort();
  assert.ok(used.length > 10, `取用的 id 太少了（${used.length}）—— 是不是正则没跟上写法？`);
  const missing = used.filter((id) => !declared.has(id) && !dynamic.has(id));
  assert.deepEqual(
    missing,
    [],
    `这些 id 在 index.html 与 app.js 的模板串里都找不到：${missing.join(', ')}`,
  );
});

// ② 按钮都挂了处理器

test('界面里挂的按钮都有对应的处理器（挂错 = 点了没反应）', async () => {
  const buttons = [...html.matchAll(/<(button|input|textarea)[^>]*id="([A-Za-z0-9_-]+)"/g)].map(
    (m) => m[2] as string,
  );
  const unbound = buttons.filter((id) => !js.includes(`$('${id}')`));
  assert.deepEqual(unbound, [], `这些控件在 app.js 里从没被取用过：${unbound.join(', ')}`);
});

test('⚠ 每个按钮都**真的挂上了**处理器（不只是被 `$()` 取用过）', async () => {
  // 旧版的问题不是"有按钮没绑"，而是"绑了但点了没反应"。
  // 所以判据要比"被取用过"更严：必须在 `addEventListener` 里出现过。
  const buttons = [...stripComments(html).matchAll(/<button[^>]*id="([A-Za-z0-9_-]+)"/g)].map(
    (m) => m[1] as string,
  );
  assert.ok(buttons.length >= 15, `按钮太少了（${buttons.length}）—— 是不是正则没跟上？`);
  const unhandled = buttons.filter((id) => !js.includes(`$('${id}').addEventListener`));
  assert.deepEqual(unhandled, [], `这些按钮没有 addEventListener：${unhandled.join(', ')}`);
});

test('数据页「刷新」强取，自动进页走缓存', async () => {
  const js = srcOf('webui/app.js');
  assert.ok(/async function fetchBeans\(force = false\)/.test(js), 'fetchBeans 要能区分强刷');
  assert.ok(/refresh=1/.test(js), '刷新要带 refresh=1');
  assert.ok(/当前 \$\{esc\(bal\)\} 豆/.test(js), '每行要显示当前余额');
  assert.ok(/来自缓存/.test(js), '命中缓存要说明');
});

test('⚠ 每个动作都走 `act(...)`（统一提示 + 失败可见 + 之后重画）', async () => {
  // 旧版每个按钮各写一遍 try/catch + 提示 + 刷新，于是有的忘了刷新
  // （点了没反应）、有的错误只 console.log（用户看不见）。
  // `act()` 是那个统一包装 —— 绕开它的按钮会重新长出那些毛病。
  // 注意：要容忍换行：多数写法是 `(e) =>\n  act(...)`，用 `=> act(` 会只数到 1 个
  const viaAct = (js.match(/=>\s*act\(/g) ?? []).length;
  const listeners = (js.match(/\.addEventListener\('click'/g) ?? []).length;
  assert.ok(viaAct >= 12, `只有 ${viaAct} 个按钮走了 act()（共 ${listeners} 个 click 监听）`);
  // `act` 本身要保证"失败看得见"：catch 里必须 toast 且标红
  const body = js.slice(js.indexOf('async function act('), js.indexOf('async function act(') + 700);
  assert.ok(/catch \(e\)/.test(body), 'act 里没有 catch ⇒ 失败会静默');
  // 注意：别用 `toast\([^)]*true\)`：`toast(String(...), true)` 里那个 `)`
  // 会先把 `[^)]*` 截断，于是明明标红了也判成没标红。
  assert.ok(/, true\)/.test(body), 'act 的 catch 没标红 ⇒ 用户以为成功了');
  assert.ok(/await load\(\)/.test(body), 'act 之后没重画 ⇒ 用户看不到变化');
});

// ③ 样式没有孤儿 id

test('⚠ 页面用到的每个类都有定义（面板那份或自己那份）—— 删规则不留死角', (t) => {
  // 该断言覆盖界面采用主面板设计体系后的行为。
  //
  // 为什么必须有一条：**删掉一条类规则比删掉一条 id 规则更危险**。
  // id 写错上面那条测试会红；类名写错/规则被删，浏览器**不报错、不白屏**，
  // 只是那一段变成"没有样式的裸内容" —— 并出现样式缺失。
  // 交接时最容易发生的正是这件事：别人把"和主面板重复的规则"清掉，
  // 而某个类面板**并没有**提供（比如面板只有 `.dialog`，没有 `.modal`）。
  //
  // 判据：页面上出现的每个类，要么在主面板的 `theme.css` / `components.css` 里，
  // 要么在自己的 `style.css` 里。两份都找不到 = 这个类渲染出来是裸的。
  // 只认**新面板** panel-llrt 的 `/app.css`（token + 组件唯一来源）。
  // 旧面板的 theme.css/components.css 已不再支持（「不需要老面板兼容」）。
  const panelFile = new URL('../../panel-llrt/web/app.css', import.meta.url);
  let panel = '';
  try {
    panel = readFileSync(panelFile, 'utf8');
  } catch {
    // 插件仓库要能**单独**测。面板仓库不在旁边时跳过这一条，而不是判红 ——
    // 判红的话，任何人克隆这一个仓库都会看到一条与他无关的失败。
    t.skip('旁边没有 panel-llrt 仓库，跳过');
    return;
  }

  const used = new Set<string>();
  // 注意：只扫**完整的静态 class 属性**（`class="a b c"`）。带 `${…}` 或字符串拼接的
  // （`'<span class="ms-tag' + (cls ? …) + '">'`）会把 `+`、`cls` 这种碎片当成类名 ——
  // 那是解析噪音，不是"用了却没定义"。
  /** 把一段 class 串拆成类名。 */
  const addClasses = (raw: string) => {
    for (const c of raw.split(/\s+/)) {
      // 注意：模板串里的 `${…}` 要整个扔掉再拆：`class="card-title${x.disabled ? ' is-off' : ''}"`
      // 直接按空白拆得到的是一堆 `':'` / `"is-off'"` 这种碎片
      // （第一次跑就是这么红的，五条"不存在的类"全是正则本身造出来的）。
      if (!c || c.includes('$') || /['"{}():]/.test(c)) continue;
      used.add(c);
    }
  };
  const collect = (text: string) => {
    // 注释里的类名不算：那是文档。`<!-- -->` 与 `/* */` 都剥掉。
    const body = text.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    // 只收静态字面量：含 `${` 或 `'` 的是 JS 拼出来的片段，拆出来的 `+`/`cls` 是噪音
    for (const m of body.matchAll(/class="([^"$']+)"/g)) {
      addClasses((m[1] as string).replace(/\$\{[^}]*\}/g, ' '));
    }
    // `el('button', 'btn ghost')` / `classList.toggle('is-on', …)` 这类写法
    for (const m of body.matchAll(/el\('[a-z]+', '([^']+)'/g)) addClasses(m[1] as string);
    for (const m of body.matchAll(/classList\.(?:add|toggle|remove)\('([A-Za-z0-9_-]+)'/g)) {
      used.add(m[1] as string);
    }
    for (const m of body.matchAll(/className = '([^']+)'/g)) addClasses(m[1] as string);
  };
  collect(html);
  collect(js);

  const defines = (cls: string, text: string) =>
    new RegExp(`\\.${cls.replace(/[-]/g, '\\-')}(?![\\w-])`).test(
      text.replace(/\/\*[\s\S]*?\*\//g, ''),
    );

  const missing = [...used].filter((c) => !defines(c, css) && !defines(c, panel)).sort();
  assert.ok(used.size > 40, `只找到 ${used.size} 个类 —— 是不是提取正则没跟上写法？`);
  assert.deepEqual(
    missing,
    [],
    `这些类在面板的 CSS 与本页的 CSS 里都没有定义（渲染出来是裸的）：${missing.join(', ')}`,
  );
});

test('样式表里没有指向不存在 id 的孤儿规则（改名留下的死规则）', async () => {
  const declared = idsIn(html);
  const dynamic = idsIn(js);
  // 注意：必须把**十六进制色值**排掉：`#fff` / `#0969da` 与 id 选择器长得一样，
  // 不排的话每一条颜色都会变成一条"孤儿 id"（早期实现就是这样红的）。
  const isHex = (t: string) => /^[0-9a-fA-F]{3,8}$/.test(t) && /^[0-9a-fA-F]*[0-9a-fA-F]/.test(t);
  const idSelectors = [...css.matchAll(/#([A-Za-z0-9_-]+)/g)]
    .map((m) => m[1] as string)
    .filter((t) => !isHex(t));
  const orphan = [...new Set(idSelectors)].filter((id) => !declared.has(id) && !dynamic.has(id));
  assert.deepEqual(orphan, [], `样式里引用了不存在的 id：${orphan.join(', ')}`);
});

// ④ 读数只走一个接口

test('⚠ 读数**只走一个**聚合接口（一个区块一个接口会让用户不知道看哪个）', async () => {
  assert.ok(js.includes("api('/readings')"), '读数的入口必须是 `/readings`');
  // 旧版那些「一个区块一个接口」的读数调用不许回来
  const banned = ['/api/live', '/api/matrix', '/api/exchange', '/api/groups', '/api/h5', '/caps'];
  for (const b of banned) {
    assert.ok(
      !js.includes(`api('${b}'`),
      `读数不许再直接调 \`${b}\` —— 它要么并进 /readings，要么是动作（用 write 的那种）`,
    );
  }
});

test('动作接口都是**写**（带 `x-panel: 1`），否则会被面板挡成 403', async () => {
  // 面板的写路由要求这个头（防跨站请求伪造）。忘了的表现是 403 加一句
  // 「写接口要求请求头 x-panel: 1」—— 不是静默失败，但用户看不懂。
  const posts = [...js.matchAll(/method: 'POST'/g)].length;
  assert.ok(posts >= 6, `写动作太少了（${posts} 个）—— 是不是有按钮没接上？`);
  // 头本身由面板的 PanelUI.api 补（`write: true` → `x-panel: 1`）。
  // 仓库要保证的是：`call()` 把 write 原样透传过去 —— 丢了它，写动作就变 403。
  assert.ok(
    /PanelUI\.api\(url, \{ method, body, write/.test(js),
    '`call()` 要把 write 透传给 PanelUI.api（它负责补 `x-panel: 1`）',
  );
});

// ⑤ 菜单栏与区块一一对应

test('⚠ 菜单栏七块，与七个区块一一对应（少一块 = 用户点不到）', async () => {
  // 导航改用面板的分段控件（`.seg-item` + `aria-pressed`），不再自造下划线 tabs
  const items = [...html.matchAll(/class="seg-item[^"]*" (?:type="button" )?data-block="([a-z]+)"/g)].map(
    (m) => m[1] as string,
  );
  // 注意：「设置」「推送」入口已删除；「领奖」覆盖待领取奖品 → 点击领取 → 短信验证码；
  // 「调试」只运行某一任务族或单个账号，供测试使用。
  assert.deepEqual(
    items,
    ['account', 'daily', 'exchange', 'live', 'prizes', 'data', 'debug'],
    '菜单栏的顺序与名字就是用户看到的全部区块，别随手改',
  );
  for (const name of items) {
    assert.ok(html.includes(`id="block-${name}"`), `菜单里有「${name}」，但没有对应的区块`);
  }
  // 反向：不能有区块没进菜单（那等于藏起来了 —— 正是旧版「高级」开关的毛病）
  const blocks = [...html.matchAll(/class="block[^"]*" id="block-([a-z]+)"/g)].map(
    (m) => m[1] as string,
  );
  assert.deepEqual(blocks.sort(), items.slice().sort(), '有区块没进菜单（等于藏起来了）');
});

test('⚠ 界面上没有「设置」页，也没有那六个地址口子（那是搭测试环境的东西）', async () => {
  // 验证：「彻底清空设置页面，这些 mock 内容压根不能交给用户使用，
  // 用户看不懂，还会导致一堆问题」。删的是**界面**；`/config` 那条路由还在
  // （e2e 靠它把基址指到 mock），只是不再从界面上暴露。
  const h = stripComments(html);
  for (const gone of ['block-settings', 'data-block="settings"']) {
    assert.ok(!h.includes(gone), `「${gone}」跟着设置页一起删了，别再加回来`);
  }
  // 注意：用 `id="cfg-` 这个前缀而不是逐个 id：设置页那一整族的 id 都是 `cfg-*`，
  // 漏一个就是漏一个口子。**别写成 `'cfg-save'`** —— 账号卡片那个弹窗里有
  // `acct-cfg-save`，子串会撞上（早期实现就是这么误报的）。
  assert.ok(!/id="cfg-/.test(h), '设置页那一族的 id（`cfg-*`）不该再出现在界面上');
  assert.ok(!/id="selftest-run"/.test(h), '「跑自检」是装机器的人看的，不该在用户界面上');
  // app.js 里也不许再引用那些 id（引用了 = 那段渲染静默不生效）
  assert.ok(!/\$\('cfg-/.test(js), 'app.js 还在取用 `cfg-*` 那些 id');
  assert.ok(!/\$\('selftest-/.test(js), 'app.js 还在取用自检那几个 id');
  // 「账号配置」那个跳设置页的按钮也得走 —— 留着就是个跳空的死按钮
  assert.ok(!h.includes('acct-config'), '「账号配置」跳的是设置页，它跟着一起删');
});

test('⚠ 没有「高级」开关（藏东西让人怀疑"是不是有更重要的没显示"）', async () => {
  const h = stripComments(html);
  // 注意：判据是「**有没有那个开关**」，不是「有没有那个词」：
  // （原来「设置」页里有一句用户可见的好句子——「所有口子都平铺在这里 ——
  // 没有藏在「高级」里的东西」——断言"不许出现这个词"会把那句话也判红；
  // 那一页现在整个删了，所以这里只剩"别让开关回来"这一半。）
  const buttonTexts = [...h.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) =>
    (m[1] as string).trim(),
  );
  assert.ok(!buttonTexts.includes('高级'), `不许再有「高级」按钮，实际按钮：${buttonTexts.join(' / ')}`);
  assert.ok(!/adv-toggle/.test(h), '旧的 adv-toggle 按钮要删掉');
  // 也不许有 `hidden` 的整块被开关控制（藏东西的另一种写法）
  assert.ok(!/data-adv|toggle-adv/.test(h), '不许再有「高级」那种折叠开关');
});

test('⚠ 没有「推进一步」那种给面板用的按钮（任务是**一次跑完**的）', async () => {
  const h = stripComments(html);
  for (const bad of ['推进一步', '走一步', '算一次', '现在探一次', '只验证']) {
    assert.ok(!h.includes(bad), `「${bad}」是给旧状态机用的按钮文案，用户看不懂也不该点`);
  }
  // 日常 / 直播各有一个「跑一次」入口；兑换的手动动作在清单行里（立即兑换），
  // 页面不再铺一颗干跑按钮。
  for (const id of ['daily-run', 'live-run']) {
    assert.ok(html.includes(`id="${id}"`), `缺 ${id}`);
  }
  assert.ok(!html.includes('id="ex-run"'), '兑换页不再有干跑按钮');
});

test('⚠ 奖品清单旁边就有「读一次」（提示答应的事要在原地兑现）', async () => {
  const h = stripComments(html);
  // 标题行的形状：`.row.between` 里左边是 `h3`、右边那颗按钮
  assert.ok(
    /<div class="row between">\s*<h3 class="h3">奖品清单<\/h3>\s*<button[^>]*id="ex-read"[^>]*>读一次<\/button>/s.test(h),
    '「奖品清单」那一行要带「读一次」',
  );
  // 注意： 换了绑法：这一颗不再走干跑，改成与上面「刷新清单」**同一枪**（只读清单）。
  // 原来绑 `tryExchange` 是因为那时**没有**只读清单的入口；现在有了（`/exchange/picks`），
  // 而干跑会把余额 / 预热 / 取题一起打出去 —— "看一眼清单"不该惊动整条链。
  assert.ok(
    /\$\('ex-read'\)\.addEventListener[\s\S]{0,160}refreshPicks/.test(js),
    'ex-read 要绑到 refreshPicks（只读清单那一枪）',
  );
  // 账号是**每页自己带**的（`apiOn('exchange', …)`），所以这里只钉路由与形状。
  assert.ok(
    /apiOn\('exchange', '\/exchange\/picks', \{ method: 'POST', write: true \}\)/.test(js),
    'refreshPicks 要打进那条只读路由',
  );
  // 提示指的那颗按钮必须真是就地那颗
  assert.ok(/还没读到清单 —— 点旁边那颗「读一次」读一遍。/.test(js), '提示要指旁边那颗「读一次」');
  assert.ok(!/还没有清单读数 —— 点「现在试一次」/.test(js), '别再指那颗被日志挤出去的按钮');
});

test('打开页面就画一次；**读数不许自动刷**（不然"我点了一下"和"它自己变了"分不清）', async () => {
  assert.ok(/\nload\(\);\s*$/.test(js.trimEnd() + '\n'), '末尾要有一次 `load()`');

  // 注意：这条原来写的是"**禁止** `setInterval`"。但参考实现的扫码登录**就是**
  // 自动轮询的（`setInterval(pollOnce, 服务端给的 poll_interval_ms)`）——
  // 它要求用户在浏览器里点"扫码完成"是**不一致**的（确认动作在**手机上**）。
  // 所以真正的规则不是"不许有定时器"，而是这两条：
  //
  // ① 定时器**不许刷读数**（那才会让"插件点了一下"和"它自己变了"分不清）
  // ② 定时器**必须能被清掉**（否则关掉弹窗之后它还在跑，一直打接口）
  //
  // 把规则换成这两条，是因为原来那条会把"照参考实现做"判成错 —— 而一条
  // 把正确做法判错的测试，最后只会被绕过。
  // 注意：要先**剥注释**：注释里写 `setInterval(pollOnce, …)` 说明参考实现怎么做的，
  // 那是文档不是代码 —— 不剥的话这条测试会被自己写的说明文案判红
  // （第一次跑就是这么红的：起了 2 个定时器但只清了 1 个）。
  // 注意：用**按行**去注释，不用插件上一版写的那个"逐字符、认字符串"的剥法 ——
  // 那个在某个字符串上卡住了（进了"字符串态"再没出来），于是后面所有 `//`
  // 注释都被当成代码，测试反而把注释里那句话算进了"定时器个数"。
  // 这里只去 `//` 行注释就够（要看的是 `setInterval` 调用，不在块注释里）。
  const code = js
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  const timers = code.match(/setInterval\s*\([\s\S]{0,200}?\)\s*;/g) ?? [];
  for (const t of timers) {
    assert.ok(
      !/\bload\s*\(/.test(t),
      `定时器里不许刷读数（读数只在动作之后刷新）：${t.slice(0, 80)}`,
    );
  }

  // 每个 `setInterval` 都要有对应的 `clearInterval`（定时器不许泄漏）
  const started = (code.match(/setInterval\s*\(/g) ?? []).length;
  const cleared = (code.match(/clearInterval\s*\(/g) ?? []).length;
  assert.ok(
    cleared >= started,
    `起了 ${started} 个定时器但只清了 ${cleared} 个 —— 关掉弹窗后它还在跑`,
  );
});

// ⑥ 客户端形态只有**一个**入口，而且它是真的

test('⚠ 形态只有一个入口（设置页那个下拉框不许回来）', async () => {
  // 回归现象：点击二维码区域不切换图片。
  // 查下来是**两个控件**：设置页的「登录时冒充的客户端」（真在生效）与
  // 添加账号弹窗的「客户端形态」（没接上）。同一件事两个控件 = 用户改了
  // 一个以为生效了 —— 所以设置页那个删掉，只留弹窗这一处。
  const h = stripComments(html);
  assert.ok(
    !h.includes('cfg-loginPlatform'),
    '设置页的「登录时冒充的客户端」删掉了，别再加回来（形态的入口是添加账号弹窗）',
  );
  // 弹窗那两个按钮还在，而且**两个都在**（少一个就是"只有 macOS 可选"）
  assert.ok(h.includes('id="add-win"') && h.includes('id="add-mac"'), '弹窗里的形态按钮缺了');
  // 注意：设置页**保存**时也不许再带这一格（带了就等于它还活着，只是没画出来）
  assert.ok(
    !js.includes("loginPlatform: $('cfg-loginPlatform')"),
    '保存设置时不许再发 loginPlatform —— 那一格已经不在页面上了',
  );
});

test('⚠ 形态真的进了请求（不是只改个高亮）', async () => {
  // 判据要能"有牙"：出码与短信这两条**必须**把选择带上（后端据它冻进会话），
  // 账密与凭据那两条本来就在带。少一处 = 那一路静默用错形态。
  assert.ok(
    js.includes('body: { pcPlatform: addPc }'),
    '出码要带 `pcPlatform`（后端据它冻进会话、拼码里的 `ver`）',
  );
  assert.ok(
    /body: \{ phone, pcPlatform: addPc \}/.test(js),
    '短信开一趟也要带 `pcPlatform`（号码从输入框取，见 `requestCode`）',
  );
  assert.ok(js.includes('body.pcPlatform = addPc'), '贴凭据那一路要带 `pcPlatform`');
  assert.ok(/pcPlatform: addPc,/.test(js), '账密那一路要带 `pcPlatform`');
  // 换了形态要**作废进行中的会话**（码里的版本号与轮询请求体必须同一套档案）
  assert.ok(
    /function setAddPc\(v\)[\s\S]{0,900}?stopQrPoll\(\)/.test(js),
    '换形态要停掉进行中的轮询并作废会话，否则旧码配新档案',
  );
  assert.ok(
    /function syncAddPcFromReading\(\)/.test(js) && /syncAddPcFromReading\(\);/.test(js),
    '开弹窗时要跟读数对齐（进行中的会话优先），否则按钮与屏幕上的码不一致',
  );
});

// ⑦ 出码之后**真的去问上游**（F-067：该链路从来没跑过）──────────────

test('⚠ 出码之后必须开始轮询（`startQrPoll` 不许只定义不调用）', async () => {
  // F-067 的故障现场：`startQrPoll` 定义了、注释里也写着"出码后 setInterval"，
  // 但**没有任何一处调用它** —— 于是出码之后面板从来不问上游，
  // 手机扫了、在手机上点了确认，这边永远不知道。验证：是「这二维码扫不了」。
  //
  // 这条测试的判据故意是**调用次数**而不是"有没有那个函数"：
  // 老代码里有函数、有注释、有一切，就是没有调用 —— 而那正是 bug 的全部。
  const calls = js.match(/startQrPoll\(/g) ?? [];
  assert.ok(
    calls.length >= 3,
    // 1 处是定义（`function startQrPoll(ms)`），其余必须是**调用**。
    // HEAD 上这个数是 1 —— 也就是说这条断言在改之前是红的。
    `\`startQrPoll\` 只出现 ${calls.length} 次（1 处定义 + 至少 2 处调用才对）`,
  );
  // ① 出码那一次：用服务端给的间隔（界面不许写死）
  assert.ok(
    /startQrPoll\(r\.pollMs\)/.test(js),
    '出码之后要用**服务端给的** `pollMs` 起轮询，不许自己写死一个数',
  );
  // ② 刷新 / 重开弹窗那一次：读数里那张码还活着就接着轮
  assert.ok(
    /function syncQrPoll\(qr\)[\s\S]{0,500}?startQrPoll\(qr\.pollMs\)/.test(js),
    '读数里还有一张活的码时要接着轮（刷新页面 / 面板重启之后）',
  );
  assert.ok(/syncQrPoll\(qr\);/.test(js), 'renderLogin 要调用 syncQrPoll');
  // ③ 间隔得从读数下来 —— 否则"接着轮"那一次没有间隔可用
  assert.ok(
    js.includes("api('/login/qr/poll'"),
    '轮询要打 `/login/qr/poll`',
  );
});

test('⚠ 轮询**没问成**要退一步（空响应不等于"码没了"）', async () => {
  // F-070 故障现场：实际环境上移动云盘会连着回几个空体。2 秒一次地硬问，既把限流喂得更狠，
  // 也更容易错过"手机上确认成功"那一枪 —— 而那一枪只在一瞬间有效。
  assert.ok(/function backoffQrPoll\(base\)/.test(js), '缺退避');
  assert.ok(/function resetQrPoll\(base\)/.test(js), '缺"回到正常间隔"');
  assert.ok(/const QR_POLL_MAX_MS = 6000/.test(js), '退避要有上限（别退到用户以为卡死了）');
  assert.ok(/Math\.min\(\(qrPollMs \|\| base \|\| 2000\) \* 2/.test(js), '退避是"×2，最多 6 秒"');
  assert.ok(/if \(r\.retry\) \{/.test(js), '服务端说 retry 才退避');
  assert.ok(/if \(qrFailStreak === 1\) retryQrNow\(\)/.test(js), '第一次没问成要**立刻重问**（成功那一枪只有一次）');
  assert.ok(/else backoffQrPoll\(r\.pollMs\)/.test(js), '连着两次没问成才退一步');
  assert.ok(/qrFailStreak = 0;\n      resetQrPoll\(r\.pollMs\)/.test(js), '问成了要清零并回到服务端给的间隔');
  // 注意：退避只在"没问到"时发生：`stop` 那一支要**先 return**，别把退避也跑一遍
  assert.ok(
    /if \(r\.stop\) \{[\s\S]{0,400}?await load\(\);\n      return;\n    \}/.test(js),
    '`stop` 那一支要提前 return（否则停掉的轮询还会被重新起一个定时器）',
  );
});

test('⚠ 过期的码不许画得像还活着（"剩 0 秒"看起来完全像还能扫）', async () => {
  assert.ok(
    /if \(qr\.expired\)[\s\S]{0,600}?二维码过期了/.test(js),
    '读数说这张码过期了 ⇒ 撤掉码 + 直说"点「生成二维码」重新出码"',
  );
  assert.ok(
    /if \(qr\.expired\)[\s\S]{0,300}?\$'?qr-box'?\)\.hidden = true/.test(js) ||
      /qr\.expired[\s\S]{0,300}?qr-box[\s\S]{0,80}?hidden = true/.test(js),
    '过期的码要从屏幕上撤掉，别留一张扫不出结果的图',
  );
});

test('调试页的标题/说明要有人填（HTML 里那两个占位符别留成省略号）', async () => {
  const js = srcOf('webui/app.js');
  // 重截截图时发现的：`#debug-hero` 一直显示 `…`，从来没人 setText
  assert.match(js, /setText\('debug-hero',/, 'hero 要填');
  assert.match(js, /setText\(\s*'debug-sub',/, 'sub 要填');
});

test('下拉浮层不许被容器裁掉（卡片/日志台/弹窗都有 overflow，展开时要放开）', async () => {
  // 注释里会提到那种错误写法（解释为什么不行），所以先剥注释再查
  const css = srcOf('webui/style.css').replace(/\/\*[\s\S]*?\*\//g, '');
  // 注意：用**后代**选择器：面板那个组件的浮层父节点是内部 `div`，不是 `<p-select>` 本身
  // （早期实现写成 `p-select > .select-panel` 恒假，改了等于没改）
  for (const box of ['.card', '.term', '.dialog-body']) {
    assert.match(
      css,
      new RegExp(`${box.replace('.', '\\.')}:has\\(\\.select-panel:not\\(\\[hidden\\]\\)\\)`),
      `${box} 展开下拉时要把 overflow 放开，否则靠下的下拉被裁半截`,
    );
  }
  assert.equal(
    /p-select\s*>\s*\.select-panel/.test(css),
    false,
    '别用直接子代选择器 —— 实测恒假',
  );
});

test('调试页：只跑某一族 · 单个账号（清单一屏、不看总开关）', async () => {
  const html = srcOf('webui/index.html');
  const js = srcOf('webui/app.js');
  // 页签与块
  assert.ok(html.includes('data-block="debug"'), '顶部要有「调试」页签');
  assert.ok(html.includes('id="block-debug"'), '要有 block-debug 这一块');
  // 三个关键控件
  assert.ok(html.includes('id="debug-tasks"'), '要有选族的开关容器');
  assert.ok(html.includes('id="debug-account"'), '要有选号的控件');
  assert.ok(html.includes('id="debug-run"'), '要有「只跑这个号」');
  // 注意：选号必须是**单选**：`<p-select>`（多选是 `<p-multiselect>`）
  assert.equal(/<p-multiselect[^>]*id="debug-account"/.test(html), false, '调试页不许用多选');
  // 点它会带 include + accounts + force
  assert.match(js, /runTaskAndWait\('daily',[^)]*\{[^}]*include[^}]*accounts[^}]*force:\s*true/, '要带 include/accounts/force');
  // 空选时按钮禁用
  assert.match(js, /btn\.disabled = n === 0/, '一族都没选时不许点');
});

test('⚠ 调试页的族开关**默认全关**（不跟着「日常」里开着的预勾）', async () => {
  // 「调试应该默认全关，要测试哪个开哪个，而不是其他页面默认启用多项
  // 仍需手动关闭」。原来按 `t.on` 预勾 ⇒ 日常开着五族时，进调试页要关四个才能测一个。
  const js = srcOf('webui/app.js');
  const html = srcOf('webui/index.html');
  // 构建开关那一段里**不许**再读 `t.on` 去预勾
  const block = js.slice(js.indexOf('function renderDebug()'), js.indexOf('function debugPickedIds()'));
  // 注意：只看**代码**不看注释：注释里会写着"这里故意不读 `t.on`"，那是说明、不是行为。
  const code = block
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');
  assert.equal(
    /if\s*\(\s*t\.on\b/.test(code),
    false,
    '调试页的开关不许再跟着 `t.on` 预勾 —— 必须从全关开始',
  );
  assert.equal(
    /setAttribute\('checked'/.test(block.slice(block.indexOf('debug-tasks'), block.indexOf('syncDebugRunBtn'))),
    false,
    '构建开关时不许给任何一格设 checked',
  );
  // 界面上要说清这件事（用户得知道"为什么全是灰的"）
  assert.match(html, /默认全关/, '调试页要写明默认全关');
});

test('下拉一律用面板的 <p-select>（原生 select 的列表是系统画的，配色/主题都不跟）', async () => {
  const html = srcOf('webui/index.html');
  const js = srcOf('webui/app.js');
  assert.equal(/<select[\s>]/.test(html), false, '界面里不许再出现原生 <select>');
  // 动态选项靠 `pSelect()` 重建（p-select 的选项只能在挂载时定）
  assert.match(js, /function pSelect\(/, '要有统一的 p-select 重建助手');
  // 重建会换节点 ⇒ 事件必须走委派，不能挂在元素上
  assert.match(js, /const SELECT_HANDLERS = \{\};/, 'change 要登记在 SELECT_HANDLERS 里');
  assert.match(js, /document\.addEventListener\('change'/, '要有一个委派监听分发');
  // 那几个下拉的 change 不许再写成挂在元素上的形式
  // 注意：`prize-account` 是一次故障现场问题：它原来挂在元素上，而 `pSelect()`
  // 每次重画都换节点 ⇒ 切账号的监听早就失效，`prizesAccountId` 从来没变过，
  // 于是「选 15****42、列表里 17 件全是 19****16」。
  for (const id of ['ex-account', 'ex-verdict', 'matrix-account', 'daily-term-level', 'prize-account']) {
    assert.equal(
      new RegExp(`\\$\\('${id}'\\)\\.addEventListener\\('change'`).test(js),
      false,
      `${id} 的 change 还挂在元素上 —— 重建之后就失效了`,
    );
  }
});

test('每账号「设置」弹窗里有子任务开关：用面板的 <p-switch>，不是自己画的', async () => {
  const html = srcOf('webui/index.html');
  const js = srcOf('webui/app.js');
  // 容器与渲染函数
  assert.ok(html.includes('id="acct-cfg-tasks"'), '弹窗里要有开关容器');
  assert.match(js, /function renderAcctTasks\(/, '要有渲染函数');
  // 用面板组件（组件优先：主题、键盘、读屏都跟着面板走）
  assert.match(js, /document\.createElement\('p-switch'\)/, '开关必须是 <p-switch>');
  // 保存时把五格一起提交
  assert.match(js, /body\.tasks = tasks/, '保存要把开关一起发出去');
  // 「跟随公共」只在"本号单独设过"时出现
  assert.match(js, /t\.source === 'account'/, '只有账号层设过的才给「跟随公共」');
  assert.match(js, /data-task-reset/, '「跟随公共」按钮要能被事件委派认出来');
});

test('公共默认也在账号页：工具栏有入口、弹窗五个开关（不再放面板的插件配置里）', async () => {
  const html = srcOf('webui/index.html');
  const js = srcOf('webui/app.js');
  assert.ok(html.includes('id="acct-common"'), '账号工具栏要有「公共默认」入口');
  assert.ok(html.includes('id="common-dialog"'), '要有公共默认弹窗');
  assert.ok(html.includes('id="common-tasks"'), '弹窗里要有开关容器');
  assert.match(js, /set-common-tasks/, '保存要调公共默认那一条');
  // 注意：清单里**不再**声明这五格：同一个功能不许有两个界面入口
  // （「一个插件里面配置一个去面板配置，太割裂」）
  const man = JSON.parse(srcOf('mcloud.panel.json')) as { config: { fields: { name: string }[] } };
  const names = man.config.fields.map((f) => f.name);
  assert.deepEqual(names.filter((n) => n.startsWith('task_')), [], '清单里不该再有 task_* 字段');
});

test('「导入旧配置」入口在账号工具栏，且只贴文本（不读服务器路径）', async () => {
  const html = srcOf('webui/index.html');
  const js = srcOf('webui/app.js');
  assert.ok(html.includes('id="acct-import"'), '账号工具栏要有入口');
  assert.ok(html.includes('id="import-dialog"'), '要有导入弹窗');
  assert.ok(html.includes('id="import-text"'), '要有粘贴框');
  assert.match(js, /\/config\/import/, '要调插件自己的导入路由');
  assert.match(js, /importBody\(true\)/, '要能先 dry-run 看清单');
});

test('⚠「手机短信」页签下不出现「客户端形态」（那一路没有 win/mac 之分）', async () => {
  // 验证：「手机端哪来的 macOS 和 Windows」。
  // 形态是弹窗级的（扫码 / 电脑短信 / 账密 / 凭据都按它来），但**手机短信那一路走
  // App 自己的身份**，摆着那两个按钮不是信息、是噪音 —— 所以按页签收起来。
  assert.ok(
    html.includes('id="add-form"'),
    '形态那一块要有 id（`add-form`），否则没法按页签收起来',
  );
  assert.ok(
    /function showAddTab\(name\)[\s\S]{0,800}?\$\('add-form'\)\.hidden = name === 'app'/.test(js),
    '`showAddTab` 里要按页签收起形态那一块（app 页签收，其余四个放）',
  );
  // 手机短信那一块自己也不许再"指上面"（上面已经没有那个选择了）
  const appPane = /data-pane="app"[\s\S]{0,700}?<\/p>/.exec(stripComments(html))?.[0] ?? '';
  assert.ok(
    !appPane.includes('上面那个形态'),
    '手机短信那一块不该再说"上面那个形态选择"—— 那个页签下它已经不在了',
  );
});

test('⚠ 轮询回来那一行要**带倒计时**（不然第一次轮询之后倒计时就没了）', async () => {
  // 画码时 `renderLogin` 拼的是「note · 剩 N 秒」，而轮询每 2 秒把那行重写一次 ——
  // 而"这张码还活着吗"全靠那一行（F-068）。
  assert.ok(/function qrNoteText\(r\)/.test(js), '缺 `qrNoteText`');
  assert.ok(
    /qrNoteText\(r\)[\s\S]{0,200}?expiresInMs/.test(js) ||
      /expiresInMs[\s\S]{0,200}?剩 \$\{Math\.ceil/.test(js),
    '`qrNoteText` 要用服务端给的 `expiresInMs` 拼出「· 剩 N 秒」',
  );
  assert.ok(/setText\('qr-note', qrNoteText\(r\)\)/.test(js), '轮询里要真的用它写那一行');
});

// ⑧ 手机号 / 验证码：**一屏**，排布照参考实现的登录页（F-069）────────

test('⚠ 一屏：手机号那格右端嵌着「获取验证码」，下面验证码，再下面整宽「登录」', async () => {
  // 验证：「设计下排布，可以搜索参考」——然后把**参考实现自己的登录页**
  // 截图发过来。那一页是一屏：
  // 手机号 [ 请输入手机号 | 获取验证码 ]
  // 验证码 [ 请输入验证码 ]
  // [ 登录 ]
  // 早期实现做成了"两步"（下一步 → 登录），照参考改成一屏：别让用户先点一次
  // 「下一步」才看到验证码那一格。
  for (const kind of ['sms', 'app']) {
    const from = html.indexOf(`data-pane="${kind}"`);
    const next = html.indexOf('data-pane=', from + 12);
    const pane = html.slice(from, next === -1 ? undefined : next);
    assert.ok(from !== -1, `找不到 ${kind} 这一块`);
    // 一屏：不再有"第 1 步 / 第 2 步"这种分块
    assert.ok(!pane.includes(`${kind}-step1`) && !pane.includes(`${kind}-step2`), `${kind} 不该再分两步`);
    assert.ok(!pane.includes(`${kind}-start`), `${kind} 不该再有「下一步」`);
    assert.ok(!pane.includes(`${kind}-change`), `${kind} 不该再有「改」（号码就在输入框里）`);
    // 手机号那一格：<p-sms-code>（面板共享控件）——「输入框 + 行内按钮
    // 合成一格」是控件自己的事，这页只留一个元素，位数交给 length 属性
    assert.ok(
      new RegExp(`<p-sms-code id="${kind}-send" length="11"`).test(pane),
      `${kind}：手机号那一格是面板的 <p-sms-code>（length="11"）`,
    );
    // 验证码那一格是独立一行（不再和按钮挤在一起）
    assert.ok(
      new RegExp(`id="${kind}-code"[^>]*placeholder="请输入验证码"`).test(pane),
      `${kind}：验证码输入框占满一行`,
    );
    // 唯一的整宽主按钮是「登录」
    assert.ok(new RegExp(`class="btn primary" id="${kind}-submit"`).test(pane), `${kind}-submit 要是主按钮`);
    assert.ok(pane.includes('>登录<'), `${kind}：主按钮写「登录」`);
    // 一行里不该再并排出现"输入框 + 两个动作"
    assert.ok(!/id="\w+-send"[^>]*>[\s\S]{0,80}?id="\w+-submit"/.test(pane), '发码与登录不许并排');
  }
  // 渲染：会话状态只影响那一行说明与按钮开关，不再切"步骤"
  assert.ok(/function paintCodePane\(kind, s\)/.test(js), '缺 `paintCodePane`');
  assert.ok(/paintCodePane\('sms', sms\)/.test(js) && /paintCodePane\('app', app\)/.test(js), 'renderLogin 要调用它');
  assert.ok(
    /paintCodePane\('sms', null\)/.test(js) && /paintCodePane\('app', null\)/.test(js),
    '没有会话时也要画一次（按钮开关要按当前输入算）',
  );
});

test('⚠ 「获取验证码」这一个按钮干两件事：先开会话再发码（用户看到的是一屏）', async () => {
  // 参考实现是一屏，而这一侧的后端**要先有会话**才肯发码（`/login/sms/start`
  // 校验号码、并把形态冻进会话）——所以界面里把两步串起来，而不是让用户点两次。
  assert.ok(/async function requestCode\(kind\)/.test(js), '缺 `requestCode`');
  assert.ok(
    /function requestCode\(kind\)[\s\S]{0,700}?api\('\/login\/sms\/start'[\s\S]{0,300}?api\('\/login\/sms\/send'/.test(js),
    '短信那一路：start → send',
  );
  assert.ok(
    /function requestCode\(kind\)[\s\S]{0,900}?api\('\/login\/app\/start'[\s\S]{0,300}?api\('\/login\/app\/send'/.test(js),
    '手机端那一路：start → send',
  );
  assert.ok(/await requestCode\(kind\)/.test(js), 'sendCode 里要走它（开会话 → 发码）');
  assert.ok(/sendCode\('sms'\)/.test(js) && /sendCode\('app'\)/.test(js), '两条路都要走它（send 事件 → sendCode）');
  // 每次点都重新 start：形态可能刚被改过，"界面上的选择"必须就是该测试用的档案
  assert.ok(/body: \{ phone, pcPlatform: addPc \}/.test(js), 'start 要带上当前形态');
});

test('⚠ 两个主按钮按**位数**开关，不是点了才报错', async () => {
  assert.ok(/function gate\(btnId, value, need\)/.test(js), '缺 `gate`');
  // 手机号那一格的门禁在 <p-sms-code> 控件里（length="11"：满 11 位才放开行内按钮）
  assert.ok(
    /<p-sms-code id="sms-send" length="11"/.test(html) && /<p-sms-code id="app-send" length="11"/.test(html),
    '手机号满 11 位才放开「获取验证码」（门禁在控件里，length="11"）',
  );
  // app.js 读手机号也从控件读（value 只剩数字）
  assert.ok(/const phone = \$\(`\$\{kind\}-send`\)\.value;/.test(js), '手机号从 <p-sms-code> 的 value 读');
  // 验证码 6 位 ⇒ 放开「登录」（这页自己算）
  assert.ok(/gate\(`\$\{kind\}-submit`, code\.value, 6\)/.test(js), '验证码满 6 位才放开「登录」');
  // 输入时只留数字（验证码框自己滤；手机号那半在控件里滤）
  assert.ok(/replace\(\/\\D\/g, ''\)/.test(js), '输入框要滤掉非数字');
  assert.ok(
    /wireCodeForm\('sms', \$\('sms-code'\)\)/.test(js) && /wireCodeForm\('app', \$\('app-code'\)\)/.test(js),
    '两个页签都要接上（验证码框当参数传，界面测试按字面 id 查）',
  );
  // 回车等于点那个主按钮（手机上少一次瞄准）
  assert.ok(/ev\.key === 'Enter'/.test(js), '回车要能提交');
  // 但**不许自动提交**：填满 6 位只把焦点交给「登录」
  assert.ok(!/length === 6\)[^;]*\.click\(\)/.test(js), '填满 6 位不许自动提交（点了才算）');
});

test('⚠ 发码之后要进重发倒计时（连点只会喂限流）', async () => {
  // 倒计时本身由面板的 <p-sms-code> 提供（ui.js；ui-kit-check 在面板那侧
  // 真点过：位数门禁、倒计时文案、stopResend 恢复）。这页要保证的是**接线**：
  assert.ok(
    /\$\('sms-send'\)\.addEventListener\('send', \(\) => sendCode\('sms'\)\)/.test(js) &&
      /\$\('app-send'\)\.addEventListener\('send', \(\) => sendCode\('app'\)\)/.test(js),
    '两条路都要接 <p-sms-code> 的 send 事件',
  );
  assert.ok(/async function sendCode\(kind\)/.test(js), '缺 `sendCode`');
  // 请求在途要 busy：控件把行内按钮禁住防连点
  assert.ok(/function sendCode\(kind\)[\s\S]{0,200}?ctl\.busy = true/.test(js), '发码在途要 busy（防连点）');
  // 发出去了 ⇒ 起倒计时（**界面节奏**：连点只会喂限流）
  assert.ok(
    /function sendCode\(kind\)[\s\S]{0,600}?ctl\.startResend\(\)/.test(js),
    '发码成功后要起倒计时（startResend 在控件里）',
  );
  // 注意：本地的倒计时实现已经随控件搬走，不许再留一份 —— 同一套控件不留两份定义。
  assert.ok(!/function (start|stop)Resend\(/.test(js), '本地倒计时已搬进控件，不许再自己写一份');
  assert.ok(!/dataset\.resend/.test(js), '接管标记也没了');
  // 注意：`act` 不许再碰发码按钮：它直接改 textContent / disabled，会把「重新获取（N 秒）」
  // 改回去、还会把它重新点亮。
  assert.ok(!/\$\('sms-send'\)\.addEventListener\('click'/.test(js), '发码按钮按 send 事件接，不走 click');
  // 关弹窗要停掉两个倒计时（控件方法；弹窗看不见了它还在跑是最难查的一类问题）
  assert.ok(
    /function closeAddDialog\(\)[\s\S]{0,400}?stopQrPoll\(\)[\s\S]{0,200}?\$\('sms-send'\)\.stopResend\(\)[\s\S]{0,200}?\$\('app-send'\)\.stopResend\(\)/.test(js),
    '关弹窗要停掉轮询与两个倒计时',
  );
});

test('⚠ 验证码框要用 `one-time-code`（别写成 off）', async () => {
  // MDN：短信 / 邮件 / 验证器来的 OTP 就用这个值，系统会把收到的码直接填进来。
  for (const kind of ['sms', 'app']) {
    assert.ok(
      new RegExp(`id="${kind}-code"[^>]*autocomplete="one-time-code"`).test(html),
      `${kind} 的验证码框要带 autocomplete="one-time-code"`,
    );
    assert.ok(
      new RegExp(`id="${kind}-code"[^>]*inputmode="numeric"`).test(html),
      `${kind} 的验证码框要弹数字键盘`,
    );
  }
  assert.ok(!/autocomplete="off"/.test(html), '别把自动填充关掉（MDN 那条明确不建议）');
});

test('⚠ 说明文字里的号码要打码（它会一直留在屏幕上）', async () => {
  assert.ok(/function maskPhone\(p\)/.test(js), '缺 `maskPhone`');
  assert.ok(/\*\*\*\*/.test(js), '要打码成 `138****0000` 那种');
  assert.ok(/验证码已发到 \$\{maskPhone\(s\.phone\)\}/.test(js), '那一行说明要用它');
  // 两条路同构：短信与手机端同一套结构（它们本来就是同一条流程的两套身份）。
  // `phone` 那格不在了：手机号使用共享控件 <p-sms-code id="…-send">，
  // 输入框在控件内部 —— 两条路各一个元素，id 仍然成对。
  for (const suffix of ['code', 'send', 'submit', 'note']) {
    assert.ok(html.includes(`id="sms-${suffix}"`) && html.includes(`id="app-${suffix}"`), `两条路都要有 ${suffix}`);
  }
});

test('⚠ 界面里**不许再有滑块图**（坐标是解出来的，摆图等于要人眼看像素）', async () => {
  // 验证：「手机号登录需要滑块，调用方这是让插件肉眼看像素吗」。
  // 参考实现是协议优先：自动取题 → 解坐标 → 带答案重发，人只负责等短信。
  for (const id of ['slider-box', 'slider-bg', 'slider-note', 'app-slider-box', 'app-slider-bg', 'app-slider-note']) {
    assert.ok(!html.includes(`id="${id}"`), `界面里还有 #${id}`);
  }
  assert.ok(!/needSlider/.test(js), '界面这一层不该再处理"要滑块"这个中间态（后端自己过）');
  // 发码只有两个结局：`sent` 或者一句人话
  assert.ok(/if \(!r\.sent\) throw new Error\(r\.note/.test(js), '发码那一路要收成"成了/没成"两种');
});

test('⚠ 登录成功之后弹窗要**自己关掉**（四条进账号的路都要）', async () => {
  // 验证：「登录成功弹窗不自动关闭」。原来只有扫码与贴凭据同时关了，
  // 短信与手机端登进去之后弹窗还杵在那儿 —— 用户只能自己点「关闭」。
  assert.ok(/function closeAddDialog\(\)/.test(js), '缺统一的收尾函数');
  // 四条路都走它：短信提交、手机端提交、贴凭据、扫码成功
  const calls = js.match(/closeAddDialog\(\);/g) ?? [];
  assert.ok(calls.length >= 4, `只有 ${calls.length} 处收尾（四条进账号的路都要）`);
  // 短信那条：成功分支里必须有关弹窗
  assert.ok(
    /api\('\/login\/sms\/submit'[\s\S]{0,500}?if \(r\.account\) \{\n\s+(?:\/\/[^\n]*\n\s+)?closeAddDialog\(\);/.test(js),
    '短信登录成功要关弹窗',
  );
  // 手机端那条：同上
  assert.ok(
    /if \(r\.account\) \{\n\s+closeAddDialog\(\);/.test(js),
    '手机端登录成功要关弹窗',
  );
  // 收尾要**同时停掉定时器**（弹窗看不见了还在问接口是最难查的一类问题）
  assert.ok(
    /function closeAddDialog\(\)[\s\S]{0,400}?stopQrPoll\(\)[\s\S]{0,200}?\$\('sms-send'\)\.stopResend\(\)[\s\S]{0,200}?\$\('app-send'\)\.stopResend\(\)/.test(js),
    '收尾要停掉轮询与两个倒计时（控件方法）',
  );
  assert.ok(
    /function closeAddDialog\(\)[\s\S]{0,600}?\['sms-code', 'app-code'\]/.test(js),
    '收尾要清掉两个验证码框',
  );
});

test('⚠ 提示里不许有黑话（这是给用户看的）', async () => {
  // 验证：「不要提示黑话啊，这是给用户看的，一堆用户看不懂的话」。
  // 上一版那句是：「凭据已续期（旧尾 7eyts- → 新尾 OFDUM-；上游说还能用 2592000 秒
  // （这一枪没带用户域 —— 上游不要求），新过期还剩 30 天）—— 已重起一轮换票…」
  // 注意：只看**用户能看到的字符串**：注释里写「上游」是给读代码的人看的，不算。
  const code = js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const jargon = ['旧尾', '新尾', '用户域', '换票', '上游', 'jwttoken', 'userDomainId', 'refreshToken'];
  for (const w of jargon) {
    assert.ok(!code.includes(w), `界面代码里还有黑话「${w}」`);
  }
  // 卡片上那句话也说人话
  assert.ok(/\$\{x\.expireDays\} 天后过期/.test(js), '卡片要写"N 天后过期"');
  assert.ok(!/凭据 \$\{x\.expireDays\} 天后/.test(js), '别再写"凭据 N 天后"');
});

test('⚠ 运行日志是**终端样式**，接的是面板的日志流（SSE）', async () => {
  // 验证：「先把日志接过来，终端样式的运行日志」。
  // 数据源是面板自己的 `/api/logs/stream`（插件里每句 log 都在那儿），
  for (const key of ['daily', 'exchange', 'live']) {
    assert.ok(html.includes(`id="${key}-term"`), `缺 ${key} 的终端面板`);
    assert.ok(html.includes(`id="${key}-term-body"`), `缺 ${key} 的终端输出区`);
    assert.ok(html.includes(`id="${key}-term-follow"`), `缺 ${key} 的「跟随」开关`);
    assert.ok(html.includes(`id="${key}-term-level"`), `缺 ${key} 的级别选择`);
  }
  // 三个插件名要对（面板日志按插件过滤）
  assert.ok(/plugin: 'mcloud-daily'/.test(js), '日常要连 mcloud-daily 的日志');
  assert.ok(/plugin: 'mcloud-exchange'/.test(js), '兑换要连 mcloud-exchange');
  assert.ok(/plugin: 'mcloud-live'/.test(js), '直播要连 mcloud-live');
  // 连的是面板那条流，且带 channel/plugin/level
  assert.ok(/new EventSource\('\/api\/logs\/stream\?'/.test(js), '要用面板的日志流');
  assert.ok(/channel: 'plugin'/.test(js), '只看插件通道');
  // 只在**这一块显示时**才连（三块各连一条流没必要，同域 SSE 还有并发上限）
  assert.ok(/function syncTerms\(/.test(js), '缺开关函数');
  assert.ok(/showBlock[\s\S]{0,800}?syncTerms\(name\)/.test(js), '切块时要开关日志流');
  // 行数有上限，且日志一律走 textContent（里面有用户可控字符串）
  assert.ok(/TERM_MAX_LINES/.test(js), '行数要封顶');
  assert.ok(/msg\.textContent = String\(text/.test(js), '日志文本要用 textContent 画');
  assert.ok(!/innerHTML[^\n]*d\.msg/.test(js), '不许把日志塞进 innerHTML');
  // 换级别要重连（过滤在服务端）：处理器登记在 `SELECT_HANDLERS`（元素会被重建，
  // 挂节点上的监听会失效），重连逻辑在 `reload()` 里
  assert.ok(/SELECT_HANDLERS\['daily-term-level'\] = \(\) => termHandle\('daily'\)\.reload\(\)/.test(js),
    '换级别要重连（daily）');
  assert.ok(/function reload\(\)[\s\S]{0,200}?close\(\)[\s\S]{0,200}?open\(\)/.test(js), 'reload 要真的重连');
});

test('⚠ 「最近几次」那一整块**没有了**（用户看不懂那串"未登录：state 里没有会话"）', async () => {
  // 验证：「这一块没必要了，用户看不懂」。它列的是每步的原始结果，
  // 而那正是"看着它跑"该由**日志**回答的事。
  for (const id of ['daily-recent', 'daily-steps', 'daily-when', 'ex-recent', 'ex-steps', 'live-recent', 'live-steps']) {
    assert.ok(!html.includes(`id="${id}"`), `界面里还有 #${id}`);
  }
  assert.ok(!/最近几次/.test(html), '标题也要删');
  assert.ok(!/renderRecent/.test(js), '画它的函数也该删（留着就是死代码）');
});

test('⚠ 第二行那句"它自己什么时候跑"来自**面板的任务表**，不是写死的文案', async () => {
  // 原来是写死的「白天每 30 分钟跑一次」，而排期早改成 `0 8,20 * * *` ——
  assert.ok(/fetch\('\/api\/state'/.test(js), '要读面板的任务表');
  assert.ok(/function jobOf\(plugin, name\)/.test(js), '缺按插件+任务名找 job');
  assert.ok(/function scheduleText\(job\)/.test(js), '缺"排期说人话"');
  // 一天两次那种要说得出来
  assert.ok(/每天 \$\{hours\} 各跑一次/.test(js), '`0 8,20 * * *` 要说成"每天 8:00、20:00 各跑一次"');
  // 认不出的形状**不许编**：说"按面板里设的时间跑"
  assert.ok(/按面板里设的时间跑/.test(js), '认不出的排期要老实说');
  // 而且它要跟着读数一起拉 —— **串行**，不是 `Promise.all`：
  // 面板给一个插件只有一个 JS 执行位，同时发两个请求第二个会立刻 502「正忙」
  // 并发请求会触发 502「正忙」，所以顺序必须是「先读数、再任务表」。
  assert.ok(/await api\('\/readings'\);\s*await loadJobs\(\);/.test(js), 'loadJobs 要跟着读数一起拉（串行）');
  assert.ok(!/Promise\.all\(\[[^\]]*api\('\/readings'\)/.test(js), '不许再并行拉（会自己撞自己）');
});

test('⚠ loadJobs 认**新面板**的字段名（tasks/cron/next_at/enabled），scheduleText 拿真形状喂得出人话', async () => {
  // F-145（与 F-144 同族）：以前读 `j.jobs` + `job.schedule`/`next_run`/`paused` ——
  // 面板给的是 `tasks` + `cron`/`next_at`（毫秒数）/`enabled`，两头的字段名对不上，
  // JOBS 永远是空 ⇒ 排期那句永远不显示，而且测试只钉了"函数存在"，bug 畅通无阻。
  // 教训照 F-144 的：凡是「插件猜面板字段」的地方，**静态正则不算测试**，
  // 要拿面板真回的那一坨喂进真函数。
  const jsJobs = srcOf('webui/app.js');
  assert.ok(/Array\.isArray\(j\.tasks\)/.test(jsJobs), 'loadJobs 要认 `j.tasks`（新面板的任务表名）');
  assert.ok(/job\.cron \?\? job\.schedule/.test(jsJobs), 'scheduleText 要认 `cron`（新面板的表达式字段）');
  assert.ok(/msOf\(job\.next_at \?\? job\.next_run\)/.test(jsJobs), '下次时刻要认 `next_at`（毫秒数）并用 msOf 解');

  // 真函数：把 scheduleText（连同它用的 msOf/when）抠出来，喂两种形状。
  const grab = (name: string) => {
    const i = jsJobs.indexOf('function ' + name + '(');
    assert.ok(i > 0, 'app.js 里找不到 ' + name + '()');
    const j = jsJobs.indexOf('\n}\n', i);
    assert.ok(j > i, name + '() 没找到结尾');
    return jsJobs.slice(i, j + 3);
  };
  const fn = new Function(
    grab('msOf') + grab('when') + grab('scheduleText') + '\nreturn { scheduleText };',
  )() as { scheduleText: (job: unknown) => string };
  // 新面板形状：cron + next_at（epoch 毫秒）。`0 8,20 * * *` 要说成一天两次。
  const now = new Date();
  const later = new Date(now.getTime() + 60 * 60 * 1000);
  const panel = fn.scheduleText({
    plugin: 'mcloud-daily',
    name: '日常',
    cron: '0 8,20 * * *',
    next_at: later.getTime(),
    enabled: true,
  });
  assert.match(panel, /每天 08:00、20:00 各跑一次/);
  assert.match(panel, /下次 /);
  // 旧形状（schedule/next_run 字符串）也照认 —— 双形状兜底，别再两头都断。
  const legacy = fn.scheduleText({ schedule: '*/30 * * * * *', next_run: '' });
  assert.ok(legacy.length > 0);
  // 什么都没有 ⇒ 老实说，不许编。
  assert.equal(fn.scheduleText({ cron: ' Expression not parsed ', next_at: 0 }), '按面板里设的时间跑');
});

test('⚠ 界面上**没有**「连接」这种按钮（参考实现里换票是任务自己做的事）', async () => {
  // 用户看到红字「未登录：state 里没有会话」时，早期实现在账号卡上加了个「连接」——
  // 验证：「这个连接是什么鬼，看看 mcloud」。参考实现里没有这一步：
  // 换票（拿网页会话）是**任务自己**在跑之前做的。
  assert.ok(!/data-acc-connect/.test(js), '账号卡上不许有「连接」');
  assert.ok(!/点「连接」/.test(js), '文案里不许让人去点一个不存在的按钮');
  assert.ok(!/howto-session/.test(js), '界面里不许出现 docs 路径');
});

test('⚠ 任务自己**开一轮**换票（`runExchangeStep` 只接着走，不会开始）', async () => {
  const daily = dailySource() + srcOf('src/mcloud/dailyRun.ts');
  // 注意：两种情况都要开新的：没有那一轮（`null`）、此前已经 `done`（票过期要再换）
  // 注意：必须用**该测试这个账号**的 store（多账号下模块级那份会读到别的号的票 —— F-095）
  assert.ok(/const st = loadExchange\(deps\.store, page\);/.test(daily), '先看那一轮的状态（按账号）');
  assert.ok(/startExchange\(deps\.store, loadAuthRaw\(deps\.store\)/.test(daily), '开新一轮也要按账号');
  assert.ok(/if \(needExchange\(deps\.store, Date\.now\(\), page\)\)/.test(daily), '判据也按账号');
test('⚠ 「今天跑过几趟」按**趟**算，不是按账号条数（2026-11-19 现场）', () => {
  // 故障现场：三个账号跑了一趟，卡片写「今天跑过 3 趟」，而排期是
  // 「每天 08:00、20:00 各跑一次」—— 一眼就自相矛盾。
  // 根因：一次触发给**每个账号各写一条**运行记录（几条共用一个 `at`），
  // 而界面数的是**条数**。按 `at` 去重才是趟数。
  const grab = (name: string) => {
    const i = js.indexOf('function ' + name + '(');
    assert.ok(i > 0, 'app.js 里找不到 ' + name + '()');
    const j = js.indexOf('\n}\n', i);
    assert.ok(j > i, name + '() 没找到结尾');
    return js.slice(i, j + 3);
  };
  const fn = new Function(grab('runsToday') + '\nreturn { runsToday };')() as {
    runsToday: (recent: unknown, todayKey: string) => number;
  };

  const now = new Date();
  const todayKey = now.toLocaleDateString('sv');
  const at = (h: number, dayOffset = 0) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, h, 0, 0).toISOString();
  const eight = at(8);
  const twenty = at(20);
  const yest = at(20, -1);

  // ① 3 个账号、1 趟 ⇒ **1 趟**（这正是故障现场那条 3 趟的错）
  assert.equal(fn.runsToday([{ at: eight }, { at: eight }, { at: eight }], todayKey), 1);
  // ② 一天两趟 × 3 个账号 ⇒ 2 趟
  assert.equal(
    fn.runsToday(
      [{ at: twenty }, { at: twenty }, { at: twenty }, { at: eight }, { at: eight }, { at: eight }],
      todayKey,
    ),
    2,
  );
  // ③ 昨天那趟不算进今天
  assert.equal(fn.runsToday([{ at: eight }, { at: yest }], todayKey), 1);
  // ④ 空 / 坏数据不许抛
  assert.equal(fn.runsToday([], todayKey), 0);
  assert.equal(fn.runsToday(null, todayKey), 0);
  assert.equal(fn.runsToday([{ at: '不是时间' }], todayKey), 0);
});
  assert.ok(!/needExchange\(store, Date\.now\(\)/.test(daily), '不许再用模块级 store');
  assert.ok(/if \(st === null \|\| st\.step === 'done'\) \{/.test(daily), 'null 与 done 都要开新的');
  assert.ok(/startExchange\(deps\.store, loadAuthRaw\(deps\.store\), deps\.nowIso, page\)/.test(daily), '开一轮要用**这个账号**的凭据');
  assert.ok(!/startExchange\(store, /.test(daily), '不许再用模块级 store 开票');
});

test('⚠ 日志一行一步，形状照参考实现（成功 / 跳过 / 失败 + 原因）', async () => {
  const daily = dailySource() + srcOf('src/mcloud/dailyRun.ts');
  // `mcloud-sign` 的 logger 有 start/success/fail 三种类型，控制台打 `[success] … 成功 签到`
  // 一行一个用户认得的任务，结论只有三种说法（`tasks/stepLog.ts::userLine`）
  assert.ok(/const line = userLine\(one\);/.test(daily), '日志行走 userLine');
  const stepLog2 = srcOf('src/mcloud/tasks/stepLog.ts');
  // 失败**不写**「没成 —— <原因>」那种"评价 + 转折 + 理由"的三段式：
  // 直接给结果（`领取AI豆：服务端说 …`），成没成由级别表达。
  assert.ok(
    /if \(!step\.ok\) return `\$\{step\.name\}：\$\{why === '' \? '没拿到原因（这次连错都没报）' : why\}`;/.test(
      stepLog2,
    ),
    '失败要直接说结果，连"没成"二字都不写',
  );
  // 只看**代码**（注释里要解释"为什么不这么写"，会带这个形状）
  const stepLogCode = stepLog2
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  assert.equal(
    /没成 —— /.test(stepLogCode),
    false,
    '`userLine` 的代码里不许再出现「没成 ——」',
  );
  assert.ok(/return `\$\{step\.name\}：\$\{why === '' \? '好了' : why\}`;/.test(stepLog2), '成了也把"发生了什么"说出来，不写"成了"');

  // 两个小工具在共享模块里（三块任务页都用同一套，别各写一份）
  const stepLog = srcOf('src/mcloud/tasks/stepLog.ts');
  assert.ok(/export function stepCap\(note: string\): boolean/.test(stepLog), '「走到第 N 步就停了」不是成功');
  // 注意：三种写法都认：改文案那天起只认一种的话，「还有没做完的」会静默变回「成了」
  assert.ok(/note\.includes\('步数上限'\)/.test(stepLog), '旧记录写法一');
  assert.ok(/走到第 \\d\+ 步就停了/.test(stepLog), '旧记录写法二');
  assert.ok(/note\.includes\('还有没做完的'\)/.test(stepLog), '现在的写法');
  assert.ok(/export function trimNote\(name: string, note: string\): string/.test(stepLog), '要剥掉重复的"步骤名："');
  // 有 msg 就只留 msg，不加「服务端说：」这个主语 —— 整条链只有移动云盘会说话
  assert.ok(/t = msg === '' \? `没给原因（编号 \$\{raw\[1\]\}）` : msg;/.test(stepLog), '`code=500 msg=…` 只说 msg');
  assert.ok(/from '\.\.\/(?:\.\.\/)?mcloud\/tasks\/stepLog\.ts'/.test(daily), '日常要用共享的那两个');
  assert.ok(/from '\.\.\/(?:\.\.\/)?mcloud\/tasks\/stepLog\.ts'/.test(liveSource()), '直播也要用同一套');
  assert.ok(/const line = userLine\(one\);/.test(daily), '格式由 `userLine` 决定：`签到：网盘签到成功` / `复活卡：没成 —— 原因`');
  // 段头 / 段尾：照 mcloud-sign，用 start/success/fail 着色，不再画 `------【】------`
  // 段头/段尾都走 `logBoth`（面板日志流 + 重启后还在的环，见 F-085）
  assert.ok(/const tag = `\[\$\{shortLabel\(who\)\}\]`;/.test(daily), '账号前缀要用短名');
  assert.ok(/logBoth\(store, 'start', tag, nowIso\)/.test(daily), '缺段头');
  assert.ok(/const tail =\s*bad === 0/.test(daily), '缺段尾');
  assert.ok(/logBoth\(store, hard > 0 \? 'warn' : 'debug', `\$\{tag\} \$\{tail\}`, nowIso\)/.test(daily), '段尾也要进两个去处');
  assert.ok(/项没成/.test(daily), '段尾说"几项没成"');
  // 旧写法（同一件事说两遍 + 那一长串名字）不许回来
  assert.ok(!/步失败：/.test(daily), '`11/16 步失败：签到、领取AI豆、…` 那种汇总行不要了');
  assert.ok(!/`  · \$\{line\}`/.test(daily), '`  · ` 那种缩进行不要了');
});


test('⚠ 「跑一次」要**等它真跑完**再说结果（面板那个接口只是"交给它了"）', async () => {
  // 原来的写法是 `act(btn, () => runTask('daily'), '跑完了 —— 看下面的每一步')`：
  // 触发接口是异步的，它回 `{ok:true}` 只表示"收下了"，任务还要跑几十秒 ——
  assert.ok(/async function runTaskAndWait\(key, btn, params\)/.test(js), '缺"触发并等完"（第三个参数是这一次的 params）');
  assert.ok(/async function waitRun\(/.test(js), '缺"等这一次跑完"');
  // 判据①：按面板回的 `run_id` 取那一条 —— 不用比时间，也不会挑错记录
  assert.ok(/const runId = queued && queued\.run_id;/.test(js), '要用面板回的 run_id');
  assert.ok(/\/api\/runs\/\$\{encodeURIComponent\(runId\)\}/.test(js), '按 id 取那一条记录');
  // 判据②：兜底按插件筛。**不许**再带 `?task=` —— 新面板不认这个字段，带上就是 400
  assert.ok(/\/api\/runs\?plugin=\$\{encodeURIComponent\(plugin\)\}&limit=20/.test(js), '兜底要看面板的运行记录');
  const runFetches = js.split('\n').filter((l) => /fetch\(/.test(l) && /\/api\/runs\?plugin=/.test(l));
  assert.ok(runFetches.length > 0, '兜底那次 fetch 还在');
  assert.equal(
    runFetches.filter((l) => /\btask=/.test(l)).length,
    0,
    '新面板不认 ?task=，带上就 400（2026-11-16 现场）',
  );
  assert.ok(/if \(msOf\(one\.started_at\) < sinceMs - 2000\) continue;/.test(js),
    '只认**这一次**（上一次的记录会立刻被当成"完成"）');
  // 按钮上写秒数 = 证明它还活着
  assert.ok(/btn\.textContent = `跑着呢 \$\{Math\.round\(ms \/ 1000\)\}s`/.test(js), '按钮要说"跑着呢 N 秒"');
  // 三个入口都用它：日常 / 直播 / 贴口令
  assert.ok(/\$\('daily-run'\)\.addEventListener\('click', \(e\) => runTaskAndWait\('daily'/.test(js), '日常要等');
  assert.ok(/\$\('live-run'\)\.addEventListener\('click', \(e\) => runTaskAndWait\('live'/.test(js), '直播要等');
  // 贴口令那条要等，而且要拿住 `run_id`（兜底那条路拿浏览器的钟比面板的时刻，
  // 钟差 >2s 就永远匹配不上 —— findings F-145）。
  assert.ok(
    /await waitRun\('mcloud-live', '直播', t0, null, queued && queued\.run_id\)/.test(js),
    '贴口令那条也要等（按 run_id 取记录）',
  );
  // 超时**不许**假装成功
  assert.ok(/if \(one === null\) \{\n\s+toast\('还没跑完/.test(js), '超时要老实说没跑完');
});

test('⚠ 面板的运行记录两种形状都要认（2026-11-16「跑完了不停止」）', () => {
  // 故障现场：任务 22:45:44 就正常结束了，按钮还写着「跑着呢 76s」，一直等到 180 秒超时。
  // 根因是判据只认 `finished_at`，而新面板（panel-llrt）给的是
  // `ended_at` / `status`，`started_at` 还是**毫秒数** —— 三个字段全对不上。
  //
  // 这条测试**真跑那个函数**（从 app.js 里抠出来），不是拿正则量源码：
  // 正则量得再准也量不出"字段名错了"。
  const grab = (name: string) => {
    const i = js.indexOf('function ' + name + '(');
    assert.ok(i > 0, 'app.js 里找不到 ' + name + '()');
    const j = js.indexOf('\n}\n', i);
    assert.ok(j > i, name + '() 没找到结尾');
    return js.slice(i, j + 3);
  };
  const fn = new Function(grab('msOf') + grab('normalizeRun') + '\nreturn { msOf, normalizeRun };')() as {
    msOf: (v: unknown) => number;
    normalizeRun: (one: unknown) => null | { ok: boolean; duration_ms: number; error: string };
  };

  // ① 新面板（panel-llrt）：毫秒数 + ended_at + status
  const panel = fn.normalizeRun({
    id: 38, plugin: 'mcloud-daily', task: '日常',
    started_at: 1794840308681, ended_at: 1794840344148, status: 'ok', error: null,
  });
  assert.ok(panel, '新面板那条已结束的记录必须认出来（原来就是不认它）');
  assert.equal(panel.ok, true, 'status=ok ⇒ ok');
  assert.equal(panel.duration_ms, 35467, '用时按 ended_at-started_at 算（35.5 秒就是这次）');

  // ② 还在跑：ended_at 为 null ⇒ 就是"还没完"，继续等
  assert.equal(fn.normalizeRun({ started_at: 1794840308681, ended_at: null, status: 'ok' }), null);

  // ③ 失败了要带上原因
  const bad = fn.normalizeRun({ started_at: 1, ended_at: 2001, status: 'error', error: '2/2 个账号失败' });
  assert.equal(bad && bad.ok, false, 'status=error ⇒ ok:false');
  assert.equal(bad && bad.error, '2/2 个账号失败', '错误原因不能丢');

  // ④ 旧面板：日期字符串 + finished_at + ok + duration_ms（别把老实例写死）
  const old = fn.normalizeRun({
    started_at: '2026-11-16 22:45:08', finished_at: '2026-11-16 22:45:44',
    ok: true, duration_ms: 36000, error: '',
  });
  assert.equal(old && old.ok, true, '旧面板的 ok 照认');
  assert.equal(old && old.duration_ms, 36000, '旧面板自带 duration_ms 就用它');

  // ⑤ 乱七八糟的输入不许抛
  assert.equal(fn.normalizeRun(null), null);
  assert.equal(fn.normalizeRun({}), null);
  assert.equal(fn.normalizeRun({ started_at: 1 }), null);
});

test('⚠ 跑的时候有「停止」，且触发请求不能挡住按钮状态', async () => {
  const js = srcOf('webui/app.js');
  const html = srcOf('webui/index.html');
  for (const id of ['daily-stop', 'live-stop']) {
    assert.ok(html.includes(`id="${id}"`), `缺 ${id}`);
    assert.ok(js.includes(`$('${id}').addEventListener`), `${id} 没挂处理器`);
  }
  assert.ok(/async function stopRunning\(/.test(js), '缺 stopRunning');
  // 注意：面板的打断口子是**插件级**的 `/api/plugins/{name}/stop` —— 任务级路由没有
  // `/stop`（调了就是 404，任务根本停不下来，findings F-145）。
  // 这条以前钉的是任务级 `/stop`，正好把 bug 锁住了 —— F-144 的教训再犯一次。
  assert.ok(
    /\/api\/plugins\/\$\{encodeURIComponent\(pair\[0\]\)\}\/stop`/.test(js),
    '停止要调面板的**插件级** stop 路由',
  );
  assert.ok(!/\/api\/tasks\/[^`]*\/stop/.test(js), '不许再调任务级 /stop（面板没有这条路由）');
  const start = js.indexOf('async function runTaskAndWait(');
  const body = js.slice(start, js.indexOf('async function stopRunning(', start));
  assert.ok(/run\?async=1/.test(body), '触发要走进队模式，不能等任务跑完');
  assert.ok(/stopBtn\.hidden = false;/.test(body), '跑起来要显示停止按钮');
});

test('⚠ 每个号一个 chip，点开看那一次的每一步（日常 / 兑换两块有；直播那块 2026-11-17 去掉了）', async () => {
  // 注意：直播那块**故意没有**：它的 chip 和口令池那行说的是同一件事，而且 chip 上没有时间，
  // 「作用不明显，反而会误导，因为连时间都没有」—— 见下面那条负向用例。
  for (const [box, detail, when] of [
    ['daily-accounts', 'daily-account-detail', 'daily-accounts-when'],
    ['exchange-accounts', 'exchange-account-detail', 'exchange-accounts-when'],
  ]) {
    assert.ok(html.includes(`id="${box}"`), `缺 #${box}`);
    assert.ok(html.includes(`id="${detail}"`), `缺 #${detail}`);
    // 注意：每块都要能回答「这是**什么时候**的」（说此前，也没人知道此前是什么时候）
    assert.ok(html.includes(`id="${when}"`), `缺 #${when}（上一轮的时间）`);
  }
  assert.ok(/上一轮（\$\{stamp\(ms\)\}）/.test(js), 'chips 上面那行要写清是上一轮什么时候');
  assert.ok(/if \(whenBox\) whenBox\.textContent = '';/.test(js), '没有上一轮时不许留一行空标签');
  // 同一次触发的几条按 `at` 归组（id 里带账号，各不相同）
  assert.ok(/const runAt = list\[0\]\.at;/.test(js), '按触发时刻归组');
  assert.ok(/list\.filter\(\(x\) => x\.at === runAt\)/.test(js), '只画这一次的');
  // 名字用记录里的 `who`，不靠 note 猜
  assert.ok(/const who = one\.who \|\|/.test(js), '要用记录里的 who');
  // 明细点开才拉
  assert.ok(/api\('\/runs\?id=' \+ encodeURIComponent\(runId\)\)/.test(js), '点开才拉那一次的步骤');
  assert.ok(/sort\(\(a, b\) => Number\(a\.ok\) - Number\(b\.ok\)\)/.test(js), '失败的要排前面');
  // 一行一个**用户认得的任务**，说的是**发生了什么**（不写"成了/成功"这种抽象词）
  assert.ok(/function stepLine\(step\)/.test(js), '缺 stepLine');
  assert.ok(/if \(!step\.ok\) return `\$\{name\}：没成/.test(js), '没成要带原因');
  assert.ok(/return `\$\{name\}：\$\{why === '' \? '好了' : why\}`;/.test(js), '成了也说"发生了什么"');
  // 注意：到步数上限也报「成了」：那是内部预算，而且"刚好做完"和"到上限"在这一步分不出
  assert.ok(!/还有没做完的/.test(js), '不许对用户说"还有没做完的"（可能是假话）');
  assert.ok(!/步数上限/.test(js), '不许把步数漏到界面上');
  // 管道步骤由后端标 `plumb`（界面不许自己维护名字表 —— 那本身就是黑话漏进界面）
  assert.ok(/if \(step\.plumb === true && step\.ok\) return null;/.test(js), '管道步骤成功时不出现');
  assert.ok(!/换票/.test(js), '界面代码里不许出现「换票」这种词');
});

test('定时弹窗：cron / 提前秒数 / 截止时间 / 每号次数', async () => {
  for (const id of ['ex-plan-cron', 'ex-plan-until', 'ex-plan-lead-sec', 'ex-plan-max', 'ex-plan-account']) {
    assert.ok(html.includes(`id="${id}"`), `缺 ${id}`);
  }
  // 保存时要把这些一起交给后端；只写目标的话，界面上调了也不生效。
  for (const k of ['cron', 'until', 'maxRuns', 'leadSec', 'prizeId', 'prizeName', 'accountId']) {
    // 保存体是多行对象；从 `action: 'save'` 往后找这个字段即可。
    assert.ok(new RegExp(`action: 'save',[\\s\\S]*?${k}`).test(js), `保存没带 ${k}`);
  }
  // 一天多个整点：cron 的占位/说明要出现，不能又退回单个“几点”下拉。
  assert.ok(/0 10,20 \* \* \*/.test(html), '要给出多整点示例');
  assert.ok(!/id="ex-plan-hour"/.test(html), '不再有单独的“每天几点”输入');
  assert.ok(/提前 \$\{leadSec\}s 启动/.test(js), '预览要写提前秒数');
});

test('⚠ 定时抢兑由弹窗负责，页面上不再铺一块定时设置', async () => {
  // 入口在清单/关注行的「定时」；弹窗里有时刻、提前量和实时预览。
  assert.ok(/id="ex-plan-dialog"/.test(html), '缺定时弹窗');
  assert.ok(/function openPlanDialog\(/.test(js), '缺打开弹窗');
  assert.ok(/function updatePlanPreview\(/.test(js), '缺排期预览');
  assert.ok(!/id="ex-plan-open"/.test(html), '页面上不再有「设置定时」区块');
  // 时长要进位：`1278 分 34 秒` 没人算得出那是多久
  assert.ok(/return m === 0 \? `\$\{h\} 小时` : `\$\{h\} 小时 \$\{m\} 分`;/.test(js), '超过一小时要进位');
});

test('⚠ 运行日志重启后还在（面板的内存环重启就空，插件自己留一份）', async () => {
  // 验证：「调用方每次重启后运行日志里的旧记录就没了」。
  // 面板的 SSE 底子是内存环；插件这一侧把同样的行写进 state（SQLite），重启照旧在。
  assert.ok(/path: `\$\{base\}\/log\/tail`/.test(routesSource()), '缺 /log/tail');
  assert.ok(/export function appendRing\(/.test(srcOf('src/mcloud/logRing.ts')), '缺环形副本');
  assert.ok(/export const RING_MAX = 400;/.test(srcOf('src/mcloud/logRing.ts')), '要有上限');
  assert.ok(/'mcloud\.log\.ring': 'global'/.test(srcOf('src/store/keys.ts')), '环是全局的（不属于某个号）');
  assert.ok(/export function logBoth\(/.test(srcOf('src/mcloud/log.ts')), '两个去处要收在一处');
  // 三块任务页都走 logBoth
  for (const f of ['src/entries/daily.ts', 'src/entries/exchange.ts', 'src/entries/live.ts']) {
    assert.ok(/logBoth\(store,/.test(taskSource(f)), `${f} 还没走 logBoth`);
  }
  // 界面：**先连实时流，再异步补历史**。`/log/tail` 是插件路由，任务在跑时
  // 会排队到任务结束；等它回来才 connect 就是"日志要等任务跑完才出现"。
  assert.ok(/async function seed\(\)/.test(js), '缺"铺历史"');
  assert.ok(/connect\(q\);\s*void seed\(\);/.test(js), '顺序必须是先实时后历史');
  assert.ok(/if \(shown > 0\) return;/.test(js), '历史回来时实时已有行就不许清屏');
  assert.ok(/上面是上次留下的，下面是新的/.test(js), '要标出"这里是分界"');
  // 注意：分界线不能用 `.term-empty`：`paint()` 每画一行都会把它删掉
  assert.ok(/gap\.className = 'term-gap';/.test(js), '分界线要自己的类');
  // 环里存 ISO，面板给的是本地时间 —— 两边都要能显示对
  assert.ok(/\^\\d\{4\}-\\d\{2\}-\\d\{2\}/.test(js), '两种时间形状都要吃');
});

test('⚠ 级别下拉对**历史**也生效（原来只管实时流：选「只看错误」下面照样一排 info）', async () => {
  // 用户圈的正是这个自相矛盾：页头写「只显示「只看错误」」，行里全是 `info`。
  // 根因：`level` 是发给服务端的参数，而服务端只滤**实时流**；
  // 历史是本地从 `/log/tail` 铺的，不经那道闸 ⇒ 必须在 `seed()` 里自己滤。
  assert.ok(/function levelPasses\(lv\)/.test(js), '缺"这一行过不过门槛"的判断');
  assert.ok(/if \(!levelPasses\(one\.l\)\) continue;/.test(js), '铺历史时要按级别跳过');
  // 顺序：先判门槛再画（不是画完再删 —— 那样分界线/计数都会算错）
  const seed = js.slice(js.indexOf('async function seed()'), js.indexOf('function open()'));
  assert.ok(
    seed.indexOf('levelPasses') < seed.indexOf('paint({ data:'),
    '门槛要在 paint 之前',
  );
  // 一行都没滤出来别写"上面是上次留下的"，也**别留白屏**（F-091 那张截图）
  assert.ok(/没有过这道门槛的/.test(js), '历史被滤空时要说清为什么');
  // 认不出的级别当最低档，不猜它是高的
  assert.ok(/LEVEL_RANK\[lv\] \?\? 0/.test(js), '未知级别要按最低档');
});

test('⚠ 页头那个数报**屏上摆了几行**，不再报服务端环', async () => {
  // 原来那句是 `mcloud-live · 缓冲 15 行 · 只显示「只看错误」` —— 筛到屏上只剩 6 行，
  // 页头还报环里的全量。同一句话里"只显示 X"和"缓冲 15"自己打自己。
  assert.ok(/function setMeta\(tail\)/.test(js), '页头那句要有一个统一的出处');
  assert.ok(/显示 \$\{shown\} 行/.test(js), '那句要报屏上的行数');
  assert.ok(!/缓冲 \$\{/.test(js), '「缓冲 ${…}」那口径不许回来');
  // `shown` 只数 `.term-line`（分界线与空态那句不算）
  assert.ok(/el\.className = `term-line term-line-\$\{lv\}`/.test(js), '每行都带 .term-line');
  assert.ok(
    /if \(cut\.classList\.contains\('term-line'\)\) shown -= 1;/.test(js),
    '超 400 行从上面砍时，屏上的数要跟着减（否则页头会越报越多）',
  );
  // 环的数字只在**真丢了东西**时出场 —— 那才是"日志少了一段"需要的解释
  assert.ok(/p\.dropped \? `环里淘汰了 \$\{p\.dropped\} 行` : '已连上'/.test(js), '环的口径只留淘汰数');
  // 换筛选/清空/重铺历史都要归零，不然数是上一道的
  for (const fn of ['async function seed()', 'function clearNow()', 'function reload()']) {
    const body = js.slice(js.indexOf(fn), js.indexOf(fn) + 900);
    assert.ok(/shown = 0;/.test(body), `${fn} 里要把屏上的行数归零`);
  }
  // 每画一行都会调 setMeta ⇒ 文本没变就别碰 DOM
  assert.ok(/if \(meta\.textContent !== text\) meta\.textContent = text;/.test(js), '写之前要比一下');
});

test('⚠ 直播页第一行说"在听什么"，不是"池子里有几条口令"', async () => {
  // 验证：这两件事接不上。顺序必须是：正在听 > 下一场几点 > 还没探到。
  assert.ok(/const listening = !!\s*\(/.test(js), '先判在不在听');
  assert.ok(/lr\.step === 'listen'/.test(js) && /windowStartMs/.test(js), '用窗口起点判活，不拿过期状态');
  assert.ok(/listening[\s\S]{0,40}\? `正在听/.test(js), '在听就说在听');
  assert.ok(/下一场 \$\{next\}/.test(js) && /还没探到下一场/.test(js), '没在听就说下一场');
  // 主播在播 ≠ 插件在听。第一行只说**插件在不在干活**；
  // 把"在播"写成主状态会和副标题打架（标题「正在直播」+ 副标「现在没在听」）。
  // 读数由"进页时探一次"保证是现在（见下面那条），所以这里可以直接说现在
  assert.ok(/」正在直播`/.test(js), '在播就说"正在直播"');
  assert.ok(!/setText\('live-hero', valid > 0/.test(js), '第一行不许是口令条数');
  // 口令条数降级到第二行，并且说清"要人贴"
  // 口令条数**不在**第二行（那是口令池那一块的属性）
  assert.ok(!/手里有 \$\{valid\} 条口令能用/.test(js), '第二行不报口令条数');
  assert.ok(/const poolHead = valid > 0 \? `手里有 \$\{valid\} 条能用的口令` : '还没有能用的口令';/.test(js), '条数挪到口令池那行');
  // 第二行说"在不在听 + 为什么"
  assert.ok(/现在没在听 —— \$\{why\}/.test(js), '要带原因');
  assert.ok(/谁都没开播/.test(js), '一间都没播');
  assert.ok(/有 \$\{g\.liveCount\} 间在播，但没有「\$\{target\}」的房间/.test(js), '别人在播要说清不是哪个主播');
  // target 现在提在函数顶部算（标题与副标题共用一份），兜底还在
  assert.ok(/String\(gateNow\.target \|\| '目标主播'\)/.test(js), '旧读数没有名字时要有个不别扭的兜底');
});

test('直播页能设听弹幕时长（照 mcloud Rust 的 5–1800 秒）', async () => {
  const html = srcOf('webui/index.html');
  assert.ok(html.includes('id="live-listen-seconds"'), '要有输入框');
  assert.ok(/id="live-listen-seconds"[^>]*min="5"[^>]*max="1800"/.test(html), '范围要写清 5–1800');
  assert.ok(/api\('\/config'/.test(js), '保存走已有的 /config 任务级接口');
  assert.ok(/live-listen-save/.test(js), '要有保存按钮');
  assert.ok(/听弹幕中/.test(liveSource()), '长连接期间要打进度，不能 70 秒零日志');
});

test('直播日志不刷屏：听弹幕每拍不落一条，零口令不报成功', async () => {
  const live = liveSource();
  assert.ok(!/while \(Date\.now\(\) < listenDeadline\)[\s\S]{0,300}step\('听弹幕'/.test(live), '循环里不能每拍 push 一条步骤');
  assert.ok(/listenPushed/.test(live), '听完只落一条结论');
  assert.ok(/没捡到能用的口令/.test(live), '零口令要如实说');
  assert.ok(/跳过：/.test(live), '全都没领时不能写成都成了');
});

test('⚠ 听弹幕那行只说人关心的：几条弹幕、几条口令', async () => {
  const src = srcOf('src/mcloud/tasks/liveListen.ts');
  assert.ok(/收到 \$\{st\.danmakuFrames\} 条弹幕/.test(src), '要报弹幕数');
  assert.ok(/捡到 \$\{st\.codes\.length\} 条口令/.test(src), '要报口令数');
  assert.ok(!/帧 \$\{st\.frames\}/.test(src), '帧数/心跳是排查用的，不进这行');
});

test('⚠ 兑换页那一行不许把"翻译表"当字符串印出来（`[object Object]`）', async () => {
  // `e.verdictText` 是一张 `verdict → 中文` 的表；`setText` 会 `String(表)`。
  assert.ok(!/setText\('ex-note', r \? e\.verdictText/.test(js), '不许把整张表塞进这一行');
  // 注意：：数据源的名字从 `rows` 换成 `exPicks`（全量清单那份缓存）。
  // "先数出几件能换"这件事**不许丢**，所以判据跟着换名，不是删掉。
  assert.ok(/const can = exPicks\.filter\(\(p\) => p\.verdict === 'ok'\)\.length;/.test(js), '要先数出几件能换');
  assert.ok(/件，其中 \$\{can\} 件现在能换/.test(js), '结论要具体');
  // 表格里的"能不能换"要走那张表翻成人话，不许直接印 ok / tomorrow 这种码
  assert.ok(/const say = \(v\) => \(e\.verdictText && e\.verdictText\[v\]\) \|\| v \|\| '';/.test(js), '要翻成人话');
  assert.ok(/\$\{esc\(say\(p\.verdict\)\)\}/.test(js), '表格要用翻译后的说法');
});

test('⚠ 直播页的时间说人话（`2026-10-20 14:30:00` → `10-20 14:30`）', async () => {
  assert.ok(/function shortWhen\(v\)/.test(js), '缺 shortWhen');
  assert.ok(/if \(day === today\) return `今天 \$\{hm\}`;/.test(js), '今天直说');
  assert.ok(/if \(day === tomorrow\) return `明天 \$\{hm\}`;/.test(js), '明天直说');
  assert.ok(/const next = shortWhen\(pool\.nextStart/.test(js), 'hero 里要用它');
});

test('⚠ 直播那两句内部说法（门开着/门关着）不许出现在给用户看的句子里', async () => {
  for (const f of ['src/mcloud/tasks/liveRoomRules.ts', 'src/mcloud/liveGate.ts', 'src/mcloud/tasks/liveListen.ts']) {
    const src = taskSource(f);
    assert.ok(!/门关着：|门开着：/.test(src), `${f} 里还有"门"这种说法`);
  }
  assert.ok(/正在听：\$\{KOULING_ANCHOR\} 开播了/.test(srcOf('src/mcloud/tasks/liveRoomRules.ts')), '开播要说"正在听"');
  assert.ok(/现在没在听：谁都没开播/.test(srcOf('src/mcloud/tasks/liveRoomRules.ts')), '没播要说"没在听"');
});

test('⚠ 老记录里的旧说法就地翻掉（冷却十几小时，不能等下次真探）', async () => {
  const src = srcOf('src/mcloud/tasks/liveListen.ts');
  assert.ok(src.includes('门关着（合并后 (\\d+) 间房）'), '要把"合并后 N 间房"翻过来');
  assert.ok(/\.replace\(\/门关着\/g, '现在没在听'\)/.test(src), '老记录里的"门关着"也要翻');
});

test('⚠ 直播：口令只收**一次**（一个账号听到，所有账号都能用）', async () => {
  const live = liveSource();
  // 「一个听到其他人就能用了」
  assert.ok(/function collectOnce\(/.test(live), '收口令要独立成一支');
  assert.ok(/function drawOnce\(/.test(live), '领取才是按账号的那一支');
  // 第 4 个参数是账号档位（auto/manual），要和 `forEachTaskAccount` 同一档，
  // 否则验口令用的号和收尾的账号 id 对不上（见 `collectOnce` 的参数说明）。
  assert.ok(/if \(index === 0 && !manual\) \{[\s\S]{0,240}?collectOnce\(ctx, deps, startedMs(?:, [^)]+)?\)/.test(live),
    '只有第一个账号去收，且人贴了口令就不收');
  assert.ok(/return (?:await )?drawOnce\(ctx, deps, startedMs, manual \? manualCodes : null\);/.test(live), '每个账号都领（手动只领贴的那条）');
  // 听窗口不能再按账号摊预算
  assert.ok(!/runLive\(deps, startedMs\)/.test(live), '不再有"每账号跑一遍"');
  // 截止按**整趟**算，**不按账号数扣减**：原来那套"25 秒/号 + 10 秒底"的预留
  // 会把听弹幕本身截短 —— 预算一紧 `Math.max(0, 预算 − 预留)` 落到 0，
  // 循环一次都不进，日志写成「听了 0 拍」，看着像压根没去听。
  // 听多久由用户设的 `listen_seconds` 决定，别在"听"这一步替"领"做减法。
  assert.ok(
    /const listenDeadline = runStartMs \+ loadListenSeconds\(deps\.store\) \* 1000/.test(live),
    '截止 = 开始 + 用户设的听时长',
  );
  assert.ok(!/drawReserveMs/.test(live), '不再按账号数扣减听窗口');
  // 获取口令阶段的日志不挂在某个账号名下
  assert.ok(/logBoth\(store, 'start', '口令', at\)/.test(live), '收口令要单独一段');
  // 注意：直播要同时刷新「自动定时」（下一场 + 1 小时）。丢了调用点不会报错，
  // 只会让「睡到下一场」永远不生效 —— 的 e2e ⑨ 逮到过一次。
  assert.ok(/runLiveAuto\(/.test(live), '直播要顺手刷新自动定时');
});

test('⚠ 直播收口令读**第一个账号的袋**，不能读模块级 store', async () => {
  const live = liveSource();
  const start = live.indexOf('function collectOnce(');
  const end = live.indexOf('function drawOnce(');
  assert.ok(start >= 0 && end > start, '两段要能切开');
  const body = live.slice(start, end);
  // 模块级 store 是 default 袋；直播读数/池子写在 159 的袋里。
  // 读错袋的实拍：159 的读数 active=true，日志却报「2 间福建移动」然后跳过。
  // 必须带 `nowIso`：过期的读数（跨天）要当没有，否则昨天的 active=true
  // 会让"今天没播"被判成"开播了"。
  assert.ok(/readGateReading\(deps\.store, deps\.nowIso\)/.test(body), '门读数要从 deps.store 读，并判过期');
  assert.ok(/loadPoolFrom\(deps\.store\)/.test(body), '池子必须从 deps.store 读');
  assert.ok(!/readGateReading\(store[,)]/.test(body), '不许再读模块级 store');
  assert.ok(!/loadPoolFrom\(store\)/.test(body), '不许再读模块级 store');
});

test('⚠ 每行日志都带账号短名前缀（昵称原样，手机号 3+4）', async () => {
  for (const f of ['src/entries/daily.ts', 'src/entries/live.ts', 'src/entries/exchange.ts']) {
    const s = taskSource(f);
    assert.ok(/const tag = `\[\$\{shortLabel\(who\)\}\]`;/.test(s), `${f} 缺短名前缀`);
    assert.ok(/`\$\{tag\} \$\{shown\}`/.test(s), `${f} 的步骤行没带前缀`);
    assert.ok(/`\$\{tag\} \$\{tail\}`/.test(s), `${f} 的段尾没带前缀`);
  }
  assert.ok(
    /if \(\/\^1\\d\{10\}\$\/\.test\(label\)\) return `\$\{label\.slice\(0, 3\)\}\*\*\*\*\$\{label\.slice\(-4\)\}`;/.test(
      srcOf('src/mcloud/taskAccounts.ts'),
    ),
    '手机号要掩成 3+4',
  );
});

test('⚠ 直播没开始就整趟跳过：不逐账号输出「领小红花没开 / 都成了」', async () => {
  const live = liveSource();
  // 第一段说“没在播”时，后面的账号连 drawOnce 都不进
  assert.ok(/if \(one\.stopped\) stopAll = true;/.test(live), '要记住“整趟停”');
  assert.ok(
    /if \(stopAll\) return \{ steps: \[\] as RunStep\[\], detail: \[\] as string\[\]/.test(live),
    '停掉之后不许再发领取请求',
  );
  assert.ok(/if \(c !== null && c\.stopped\)/.test(live), '日志侧也要早退');
  assert.ok(
    /本次不领 —— \$\{reason\}；跳过 \$\{runs\.length\} 个账号/.test(live),
    '只留一行“跳过 N 个账号”',
  );
  // 早退必须在“每个账号一段”之前，否则还是每个号都印
  assert.ok(
    live.indexOf('c.stopped') < live.indexOf('for (const one of runs)'),
    '早退要在账号循环之前',
  );
});

test('⚠ 先验开播再决定要不要听（参考 mcloud `live_room.rs:1603`）', async () => {
  const live = liveSource();
  assert.ok(/if \(gate === null \|\| gate\.active !== true\) \{/.test(live), '没开播要早退');
  assert.ok(/今天没有直播（谁都没在播）/.test(live), '一间都没播');
  assert.ok(/间在播，但没有一间是「\$\{KOULING_ANCHOR\}」的/.test(live), '别人在播');
  const atGate = live.indexOf('if (gate === null || gate.active !== true) {');
  const atRoom = live.indexOf("step('小红书主页口令'");
  assert.ok(atGate > 0 && atRoom > atGate, '小红书必须在开播之后');
  // 排期：一天两次
  assert.ok(/'30 10,15 \* \* \*'/.test(live), '每天 10:30 / 15:30');
  assert.ok(!/'\*\/5 \* \* \* \*'/.test(live), '每 5 分钟太频繁');
});

test('⚠ 门问不出来就**到此为止**：不去小红书、不听弹幕', async () => {
  // 以前是"警告一句、继续试"（照参考实现 `hasActiveLiveRoom`，怕偶发失败丢掉整场）。
  // 代价：门都问不出来时，后面照样打小红书、照样听弹幕 —— 一串注定拿不到东西的请求，
  // 而真正的原因（门为什么失败）被埋在后面那堆噪声里。
  // 判据：没有"现在在播"这个前提，抓到的东西一定无效。
  const live = liveSource();
  assert.ok(/if \(!gateOut\.ok\) \{/.test(live), '门失败要单独一条路');
  assert.ok(/return done\(false, `门没问出来/.test(live), '门失败要当场收尾');
  assert.ok(!/（继续试一次）/.test(live), '不再"继续试"');
  // 门失败那一支必须在小红书之前返回
  const gateFail = live.indexOf('if (!gateOut.ok) {');
  const xhs = live.indexOf("'小红书：开始看口令发布方主页'");
  assert.ok(gateFail > 0 && xhs > gateFail, '门失败要排在小红书之前');
  const tail = live.slice(gateFail, gateFail + 400);
  assert.ok(/return done\(/.test(tail), '门失败那一支要直接 return，不能落下去');
});


test('⚠ 保存账号选择校验的是**排期任务名**，不是内部步骤名（曾经每次 400）', async () => {
  const routes = routesSource();
  const ta = srcOf('src/mcloud/taskAccounts.ts');
  assert.ok(/export const SCHEDULED_TASKS = \['日常', '兑换', '直播'\] as const;/.test(ta), '要有这一份');
  assert.ok(/SCHEDULED_TASKS as readonly string\[\]\)\.includes\(task\)/.test(routes), '路由要用它');
  assert.ok(!/TASK_NAMES as readonly string\[\]\)\.includes\(task\)/.test(routes), '不能再用步骤名那套');
  // 三份排期注册的名字要和常量对得上（防漂移）
  const pairs: [string, string][] = [
    ['src/entries/daily.ts', '日常'],
    ['src/entries/exchange.ts', '兑换'],
    ['src/entries/live.ts', '直播'],
  ];
  for (const [f, name] of pairs) {
    // 注册走 registerTask（P5 整合）：名字是对象里的键
    assert.ok(
      new RegExp(`registerTask\\(\\s*\\{\\s*plugin: '[^']+',\\s*name: '${name}'`).test(taskSource(f)),
      `${f} 注册的名字要是 ${name}`,
    );
  }
});

test('⚠ 账号选择：取消一格 = 剩下那些（不能反成"只留这一格"）', async () => {
  // `all:true` 时每一格都是勾着的；按"勾了它"去推会得到 ids:['移动'] —— 正好反了
  // 允许中间夹一个类型 cast（checkJs 需要 NodeListOf<PanelEl>）—— 判据是「从 DOM 读」，
  // 不是「这一行必须一字不差」（checkJs 需要类型转换）。
  assert.ok(
    /const ids = \[\.\.\.(?:\/\*\* @type \{[^}]*\} \*\/ \()?panel\.querySelectorAll\('input\[data-pick\]'\)\)?\]/.test(js),
    '要以 DOM 为准',
  );
  assert.ok(!/const has = \(cur\.picked \|\| \[\]\)\.includes\(id\);/.test(js), '别再自己推');
});

test('⚠ 日志筛在「提醒以上」时必须自己解释', async () => {
  assert.ok(/function levelNote\(\)/.test(js), '要有个"当前筛选叫什么"的小函数');
  assert.ok(/只显示「\$\{only\}」/.test(js), '空态要说清筛选');
  assert.ok(/切回「全部」/.test(js), '要给出怎么看到');
  // 单发一条 toast 会被 0.4 秒后的「跑完了」覆盖 ⇒ 提示跟在结果那句里
  assert.ok(/const hidden = only === '' \? '' : ` · 日志只显示「\$\{only\}」，这趟的行大多被挡掉了`;/.test(js), '提示要跟结果一起说');
});

test('⚠ 级别要从 `TERMS[k].el()` 里取（`TERMS[k].level` 是 undefined）', async () => {
  assert.ok(/const lv = TERMS\[key\] \? TERMS\[key\]\.el\(\)\.level\.value : 'info';/.test(js), '要经 el()');
  assert.ok(!/TERMS\[key\]\.level \?/.test(js), '别直接读 .level');
});

test('⚠ 级别下拉每次进页面都回「全部」（浏览器会恢复上次的选择 ⇒ 空屏）', async () => {
  assert.ok(/function resetTermLevels\(\)/.test(js), '要有显式复位');
  assert.ok(/el\.level\.value = 'info';/.test(js), '回「全部」');
  assert.ok(/addEventListener\('pageshow', resetTermLevels\)/.test(js), 'pageshow 之后再复位一次（恢复发生在它之前）');
  // 别用 autocomplete="off"（项目里有用例禁它，MDN 也不建议）
  assert.ok(!/autocomplete="off"/.test(srcOf('webui/index.html')), 'HTML 里不许出现');
});

test('⚠ 自检要探「宿主有没有 native TLS」——直播那条链全靠它', async () => {
  const st = srcOf('src/selftest.ts');
  // 面板被重编成不带 `--features legacy-tls` 时，直播第一步就 warn「没成」，
  // 而自检那时候是绿的 —— 真撞到过。
  assert.ok(/宿主支持 native TLS（直播那条链要它）/.test(st), '要有一条检查');
  assert.ok(/tls: 'native'/.test(st), '探法要真的用 native');
  // 注意：http_fetch 失败是**返回 {error}**，不是抛 —— 只写 catch 会永远判 false
  assert.ok(/\{ error\?: string \}\)\.error/.test(st), '要读 {error} 字段');
  assert.ok(/!\/legacy-tls\/\.test\(err\)/.test(st), '判据是"错误里没有 legacy-tls 那句"');
});

test('⚠ 票的事内部处理：界面不提"手机端凭据几点过期"（用户不关心）', async () => {
  const s = srcOf('src/mcloud/session.ts');
  assert.ok(/export function jwtExpiryOf\(raw: string, nowIso: string\)/.test(s), '内部要有"票还有效吗"的判据');
  // 卡片上不许出现这条 —— 那是机制，不是用户要做的事
  assert.ok(!/手机端凭据/.test(js), '账号卡不许写"手机端凭据…"');
  // 续不上时才给下一步，且不提时间
  const d = dailySource() + srcOf('src/mcloud/dailyRun.ts');
  assert.ok(/登录状态失效了，去「账号」页重新导入会话/.test(d), '走投无路时给动作');
  assert.ok(!/手机端凭据 \$\{clock\} 过期了/.test(d), '别把"几点过期"摆给用户');
  // 续票本身要按账号（F-095）
  assert.ok(/needExchange\(deps\.store, /.test(d), '续票按账号');
});


test('⚠ 三个号同一句话时合成一枚 chip（三枚一模一样的是噪声）', async () => {
  const js = srcOf('webui/app.js');
  assert.ok(/new Set\(sameRun\.map\(restOf\)\)\.size === 1/.test(js), '要判"是不是同一句话"');
  assert.ok(/name\.textContent = `\$\{sameRun\.length\} 个账号`/.test(js), '合成后要说清是几个号');
  // 只有**一次运行**里的记录才比（跨轮的旧记录不能混进来）
  assert.ok(/const sameRun = list\.filter\(\(x\) => x\.at === runAt\);/.test(js), '只比同一趟');
});

test('⚠ 直播那块不再画账号 chip（重复且没有时间信息）', async () => {
  const js = srcOf('webui/app.js');
  const html = srcOf('webui/index.html');
  // 负向钉住：谁想加回来，先看 app.js 里那段注释（要加就带时间、并说清是哪一轮）。
  assert.ok(!/renderAcctChips\('live-accounts'/.test(js), '直播不许再画账号 chip');
  assert.ok(!html.includes('id="live-accounts"'), '直播的 chip 容器要删干净');
  assert.ok(!html.includes('id="live-account-detail"'), '直播的明细容器要删干净');
  // 此前到底领到没有，由口令池那行说（别整块信息一起消失）
  assert.ok(/setText\('live-pool-line'/.test(js), '口令池那行要留着');
});

test('⚠ 颜色一律走面板 token（写死的深色在浅色主题下会翻车）', async () => {
  const css = srcOf('webui/style.css');
  // 面板 theme.css 里**没有** --bg-2 / --fg-dim 这两个名字
  assert.ok(!/var\(--bg-2/.test(css), '--bg-2 不是面板的 token');
  assert.ok(!/var\(--fg-dim/.test(css), '--fg-dim 不是面板的 token');
  // 终端块曾经写死 #0b0e14：浅色主题下就是白纸上的一条黑砖
  assert.ok(!/background:\s*#0b0e14/.test(css), '终端底色要走 --bg-deep');
  assert.ok(/background:\s*var\(--bg-deep\)/.test(css), '终端底色 = --bg-deep（与面板的 .console 同源）');
  // 语义色也别写死（亮绿/亮红在白底上看不清）
  for (const bad of ['#56d364', '#ff7b72', '#e8a0a0', '#8b949e', '#c9d1d9', '#e3b341']) {
    assert.ok(!css.includes(bad), `别写死 ${bad}`);
  }
});

test('明细清单在弹窗里必须自己滚（用户报「详情不能滑动」）', async () => {
  const css = srcOf('webui/style.css');
  const m = /#beans-detail\s*\{[^}]*\}/.exec(css);
  assert.ok(m, '`style.css` 里没有 `#beans-detail` 规则 —— 明细清单会退回「被压扁 + 裁掉」');
  const rule = m[0];
  // 真因：`.list` 自己写着 `overflow: hidden`（为了圆角切边），**非 visible 的 overflow
  // 会让 flex item 的自动最小尺寸变成 0** ⇒ 它在纵向 flex 的 `.dialog-body` 里被压到
  // 剩余高度，超出部分直接裁掉（验证 12 笔：内容 714px 压成 352px，只看得见 6 行，
  // 滚动条和滚轮都无处可滚）。所以这两条不是"可选的优化"，删了就复发。
  assert.match(rule, /overflow-y:\s*auto/, '清单要自己滚');
  assert.match(rule, /min-height:\s*0/, '清单要允许在 flex 里收缩（缩了才有得滚）');
});

test('⚠ 面板缺直播支持时：当成**构建缺陷**报出来，并且别再去试', async () => {
  const live = liveSource();
  const cap = srcOf('src/mcloud/hostCap.ts');
  // 判据要在最前面（门之前）—— 否则每条路都以同一条 TLS 报错收场
  const capAt = live.indexOf("cap.verdict === 'no'");
  const gateAt = live.indexOf("drain(runLiveGate");
  assert.ok(capAt > 0 && capAt < gateAt, '能力判据必须排在"有没有开播"之前');
  // 给用户的话不许提 --features（那是编面板的人的事）
  assert.ok(!/capNote[\s\S]{0,400}--features/.test(cap), '不给用户看 --features');
  assert.ok(/构建缺陷/.test(cap), '要说清这是构建缺陷，不是配置问题');
  assert.ok(/换一个正常的面板构建/.test(cap), '要给唯一能做的动作');
  // 默认就带 —— 所以"缺"只可能是编漏了；级别必须是 error（warn 会被当成偶发）
  assert.ok(/capOnly/.test(live), '要认出"这一段只有能力那一步"');
  assert.ok(
    /logBoth\(store, 'error', c\.detail\[0\]/.test(live),
    '用 error 级别、且只印一行（段头+步骤+段尾说同一句话 = 噪声）',
  );
  // logBoth 要真的支持 error/fatal 和语义类型（级别联合在端口里，log.ts 转发）
  const logSrc = srcOf('src/mcloud/log.ts') + srcOf('src/ports/log.ts');
  assert.ok(/export type LogLevel =/.test(logSrc), 'logBoth 要有类型联合');
  for (const lv of ['debug', 'info', 'warn', 'error', 'fatal', 'start', 'success', 'fail']) {
    assert.ok(logSrc.includes(`'${lv}'`), `logBoth 要收 ${lv}`);
  }
  // 级别 → 宿主写法的映射在 host/panel/impl.ts 的 panelLogger（端口只定义联合）
  const implSrc = srcOf('src/host/panel/impl.ts');
  assert.ok(/case 'fatal':\s*emit\('error', '\[fatal\] '/.test(implSrc), 'fatal 要真的转发给面板');
  // 结论要缓存，别每次都探
  assert.ok(/export const CAP_TTL_MS/.test(cap), '要缓存');
});

test('⚠ 「数据」页第一格是主动请求的：开这一页自己取，只有"要新的"才点刷新', async () => {
  const js = srcOf('webui/app.js');
  const html = srcOf('webui/index.html');
  // 切到「数据」就自动取一次
  // 注意：：这一句外面加了 `{ }`（同一处还要画趣玩AI 那张卡，而那张卡**不发请求**）
  assert.ok(/if \(name === 'data'\) \{[\s\S]{0,80}?autoFetchBeansOnce\(\);/.test(js), '开这一页要自己取');
  // 只取一次（切回来不重打 —— 那是按账号一枪的请求）
  assert.ok(/let beansAutoFetched = false;/.test(js), '要有"只自动取一次"的闸');
  // 按钮叫「刷新」（不是「取一次」—— 用户不用先点一下）
  assert.ok(/id="beans-refresh"[^>]*>刷新</.test(html), '按钮要叫「刷新」');
  assert.ok(!/取一次/.test(html), '不许再让人"点一下才取"');
  // 卡片式布局：数据页里每格各自一张 card（沙箱能力那张已删，现在两张）
  const dataBlock = html.slice(html.indexOf('id="block-data"'), html.indexOf('</main>'));
  const cards = (dataBlock.match(/<div class="card">/g) || []).length;
  assert.ok(cards >= 2, `数据页要卡片式（现在 ${cards} 张）`);
  assert.ok(/<span class="card-title">AI豆<\/span>/.test(html), '标题用面板的 card-title');
  assert.ok(/当前余额/.test(html) && /缓存 2 小时/.test(html), '数据页要说清当前余额和 2 小时缓存');
});

test('WebUI 里不再有「推送」这一块（配置/试发/规则全删）', async () => {
  const html = srcOf('webui/index.html');
  const js = srcOf('webui/app.js');
  assert.ok(!html.includes('data-block="push"'), '菜单里不该还有推送');
  assert.ok(!html.includes('id="block-push"'), '不该还有推送区块');
  assert.ok(!/id="push-/.test(html), '不该还有 push-* 输入/按钮');
  assert.ok(!/function renderPush\(/.test(js), '渲染函数要删');
  assert.ok(!/const PUSH_FIELDS/.test(js), '渠道表单定义要删');
  assert.ok(!/post\('push\//.test(js), '不该再从界面调 push 接口');
});

test('⚠ 日志终端先连 SSE，再异步补历史（否则任务跑完才看到日志）', async () => {
  const js = srcOf('webui/app.js');
  const start = js.indexOf('function open() {', js.indexOf('function makeTerm('));
  const end = js.indexOf('function connect(q) {', start);
  assert.ok(start >= 0 && end > start, '要能切开 open()');
  const body = js.slice(start, end);
  assert.ok(/connect\(q\);\s*void seed\(\);/.test(body), '顺序必须是先 connect、再 seed');
  assert.ok(!/seed\(\)\.then\(/.test(body), '不许再等 /log/tail 回来才连流');
  assert.ok(/if \(shown > 0\) return;/.test(js), '历史回来时实时已有行就不许清屏');
});

test('⚠ 日常**不设"今天跑过就跳过"**：一天两趟都跑，第二趟是兜底', async () => {
  const d = dailySource();
  // 那道闸必须没了 —— 插件没法证明所有小任务都到了预期，跳过就等于放弃兜底
  assert.ok(!/doneToday && !manual/.test(d), '不许再有"今天跑过就跳过"');
  assert.ok(/forEachTaskAccount\(ctx\.hub, '日常', p, transport, (?:async )?\(deps, acctId\) =>/.test(d), '每个账号都照跑');
  // 允许在 `onPhase` 前面夹别的选项（起先是 `deadlineAt`，整趟硬截止）
  assert.ok(/runDaily\(deps, \{[\s\S]{0,120}onPhase/.test(d), '步骤/阶段要边跑边打');
  assert.ok(/`DONE_KEY` 仍然要写[\s\S]{0,160}它现在是\*\*读数\*\*/.test(d), '完成标记只能作读数，不能重新变成跳过闸');
  // 面板侧那一格 `manual` 仍然有用（别的地方要判"谁触发的"）
  const t = srcOf('src/ports/panel.ts');
  assert.ok(/manual\?: boolean;/.test(t), '载荷类型要有 manual');
});


test('⚠ App 任务：已完成默认折叠、点开是按组展开的', async () => {
  const js = srcOf('webui/app.js');
  // 折叠行：带组标记与条数
  assert.ok(/data-more="1" data-g="\$\{esc\(g\.group\)\}" data-n="\$\{restItems\.length\}"/.test(js), '折叠行要带组和条数');
  // 按组展开（两个市场共用一个 <ul>，按父节点找会连另一组一起收）
  assert.ok(/if \(\(li\.dataset\.g \|\| ''\) !== g\) continue;/.test(js), '只展开本组');
  // 条数从 data-n 拿（展开后那句话里没有数字，re 不出来）
  assert.ok(/const n = more\.dataset\.n \|\| '';/.test(js), '条数来自 data-n');
  // 没做完的在前、折叠行在那几条之后
  const todoAt = js.indexOf('for (const it of todoItems) rows.push(line(it, false));');
  const moreAt = js.indexOf('data-more="1"', todoAt);
  assert.ok(todoAt > 0 && moreAt > todoAt, '折叠行要排在"没做完"那几条之后');
});

test('任务状态可切账号；每条带 taskId 和未完成时的步进', async () => {
  const html = srcOf('webui/index.html');
  const js = srcOf('webui/app.js');
  assert.ok(/id="matrix-account"/.test(html), '任务状态卡要有账号下拉');
  assert.ok(/id="matrix-refresh"/.test(html), '任务状态卡要有刷新按钮');
  assert.ok(/\/matrix\?account=/.test(js), '切账号读 /matrix?account=');
  assert.ok(/refresh=1/.test(js), '刷新按钮必须真请求（refresh=1）');
  assert.ok(!/totalSteps/.test(js), '不许再猜 24 这种总步数');
  assert.ok(/本机已上传/.test(js) && /本机已点过/.test(js), '本机证据要显示出来');
  assert.ok(/matrixAccountId/.test(js), '要记住用户选的账号');
  assert.ok(/taskId/.test(js) && /第 \$\{typeof it\.currStep === 'number' \? it\.currStep : 0\} 步/.test(js), '每条任务要带 id 和步号');
  assert.ok(/完成进度/.test(js) && /buttonOutDay/.test(js), '通知任务要显示完成进度');
  // 「攒够 N 个」那类（522）的进度在 `process` 里 —— 界面上必须能看见
  // （实际环境：`process:67`，而按钮话一直是「去完成」，一点进度都没有）
  assert.ok(/已累计/.test(js) && /it\.process/.test(js), '累计进度（process）要显示出来');
  assert.ok(/本月备份/.test(js) && /BACKUP_STEP_TEXT/.test(js), '备份进度要显示出来');
  assert.ok(/只读本地缓存，不发新请求/.test(js), '默认不请求上游要说清');
  assert.ok(/renderData\(r\.data \|\| \{\}, r\.account \|\| \{\}\)/.test(js), 'renderData 必须拿到账号表（否则下拉是空的）');
});

test('⚠「本次运行」按钮上的账号要真的更新（manual 那两个 id 不是按 key 拼的）', async () => {
  const js = srcOf('webui/app.js');
  const html = srcOf('webui/index.html');
  // 故障现场 截图：按钮写「本次运行：跟随自动」，展开面板里只有「测试」打勾。
  // 根因：`setText(`${cfg.key}-acct-label`, …)` 拼出来是 `daily-manual-acct-label`，
  // 而 HTML 里的元素叫 `daily-manual-label` ⇒ `setText` 找不到就静默不写，
  // 按钮永远停在 HTML 的默认文案，用户看不出该测试到底要跑谁。
  assert.ok(!/\$\{cfg\.key\}-acct-label/.test(js), '不许再按 key 拼 label 的 id');
  for (const id of ['daily-manual-label', 'live-manual-label']) {
    assert.ok(js.includes(`'${id}'`), `PICKERS 里要写死 ${id}`);
    assert.ok(new RegExp(`id="${id}"`).test(html), `HTML 里要有 ${id}`);
  }
});

test('⚠ 备份那一行不许自相矛盾：没成要写「没成」并带上原因', async () => {
  const js = srcOf('webui/app.js');
  // 故障现场：「本月备份：未开启（任务拓展：已完成）」—— 两句互相打脸。
  // 现在 done 只在复查读到备份已开启时成立；没成/判不了各有自己的词。
  assert.ok(/blocked: '没成'/.test(js), 'blocked 那档要显示「没成」');
  assert.ok(/unknown: '判不了'/.test(js), '读不到那一档要显示「判不了」');
  assert.ok(/backup\.why/.test(js), '要把原因带出来（否则只看到"没成"不知道为啥）');
  assert.ok(/shortWhy\(backup\.why, 60\)/.test(js), '这一行是副标题，原因要截短');
});

test('⚠ App 任务徽章**照抄上游那句**，不许一刀切印成「待做」（mcloud 的同一个错：`694e35f`）', async () => {
  const js = srcOf('webui/app.js');
  // 一刀切那个词不许回来（「这个待做容易误导，请与原接口文案一致」）
  assert.ok(!/'待做'/.test(js), '界面上还有写死的「待做」标签');
  assert.ok(!/待做 \$\{/.test(js), '计数那行还在写「待做 N」');
  // 徽章的词来自上游那三档 + 阶段线索，读不出才回落状态词
  assert.ok(/function appTaskView\(it\)/.test(js), '没有"照抄上游文案"的那个函数');
  for (const f of ['buttonOutText', 'buttonTextMiddle', 'buttonTextFinish', 'buttonActionMiddle']) {
    assert.ok(js.includes(f), `徽章没读上游那一格：${f}`);
  }
  assert.ok(/label: pick\(it\.buttonTextFinish, it\.buttonOutText\) \|\| '已完成'/.test(js), 'FINISH 要先看 textFinish');
  assert.ok(/\|\| '未完成'/.test(js), '读不出上游文案时要回落「未完成」，不是猜一个');
  // 桶（排序/折叠）与词（徽章）是两件事，但桶必须与写的那半同一条判据
  assert.ok(/function appTaskBucket\(it\)/.test(js), '排序的桶要单独一个函数');
  assert.ok(/if \(it\.state === 'FINISH'\) return 'done';\n  if \(it\.enable === 1\) return 'todo';/.test(js), '桶要与 judgeItem 同一条');
  // 上游文案是**网络来的字符串**，进 DOM 前必须 esc
  assert.ok(/<span class="badge \$\{view\.badge\}">\$\{esc\(view\.label\)\}<\/span>/.test(js), '徽章文案没转义');
});

test('⚠ 跨账号的同一句解释只说一遍（领小红花那个括号）', async () => {
  const log = srcOf('src/mcloud/tasks/stepLog.ts');
  assert.ok(/export function onceHint/.test(log), '要有 onceHint');
  assert.ok(/ONCE_HINTS = \['（要先在服务端那边开启）'\]/.test(log), '只对固定后缀生效，别做"任意重复就去重"');
  const d = dailySource();
  assert.ok(/const onceHints = new Set<string>\(\)/.test(d), 'daily 一趟一个 set');
  assert.ok(/onceHint\(line, onceHints\)/.test(d), 'daily 记日志时过一遍');
  const l = liveSource();
  assert.ok(/onceHint\(line, onceHints\)/.test(l), '直播那条链也一样');
});

test('CI 的 state 断言脚本：正例过、反例必须红（别让 CI 断言本身坏了没人知道）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-state-'));
  // 形状照 panel-llrt：任务在 `tasks`、表达式叫 `cron`（旧面板叫 jobs / schedule）。
  // 类型写明：下面几条反例会改字段，别让 TS 按字面量推成 null
  const good: {
    plugins: { name: string; error: string | null; suspended?: boolean }[];
    tasks: {
      name: string;
      plugin: string;
      cron: string;
      last_error: string | null;
      pending_adopt?: boolean;
    }[];
  } = {
    plugins: [
      { name: 'mcloud', error: null },
      { name: 'mcloud-daily', error: null },
      { name: 'mcloud-exchange', error: null },
      { name: 'mcloud-live', error: null },
    ],
    tasks: [
      { name: '日常', plugin: 'mcloud-daily', cron: '0 8,20 * * *', last_error: null },
      { name: '兑换', plugin: 'mcloud-exchange', cron: '0 10 * * *', last_error: null },
      { name: '直播', plugin: 'mcloud-live', cron: '30 10,15 * * *', last_error: null },
    ],
  };
  const run = (cmd: string, obj: unknown) => {
    const p = join(dir, `${cmd}.json`);
    writeFileSync(p, JSON.stringify(obj));
    return spawnSync('python3', [join(ROOT, 'scripts/ci_state_check.py'), cmd, p], { encoding: 'utf8' });
  };

  assert.equal(run('ready', good).status, 0, '正例：ready 应为 0');
  assert.equal(run('loaded', good).status, 0, '正例：loaded 应为 0');
  assert.equal(
    run('selftest', { ok: true, detail: '7/7 通过', checks: [{ name: 'md5', ok: true }] }).status,
    0,
    '正例：自检过',
  );

  // 反例：这些正是"CI 应该拦住"的形态，一个都不能放过
  const missingJob = structuredClone(good);
  missingJob.tasks = missingJob.tasks.filter((j) => j.name !== '兑换');
  assert.equal(run('ready', missingJob).status, 1, '少一条任务：ready 必须 1');
  assert.equal(run('loaded', missingJob).status, 1, '少一条任务：loaded 必须 1');

  const jobBack = structuredClone(good);
  jobBack.tasks.push({ name: 'selftest', plugin: 'mcloud', cron: '*/5 * * * *', last_error: null });
  assert.equal(run('loaded', jobBack).status, 1, 'selftest 又变回任务了：必须红（防回归）');

  const wrongOwner = structuredClone(good);
  wrongOwner.tasks[0]!.plugin = 'mcloud-exchange';
  assert.equal(run('loaded', wrongOwner).status, 1, '任务挂错插件：必须红');

  const pending = structuredClone(good);
  pending.tasks[0]!.pending_adopt = true;
  assert.equal(run('loaded', pending).status, 1, '任务停在「待采纳」：必须红');

  const suspended = structuredClone(good);
  suspended.plugins[0]!.suspended = true;
  assert.equal(run('loaded', suspended).status, 1, '插件被暂停：必须红');

  const err = structuredClone(good);
  err.plugins[1]!.error = 'boom';
  assert.equal(run('loaded', err).status, 1, '插件报错：必须红');

  assert.equal(
    run('selftest', { ok: false, detail: '6/7 通过', checks: [{ name: 'md5', ok: false }] }).status,
    1,
    '自检没过：必须红',
  );
});

test('每个任务都有独立的自动/本次账号选择器，手动不回写自动', async () => {
  const html = srcOf('webui/index.html');
  for (const id of ['daily-acct-btn', 'daily-manual-btn', 'live-acct-btn', 'live-manual-btn']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 ${id}`);
  }
  assert.ok(/mode: 'manual'/.test(js), '前端要标明写的是 manual');
  assert.ok(/daily-manual-follow/.test(js), '本次要能跟随自动');
  assert.ok(/body: \{ task: cfg\.task, mode: cfg\.mode, all, ids, follow: follow === true \}/.test(js), '保存时要带 mode/follow');
  assert.ok(/auto: TaskAccounts/.test(srcOf('src/mcloud/taskAccounts.ts')), '视图要分 auto/manual');
});


test('⚠ 领奖块与弹窗里不许出现滑块图 / 偏移量 / 像素输入（人眼分不出像素）', async () => {
  const h = stripComments(html);
  const from = h.indexOf('id="block-prizes"');
  const to = h.indexOf('id="block-data"');
  assert.ok(from >= 0 && to > from, '找不到领奖块（或它的顺序变了）');
  const block = h.slice(from, to);
  assert.ok(block.includes('id="prize-list"'), '领奖要有待领取列表');

  const dFrom = h.indexOf('id="prize-dialog"');
  const dTo = h.indexOf('id="add-dialog"') > dFrom ? h.indexOf('id="add-dialog"') : h.length;
  assert.ok(dFrom >= 0 && dTo > dFrom, '找不到领奖弹窗');
  const dlg = h.slice(dFrom, dTo);
  assert.ok(dlg.includes('id="prize-code"'), '领奖弹窗要能填短信验证码');

  // 注意：判据是**用户能看见/能操作**的东西：图片、画布、拖动条、偏移/像素输入。
  // 滑块是后端自己解的 —— 这里出现任何一张图都说明"又想让人肉眼对齐"。
  const banned = ['<img', '<canvas', 'type="range"', 'pixel', 'offset', '偏移', '像素'];
  for (const [name, text] of [['领奖块', block], ['领奖弹窗', dlg]] as const) {
    const low = text.toLowerCase();
    for (const b of banned) {
      assert.ok(!low.includes(b.toLowerCase()), `${name}里出现了「${b}」—— 滑块必须后端自己解`);
    }
  }
});

test('顶栏要印插件版本（用面板的 <p-plugin-ver>）', async () => {
  const html = srcOf('webui/index.html');
  const js = srcOf('webui/app.js');
  assert.match(html, /<p-plugin-ver\b/, '顶栏要有版本位（面板元素，版本来自清单）');
  assert.equal(/id="plugin-ver"/.test(html), false, '别再自己画一个版本药丸');
  assert.equal(/setText\('plugin-ver'/.test(js), false, '别再自己拿 /readings 的 version 去填');
  assert.equal(/v0\.\d+\.\d+/.test(html), false, '界面里不许写死版本号');
});

test('版本那一格：样式由面板统一给，本仓不再定义', async () => {
  const css = srcOf('webui/style.css');
  assert.equal(/\.ver\s*\{/.test(css), false, '别在本仓重复定义版本药丸样式（面板 /app.css 有 .plugin-ver）');
  assert.equal(/#plugin-ver/.test(css), false, '旧的 id 选择器要删干净');
  assert.equal(/var\(--muted/.test(css), false, '本文件没有 --muted，别自造一个恒等于硬编码的变量');
});

test('account picker 的 legacy 说明也写死 id（拼出来在 manual 上不存在）', async () => {
  const js = srcOf('webui/app.js');
  assert.equal(/\$\x60\$\{cfg\.key\}-acct-/.test(js), false, '别再拼 `${cfg.key}-acct-*` 的 id');
  assert.match(js, /legacy: 'daily-acct-legacy'/, 'daily 那条要有 legacy');
  assert.match(js, /legacy: 'live-acct-legacy'/, 'live 那条要有 legacy');
});

// ⑧ 日志流：新面板（panel-llrt）的帧形状

test('日志：新面板的帧走默认 message 事件，按插件过滤、从前缀还原级别、时间戳吃 epoch 毫秒', async () => {
  const js = srcOf('webui/app.js');
  // 新面板没有事件名（裸 `data:` 帧）——只挂 `addEventListener('log')` 会一帧都收不到
  assert.ok(/es\.onmessage = paintPanel;/.test(js), '必须挂默认 message 事件');
  assert.ok(/function paintPanel\(ev\)/.test(js), '要有新面板那一路的解析');
  // 新面板不按插件过滤（所有插件都推）⇒ 自己筛
  assert.ok(/d\.plugin !== plugin\) return;/.test(js), '要按 plugin 过滤');
  // 只有 info/warn/error 三档；debug/start/ok/fail 是文本前缀
  assert.ok(js.includes('(debug|start|ok|fail|fatal|success)'), '要从前缀还原级别');
  // `ts` 在新面板是 epoch 毫秒（一长串数字），必须格式化，不能直接 slice
  assert.ok(/\/\^\\d\{13\}\$\/\.test\(s\)/.test(js), '13 位时间戳要按毫秒格式化');
  assert.ok(/getHours\(\)/.test(js), '要真的格式化成日期 + 时间');
  // 断线重连要带游标（EventSource 自动重连不带 since，会丢一段）
  assert.ok(/q\.set\('since', String\(lastId\)\)/.test(js), '重连要带 since');
  assert.ok(/typeof d\.id === 'number' && d\.id > lastId/.test(js), '要记 lastId');
});

test('⚠ `app.js` 里 `$()` 取过的 id，`index.html` 里必须真的有（否则运行到那行才炸）', async () => {
  // 加：删按钮时最容易漏掉"JS 还在取它"（「上游状态」那次就差点留下）。
  // 这类错**测试全绿、界面打开就红**，而且只在走到那一行时才炸。
  const js = srcOf('webui/app.js');
  const html = srcOf('webui/index.html');
  const ids = new Set([...js.matchAll(/\$\('([a-z0-9-]+)'\)/g)].map((m) => m[1]!));
  const inHtml = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]!));
  // 动态造出来的 id 放这里（今天没有；有的话连注释一起加，别默默放行）
  const DYNAMIC: string[] = [];
  const missing = [...ids].filter((id) => !inHtml.has(id) && !DYNAMIC.includes(id));
  assert.deepEqual(missing, [], `这些 id 在 index.html 里不存在：${missing.join(', ')}`);
});

test('⚠ 清单里的 `config.fields` 必须都能落到绑定表（写错一个名字 = 用户改的那格永远不生效）', async () => {
  // 核了一遍：现在两格（`daily_budget_s` / `exchange_enabled`）都对得上。
  // 这条防的是以后：清单里写一个绑定表里没有的名字，面板照样画出来、用户照样能改，
  // 但值**写不进去**（`assertNotConfigKey` 只拦裸 store 写配置键，不拦清单）。
  const { CONFIG_BINDINGS } = await import('../src/store/userConfigKeys.ts');
  const paths = new Set(CONFIG_BINDINGS.map((b) => b.path));
  const man = JSON.parse(srcOf('mcloud.panel.json')) as { config: { fields: { name: string }[] } };
  const missing = man.config.fields.map((f) => f.name).filter((n) => !paths.has(n));
  assert.deepEqual(missing, [], `清单里这些字段在绑定表里没有：${missing.join(', ')}`);
});

test('⚠ 数据页只放"看一眼的读数"：不许出现操作开关或按账号配置', async () => {
  // 数据页是只读预览。放可点的开关、放"选哪个账号"的下拉，等于在预览页里做配置 ——
  // 配置有它自己的地方（账号页）。这条钉住数据页只读。
  const html = srcOf('webui/index.html');
  const m = /<section class="block" id="block-data">([\s\S]*?)<\/section>/.exec(html);
  assert.ok(m !== null, '要有数据页');
  const dataBlock = m[1]!;
  assert.equal(/<p-switch/.test(dataBlock), false, '数据页里不许有开关');
  assert.equal(/wish-exchange|wish-line/.test(dataBlock), false, '许愿码那张卡已删，别再加回来');
});

test('⚠ 待领取列表支持折叠「叠加包」：只改显示，不改能不能领', async () => {
  const h = stripComments(html);
  const from = h.indexOf('id="block-prizes"');
  const to = h.indexOf('id="block-data"');
  const block = h.slice(from, to);
  assert.ok(block.includes('id="prize-hide"'), '领奖卡要有折叠开关');

  // 关键词是"名字里包含"，因为上游那批叫「移动云盘50万tokens叠加包」「…10万…」各不相同，
  // 只有「叠加包」是共同的。
  assert.ok(/const PRIZE_HIDE_WORDS = \['叠加包'\]/.test(js), '折叠关键词要只认「叠加包」');
  assert.ok(/name\.includes\(w\)/.test(js), '要按"包含"匹配，不是精确相等');

  // 折叠只影响显示：真实清单 `r.items` 不动，画出来的才是过滤后的。
  assert.ok(/const items = all\.filter\(\(x\) => !prizeHidden\(x\)\)/.test(js), '列表要过一遍折叠判据');
  // 领奖按钮的回查用**完整**清单，被折叠的那件展开后照样能领
  assert.ok(
    /\(\(prizesNow && prizesNow\.items\) \|\| \[\]\)\.find/.test(js),
    '点领取时要在完整清单里找，不能用过滤后的',
  );

  // 折叠了几件必须说出来 —— 不然「待领取 47 件」和屏幕上 9 行对不上，像漏读了
  assert.ok(/已折叠 \$\{hiddenCount\} 件/.test(js), '要把折叠件数写出来');
  // 全被折叠时不能说"没有待领取的东西"
  assert.ok(/件都被折叠了（点「显示全部」）/.test(js), '全折叠要说清是被藏起来了');

  // 纯本地开关：不发请求
  const hideHandler = js.slice(js.indexOf("$('prize-hide').addEventListener"));
  assert.ok(
    hideHandler.slice(0, 200).includes('paintPrizeAll()'),
    '切换折叠只重画，不重新拉清单',
  );
  assert.equal(
    hideHandler.slice(0, 200).includes('loadPrizes'),
    false,
    '折叠不该触发一次网络往返',
  );
});

test('⚠ 进直播页就探一次现在，不显示"上次"', async () => {
  // 故障现场：15:30 探到"在播"，21:06 界面照旧说「正在直播」+「现在没在听」。
  // 两行自相矛盾，而根本问题是**拿历史读数当现状**。
  //
  // 两种错法都试过，都不对：
  // · 拿时间差推算（30 分钟阈值）—— 算出来的还是旧结论，只是换了说法；
  // · 显示"上次探到…"—— 用户打开页面要的是现在，不是历史。
  //
  // 正解：进这一页就**问一次上游**（`showBlock` → `autoProbeGateOnce`），问完才画。
  assert.ok(/if \(name === 'live'\) autoProbeGateOnce\(\);/.test(js), '进直播页要自动探一次');
  assert.ok(/async function autoProbeGateOnce\(\)/.test(js), '要有这个函数');
  assert.ok(/\/live\/gate\/step/.test(js), '探针要真的打上游');
  // 不许出现"上次/上次探到"这种把过去当现状的说法（只看代码，注释里要解释为什么不这么写）
  const jsCode = js
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
  assert.equal(/上次探到/.test(jsCode), false, '不显示"上次探到"');
  assert.equal(/gateAgeMs|gateFreshMs/.test(js), false, '不许拿时间差推算');
  // 探完直接说现在
  assert.ok(/」正在直播`/.test(js), '探到在播就说"正在直播"');
  assert.ok(/谁都没开播/.test(js), '一间都没播就说清');
});

test('⚠ 「日常」是全部账号的汇总：不许因为没选单号就说「还没选账号」', async () => {
  // 现场：右上角印着 `19****16`，下面三个号的 chip 都在，hero 却写「还没选账号」。
  // 「日常」跑的是全部账号，压根没有"选一个号"这回事 —— `accountId` 为空是常态。
  const h = stripComments(js);
  const body = h.slice(h.indexOf('function renderDaily('), h.indexOf('function renderDaily(') + 1600);
  assert.ok(!/还没选账号/.test(body), '不许再出现「还没选账号」');
  assert.ok(body.includes('const recent = d.recent || []'), '结论要取自全局运行记录');
  // 不许混用按单号取的 `d.last`：那是空壳来源，两个来源判"跑过"迟早对不上
  assert.ok(!/d\.last/.test(body), '不要混用单号读数');
  // 渲染 chips 用的就是那份全局记录（每个号一条）
  assert.ok(
    /renderAcctChips\('daily-accounts', 'daily-account-detail', d\.recent/.test(h),
    '每个号的结果来自 `d.recent`',
  );
});

test('领奖：没有账号时说「还没有账号」，不是「还没选账号」', async () => {
  const h = stripComments(js);
  const body = h.slice(h.indexOf('function paintPrizeHero('), h.indexOf('function paintPrizeHero(') + 1500);
  assert.ok(!/还没选账号/.test(body), '领奖不按单号挑，不该出现「选」字样');
});
