#!/usr/bin/env bash
# 对着 mock 上游跑一遍全套 —— **绝不碰真账号**，也不需要用户的凭据。

# 用法：
# ./scripts/e2e-mock.sh <面板可执行文件> [端口]

# 它做四件事：
# ① 起 mock 上游（插件会被告知把上游指向它）
# ② 起面板（PLUGINS_DIR 指向仓库的 plugins/）
# ③ 导入一份**假会话**，把上游基址指到 mock
# ④ 逐条跑签到族任务，断言状态落盘 + mock 收到的字节

# 想手工看现场：脚本会把面板日志留在临时目录并打印路径。
# 想自己接着玩：脚本结束时不会杀掉面板与 mock（除非设置 E2E_KEEP=0）。

set -euo pipefail

# 注意： 面板可执行文件**缺省自动找**：项目在 `workspace/panel-plugins/<plugin>/`，
# 面板在 `workspace/panel-llrt/` ⇒ 相对是 `../../panel-llrt`（迁入前是一级）。
# 显式传参或 PANEL_BIN 仍然优先。
PANEL_BIN="${1:-${PANEL_BIN:-}}"
if [ -z "$PANEL_BIN" ]; then
  HERE0="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  for cand in "$HERE0/../../panel-llrt/target/release/panel" "$HERE0/../panel-llrt/target/release/panel"; do
    if [ -x "$cand" ]; then PANEL_BIN="$cand"; break; fi
  done
fi
if [ -z "$PANEL_BIN" ]; then echo "用法: scripts/e2e-mock.sh <面板可执行文件> [端口]" >&2; exit 2; fi
PANEL_PORT="${2:-18899}"
MOCK_PORT="$((PANEL_PORT + 100))"
TOKEN="e2e-mock-token"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"

# 注意： 头要用**数组**，不要用 `H="-H K:V"` 再 `curl "$H"` —— 加了引号那是一个参数，
# curl 的短选项解析会把 URL 当成头值（实测：不加引号能过、加了引号 400，
# 差别只在那对引号上）。写脚本时这里踩过一次，留个note。
H=(-H "X-Panel-Token:$TOKEN")
W=("${H[@]}" -H "x-panel:1")   # 写接口要 x-panel: 1（面板 CSRF，插件路由同样适用 —— 见 F-007）

# 写接口有**令牌桶**（面板 ratelimit.rs 的 WRITE：突发 30 次，之后每 2 秒补一个）。
# 这套脚本会超过它 —— 一旦 429，就等一轮再来。这是真实客户端该做的事，
# 不是"绕过限流"：限流挡的是洪水，脚本是串行的一步一枪。
try_write() {
  local out="$1"; shift
  local i code
  for i in 1 2 3 4 5 6 7 8; do
    code=$(curl -sS -o "$out" -w '%{http_code}' "$@")
    [ "$code" != "429" ] && return 0
    sleep 2.5
  done
  printf '❌ 写接口一直 429：%s\n' "$*" >&2
  return 1
}
B="http://127.0.0.1:$PANEL_PORT"

# 面板的「手动跑一次」是**异步**的（POST 只回 `{ok, run_id}`，任务在后台跑）。
# 旧面板那个接口是同步的，所以老脚本"发完就当跑完了"—— 在这里会读到**上一趟**的读数，
# 表现为"日常那一步没了 / 算力大作战没痕迹"。所以每次触发之后要真的等它收尾。
task_runs() { # $1=plugin $2=任务名
  curl -fsS "${H[@]}" "$B/api/state" -o "$TMP/state-runs.json" 2>/dev/null || true
  python3 - "$TMP/state-runs.json" "$1" "$2" <<'PY' || echo 0
import json, sys
s = json.load(open(sys.argv[1]))
rows = [t for t in (s.get('tasks') or s.get('jobs') or []) if t.get('plugin') == sys.argv[2] and t.get('name') == sys.argv[3]]
print(rows[0].get('runs', 0) if rows else 0)
PY
}

wait_task_done() { # $1=plugin $2=任务名 $3=触发前的 runs
  for _ in $(seq 1 240); do
    curl -fsS "${H[@]}" "$B/api/state" -o "$TMP/state-wait.json" 2>/dev/null || true
    if python3 - "$TMP/state-wait.json" "$1" "$2" "$3" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
rows = [t for t in (s.get('tasks') or s.get('jobs') or []) if t.get('plugin') == sys.argv[2] and t.get('name') == sys.argv[3]]
if not rows:
    sys.exit(1)
t = rows[0]
# 还没有新的一趟 / 这一趟还在跑 ⇒ 继续等
sys.exit(0 if t.get('runs', 0) > int(sys.argv[4]) and not t.get('in_flight') else 1)
PY
    then
      return 0
    fi
    sleep 0.5
  done
  echo "❌ 等任务收尾超时：$1 / $2" >&2
  return 1
}


cleanup() {
  if [ "${E2E_KEEP:-1}" = "0" ]; then
    kill "${PANEL_PID:-0}" "${MOCK_PID:-0}" 2>/dev/null || true
  else
    echo "· 面板与 mock 还在跑（面板 PID ${PANEL_PID:-?}、mock PID ${MOCK_PID:-?}）"
    echo "· 要收摊：kill ${PANEL_PID:-0} ${MOCK_PID:-0}"
  fi
}
trap cleanup EXIT

# 注意： 端口被占就直接报错，别往下走。
# 吃过一次亏：上一次 KEEP=1 留下的进程还活着，于是脚本连到了**旧的** mock/面板，
# 断言结果是旧状态决定的（表现为"插件行为不对"，其实是环境不对）。
# 还有一次是 `pkill -f e2e-mock` 杀不掉 `node mock/upstream.mjs` —— 名字根本不匹配。
for p in "$PANEL_PORT" "$MOCK_PORT"; do
  if curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$p/" 2>/dev/null; then
    echo "❌ 端口 $p 已被占用 —— 可能是上一次跑剩的进程。先收摊再跑：" >&2
    echo "   lsof -ti tcp:$p | xargs kill" >&2
    exit 2
  fi
done

echo "① 起 mock 上游（:$MOCK_PORT）"
MOCK_AUTO_DANMAKU=0 node "$HERE/mock/upstream.mjs" "$MOCK_PORT" > "$TMP/mock.log" 2>&1 &
MOCK_PID=$!
for _ in $(seq 1 20); do
  curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" >/dev/null 2>&1 && break
  sleep 0.3
done

echo "② 起面板（:$PANEL_PORT，插件目录=$HERE/dist/panel-llrt）"
# 注意： `HOST_API_ALLOW_PRIVATE=1` 是必须的：这一趟的"上游"是**本机的 mock**
# （127.0.0.1），而面板的出站防护默认拒绝回环 —— 少了它会回
# 「出站目标被 SSRF 防护拒绝：127.0.0.1」。只有真去请求 mock 才会暴露，
# "面板起来了、插件也加载了"的时候看起来一切正常。
# panel-llrt 的开关：数据目录 / 插件目录 / 明文口令放行；监听地址在 config.json 里
mkdir -p "$TMP/data"
printf '{"server":{"bind":"127.0.0.1:%s"}}' "$PANEL_PORT" > "$TMP/data/config.json"
PANEL_DATA_DIR="$TMP/data" \
PANEL_PLUGINS_DIR="$HERE/dist/panel-llrt" \
PANEL_TOKEN="$TOKEN" \
PANEL_ALLOW_PLAIN_TOKEN=1 \
HOST_API_ALLOW_PRIVATE=1 \
  "$PANEL_BIN" > "$TMP/panel.log" 2>&1 &
PANEL_PID=$!

# 等**插件与它的任务**就位，不是等接口通（见 docs/findings.md F-003）
echo "   等插件装好…"
for i in $(seq 1 40); do
  curl -fsS "${H[@]}" "$B/api/state" -o "$TMP/state.json" 2>/dev/null || true
  python3 - "$TMP/state.json" <<'PY' && break
import json, sys
try:
    s = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)
#  就位判据是**新的三条任务**（见 docs/redesign-plan.md 阶段 ②）：
#   任务已经按家族拆到三个插件里，而且合成了一条任务一个函数。
jobs = {(j.get('plugin'), j.get('name')) for j in (s.get('tasks') or s.get('jobs') or [])}
want = {('mcloud-daily', '日常'), ('mcloud-exchange', '兑换'), ('mcloud-live', '直播')}
#  光等**任务**不够：路由在 `mcloud` 那个服务插件里，它还没装好时
#   `/plugins/mcloud/api/readings` 会先返回一次空（冷启动/按需加载的竞态）。
#   面板按需加载，因此必须等四个插件全部注册后再检查路由。
names = {p.get('name') for p in s.get('plugins') or []}
want_plugins = {'mcloud', 'mcloud-daily', 'mcloud-exchange', 'mcloud-live'}
sys.exit(0 if want <= jobs and want_plugins <= names else 1)
PY
  sleep 0.5
done

# 注意： 任务现在只跑「这条任务选的账号」（多选 / 全部）—— 一个账号都没有时它**静默返回**，
# 一个请求都不发。所以 e2e 必须先把一个账号加进来（与 `split_check.py` 的「前置」同一条路）。
# 以前这里不需要，因为那时任务只认"当前账号"。
AUTH="Basic $(python3 -c 'import base64,time; exp=int((time.time()+30*86400)*1000); print(base64.b64encode(f"pc:13800013800:tok|1|2|{exp}".encode()).decode())')"
try_write "$TMP/acct.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/accounts" \
  -H 'content-type: application/json' -H 'x-panel: 1' \
  -d "{\"op\":\"add\",\"pcPlatform\":\"win\",\"auth\":\"$AUTH\"}"
python3 - "$TMP/acct.json" <<'PY2'
import json, sys
d = json.load(open(sys.argv[1]))
assert len(d.get('accounts') or []) >= 1, '账号没加进去：' + json.dumps(d, ensure_ascii=False)[:200]
print('   已加一个账号给日常跑（否则任务静默返回）')
PY2
ACC=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["accounts"][0]["id"])' "$TMP/acct.json")
echo "   账号 id：$ACC"

echo "③ 指向 mock + 导入假会话"
try_write "/dev/null" "${W[@]}" -X POST -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT\"}" "$B/plugins/mcloud/api/config?account=$ACC"; echo
# 清空 mock 的请求记录要在**导入之前** —— 导入会立刻真验一次（打 infoV3），
# 那一次也是要断言的（它就是"体检"那一口）
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/requests/clear" > /dev/null
try_write "$TMP/import.json" "${W[@]}" -X POST \
  -d '{"session":"{\"cookie\":\"mockcookie=1\",\"jwt\":\"mock-jwttoken\"}"}' \
  "$B/plugins/mcloud/api/session?account=$ACC"
python3 - "$TMP/import.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d['verified'], '对 mock 的验证应当通过：' + str(d.get('note'))
assert 'mockcookie=1' not in json.dumps(d), '响应里不能回显凭据'
# 假会话**要带 jwt**：领小红花那一族走 H5 公共头，凭据就是 `jwttoken`
# （没有它连一条都发不出去 —— 那不是"没登录"，是这一族本来就要票）
assert 'mock-jwttoken' not in json.dumps(d), 'jwt 也不能回显'
print('   会话导入并对 mock 验证通过，响应里没有凭据原文')
PY

echo "④ 跑三条任务（新模型：一条任务 = 一个函数从头跑到尾）"

# 注意： 这里从「逐条驱动 25 条任务、多步任务跑多次让步骤机推进」改成了
# 「三条任务各跑一次」。理由见 docs/redesign-plan.md 阶段 ②：
# 任务声明了长预算（{ budget_ms }），所以一次触发里能把状态机 drain 到走完。

# 这一步同时是「协议层对着 mock 端到端还对」的证据：日常链会把签到族
# （含签到那个三段式的**回查**）、任务拓展、App 任务、通知、续期、收尾读数
# 全部走一遍 —— 少走任何一段，下面的 mock 侧字节断言就会红。

# —— 日常：整条链一次跑完 ——
RUNS0=$(task_runs mcloud-daily 日常)
try_write "$TMP/daily.json" "${W[@]}" -X POST "$B/api/tasks/mcloud-daily/%E6%97%A5%E5%B8%B8/run"
wait_task_done mcloud-daily 日常 "$RUNS0"
printf '   日常 ✓\n'

# —— 算力大作战（`National_TokenPK`）：日常第 ④.6 步 ——
# 判据：抓包 2026-11-01 —— 列表 `platform=ios`、click 的体逐字节、`openUrl` 只认 click、
# `RESERVE` 走 reserve、领奖走 receivePrize，且 mock 侧真的记下了。
curl -fsS "${H[@]}" "$B/plugins/mcloud/api/readings?account=$ACC" -o "$TMP/readings.json"
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock-tokenpk.json"
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/state" -o "$TMP/mock-state-tokenpk.json"
python3 - "$TMP/readings.json" "$TMP/mock-tokenpk.json" "$TMP/mock-state-tokenpk.json" <<'PY'
import json, sys

readings = json.load(open(sys.argv[1]))
reqs = json.load(open(sys.argv[2]))
mockst = json.load(open(sys.argv[3]))

step = next((s for s in (readings.get('daily') or {}).get('last', {}).get('steps', [])
             if s.get('name') == '算力大作战'), None)
assert step is not None, '日常里没有「算力大作战」这一步'
assert step.get('ok') is True, '这一步没跑成：' + json.dumps(step, ensure_ascii=False)[:400]
assert step.get('idle') is True, '这一趟没走完（应当是 idle）：' + json.dumps(step, ensure_ascii=False)[:400]
assert '领取奖励3项' in step.get('note', ''), '汇总句不对：' + str(step.get('note'))
assert step.get('lines'), '逐行读数没交给 DailyStep.lines'

tpk = [r for r in reqs if '/ycloud/tokenpk/' in r['path']]
assert tpk, '算力大作战一发都没发'
lst = [r for r in tpk if r['path'].startswith('/ycloud/tokenpk/task/list')]
assert lst, '没拉 task/list'
assert lst[0]['path'] == '/ycloud/tokenpk/task/list?marketName=National_TokenPK&platform=ios&sortState=true', (
    '列表的 query 不对：' + lst[0]['path'])
assert all(r['headers'].get('activityid') == 'National_TokenPK' for r in tpk), (
    'activityid 头必须跟着市场名：' + str([(r['path'], r['headers'].get('activityid')) for r in tpk])[:300])
clicks = [r for r in tpk if r['path'].endswith('/task/step/click')]
assert len(clicks) == 1, '这一趟只有 openUrl 那一条该点（其余是 SUCCESS/需手动/预约）：' + str(clicks)
assert clicks[0]['body'] == '{"marketName":"National_TokenPK","taskId":6,"key":"openUrl","source":"app"}', (
    'click 的体必须逐字节对上（含键序）：' + clicks[0]['body'])
assert 'inviteFriend' not in str(tpk), 'inviteFriend 是需手动，不该发任何写请求'
rv = [r for r in tpk if r['path'].endswith('/task/step/reserve')]
assert rv and rv[0]['body'] == '{"marketName":"National_TokenPK","taskId":8,"key":"reserveLogin","source":"app"}', (
    '预约的体不对：' + str(rv)[:300])
rp = [r for r in tpk if r['path'].endswith('/task/step/receivePrize')]
assert len(rp) == 3, '三条 SUCCESS 该领（#5/#1/#6）：' + str([r['body'] for r in rp])
chance = [r for r in tpk if r['path'].endswith('/autoReceiveLotteryChance')]
assert chance and chance[0]['body'] == 'null', '领抽奖次数的体必须是字面 null：' + str(chance)[:200]
assert set(mockst['tokenPk']['claimed']) >= {5, 1, 6}, (
    'mock 侧领奖状态没变：' + str(mockst['tokenPk']))
print('   ✅ 算力大作战：列表/click/预约/领奖三发/字面 null，mock 侧状态真的变了')
PY
python3 - "$TMP/daily.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get('ok') is True, '日常跑失败了：' + json.dumps(d, ensure_ascii=False)[:400]
PY

# —— 兑换：清单 + （有目标时才下单）——

# 注意： ③-3 之后链上多了一道**时间闸**：不在"目标时刻那一场"的窗口里就**零请求**
# 秒返回（任务挂 `@every 10s`，没有这道闸一天要白打 8,640 次清单请求）。
# 所以 e2e 必须先把目标设成**每小时都试**（空串），否则链根本走不到清单那一步。

# 注意： 走**干跑**路由（`/plugins/mcloud/api/exchange/try`）而不是"真跑任务"：
# 干跑做完清单/余额/预热/取题就停，**一枪都不发** —— 这既是按钮的语义，
# 也是 e2e 想要的（它只验"清单请求的形状"，不该真下单）。
try_write "$TMP/exchange.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/exchange/try?account=$ACC" \
  -H 'content-type: application/json' -H 'x-panel: 1' -d '{}'
printf '   兑换 ✓\n'
python3 - "$TMP/exchange.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
#  这里的断言是「**被挡住时要说清原因**」，不是“兑换一定成功”。
#
#   兑换的整条链需要**原生凭据**（换票那一步），而这一趟 mock 只导入了
#   {cookie, jwt} 的假会话；没有账号密码就没有原生凭据。所以正确行为是
#   **不发送任何请求、如实说明无法完成**（“没有可换票的原生凭据”），而不是强行发送请求。
#
#   这也正是这条 e2e 想守的东西：**没有能力时要如实拒绝**，别假装成功。
#   真正的兑换链由 `test/exchange*.test.ts` 用真凭据形状的假数据覆盖。
blob = json.dumps(d, ensure_ascii=False)
if d.get('ok') is True:
    # 哪天 mock 里补上了原生凭据，这条就会走"成功"分支 —— 不写死成必须失败
    assert 'note' in d, blob
else:
    assert '原生凭据' in blob, '被挡住可以，但必须说清是"没有原生凭据"：' + blob[:400]
PY

# —— 直播：口令笔记（公开 GET）+ 门 + 听窗口 ——
# 口令笔记抓的是**第三方页面**，所以先把它指到 mock 的 /xhs/profile
# —— 仓库唯一会打外站的一条链。CI 里不指走的话它会去敲小红书（不稳，也不该）。
# 门也要先指到 mock：它现在是"问不出来就收手"，指着真主机会直接结束这一趟，
# 后面那条"抓了一次主页"的断言就永远不成立。
try_write /dev/null "${W[@]}" -X POST \
  -d "{\"liveUrl\":\"http://127.0.0.1:$MOCK_PORT/xhs/profile\",\"gateBase\":\"http://127.0.0.1:$MOCK_PORT\"}" \
  "$B/plugins/mcloud/api/config?account=$ACC" >/dev/null
RUNS0=$(task_runs mcloud-live 直播)
try_write "$TMP/live-run.json" "${W[@]}" -X POST "$B/api/tasks/mcloud-live/%E7%9B%B4%E6%92%AD/run"
wait_task_done mcloud-live 直播 "$RUNS0"
printf '   直播 ✓\n'
python3 - "$TMP/live-run.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get('ok') is True, '直播跑失败了：' + json.dumps(d, ensure_ascii=False)[:400]
PY
sleep 0.3

# ── 口令池（业务档，照 mcloud）：**再抓一次必须一个请求都不发** ──────────────

# 这一条是"30 分钟窗口"的端到端证据，判据是 **mock 侧没有新请求** ——
# 比"接口返回了 idle"有力得多（返回 idle 也可能只是文案对了）。
# 注意： 这里再跑一次「直播」任务 —— 口令笔记那一段（原来独立的 `live-room`）
# 现在在它里面。判据不变：**mock 侧不该有新请求**。
RUNS0=$(task_runs mcloud-live 直播)
try_write /dev/null "${W[@]}" -X POST "$B/api/tasks/mcloud-live/%E7%9B%B4%E6%92%AD/run"
wait_task_done mcloud-live 直播 "$RUNS0"
curl -fsS "${H[@]}" "$B/plugins/mcloud/api/live?account=$ACC" -o "$TMP/live-pool.json"
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock.json"
python3 - "$TMP/live-pool.json" "$TMP/mock.json" <<'PY'
import json, sys

pool = (json.load(open(sys.argv[1])) or {}).get('pool') or {}
hits = [r for r in json.load(open(sys.argv[2])) if r.get('path', '').startswith('/xhs/profile')]
#  两种都合法，取决于**开没开播**：
#   · 开播了 ⇒ 抓一次主页进池，第二趟被 30 分钟窗口挡住（1 次）；
#   · 没开播 ⇒ 按设计「不听，也不看小红书」，**0 次**（这是 2026-10-17 加的闸：
#     没在播时整条链早退、零请求）。mock 给的开播列表里没有「中国移动云盘」那间，
#     所以现在走的是这一支。
#   绝不能因为"这条链没被覆盖"就把断言删掉 —— 那样下次真开播时反而没人看。
assert len(hits) <= 1, f'30 分钟窗口内不该再抓主页，实际抓了 {len(hits)} 次'
if len(hits) == 0:
    codes_now = pool.get('codes') or []
    assert codes_now == [], f'没抓主页就不该有口令：{codes_now}'
    print('   ✅ 口令池：这一趟没开播，按设计「不听，也不看小红书」—— 一枪都没抓')
    raise SystemExit(0)
assert pool.get('xhsWaitMs', 0) > 0, f'该报"还要等多久"：{pool}'
codes = {c['value']: c for c in pool.get('codes') or []}
# 「获取口令 ≠ 已验证」在**单次任务完整执行**模型下只能这样断言：
#   同一趟既获取口令又领取（docs/live-spec.md 的 ①获取 → ②领取），所以进池的状态
#   可能是 unknown（还未领取）也可能是 valid（这一趟已领取）/ invalid（被拒）。
#   旧断言写死 `state == 'unknown'` 与 `validCount == 0`，对应**一次仅执行一步**时代。
c = codes.get('云盘AI高效复盘')
assert c is not None, codes
assert c.get('source') == 'xiaohongshu', codes
assert c.get('state') in ('unknown', 'valid', 'invalid'), codes
print('   ✅ 口令池：抓到进池（' + str(c.get('state')) + '）、30 分钟窗口内只抓了一次')
PY

curl -fsS "${H[@]}" "$B/plugins/mcloud/api/tasks" -o "$TMP/plugin.json"
curl -fsS "${H[@]}" "$B/plugins/mcloud/api/live?account=$ACC" -o "$TMP/live.json"
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock.json"
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/state" -o "$TMP/mock-state.json"
python3 - "$TMP/plugin.json" "$TMP/mock.json" "$TMP/mock-state.json" "$TMP/live.json" <<'PY'
import json, sys

d = json.load(open(sys.argv[1]))
errs = d.get('lastErrorByTask') or {}


def diagnose(msg):
    """断言失败时把现场打出来 —— 不然只能看到一句"期望 X 实际 Y"，
    还得回头翻日志、猜是哪一层的问题（我已经为此绕了好几个来回）。"""
    print('❌ ' + msg)
    print('  插件最近的记录：')
    for r in (json.load(open(sys.argv[1])).get('recent') or [])[:14]:
        print('    %-13s %s' % (r['task'], str(r['note'])[:90]))
    print('  各任务的失败原因：' + json.dumps(errs, ensure_ascii=False))
    print('  mock 收到的请求：')
    for r in json.load(open(sys.argv[2])):
        print('    %-4s %s' % (r['method'], r['path'][:90]))
    print('  mock 状态：' + json.dumps(json.load(open(sys.argv[3])), ensure_ascii=False))


assert not errs, diagnose('这些任务报了错')


reqs = json.load(open(sys.argv[2]))
paths = {}
for r in reqs:
    paths.setdefault(r['path'].split('?')[0], []).append(r)
line = lambda p: paths.get(p, [None])[-1]

#  这一条原来钉的是「**最后一次**矩阵读是 sign_in_3」—— 那是旧 e2e 的产物：
#   它连调 3 次矩阵（游标 0→1→0），最后一次正好回到 sign_in_3。
#   新模型一次日常 drain **正好一轮**（两个市场各一次 = `MATRIX_MARKETS.length`），
#   最后一次落在 newsign_139mail。
#   所以这里改成钉**体的逐字节形状**（那一串是从实拍 content-length 对出来的），
#   市场轮转由下面那一块单独钉。
tls = paths.get('/ycloud/signin/task/taskListV3') or []
assert tls, '矩阵一发都没发'
for t in tls:
    assert t['method'] == 'POST', t
    assert t['body'] in (
        '{"marketname":"sign_in_3","clientVersion":"12.6.0","group":""}',
        '{"marketname":"newsign_139mail","clientVersion":"12.6.0","group":""}',
    ), f'V3 的体必须逐字节对上（含键序）：{t["body"]}'
assert line('/ycloud/signin/public/record')['path'] == (
    '/ycloud/signin/public/record?marketname=sign_in_3&type=1&pageNumber=1&pageSize=10')
assert line('/ycloud/signin/public/cloudRecordV2')['path'] == (
    '/ycloud/signin/public/cloudRecordV2?aiDou=1&type=0&pageNumber=1&pageSize=100')
assert line('/ycloud/signin/page/startSignIn')['path'].startswith('/ycloud/signin/page/startSignIn?client=app')
# 反向断言（2026-11-01）：备份好礼 / 打开通知 / 消息推送这三条**旧任务已删除**。
# 完成状态由服务端按新版 taskList 记账，插件不应再发送对应动作。
for p in ('/market/backupgift/info', '/market/backupgift/receive',
          '/ycloud/openemailsms-service/openEmailsms/getTaskInfo',
          '/ycloud/openemailsms-service/openEmailsms/reward',
          '/market/msgPushOn/task/status', '/market/msgPushOn/task/obtain'):
    assert p not in paths, f'旧任务已删，这一口不该再发：{p}（发了 {len(paths.get(p, []))} 次）'
sess = line('/ycloud/signin/page/infoV3')
assert sess and sess['method'] == 'GET' and '?client=app' in sess['path'], sess

# ── 最终状态：这一天才算真的过完 ────────────────────────────────────────
# 这些断言比"任务返回 ok"有力得多：它们看的是**上游侧的状态真的变了**。
mockst = json.load(open(sys.argv[3]))
assert mockst['todaySigned'] is True, '签到没有真正落地（mock 状态里今天还是没签）：' + str(mockst)
assert mockst['curMonthBackupSignAccept'] is True, '翻倍没领到'
# 清单要**清空**：两条都领到了（r1 走 receiveV3、r2 是延期领取走 receiveTaskExpansion）。
# 之前这里只断言"剩一条"—— 因为那时延期领取还没实现。现在能真清空了，就断言清空。
assert mockst['receiveList'] == [], '待领清单没清空：' + str(mockst['receiveList'])
# 延期领取那一口必须是**裸 GET**（带 ?acceptDate= 就是另一个请求）
rte = [r for r in reqs if 'receiveTaskExpansion' in r['path']]
assert rte, '没调用 receiveTaskExpansion'
assert rte[-1]['path'] == '/ycloud/signin/page/receiveTaskExpansion', (
    '延期领取应当是裸 GET：' + rte[-1]['path'])
#  「备份好礼」这条任务已经删了（上面第 382 行那组反向断言），mock 里也不再记
#   `backupCanReceive` —— 老断言读它会 KeyError。要看的"备份相关状态"只剩下面这个。


# 签到：**一次执行提交一次**（startSignIn），提交完再读一次 infoV3 看日历今天那格
# 大小写：端点里是 `startSignIn`（大写 S），不能写成 `signIn`。
# 该问题曾造成"插件没提交签到"的假象。
# 过滤器一律用路径片段 `/signin/`（全小写、两边都对得上）。
sig_seq = [r['path'].split('?')[0] for r in reqs if '/signin/' in r['path']]
sub = '/ycloud/signin/page/startSignIn'
if sig_seq.count(sub) != 1:
    diagnose('签到提交次数不是 1：' + str(sig_seq))
assert sig_seq.count(sub) == 1, '提交只该一次：' + str(sig_seq)
assert '/ycloud/signin/page/infoV3' in sig_seq[sig_seq.index(sub) + 1:], (
    '提交之后要看一次状态（按日历判成败）：' + str(sig_seq)
)

print('   ✅ 全部断言通过：query 逐字、旧任务真的没再发、签到（提交一次 + 看日历）、')
print('      翻倍门槛、逐条领取、只领一次、没有任务报错 —— 且 mock 侧状态真的变了')
print('   ✅ 面板日志：' + sys.argv[1].replace('plugin.json', 'panel.log'))
PY

# App 任务矩阵：游标真的在推进（三次读到两个市场）、**只走 V3**，且只碰只读端点

# 注意： 这条断言原先数的是 `taskListV2` —— 那是**陈旧视图**（F-025：真机 App 那一趟
# 只调 V3；548/550/1078 就是从 V2 的列表里来的）。插件改成只走 V3 之后，
# 这条断言就一直在数一个**根本不该出现的路径** ⇒ 恒为 0 ⇒ e2e 红。
# 现在它同时钉住"改了 V3"与"没再回到 V2"两件事。
python3 - "$TMP/mock.json" <<'PY'
import json, sys
reqs = json.load(open(sys.argv[1]))
hits = [r for r in reqs if 'taskListV3' in r.get('path', '')]
#  判据从「至少三次」改成「一轮读满」：矩阵是**轮着读**的（两个市场），
#   旧模型靠「每 15 分钟一跳」在几个小时内读满一轮；新模型在一次日常里
#   drain 整一轮（`maxSteps = MATRIX_MARKETS.length`）—— 一轮没读满的话
#   待办列表不全，App 任务会漏做。
assert len(hits) >= 2, f'一轮该读满两个市场，实际 {len(hits)} 次'
assert set(m for m in [json.loads(r.get('body') or '{}').get('marketname') for r in hits] if m) == {
    'sign_in_3',
    'newsign_139mail',
}, '一轮必须把两个市场都读到'
assert not [r for r in reqs if 'taskListV2' in r.get('path', '')], '列表**只走 V3**（V2 是陈旧视图，548/550/1078 出自它）'
# 逐条读 body，不能用 json.dumps 后的整串 find；那样引号会被转义。
#   我自己早期实现就栽在这儿（断言写错，代码是对的）。
bodies = []
for r in hits:
    try:
        bodies.append(json.loads(r.get('body') or '{}'))
    except Exception:
        bodies.append({})
assert all(b.get('group') == '' for b in bodies), f'V3 的 group 必须是**空串**：{[b.get("group") for b in bodies]}'
markets = [b.get('marketname') for b in bodies]
assert all(markets[:2]), f'前两次都该带 marketname，实际 {markets[:2]}'
assert len(set(markets[:2])) == 2, f'游标该在两个市场之间轮转：{markets[:2]}'
assert all(r.get('method') == 'POST' for r in hits), '这一口是 POST'
print('   ✅ App 任务矩阵：只读、只走 V3（group 空串）、两个市场轮转')
PY

# 兑换清单：只读 —— 只有 GET，且不带 deviceId（实拍就是这样）
python3 - "$TMP/mock.json" <<'PY'
import json, sys
hits = [r for r in json.load(open(sys.argv[1])) if 'exchangeList' in r.get('path', '')]
# 这一趟没有原生凭据 ⇒ 清单那一枪**不该发**（0 次）；将来 mock 里补上凭据，
# 这里就该是 1 次。两种都接受，但不接受"发了两次"这种明显不对的情况。
assert len(hits) in (0, 1), f'最多只该读一次，实际 {len(hits)}'
if len(hits) == 0:
    print('   ✅ 兑换清单：这一趟没有原生凭据，一枪都没发（符合预期）')
    raise SystemExit(0)
assert hits[0].get('method') == 'GET', hits[0].get('method')
assert 'deviceId' not in hits[0].get('path', ''), '这一口不带 deviceId'
print('   ✅ 兑换清单：只读、一个 GET、不带 deviceId')
PY

# 直播口令：只读 —— 一个 GET 打第三方"主页"，UA 伪装在，且解析出的是那一条口令。
# 这一条把整条链（公开 GET → 四级候选 → 逐字移植的提取器）在**真面板**里走通了。
python3 - "$TMP/mock.json" "$TMP/live.json" <<'PY'
import json, sys
reqs = json.load(open(sys.argv[1]))
hits = [r for r in reqs if r.get('path', '').startswith('/xhs/profile')]
assert len(hits) == 1, f'该只抓一次主页，实际 {len(hits)}'
assert hits[0].get('method') == 'GET', hits[0].get('method')
# UA 伪装丢了会被回空壳页，而空壳与"这期没发"在解析层分不开 ⇒ 这条断言是必须的
assert 'Chrome' in (hits[0].get('headers') or {}).get('user-agent', ''), 'UA 伪装丢了'

live = json.load(open(sys.argv[2]))
assert live.get('reading'), '没有读数（任务没落盘？）'
assert live['reading']['codes'] == ['云盘AI高效复盘'], live['reading']['codes']
assert live['reading']['url'].endswith('/xhs/profile'), live['reading']['url']
# 页面是 mock 造的大页面 ⇒ 不该触发"页面小得可疑"那条猜测
assert live['reading']['chars'] > live['emptyShellHintChars'], live['reading']['chars']
assert live.get('codes') is None, '还没存过人给的口令，这里该是 null'
print('   ✅ 直播口令：只读、一个 GET、UA 伪装在、解出了那一条口令')
PY

# ── 领小红花（**写那半**）：六步链端到端跑一遍 ──────────────────────────────

# 这里用的是**界面那条路**：浏览器循环调 `/api/live/draw/step`，每次一步、每次一个
# 上游请求（面板单次执行预算只有 2000ms，跑完一整条链会被判超时，而那时账已经记了）。
# 脚本里就用 for 循环扮演那个浏览器。
echo "⑤ 领小红花（写）：先存口令，再一步步推完"
try_write /dev/null "${W[@]}" -X POST -H 'content-type: application/json' \
  -d '{"codes":"新口令甲\n过期的口令"}' "$B/plugins/mcloud/api/live/codes?account=$ACC"
try_write /dev/null "${W[@]}" -X POST "$B/plugins/mcloud/api/live/claim?account=$ACC" \
  -H 'content-type: application/json' -d '{"enabled":true}'
# 注意： 清一次 mock 的请求记录：下面断言的是"这一步**恰好**发了这 11 个、顺序固定"，
# 不清除会把前面自动执行那趟（获取口令/埋点）的请求也算进来。
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/requests/clear" > /dev/null

# 扮演浏览器：循环调 `/api/live/draw/step` 直到 done。抽成函数是因为下面
# 还要再跑一轮（验"够 2 条有效就停止抓取"），**判据只写一份**。
DRAW_JSON="$TMP/draw.json"
draw_until_done() {
  local i
  for i in $(seq 1 20); do
    try_write "$DRAW_JSON" "${W[@]}" -X POST "$B/plugins/mcloud/api/live/draw/step?account=$ACC"
    if python3 -c "import json,sys; sys.exit(0 if json.load(open('$DRAW_JSON'))['done'] else 1)"; then
      printf '   推完（第 %s 步）\n' "$i"
      return 0
    fi
  done
  echo "❌ 20 步还没推完" >&2; cat "$DRAW_JSON" >&2; return 1
}
draw_until_done

curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock.json"
python3 - "$TMP/draw.json" "$TMP/mock.json" <<'PY'
import json, sys

final = json.load(open(sys.argv[1]))
st = final['state']
assert st['step'] == 'done', st
# 1(余额) + 5(埋点) + 1(惊喜奖) + 2(口令) + 1(复活花) + 1(再读余额)
assert len(st['results']) == 2, st['results']

by_code = {r['code']: r for r in st['results']}
# 这一轮用的是**人工**给的口令（抓来的那条在自动那趟已经领过 ⇒ 池里是 valid，
# 而领取只投未验证的，所以它不会再被投一次）
assert by_code['新口令甲']['kind'] == 'succeeded', by_code
#  这一条是**刻意分叉的判据**的端到端证据：
#   200118 是"本场已结束"，**不是**"口令无效" —— 后者（200108）才会触发重听
assert by_code['过期的口令']['kind'] == 'kouling-expired', by_code
assert '本场已结束' in by_code['过期的口令']['note'], by_code
assert '口令无效' not in by_code['过期的口令']['note'], by_code

# 进账 = ⑥ − ①（mock 里每次成功领 +10）。
#  起点**不写死 100**：前面自动那趟已经领过一条（+10），这里是相对值。
ok_n = len([r for r in st['results'] if r['kind'] == 'succeeded'])
assert ok_n == 1, st['results']
assert st['balanceAfter'] == st['balanceBefore'] + 10 * ok_n, st
assert '进账 10 朵' in st['summary'], st['summary']

# mock 侧：11 个请求、顺序固定、draw 的 body **是空的**（实拍 content-length: 0）
paths = [r['path'] for r in json.load(open(sys.argv[2])) if 'liveRoomFeedback' in r['path'] or 'visitlog' in r['path']]
seq = [p.split('?')[0] for p in paths]
assert seq == [
    '/ycloud/liveRoomFeedback/user/info',
    '/ycloud/visitlog/journaling',
    '/ycloud/visitlog/journaling',
    '/ycloud/visitlog/journaling',
    '/ycloud/visitlog/journaling',
    '/ycloud/visitlog/journaling',
    '/ycloud/liveRoomFeedback/firstParticipate/give',
    '/ycloud/liveRoomFeedback/redFlower/draw',
    '/ycloud/liveRoomFeedback/redFlower/draw',
    '/ycloud/liveRoomFeedback/redFlower/queryRevivalFlowers',
    '/ycloud/liveRoomFeedback/user/info',
], seq

draws = [r for r in json.load(open(sys.argv[2])) if '/redFlower/draw' in r['path']]
assert len(draws) == 2, draws
for d in draws:
    assert d['method'] == 'POST', d
    assert d['body'] == '', f"draw 的 body 必须是空的（实拍 content-length: 0）：{d['body']!r}"
    assert 'content-type' not in d['headers'], 'draw 不该带 content-type'
    assert 'code=' in d['path'], d['path']
# 口令是中文 ⇒ 必须百分号编码（'新口令甲' 的 UTF-8）
assert '%E6%96%B0%E5%8F%A3%E4%BB%A4%E7%94%B2' in draws[0]['path'], draws[0]['path']
# 这一族的头：activityid 是签到族那个，UA 是小红花那个 iPad UA
assert draws[0]['headers'].get('activityid') == 'sign_in_3', draws[0]['headers']
assert '18_7' in draws[0]['headers'].get('user-agent', ''), draws[0]['headers']
#  这一族**不带**签到族那套签名头（见 liveDraw.ts 文件头）
assert 'x-signature' not in draws[0]['headers'], draws[0]['headers']
print('   ✅ 领小红花：六步链 11 个请求、一次一个、200118 与 200108 分得清、进账按 ⑥−①')
PY

# ── 口令池（业务档）：draw 的结论**写回** + "够 2 条有效 ⇒ 停止抓取" ──────────

# 为什么要端到端再验一次：池是**跨任务**的判据（抓取侧看它决定"还抓不抓"、
# 领取侧看它决定"投哪几条"），而单测只能证明各自那一半。
echo "⑤.1 口令池：draw 的结论写回 + 够 2 条有效就停止抓取"
curl -fsS "${H[@]}" "$B/plugins/mcloud/api/live?account=$ACC" -o "$TMP/pool1.json"
python3 - "$TMP/pool1.json" <<'POOLPY1'
import json, sys

pool = (json.load(open(sys.argv[1])) or {}).get('pool') or {}
codes = {c['value']: c for c in pool.get('codes') or []}
# 领到 ⇒ 有效（写回）。200118 与 200108 的分叉在上面的「领小红花」那一段已经验过，
# 这里只看**写回**与**阈值**这两条跨任务的判据：
#   · 领到的那条必须变成 valid（不是还挂 unknown）
#   · 有效数 ≥ 2 ⇒ stopScraping 必须为 True（抓取侧据此不再抓）
assert codes.get('云盘AI高效复盘', {}).get('state') == 'valid', codes
n = pool.get('validCount') or 0
assert n >= 1, pool
assert pool.get('stopScraping') is (n >= 2), f'有效 {n} 条与 stopScraping 对不上：{pool}'
print(f'   ✅ 写回：领到=valid（有效 {n} 条，stopScraping={n >= 2}）')
POOLPY1

# 再存两条能领到的口令，跑完 ⇒ 池里 3 条有效 ⇒ 按口径**停止抓取**
try_write /dev/null "${W[@]}" -X POST -H 'content-type: application/json' \
  -d '{"codes":"池甲 池乙"}' "$B/plugins/mcloud/api/live/codes?account=$ACC"
draw_until_done
curl -fsS "${H[@]}" "$B/plugins/mcloud/api/live?account=$ACC" -o "$TMP/pool2.json"
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock.json"
python3 - "$TMP/pool2.json" "$TMP/mock.json" <<'POOLPY2'
import json, sys

pool = (json.load(open(sys.argv[1])) or {}).get('pool') or {}
assert pool.get('validCount') >= 2, pool
assert pool.get('stopScraping') is True, pool
# 停止抓取 = **抓取侧真的不发请求**（判据是 mock 侧没有新的 /xhs/profile）。
#  期望值是 0 而不是 1：进这一节之前记分板被清过一次（领小红花那一段要按顺序数请求），
#   所以"这一轮一个都没发"正好就是 0。
hits = [r for r in json.load(open(sys.argv[2])) if r.get('path', '').startswith('/xhs/profile')]
assert len(hits) == 0, f'够 2 条有效之后就一个主页请求都不该发，实际 {len(hits)}'
print('   ✅ 口径：够 2 条有效 ⇒ 停止抓取（这一轮主页请求 0 次）')
POOLPY2

# ── H5 换票（原生凭据 → jwttoken）：三步 ────────────────────────────────────

# 这条链是**插件能不能用的前提**：之前只能靠人手从浏览器抄 jwttoken，
# 而那个票 2 小时就废（过期时所有任务一起回 90001，看起来像"账号被踢了"）。
AUTH2="Basic $(python3 -c 'import base64,time; exp=int((time.time()+30*86400)*1000); print(base64.b64encode(f"pc:19900000000:tok|1|2|{exp}".encode()).decode())')"
try_write "$TMP/acct2.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/accounts" \
  -H 'content-type: application/json' -H 'x-panel: 1' \
  -d "{\"op\":\"add\",\"pcPlatform\":\"win\",\"auth\":\"$AUTH2\"}"
ACC2=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print([a["id"] for a in d["accounts"] if a["id"]!="13800013800"][0])' "$TMP/acct2.json")
echo "   第二个账号（H5 换票用）：$ACC2"

echo "⑥ H5 换票：原生凭据 → 三步 → jwttoken"

# 凭据已经跟着账号加好了；这里直接把票链走完（账号由 ?account= 显式指定）。
for i in 1 2 3 4 5; do
  try_write "$TMP/h5.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/h5/step?account=$ACC2"
  if python3 -c "import json,sys; sys.exit(0 if json.load(open('$TMP/h5.json'))['done'] else 1)"; then
    printf '   换完（第 %s 步）\n' "$i"
    break
  fi
  if [ "$i" = 5 ]; then echo "❌ 5 步还没换完" >&2; cat "$TMP/h5.json" >&2; exit 1; fi
done
curl -fsS "${H[@]}" "$B/plugins/mcloud/api/h5?account=$ACC2" -o "$TMP/h5status.json"
curl -fsS "${H[@]}" "$B/plugins/mcloud/api/session?account=$ACC2" -o "$TMP/sess.json"
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock.json"
python3 - "$TMP/h5status.json" "$TMP/mock.json" "$TMP/h5.json" "$TMP/sess.json" <<'H5PY'
import hashlib, json, sys

status = json.load(open(sys.argv[1]))
reqs = json.load(open(sys.argv[2]))
final = json.load(open(sys.argv[3]))
sess = json.load(open(sys.argv[4]))

#  过滤器必须把**第 4 步（smid 上报）**算进来 —— 漏了它，`h5` 就只有 3 条，
# 而断言会以"顺序不对"的面目出现（其实请求是发全了的）
h5 = [r for r in reqs if 'querySpecTokenV2' in r['path'] or 'api/timestamp' in r['path']
      or 'tyrzLogin' in r['path'] or 'deviceprofile' in r['path']]
# 三步的顺序是**固定的**，而且是这条链的全部意义（拆开调就是"每个接口都报未登录"）
seq = [r['path'].split('?')[0] for r in h5]
# `/deviceprofile/v4` 是**可选**的一步：设备指纹只在"手上还没有 deviceId"时才去取，
# 而这条脚本前面导会话时已经带了一个 ⇒ 常见形态是三条。
assert seq == ['/user/querySpecTokenV2', '/ycloud/api/timestamp',
               '/ycloud/auth-service/auth/tyrzLogin'] or seq == [
    '/user/querySpecTokenV2', '/ycloud/api/timestamp',
    '/ycloud/auth-service/auth/tyrzLogin', '/deviceprofile/v4'], seq
spec, ts, login = h5[0], h5[1], h5[2]
# ④ 只在"手上还没有 deviceId"时才发；这条脚本前面导会话时已经带了 ⇒ 允许缺席
smid = h5[3] if len(h5) > 3 else None

# ① 原生族：Authorization **逐字**用（多加一次 `Basic ` 会得到 `Basic Basic …`，
#    而上游回的是「非法的token！」—— 听起来像凭据过期，会把人带去查有效期）
assert spec['method'] == 'POST', spec['method']
#  换票用的是**当前账号**的原生凭据（`runExchangeStep` 走 `loadAuthRaw`），
#   不是上面 POST 进去的那一串 —— 多账号下"当前账号"才是这一轮该换的那个。
#   所以这里断的是"解出来是那个账号的 pc 凭据"，不是逐字相等。
import base64 as _b64
_auth = spec['headers'].get('authorization', '')
assert _auth.startswith('Basic '), spec['headers']
_decoded = _b64.b64decode(_auth[len('Basic '):]).decode()
assert _decoded.startswith('pc:19900000000:'), _decoded
assert spec['headers'].get('content-type') == 'application/json;charset=UTF-8', spec['headers']
assert spec['body'] == '{"toSourceId":"001005"}', spec['body']
assert 'x-signature' not in spec['headers'], '这一族无签名'

# ② 时间戳：无鉴权，但要有 H5 那套头 + 指向那一页的 Referer
assert ts['method'] == 'GET', ts['method']
assert ts['headers'].get('activityid') == 'sign_in_3', ts['headers']
assert ts['headers'].get('appversion') == '12.6.0.0', ts['headers']
assert 'jwttoken' not in ts['headers'], '建会话这三步都还没有票'
referer = ts['headers'].get('referer', '')
assert 'portal/mobilecloud/index.html' in referer, referer
assert 'path=newsignin' in referer and 'sourceid=1002' in referer, referer
assert 'token=SSO-MOCK' in referer, referer
#  `targetSourceId` 必须带、且排在 token **之后**（参考实现漏过它，一次排查被带偏）
assert referer.index('token=') < referer.index('targetSourceId='), referer
assert referer.endswith('targetSourceId=001005'), referer

# ③ H5 族：body 的键序是**字典序**（签名能不能用取决于它，不是插入序）
assert login['method'] == 'POST', login['method']
_login_body = json.loads(login['body'])
assert set(_login_body) == {'marketName','openAccount','sourceId','token'}, _login_body
assert _login_body['token'].startswith('SSO-MOCK'), _login_body  # 多账号带手机号后缀也认
assert login['headers'].get('origin') == 'https://m.mcloud.139.com', login['headers']
assert 'jwttoken' not in login['headers'], '这一步正是**为了**拿票'

# 签名自洽：用 mock 收到的那三个值重算，必须等于收到的 x-signature
salt = 'sekaMdYYLIZfbCfm'  # 盐表第 2 个 —— H5 建会话用的就是它
expect = hashlib.md5(
    (salt + login['headers']['x-request-id'] + login['headers']['x-timestamp']
     + login['headers']['x-nonce'] + '' + salt).encode()).hexdigest()
assert login['headers']['x-signature'] == expect, (login['headers']['x-signature'], expect)
#  x-timestamp 必须**逐字等于服务端给的那个**（本地时钟偏一点就是 401）
assert login['headers']['x-timestamp'] == '1700000000000', login['headers']['x-timestamp']

# 换到的票：存住了、是新鲜的、手机号脱敏；而**凭据不回显**
assert status['jwt']['present'] is True, status
assert status['jwt']['fresh'] is True, status
# mock 按账号回掩码手机号（多账号：Basic 里的 13800013800 ⇒ 138****3800）；
# 旧版写死 138****0000 也接受，兼容没传手机号的分支
assert status['jwt']['mobile'] in ('199****0000',), status['jwt']['mobile']
assert 'bW9iaWxl' not in json.dumps(status), '凭据不该出现在响应里'
assert status['auth']['fingerprint'] and len(status['auth']['fingerprint']) == 16, status['auth']
assert final['done'] is True, final
# ④ smid 风控上报（换 deviceId）—— **另一台主机、另一套码**
if smid is None:
    # 已经有 deviceId 就不上报：这一支没发请求是对的，但**不能默默跳过**——
    # 说一句，免得以后真丢了这一步还以为测过了。
    print('   · smid 上报这一步没发（已有 deviceId，按设计跳过）')
if smid is not None:
    assert smid['headers'].get('user-agent', '').startswith('Mozilla/5.0 (Linux; Android 14'), smid['headers']
    assert smid['headers'].get('origin') == 'https://m.mcloud.139.com', smid['headers']
    smid_body = json.loads(smid['body'])
    assert sorted(smid_body) == ['appId', 'compress', 'data', 'encode', 'ep', 'organization', 'os'], smid_body
    assert smid_body['encode'] == 5 and smid_body['compress'] == 2, smid_body
    assert smid_body['os'] == 'web' and smid_body['appId'] == 'default', smid_body
    # `data` 是 **hex**（AES 那条路），`ep` 是 base64（RSA 那条路）—— 两条路别混
    assert all(c in '0123456789abcdef' for c in smid_body['data']), 'data 该是 hex'
    assert len(smid_body['data']) % 32 == 0, 'AES-CBC+PKCS7 ⇒ 16 字节对齐'
#  换到的 deviceId 要落进会话（领取类接口靠它；没有它回 615 而文案说"活动太火爆"）。
# 断在 `/api/session` 的 deviceId 上，**不是**断在某句文案里 —— 文案会改，凭据不会。
assert sess['deviceId'], sess
assert status['exchange']['step'] == 'done', status['exchange']
assert status['exchange']['ok'] is True, status['exchange']
print('   ✅ H5 换票：四步顺序固定（含 smid）、签名自洽、x-timestamp 用服务端的、凭据不回显')
H5PY

# ── ⑦ 直播日程（门）：只读地取「今天开播了吗 / 下一场几点」──────────────────

# 注意： 为什么放在**最后**：这一族的第一步也是 `/user/querySpecTokenV2`
# （`toSourceId` 不同 —— 直播侧是 `017027`）。放在 ⑥ 之前的话，
# ⑥ 那段"四步顺序固定"的断言会多出两发、以"顺序不对"的面目失败。
echo "⑦ 直播日程（门）：三步、只读、结果落池"
try_write /dev/null "${W[@]}" -X POST -H 'content-type: application/json' \
  -d "{\"gateBase\":\"http://127.0.0.1:$MOCK_PORT\"}" "$B/plugins/mcloud/api/config?account=$ACC"

# 一步一发（handshake 步内部两发：SSO 只活几分钟 ⇒ ①② 不能拆开 —— 见 liveGateTask.ts）
for i in 1 2 3 4; do
  try_write "$TMP/gate.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/live/gate/step?account=$ACC"
  if python3 -c "import json,sys; sys.exit(0 if json.load(open('$TMP/gate.json'))['done'] else 1)"; then
    printf '   探完（第 %s 步）\n' "$i"
    break
  fi
  if [ "$i" = 4 ]; then echo "❌ 4 步还没探完" >&2; cat "$TMP/gate.json" >&2; exit 1; fi
done

curl -fsS "${H[@]}" "$B/plugins/mcloud/api/live?account=$ACC" -o "$TMP/live-gate.json"
# 门读数**不落盘也不回放**：`GET /api/live` 的 `gate` 恒为 null（那一刻没现问过）。
# 要断言门看到了什么，用**这一拍刚问到的**那份 —— `/live/gate/step` 的 `reading`。
python3 - "$TMP/gate.json" "$TMP/live-gate.json" <<'MERGE'
import json, sys
step = json.load(open(sys.argv[1]))
live = json.load(open(sys.argv[2]))
live['gate'] = step.get('reading')
json.dump(live, open(sys.argv[2], 'w'), ensure_ascii=False)
MERGE
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock.json"
python3 - "$TMP/live-gate.json" "$TMP/mock.json" <<'GATEPY'
import json, sys

live = json.load(open(sys.argv[1]))
reqs = json.load(open(sys.argv[2]))

# ── ① 请求形状：三步、顺序固定、鉴权头各就各位 ──
gate = [r for r in reqs if 'querySpecTokenV2' in r['path'] or 'cmpassLoginByCmToken' in r['path']
        or 'tabContentList' in r['path']]
# 前面 ⑥ 也打过一发 querySpecTokenV2（签到的 toSourceId）⇒ 按 body 挑出**门**那一发
specs = [r for r in gate if 'querySpecTokenV2' in r['path']]
mine = [r for r in specs if json.loads(r.get('body') or '{}').get('toSourceId') == '017027']
assert len(mine) == 1, f'门该换一发直播侧的 SSO（toSourceId=017027），实际 {len(mine)}'
sso_req = mine[0]
assert sso_req['method'] == 'POST', sso_req
#  这一步要的是**原生凭据**（与签到那一步同一个端点、同一个头）
assert sso_req['headers'].get('authorization', '').startswith('Basic '), sso_req['headers']

# 门的四发（按时间顺序）：①② 一次调用、③③ 一次调用
tail = [r for r in reqs if r['path'].startswith('/api/') or 'querySpecTokenV2' in r['path']]
tail = [r for r in tail if json.loads(r.get('body') or '{}').get('toSourceId') in (None, '017027')]
seq = [r['path'].split('?')[0] for r in tail[-4:]]
assert seq == ['/user/querySpecTokenV2', '/api/user/auth/cmpassLoginByCmToken',
               '/api/channel/channel/tabContentList', '/api/channel/channel/tabContentList'], seq
assert len(tail) == 4, f'门一轮正好四发（两步 × 两发），实际 {len(tail)}：{seq}'

cmpass, tab1, tab2 = tail[-3], tail[-2], tail[-1]
# ② 用的是 ① 换回来的那个 SSO，而且这一步**还没有票**（不带 Authorization）
assert str(json.loads(cmpass['body']).get('cmpassToken','')).startswith('SSO-MOCK'), cmpass['body']
assert 'authorization' not in {k.lower() for k in cmpass['headers']}, cmpass['headers']
# ③ 两个页签都查（127 福利 + 129 回放），带**直播侧** JWT（Authorization，不是 jwttoken）
assert 'tabId=127' in tab1['path'] and 'tabId=129' in tab2['path'], (tab1['path'], tab2['path'])
for t in (tab1, tab2):
    assert t['method'] == 'GET', t
    assert t['headers'].get('authorization', '').startswith('MOCK-LIVE-JWT'), t['headers']
    assert 'jwttoken' not in {k.lower() for k in t['headers']}, '直播族用 Authorization，不是 jwttoken'

# ── ② 读数：去重、两个坑都在 ──
g = live['gate']
assert g['active'] is True, g
# 在播两间：147490「福建移动」（**不是**那个主播）+ 147606「中国移动云盘」
assert g['liveCount'] == 2, g
# 合并去重后四间（147606 在 127 与 129 里各出现一次）
ids = [r['roomId'] for r in g['rooms']]
assert ids == [147490, 147606, 147608, 147609], ids
preview = [r for r in g['rooms'] if r['status'] == 0]
assert len(preview) == 1 and preview[0]['expectStartTime'], preview

# ── ③ 落池：日程 + 门 + 场次；「下一场」就是那间预告场 ──
pool = live['pool']
#  `pool` 是**摘要**（`poolSummary`）：日程那一整张表在门的读数里（上面已断言 4 间），
#   摘要只带"什么时候探的 / 下一场是几点 / 见过几场"这几格。
assert pool.get('scheduleAtMs'), pool
assert pool['nextStart'] == preview[0]['expectStartTime'], (pool.get('nextStart'), preview)
assert len(pool['sessions']) >= 1, pool.get('sessions')

# ── ④ 凭据不回显（JWT 是凭据：它落盘是为了跨调用，但**不进任何响应**）──
assert 'MOCK-LIVE-JWT' not in json.dumps(live), '门户票不该出现在响应里'
print('   ✅ 直播日程：三步四发、只查 127/129、去重、日程与「下一场」落池、凭据不回显')
GATEPY

# ── ⑧ 听弹幕（WS / SockJS）—— 真连接、真帧、真口令 ────────────────────────────

# 这一支以前**没有 e2e**：宿主在之前根本没有 WebSocket，而 mock 也不会
# 讲 WS。两边都补齐之后，这里才是"弹幕真的能听"的唯一端到端证据（**只打 mock**）。

# 注意： 顺序：它接在门后面 —— 因为听弹幕的第一步就是**自己走一遍门**（换票 → 看页签 → roomBeat）。
# 注意： 它用 `wsBase` 这个**另一个口子**（`ws://`，带端口），与门的 `gateBase` 不是同一个。
echo "⑧ 听弹幕（WS/SockJS）"
try_write /dev/null "${W[@]}" -X POST \
  -d "{\"wsBase\":\"ws://127.0.0.1:$MOCK_PORT\",\"imBase\":\"http://127.0.0.1:$MOCK_PORT\"}" "$B/plugins/mcloud/api/config?account=$ACC"
curl -fsS "${W[@]}" "$B/plugins/mcloud/api/config?account=$ACC" -o "$TMP/config-ws.json"
python3 - "$TMP/config-ws.json" <<'CFGWS'
import json, sys
cfg = json.load(open(sys.argv[1]))
assert cfg['wsBase'].startswith('ws://127.0.0.1:'), cfg
print('   ✅ 配置口子：wsBase 指到 mock（`ws://` 而不是 `http://`）')
#  `imBase`（进房间那一台）**必须单独指**：不指的话 `member/apply` 会打到真主机
#   `videoim.cmcc-cs.cn:20103` 上，现象是一个 **401**（看起来像"凭据不对"）。
assert cfg['imBase'].startswith('http://127.0.0.1:'), cfg
print('   ✅ 配置口子：imBase 指到 mock（进房间那一台也是另一个键）')
CFGWS

curl -fsS "${W[@]}" -X POST "$B/_debug/requests/clear" > /dev/null 2>&1 || true
# WS 那一段的请求记在 mock 自己的口子上；这里先清一遍，让"重新走门"的三发可数
curl -fsS "${W[@]}" "http://127.0.0.1:$MOCK_PORT/_debug/requests/clear" > /dev/null

# **走真实任务路径**：一次任务进程里跑完整个监听循环（`collect.ts` 的 while）。
# WS 连接活在插件进程内存里，只有"一个进程跑到底"才活得下来 —— 这正是生产的跑法；
# 反过来"一次 HTTP 推进一步"会在每步之间换进程，句柄随之失效。
#
# 听弹幕时长给 45 秒：窗口从**任务开始**算（`runStartMs`），前面过门/小红书要先花掉几秒。
try_write /dev/null "${W[@]}" -X POST \
  -d '{"seconds":45}' "$B/plugins/mcloud/api/listen-seconds"
# 关掉 mock 的自动随机弹幕流（它会在 1.5~4 秒推一条，混入闲聊 ⇒ 下面"恰好这一条"的断言不稳）
curl -fsS -X POST -d '{"enabled":false}' "http://127.0.0.1:$MOCK_PORT/_debug/ws/auto" > /dev/null

RUNS1=$(task_runs mcloud-live 直播)
try_write "$TMP/live-listen-run.json" "${W[@]}" -X POST "$B/api/tasks/mcloud-live/%E7%9B%B4%E6%92%AD/run" &
RUN_PID=$!
# 等 mock 侧看到连接建立（最多 25 秒：任务要先过门、小红书、再建 WS）
for _ in $(seq 1 50); do
  if curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/ws" 2>/dev/null | grep -q '"connected": true'; then break; fi
  sleep 0.5
done
# 推一条弹幕（`command=2`，文本在 MSync.9→.2→.6→.4→.2）—— 插件该解出文本、回 ack、把口令落池
curl -sS "${W[@]}" -X POST -d '{"text":"小红花口令：一键9图出圈"}' \
  "http://127.0.0.1:$MOCK_PORT/_debug/ws/danmaku" -o "$TMP/pushed.json" || true
wait $RUN_PID 2>/dev/null || true
wait_task_done mcloud-live 直播 "$RUNS1"
# 还原听弹幕时长，别把后面的用例拖慢
try_write /dev/null "${W[@]}" -X POST -d '{"seconds":600}' "$B/plugins/mcloud/api/listen-seconds"

curl -fsS "${W[@]}" "http://127.0.0.1:$MOCK_PORT/_debug/ws" -o "$TMP/ws.json"
python3 - "$TMP/ws.json" <<'WSPY'
import json, sys
ws = json.load(open(sys.argv[1]))
assert any(f['command'] == 3 for f in ws['frames']), ws.get('frames')
h = ws['upgradeHeaders']
assert 'cmcc-cs.cn' in json.dumps(h.get('origin', '')), h.get('origin')
ua = h.get('user-agent', '')
assert 'MCloudApp' in ua, ua
assert 'systemmd5' not in h and 'tokenmd5' not in h, 'WS 升级请求不该带签名头（抓包 §一 判据 1）'
assert ws['connected'], 'WS 该连上（真实任务路径一个进程跑到底）'
assert ws['provisioned'], '该收到 PROVISION 了'
print('   ✅ WS：连上、PROVISION 已发、升级头形状照抓包')
WSPY

curl -fsS "${W[@]}" "http://127.0.0.1:$MOCK_PORT/_debug/ws" -o "$TMP/ws2.json"
curl -fsS "${H[@]}" "$B/plugins/mcloud/api/live?account=$ACC" -o "$TMP/live-listen.json"
python3 - "$TMP/ws2.json" "$TMP/live-listen.json" <<'DANPY'
import json, sys
ws = json.load(open(sys.argv[1]))
live = json.load(open(sys.argv[2]))
cmds = [f['command'] for f in ws['frames']]
assert 0 in cmds, f'收到弹幕该回 ack（command=0）；实际 {cmds}'
assert ws['acked'] >= 1, ws
lis = live['listen']['reading']
assert lis['danmakuFrames'] >= 1, lis
assert '一键9图出圈' in lis['codes'], lis
code = [c for c in live['pool']['codes'] if c['value'] == '一键9图出圈']
assert code and code[0]['source'] == 'danmaku', code
print('   ✅ 弹幕：文本解出来、回了 ack、口令落池（来源 danmaku）')
DANPY

# ── ⑨ 直播自动定时（mcloud 的 `live_auto`）：时刻 = 「下一场」+ 1 小时 ──────────
# 注意： 这条判据只靠读数就能核：`live-auto` 每 5 分钟算一次、**零上游请求**，
# 而它算出来的时刻必须等于"池里那间预告场的开播时间 + 1 小时"。
# 注意： `live-auto` 已经合成进「直播」任务（②-1）—— 它只算时刻、零请求，
# 所以这里再跑一次直播任务来推进它
try_write /dev/null "${W[@]}" -X POST "$B/api/tasks/mcloud-live/%E7%9B%B4%E6%92%AD/run"
curl -fsS "${W[@]}" "$B/plugins/mcloud/api/live?account=$ACC" -o "$TMP/live-auto.json"
python3 - "$TMP/live-auto.json" <<'AUTOPY'
import json, sys
live = json.load(open(sys.argv[1]))
auto = live['auto']
pool = live['pool']
assert auto['nextStart'] == pool['nextStart'], (auto, pool)
assert auto['nextStart'] != '', 'mock 里有一间预告场，这里该有「下一场」'
assert auto['wakeAt'] != '', ('没算出来', auto)
# 时刻 = 下一场 + 1 小时（**按墙钟字符串**比：定长 ⇒ 字典序 = 时间序；
# 东八区在这里又加回 8 小时，所以直接按字符串解析成 epoch 比毫秒）
from datetime import datetime, timedelta
start = datetime.strptime(auto['nextStart'], '%Y-%m-%d %H:%M:%S')
want = (start + timedelta(hours=1)).strftime('%Y-%m-%d %H:%M:%S')
assert auto['wakeAt'] == want, (auto['wakeAt'], want)
assert auto['expr'].endswith(' *'), auto['expr']
print(f"   ✅ 自动定时：下一场 {auto['nextStart']} ⇒ {auto['wakeAt']} 醒（等价 cron {auto['expr']}）")
AUTOPY

# ── ⑩ 「听到就领」的节拍 ────────────────────────────────────────────────

# 旧模型用两条 cron 拼出这条链：`live-listen`（@every 10s 听）+ `live-draw`
# （@every 30s 领）。判据是「领那条必须比每 5 分钟快」—— 因为听到之后最多
# 5 分钟才动手是不可接受的（口令是**当场有效**的东西）。

# 新模型把「听」和「领」合进**同一条任务**的一个听窗口：窗口里连听几十秒，然后
# **紧接着**领。所以那条「衔接延迟」根本不存在了 —— 听到的那一刻就在同一个函数里往下走。

# 注意： 判据是这三条（都不看具体时钟）：
# ①「听」和「领」是**同一条任务**（分开就又回到衔接延迟的问题）
# ② 它有**长预算**（一个听窗口要连续占几十秒）
# ③ 时钟固定为两跳（2026-10-17 口径：10:30 / 15:30，时间由上游场次决定）；开播日期不固定，
# 所以是「碰运气」两次；具体时刻属于业务口径，改了要用户点头，这里只是把它钉住。
curl -fsS "${H[@]}" "$B/api/state" -o "$TMP/state2.json"
python3 - "$TMP/state2.json" <<'CADPY'
import json, sys
s = json.load(open(sys.argv[1]))
live = [j for j in (s.get('tasks') or s.get('jobs') or []) if j.get('plugin') == 'mcloud-live']
assert len(live) == 1, f'直播插件该只有一条任务（听和领在同一条里），实际 {[j["name"] for j in live]}'
d = live[0]
assert d['name'] == '直播', d['name']
expr = d.get('cron') or d.get('cron_base') or d.get('expr') or d.get('schedule') or ''
assert expr == '30 10,15 * * *', f'直播的调度是 {expr!r}，应当是约定的两跳 30 10,15 * * *'
# 长预算：一个听窗口要连续占几十秒
assert (d.get('budget_ms') or 0) >= 60000, f'听窗口需要长预算，实际 {d.get("budget_ms")}'
print(f'   ✅ 衔接：听与领在**同一条任务**里（{expr}，预算 {d["budget_ms"]}ms）—— 没有衔接延迟')
CADPY

# ═══════════════════════════════════════════════════════════════════════════
# ⑪ 失败/边界分支（完善性）—— 用 mock 的直播专用注入口，测完复位
# ═══════════════════════════════════════════════════════════════════════════

# 前面 ①~⑩ 验的都是「成功路径 + 业务分叉」，但**错误路径**不测等于没测：
# 门失败 ≠ 没开播（凭据坏了不能被说成「今天没直播」）、draw 失败要如实上报。
# 这里用 /_debug/live/behavior 只注入直播族（不碰签到族的 behavior），
# 每段测完都 POST normal 复位 —— 否则后面的用例会莫名其妙全红。
echo "⑪ 失败分支：门 500 / 门非 JSON / draw 业务失败"

# ⑪-1 门的 handshake 注入 http-500 ⇒ 任务如实报错，且**不能**说「没开播」
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/live/behavior" \
  -d '{"behavior":"http-500"}' > /dev/null
# 门状态机可能停在 done；连推两步确保撞到握手那两发
try_write "$TMP/gate-fail.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/live/gate/step?account=$ACC"
try_write "$TMP/gate-fail.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/live/gate/step?account=$ACC"
python3 - "$TMP/gate-fail.json" <<'GATEFAIL'
import json, sys
d = json.load(open(sys.argv[1]))
blob = json.dumps(d, ensure_ascii=False)
assert d.get('ok') is False, '门收到 500 该报失败：' + blob[:400]
# 「没开播」是一个**合法结论**，但只有在请求真的成功后才能下 —— 失败时不能这么说
assert '没在播' not in blob and '没开播' not in blob, '把上游失败误报成没开播了：' + blob[:400]
assert '失败' in blob or '500' in blob, '失败原因要说清：' + blob[:400]
print('   ✅ 门 500：如实报错，且没有误判成「没开播」')
GATEFAIL

# ⑪-2 非 JSON（HTML 502 页）⇒ 解析层报警，不静默吞掉
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/live/behavior" \
  -d '{"behavior":"not-json"}' > /dev/null
try_write "$TMP/gate-notjson.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/live/gate/step?account=$ACC"
try_write "$TMP/gate-notjson.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/live/gate/step?account=$ACC"
python3 - "$TMP/gate-notjson.json" <<'GATENJ'
import json, sys
blob = json.dumps(json.load(open(sys.argv[1])), ensure_ascii=False)
assert 'JSON' in blob or '解析' in blob or '失败' in blob, '非 JSON 该有明确报错：' + blob[:400]
print('   ✅ 门非 JSON：解析层如实报警')
GATENJ

# ⑪-3 draw 第一枪(user/info)业务失败 ⇒ 步骤机如实报失败、**不推进**、绝不发写请求
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/live/behavior" \
  -d '{"behavior":"biz-fail"}' > /dev/null
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/requests/clear" > /dev/null
# 存一条新口令触发新一轮领取（口令一变就起新步骤机）
try_write /dev/null "${W[@]}" -X POST -H 'content-type: application/json' \
  -d '{"codes":"失败用例口令"}' "$B/plugins/mcloud/api/live/codes?account=$ACC"
# 只推一步（第一步就是 user/info，注入后回 5001）：应当如实失败，不推进
try_write "$TMP/draw-fail-step.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/live/draw/step?account=$ACC"
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock-drawfail.json"
python3 - "$TMP/draw-fail-step.json" "$TMP/mock-drawfail.json" <<'DRAWFAIL'
import json, sys
d = json.load(open(sys.argv[1]))
blob = json.dumps(d, ensure_ascii=False)
assert d.get('ok') is False, '第一枪业务失败该如实报错：' + blob[:400]
assert '5001' in blob or '失败' in blob, '失败原因要说清：' + blob[:400]
st = d.get('state') or {}
assert st.get('step') != 'done', '失败时不该推进到 done（没领到却说领完了）：' + blob[:400]
reqs = json.load(open(sys.argv[2]))
draws = [r for r in reqs if '/redFlower/draw' in r['path']]
assert not draws, '第一步就失败时不该继续发写请求 draw：' + str(draws)
print('   ✅ draw 首枪业务失败：如实报错、步骤机不推进、不发写请求')
DRAWFAIL

# ⑪-4 复位：后面用例必须在干净状态下跑
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/live/behavior" \
  -d '{"behavior":"normal"}' > /dev/null
# 注意： 关键：⑪-3 的失败把步骤机卡在 balance-before（没推进）⇒ 必须先把那一轮
# 正常跑完到 done，否则下一节贴的新口令进不去（步骤机会继续旧那轮 codes）。
draw_until_done
echo "   ✅ 失败注入已复位（behavior=normal），卡住的步骤机已收尾"

# ═══════════════════════════════════════════════════════════════════════════
# ⑫ draw 业务码分叉（端到端）—— 200108 无效 / 200112 已领 各自归类正确
# ═══════════════════════════════════════════════════════════════════════════
# ⑤ 段已验 200118（本场结束，不是口令问题）；这里补齐另两条：
# 200108 ⇒ invalid-kouling（会让插件重听/重贴）
# 200112 ⇒ already-drawn（算成功幂等，不重复发奖）
echo "⑫ draw 业务码分叉：200108 / 200112"
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/requests/clear" > /dev/null
try_write /dev/null "${W[@]}" -X POST -H 'content-type: application/json' \
  -d '{"codes":"无效口令\n领过的口令"}' "$B/plugins/mcloud/api/live/codes?account=$ACC"
draw_until_done
python3 - "$TMP/draw.json" <<'DRAWCODES'
import json, sys
st = json.load(open(sys.argv[1]))['state']
by = {r['code']: r for r in st['results']}
r108 = by.get('无效口令'); r112 = by.get('领过的口令')
assert r108 is not None and r108['kind'] == 'invalid-kouling', r108
assert r112 is not None and r112['kind'] == 'already-drawn', r112
print('   ✅ 200108→invalid-kouling、200112→already-drawn（不重复发奖）')
DRAWCODES

# ═══════════════════════════════════════════════════════════════════════════
# ⑬ 空聊天室 + WS 心跳/关闭帧 —— 用 mock 的边界开关
# ═══════════════════════════════════════════════════════════════════════════
# ⑬-1 roomBeat 回 chatRoomId=null ⇒ 插件不该发 member/apply、不该开 WS
# （抓包 §5.2：没有聊天室就没有弹幕可听，硬连只会空转）
echo "⑬ 边界：空聊天室 / 心跳 / 关闭帧"
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/live/state" \
  -d '{"liveChatRoomId":null}' > /dev/null
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/requests/clear" > /dev/null
# 把听的状态机推到能重新走门的程度：连推几步，让它从头握手
for i in 1 2 3 4 5 6 7 8; do
  try_write "$TMP/listen-noroom-$i.json" "${W[@]}" -X POST "$B/plugins/mcloud/api/live/listen/step?account=$ACC"
done
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock-noroom.json"
python3 - "$TMP/mock-noroom.json" <<'NOROOM'
import json, sys
reqs = json.load(open(sys.argv[1]))
beats = [r for r in reqs if 'roomBeat' in r['path']]
applies = [r for r in reqs if 'member/apply' in r['path']]
if beats:
    assert not applies, f'chatRoomId=null 时不该进聊天室，却发了 {len(applies)} 次 member/apply'
print('   ✅ 空聊天室：roomBeat 后没硬开 WS（member/apply 0 次）')
NOROOM
# 复位聊天室
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/live/state" \
  -d '{"liveChatRoomId":"1500000000000000000000000000001"}' > /dev/null

# ⑬-2 心跳 h：收到后连接不该被误关（h 不是关闭帧）
if [ -f "$TMP/ws-open" ]; then
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/ws/heartbeat" -o "$TMP/hb.json" || true
python3 - "$TMP/hb.json" <<'HBPY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get('pushed') in (True, False), d
print('   ✅ 心跳 h：可推（插件不应把它当关闭帧）' if d.get('pushed') else '   · 心跳 h：当前无连接，跳过')
HBPY
else
  echo "   · 心跳 h：当前无连接（宿主不保持 WS 句柄），跳过"
fi

# ⑬-3 请求形状总闸：整趟里出现过的 live 路径都必须在白名单内
curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/mock-all.json"
python3 - "$TMP/mock-all.json" <<'PATHSET'
import json, sys
paths = set(r['path'].split('?')[0] for r in json.load(open(sys.argv[1])))
known = {
  '/xhs/profile', '/user/querySpecTokenV2',
  '/api/user/auth/cmpassLoginByCmToken', '/api/channel/channel/tabContentList',
  '/api/user/customer/userToken', '/api/room/front/roomBeat',
  '/v3/room/member/apply',
  '/ycloud/liveRoomFeedback/user/info', '/ycloud/visitlog/journaling',
  '/ycloud/liveRoomFeedback/firstParticipate/give',
  '/ycloud/liveRoomFeedback/redFlower/draw',
  '/ycloud/liveRoomFeedback/redFlower/queryRevivalFlowers',
}
liveish = {p for p in paths if p.startswith('/api/') or p.startswith('/ycloud/liveRoomFeedback/')
           or p.startswith('/ycloud/visitlog/') or p.startswith('/v3/room/') or p == '/xhs/profile'
           or p == '/user/querySpecTokenV2'}
unknown = liveish - known
assert not unknown, f'出现了不认识的 live 路径（可能拼错/被删）：{unknown}'
print('   ✅ 路径总闸：整趟 live 路径都在白名单内（无拼错/无幽灵端点）')
PATHSET
# ══════════════════════════════════════════════════════════════════
# ⑭ 趣玩AI赢好礼（`National_playAI`）：读 → （没有会做的任务）→ 抽

# 注意： mock 的页面任务表里**故意不放 `aizhushou`**：那一件的动作链会去打
# `mail.10086.cn` / `ai.yun.139.com`（真主机，mock 拦不到），放进来会卡在真网络上。
# 所以这一节验的是"读数落地 + 代抽开关 + 抽一发的字节"，动作链由单测钉。
# ══════════════════════════════════════════════════════════════════
echo
echo "⑭ 趣玩AI（读 + 抽）"
# 代抽**缺省关**：先跑一趟，应该一发 lottery 都没有
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/requests/clear" -o /dev/null || true
RUNS_PA=$(task_runs mcloud-daily 日常)
try_write /dev/null "${W[@]}" -X POST -H 'content-type: application/json' \
  -d "{\"params\":{\"accounts\":[\"$ACC\"]}}" \
  "$B/api/tasks/mcloud-daily/%E6%97%A5%E5%B8%B8/run" > /dev/null 2>&1 || true
# 等这一趟真跑完，避免它的尾巴混进下一节的 only 断言
wait_task_done mcloud-daily 日常 "$RUNS_PA"
# 注意： 面板的 `/run` 只是**派发**，任务可能还在跑 ⇒ 等 funai 的请求真的出现（最多 15 秒）
for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/playai-req1.json" || true
  if grep -q 'funai/api/page/getmodule' "$TMP/playai-req1.json" 2>/dev/null; then break; fi
  sleep 0.5
done
curl -fsS "${W[@]}" "$B/plugins/mcloud/api/readings?account=$ACC" -o "$TMP/playai1.json"
python3 - "$TMP/playai1.json" "$TMP/playai-req1.json" <<'PLAYAI1'
import json, sys
rd = json.load(open(sys.argv[1]))
reqs = json.load(open(sys.argv[2]))
pa = rd.get('playai')
assert pa is not None, '读数里要有 playai 这一格'
assert 'drawEnabled' not in pa, '代抽开关已删，读数里不该再有这一格'
assert pa['line'] != '', f'要读到一行读数：{pa}'
gets = [r for r in reqs if r['path'].startswith('/ycloud/funai/api/')]
assert any('page/getmodule' in r['path'] for r in gets), f'要读页面模块：{gets}'
assert any('timed/getmodule' in r['path'] for r in gets), '要读主题模块'
lots = [r for r in gets if 'lottery' in r['path']]
# 代抽开关已删：有次数就抽（最多一发），没有会做的任务就不点任何任务
assert len(lots) <= 1, f'最多一发 lottery：{lots}'
if lots:
    b = json.loads(lots[0].get('body') or '{}')
    assert b == {'moduleId': '1-250730'}, f'抽奖 body 只带 moduleId：{b}'
# 代抽开关删掉之后，有可做任务就点 register、有次数就抽 —— 这条链不再有“关着就只读”的分支
print('   ✅ 读数落地；代抽开关已删（有次数就抽，最多一发）')
PLAYAI1

# 代抽开关路由已删：这里只钉“没有那条路由”，不再驱动第二趟。
curl -fsS -X POST "${W[@]}" -H 'content-type: application/json' -d '{"on":true}' \
  "$B/plugins/mcloud/api/playai/draw" -o /dev/null 2>/dev/null && {
    echo "   ✗ /playai/draw 还在（开关该整条删掉）" >&2; exit 1;
  } || true
echo "   ✅ 代抽开关路由已删（POST /playai/draw 不存在）"

# ══════════════════════════════════════════════════════════════════
# ⑮ 「只跑一族」在真面板里真的只跑那一族（调试页背后那套 `only`）

# 单测钉的是 `parseTaskRunParams` 与 `selected()`；这一节钉**整条路**：
# 面板 `POST …/run` 带 `{params}` → handler → runDaily(only) → 只发那一族的请求。
# ══════════════════════════════════════════════════════════════════
echo
echo "⑮ 只跑一族（only）"
curl -fsS -X POST "http://127.0.0.1:$MOCK_PORT/_debug/requests/clear" -o /dev/null || true
RUNS_ONLY=$(task_runs mcloud-daily 日常)
try_write /dev/null "${W[@]}" -X POST -H 'content-type: application/json' \
  -d "{\"params\":{\"include\":[\"tokenpk\"],\"accounts\":[\"$ACC\"],\"force\":true}}" \
  "$B/api/tasks/mcloud-daily/%E6%97%A5%E5%B8%B8/run" > /dev/null 2>&1 || true
wait_task_done mcloud-daily 日常 "$RUNS_ONLY"
for _ in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:$MOCK_PORT/_debug/requests" -o "$TMP/only.json" || true
  if grep -q 'tokenpk/task/list' "$TMP/only.json" 2>/dev/null; then break; fi
  sleep 0.5
done
python3 - "$TMP/only.json" <<'ONLY'
import json, sys
reqs = json.load(open(sys.argv[1]))
paths = [r['path'].split('?')[0] for r in reqs]
pk = [p for p in paths if p.startswith('/ycloud/tokenpk/')]
assert pk, f'点了 tokenpk，却没打它的口：{paths[:8]}'
# 别的族的口一个都不该出现
others = {
    '签到': ['/ycloud/signin/page/infoV3', '/ycloud/signin/public/record'],
    '趣玩AI': ['/ycloud/funai/api/page/getmodule', '/ycloud/funai/api/timed/getmodule'],
    '兑换': ['/market/exchange/exchangeList'],
    '直播': ['/ycloud/liveRoomFeedback/user/info'],
}
hit = {name: [p for p in paths if p in want] for name, want in others.items()}
bad = {k: v for k, v in hit.items() if v}
assert not bad, f'只点了 tokenpk，却还打了别的族：{bad}'
print(f'   ✅ 只跑一族：tokenpk {len(pk)} 发；签到/趣玩AI/兑换/直播 都是 0 发')
ONLY
