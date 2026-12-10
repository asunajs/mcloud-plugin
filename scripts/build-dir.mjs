// 目录式插件打包：**四个插件共用一份核心**（P7）。
//
// dist/panel-llrt/
// mcloud/
// index.js ← 两行：import './lib/entries/mcloud.js'
// lib/… ← 整份核心（编译后的 ESM，模块边界保留）
// mcloud-daily/index.js ← import '../mcloud/lib/entries/daily.js'
// mcloud-exchange/index.js
// mcloud-live/index.js
// mcloud.webui/ + 4 份 *.panel.json
//
// 为什么这么做：单文件产物是"四个包各自内联一份核心"（合计 1.3 MB，改一处协议层要验四份）。
// 目录式插件让四个入口**import 同一份文件**，栈里也是真实文件名/行号。
//
// 注意：前置：面板要支持 `plugins/<name>/index.js` + 相对 import（panel-llrt 的"多文件插件"）。
// 装机那份二进制比这个能力早 22 秒（见 docs/architecture.md），要重装。
// 没这个能力时用 `npm run build`（单文件），功能一致。

import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENTRIES, forbidden } from './build.mjs';
import { workerSources } from './build-standalone.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUTDIR = process.env.PANEL_LLRT_PLUGINS ?? join(ROOT, 'dist', 'panel-llrt');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/** 要编进 lib/ 的源码：整份核心，但**排除**只属于 Node CLI 的部分。 */
const LIB_BASE = 'src';

/**
 * 相对 import 的说明符里带 `.ts`（源码为了 `node --test` 的类型剥离必须这么写），
 * 产物必须是 `.js`。面板的 Resolver 两种都认（没写扩展名会补 .js），
 * 这里显式改成 .js：产物自己就是自解释的，不依赖宿主的补全规则。
 */
function rewriteSpecifiers(text, rel) {
  return (
    rewritePanelHost(text, rel)
      .replace(/(from\s*)(['"])(\.{1,2}\/[^'"]+)\.ts\2/g, '$1$2$3.js$2')
      .replace(/(import\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\.ts\2/g, '$1$2$3.js$2')
      // 副作用形式的 `import "../x.ts";` —— 这是"绑定的值一个都没用到"（只用在类型位置）
      // 时 esbuild 留在产物里的形状。它照样要改成 .js：留着 .ts 面板就报
      // 「import 的文件不存在：../mcloud/accounts.ts」。
      .replace(/(\n\s*import\s+)(['"])(\.{1,2}\/[^'"]+)\.ts\2/g, '$1$2$3.js$2')
  );
}

/**
 * `panel:host` → 指向插件根的相对路径。
 *
 * 面板在**插件根**生成 `panel-host.mjs`（`plugins/<name>/panel-host.mjs`），
 * 而这一段代码可能落在 `lib/` 里任意深度 —— 所以前缀要按文件所在层级算，
 * 不能写死。写死成 `./panel-host.mjs` 会解析到 `lib/host/panel/panel-host.mjs`
 * （不存在，`ERR_MODULE_NOT_FOUND`）；写死成 `panel:host` 则 node 不认这个协议
 * （`ERR_UNSUPPORTED_ESM_URL_SCHEME`）—— 两种表现都不是"插件坏了"，是路径没算对。
 * @param rel 该文件相对 `lib/` 的路径
 */
function rewritePanelHost(text, rel) {
  if (!text.includes('panel:host')) return text;
  const depth = rel.split(/[\\/]/).length - 1; // lib/a/b.js ⇒ 1
  const up = depth === 0 ? './' : '../'.repeat(depth + 1);
  return text.replace(/(['"])panel:host\1/g, `$1${up}panel-host.mjs$1`);
}

function must(cond, msg) {
  if (!cond) {
    console.error('❌ ' + msg);
    process.exit(1);
  }
}

/** 要编的源文件：整份核心，但排除只属于 Node CLI 的部分与 .d.ts。 */
function sources(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      // `standalone` 里只有 WS 桥要进插件（见下面 `cliOnly` 那段说明），
      // 所以这里不能整目录跳过 —— 跳了它就编不出来。
      if (name === 'cli') continue; // CLI 专属，不进插件
      out.push(...sources(p));
    } else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) {
      out.push(p);
    }
  }
  return out;
}

console.log('→ 编译核心（自己的模块保持文件边界，npm 包就地内联）');
// WS worker 必须**内嵌**进产物：目录式构建不写 `standalone/wsWorker.mjs`，
// 而 `wsBridge` 回退到 `new URL('./wsWorker.mjs', import.meta.url)` 会指向一个
// 不存在的文件 —— 表现是 worker 起不来、`Atomics.wait` 干等到超时，
// 日志里只剩「开 WS 失败：WebSocket worker 超时（已重启）」。
// 单文件那条（`build.mjs`）一直是内嵌的，这里跟它对齐。
const workers = await workerSources();
const res = await build({
  entryPoints: sources(join(ROOT, LIB_BASE)),
  outdir: join(OUTDIR, 'mcloud', 'lib'),
  outbase: LIB_BASE,
  // 注意：这里必须是 **bundle:true + 把相对 import 全部标成 external**：
  // 面板不解析 npm 包（`import { unzlibSync } from 'fflate'` 会以
  // "Error resolving module 'fflate'" 挂在加载期 —— 真撞到过），
  // 而插件的**内部模块**要留成一个个文件（四个插件才共用得上、栈里才有真实文件名）。
  // bundle:false 做不到这一点：它连 npm 包也不解析。
  bundle: true,
  plugins: [
    {
      name: 'keep-own-modules',
      setup(b) {
        // 相对路径 = 插件内部模块：原样留着（后面再把 .ts 改写成 .js）
        b.onResolve({ filter: /^\.{1,2}\// }, (a) => ({ path: a.path, external: true }));
        // `panel:host` 留成原样交给 `rewritePanelHost` 处理：这里**不能**先换成
        // 相对路径 —— esbuild 不知道文件落在 `lib/` 的第几层，写死 `./panel-host.mjs`
        // 会解析到 `lib/host/panel/panel-host.mjs`（不存在）。
        // 让它保持 external 且路径不变，后面按实际层级统一改写。
        b.onResolve({ filter: /^panel:host$/ }, (a) => ({ path: a.path, external: true }));
      },
    },
  ],
  format: 'esm',
  target: 'es2022',
  platform: 'neutral',
  external: ['./panel-host.mjs', 'node:*'],
  write: false,
  minify: false,
  legalComments: 'none',
  charset: 'utf8',
  define: { __MCLOUD_WS_WORKER__: JSON.stringify(workers.ws) },
  logLevel: 'warning',
  // 只编面板要跑的那部分（CLI 的 src/standalone 与 src/cli 不进插件）
  entryNames: '[dir]/[name]',
});

let written = 0;
let bytes = 0;
for (const f of res.outputFiles) {
  const rel = relative(join(OUTDIR, 'mcloud', 'lib'), f.path);
  // CLI 专属的不进插件，但 `standalone/wsBridge.ts` 是**例外**：
  // 面板 0.10 起插件自己开 WS（`host/panel/impl.ts` 用它），它只依赖 node 内置
  // 与 `ports/io.ts`，在面板里跑得动。整个目录一起排除会让 impl 找不到模块 ——
  // 表现是插件加载失败（`Cannot find module .../standalone/wsBridge.js`）。
  const cliOnly = rel.startsWith('standalone/') && !/^standalone\/ws(Bridge|Worker)/.test(rel);
  if (cliOnly || rel.startsWith('cli/')) continue;
  if (rel.endsWith('.d.ts')) continue;
  const text = rewriteSpecifiers(f.text, rel);
  const bad = forbidden(text);
  must(bad.length === 0, `${rel} 里出现了面板没有的东西：${bad.join('、')}`);
  const dst = join(OUTDIR, 'mcloud', 'lib', rel);
  mkdirSync(dirname(dst), { recursive: true });
  writeFileSync(dst, text);
  written += 1;
  bytes += Buffer.byteLength(text);
}
console.log(`  ✅ mcloud/lib/：${written} 个模块（${(bytes / 1024).toFixed(1)} KB）`);

// 四个入口：mcloud 自己就是核心所在目录，另三个 import 过去。
for (const [name, entry] of Object.entries(ENTRIES)) {
  const target = entry.replace(/^src\//, '').replace(/\.ts$/, '.js');
  const lines = [
    `// 由 ${entry} 打包生成 —— **不要手改这个文件**。`,
    '//',
    '//   改代码：编辑 src/，然后 `npm run build:dir`',
    '//   mcloud-plugin ' + pkg.version + ' · 插件 `' + name + '`',
    '',
    name === 'mcloud' ? `import './lib/${target}';` : `import '../mcloud/lib/${target}';`,
    '',
  ];
  const dir = join(OUTDIR, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.js'), lines.join('\n'));
}

// 清掉另一种形状（单文件）的旧产物 —— 面板先看 <name>.js，留着就会读错那份
for (const name of Object.keys(ENTRIES)) {
  rmSync(join(OUTDIR, `${name}.js`), { force: true });
}

// 界面 + 清单（与单文件产物同一份源）
const uiDst = join(OUTDIR, 'mcloud.webui');
rmSync(uiDst, { recursive: true, force: true });
cpSync(join(ROOT, 'webui'), uiDst, { recursive: true });
// 清单：主清单在仓库根，另外三份平铺在 plugins/。
const manifestSource = (name) => {
  const atRoot = join(ROOT, `${name}.panel.json`);
  return existsSync(atRoot) ? atRoot : join(ROOT, 'plugins', `${name}.panel.json`);
};
for (const name of Object.keys(ENTRIES)) {
  cpSync(manifestSource(name), join(OUTDIR, `${name}.panel.json`));
}
console.log('  ✅ mcloud.webui/ + 4 份清单');
console.log('✅ 目录式产物完成（四个插件 import 同一份 lib/）');
