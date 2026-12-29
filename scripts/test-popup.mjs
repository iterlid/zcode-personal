// 无头回归测试：一条命令验证全链路——启动器转后台 → 注入 → 环状弹窗（额度按订阅、签到、重置卡）
// → 个人面板与侧栏入口 → 推荐编排 → 仪表盘额度卡片 → 重新加载构建 → 后台断开提示。
// 全程不碰真实 ZCode、用户真实配置、真实 MiniMax 账号，也不碰用户鼠标：
// 数据目录用临时目录，MiniMax 的接口、凭证、签到脚本全部换成假的。
// 用法: npm test   （失败非 0 退出）
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpConnection, listPageTargets, fetchBrowserWsUrl } from '../src/host/cdp.mjs';
import { createContinueClaim, createResetLock } from '../src/host/reset-lock.mjs';
import { DatabaseSync } from 'node:sqlite';

const APP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(APP, 'src/host/cli.mjs');
const HELPER = 48000 + Math.floor(Math.random() * 80);
// 等真实时间。页面里装上可控时钟之后，main 里的等待改成拨动时钟（见 main 里「可控时钟」那一段），
// 这个留给出 main 的地方和真要等真实时间的地方用
let sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 一共把时钟往前拨了多少毫秒（见 main 里「可控时钟」那一段）。测试进程自己写进假数据的时间戳、拿页面的时间做比较的地方，
// 都要加上它：页面和后台服务的时间已经拨到前面去了，测试进程还拿真实时间的话，两边会对不上
let clockJump = 0;
const vnow = () => Date.now() + clockJump;
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

// —— 0. 测试专属目录与假数据 ——
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'zcper-test-'));
const DATA_ROOT = path.join(WORK, 'data');
const PROFILE = path.join(WORK, 'profile');
fs.mkdirSync(DATA_ROOT, { recursive: true });
const FAKE_TOKEN_FILE = path.join(WORK, 'fake-minimax-token.json');
const FAKE_SCRIPT = path.join(WORK, 'fake_checkin.py');
// 假的「打开文件夹」命令：把要打开的路径记到文件里（真的 xdg-open 会在用户桌面上弹出文件管理器窗口）
const FAKE_OPEN = path.join(WORK, 'fake-open.sh');
const OPENED_LOG = path.join(WORK, 'opened.txt');
fs.writeFileSync(FAKE_OPEN, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${OPENED_LOG}"\n`, { mode: 0o755 });
fs.writeFileSync(FAKE_TOKEN_FILE, JSON.stringify({
  credentials: { accessToken: 'fake-token', refreshToken: '', expiresAtMs: 0 },
  identity: {},
}));
fs.writeFileSync(FAKE_SCRIPT, [
  '# 回归测试用的假签到脚本：只打印一份「领取成功」的结果',
  'import json',
  'print(json.dumps({"source": "fake", "day_no": 1, "status": 3, "points": 400, "bonus_points": 50, "claimed": True, "claim_result": 1}))',
  '',
].join('\n'));

// 假的 MiniMax 接口：记录每个接口被调用的次数，用卡请求记录请求体。
// 测试里点击任何按钮之前都会先确认「数据确实来自这里」，保证没碰真实账号。
const now = Date.now();
const fake = {
  hits: { remains: 0, signin: 0, resetList: 0, resetUse: 0, other: 0, models: 0, stolen: 0 },
  anthropicKeyHeader: false,
  usedBodies: [],
  used: new Set(),
  signinClaimed: false, // 手动签到之后当天已签，签到状态接口改回「已领」
  cards: [
    { card_id: '9001', source_type: 'test_card', out_biz_no: 'biz-9001', create_time: now - 86400000, expire_time: now + 20 * 3600000, extra: '回归测试重置卡' },
    { card_id: '9002', source_type: 'test_card', out_biz_no: 'biz-9002', create_time: now - 86400000, expire_time: now + 30 * 3600000, extra: '回归测试重置卡' },
  ],
};
const fakeSrv = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  const json = (obj) => {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify(obj));
  };
  const ok = { status_code: 0, status_msg: 'success' };
  if (p === '/v1/api/openplatform/coding_plan/remains') {
    fake.hits.remains++;
    // 用卡之前窗口额度是 0（已用尽），用掉任意一张卡之后恢复 100%。
    // forceZero：一直报 0；remainsLag：接下来这几次仍报 0（模拟重置之后额度接口晚一会儿才更新）
    let left = fake.used.size ? 100 : 0;
    if (fake.forceZero) left = 0;
    if (fake.remainsLag > 0) {
      fake.remainsLag -= 1;
      left = 0;
    }
    return json({
      base_resp: ok,
      model_remains: [{
        model_name: 'general',
        current_interval_total_count: 0, current_interval_usage_count: 0,
        current_interval_remaining_percent: left, end_time: Date.now() + (fake.resetInMs ?? 3600000), current_interval_status: 1,
        current_weekly_total_count: 0, current_weekly_usage_count: 0,
        current_weekly_remaining_percent: 100, weekly_end_time: Date.now() + 86400000, current_weekly_status: 1,
      }],
    });
  }
  if (p === '/minimax-cloud/api/v1/signin/status') {
    fake.hits.signin++;
    return json({ base_resp: ok, data: { scene: 2, days: [{ day_no: 1, status: fake.signinClaimed ? 3 : 2, is_today: true, points: 400, bonus_points: 0 }] } });
  }
  if (p === '/backend/account/reset_card/list') {
    fake.hits.resetList++;
    // 模拟列表接口出故障：resetListError 一直失败，直到测试把它清掉
    if (fake.resetListError) return json({ base_resp: { status_code: 500, status_msg: fake.resetListError } });
    const cards = fake.cards.filter((c) => !fake.used.has(c.out_biz_no));
    return json({ base_resp: ok, cards, total: cards.length });
  }
  if (p === '/backend/account/reset_card/use' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    return req.on('end', () => {
      fake.hits.resetUse++;
      fake.usedBodies.push(body);
      let card = null;
      try { card = fake.cards.find((c) => c.out_biz_no === JSON.parse(body).out_biz_no) || null; } catch { /* 请求体异常 */ }
      if (card) fake.used.add(card.out_biz_no);
      json({ base_resp: ok, outcome: card ? 'SUCCESS' : 'NOT_FOUND', card_id: card?.card_id ?? null });
    });
  }
  // 供应商的模型列表接口（「获取供应商模型」用）。密钥不对时把收到的密钥原样写进报错，用来验证后台会把它遮掉
  if (p === '/openai/v1/models') {
    fake.hits.models++;
    if (req.headers.authorization !== 'Bearer sk-test-secret') {
      res.writeHead(401, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      return res.end(JSON.stringify({ error: `bad key: ${req.headers.authorization || '(none)'}` }));
    }
    return json({ data: [{ id: 'gpt-z' }, { id: 'mini-a', display_name: 'Mini A' }, { id: 'gpt-a' }] });
  }
  if (p === '/anthropic/v1/models') {
    fake.hits.models++;
    fake.anthropicKeyHeader = req.headers['x-api-key'] === 'sk-test-secret';
    return req.url.includes('after_id=claude-1') ? json({ data: [{ id: 'claude-2' }], has_more: false }) : json({ data: [{ id: 'claude-1' }], has_more: true, last_id: 'claude-1' });
  }
  if (p === '/v1beta/models') {
    fake.hits.models++;
    return json({ models: [{ name: 'models/gemini-x', displayName: 'Gemini X' }] });
  }
  if (p === '/auto/v1/models') {
    fake.hits.models++;
    return json({ data: [{ id: 'auto-model' }] });
  }
  if (p === '/redirect/v1/models') {
    res.writeHead(302, { location: `${FAKE_BASE2}/stolen` });
    return res.end();
  }
  if (p === '/quota-other') {
    fake.hits.other++;
    return json({ used: fake.otherUsed ?? 80, total: 100 });
  }
  res.writeHead(404);
  res.end('{}');
});
// 第二个假服务：模型列表接口跨域跳转的目标。后台不该跟着跳过去，这里的命中数应一直是 0
const fakeSrv2 = http.createServer((req, res) => {
  fake.hits.stolen++;
  res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end('{}');
});
await new Promise((r) => fakeSrv.listen(0, '127.0.0.1', r));
await new Promise((r) => fakeSrv2.listen(0, '127.0.0.1', r));
const FAKE_BASE = `http://127.0.0.1:${fakeSrv.address().port}`;
const FAKE_BASE2 = `http://127.0.0.1:${fakeSrv2.address().port}`;
console.log(`假 MiniMax 接口: ${FAKE_BASE}`);

// 测试配置：MiniMax 渠道（走假接口）+ 另一个自定义渠道；仪表盘里预置一张额度卡片
fs.writeFileSync(path.join(DATA_ROOT, 'zcode-personal.json'), `${JSON.stringify({
  quota: {
    sources: [
      { id: 'minimax', name: 'MiniMax', kind: 'minimax', enabled: true, region: 'cn', match: 'MiniMax', baseUrlMatch: 'minimaxi' },
      { id: 'other', name: 'Other 假源', kind: 'custom', enabled: true, match: 'Other', baseUrlMatch: 'other.example', endpoint: `${FAKE_BASE}/quota-other`, pick: { used: 'used', total: 'total' } },
    ],
  },
  dashboard: { layout: [{ id: 'quota-1', type: 'quota', col: 1, row: 1, w: 5, h: 6 }] },
}, null, 2)}\n`, { mode: 0o600 });

// ZCode 自己的本地数据库（任务索引库、会话库）：读取任务名、项目目录、输出速率的接口要从这里取数。
// 在临时数据目录里造两份结构相同的小库，只放几条可以手算的记录
const fixtureWs = path.join(DATA_ROOT, 'ws');
for (const rel of ['mm', 'extra']) fs.mkdirSync(path.join(fixtureWs, rel), { recursive: true }); // 项目的两个目录要真的存在；not-exist 故意不建
const mkDb = (rel, ddl, rows) => {
  fs.mkdirSync(path.dirname(path.join(DATA_ROOT, rel)), { recursive: true });
  const db = new DatabaseSync(path.join(DATA_ROOT, rel));
  for (const sql of ddl) db.exec(sql);
  for (const [sql, params] of rows) db.prepare(sql).run(...params);
  db.close();
};
mkDb('v2/tasks-index.sqlite', [
  'CREATE TABLE hosts (host_id TEXT PRIMARY KEY, kind TEXT NOT NULL)',
  'CREATE TABLE projects (project_id TEXT PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(host_id), name TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE project_roots (project_id TEXT NOT NULL REFERENCES projects(project_id), root_path TEXT NOT NULL, position INTEGER NOT NULL, is_primary INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, root_path))',
  `CREATE TABLE tasks (workspace_key TEXT NOT NULL, workspace_path TEXT NOT NULL, workspace_identity TEXT, task_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
     cli_title TEXT, task_status TEXT, deleted INTEGER NOT NULL DEFAULT 0, project_id TEXT,
     model TEXT, host_id TEXT NOT NULL DEFAULT 'local', archived INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, meta_json TEXT,
     PRIMARY KEY (workspace_key, workspace_path, task_id))`,
], [
  ['INSERT INTO hosts VALUES (?, ?)', ['local', 'local']],
  ['INSERT INTO hosts VALUES (?, ?)', ['remote-1', 'ssh']],
  ['INSERT INTO projects (project_id, host_id, name) VALUES (?, ?, ?)', ['proj-mm', 'local', 'MiniMax 测试项目']],
  ['INSERT INTO projects (project_id, host_id, name) VALUES (?, ?, ?)', ['proj-remote', 'remote-1', '远程项目']],
  ['INSERT INTO projects (project_id, host_id, name, deleted) VALUES (?, ?, ?, 1)', ['proj-gone', 'local', '已删除的项目']],
  // 主目录不是 position 最小的那个：要按 is_primary 优先排
  ['INSERT INTO project_roots VALUES (?, ?, ?, ?)', ['proj-mm', path.join(fixtureWs, 'extra'), 0, 0]],
  ['INSERT INTO project_roots VALUES (?, ?, ?, ?)', ['proj-mm', path.join(fixtureWs, 'mm'), 1, 1]],
  ['INSERT INTO project_roots VALUES (?, ?, ?, ?)', ['proj-remote', '/remote/only', 0, 1]],
  ['INSERT INTO projects (project_id, host_id, name) VALUES (?, ?, ?)', ['proj-missing', 'local', '目录已经不在的项目']],
  ['INSERT INTO project_roots VALUES (?, ?, ?, ?)', ['proj-missing', path.join(fixtureWs, 'not-exist'), 0, 1]],
  ['INSERT INTO tasks (workspace_key, workspace_path, workspace_identity, task_id, title, task_status, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)', ['/ws/mm', '/ws/mm', '', 'sess-mm', 'MiniMax 测试会话', 'completed', 'proj-mm']],
  ['INSERT INTO tasks (workspace_key, workspace_path, workspace_identity, task_id, title, task_status, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)', ['/ws/glm', '/ws/glm', '', 'sess-glm', 'GLM 测试会话', 'completed', 'proj-mm']],
  // 回答正文里被引用的会话（编号长得像真实生成的）
  ['INSERT INTO tasks (workspace_key, workspace_path, workspace_identity, task_id, title, task_status, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)', ['/ws/mm', '/ws/mm', '', 'sess_11111111-2222-3333-4444-555555555555', '被引用的会话甲', 'completed', 'proj-mm']],
  // 没有手动标题的会话：退回用命令行里生成的标题
  ['INSERT INTO tasks (workspace_key, workspace_path, workspace_identity, task_id, title, cli_title, task_status, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['/ws/side', '/ws/side', 'identity-1', 'sess-side', '', '侧边对话', 'running', 'proj-mm']],
]);
// provider 和 model 默认都一样；要模拟会话中途换过模型时再传 model
const usageRow = (id, session, source, status, completedAt, dur, ttft, out, model = 'test-model') => [
  'INSERT INTO model_usage (id, session_id, turn_id, query_source, status, completed_at, duration_ms, time_to_first_token_ms, output_tokens, provider_id, model_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  [id, session, `${id}-turn`, source, status, completedAt, dur, ttft, out, 'test-provider', model],
];
// 弹窗开着时再往会话库里补一次请求，模拟新请求完成
const addUsage = (row) => {
  const db = new DatabaseSync(path.join(DATA_ROOT, 'cli/db/db.sqlite'));
  db.prepare(row[0]).run(...row[1]);
  db.close();
};
mkDb('cli/db/db.sqlite', [
  `CREATE TABLE model_usage (id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, query_source TEXT, status TEXT, completed_at INTEGER,
     duration_ms INTEGER, time_to_first_token_ms INTEGER, output_tokens INTEGER, provider_id TEXT, model_id TEXT)`,
  'CREATE INDEX model_usage_session_turn_idx on model_usage(session_id, turn_id)',
], [
  // sess-mm 最近 5 次测得出速度的请求：输出合计 3000 tokens，净生成合计 42 秒，平均 71.4
  usageRow('m1', 'sess-mm', 'main_turn', 'completed', now - 1000, 15000, 2000, 1000), // 76.9
  usageRow('m2', 'sess-mm', 'main_turn', 'completed', now - 2000, 9000, 1000, 400), // 50.0
  usageRow('m3', 'sess-mm', 'main_turn', 'completed', now - 3000, 10000, 2000, 600), // 75.0
  usageRow('m4', 'sess-mm', 'main_turn', 'completed', now - 4000, 4000, 1000, 200), // 66.7
  usageRow('m5', 'sess-mm', 'main_turn', 'completed', now - 5000, 12000, 2000, 800), // 80.0
  // 这几条不该进窗口：取消的、子代理的；没有输出的进了窗口但测不出速度
  usageRow('m6', 'sess-mm', 'main_turn', 'cancelled', now - 500, 1000, 10, 99999),
  usageRow('m7', 'sess-mm', 'subagent', 'completed', now - 500, 1000, 10, 5000),
  usageRow('m8', 'sess-mm', 'main_turn', 'completed', now - 500, 1000, 10, 0),
  usageRow('g1', 'sess-glm', 'main_turn', 'completed', now - 1000, 5000, 1000, 200), // 50.0
  // 最近一次请求没有首 token 时间、输出又很少：测不出速度，不计入；最近 10 分钟再没有别的请求，
  // 就往前找更早那次测得出的请求单独显示（输出 360 tokens，净生成 6 秒）
  usageRow('s1', 'sess-side', 'main_turn', 'completed', now - 1000, 6000, null, 300),
  usageRow('s2', 'sess-side', 'main_turn', 'completed', now - 20 * 60 * 1000, 8000, 2000, 360), // 60.0
  // 全是只有工具调用的短请求：测不出速度
  usageRow('f1', 'sess-flat', 'main_turn', 'completed', now - 1000, 9000, null, 40),
  // 中途换过模型：只算最近一次请求那个模型的
  usageRow('x1', 'sess-mixed', 'main_turn', 'completed', now - 1000, 10000, 2000, 1000, 'model-a'),
  usageRow('x2', 'sess-mixed', 'main_turn', 'completed', now - 2000, 10000, 2000, 1000, 'model-a'),
  usageRow('x3', 'sess-mixed', 'main_turn', 'completed', now - 3000, 10000, 1000, 100, 'model-b'),
  usageRow('x4', 'sess-mixed', 'main_turn', 'completed', now - 4000, 10000, 1000, 100, 'model-b'),
]);
// 回归中改会话索引用的一直开着的连接：真实应用在回合开始、结束、换模型时写索引，这里由回归替它写。
// 后台服务每次查询都另开只读连接，读到的都是已经提交的内容
const idxDb = new DatabaseSync(path.join(DATA_ROOT, 'v2/tasks-index.sqlite'));
const setTask = (id, { status, model = null, workspacePath = '/ws/mm', title, lastError = null, archived = 0, hostId = 'local', at = vnow() }) => {
  idxDb.prepare(`INSERT INTO tasks (workspace_key, workspace_path, workspace_identity, task_id, title, task_status, model, host_id, archived, updated_at, meta_json)
                  VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(workspace_key, workspace_path, task_id) DO UPDATE SET
                    task_status = excluded.task_status, model = excluded.model, host_id = excluded.host_id,
                    archived = excluded.archived, updated_at = excluded.updated_at, meta_json = excluded.meta_json`)
    .run(workspacePath, workspacePath, id, title ?? id, status, model, hostId, archived, at, JSON.stringify({ status, model, lastError }));
};
// 应用记下的一趟「因额度用完停下」的出错：归类 rate_limited、状态 429，详情里带那一次请求的编号
const quotaError = (code = '1308', reason = 'rate_limited') => ({
  code,
  message: `[${code}][已达到 5 小时的使用上限。]`,
  detail: `Turn execution failed\nprovider=account:bigmodel-individual-coding-plan provider_code=${code} model=GLM-5.4 request=${randomUUID()} reason=${reason} status=429 retryable=false`,
  attribution: { source: 'provider', reason, errorPhase: 'stream', exceptionKind: 'provider_business', providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4', statusCode: 429, providerErrorCode: code },
});

// 启动器的环境：数据目录、注入白名单、MiniMax 的接口域名/凭证文件/签到脚本全部指向假的
const launcherEnv = {
  ...process.env,
  ZCPERSONAL_DATA_ROOT: DATA_ROOT,
  ZCPERSONAL_INJECT_ROOT: path.join(APP, 'test-fixtures'),
  ZCPERSONAL_MINIMAX_HOST_PLATFORM: FAKE_BASE,
  ZCPERSONAL_MINIMAX_HOST_AGENT: FAKE_BASE,
  ZCPERSONAL_MINIMAX_TOKEN_FILE: FAKE_TOKEN_FILE,
  ZCPERSONAL_MINIMAX_SCRIPT: FAKE_SCRIPT,
  ZCPERSONAL_OPEN_CMD: FAKE_OPEN,
  // 重置台账默认记 3 分钟；回归里缩到 4 秒，才好在几秒内验证「台账期内只继续、过了才能再重置」
  ZCPERSONAL_RESET_COOLDOWN_MS: '4000',
  // 接续登记默认 90 秒没续期才作废；回归里缩到 3 秒，才好在几秒内验证「窗口没续期，别的窗口接手」
  ZCPERSONAL_CONTINUE_LEASE_MS: '3000',
  // 让后台服务多出一个只有测试才有的接口，用来把它的时间往前拨（见 src/host/clock.mjs）
  ZCPERSONAL_TEST_CLOCK: '1',
};
const stateFile = path.join(DATA_ROOT, 'zcode-personal.state.json');
const readState = () => {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; }
};
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

let chromium = null;
let launcher = null;
let conn = null;
let daemonPid = 0;
let launcherLog = '';
let PORT = 0;

async function cleanup() {
  // 先停后台启动器，再关浏览器，最后删临时目录；任何一步失败都继续往下清
  const pid = daemonPid || readState()?.pid;
  if (pid && alive(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
    for (let i = 0; i < 20 && alive(pid); i++) await realSleep(250);
  }
  try { launcher?.kill(); } catch { /* ignore */ }
  if (PORT) {
    try {
      const c = new CdpConnection(await fetchBrowserWsUrl(PORT));
      await c.connect();
      // Browser.close 之后浏览器直接断开，可能等不到回包：限时等，别让收尾卡住
      await Promise.race([c.send('Browser.close'), realSleep(5000)]);
    } catch { /* 已退出 */ }
  }
  await realSleep(1200);
  // 无头浏览器是 snap 版 Chromium，系统策略不允许本进程给它发结束信号，只能靠上面的调试接口。
  // 没退干净就提示一条在终端里执行的命令，不能悄悄留下占内存的进程。
  const left = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).some((d) => {
    try { return fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').includes(`--user-data-dir=${PROFILE}`) && !fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').includes('--type='); } catch { return false; }
  });
  if (left) console.log(`注意：测试用的无头浏览器没有退出，请在终端执行：pkill -f -- '--headless=new.*--user-data-dir=${PROFILE}'`);
  try { fakeSrv.close(); } catch { /* ignore */ }
  try { fakeSrv2.close(); } catch { /* ignore */ }
  fs.rmSync(WORK, { recursive: true, force: true });
}

const main = async () => {
  // —— 1. 起无头 Chromium（端口 0 = 系统分配，杜绝冲突） ——
  chromium = spawn('/snap/bin/chromium', [
    '--headless=new', '--remote-debugging-port=0',
    `--user-data-dir=${PROFILE}`, '--no-first-run', '--hide-scrollbars',
    '--window-size=1280,800',
    `file://${APP}/test-fixtures/composer-mock.html`,
  ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  chromium.unref();
  chromium.stderr.on('data', (d) => {
    const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(String(d));
    if (m) PORT = Number(m[1]);
  });
  let cdpUp = false;
  for (let i = 0; i < 25 && PORT === 0; i++) await sleep(400);
  for (let i = 0; i < 25 && !cdpUp; i++) {
    try { cdpUp = (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok; } catch { /* 未就绪 */ }
    if (!cdpUp) await sleep(500);
  }
  check('无头 Chromium 启动', cdpUp);
  if (!cdpUp) throw new Error('Chromium 未启动');

  // —— 1.5 连页面，在页面的其他脚本之前装上可控时钟（test-fixtures/fake-clock.js）——
  // 回归的大部分时间原来花在真的等：等台账期过去、等登记作废、等重试的时刻到、等每 10 秒一次的查看。
  // 装上可控时钟后，这些等待改成把页面和后台服务的时间一起往前拨，到点的计时器照常按先后顺序触发，只是一瞬间完成。
  // 做法和 Playwright 的 page.clock、Cypress 的 cy.clock 相同。时钟必须赶在启动器注入之前装好，所以连页面这一步排在启动器前面
  const FAKE_CLOCK = fs.readFileSync(path.join(APP, 'test-fixtures/fake-clock.js'), 'utf8');
  for (let i = 0; i < 20 && !conn; i++) {
    try {
      const ts = await listPageTargets(PORT);
      const t = ts.find((x) => x.url.startsWith('file:'));
      if (!t) { await sleep(500); continue; }
      conn = new CdpConnection(t.webSocketDebuggerUrl);
      await conn.connect(5000);
    } catch { await sleep(500); }
  }
  check('调试连接建立', Boolean(conn));
  if (!conn) throw new Error('调试连接未建立');

  const evalOn = async (expr) => {
    const r = await conn.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r?.exceptionDetails) throw new Error('页面异常: ' + (r.exceptionDetails.exception?.description || '').slice(0, 140));
    return r?.result?.value;
  };
  await conn.send('Page.enable');
  // 之后每个新文档一开始就先有时钟：页面自己的脚本、注入的脚本都排在它后面
  await conn.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_CLOCK });
  await conn.send('Runtime.evaluate', { expression: FAKE_CLOCK }); // 现在这个文档也装上
  check('页面里装上了可控时钟', (await evalOn('typeof window.__zcperClock?.setJump')) === 'function' && (await evalOn('Date.now() === window.__zcperClock.now()')) === true);
  // 拨时间。先拨后台服务，再拨页面：页面里到点的计时器触发后要去调后台服务，那时后台的时间已经走到了。
  // 两边记的都是「一共拨了多少」，页面重新加载、后台服务重新启动之后时钟从零开始，下一次拨动会把总量补上。
  // 回归里有几处等待是同时在跑的（比如 Promise.all 里两个 settleTurn），拨动排成队一个一个来
  let clockQueue = Promise.resolve();
  const advance = (ms) => {
    clockJump += Math.max(0, Number(ms) || 0);
    const target = clockJump;
    const debug = process.env.ZCPER_CLOCK_DEBUG ? new Error().stack.split('\n').slice(2, 7).map((s) => (s.match(/test-popup\.mjs:(\d+)/) || ['', '?'])[1]).join('<') : '';
    const run = clockQueue.then(async () => {
      const body = JSON.stringify(JSON.stringify({ jumpMs: target }));
      const t0 = Date.now();
      if (debug) process.stderr.write(`开始拨动 ${ms} 毫秒 <- ${debug}\n`);
      // 页面正在刷新时（重新加载构建的那几步）这一下会落空：等它刷新完再拨。总量不变，新页面会从会话存储里读回已经拨了多少
      for (let attempt = 0; ; attempt += 1) {
        try {
          await evalOn(`(async () => { const b = window.__ZCODE_PERSONAL__; if (b) { try { await fetch(b.helperUrl + '/__test/clock', { method: 'POST', headers: { 'x-zcper-token': b.token, 'content-type': 'application/json' }, body: ${body} }); } catch { /* 后台服务没在运行：有的场景故意停掉它 */ } } return window.__zcperClock.setJump(${target}); })()`);
          break;
        } catch (err) {
          if (attempt >= 100 || !/navigated or closed|context was destroyed|Cannot find (default execution )?context/i.test(String(err?.message || err))) throw err;
          await realSleep(100);
        }
      }
      const took = Date.now() - t0;
      if (debug) process.stderr.write(`拨动 ${ms} 毫秒：用了 ${took} 毫秒 <- ${debug}\n`);
      else if (took > 3000) console.log(`注意：这次拨动 ${ms} 毫秒用了 ${took} 毫秒，到点的计时器多，或者有请求等得久 <- ${debug}`);
    });
    clockQueue = run.catch(() => {});
    return run;
  };

  // —— 2. 起启动器：用 script 分配一个伪终端，模拟「从终端启动」——启动器应转后台运行 ——
  const launcherArgs = (extra = []) => [CLI, '--cdp-port', String(PORT), '--helper-port', String(HELPER), ...extra];
  const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  // 在伪终端里跑一次启动器命令并收集输出：真实使用时这些命令都是从终端敲的
  const runInTty = (extra = []) => new Promise((resolve) => {
    const c = [process.execPath, ...launcherArgs(extra)].map(quote).join(' ');
    const p = spawn('script', ['-qec', c, '/dev/null'], { stdio: ['ignore', 'pipe', 'pipe'], env: launcherEnv });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const killer = setTimeout(() => p.kill('SIGKILL'), 60000);
    p.on('close', (code) => { clearTimeout(killer); resolve({ code, out: out.replace(/\r/g, '') }); });
  });
  const cmd = [process.execPath, ...launcherArgs(['-v'])].map(quote).join(' ');
  launcher = spawn('script', ['-qec', cmd, '/dev/null'], { stdio: ['ignore', 'pipe', 'pipe'], env: launcherEnv });
  launcher.stdout.on('data', (d) => { launcherLog += d; });
  launcher.stderr.on('data', (d) => { launcherLog += d; });

  let st = null;
  const readyOk = await (async () => {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      st = readState();
      if (st && (st.status === 'ready' || st.status === 'error')) return st.status === 'ready';
      await sleep(300);
    }
    return false;
  })();
  daemonPid = st?.pid || 0;
  const launcherExit = await new Promise((r) => {
    if (launcher.exitCode !== null) return r(launcher.exitCode);
    launcher.once('exit', r);
    setTimeout(() => r(null), 10000);
  });
  check('从终端启动时启动器转后台运行', readyOk, st?.status === 'error' ? st.error : `后台进程 ${daemonPid}`);
  if (!readyOk) throw new Error(`启动器未就绪: ${launcherLog.slice(-400)}`);
  check('终端里的那个进程在就绪后退出', launcherExit === 0, `退出码 ${launcherExit}`);

  // —— 3. 从这里起等待都是拨时间 ——
  // main 里的 sleep(N) 的意思是「过 N 毫秒」，一瞬间完成。真要等真实时间的地方（等进程退出、等文件写好）用 realSleep
  sleep = (ms) => advance(ms);
  // 轮询到条件成立。条件不成立时先把时间往前拨（每次最多 300 毫秒，总共不超过 ms）：靠时间推进才会成立的条件
  // 很快就等到；拨完还没成立，就按真实时间接着查到上限，等的是进程、文件这类不归时钟管的东西
  const waitFor = async (ms, fn) => {
    const end = Date.now() + ms;
    let budget = ms;
    while (Date.now() < end) {
      // 拨动和查询都包在 try 里：页面正在刷新的那一下两者都会落空，等下一轮
      try {
        if (await fn()) return true;
        if (budget > 0) { const step = Math.min(300, budget); budget -= step; await advance(step); } else await realSleep(50);
      } catch { /* 轮询中，或者页面正在刷新 */ }
    }
    return false;
  };
  const SEC = '[data-zcper-ctxpop]';
  // 对比度：元素字色与它实际压着的底色（沿祖先把半透明底色逐层合成）的比值。
  // 2026-12-25 个人面板的按钮在真机深色主题下白底浅字：样式引用的颜色变量名应用里没有，落到了只适合
  // 浅色主题的兜底色；模拟页面当时按自起的名字提供了取值，回归里看不出来。现在模拟页面的变量照真机抄录，
  // 这里量到的比值与真机一致。颜色经画布解析，oklch 一类写法也认
  const CONTRAST_FN = `(el) => {
    const cv = document.createElement('canvas'); cv.width = cv.height = 1;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const rgba = (css) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = '#000'; ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); const d = ctx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
    const over = (top, base) => { const a = top[3]; return [top[0] * a + base[0] * (1 - a), top[1] * a + base[1] * (1 - a), top[2] * a + base[2] * (1 - a)]; };
    const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const bgOf = (node) => { const layers = []; for (let e = node; e && e.nodeType === 1; e = e.parentElement) { const c = rgba(getComputedStyle(e).backgroundColor); if (c[3] > 0) { layers.push(c); if (c[3] >= 1) break; } } let base = [255, 255, 255]; for (const c of layers.reverse()) base = over(c, base); return base; };
    const bg = bgOf(el); const fg = over(rgba(getComputedStyle(el).color), bg);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  }`;
  // rootSel 里所有 itemSel 元素中，比值低于 min 的（文字与图形界面元素的最低要求是 3）
  const lowContrast = (rootSel, itemSel, min = 3) => evalOn(`(() => { const measure = ${CONTRAST_FN}; const root = document.querySelector(${JSON.stringify(rootSel)}); if (!root) return null; const out = []; for (const el of root.querySelectorAll(${JSON.stringify(itemSel)})) { if (el.disabled || !el.getClientRects().length) continue; const ratio = measure(el); if (ratio < ${min}) out.push({ t: el.textContent.trim().slice(0, 14), cls: String(el.className), ratio: Math.round(ratio * 100) / 100 }); } return out; })()`);
  // 给元素临时加上某个状态类，量它的对比度，再摘掉：执行中这类状态在流程里停不住
  const contrastWithClass = (sel, cls) => evalOn(`(() => { const measure = ${CONTRAST_FN}; const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.classList.add(${JSON.stringify(cls)}); const ratio = measure(el); el.classList.remove(${JSON.stringify(cls)}); return Math.round(ratio * 100) / 100; })()`);
  const sectionInfo = () => evalOn(`(() => { const s = document.querySelector('${SEC}'); if (!s) return null; return {
    vals: [...s.querySelectorAll('.val')].map((v) => v.textContent),
    btns: [...s.querySelectorAll('.zcper-act-btn')].map((b) => ({ t: b.textContent, primary: b.classList.contains('primary'), confirm: b.classList.contains('confirm') })),
    // 重置入口是标题行里的徽标（官方面板放「获得N次重置额度」徽标的位置）
    badges: [...s.querySelectorAll('.zcper-ctxpop-badge')].map((b) => ({ t: b.textContent, confirm: b.classList.contains('confirm'), expiring: b.classList.contains('expiring'), inHead: Boolean(b.closest('.zcper-ctxpop-head')), afterTitle: b.previousElementSibling?.textContent === '剩余额度' })),
    // 每个操作行里的文字节点数：结果顶替说明文字时应该只有 1 个，折到第二行就会变成 2 个
    rowTextCount: [...s.querySelectorAll('.zcper-ctxpop-checkin')].map((r) => r.querySelectorAll('.zcper-ctxpop-label, .zcper-act-result').length),
    notes: [...s.querySelectorAll('.zcper-ctxpop-checkin .zcper-ctxpop-hint, .zcper-ctxpop-checkin .zcper-act-result')].map((n) => n.textContent),
    text: s.textContent,
  }; })()`);
  const clickSectionButton = (text) => evalOn(`(() => { const b = [...document.querySelectorAll('${SEC} .zcper-act-btn, ${SEC} .zcper-ctxpop-badge')].find((x) => x.textContent === ${JSON.stringify(text)}); if (!b) return false; b.click(); return true; })()`);
  // 文字以前缀匹配的点击（确认文案里带到期时间，随时段变化）
  const clickSectionButtonLike = (prefix) => evalOn(`(() => { const b = [...document.querySelectorAll('${SEC} .zcper-act-btn, ${SEC} .zcper-ctxpop-badge')].find((x) => x.textContent.startsWith(${JSON.stringify(prefix)})); if (!b) return false; b.click(); return true; })()`);
  const openRing = async (id, expectText) => {
    await evalOn(`document.getElementById(${JSON.stringify(id)}).click()`);
    return waitFor(8000, async () => ((await sectionInfo())?.text || '').includes(expectText));
  };

  const injected = await waitFor(15000, () => evalOn('Boolean(window.__zcperInjected)'));
  check('注入完成', injected);
  if (!injected) throw new Error('注入未完成');

  // —— 3b. 回答里的会话编号显示成任务名链接 ——
  const KNOWN_ID = 'sess_11111111-2222-3333-4444-555555555555';
  const UNKNOWN_ID = 'sess_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const STREAM_ID = 'sess_bbbbbbbb-1111-2222-3333-444444444444';
  const linksInfo = () => evalOn(`(() => { const all = [...document.querySelectorAll('[data-zcper-session-link]')]; const of = (id) => all.filter((x) => x.getAttribute('data-zcper-session-link') === id); return {
    known: of(${JSON.stringify(KNOWN_ID)}).map((x) => ({ t: x.textContent, title: x.title })),
    unknown: of(${JSON.stringify(UNKNOWN_ID)}).map((x) => ({ t: x.textContent, title: x.title })),
    stream: of(${JSON.stringify(STREAM_ID)}).length,
    paragraph: document.getElementById('conv-p1').textContent,
    code: document.querySelector('#conv-mock code')?.textContent || '',
    codeIntact: Boolean(document.querySelector('#conv-mock code')) && !document.querySelector('#conv-mock code [data-zcper-session-link]'),
  }; })()`);
  const linkOk = await waitFor(8000, async () => { const x = await linksInfo(); return x.known.length === 2 && x.known.every((k) => k.t === '被引用的会话甲'); });
  const li = await linksInfo();
  check('回答里的会话编号换成任务名链接，悬停看原编号，前后文字不变', linkOk && li.known.every((x) => x.title === KNOWN_ID) && li.paragraph === `参见 被引用的会话甲 和 ${UNKNOWN_ID} 两个会话，被引用的会话甲 出现了两次。`, JSON.stringify(li));
  check('查不到任务名的会话编号照旧显示原编号、仍是链接；代码里的不动', li.unknown.length === 1 && li.unknown[0].t === UNKNOWN_ID && li.unknown[0].title === UNKNOWN_ID && li.code === KNOWN_ID && li.codeIntact, JSON.stringify(li));
  check('正在输出的回合先不处理', li.stream === 0, `正在输出的回合里出现了 ${li.stream} 个链接`);
  await evalOn(`(() => { document.querySelector('#conv-stream [data-testid="chat-loading"]').remove(); return true; })()`);
  check('回合输出结束后补处理其中的会话编号', await waitFor(6000, async () => (await linksInfo()).stream === 1));
  await evalOn(`(() => { window.__taskRowClicked = ''; document.querySelector('[data-zcper-session-link="${KNOWN_ID}"]').click(); return true; })()`);
  const clickOk = await waitFor(5000, () => evalOn(`window.__taskRowClicked === '/ws/mm:${KNOWN_ID}'`));
  const sectionOpen = await evalOn(`document.querySelector('section[data-project-id="proj-mm"]').getAttribute('data-state') === 'open'`);
  check('点击链接时先展开折叠的项目分区，再点那一行会话', clickOk && sectionOpen, JSON.stringify({ clicked: await evalOn('window.__taskRowClicked'), sectionOpen }));
  await evalOn(`(() => { document.querySelector('[data-zcper-session-link="${UNKNOWN_ID}"]').click(); return true; })()`);
  check('点了侧边栏里没有的会话编号时给出提示', await waitFor(5000, () => evalOn(`[...document.querySelectorAll('.zcper-toast')].some((t) => t.textContent.includes('没有找到这个会话'))`)));

  // —— 3c. 项目菜单增强：右键菜单和「…」下拉菜单里加「打开文件夹」「复制路径」 ——
  const MM_DIR = path.join(fixtureWs, 'mm');
  const EXTRA_DIR = path.join(fixtureWs, 'extra');
  const menuInfo = () => evalOn(`(() => { const m = document.querySelector('#sidebar-projects [role="menu"]'); if (!m) return null; return { section: m.closest('section[data-project-id]')?.getAttribute('data-project-id'),
    items: [...m.querySelectorAll('[role="menuitem"]')].map((x) => x.textContent.trim()),
    ours: [...m.querySelectorAll('[data-zcper-project-item]')].map((x) => ({ k: x.getAttribute('data-zcper-project-item'), tab: x.getAttribute('tabindex'), title: x.title, icon: x.querySelector('svg path')?.getAttribute('d')?.slice(0, 8) })),
    testidOnOurs: m.querySelectorAll('[data-zcper-project-item][data-testid]').length }; })()`);
  const openCtx = (projectId) => evalOn(`(() => { const row = document.querySelector('section[data-project-id="${projectId}"] [data-testid="virtual-project-row"]'); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 120 })); return true; })()`);
  await openCtx('proj-mm');
  const menuOk = await waitFor(5000, async () => ((await menuInfo())?.ours || []).length === 2);
  const mi = (await menuInfo()) || { items: [], ours: [] };
  const editAt = mi.items.indexOf('编辑项目');
  check('项目右键菜单里，「打开文件夹」「复制路径」紧跟在官方的「编辑项目」后面', menuOk && mi.section === 'proj-mm' && editAt >= 0 && mi.items[editAt + 1] === '打开文件夹' && mi.items[editAt + 2] === '复制路径' && mi.items.includes('新建任务') && mi.items.includes('置顶'), JSON.stringify(mi));
  check('克隆出来的菜单项不带官方的 testid 和键盘导航标记，图标各是各的', mi.ours.length === 2 && mi.ours.every((x) => x.tab === null) && mi.testidOnOurs === 0 && mi.ours[0].icon !== mi.ours[1].icon, JSON.stringify(mi.ours));
  const tipOk = await waitFor(5000, async () => { const x = await menuInfo(); return Boolean(x) && x.ours.length === 2 && x.ours.every((o) => o.title); });
  const miTip = (await menuInfo()) || { ours: [] };
  check('悬停提示里写明要打开的目录和要复制的路径（项目有多个目录时都列出）', tipOk && miTip.ours[0].title.includes(MM_DIR) && miTip.ours[1].title.includes(MM_DIR) && miTip.ours[1].title.includes(EXTRA_DIR), JSON.stringify(miTip.ours.map((x) => x.title)));
  await evalOn(`(() => { const m = document.querySelector('#sidebar-projects [role="menu"]'); m.querySelector('[data-testid="virtual-project-edit"]').textContent = '编辑项目'; return true; })()`); // 官方重画自己那一项
  await sleep(500);
  check('官方重画自己的菜单项后不会重复添加', ((await menuInfo())?.ours || []).length === 2);
  await evalOn(`(() => { document.querySelector('[data-zcper-project-item="open"]').click(); return true; })()`);
  const openedOk = await waitFor(5000, () => fs.existsSync(OPENED_LOG) && fs.readFileSync(OPENED_LOG, 'utf8').trim() === MM_DIR);
  const menuClosed = !(await evalOn(`Boolean(document.querySelector('#sidebar-projects [role="menu"]'))`));
  check('点「打开文件夹」：打开的是项目的主目录，菜单随之关闭', openedOk && menuClosed, fs.existsSync(OPENED_LOG) ? fs.readFileSync(OPENED_LOG, 'utf8').trim() : '假的打开命令没有收到调用');
  await conn.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await evalOn(`(() => { document.querySelector('section[data-project-id="proj-mm"] [data-testid="virtual-project-menu"]').click(); return true; })()`);
  const menu2Ok = await waitFor(5000, async () => ((await menuInfo())?.ours || []).length === 2);
  await evalOn(`(() => { document.querySelector('[data-zcper-project-item="copy"]').click(); return true; })()`);
  const clipOk = await waitFor(5000, () => evalOn(`navigator.clipboard.readText().then((t) => t === ${JSON.stringify(`${MM_DIR}\n${EXTRA_DIR}`)}, () => false)`));
  check('「…」下拉菜单里也加这两项；点「复制路径」把项目的各个目录写进剪贴板', menu2Ok && clipOk);
  await evalOn(`(() => { window.__mockCloseProjectMenu(); return true; })()`);
  await openCtx('proj-remote');
  await sleep(800);
  const remoteInfo = await menuInfo();
  check('远程主机上的项目不加这两项（目录不在本机）', remoteInfo?.section === 'proj-remote' && remoteInfo.ours.length === 0, JSON.stringify(remoteInfo));
  await evalOn(`(() => { window.__mockCloseProjectMenu(); return true; })()`);
  // 后台接口本身
  const hostCall = (p, body) => evalOn(`(async () => { const b = window.__ZCODE_PERSONAL__; const r = await fetch(b.helperUrl + ${JSON.stringify(p)}, { method: ${body ? "'POST'" : "'GET'"}, headers: { 'x-zcper-token': b.token, 'content-type': 'application/json' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }); return JSON.stringify(await r.json()); })()`);
  check('按项目编号查目录：主目录排最前', (await hostCall('/zcode/project-roots?projectId=proj-mm')) === JSON.stringify({ roots: [{ path: MM_DIR, primary: true }, { path: EXTRA_DIR, primary: false }] }));
  const noRoots = [];
  for (const id of ['proj-remote', 'proj-gone', '..', '']) noRoots.push(await hostCall(`/zcode/project-roots?projectId=${encodeURIComponent(id)}`));
  check('远程项目、已删除的项目、非法编号都查不到目录', noRoots.every((x) => x === JSON.stringify({ roots: [] })), JSON.stringify(noRoots));
  const openRemote = JSON.parse(await hostCall('/action/open-project-folder', { projectId: 'proj-remote' }));
  const openMissing = JSON.parse(await hostCall('/action/open-project-folder', { projectId: 'proj-missing' }));
  check('打开文件夹只认本机项目，目录不存在时明确报错，不执行打开命令', openRemote.ok === false && openMissing.ok === false && fs.readFileSync(OPENED_LOG, 'utf8').trim() === MM_DIR, JSON.stringify({ openRemote, openMissing }));

  // —— 3d. 获取供应商模型：添加模型的对话框里一键拉取模型列表，选一个填进模型 ID ——
  const PM_BTN = '[data-model-identity-row] [data-zcper-provider-models]';
  const pmState = () => evalOn(`(() => { const b = document.querySelector('${PM_BTN}'); const l = document.querySelector('[data-zcper-provider-models-list]'); return {
    btn: b ? { text: b.textContent, disabled: b.disabled, inRow: Boolean(b.closest('[data-model-identity-row]')), title: b.title } : null,
    dialog: Boolean(document.querySelector('[role="dialog"] [data-model-identity-row]')),
    list: l ? [...l.querySelectorAll('.zcper-pm-item')].map((x) => ({ id: x.querySelector('.id').textContent, nm: x.querySelector('.nm').textContent, tag: x.querySelector('.tag')?.textContent || '' })) : null,
    search: l?.querySelector('.zcper-pm-search')?.getAttribute('placeholder') || '',
    inputValue: document.getElementById('model-id-input')?.value ?? null,
    draftChanges: window.__draftChanges || null,
    blurred: window.__modelIdBlurred || 0,
  }; })()`);
  const setConn = (baseUrl, key, formatText) => evalOn(`(() => {
    document.querySelector('[data-testid="model-provider-base-url-input"]').value = ${JSON.stringify(baseUrl)};
    const k = document.querySelector('[data-testid="model-provider-api-key-input"]');
    if (k) { k.value = ${JSON.stringify(key)}; k.dispatchEvent(new Event('input', { bubbles: true })); }
    document.querySelector('[data-testid="model-provider-api-format-trigger"]').textContent = ${JSON.stringify(formatText)};
    return true; })()`);
  await setConn(`${FAKE_BASE}/openai/v1`, 'sk-test-secret', 'OpenAI Chat Completions (/chat/completions)');
  await evalOn(`document.getElementById('add-model-btn').click()`);
  const pmOk = await waitFor(5000, async () => { const s = await pmState(); return Boolean(s.btn) && s.btn.inRow && !s.btn.disabled; });
  let pm = await pmState();
  check('添加模型的对话框里，模型 ID 那一行有「获取供应商模型」按钮', pmOk && pm.dialog && pm.btn.text === '获取供应商模型', JSON.stringify(pm));
  // 位置：按钮、输入框、列表、对话框各自的矩形（取整）。应用的对话框容器靠位移居中又裁掉溢出的内容，
  // 挂在里面的固定定位元素相对的是对话框而不是窗口——列表曾因此整体偏下去一截并被裁掉（2026-12-25 用户指出）
  const pmGeo = () => evalOn(`(() => {
    const R = (e) => { const r = e.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), h: Math.round(r.height) }; };
    const b = document.querySelector('${PM_BTN}'); const i = document.getElementById('model-id-input'); const l = document.querySelector('[data-zcper-provider-models-list]'); const d = document.getElementById('model-dialog');
    const scroller = d?.querySelector('[data-model-settings-scroll]');
    return { btn: b && R(b), input: i && R(i), list: l && R(l), dialog: d && R(d), listPosition: l && getComputedStyle(l).position, listMaxH: l && l.style.maxHeight, scrollTop: scroller?.scrollTop ?? null };
  })()`);
  let geo = await pmGeo();
  check('按钮在模型 ID 输入框的右边，与输入框等高（应用的这一行是纵向排列的，此前按钮落在输入框下方并被拉满宽度）', Boolean(geo.btn) && geo.btn.l >= geo.input.r && Math.abs(geo.btn.t - geo.input.t) <= 1 && Math.abs(geo.btn.b - geo.input.b) <= 1 && geo.btn.h >= 32 && geo.btn.h < geo.input.h * 3, JSON.stringify(geo));
  await setConn(`${FAKE_BASE}/openai/v1`, '', 'OpenAI Chat Completions (/chat/completions)');
  check('密钥没填时按钮不可点，悬停说明提示先填好', await waitFor(4000, async () => (await pmState())?.btn?.disabled === true) && /先填好/.test((await pmState()).btn.title));
  await setConn(`${FAKE_BASE}/openai/v1`, 'sk-test-secret', 'OpenAI Chat Completions (/chat/completions)');
  await evalOn(`(() => { document.querySelector('[data-testid="model-provider-api-key-input"]').remove(); return true; })()`);
  check('账号登录类的供应商没有密钥输入框：不显示按钮', await waitFor(4000, async () => (await pmState())?.btn === null));
  await evalOn(`(() => { const k = document.createElement('input'); k.type = 'password'; k.setAttribute('data-testid', 'model-provider-api-key-input'); k.value = 'sk-test-secret'; document.getElementById('settings-mock').append(k); return true; })()`);
  check('密钥输入框回来后按钮重新出现', await waitFor(4000, async () => Boolean((await pmState())?.btn) && !(await pmState()).btn.disabled));
  const modelsBefore = fake.hits.models;
  await evalOn(`document.querySelector('${PM_BTN}').click()`);
  const listOk = await waitFor(8000, async () => Array.isArray((await pmState()).list));
  pm = await pmState();
  check('点按钮向供应商拉取模型列表：带搜索框，已添加的模型排在最后并标「已添加」', listOk && fake.hits.models === modelsBefore + 1 && pm.search.includes('共 3 个') && JSON.stringify(pm.list) === JSON.stringify([{ id: 'gpt-a', nm: '', tag: '' }, { id: 'gpt-z', nm: '', tag: '' }, { id: 'mini-a', nm: 'Mini A', tag: '已添加' }]), JSON.stringify(pm.list));
  geo = await pmGeo();
  check('列表贴在按钮正下方、左缘或右缘与按钮对齐（按钮靠近对话框右缘时右缘对齐），绝对定位在对话框里，整块落在对话框内不被裁掉', geo.list && geo.listPosition === 'absolute' && geo.list.t >= geo.btn.b && geo.list.t - geo.btn.b <= 6 && (Math.abs(geo.list.l - geo.btn.l) <= 1 || Math.abs(geo.list.r - geo.btn.r) <= 1) && geo.list.l >= geo.dialog.l && geo.list.r <= geo.dialog.r && geo.list.t >= geo.dialog.t && geo.list.b <= geo.dialog.b, JSON.stringify(geo));
  { // 对话框正文滚动时按钮跟着动，列表要跟着挪
    await evalOn(`(() => { const sc = document.querySelector('#model-dialog [data-model-settings-scroll]'); sc.scrollTop = 60; sc.dispatchEvent(new Event('scroll')); return true; })()`);
    await sleep(200);
    const after = await pmGeo();
    check('对话框正文滚动后，列表跟着按钮挪动，仍在按钮正下方', after.scrollTop >= 30 && Math.abs((after.list.t - after.btn.b) - (geo.list.t - geo.btn.b)) <= 2 && after.list.t < geo.list.t, JSON.stringify({ before: { list: geo.list, btn: geo.btn }, after: { list: after.list, btn: after.btn, scrollTop: after.scrollTop } }));
  }
  { // 对话框很矮时（窗口很矮），列表不能伸出对话框底边被裁掉
    await evalOn(`(() => { const d = document.getElementById('model-dialog'); d.style.maxHeight = '240px'; const sc = d.querySelector('[data-model-settings-scroll]'); sc.scrollTop = 1; sc.dispatchEvent(new Event('scroll')); return true; })()`);
    await sleep(200);
    const short = await pmGeo();
    check('对话框很矮时列表仍然整块在对话框内（放不下就摆到按钮上方）', short.list.t >= short.dialog.t && short.list.b <= short.dialog.b && (short.list.t >= short.btn.b || short.list.b <= short.btn.t), JSON.stringify({ dialog: short.dialog, btn: short.btn, list: short.list, maxH: short.listMaxH }));
    await evalOn(`(() => { const d = document.getElementById('model-dialog'); d.style.maxHeight = ''; const sc = d.querySelector('[data-model-settings-scroll]'); sc.scrollTop = 0; sc.dispatchEvent(new Event('scroll')); return true; })()`);
    await sleep(200);
  }
  await evalOn(`(() => { const s = document.querySelector('[data-zcper-provider-models-list] .zcper-pm-search'); s.value = 'gpt'; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  pm = await pmState();
  check('搜索框按模型名过滤', pm.list?.length === 2 && pm.list.every((x) => x.id.startsWith('gpt')), JSON.stringify(pm.list));
  await evalOn(`(() => { [...document.querySelectorAll('[data-zcper-provider-models-list] .zcper-pm-item')].find((x) => x.querySelector('.id').textContent === 'gpt-z').click(); return true; })()`);
  pm = await pmState();
  check('选中一项：经对话框自己的「改草稿」方法填进模型 ID，列表关掉，对话框留着', pm.inputValue === 'gpt-z' && JSON.stringify(pm.draftChanges) === JSON.stringify([{ idValue: 'gpt-z' }]) && pm.blurred === 1 && pm.list === null && pm.dialog, JSON.stringify(pm));
  await evalOn(`document.querySelector('${PM_BTN}').click()`);
  await waitFor(8000, async () => Array.isArray((await pmState()).list));
  await evalOn(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true; })()`);
  pm = await pmState();
  check('按 Esc 只关模型列表，不关对话框', pm.list === null && pm.dialog);
  // 接口格式是 Anthropic：地址规范到 /v1，带 Anthropic 的请求头，翻页取全
  await evalOn(`(() => { document.querySelector('[data-zcper-provider-models-list]')?.remove(); return true; })()`);
  await setConn(`${FAKE_BASE}/anthropic`, 'sk-test-secret', 'Anthropic Messages (/v1/messages)');
  await sleep(300);
  await evalOn(`document.querySelector('${PM_BTN}').click()`);
  const anthOk = await waitFor(8000, async () => { const s = await pmState(); return Array.isArray(s.list) && s.list.length === 2; });
  pm = await pmState();
  check('Anthropic 格式：地址补上 /v1、带 Anthropic 的请求头、分页取全', anthOk && pm.list.map((x) => x.id).join(',') === 'claude-1,claude-2' && fake.anthropicKeyHeader, JSON.stringify(pm.list));
  await evalOn(`(() => { window.__mockCloseModelDialog(); return true; })()`);
  check('对话框关掉后按钮与列表一并消失', await waitFor(4000, async () => (await pmState())?.btn === null && (await pmState())?.list === null));
  // 后台本身
  const pmHost = async (body) => JSON.parse(await hostCall('/action/provider-models', body));
  const google = await pmHost({ baseUrl: `${FAKE_BASE}/v1beta`, apiKey: 'sk-test-secret', apiFormat: 'google-generative-ai' });
  check('Google 格式：认 models 写法，编号去掉 models/ 前缀，显示名取 displayName', google.ok && JSON.stringify(google.models) === JSON.stringify([{ id: 'gemini-x', name: 'Gemini X' }]), JSON.stringify(google));
  const auto = await pmHost({ baseUrl: `${FAKE_BASE}/auto`, apiKey: 'sk-test-secret', apiFormat: 'auto' });
  check('接口格式读不准时两种写法都试', auto.ok && JSON.stringify(auto.models) === JSON.stringify([{ id: 'auto-model', name: '' }]), JSON.stringify(auto));
  const badKey = await pmHost({ baseUrl: `${FAKE_BASE}/openai/v1`, apiKey: 'sk-wrong-secret', apiFormat: 'openai-chat-completions' });
  check('密钥不对：报错里不出现密钥（换成 ***）', badKey.ok === false && String(badKey.error).includes('401') && String(badKey.error).includes('***') && !String(badKey.error).includes('sk-wrong-secret'), JSON.stringify(badKey));
  const redirect = await pmHost({ baseUrl: `${FAKE_BASE}/redirect/v1`, apiKey: 'sk-test-secret', apiFormat: 'openai-chat-completions' });
  check('接口跳转到别的域名时停下来，不把密钥带过去', redirect.ok === false && String(redirect.error).includes('别的域名') && fake.hits.stolen === 0, JSON.stringify({ redirect, stolen: fake.hits.stolen }));
  const missing = await pmHost({ baseUrl: `${FAKE_BASE}/notfound/v1`, apiKey: 'sk-test-secret', apiFormat: 'openai-chat-completions' });
  const badUrl = await pmHost({ baseUrl: 'ftp://example.invalid/v1', apiKey: 'sk-test-secret', apiFormat: 'openai-chat-completions' });
  check('地址不存在、地址不合法时给出明确的原因', missing.ok === false && String(missing.error).includes('模型列表接口不存在') && badUrl.ok === false && String(badUrl.error).includes('只支持 http'), JSON.stringify({ missing, badUrl }));

  // —— 3e. 提示词增强：输入框旁的按钮，用输入区当前选的模型把提问改写得更完整 ——
  const PE_BTN = '[data-zcper-prompt-enhance]';
  const peState = () => evalOn(`(() => { const btns = [...document.querySelectorAll('${PE_BTN}')];
    const of = (id) => btns.find((b) => b.closest('[data-testid="v4-composer"]')?.id === id);
    const info = (b) => { if (!b) return null; const n = b.nextElementSibling; return { disabled: b.disabled, icon: b.dataset.zcperIcon || '', title: b.title, variant: b.getAttribute('data-variant'), size: b.getAttribute('data-size'), testid: b.getAttribute('data-testid'), pressed: b.getAttribute('aria-pressed'), pointer: getComputedStyle(b).pointerEvents,
      before: n?.querySelector?.('[data-testid="v4-composer-voice-input"]') ? 'voice-pill' : n?.getAttribute('data-testid') || n?.tagName || '', svgCls: b.querySelector('svg')?.getAttribute('class') || '', paths: b.querySelectorAll('svg path').length, busy: b.classList.contains('zcper-pe-busy') }; };
    return { count: btns.length, main: info(of('composer-main')), side: info(of('composer-side')), glm: info(of('composer-glm')),
      mainText: window.__mockEditors.mm.text(), sideText: window.__mockEditors.side.text(), mainState: window.__mockEditors.mm.state(),
      calls: window.__fakeGen.calls, toasts: [...document.querySelectorAll('.zcper-toast')].map((t) => t.textContent) }; })()`);
  const setGen = (patch) => evalOn(`(() => { Object.assign(window.__fakeGen, ${JSON.stringify(patch)}); return true; })()`);
  const setDraft = (name, ...paras) => evalOn(`(() => { window.__mockEditors[${JSON.stringify(name)}].set(${paras.map((p) => JSON.stringify(p)).join(', ')}); return true; })()`);
  const clickPe = (id) => evalOn(`(() => { document.querySelector('#${id} ${PE_BTN}').click(); return true; })()`);
  const lastCall = (s) => s.calls.at(-1) || {};
  const originalOf = (call) => /-----\n([\s\S]*)\n-----/.exec(call?.messages?.[0]?.content || '')?.[1] ?? null;
  // 点一次按钮，等这次调用结束（调用数变多、按钮不再转圈）
  const enhanceAndWait = async (n) => waitFor(8000, async () => { const s = await peState(); return s.calls.length > n && s.main?.busy === false; });
  let n = 0; // 点按钮之前的调用数
  await evalOn(`(() => { window.__fakeGen.calls = []; window.__mockEditors.mm.set(['']); window.__mockEditors.side.set(['']); return true; })()`);
  const peInitOk = await waitFor(6000, async () => { const s = await peState(); return s.count === 2 && s.main && s.side; });
  let pe = await peState();
  check('两个输入区各有一个按钮：主栏的在语音按钮的容器左边，侧边对话没有语音按钮就落在发送按钮左边；隐藏着的输入区不加', peInitOk && pe.main.before === 'voice-pill' && pe.side.before === 'v4-composer-send' && pe.glm === null, JSON.stringify({ m: pe.main, s: pe.side, count: pe.count }));
  check('按钮外观照抄旁边的图标按钮：尺寸属性照抄、固定成灰色样式、不带官方的 testid 和按下状态，图标换成四角星', pe.main?.variant === 'ghost' && pe.main.size === 'icon-md' && pe.main.testid === null && pe.main.pressed === null && pe.main.icon === 'enhance' && pe.main.paths === 3 && /lucide-sparkles/.test(pe.main.svgCls) && !/lucide-mic/.test(pe.main.svgCls), JSON.stringify(pe.main));
  check('输入框是空的：按钮灰着但仍响应鼠标（悬停提示出得来），提示先写下要问的内容', pe.main?.disabled === true && pe.main.pointer === 'auto' && /先写下要问的内容/.test(pe.main.title), JSON.stringify(pe.main));
  await setDraft('mm', ['把登录修一下']);
  const peEnabled = await waitFor(4000, async () => (await peState()).main?.disabled === false);
  pe = await peState();
  check('输入框里有内容后按钮可点，悬停说明它的作用', peEnabled && pe.main.icon === 'enhance' && /把提问改写得更完整/.test(pe.main.title), JSON.stringify(pe.main));
  await clickPe('composer-main');
  const peDone = await enhanceAndWait(0) && await waitFor(4000, async () => (await peState()).mainText === '改写后的提问：把登录修一下');
  pe = await peState();
  const call = pe.calls[0] || {};
  check('点按钮：用输入区当前选的模型、最低的思考档位、不超过模型上限的输出上限，经应用自己的文字生成服务改写，结果替换进输入框', peDone && pe.calls.length === 1 && call.workspacePath === '/ws/mm' && call.workspaceIdentity === undefined && JSON.stringify(call.selection) === JSON.stringify({ providerId: 'minimax', modelId: 'MiniMax-M4', options: { reasoningLevel: 'low' } }) && call.querySource === 'prompt_enhance' && call.maxOutputTokens === 2000 && call.messages.length === 1 && call.messages[0].role === 'user' && originalOf(call) === '把登录修一下' && call.messages[0].content.includes('你不回答这个问题，只改写它') && call.messages[0].content.trim().endsWith('只输出改写后的提问。') && pe.sideText === '', JSON.stringify({ call: { ...call, messages: '…' }, text: pe.mainText }));
  check('改写后按钮变成撤销并给出提示；另一个输入区不受影响', pe.main?.icon === 'undo' && pe.main.disabled === false && /撤销刚才的改写/.test(pe.main.title) && pe.toasts.includes('已改写输入框里的提问，点旁边的按钮可以撤销') && pe.side?.icon === 'enhance' && pe.sideText === '', JSON.stringify({ m: pe.main, toasts: pe.toasts }));
  await clickPe('composer-main');
  const peUndo = await waitFor(4000, async () => (await peState()).mainText === '把登录修一下');
  pe = await peState();
  check('再点一次：放回改写前的原文，按钮恢复，没有再调模型', peUndo && pe.main.icon === 'enhance' && pe.calls.length === 1, JSON.stringify({ text: pe.mainText, m: pe.main }));
  await clickPe('composer-main');
  await enhanceAndWait(1);
  await setDraft('mm', ['自己又改了的内容']);
  check('改写之后又动了文字：撤销记录作废，按钮恢复', await waitFor(4000, async () => { const s = await peState(); return s.main.icon === 'enhance' && s.mainText === '自己又改了的内容'; }));
  await setGen({ delay: 600 });
  await setDraft('mm', ['发出改写时的内容']);
  await sleep(500);
  n = (await peState()).calls.length;
  await clickPe('composer-main');
  await sleep(250);
  pe = await peState();
  const busySeen = pe.main?.busy === true && pe.main.icon === 'busy' && pe.main.disabled === true;
  await setDraft('mm', ['等待期间自己改的内容']);
  const peSkip = await enhanceAndWait(n);
  pe = await peState();
  check('改写进行中按钮转圈且不可点；等待期间输入框的内容变了就不替换', busySeen && peSkip && pe.mainText === '等待期间自己改的内容' && pe.main.icon === 'enhance' && pe.toasts.includes('输入框的内容在改写期间变了，没有替换'), JSON.stringify({ busySeen, text: pe.mainText, toasts: pe.toasts }));
  await setGen({ delay: 0 });
  const FILE = { markdown: '@src/a.js', category: 'files' };
  await setDraft('mm', [FILE, ' 看一下这个文件怎么优化']);
  await sleep(500);
  n = (await peState()).calls.length;
  await clickPe('composer-main');
  const peMention = await enhanceAndWait(n) && await waitFor(4000, async () => (await peState()).mainText === '改写后的提问：@src/a.js 看一下这个文件怎么优化');
  pe = await peState();
  const mc = lastCall(pe);
  const kids = pe.mainState?.root?.children?.[0]?.children || [];
  check('输入框里引用的文件换成记号交给模型，并交代记号对照；写回时换回原来的引用卡片', peMention && originalOf(mc) === '⟦1⟧ 看一下这个文件怎么优化' && mc.messages[0].content.includes('记号对照：⟦1⟧ 是「@src/a.js」') && kids.map((k) => k.type).join(',') === 'text,prompt-mention,text' && kids[1]?.markdown === '@src/a.js', JSON.stringify({ orig: originalOf(mc), kids: kids.map((k) => k.type), text: pe.mainText }));
  await clickPe('composer-main');
  const peMentionUndo = await waitFor(4000, async () => (await peState()).mainText === '@src/a.js 看一下这个文件怎么优化');
  pe = await peState();
  check('撤销时引用卡片也原样放回', peMentionUndo && pe.mainState.root.children[0].children.map((k) => k.type).join(',') === 'prompt-mention,text', JSON.stringify(pe.mainState.root.children[0].children.map((k) => k.type)));
  await setGen({ mode: 'dropMarks' });
  n = (await peState()).calls.length;
  await clickPe('composer-main');
  const peDrop = await enhanceAndWait(n) && await waitFor(3000, async () => (await peState()).toasts.includes('改写结果没有保住引用的内容，没有替换'));
  pe = await peState();
  check('改写结果把引用卡片的记号弄丢了：不替换', peDrop && pe.mainText === '@src/a.js 看一下这个文件怎么优化', JSON.stringify({ text: pe.mainText, toasts: pe.toasts }));
  await setGen({ mode: 'ok' });
  await setDraft('mm', ['/review', ' 这段代码', '\n', '第二行'], ['第二段']);
  await sleep(500);
  n = (await peState()).calls.length;
  await clickPe('composer-main');
  const pePara = await enhanceAndWait(n) && await waitFor(4000, async () => (await peState()).mainText === '/review 改写后的提问：这段代码\n第二行\n第二段');
  pe = await peState();
  const pc = lastCall(pe);
  const paras = pe.mainState?.root?.children || [];
  check('开头的斜杠命令留在原位、不交给模型；段落和段内换行按原样拆回去', pePara && originalOf(pc) === '这段代码\n第二行\n\n第二段' && paras.length === 2 && paras[0].children.map((k) => k.type).join(',') === 'text,linebreak,text' && paras[0].children[0].text === '/review 改写后的提问：这段代码' && paras[1].children.length === 1 && paras[1].children[0].text === '第二段', JSON.stringify({ orig: originalOf(pc), paras: paras.map((p) => p.children.map((k) => k.type)) }));
  // 账号套餐的模型：隐藏元素没列档位时从模型参数规格里取最低一档；规格里没写输出上限就用我们自己的上限。只改隐藏元素，不改模型按钮
  await evalOn(`(() => { const cfg = document.querySelector('#composer-main [data-testid="v4-model-config"]'); cfg.setAttribute('data-provider', 'account:bigmodel-individual-coding-plan'); cfg.setAttribute('data-model', 'GLM-5.4'); cfg.removeAttribute('data-thought-levels'); window.__mockEditors.mm.set(['账号套餐模型的草稿']); return true; })()`);
  await sleep(500);
  n = (await peState()).calls.length;
  await clickPe('composer-main');
  await enhanceAndWait(n);
  await evalOn(`(() => { const cfg = document.querySelector('#composer-main [data-testid="v4-model-config"]'); cfg.setAttribute('data-provider', 'minimax'); cfg.setAttribute('data-model', 'MiniMax-M4'); cfg.setAttribute('data-thought-levels', 'low,high,max'); return true; })()`);
  pe = await peState();
  check('账号套餐的模型：档位取参数规格里的最低一档，规格没写输出上限就用我们自己的上限', JSON.stringify(lastCall(pe).selection) === JSON.stringify({ providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4', options: { reasoningLevel: 'low' } }) && lastCall(pe).maxOutputTokens === 4096 && pe.mainText === '改写后的提问：账号套餐模型的草稿', JSON.stringify({ sel: lastCall(pe).selection, max: lastCall(pe).maxOutputTokens, text: pe.mainText }));
  // 规格里没写输出上限、模型实际允许的又比我们用的小：被拒后退到更小的值再试一次
  const useGlm = () => evalOn(`(() => { const cfg = document.querySelector('#composer-main [data-testid="v4-model-config"]'); cfg.setAttribute('data-provider', 'account:bigmodel-individual-coding-plan'); cfg.setAttribute('data-model', 'GLM-5.4'); cfg.removeAttribute('data-thought-levels'); return true; })()`);
  const useMini = () => evalOn(`(() => { const cfg = document.querySelector('#composer-main [data-testid="v4-model-config"]'); cfg.setAttribute('data-provider', 'minimax'); cfg.setAttribute('data-model', 'MiniMax-M4'); cfg.setAttribute('data-thought-levels', 'low,high,max'); return true; })()`);
  await setGen({ rejectMax: 2048 });
  await useGlm();
  await setDraft('mm', ['输出上限被拒的草稿']);
  await sleep(500);
  n = (await peState()).calls.length;
  await clickPe('composer-main');
  await enhanceAndWait(n + 1);
  await useMini();
  pe = await peState();
  check('模型的输出上限比规格里的小：被拒后退到更小的值再试一次', pe.calls.length === n + 2 && pe.calls[n].maxOutputTokens === 4096 && pe.calls[n + 1].maxOutputTokens === 1024 && pe.mainText === '改写后的提问：输出上限被拒的草稿', JSON.stringify(pe.calls.slice(n).map((c) => c.maxOutputTokens)));
  await setGen({ rejectMax: 512 });
  await setDraft('mm', ['输出上限太小的草稿']);
  await sleep(500);
  n = (await peState()).calls.length;
  await clickPe('composer-main');
  await enhanceAndWait(n + 1);
  pe = await peState();
  check('退到更小的值仍被拒：说明原因，输入框不动', pe.calls.length === n + 2 && pe.mainText === '输出上限太小的草稿' && pe.toasts.includes('改写失败：模型不接受这次请求的输出上限'), JSON.stringify({ maxes: pe.calls.slice(n).map((c) => c.maxOutputTokens), toasts: pe.toasts }));
  await setGen({ rejectMax: 0 });
  await setDraft('side', ['侧边对话的草稿']);
  await sleep(500);
  n = (await peState()).calls.length;
  await clickPe('composer-side');
  const peSide = await enhanceAndWait(n) && await waitFor(4000, async () => (await peState()).sideText === '改写后的提问：侧边对话的草稿');
  pe = await peState();
  const sc = lastCall(pe);
  check('侧边对话的按钮用自己输入区的模型和工作区（档位列表是对象写法时取第一个），不动主栏的输入框', peSide && sc.workspacePath === '/ws/side' && JSON.stringify(sc.selection) === JSON.stringify({ providerId: 'other', modelId: 'other-pro', options: { reasoningLevel: 'minimal' } }) && sc.maxOutputTokens === 4096 && pe.mainText === '输出上限太小的草稿' && pe.main.icon === 'enhance', JSON.stringify({ sel: sc.selection, max: sc.maxOutputTokens, text: pe.mainText }));
  const outcomes = [
    { mode: 'same', draft: ['这段已经很完整'], text: '这段已经很完整', toast: '这个问题已经比较完整，没有改动' },
    { mode: 'wrapped', draft: ['需要去掉包装的草稿'], rewrite: '「去掉包装后的改写」', text: '去掉包装后的改写', toast: '已改写输入框里的提问，点旁边的按钮可以撤销' },
    { mode: 'empty', draft: ['模型没给结果'], text: '模型没给结果', toast: '模型没有返回改写结果，输入框没有改动' },
    { mode: 'truncated', draft: ['输出被截断的草稿'], text: '输出被截断的草稿', toast: '改写失败：模型的输出被截断了，没有拿到改写结果' },
    { mode: 'error', draft: ['接口出错的草稿'], rewrite: '接口不给用', text: '接口出错的草稿', toast: '改写失败：接口不给用' },
  ];
  const outcomeRows = [];
  for (const c of outcomes) {
    await setGen({ mode: c.mode, rewrite: c.rewrite || '' });
    await setDraft('mm', c.draft);
    await sleep(500);
    const before = (await peState()).calls.length;
    await clickPe('composer-main');
    await enhanceAndWait(before);
    const s = await peState();
    outcomeRows.push({ mode: c.mode, ok: s.mainText === c.text && s.toasts.includes(c.toast) && s.main.icon === (c.text === c.draft[0] ? 'enhance' : 'undo') });
  }
  check('模型的几种回答各自处理：原样返回就不动输入框；带思考过程、代码围栏、外层引号的只取正文；空的、被截断的、接口报错的都不动输入框并说明原因', outcomeRows.every((r) => r.ok), JSON.stringify(outcomeRows));
  await setGen({ mode: 'ok', rewrite: '' });
  await evalOn(`(() => { window.__fakeGenSvc = window.__fakeServices.zcodeAgentService; delete window.__fakeServices.zcodeAgentService; window.__mockEditors.mm.set(['找不到服务时的草稿']); return true; })()`);
  await sleep(500);
  await clickPe('composer-main');
  check('找不到应用的文字生成服务时说明原因，输入框不动', await waitFor(5000, async () => { const s = await peState(); return s.toasts.includes('改写失败：没有找到应用的文字生成服务') && s.mainText === '找不到服务时的草稿'; }));
  await evalOn(`(() => { window.__fakeServices.zcodeAgentService = window.__fakeGenSvc; return true; })()`);
  await hostCall('/config', { features: { promptEnhance: false } });
  await evalOn(`(() => { window.dispatchEvent(new CustomEvent('zcper:config-changed')); return true; })()`);
  const peOff = await waitFor(5000, async () => (await peState()).count === 0);
  await setDraft('mm', ['开关关着的时候写的草稿']);
  await sleep(700);
  check('个人面板里关掉开关：两个按钮都摘掉', peOff && (await peState()).count === 0);
  await hostCall('/config', { features: { promptEnhance: true } });
  await evalOn(`(() => { window.dispatchEvent(new CustomEvent('zcper:config-changed')); return true; })()`);
  check('重新打开：按钮回来', await waitFor(5000, async () => (await peState()).count === 2));
  await evalOn(`(() => { window.__mockEditors.mm.set(['']); window.__mockEditors.side.set(['']); return true; })()`);

  // —— 3f. 标出增强元素：打开开关后给本项目加的元素描虚线边，并写出功能开关里的名字 ——
  const markEls = (sel) => evalOn(`(() => {
    const layer = document.querySelector('.zcper-marks-layer');
    const visible = (t) => !t.hidden && t.getClientRects().length > 0;
    const tags = [...document.querySelectorAll('.zcper-marks-layer .zcper-marks-tag')];
    const vis = tags.filter(visible);
    const box = (el) => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left * 10) / 10, t: Math.round(r.top * 10) / 10, r: Math.round(r.right * 10) / 10, b: Math.round(r.bottom * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 }; };
    const els = [...document.querySelectorAll(${JSON.stringify(sel)})].map((el) => {
      const r = el.getBoundingClientRect();
      const near = vis.filter((t) => { const tr = t.getBoundingClientRect(); return Math.abs(tr.left - (r.left + 2)) <= 4 && Math.abs(tr.top - (r.top + 2)) <= 4; }).map((t) => t.textContent);
      return { outline: getComputedStyle(el).outlineStyle, box: box(el), near, visible: r.width >= 1 && r.height >= 1 && r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight };
    });
    return {
      htmlAttr: document.documentElement.hasAttribute('data-zcper-marks'),
      layer: Boolean(layer),
      layerPointer: layer ? getComputedStyle(layer).pointerEvents : '',
      visibleTags: vis.map((t) => ({ text: t.textContent, box: box(t) })),
      hiddenTags: tags.filter((t) => !visible(t)).map((t) => t.textContent),
      els,
    };
  })()`);
  // 打开个人面板，翻到「功能开关」，等到「标出增强元素」的开关出现并且不再消失才算到位。
  // 面板打开后要先读完配置才画第一页；保险起见，分类没切过去就再点一次（最多四次）
  const openMarksPanel = async () => {
    const box = '.zcper-pp-overlay';
    const sw = `${box} [data-zcper-switch="feature-enhanceMarks"]`;
    await evalOn(`document.querySelector('[data-zcper-entry]').click(); true`);
    if (!(await waitFor(5000, () => evalOn(`Boolean(document.querySelector('${box}'))`)))) return false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await evalOn(`(() => { document.querySelector('${box} [data-zcper-nav-item="features"]')?.click(); return true; })()`);
      if (!(await waitFor(2500, () => evalOn(`Boolean(document.querySelector('${sw}'))`)))) return false;
      await sleep(1200);
      if (await evalOn(`Boolean(document.querySelector('${sw}'))`)) return true;
    }
    return false;
  };
  const entryReady = await waitFor(5000, () => evalOn(`Boolean(document.querySelector('[data-zcper-entry]'))`));
  const marksBefore = await markEls('[data-zcper-entry]');
  check('默认不标增强元素：html 没有 data-zcper-marks，没有标签层，侧栏入口没有虚线描边', entryReady && !marksBefore.htmlAttr && !marksBefore.layer && marksBefore.els[0]?.outline !== 'dashed', JSON.stringify(marksBefore));

  const marksPanelOpened = await openMarksPanel();
  const marksSwBefore = await evalOn(`document.querySelector('.zcper-pp-overlay [data-zcper-switch="feature-enhanceMarks"]')?.getAttribute('data-state') || ''`);
  await evalOn(`document.querySelector('.zcper-pp-overlay [data-zcper-switch="feature-enhanceMarks"]').click(); true`);
  const marksSwitchedOn = await waitFor(5000, () => evalOn(`document.documentElement.hasAttribute('data-zcper-marks') && Boolean(document.querySelector('.zcper-marks-layer')) && document.querySelector('.zcper-pp-overlay [data-zcper-switch="feature-enhanceMarks"]')?.getAttribute('data-state') === 'checked'`));
  await evalOn(`window.__zcperPersonalPanel?.close?.(); true`);
  const marksPanelClosed = await waitFor(5000, () => evalOn(`!document.querySelector('.zcper-pp-overlay')`));
  check('从「功能开关」页打开「标出增强元素」：html 属性和标签层出现，开关显示选中', marksPanelOpened && marksSwBefore === 'unchecked' && marksSwitchedOn && marksPanelClosed, JSON.stringify({ marksPanelOpened, marksSwBefore, marksSwitchedOn, marksPanelClosed }));

  await waitFor(5000, async () => {
    const e = await markEls('[data-zcper-entry]');
    const p = await markEls('[data-zcper-prompt-enhance]');
    return e.els[0]?.outline === 'dashed' && e.els[0]?.near.includes('侧栏「个人面板」入口') && p.els.filter((x) => x.visible).every((x) => x.outline === 'dashed');
  });
  const entryMarks = await markEls('[data-zcper-entry]');
  const peMarks = await markEls('[data-zcper-prompt-enhance]');
  const peVisibleMarks = peMarks.els.filter((x) => x.visible);
  // 提示词增强的按钮是图标按钮，比名字标签还宽不出多少：放不下标签，只描边
  check('侧栏入口描虚线边、名字标签落在左上角附近；提示词增强按钮（图标按钮）只描虚线边、没有标签', entryMarks.els[0]?.outline === 'dashed' && entryMarks.els[0]?.near.includes('侧栏「个人面板」入口') && peVisibleMarks.length >= 1 && peVisibleMarks.every((x) => x.outline === 'dashed' && x.near.length === 0), JSON.stringify({ entry: entryMarks, pe: peMarks }));

  const marksRingOpen = await openRing('ring', '重置卡');
  await waitFor(5000, async () => { const s = await markEls('[data-zcper-ctxpop]'); return s.els[0]?.outline === 'dashed' && s.els[0]?.near.includes('环状图标弹窗增强'); });
  const popMarks = await markEls('[data-zcper-ctxpop]');
  const speedExists = await waitFor(3000, () => evalOn(`Boolean(document.querySelector('.zcper-ctxpop-speed'))`));
  if (speedExists) await waitFor(3000, async () => { const s = await markEls('.zcper-ctxpop-speed'); return s.els[0]?.outline === 'dashed'; });
  const speedMarks = await markEls('.zcper-ctxpop-speed');
  // 输出速率这一行比名字标签高不了几像素：放进去会把整行盖住，只描边
  check('打开环状图标弹窗：弹窗区块描虚线边、名字标签是「环状图标弹窗增强」；输出速率行只描虚线边、没有标签', marksRingOpen && popMarks.els[0]?.outline === 'dashed' && popMarks.els[0]?.near.includes('环状图标弹窗增强') && (!speedExists || (speedMarks.els[0]?.outline === 'dashed' && speedMarks.els[0]?.near.length === 0)), JSON.stringify({ marksRingOpen, pop: popMarks, speedExists, speed: speedMarks }));

  const tagTexts = (await markEls('.zcper-no-such')).visibleTags.map((t) => t.text);
  const keyLikeTags = tagTexts.filter((t) => /^[A-Za-z][A-Za-z0-9]*$/.test(t));
  check('可见标签的文字都是功能开关里的名字，没有配置键', tagTexts.length >= 2 && keyLikeTags.length === 0, JSON.stringify({ tagTexts, keyLikeTags }));

  await evalOn('window.__mockClosePopup(); true');
  await waitFor(4000, () => evalOn(`!document.querySelector('[data-zcper-ctxpop]') && ![...document.querySelectorAll('.zcper-marks-layer .zcper-marks-tag')].some((t) => !t.hidden && t.getClientRects().length > 0 && t.textContent === '环状图标弹窗增强')`));

  await waitFor(5000, async () => {
    const a = await markEls('#zcper-avatar-mark');
    const l = await markEls('[data-zcper-session-link]');
    return a.els[0]?.outline === 'dashed' && l.els.some((x) => x.visible) && l.els.filter((x) => x.visible).every((x) => x.outline === 'dashed');
  });
  const avatarMarks = await markEls('#zcper-avatar-mark');
  const linkMarks = await markEls('[data-zcper-session-link]');
  const linkVisibleMarks = linkMarks.els.filter((x) => x.visible);
  const noSmallLabels = !avatarMarks.visibleTags.some((t) => t.text === '注入标志') && !linkMarks.visibleTags.some((t) => t.text === '会话编号链接');
  check('小元素只描虚线边没有可见标签：头像小绿点和回答里的会话编号链接', avatarMarks.els[0]?.outline === 'dashed' && avatarMarks.els[0]?.near.length === 0 && linkVisibleMarks.length >= 1 && linkVisibleMarks.every((x) => x.outline === 'dashed' && x.near.length === 0) && noSmallLabels, JSON.stringify({ avatar: avatarMarks, links: linkMarks }));

  const linkPoint = JSON.parse(await evalOn(`JSON.stringify((() => { const el = [...document.querySelectorAll('[data-zcper-session-link]')].find((e) => { const r = e.getBoundingClientRect(); return r.width >= 1 && r.height >= 1 && r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight; }); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })())`));
  if (linkPoint) await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: linkPoint.x, y: linkPoint.y });
  const hoverTagInfo = async () => JSON.parse(await evalOn(`JSON.stringify((() => { const t = [...document.querySelectorAll('.zcper-marks-layer .zcper-marks-tag')].find((x) => !x.hidden && x.getClientRects().length > 0 && x.textContent === '会话编号链接'); if (!t) return null; const r = t.getBoundingClientRect(); return { text: t.textContent, x: Math.round(r.left), y: Math.round(r.top) }; })())`));
  const hoverShown = await waitFor(5000, async () => { const h = await hoverTagInfo(); return Boolean(h) && Math.abs(h.x - (linkPoint.x + 12)) <= 6 && Math.abs(h.y - (linkPoint.y + 16)) <= 6; });
  const hoverInfo = await hoverTagInfo();
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
  const hoverHidden = await waitFor(5000, () => evalOn(`!([...document.querySelectorAll('.zcper-marks-layer .zcper-marks-tag')].some((x) => !x.hidden && x.getClientRects().length > 0 && x.textContent === '会话编号链接'))`));
  check('鼠标停在只描边的小元素上：标签出现在鼠标旁边；移开后藏起来', Boolean(linkPoint) && hoverShown && hoverHidden, JSON.stringify({ linkPoint, hoverInfo, hoverShown, hoverHidden }));

  const hitInfo = JSON.parse(await evalOn(`JSON.stringify((() => { const entry = document.querySelector('[data-zcper-entry]'); if (!entry) return null; const r = entry.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); const layer = document.querySelector('.zcper-marks-layer'); return { tag: hit?.tagName || '', cls: String(hit?.className || ''), inEntry: Boolean(hit && entry.contains(hit)), inLayer: Boolean(hit?.closest?.('.zcper-marks-layer')), pointer: layer ? getComputedStyle(layer).pointerEvents : '' }; })())`));
  check('标签层不挡操作：侧栏入口中心的 elementFromPoint 仍在入口里，不在标签层里', hitInfo?.inEntry === true && hitInfo?.inLayer === false && hitInfo?.pointer === 'none', JSON.stringify(hitInfo));

  const marksCountBefore = (await markEls('.zcper-no-such')).visibleTags.length;
  const marksRingAgain = await openRing('ring', '重置卡');
  let marksCountAfter = marksCountBefore;
  const marksGrew = await waitFor(5000, async () => { const s = await markEls('.zcper-no-such'); marksCountAfter = s.visibleTags.length; return marksCountAfter > marksCountBefore && s.visibleTags.some((t) => t.text === '环状图标弹窗增强'); });
  check('之后才出现的元素也会被标：新打开弹窗后可见标签数增加', marksRingAgain && marksGrew && marksCountAfter > marksCountBefore, JSON.stringify({ marksCountBefore, marksCountAfter }));

  await evalOn('window.scrollTo(0, 0); true');
  const shotInView = await waitFor(3000, () => evalOn(`(() => { const inView = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight; }; const pe = [...document.querySelectorAll('[data-zcper-prompt-enhance]')].find((el) => inView(el)); return inView(document.querySelector('[data-zcper-entry]')) && inView(document.querySelector('#composer-main')) && inView(document.querySelector('[data-zcper-ctxpop]')) && Boolean(pe); })()`));
  check('截图前侧栏入口、输入区和弹窗都在 1280×800 视口内', shotInView);
  { const shot = await conn.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.join(APP, 'docs/screenshots/dev'), { recursive: true });
    fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-enhance-marks.png'), Buffer.from(shot.data, 'base64')); }

  await evalOn('window.__mockClosePopup(); true');
  await waitFor(4000, () => evalOn(`!document.querySelector('[data-zcper-ctxpop]')`));

  const marksOffPanel = await openMarksPanel();
  const marksSwOnBeforeOff = await evalOn(`document.querySelector('.zcper-pp-overlay [data-zcper-switch="feature-enhanceMarks"]')?.getAttribute('data-state') || ''`);
  await evalOn(`document.querySelector('.zcper-pp-overlay [data-zcper-switch="feature-enhanceMarks"]').click(); true`);
  const marksSwitchedOff = await waitFor(5000, () => evalOn(`!document.documentElement.hasAttribute('data-zcper-marks') && !document.querySelector('.zcper-marks-layer') && document.querySelector('.zcper-pp-overlay [data-zcper-switch="feature-enhanceMarks"]')?.getAttribute('data-state') === 'unchecked'`));
  await evalOn(`window.__zcperPersonalPanel?.close?.(); true`);
  await waitFor(5000, () => evalOn(`!document.querySelector('.zcper-pp-overlay')`));
  const marksAfterOff = await markEls('[data-zcper-entry]');
  check('从「功能开关」页关掉「标出增强元素」：html 属性、标签层和描边都撤掉', marksOffPanel && marksSwOnBeforeOff === 'checked' && marksSwitchedOff && !marksAfterOff.htmlAttr && !marksAfterOff.layer && marksAfterOff.els[0]?.outline !== 'dashed', JSON.stringify({ marksOffPanel, marksSwOnBeforeOff, marksSwitchedOff, marksAfterOff }));

  await hostCall('/config', { features: { enhanceMarks: true } });
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:config-changed')); true`);
  const marksApiOn = await waitFor(5000, () => evalOn(`document.documentElement.hasAttribute('data-zcper-marks') && Boolean(document.querySelector('.zcper-marks-layer')) && getComputedStyle(document.querySelector('[data-zcper-entry]')).outlineStyle === 'dashed'`));
  await hostCall('/config', { features: { enhanceMarks: false } });
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:config-changed')); true`);
  const marksApiOff = await waitFor(5000, () => evalOn(`!document.documentElement.hasAttribute('data-zcper-marks') && !document.querySelector('.zcper-marks-layer') && getComputedStyle(document.querySelector('[data-zcper-entry]')).outlineStyle !== 'dashed'`));
  check('用配置接口打开再关掉「标出增强元素」也即时生效', marksApiOn && marksApiOff, JSON.stringify({ marksApiOn, marksApiOff }));

  await evalOn(`(() => { window.__mockClosePopup(); window.scrollTo(0, 0); return true; })()`);
  await waitFor(4000, () => evalOn(`!document.querySelector('.zcper-marks-layer') && !document.querySelector('.zcper-pp-overlay') && !document.querySelector('[data-zcper-ctxpop]')`));

  // —— 4. 悬停主栏的环：不合成点击，弹窗交给原生 ——
  await evalOn(`document.getElementById('ring').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))`);
  await sleep(700);
  check('悬停不合成点击', !(await evalOn(`Boolean(document.querySelector('[data-radix-popper-content-wrapper]'))`)));

  // —— 5. 点击主栏的环（MiniMax 渠道）：额度 0%、签到按钮、重置卡行 ——
  check('点击主栏的环后弹窗出现并追加区块', await openRing('ring', '重置卡'));
  let info = await sectionInfo();
  check('主栏额度行（窗口余量，无本周，单行）', info.vals.some((v) => v.startsWith('余 0%')) && info.vals.every((v) => !v.includes('本周') && !v.includes('\n')), JSON.stringify(info.vals));
  check('签到行可手动签到', info.btns.some((b) => b.t === '签到' && b.primary) && info.notes.some((n) => n.includes('今日可领')), JSON.stringify(info.notes));
  check('重置入口是标题行里紧跟「剩余额度」的徽标，不再单独占一行', info.badges.some((b) => b.t.startsWith('重置卡 2 张') && b.inHead && b.afterTitle) && !info.btns.some((b) => b.t === '重置') && !info.notes.some((n) => n.includes('重置卡')), JSON.stringify({ badges: info.badges, notes: info.notes }));
  const lowPop = await lowContrast(SEC, 'button, .zcper-act-result');
  check('深色主题下弹窗里的签到按钮、重置卡徽标、「设置 >」，字色与底色的对比度都不低于 3', Array.isArray(lowPop) && lowPop.length === 0, JSON.stringify(lowPop));
  await conn.send('Page.enable');
  const shot = await conn.send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(path.join(APP, 'docs/screenshots/dev'), { recursive: true });
  fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-popup.png'), Buffer.from(shot.data, 'base64'));

  // —— 5b. 环状弹窗里的输出速率：任何模型都加这一行，数值按 ZCode 自己记的请求用量算 ——
  // 数值是最近几次请求的合计（输出合计 ÷ 净生成耗时合计），规则见 src/host/zcode-db.mjs 的 sessionRate
  const speedInfo = () => evalOn(`(() => { const s = document.querySelector('${SEC}'); if (!s) return null; const r = s.querySelector('.zcper-ctxpop-speed'); return { text: s.textContent, val: r ? r.querySelector('.zcper-ctxpop-speed-val')?.textContent || '' : null, label: r?.querySelector('.zcper-ctxpop-hint')?.textContent || '', tip: r?.title || '', first: s.firstElementChild?.className || '', head: Boolean(s.querySelector('.zcper-ctxpop-head')) }; })()`);
  const spOk = await waitFor(8000, async () => ((await speedInfo())?.val || '').startsWith('71.4'));
  const sp = await speedInfo();
  check('MiniMax 的弹窗里有输出速率一行，数值是最近 5 次请求的合计（输出 3000 tokens，净生成 42 秒）', spOk && sp.val === '71.4 tokens/s' && sp.label === '输出速率' && sp.first.includes('zcper-ctxpop-speed') && sp.head, JSON.stringify(sp));
  check('悬停说明写明用了几次请求和合计的明细；取消的与子代理的请求不进窗口，没有输出的算作测不出速度', sp.tip.includes('最近 5 次请求合计输出 3000 tokens') && sp.tip.includes('净生成 42.0 秒') && sp.tip.includes('平均 71.4 tokens/s') && sp.tip.includes('另有 1 次请求测不出速度'), sp.tip);
  // 速率每 2 秒刷新一次：只改那一行的文字，不能把重置徽标刚进入的确认态冲掉
  await clickSectionButtonLike('重置卡 2 张');
  await sleep(3200);
  info = await sectionInfo();
  check('输出速率定时刷新不会把重置徽标的确认态冲掉', info.badges.some((b) => b.t === '确认用掉 1 张？' && b.confirm) && fake.hits.resetUse === 0, JSON.stringify(info.badges));
  // 弹窗开着时新请求完成：它排到最前面，最早的一次让出位置（m9 + m1～m4：3200 tokens，40 秒）
  addUsage(usageRow('m9', 'sess-mm', 'main_turn', 'completed', vnow(), 10000, 2000, 1000));
  check('弹窗开着时，新请求完成后输出速率跟着更新', await waitFor(8000, async () => ((await speedInfo())?.val || '') === '80.0 tokens/s'));
  // 只有工具调用、没有文字的短请求：没有首 token 时间，时间几乎全是等待，不计入，数值不变
  addUsage(usageRow('m10', 'sess-mm', 'main_turn', 'completed', vnow(), 9000, null, 40));
  const spSkip = await waitFor(8000, async () => ((await speedInfo())?.tip || '').includes('另有 2 次请求测不出速度'));
  check('新完成的是没有文字的短工具调用时不计入，数值不跟着掉下来', spSkip && (await speedInfo())?.val === '80.0 tokens/s', JSON.stringify(await speedInfo()));
  // 扣掉首 token 时间后超过每秒 1000 个 token：整段一次性返回，不计入
  addUsage(usageRow('m11', 'sess-mm', 'main_turn', 'completed', vnow(), 16000, 15900, 240));
  const spCap = await waitFor(8000, async () => ((await speedInfo())?.tip || '').includes('另有 3 次请求测不出速度'));
  check('首 token 之后速率超过每秒 1000 个 token 的请求不计入', spCap && (await speedInfo())?.val === '80.0 tokens/s', JSON.stringify(await speedInfo()));
  // 没有首 token 时间但输出很多（2000 tokens）的请求照常按整段耗时算：m12 + m9 + m1～m3，5000 tokens，57 秒
  addUsage(usageRow('m12', 'sess-mm', 'main_turn', 'completed', vnow(), 20000, null, 2000));
  check('没有首 token 时间但输出很多的请求照常计入', await waitFor(8000, async () => ((await speedInfo())?.val || '') === '87.7 tokens/s'));
  // 原生模型（账号套餐）：弹窗里只加输出速率这一行，不加额度区块。
  // 这个输入框平时隐藏，这一段先显示出来，测完再藏回去
  await evalOn(`(() => { window.__mockClosePopup(); document.getElementById('composer-glm').style.display = ''; return true; })()`);
  await sleep(400);
  const nativeOk = await openRing('ring3', '输出速率');
  const spNative = await waitFor(6000, async () => ((await speedInfo())?.val || '') === '50.0 tokens/s');
  const spNativeInfo = await speedInfo();
  check('原生模型的弹窗里只加输出速率一行，不加额度区块', nativeOk && spNative && !spNativeInfo.head && !spNativeInfo.text.includes('剩余额度') && !spNativeInfo.text.includes('没有匹配'), JSON.stringify(spNativeInfo));
  check('只测得出一次请求时，悬停说明按一次请求写', spNativeInfo.tip.includes('最近 1 次请求输出 200 tokens') && spNativeInfo.tip.includes('即 50.0 tokens/s'), spNativeInfo.tip);
  const setGlmId = (id) => evalOn(`(() => { document.getElementById('composer-glm').closest('[data-session-id]').setAttribute('data-session-id', ${JSON.stringify(id)}); return true; })()`);
  // 会话还没有结束过一次请求：显示「—」
  await setGlmId('sess-empty');
  await evalOn('window.__mockClosePopup()');
  await sleep(400);
  await openRing('ring3', '输出速率');
  const spNone = await waitFor(6000, async () => ((await speedInfo())?.val || '') === '—');
  const spNoneTip = (await speedInfo())?.tip || '';
  check('会话还没有结束过一次请求时显示「—」，悬停说明写明原因', spNone && spNoneTip.includes('还没有结束过一次请求'), spNoneTip);
  // 后台服务还是改格式之前的程序（改了后台代码后只重新加载了界面）：回复里没有 tps 这一项。
  // 这时要照实说读不回来、要重启启动器，不能说成会话没有完成的请求
  await evalOn(`(() => {
    window.__zcperOrigFetch = window.fetch;
    window.fetch = (input, init) => String(typeof input === 'string' ? input : input.url).includes('/zcode/session-rate')
      ? Promise.resolve(new Response(JSON.stringify({ latest: { tps: 80.5, outputTokens: 2757, genMs: 34238 }, recent: { tps: 75.9, requests: 5 } }), { status: 200, headers: { 'content-type': 'application/json' } }))
      : window.__zcperOrigFetch(input, init);
    return true;
  })()`);
  await setGlmId('sess-oldfmt');
  await evalOn('window.__mockClosePopup()');
  await sleep(400);
  await openRing('ring3', '输出速率');
  const spOld = await waitFor(6000, async () => ((await speedInfo())?.val || '') === '读取失败');
  const spOldTip = (await speedInfo())?.tip || '';
  await evalOn(`(() => { window.fetch = window.__zcperOrigFetch; delete window.__zcperOrigFetch; return true; })()`);
  check('后台服务还是更新前的程序时显示「读取失败」，悬停说明写的是读不回来和怎么恢复，不是会话没有完成的请求', spOld && spOldTip.includes('更新前的程序') && spOldTip.includes('--restart') && !spOldTip.includes('还没有结束过一次请求'), spOldTip);
  // 用量库读不出来（被占用、ZCode 升级后结构变了）：同样照实说读不出来，带上原因
  const usageDbFile = path.join(DATA_ROOT, 'cli/db/db.sqlite');
  const usageDbMode = fs.statSync(usageDbFile).mode & 0o777;
  fs.chmodSync(usageDbFile, 0o000);
  try {
    await setGlmId('sess-unreadable');
    await evalOn('window.__mockClosePopup()');
    await sleep(400);
    await openRing('ring3', '输出速率');
    const spDb = await waitFor(6000, async () => { const s = await speedInfo(); return (s?.val || '') === '读取失败' && (s?.tip || '').includes('用量记录读不出来'); });
    const spDbTip = (await speedInfo())?.tip || '';
    check('用量库读不出来时显示「读取失败」，悬停说明写的是读不出来和原因，不是会话没有完成的请求', Boolean(spDb) && !spDbTip.includes('还没有结束过一次请求'), spDbTip);
  } finally {
    fs.chmodSync(usageDbFile, usageDbMode);
  }
  // 有完成的请求但全是只有工具调用的短请求：同样显示「—」，说明里写的是另一个原因
  await setGlmId('sess-flat');
  await evalOn('window.__mockClosePopup()');
  await sleep(400);
  await openRing('ring3', '输出速率');
  const spFlat = await waitFor(6000, async () => ((await speedInfo())?.val || '') === '—');
  const spFlatTip = (await speedInfo())?.tip || '';
  check('请求全是只有工具调用的短请求时显示「—」，不拿整段耗时硬算', spFlat && spFlatTip.includes('测不出输出速率') && !spFlatTip.includes('还没有结束过一次请求'), spFlatTip);
  // 中途换过模型：只算最近一次请求那个模型的两次（各 1000 tokens、8 秒），不把换之前那个模型的慢请求混进来
  await setGlmId('sess-mixed');
  await evalOn('window.__mockClosePopup()');
  await sleep(400);
  await openRing('ring3', '输出速率');
  const spMixed = await waitFor(6000, async () => ((await speedInfo())?.val || '') === '125.0 tokens/s');
  const spMixedTip = (await speedInfo())?.tip || '';
  check('会话中途换过模型时只算最近一次请求那个模型的请求', spMixed && spMixedTip.includes('最近 2 次请求'), spMixedTip);
  await setGlmId('sess-glm');
  // 侧边栏那个环读的是它自己会话的数据：最近一次请求测不出速度，最近 10 分钟又没有别的请求，
  // 显示的是往前找到的更早一次请求，说明里写明
  await evalOn('window.__mockClosePopup()');
  await sleep(400);
  await openRing('ring2', '输出速率');
  const spSide = await waitFor(6000, async () => ((await speedInfo())?.val || '') === '60.0 tokens/s');
  const spSideTip = (await speedInfo())?.tip || '';
  check('最近 10 分钟的请求都测不出速度时，显示更早一次测得出的请求并在说明里写明', spSide && spSideTip.includes('更早一次请求的数值'), spSideTip);
  await evalOn(`(() => { window.__mockClosePopup(); document.getElementById('composer-glm').style.display = 'none'; return true; })()`);
  await sleep(400);
  check('回到主栏的环', await openRing('ring', '重置卡'));

  // —— 6. 额度跟随具体订阅：侧边栏的环显示它自己那个订阅 ——
  await evalOn('window.__mockClosePopup()');
  await sleep(400);
  check('关闭弹窗后区块随之移除', !(await evalOn(`Boolean(document.querySelector('${SEC}'))`)));
  check('点击侧边栏的环后显示另一个订阅', await openRing('ring2', '余 20%'));
  info = await sectionInfo();
  check('侧边栏的弹窗里没有别的订阅的数据和操作', info.vals.every((v) => v.startsWith('余 20%')) && info.btns.length === 0 && !info.text.includes('重置卡'), JSON.stringify(info.vals));
  await evalOn('window.__mockClosePopup()');
  await sleep(300);
  check('回到主栏的环，显示回 MiniMax 的数据', await openRing('ring', '重置卡'));

  // —— 7. 手动签到与使用重置卡（两段确认）。先确认数据来自假服务 ——
  const fromFake = fake.hits.remains > 0 && fake.hits.signin > 0 && fake.hits.resetList > 0 && fake.hits.other > 0;
  check('额度与重置卡数据来自本地假接口', fromFake, JSON.stringify(fake.hits));
  if (!fromFake) throw new Error('数据不是来自假接口，为保护真实账号中止测试');

  await clickSectionButton('签到');
  info = await sectionInfo();
  check('签到第一次点击只进入确认态', info.btns.some((b) => b.t === '确认签到？' && b.confirm) && fake.hits.resetUse === 0);
  await clickSectionButton('确认签到？'); // 刚进入确认态的瞬间连点，不应执行
  await sleep(80);
  info = await sectionInfo();
  check('确认态下的瞬间连点不执行', info.btns.some((b) => b.t === '确认签到？' && b.confirm));
  await sleep(500);
  await clickSectionButton('确认签到？');
  check('确认后执行签到并显示结果', await waitFor(10000, async () => (await sectionInfo())?.notes.some((n) => n.includes('签到成功，获得 450 积分'))));
  info = await sectionInfo();
  // 签到完成后结果文字顶替说明文字：那一行只有一处文字，不折到第二行
  const checkinRowClean = [...(info.rowTextCount || [])].some((n) => n === 1);
  check('签到结果顶替说明文字，仍在同一行', checkinRowClean && !(info.rowTextCount || []).some((n) => n >= 2), JSON.stringify(info.rowTextCount));

  await clickSectionButtonLike('重置卡 2 张');
  info = await sectionInfo();
  check('用卡第一次点击只进入确认态', info.badges.some((b) => b.t === '确认用掉 1 张？' && b.confirm) && fake.hits.resetUse === 0, JSON.stringify(info.badges));
  await sleep(500);
  await clickSectionButton('确认用掉 1 张？');
  const resetDone = await waitFor(10000, async () => fake.hits.resetUse === 1 && (await sectionInfo())?.notes.some((n) => n.includes('已重置，额度已恢复')));
  info = await sectionInfo();
  check('用卡后显示结果、额度恢复满额、徽标上的张数减一', resetDone && info.vals.some((v) => v.startsWith('余 100%')) && info.badges.some((b) => b.t.startsWith('重置卡 1 张')), JSON.stringify({ vals: info.vals, badges: info.badges, notes: info.notes }));
  // 当天已签之后签到行不再有按钮：区块不能因此报错消失（真机上出过这个问题）
  fake.signinClaimed = true;
  await sleep(6500); // 等签到结果文案的保留期过去
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:quota-refresh'))`);
  const claimedOk = await waitFor(8000, async () => {
    const i = await sectionInfo();
    return Boolean(i) && i.notes.some((n) => n.includes('今日已领')) && !i.btns.some((b) => b.t.includes('签到')) && i.badges.some((b) => b.t.startsWith('重置卡 1 张'));
  });
  check('当天已签后弹窗区块仍正常显示', claimedOk, JSON.stringify((await sectionInfo())?.notes));
  fake.signinClaimed = false;
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:quota-refresh'))`);
  await waitFor(8000, async () => (await sectionInfo())?.notes.some((n) => n.includes('今日可领')));
  const usedBody = JSON.parse(fake.usedBodies[0] || '{}');
  check('用卡请求带的是卡片自带的幂等号', usedBody.source_type === 'test_card' && usedBody.out_biz_no === 'biz-9001', fake.usedBodies[0]);

  // —— 8. 个人面板：弹窗「设置 >」、侧栏入口、重新加载按钮 ——
  // 面板照应用设置页的排法（2026-12-26 按用户在截图上的批注重做；此前右侧是几张可收起的卡片，与应用自己的设置页不是一回事）：
  // 左边是分类（MiniMax 签到、功能开关、额度源、接续参数），右边是当前这一类——标题、一句说明、一张卡片，卡片里一行一项，
  // 点左边的分类切换，右侧不折叠。打开时先显示签到。这份渲染和 ZCode 设置页里的「个人面板」分组共用（见 9d）
  await evalOn(`document.querySelector('.zcper-ctxpop-more').click()`);
  check('弹窗「设置 >」直达个人面板', await waitFor(3000, () => evalOn(`Boolean(document.querySelector('.zcper-pp-overlay'))`)));
  await evalOn('window.__zcperPersonalPanel?.close?.()');
  const entryOk = await waitFor(8000, () => evalOn(`Boolean(document.querySelector('[data-zcper-entry]'))`));
  check('侧栏「个人面板」入口已挂载', entryOk);
  if (entryOk) await evalOn(`document.querySelector('[data-zcper-entry]').click()`);
  const PP = '.zcper-pp-overlay';
  // 分类项的图标：里面有任何图形（路径、线段都算）就算有
  const dlg = () => evalOn(`(() => { const o = document.querySelector('${PP}'); if (!o) return null; const host = o.querySelector('[data-zcper-section]'); const pane = o.querySelector('.zcper-settings-pane'); return {
    nav: [...o.querySelectorAll('.zcper-settings-nav > button')].map((b) => ({ id: b.getAttribute('data-zcper-nav-item'), text: b.querySelector('span.truncate')?.textContent, on: b.classList.contains('bg-surface-hover') && b.getAttribute('aria-current') === 'page', icon: Boolean(b.querySelector('span svg *')) })),
    section: host?.getAttribute('data-zcper-section') || '', title: host?.querySelector('h2')?.textContent || '', titleCls: host?.querySelector('h2')?.className || '',
    desc: host?.querySelector('h2')?.parentElement?.parentElement?.parentElement?.querySelector('p')?.textContent || '',
    cards: host?.querySelectorAll('.space-y-8 > div').length || 0, rows: host?.querySelectorAll('[data-zcper-row]').length || 0, switches: host?.querySelectorAll('[data-zcper-switch]').length || 0, nums: host?.querySelectorAll('[data-zcper-num]').length || 0,
    scrollable: pane ? pane.scrollHeight > pane.clientHeight + 1 : null,
    clipped: host ? [...host.querySelectorAll('[data-zcper-row], [data-zcper-checkin]')].filter((x) => x.scrollHeight > x.clientHeight + 1).length : null,
    reload: [...o.querySelectorAll('.zcper-pp-head button')].some((b) => b.textContent === '重新加载增强'),
  }; })()`);
  const clickNav = (id) => evalOn(`(() => { const b = document.querySelector('${PP} [data-zcper-nav-item="${id}"]'); if (!b) return false; b.click(); return true; })()`);
  const onNav = (x) => x?.nav.filter((n) => n.on).map((n) => n.id).join(',') || '';
  const dlgOk = await waitFor(5000, async () => { const x = await dlg(); return x && x.title === 'MiniMax 签到' && x.reload; });
  let dd = await dlg();
  check('打开个人面板：左边是四个带图标的分类，右边先显示「MiniMax 签到」这一页（标题加一张卡片），标题栏上有重新加载按钮', dlgOk && dd.nav.map((n) => n.id).join(',') === 'checkin,features,sources,failover' && dd.nav.map((n) => n.text).join(',') === 'MiniMax 签到,功能开关,额度源,接续参数' && dd.nav.every((n) => n.icon) && onNav(dd) === 'checkin' && dd.section === 'checkin' && dd.cards === 1, JSON.stringify(dd));
  // 个人面板里的 MiniMax 签到：签到按钮原来只在 MiniMax 模型的环状弹窗里，模型切到别家时要先切回去。
  // 这里不依赖当前模型，打开面板就能签。按钮和弹窗里是同一个：两步确认、结果顶替状态文字
  const ckState = () => evalOn(`(() => { const r = document.querySelector('${PP} [data-zcper-checkin]'); if (!r) return null; const t = r.querySelector('[data-zcper-checkin-text]'); const b = r.querySelector('.zcper-act-btn'); return { text: t?.textContent || '', cls: t?.className || '', btn: b ? { t: b.textContent, confirm: b.classList.contains('confirm') } : null }; })()`);
  const clickCheckin = () => evalOn(`(() => { const b = document.querySelector('${PP} [data-zcper-checkin] .zcper-act-btn'); if (!b) return false; b.click(); return true; })()`);
  const ckLayout = await evalOn(`(() => { const pane = document.querySelector('${PP} .zcper-settings-pane'); const a = document.querySelector('${PP} [data-zcper-checkin] .zcper-act-btn')?.getBoundingClientRect(); const t = document.querySelector('${PP} [data-zcper-checkin-text]')?.getBoundingClientRect(); const c = pane.getBoundingClientRect(); return { btnVisible: Boolean(a) && a.top >= c.top && a.bottom <= c.bottom && a.height >= 24, btnRightOfText: Boolean(a) && a.left > t.right, sameLine: Boolean(a) && Math.abs((a.top + a.bottom) / 2 - (t.top + t.bottom) / 2) < 10 }; })()`);
  let ck = await ckState();
  check('签到那一行在右侧这一页里：不用滚动就能看到，左边状态、右边签到按钮', ck?.text === '已签 0 天 · 今日可领' && ck.btn?.t === '签到' && ckLayout.btnVisible && ckLayout.btnRightOfText && ckLayout.sameLine, JSON.stringify({ ck, ckLayout }));
  { const shot = await conn.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-personal-panel.png'), Buffer.from(shot.data, 'base64')); }
  await clickCheckin();
  ck = await ckState();
  check('面板里签到第一次点击只进入确认态', ck.btn?.t === '确认签到？' && ck.btn.confirm, JSON.stringify(ck));
  await sleep(600);
  fake.signinClaimed = true; // 签到之后假接口的签到状态改成「今天已领」
  await clickCheckin();
  const ckDone = await waitFor(10000, async () => (await ckState())?.text.includes('签到成功，获得 450 积分'));
  await waitFor(4000, async () => (await ckState())?.btn === null);
  ck = await ckState();
  check('再点一次执行签到：结果显示在这一行，今天已领后按钮消失', ckDone && ck.cls.includes('ok') && ck.btn === null, JSON.stringify(ck));
  // 结果显示期间关掉面板再打开：结果还在，到点照样换成状态文字，不用等下一次数据刷新
  await evalOn(`window.__zcperPersonalPanel?.close?.()`);
  await evalOn(`document.querySelector('[data-zcper-entry]').click()`);
  const reopened = await waitFor(5000, async () => (await ckState())?.text.includes('签到成功，获得 450 积分'));
  await sleep(10600);
  ck = await ckState();
  fake.signinClaimed = false; // 后面的场景还要能签
  check('结果显示期间关掉面板再打开：还是先显示签到这一页，结果还在，停留一小会儿后换成签到状态', reopened && ck.text === '已签 1 天 · 今日已领' && ck.btn === null, JSON.stringify({ reopened, ck }));
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:quota-refresh'))`);
  // 功能开关
  await clickNav('features');
  const featOk = await waitFor(4000, async () => { const x = await dlg(); return x?.switches === 16; });
  dd = await dlg();
  const featRows = JSON.parse(await evalOn(`JSON.stringify([...document.querySelectorAll('${PP} [data-zcper-row^="feature-"]')].map((r) => ({ id: r.getAttribute('data-zcper-row'), label: r.querySelector('.zcper-row-grid > div:first-child > div:first-child')?.textContent || '', state: r.querySelector('[data-zcper-switch]')?.getAttribute('data-state') || '' })))`));
  check('点「功能开关」：右侧换成这一页（标题、说明、一张卡片里 16 个开关），左边只有这一项选中', featOk && dd.section === 'features' && dd.title === '功能开关' && dd.desc.length > 0 && dd.cards === 1 && dd.rows === 16 && dd.switches === 16 && featRows.length === 16 && featRows[0]?.id === 'feature-badge' && featRows[0]?.label === '注入标志' && featRows[1]?.id === 'feature-enhanceMarks' && featRows[1]?.label === '标出增强元素' && featRows[1]?.state === 'unchecked' && onNav(dd) === 'features', JSON.stringify({ dd, firstRows: featRows.slice(0, 3) }));
  const switchLook = await evalOn(`(() => { const on = document.querySelector('${PP} [data-zcper-switch="feature-badge"]'); const off = on.cloneNode(true); off.setAttribute('data-state', 'unchecked'); off.setAttribute('aria-checked', 'false'); on.after(off); const r = on.getBoundingClientRect(); const cs = getComputedStyle; const bg = (el) => cs(el).backgroundColor; const res = { size: [Math.round(r.width), Math.round(r.height)], trackOn: bg(on), trackOff: bg(off), thumbOn: getComputedStyle(on.firstElementChild).backgroundColor, role: on.getAttribute('role') }; off.remove(); return res; })()`);
  check('开关是应用设置条目行里那一种：32×18，选中和未选中两种状态的底色不同，滑块用的是应用配套的字色（深色主题下主色是白色、滑块是黑色）', switchLook.size.join('x') === '32x18' && switchLook.trackOn !== switchLook.trackOff && switchLook.trackOn !== 'rgba(0, 0, 0, 0)' && switchLook.thumbOn === 'rgb(0, 0, 0)' && switchLook.role === 'switch', JSON.stringify(switchLook));
  { const shot = await conn.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-personal-panel-features.png'), Buffer.from(shot.data, 'base64')); }
  // 「个人面板里的 MiniMax 签到」开关（键名 miniMaxQuota）：关掉后签到那一页换成一句说明，打开后回来。开关存成功后才变色
  const clickSw = (key) => evalOn(`(() => { const b = document.querySelector('${PP} [data-zcper-switch="${key}"]'); if (!b) return false; b.click(); return true; })()`);
  const swState = (key) => evalOn(`document.querySelector('${PP} [data-zcper-switch="${key}"]')?.getAttribute('data-state') || ''`);
  const swBefore = await swState('feature-miniMaxQuota');
  await clickSw('feature-miniMaxQuota');
  const swOff = await waitFor(4000, async () => (await swState('feature-miniMaxQuota')) === 'unchecked');
  await clickNav('checkin');
  const offPage = await waitFor(3000, async () => ((await evalOn(`document.querySelector('${PP} [data-zcper-row="checkin-off"]')?.textContent || ''`)).includes('签到已关闭')) && (await ckState()) === null);
  await clickNav('features');
  await clickSw('feature-miniMaxQuota');
  const swBack = await waitFor(4000, async () => (await swState('feature-miniMaxQuota')) === 'checked');
  await clickNav('checkin');
  const onAgain = await waitFor(4000, async () => (await ckState())?.text === '已签 0 天 · 今日可领');
  check('关掉「个人面板里的 MiniMax 签到」开关：开关存成功后才变色，签到那一页换成一句说明；打开后都回来', swBefore === 'checked' && swOff && offPage && swBack && onAgain, JSON.stringify({ swBefore, swOff, offPage, swBack, onAgain }));
  // 额度源
  await clickNav('sources');
  const srcOk = await waitFor(4000, async () => { const x = await dlg(); return x?.rows === 3; });
  dd = await dlg();
  const srcSwitches = await evalOn(`document.querySelectorAll('${PP} [data-zcper-row^="source-"]:not([data-zcper-row="source-add"]) [data-zcper-switch]').length`);
  check('点「额度源」：两个额度源各一行（名称、类型、匹配说明，右边是开关和编辑、删除），末行是添加', srcOk && dd.title === '额度源' && dd.cards === 1 && srcSwitches === 2 && onNav(dd) === 'sources', JSON.stringify(dd));
  { const shot = await conn.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-personal-panel-sources.png'), Buffer.from(shot.data, 'base64')); }
  const editorOpen = (rowSel) => evalOn(`Boolean(document.querySelector('${PP} [${rowSel}] > .zcper-editor'))`);
  const rowButton = (rowSel, text) => evalOn(`(() => { const b = [...document.querySelectorAll('${PP} [${rowSel}] button')].find((x) => x.textContent === ${JSON.stringify(text)}); if (!b) return false; b.click(); return true; })()`);
  await rowButton('data-zcper-row="source-other"', '编辑');
  const opened = await waitFor(2000, () => editorOpen('data-zcper-row="source-other"'));
  const fields = await evalOn(`document.querySelectorAll('${PP} [data-zcper-row="source-other"] > .zcper-editor input').length`);
  const lowEditor = await lowContrast(PP, 'button:not([role="switch"]), .zcper-settings-nav .truncate, [data-zcper-kind], [data-zcper-section] .text-foreground-subtle, .zcper-fld > span');
  await rowButton('data-zcper-row="source-other"', '取消');
  check('点「编辑」：表单在这一行下面展开（自定义源六个输入项），点「取消」收起', opened && fields === 6 && !(await editorOpen('data-zcper-row="source-other"')), JSON.stringify({ opened, fields }));
  check('深色主题下个人面板里的按钮、分类、类型标签、说明文字、表单标签，字色与底色的对比度都不低于 3（此前顶部按钮白底浅字、「MiniMax」标签白底白字）', Array.isArray(lowEditor) && lowEditor.length === 0, JSON.stringify(lowEditor));
  // 添加自定义源：新的一行出现并直接展开表单（接口地址是必填的）；保存后写进配置；删除后回到两个
  await rowButton('data-zcper-row="source-add"', '+ 自定义源');
  const added = await waitFor(5000, async () => (await dlg())?.rows === 4 && (await evalOn(`document.querySelectorAll('${PP} [data-zcper-row^="source-custom-"] > .zcper-editor').length`)) === 1);
  const filled = await evalOn(`(async () => { const ed = document.querySelector('${PP} [data-zcper-row^="source-custom-"] > .zcper-editor'); if (!ed) return 'no-editor'; const set = (label, v) => { const f = [...ed.querySelectorAll('.zcper-fld')].find((x) => x.firstElementChild.textContent === label); const i = f?.querySelector('input'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); }; set('接口地址', 'http://127.0.0.1:9/new'); set('显示名', '新加的源'); [...ed.querySelectorAll('button')].find((b) => b.textContent === '保存').click(); await new Promise((r) => setTimeout(r, 900)); return 'ok'; })()`);
  const cfgSources = JSON.parse(fs.readFileSync(path.join(DATA_ROOT, 'zcode-personal.json'), 'utf8')).quota?.sources || [];
  const newSrc = cfgSources.find((x) => x.endpoint === 'http://127.0.0.1:9/new');
  const newShown = await evalOn(`(() => { const r = document.querySelector('${PP} [data-zcper-row="source-${newSrc?.id}"]'); return r ? { name: r.querySelector('.zcper-row-grid > div:first-child > div:first-child > span:first-child')?.textContent, desc: r.querySelector('.zcper-row-grid > div:first-child > div:nth-child(2)')?.textContent, editor: Boolean(r.querySelector(':scope > .zcper-editor')) } : null; })()`);
  check('点「+ 自定义源」：多出一行并直接展开表单；填接口地址和名称后保存，写进配置，这一行按新内容重画、表单收起', added && newSrc?.name === '新加的源' && newSrc?.kind === 'custom' && newShown?.name === '新加的源' && String(newShown?.desc).includes('http://127.0.0.1:9/new') && newShown?.editor === false, JSON.stringify({ added, filled, newSrc, newShown }));
  await rowButton(`data-zcper-row="source-${newSrc?.id}"`, '删除');
  const removed = await waitFor(4000, async () => { const x = await dlg(); return x?.rows === 3; });
  const afterDel = JSON.parse(fs.readFileSync(path.join(DATA_ROOT, 'zcode-personal.json'), 'utf8')).quota?.sources || [];
  check('点「删除」：这一行消失，配置里也没有了', removed && !afterDel.some((x) => x.endpoint === 'http://127.0.0.1:9/new'), JSON.stringify(afterDel.map((x) => x.id)));
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:quota-refresh'))`);
  // 接续参数
  await clickNav('failover');
  const foOk = await waitFor(4000, async () => { const x = await dlg(); return x?.nums === 3; });
  dd = await dlg();
  const numGeo = JSON.parse(await evalOn(`JSON.stringify((() => { const box = document.querySelector('${PP} .zcper-numbox'); if (!box) return null; const i = box.querySelector('input').getBoundingClientRect(); const u = box.querySelector('.zcper-numbox-unit').getBoundingClientRect(); const col = box.parentElement.getBoundingClientRect(); return { inputFills: Math.abs(i.width - col.width) < 2, unitInside: u.left > i.left && u.right < i.right && Math.abs((u.top + u.bottom) / 2 - (i.top + i.bottom) / 2) < 4 }; })())`));
  const lowFo = await lowContrast(PP, 'button:not([role="switch"]), .zcper-settings-nav .truncate, [data-zcper-section] .text-foreground-subtle, .zcper-numbox-unit');
  check('点「接续参数」：3 个数字项加一段说明；数字输入框占满右侧一列，单位写在输入框里', foOk && dd.title === '接续参数' && dd.cards === 1 && dd.rows === 3 + 1 && numGeo?.inputFills && numGeo.unitInside && Array.isArray(lowFo) && lowFo.length === 0, JSON.stringify({ dd, numGeo, lowFo }));
  // 改接续参数时只写用户改的那一项：此前会把整段连同当时的默认值一起写进配置文件
  const foSaved = await evalOn(`(async () => { const i = document.querySelector('${PP} [data-zcper-num="waitIfResetWithinMin"]'); if (!i) return 'no-input'; i.value = '45'; i.dispatchEvent(new Event('change', { bubbles: true })); await new Promise((r) => setTimeout(r, 700)); return 'ok'; })()`);
  const foAfter = JSON.parse(fs.readFileSync(path.join(DATA_ROOT, 'zcode-personal.json'), 'utf8')).quota?.failover;
  check('个人面板改接续参数时只写改动的那一项，不把其余默认值写进配置', foSaved === 'ok' && JSON.stringify(foAfter) === JSON.stringify({ waitIfResetWithinMin: 45 }), JSON.stringify(foAfter));
  { // 还原：后面的场景各自设置自己需要的接续参数
    const file = path.join(DATA_ROOT, 'zcode-personal.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete cfg.quota.failover;
    fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    await evalOn(`window.dispatchEvent(new CustomEvent('zcper:config-changed'))`);
  }
  // 内容超高时由右侧这一栏滚动，各行不被压扁截掉（此前下面的段会被截掉又滚不到）
  await clickNav('features');
  await sleep(900);
  dd = await dlg();
  check('功能开关这一页超高时右侧可以滚动，各行不被压扁截掉', dd?.scrollable === true && dd?.clipped === 0, JSON.stringify(dd));
  await waitFor(5000, async () => (await contrastWithClass('[data-zcper-smart]', 'active')) != null);
  const smartActiveRatio = await contrastWithClass('[data-zcper-smart]', 'active');
  check('「智能继续」执行中状态是主色底，字色取应用配套给的那个，看得清（深色主题下主色是白色）', smartActiveRatio != null && smartActiveRatio >= 3, String(smartActiveRatio));
  const escClosed = await evalOn(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return !document.querySelector('${PP}'); })()`);
  check('Esc 关闭个人面板', escClosed);

  // —— 9. 推荐卡片原地编排：悬停操作浮现、隐藏、已隐藏栏恢复、置顶 ——
  const actsOk = await waitFor(6000, () => evalOn(`document.querySelectorAll('[data-zcper-cur-host] [data-zcper-card-acts]').length >= 6`));
  check('推荐卡片原地操作浮现', actsOk);
  await evalOn(`document.querySelector('[data-zcper-cur-host] [data-zcper-card-acts] button.hide').click()`);
  const hideOk = await waitFor(5000, () => evalOn(`(() => { const c = document.querySelector('[data-zcper-cur-host]'); const bar = document.querySelector('[data-zcper-hidden-bar]'); return c?.getAttribute('data-zcper-hidden-plugin') === '1' && Boolean(bar) && (bar.textContent || '').includes('已隐藏 1'); })()`));
  check('原地隐藏生效且出现已隐藏栏', hideOk);
  await evalOn(`document.querySelector('[data-zcper-hidden-bar] > button').click()`);
  const restoreOk = await waitFor(5000, () => evalOn(`(() => { const b = [...document.querySelectorAll('[data-zcper-hidden-bar] .row button')].find((x) => x.textContent === '恢复'); if (!b) return false; b.click(); return true; })()`));
  const unhiddenOk = await waitFor(5000, () => evalOn(`(() => { const c = document.querySelector('[data-zcper-cur-host]'); return Boolean(c && !c.hasAttribute('data-zcper-hidden-plugin')); })()`));
  check('已隐藏栏恢复插件', restoreOk && unhiddenOk);
  await evalOn(`(() => { const pins = [...document.querySelectorAll('[data-zcper-cur-host] [data-zcper-card-acts] button.pin')]; if (pins[1]) pins[1].click(); })()`);
  check('原地置顶生效', await waitFor(5000, () => evalOn(`document.querySelectorAll('[data-zcper-pinned-plugin]').length === 1`)));
  const lowCur = await lowContrast('body', '[data-zcper-cur-host] button.pin.on, [data-zcper-cur-host] button.hide'); // 置顶的是第二张卡片，所以全页找
  check('推荐卡片上「已置顶」（主色底）和「隐藏」按钮的字色与底色对比度都不低于 3', Array.isArray(lowCur) && lowCur.length === 0, JSON.stringify(lowCur));

  // —— 9b. 页面闲下来后不应再有持续的节点改动 ——
  // 推荐编排曾每轮扫描都重写按钮文字，触发自己的页面监听再来一轮，每秒改写几十次，
  // 还把别的功能的等待定时器一直重置。这里数一段时间内的节点改动次数。
  await evalOn('window.__mockClosePopup()');
  await sleep(1200); // 等各功能的延迟任务都落地
  const idleMutations = await evalOn(`new Promise((res) => { let n = 0; const o = new MutationObserver((list) => { n += list.length; }); o.observe(document.body, { childList: true, subtree: true }); setTimeout(() => { o.disconnect(); res(n); }, 1500); })`);
  check('页面闲下来后没有持续的节点改动', idleMutations <= 4, `1.5 秒内 ${idleMutations} 次`);

  // —— 9c. 「打开」页：第三方面板的卡片只放在「打开」那一块，「我的面板」是同样式的卡片区块 ——
  // 应用 4.2.1 的「打开」页里，「打开」（内置工具）和「应用插件」两块用同一种卡片。此前按卡片标识找网格，
  // 两块都找到了：两边各多一张克隆卡片、各挂一个「我的面板」区块，「应用插件」里那张还带着克隆源（PDF）的
  // 图标和「启用」按钮（2026-12-25 用户截图指出）。这个功能此前在回归里没有覆盖，模拟页面里也没有「打开」页。
  {
    const cfgFile = path.join(DATA_ROOT, 'zcode-personal.json');
    // 直接改配置文件来设置「我的面板」的条目，再通知页面重读
    const setPinned = async (entries) => {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      cfg.quota = cfg.quota || {};
      cfg.quota.sidebarPanel = { entries };
      fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
      await evalOn(`window.dispatchEvent(new CustomEvent('zcper:config-changed'))`);
      await sleep(900);
    };
    // 打开面板要挂在某个会话上：侧栏里有会话行才注入。模拟页面默认没有会话行，这里临时加一行
    await evalOn(`(() => { const ul = document.createElement('ul'); ul.id = 'open-tab-sessions'; ul.innerHTML = '<li data-task-item-key="/ws/mm:sess_opentab" class="bg-selected">打开页用例的会话</li>'; document.body.append(ul); document.getElementById('open-tab').style.display = 'flex'; return true; })()`);
    await setPinned([]);
    const openState = async () => JSON.parse(await evalOn(`JSON.stringify((() => {
      const tag = (c) => c.hasAttribute('data-zcper-panel') ? 'ours:' + c.getAttribute('data-zcper-panel') : c.hasAttribute('data-zcper-pinned-panel') ? 'mine:' + c.getAttribute('data-zcper-pinned-panel') : c.getAttribute('data-side-pane-open-tab-item');
      const ids = (root) => [...root.querySelectorAll('[data-side-pane-open-tab-item],[data-zcper-panel],[data-zcper-pinned-panel]')].map(tag);
      const tools = document.querySelector('[data-testid="new-tab-tools"]');
      const rec = document.querySelector('[data-testid="side-pane-ui-recommendations"]');
      const sec = document.querySelector('[data-zcper-mypanel]');
      const pillOf = (c) => { const list = c.querySelectorAll(':scope > span[aria-hidden="true"]'); return list[list.length - 1]?.textContent; };
      const info = (c) => { if (!c) return null; const av = c.firstElementChild; const svg = av?.querySelector('svg'); return { title: c.querySelector('span.font-semibold')?.textContent || '', desc: c.querySelector('span.truncate[title]')?.textContent || '', pill: pillOf(c) || '', icon: av?.querySelector('img') ? 'img' : svg ? 'svg' : 'none', iconIsPanel: Boolean(svg?.innerHTML.includes('<rect')), cls: c.className, hoverBtn: c.querySelector('.zcper-pin,.zcper-unpin')?.className || '' }; };
      return {
        tools: ids(tools), rec: ids(rec), myPanels: document.querySelectorAll('[data-zcper-mypanel]').length, mine: sec ? ids(sec) : [],
        afterTools: Boolean(sec && tools.nextElementSibling === sec), title: sec?.querySelector('h2')?.textContent || '',
        titleCls: sec?.querySelector('h2')?.className || '', toolsTitleCls: tools.querySelector('h2').className,
        gridCls: sec?.querySelector('h2')?.parentElement?.nextElementSibling?.className || '', toolsGridCls: tools.querySelector('h2').parentElement.nextElementSibling.className,
        card: info(document.querySelector('[data-testid="new-tab-tools"] [data-zcper-panel]')), pinned: info(document.querySelector('[data-zcper-pinned-panel]')),
        toolCls: tools.querySelector('[data-side-pane-open-tab-item]').className, inRec: rec.querySelectorAll('[data-zcper-panel],[data-zcper-mypanel]').length,
      };
    })())`));
    const injected = await waitFor(8000, async () => (await openState()).tools.includes('ours:tasks'));
    let os = await openState();
    check('「打开」里多一张第三方面板的卡片，排在六个内置工具后面；「应用插件」那一块不被碰，也没有「我的面板」区块', injected && os.tools.length === 7 && os.tools[6] === 'ours:tasks' && os.rec.length === 3 && os.rec.every((x) => !x.includes(':')) && os.inRec === 0 && os.myPanels === 0, JSON.stringify(os));
    check('卡片照内置工具的卡片克隆：图标换成面板图形，名称、说明、右侧的「打开」都对，类名与内置工具的卡片一致，右上角是「加到我的面板」', os.card?.title === '任务面板' && os.card?.desc === 'omo-zcode · 插件面板' && os.card?.pill === '打开' && os.card?.icon === 'svg' && os.card?.iconIsPanel && os.card?.cls === os.toolCls && os.card?.hoverBtn === 'zcper-pin', JSON.stringify(os.card));
    await evalOn(`document.querySelector('[data-zcper-panel] .zcper-pin').click()`);
    const pinned = await waitFor(6000, async () => { const x = await openState(); return x.myPanels === 1 && x.mine.length === 1 && x.mine[0] === 'mine:tasks' && !x.tools.includes('ours:tasks'); });
    os = await openState();
    const savedEntries = JSON.parse(fs.readFileSync(cfgFile, 'utf8')).quota?.sidebarPanel?.entries;
    check('点「加到我的面板」：卡片从「打开」挪到「我的面板」，全页只有这一处；条目写进配置', pinned && savedEntries?.length === 1 && savedEntries[0].id === 'tasks' && savedEntries[0].label === '任务面板', JSON.stringify({ myPanels: os.myPanels, mine: os.mine, tools: os.tools, savedEntries }));
    check('「我的面板」是与「打开」同样式的区块：标题与网格的类名都相同，紧跟在「打开」后面，里面卡片的悬停按钮是「移除」', os.afterTools && os.title === '我的面板' && os.titleCls === os.toolsTitleCls && os.gridCls === os.toolsGridCls && os.pinned?.hoverBtn === 'zcper-unpin' && os.pinned?.pill === '打开', JSON.stringify({ title: os.title, titleCls: os.titleCls, gridCls: os.gridCls, pinned: os.pinned }));
    await evalOn(`document.querySelector('[data-zcper-pinned-panel]').click()`);
    const opened = JSON.parse(await evalOn(`JSON.stringify((window.__fakeOpened || []).at(-1) || null)`));
    check('点「我的面板」里的卡片走应用打开插件面板的接口：提供方、面板、标题、所属会话都对', opened?.pluginId === 'omo-zcode' && opened?.surfaceId === 'tasks' && opened?.title === '任务面板' && opened?.parentSessionId === 'sess_opentab' && opened?.workspacePath === '/ws/mm', JSON.stringify(opened));
    await evalOn(`document.querySelector('[data-zcper-mypanel]').remove()`);
    check('「我的面板」区块被页面重绘冲掉后，几秒内补回', await waitFor(9000, async () => (await openState()).myPanels === 1));
    { // 鼠标停到「我的面板」的卡片上再截图：悬停的「移除」按钮要看得见
      const pt = JSON.parse(await evalOn(`JSON.stringify((() => { const r = document.querySelector('[data-zcper-pinned-panel]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })())`));
      await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
      await sleep(300);
      const shotOpen = await conn.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-open-tab.png'), Buffer.from(shotOpen.data, 'base64'));
      await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
    }
    await evalOn(`document.querySelector('[data-zcper-pinned-panel] .zcper-unpin').click()`);
    const unpinned = await waitFor(6000, async () => { const x = await openState(); return x.myPanels === 0 && x.tools.includes('ours:tasks'); });
    check('点「移除」：区块消失，卡片回到「打开」', unpinned);
    await setPinned([]);
    await evalOn(`(() => { document.getElementById('open-tab-sessions')?.remove(); document.getElementById('open-tab').style.display = 'none'; return true; })()`);
  }

  // —— 9d. 设置页：左侧导航末尾的「个人面板」分组，导航的分组可以按标题折叠 ——
  // 应用 4.2.1 的设置页没有给第三方留扩展位置（导航项、内容区、搜索索引都写在应用代码里）。
  // 「个人面板」是照原生分组克隆的一个分组，放在导航最后，里面的每一项照原生导航项克隆（2026-12-26 按用户在截图上的批注：
  // 它应该是一个分组标题，里面的项和「常规」一样；此前是单个导航项，右侧是几张可收起的卡片）。
  // 点一项，右侧换成这一类的设置页；点回原生分区、分区被搜索框改掉、设置页关掉，都还原；分组或页面被重绘冲掉后补回。
  // 用户要的是「平时只看大类，需要时点开」：四个分组默认收起，只留当前分区所在的那一组展开。
  // 这个功能靠模拟的设置页覆盖（结构照应用包里的代码搭）
  {
    const SP = '[data-testid="settings-page"]';
    // 设置页里可以直接打开我们的一页，不一定先开过个人面板对话框。上面的对话框那一段已经把设置界面的样式表装进页面了，
    // 这里先拿掉它，模拟「这个页面里还没开过对话框」
    const styleRemoved = await evalOn('(() => { const el = document.getElementById("__zcper_settings_style__"); if (!el) return false; el.remove(); return true; })()');
    await evalOn('localStorage.removeItem("zcper:settings-folded"); window.__mockSettings.open(); true');
    const sp = () => evalOn(`(() => { const root = document.querySelector('${SP}'); const cs = (el, p) => getComputedStyle(el).getPropertyValue(p); const group = root.querySelector('[data-zcper-settings-group]'); const items = group ? [...group.querySelectorAll(':scope > [data-zcper-nav-item]')] : []; const active = items.find((b) => b.getAttribute('aria-current') === 'page') || null; const main = root.querySelector('[data-settings-panel-frame] main'); const page = main.querySelector(':scope > [data-zcper-settings-page]'); const native = document.getElementById('settings-native-content'); const breadcrumb = document.getElementById('settings-breadcrumb'); const nativeActive = root.querySelector('aside nav button[data-settings-section-nav][aria-current="page"]'); const prev = group?.previousElementSibling || null; const h2 = page?.querySelector('h2'); const nativeTitle = document.getElementById('settings-native-title');
      return {
        groups: [...root.querySelectorAll('aside nav div[role="group"]')].map((g) => ({ id: g.getAttribute('data-zcper-group'), title: g.firstElementChild.textContent, aria: g.firstElementChild.getAttribute('aria-expanded'), visible: [...g.querySelectorAll(':scope > button')].filter((b) => cs(b, 'display') !== 'none').length, total: g.querySelectorAll(':scope > button').length })),
        ours: Boolean(group), oursLast: group ? group.parentElement.lastElementChild === group : null, groupSame: Boolean(group && prev) && group.className === prev.className, title: group?.firstElementChild.textContent || '', titleSame: Boolean(group && prev) && group.firstElementChild.className === prev.firstElementChild.className,
        items: items.map((b) => { const r = b.getBoundingClientRect(); return { id: b.getAttribute('data-zcper-nav-item'), text: b.querySelector('span.truncate')?.textContent, h: Math.round(r.height), icon: Boolean(b.querySelector('span svg *')), native: b.hasAttribute('data-settings-section-nav') || b.hasAttribute('data-testid') }; }),
        itemH: Math.round(root.querySelector('aside nav button[data-settings-section-nav]')?.getBoundingClientRect().height || 0),
        activeId: active?.getAttribute('data-zcper-nav-item') || '', activeCls: active ? active.classList.contains('bg-surface-hover') : null,
        page: Boolean(page), pageSection: page?.getAttribute('data-zcper-settings-page') || '', pageTitle: h2?.textContent || '', pageTitleSame: Boolean(h2 && nativeTitle) && h2.className === nativeTitle.className, styleBack: Boolean(document.getElementById('__zcper_settings_style__')), pageContainer: page ? cs(page, 'container-type') : null, rows: page?.querySelectorAll('[data-zcper-row]').length || 0, switches: page?.querySelectorAll('[data-zcper-switch]').length || 0, pageInMain: page ? page.parentElement === main : null, gap: page ? cs(page, 'row-gap') : null, pad: page ? cs(page, 'padding-left') : null, nativePad: native ? cs(native, 'padding-left') : null,
        on: root.hasAttribute('data-zcper-settings-active'), native: native ? cs(native, 'display') : null, breadcrumb: breadcrumb ? cs(breadcrumb, 'display') : null, crumb: root.querySelector('[data-zcper-settings-crumb]')?.textContent || '', nativeActiveBg: nativeActive ? cs(nativeActive, 'background-color') : null,
      }; })()`);
    const clickItem = (id) => evalOn(`(() => { const b = document.querySelector('${SP} [data-zcper-settings-group] [data-zcper-nav-item="${id}"]'); if (!b) return false; b.click(); return true; })()`);
    const clickTitle = (id) => evalOn(`(() => { const t = document.getElementById('settings-sidebar-group-${id}'); if (!t) return false; t.click(); return true; })()`);
    const hasGroup = await waitFor(8000, async () => (await sp())?.ours);
    const foldedByDefault = await waitFor(4000, async () => (await sp()).groups.map((g) => g.visible).join(',') === '8,0,0,0');
    let x = await sp();
    check('打开设置页：导航最后多一个「个人面板」分组，标题和容器的类名与原生分组相同；里面的五项照原生导航项克隆（带图标、不带原生的标识），', hasGroup && x.oursLast && x.groupSame && x.titleSame && x.title === '个人面板' && x.items.map((i) => i.id).join(',') === 'checkin,features,sources,failover,maintenance' && x.items.map((i) => i.text).join(',') === 'MiniMax 签到,功能开关,额度源,接续参数,维护' && x.items.every((i) => i.icon && !i.native), JSON.stringify({ oursLast: x.oursLast, groupSame: x.groupSame, titleSame: x.titleSame, title: x.title, items: x.items }));
    check('四个分组默认全部收起，只有当前分区所在的「基础设置」展开', foldedByDefault && x.groups.every((g) => g.aria === (g.id === 'basics' ? 'true' : 'false')), JSON.stringify(x.groups));
    await clickTitle('zcper');
    const expanded = await waitFor(3000, async () => (await sp()).groups.find((g) => g.id === 'zcper')?.visible === 5);
    x = await sp();
    check('点「个人面板」分组标题：展开，里面是五项，每一项与原生导航项同样高', expanded && x.items.every((i) => i.h === x.itemH && i.h > 0), JSON.stringify({ items: x.items.map((i) => [i.id, i.h]), itemH: x.itemH }));
    await clickItem('sources');
    const onPage = await waitFor(4000, async () => { const y = await sp(); return y.page && y.rows === 3; });
    x = await sp();
    check('点「额度源」：右侧换成这一类的设置页（标题、说明、一张卡片里三个条目），排布与原生分区相同（标题的类名、间距、内边距）；原生内容不显示', onPage && x.on && x.pageSection === 'sources' && x.pageTitle === '额度源' && x.pageTitleSame && x.pageInMain && x.gap === '32px' && x.pad === x.nativePad && x.native === 'none', JSON.stringify(x));
    // 原生选中项的底色有 150 毫秒的过渡，等它褪成透明
    await waitFor(2500, async () => (await sp()).nativeActiveBg === 'rgba(0, 0, 0, 0)');
    x = await sp();
    check('没开过个人面板对话框也能在设置页里打开我们的一页：设置界面的样式表自己装上（数字项、编辑表单的排布靠它）', styleRemoved && x.styleBack && x.pageContainer === 'inline-size', JSON.stringify({ styleRemoved, styleBack: x.styleBack, pageContainer: x.pageContainer }));
    check('这一项是选中样式，其余四项和原生选中项都不高亮；「个人面板」分组展开着；标题栏换成「个人面板 › 额度源」', x.activeId === 'sources' && x.activeCls === true && x.items.length === 5 && x.groups.find((g) => g.id === 'zcper')?.visible === 5 && x.breadcrumb === 'none' && x.crumb === '个人面板额度源' && x.nativeActiveBg === 'rgba(0, 0, 0, 0)', JSON.stringify({ a: x.activeId, b: x.activeCls, c: x.breadcrumb, d: x.crumb, e: x.nativeActiveBg }));
    const lowPage = await lowContrast('[data-zcper-settings-page]', 'button:not([role="switch"]), [data-zcper-kind], .text-foreground-subtle'); // 开关里没有文字，不按文字量
    const ratios = await evalOn(`(() => { const measure = ${CONTRAST_FN}; const g = document.querySelector('${SP} [data-zcper-settings-group]'); return { on: Math.round(measure(g.querySelector('[data-zcper-nav-item="sources"] span.truncate')) * 100) / 100, off: Math.round(measure(g.querySelector('[data-zcper-nav-item="features"] span.truncate')) * 100) / 100, title: Math.round(measure(g.firstElementChild) * 100) / 100 }; })()`);
    check('设置页里我们的页面、导航项和分组标题的文字对比度都不低于 3', Array.isArray(lowPage) && lowPage.length === 0 && ratios.on >= 3 && ratios.off >= 3 && ratios.title >= 3, JSON.stringify({ lowPage, ratios }));
    { const shot = await conn.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-settings-page.png'), Buffer.from(shot.data, 'base64')); }
    await clickItem('features');
    const onFeat = await waitFor(4000, async () => { const y = await sp(); return y.pageSection === 'features' && y.switches === 16; });
    x = await sp();
    const featRows = JSON.parse(await evalOn(`JSON.stringify([...document.querySelectorAll('${SP} [data-zcper-settings-page="features"] [data-zcper-row^="feature-"]')].map((r) => ({ id: r.getAttribute('data-zcper-row'), label: r.querySelector('.zcper-row-grid > div:first-child > div:first-child')?.textContent || '', state: r.querySelector('[data-zcper-switch]')?.getAttribute('data-state') || '' })))`));
    check('点「功能开关」：右侧换成这一页（16 个开关），选中项跟着换', onFeat && x.activeId === 'features' && x.pageTitle === '功能开关' && x.switches === 16 && featRows.length === 16 && featRows[0]?.id === 'feature-badge' && featRows[0]?.label === '注入标志' && featRows[1]?.id === 'feature-enhanceMarks' && featRows[1]?.label === '标出增强元素' && featRows[1]?.state === 'unchecked', JSON.stringify({ a: x.activeId, b: x.switches, firstRows: featRows.slice(0, 3) }));
    await clickItem('maintenance');
    check('点「维护」：这一页是「重新加载增强」一行', await waitFor(4000, async () => { const y = await sp(); return y.pageSection === 'maintenance' && y.rows === 1; }));
    // 点回原生导航项
    await evalOn(`document.querySelector('${SP} button[data-settings-section-nav="memory"]').click(); true`);
    const restored = await waitFor(4000, async () => { const y = await sp(); return !y.on && !y.page; });
    x = await sp();
    check('点原生导航项：我们的页面撤掉，原生内容和面包屑恢复，我们的项都不再选中', restored && x.native !== 'none' && x.breadcrumb !== 'none' && x.activeId === '' && x.crumb === '', JSON.stringify({ a: x.native, b: x.breadcrumb, c: x.activeId }));
    // 分区变了之后，分组的收起状态由一个 300 毫秒的延迟任务重新摆
    check('跳进一个收起的分组（记忆属于「Agent 能力」）：那个分组自动展开', await waitFor(4000, async () => (await sp()).groups.find((g) => g.id === 'agentCapabilities')?.visible === 10), JSON.stringify((await sp()).groups));
    // 再点我们的一项，然后不经过导航点击、直接改分区（搜索框里选一项就是这样）
    await clickItem('sources');
    await waitFor(3000, async () => (await sp())?.rows === 3);
    await evalOn(`window.__mockSettings.setSection('general'); true`);
    check('分区被搜索框改掉：我们的页面撤掉', await waitFor(4000, async () => { const y = await sp(); return !y.on && !y.page; }));
    // 再点一项，把分组和正文手动删掉，模拟应用重绘
    await clickItem('sources');
    await waitFor(3000, async () => (await sp())?.rows === 3);
    await evalOn(`document.querySelector('${SP} [data-zcper-settings-group]').remove(); true`);
    check('分组被应用重绘冲掉：几秒内补回，选中的那一页还在', await waitFor(6000, async () => { const y = await sp(); return y.ours && y.oursLast && y.on && y.page && y.activeId === 'sources' && y.items.length === 5; }));
    await evalOn(`(() => { document.querySelector('${SP} [data-settings-panel-frame] main').replaceChildren(); return true; })()`);
    check('正文被应用重画（我们的页面没了）：几秒内重画回来', await waitFor(6000, async () => { const y = await sp(); return y.page && y.rows === 3 && y.on; }));
    // 我们的一页选着时收起「个人面板」分组：页面不动
    await clickTitle('zcper');
    await sleep(400);
    x = await sp();
    const stored = JSON.parse(await evalOn(`localStorage.getItem('zcper:settings-folded')`) || 'null');
    check('我们的页面选着时点分组标题：页面不动，这一组收起、aria-expanded 变为否，状态记进本地存储', x.on && x.page && x.groups.find((g) => g.id === 'zcper')?.visible === 0 && x.groups.find((g) => g.id === 'zcper')?.aria === 'false' && Array.isArray(stored) && stored.includes('zcper'), JSON.stringify({ a: x.on, b: x.page, g: x.groups, stored }));
    await evalOn(`document.getElementById('settings-sidebar-group-zcper').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); true`);
    await sleep(400);
    check('键盘回车也能展开分组', (await sp()).groups.find((g) => g.id === 'zcper')?.visible === 5);
    // 关掉设置页再打开：我们的页面、面包屑和选中标记都清掉；分组还在
    await evalOn('window.__mockSettings.close(); window.__mockSettings.setSection("usage"); true');
    const closed = await waitFor(4000, async () => { const y = await sp(); return !y.on && !y.page; });
    const cleared = await evalOn(`(() => { const root = document.querySelector('${SP}'); return !root.querySelector('[data-zcper-settings-crumb]') && !root.hasAttribute('data-zcper-settings-section'); })()`);
    check('设置页关掉：我们的页面、面包屑和选中标记都清掉', closed && cleared);
    await evalOn('window.__mockSettings.open(); true');
    const reopenedOk = await waitFor(7000, async () => { const y = await sp(); return y.ours && y.oursLast && !y.on; });
    x = await sp();
    check('再打开设置页：「个人面板」分组还在导航最后，没有带着上次的选中状态', reopenedOk && x.activeId === '' && x.items.length === 5, JSON.stringify({ a: x.activeId, b: x.items.length }));
    await evalOn('window.__mockSettings.close(); true');
    await sleep(600);
  }

  // 改会话策略与接续参数（按顶层键合并，只提交接续这一段）
  const setPolicy = (patch) => evalOn(`(async () => {
    const b = window.__ZCODE_PERSONAL__;
    const r = await fetch(b.helperUrl + '/config', { method: 'POST', headers: { 'x-zcper-token': b.token, 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify({ quota: patch }))} });
    window.dispatchEvent(new CustomEvent('zcper:config-changed'));
    return r.ok;
  })()`);
  const refreshQuota = () => evalOn(`(() => { window.dispatchEvent(new CustomEvent('zcper:quota-refresh')); return true; })()`);
  // 智能继续不靠输入区：它隔一会儿把启用了策略的会话看一遍（读应用自己的会话索引），会话因额度用完停下时
  // 经应用的会话接口发「继续」。回归里：
  // - scan() 让它立刻看一遍（平时每 10 秒一遍）
  // - cutByQuota(会话) 让一个会话因额度用完停下。智能继续只接续「有窗口看着它停下」的出错，
  //   所以这里先让会话正常存在着（上一回合跑完了）、让智能继续看到它一眼，再在索引里写进 error 和出错原因
  //   （真实应用在回合失败时写），模拟页面里这个会话的回合也停下
  // - stopBeforeWatched(会话) 造一个「智能继续没在看着的时候就已经停下」的会话：直接写进出错记录，之前没有任何查看看到过它
  // - settleTurn(会话) 等接续出来的那一回合在模拟页面里自己结束，再把索引里的状态写成应用会写的样子
  const scan = () => evalOn('window.__zcperFailover.scan().then(() => true)');
  const phaseOf = (session) => evalOn(`JSON.stringify(window.__zcperFailover.status()[${JSON.stringify(session)}] || null)`);
  const stateOf = async (session) => JSON.parse(await phaseOf(session));
  const sentOf = (session) => evalOn(`Number((window.__fakeTasks.sent[${JSON.stringify(session)}] || []).length)`);
  const MM = 'minimax/MiniMax-M4';
  const GLM = 'account:bigmodel-individual-coding-plan';
  const GLM_REF = `${GLM}/GLM-5.4`;
  const register = (session, { workspacePath = '/ws/mm', model = MM, running = false } = {}) => evalOn(`(() => { window.__fakeTasks.register(${JSON.stringify(session)}, { workspacePath: ${JSON.stringify(workspacePath)}, model: ${JSON.stringify(model)}, running: ${JSON.stringify(running)} }); return true; })()`);
  const eventOf = (error) => /request=(\S+)/.exec(error.detail)[1];
  const policyReady = (session) => waitFor(6000, () => evalOn(`window.__zcperFailover.policyFor(${JSON.stringify(session)}) !== null`));
  // 策略先开着，会话这时候才因额度用完停下：先看到它一眼，再写下出错记录
  const cutByQuota = async (session, { workspacePath = '/ws/mm', model = MM, title = session, error = quotaError() } = {}) => {
    if (!(await policyReady(session))) throw new Error(`页面没有读到会话 ${session} 的策略`);
    setTask(session, { status: 'completed', model, workspacePath, title });
    await register(session, { workspacePath, model });
    // 看一遍之后确认页面确实记下了「这个会话这时候没停在额度上」。scan() 碰上正在进行的查看会被略过，
    // 略过了就再等到下一遍把它记下；不然接下来写进出错记录，会被当成「没看着它停下」
    const seenIdle = await waitFor(12000, async () => {
      await scan();
      return (await evalOn(`String(window.__zcperFailover.sessions().baseline[${JSON.stringify(session)}] === null)`)) === 'true';
    });
    if (!seenIdle) throw new Error(`页面一直没有看到会话 ${session} 没停在额度上的样子`);
    setTask(session, { status: 'error', model, workspacePath, title, lastError: error });
    await scan();
    return error;
  };
  const cutGlm = (session, opts = {}) => cutByQuota(session, { workspacePath: '/ws/glm', model: GLM_REF, ...opts });
  // 智能继续没在看着的时候就已经停下的会话（脚本启动前停下、或者停下之后才打开策略）：索引里直接是出错记录，
  // 之前的查看从没看到过这个会话。用完要调 scan() 让页面看到它
  const stopBeforeWatched = async (session, { workspacePath = '/ws/mm', model = MM, error = quotaError() } = {}) => {
    if (!(await policyReady(session))) throw new Error(`页面没有读到会话 ${session} 的策略`);
    setTask(session, { status: 'error', model, workspacePath, title: session, lastError: error });
    await register(session, { workspacePath, model });
    return error;
  };
  const settleTurn = async (session, status = 'completed') => {
    await waitFor(5000, () => evalOn(`window.__fakeTasks.sessions[${JSON.stringify(session)}]?.running === false`));
    idxDb.prepare('UPDATE tasks SET task_status = ? WHERE task_id = ?').run(status, session);
  };
  // 以另一个窗口的身份经后台服务排队、用掉一次重置、交还。后台服务分不清请求来自哪个窗口，
  // 所以这样就能模拟「别的窗口已经重置过了」
  const otherWindowReset = (target, label) => evalOn(`(async () => {
    const b = window.__ZCODE_PERSONAL__;
    const call = (route, body) => fetch(b.helperUrl + route, { method: 'POST', headers: { 'x-zcper-token': b.token, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const begun = await call('/action/reset-begin', { ...${JSON.stringify(target)}, session: 'sess-other-window' });
    if (!begun.grant) return begun;
    await call('/action/reset-end', { ...${JSON.stringify(target)}, ticket: begun.ticket, used: true, label: ${JSON.stringify(label)}, session: 'sess-other-window' });
    return begun;
  })()`);
  // 同理，模拟「别的窗口在处理这个会话」：它先登记（fresh 为真表示那个窗口看着这趟出错发生；release 为真表示
  // 它登记完就没有下文了，相当于窗口关了）；finish 为真时再报告这一趟处理完了（sent 表示那边发过继续）
  const otherWindowClaim = (session, event, { finish = false, sent = false, fresh = false, release = false } = {}) => evalOn(`(async () => {
    const b = window.__ZCODE_PERSONAL__;
    const call = (route, body) => fetch(b.helperUrl + route, { method: 'POST', headers: { 'x-zcper-token': b.token, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const begun = await call('/action/continue-claim', { session: ${JSON.stringify(session)}, event: ${JSON.stringify(event)}, fresh: ${JSON.stringify(fresh)} });
    if (!begun.grant) return begun;
    if (${JSON.stringify(finish)}) await call('/action/continue-done', { session: ${JSON.stringify(session)}, ticket: begun.ticket, event: ${JSON.stringify(event)}, sent: ${JSON.stringify(sent)}, note: '那边发的继续' });
    else if (${JSON.stringify(release)}) await call('/action/continue-release', { session: ${JSON.stringify(session)}, ticket: begun.ticket, event: ${JSON.stringify(event)} });
    return begun;
  })()`);
  // 这一段里两处等待时长缩短：「先让显示它的窗口处理」的那段时间、「没做成隔多久再试」的间隔（平时 15 秒、60 秒）
  await evalOn('window.__zcperFailover.tune({ foreignGraceMs: 0, retryMs: 1200 }); true');

  // —— 9b. 重置锁：多个窗口之间只能有一个窗口重置（后台服务里的逻辑，不经过页面） ——
  {
    const lock = createResetLock({ cooldownMs: 400, leaseMs: 250, waitMs: 1500, stepMs: 20 });
    const first = await lock.begin('k', 'sess-a');
    check('重置锁：先来的窗口拿到锁', first.grant === true && typeof first.ticket === 'string');
    const queued = lock.begin('k', 'sess-b'); // 不等它：它应该排在后面
    await realSleep(80);
    check('重置锁：别的窗口正在重置时，后来的窗口排着等，锁仍在先来的窗口手里', lock.holder('k')?.ticket === first.ticket);
    lock.end('k', first.ticket, { used: true, label: '一次重置卡', session: 'sess-a' });
    const second = await queued;
    check('重置锁：前面的窗口用掉了重置，排队的窗口不会被授权，只会被告知「已经重置过」', second.grant === false && second.reason === 'already-reset' && second.label === '一次重置卡' && second.session === 'sess-a', JSON.stringify(second));
    const third = await lock.begin('k', 'sess-c');
    check('重置锁：台账期内再来排队的窗口同样只被告知「已经重置过」', third.grant === false && third.reason === 'already-reset');
    await realSleep(450);
    const fourth = await lock.begin('k', 'sess-d');
    check('重置锁：过了台账期可以重新申请', fourth.grant === true, JSON.stringify(fourth));
    lock.end('k', 'not-the-ticket', { used: false });
    check('重置锁：票据不对的交还不生效，锁还在原窗口手里', lock.holder('k')?.ticket === fourth.ticket);
    await realSleep(280);
    const fifth = await lock.begin('k', 'sess-e');
    check('重置锁：持有它的窗口一直不交还（窗口中途关了），锁到期后自动作废', fifth.grant === true, JSON.stringify(fifth));
    lock.end('k', fifth.ticket, { used: false });
    const sixth = await lock.begin('k', 'sess-f');
    lock.end('k', sixth.ticket, { used: false });
    const seventh = await lock.begin('k', 'sess-g');
    check('重置锁：没做成重置就交还，后面的窗口照常拿到锁', sixth.grant === true && seventh.grant === true);
    lock.end('k', seventh.ticket, { used: false });
    lock.record('k', { label: '一次重置卡' }); // 使用者在弹窗里手动用卡
    const manual = await lock.begin('k', 'sess-h');
    check('重置锁：手动用卡也记账，正在准备自动重置的窗口不会再重置一次', manual.grant === false && manual.reason === 'already-reset' && manual.label === '一次重置卡');
    const quick = createResetLock({ waitMs: 120, stepMs: 20 });
    const x = await quick.begin('k2', 'x');
    const y = await quick.begin('k2', 'y');
    check('重置锁：前面的窗口迟迟不交还，等满之后明确告知「正忙」，不授权', x.grant === true && y.grant === false && y.reason === 'busy', JSON.stringify(y));
    quick.end('k2', x.ticket, { used: false });
  }

  // —— 9b′. 接续登记：同一个会话的同一趟出错只让一个窗口处理（后台服务里的逻辑，不经过页面） ——
  {
    const claim = createContinueClaim({ leaseMs: 250, keepMs: 600 });
    const a = claim.claim('sess-a', 'err-1');
    check('接续登记：先来的窗口拿到登记', a.grant === true && typeof a.ticket === 'string');
    const b = claim.claim('sess-a', 'err-1');
    check('接续登记：别的窗口正在处理时，后来的窗口被告知「正忙」，并知道那份登记最晚到什么时候', b.grant === false && b.reason === 'busy' && b.expiresAt > Date.now(), JSON.stringify(b));
    check('接续登记：票据不对的续期不生效；持有者续期后登记还在', claim.renew('sess-a', 'not-the-ticket') === false && claim.renew('sess-a', a.ticket) === true && claim.holder('sess-a')?.ticket === a.ticket);
    await realSleep(320);
    const c = claim.claim('sess-a', 'err-1');
    check('接续登记：持有它的窗口一直不续期（窗口中途关了），登记到期后自动作废，别的窗口可以接手', c.grant === true, JSON.stringify(c));
    check('接续登记：原来的窗口这时再续期已经不生效', claim.renew('sess-a', a.ticket) === false);
    claim.release('sess-a', c.ticket);
    const d = claim.claim('sess-a', 'err-1');
    check('接续登记：这次没做成、只撤掉登记的，不记「已处理」，后面的窗口照常拿到登记', d.grant === true && claim.finished('sess-a') === null, JSON.stringify(d));
    claim.finish('sess-a', d.ticket, { event: 'err-1', sent: true, note: '已发继续' });
    const e = claim.claim('sess-a', 'err-1');
    check('接续登记：这一趟出错已经发过继续的，再来登记直接被告知「已处理」，带上处理结果', e.grant === false && e.reason === 'done' && e.sent === true && e.note === '已发继续', JSON.stringify(e));
    const f = claim.claim('sess-a', 'err-2');
    check('接续登记：同一个会话的新一趟出错与处理过的那趟不同，照常拿到登记', f.grant === true, JSON.stringify(f));
    claim.release('sess-a', f.ticket);
    check('接续登记：会话编号不合规的不登记', claim.claim('', 'x').grant === false && claim.claim('s'.repeat(201), 'x').reason === 'bad-session');
    await realSleep(650);
    check('接续登记：「已处理」的记录保留一阵就不再拦着，免得应用重启之后同一趟出错永远没人管', claim.claim('sess-a', 'err-1').grant === true);
    const g = createContinueClaim({ leaseMs: 250, keepMs: 600 });
    const g1 = g.claim('sess-s', 'err-9');
    g.release('sess-s', g1.ticket);
    check('接续登记：没有窗口看着它发生的出错，来登记时被告知「没有窗口看到过」', g1.grant === true && g1.known === false, JSON.stringify(g1));
    const g2 = g.claim('sess-s', 'err-9', { fresh: true });
    const g2b = g.claim('sess-s', 'err-9'); // 排在后面的窗口
    g.release('sess-s', g2.ticket);
    const g3 = g.claim('sess-s', 'err-9');
    check('接续登记：有窗口看着它发生（登记时带 fresh）之后，别的窗口再来登记就知道「有窗口看到过」，可以接手', g2.known === true && g2b.known === true && g3.grant === true && g3.known === true, JSON.stringify({ g2, g2b, g3 }));
    g.release('sess-s', g3.ticket);
    const g4 = g.claim('sess-s', 'err-10');
    check('接续登记：「看到过」只对那一趟出错有效，新的一趟出错要重新有窗口看着', g4.known === false, JSON.stringify(g4));
    await realSleep(650);
    const g5 = g.claim('sess-s', 'err-9');
    check('接续登记：「看到过」的记录保留一阵就过期', g5.known === false, JSON.stringify(g5));
  }

  // —— 9c. 账号下没有重置卡、或卡列表没读回来 ——
  // 真机上出现过账号没有卡时弹窗里什么都没有，用户以为重置功能没了。没有卡、读取失败都要说出来。
  const savedCards = fake.cards;
  // 自动重置那一段给主栏输入区临时换一个会话编号（悬停说明和按钮跟着这个会话走）
  const setMmSession = async (id) => {
    await evalOn(`(() => { document.getElementById('composer-main').closest('[data-session-id]').setAttribute('data-session-id', ${JSON.stringify(id)}); return true; })()`);
    await scan();
  };
  await setMmSession('sess-mm9c');
  await evalOn('window.__mockClosePopup()');
  check('重新打开主栏的弹窗', await openRing('ring', '重置卡'));
  fake.cards = [];
  await refreshQuota();
  const noneOk = await waitFor(8000, async () => ((await sectionInfo())?.badges || []).some((b) => b.t === '暂无重置卡' && b.inHead && b.afterTitle));
  const noneInfo = await sectionInfo();
  check('账号没有重置卡时，标题行显示「暂无重置卡」，不另占一行', noneOk && noneInfo.badges.length === 1 && !noneInfo.btns.some((b) => b.t.includes('重置')), JSON.stringify(noneInfo?.badges));
  { const s = await conn.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-popup-no-cards.png'), Buffer.from(s.data, 'base64')); }
  fake.cards = savedCards;
  fake.used.clear(); // 让窗口额度回到 0，后面自动重置的场景用得上
  fake.resetListError = '模拟故障';
  await refreshQuota();
  const errOk = await waitFor(8000, async () => ((await sectionInfo())?.badges || []).some((b) => b.t === '重置卡读取失败' && b.inHead));
  const errTitle = await evalOn(`document.querySelector('${SEC} .zcper-ctxpop-badge.empty')?.title || ''`);
  check('卡列表读取失败时，标题行说明读取失败，悬停提示里有原因', errOk && errTitle.includes('模拟故障'), errTitle);
  // 上次没读回来不等于没有卡：悬停说明里写明是读取失败；真到执行时会再取一次，取到了就照常重置
  fake.resetListError = null; // 接口恢复，但页面手里的还是带错误的那份数据
  const descErr = await evalOn(`(async () => JSON.stringify(await window.__zcperFailover.describe('sess-mm9c')))()`);
  check('卡列表读取失败时，悬停说明写的是读取失败和原因，不是「没有卡」', /读取失败/.test(descErr) && /模拟故障/.test(descErr), descErr);
  await setPolicy({ sessionPolicies: { 'sess-mm9c': { enabled: true, useReset: true } } });
  const useBefore9c = fake.hits.resetUse;
  await cutByQuota('sess-mm9c', { title: '九丙会话' });
  const contErrOk = await waitFor(15000, async () => (await stateOf('sess-mm9c'))?.phase === 'continued');
  const contErrNote = String((await stateOf('sess-mm9c'))?.note || '');
  const lastUseBody = JSON.parse(fake.usedBodies.at(-1) || '{}');
  const sent9c = await evalOn(`JSON.stringify(window.__fakeTasks.sent['sess-mm9c'] || [])`);
  check('执行时先重新取卡列表，取到了就照常用最早到期的那张，再把「继续」发给这个会话', contErrOk && fake.hits.resetUse === useBefore9c + 1 && lastUseBody.out_biz_no === 'biz-9001' && sent9c === JSON.stringify(['继续']), JSON.stringify({ note: contErrNote, body: lastUseBody, sent: sent9c }));
  await settleTurn('sess-mm9c');
  await setPolicy({ sessionPolicies: { 'sess-mm9c': { enabled: false } } });
  await setMmSession('sess-mm');
  check('接口恢复后弹窗重新显示可用的重置卡', await waitFor(8000, async () => ((await sectionInfo())?.badges || []).some((b) => b.t.startsWith('重置卡 1 张'))));
  await evalOn('window.__mockClosePopup()');

  // —— 9e. 没因额度用完停下的会话不碰：接续与否看应用记下的停下原因，不看眼下的额度 ——
  // 额度是零，但这几个会话不是因额度用完停下的：正常跑完的、使用者手动停下的、网络超时出错的、已经归档的
  const quiet = ['sess-mm-done', 'sess-mm-neterr', 'sess-mm-stopped', 'sess-mm-archived'];
  await setPolicy({ sessionPolicies: Object.fromEntries(quiet.map((k) => [k, { enabled: true }])) });
  const untouchedBefore = fake.hits.resetUse;
  setTask('sess-mm-done', { status: 'completed', model: MM });
  setTask('sess-mm-neterr', { status: 'error', model: MM, lastError: { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Cannot connect to API: Connect Timeout Error', attribution: { source: 'network', reason: 'timeout' } } });
  setTask('sess-mm-stopped', { status: 'interrupted', model: MM });
  setTask('sess-mm-archived', { status: 'error', model: MM, archived: 1, lastError: quotaError() });
  await scan();
  await sleep(400);
  const untouched = JSON.parse(await evalOn(`JSON.stringify(Object.keys(window.__zcperFailover.status()).filter((k) => ${JSON.stringify(quiet)}.includes(k)))`));
  const untouchedSent = (await Promise.all(quiet.map(sentOf))).reduce((a, b) => a + b, 0);
  check('额度为零，但正常跑完的、手动停下的、网络超时出错的、已归档的会话都不接续、不重置', untouched.length === 0 && untouchedSent === 0 && fake.hits.resetUse === untouchedBefore, JSON.stringify(untouched));
  // 后台接口：按会话编号读应用索引里的状态（出错原因、模型、工作区）
  const statesApi = JSON.parse(await evalOn(`(async () => { const b = window.__ZCODE_PERSONAL__; const r = await fetch(b.helperUrl + '/zcode/task-states?ids=sess-mm-neterr,sess-mm-archived,sess_不存在', { headers: { 'x-zcper-token': b.token } }); return JSON.stringify(await r.json()); })()`));
  check('后台接口按会话编号给出索引里的状态：出错原因的归类、状态码、模型、工作区、是否归档',
    statesApi.tasks?.['sess-mm-neterr']?.status === 'error' && statesApi.tasks['sess-mm-neterr'].lastError?.reason === 'timeout' && statesApi.tasks['sess-mm-neterr'].model === MM
    && statesApi.tasks?.['sess-mm-archived']?.archived === true && statesApi.tasks['sess-mm-archived'].lastError?.reason === 'rate_limited' && statesApi.tasks['sess-mm-archived'].lastError?.statusCode === 429
    && statesApi.tasks['sess-mm-archived'].workspacePath === '/ws/mm' && statesApi.tasks['sess-mm-archived'].updatedAt > 0 && Object.keys(statesApi.tasks).length === 2, JSON.stringify(statesApi));
  await setPolicy({ sessionPolicies: Object.fromEntries(quiet.map((k) => [k, { enabled: false }])) });

  // —— 10. 仪表盘额度卡片：保留签到与重置入口 ——
  await evalOn('window.__mockClosePopup()');
  await evalOn('window.__zcperDashboard?.open?.()');
  const dashOk = await waitFor(6000, () => evalOn(`(() => { const c = document.querySelector('.zcper-dash-cell[data-zcper-widget-type="quota"]'); if (!c) return false; const btns = [...c.querySelectorAll('.zcper-act-btn')].map((b) => b.textContent); return (c.textContent || '').includes('MiniMax') && btns.includes('签到') && btns.includes('重置') && (c.textContent || '').includes('重置卡 1 张'); })()`));
  check('仪表盘额度卡片带签到与重置卡入口', dashOk);
  await evalOn('window.__zcperDashboard?.close?.()');

  // —— 10b. 账号套餐（智谱）：额度用尽时，「智能继续」经应用自带的服务用掉一次重置额度并继续 ——
  // 真实应用里 usageStatsService 挂在组件树的上下文里，调用经主进程带账号凭证去请求；
  // 模拟页面里放了一个结构相同的假服务，记录每次调用的参数是否正确。
  // 「继续」经应用的会话接口发给会话本身（zcodeTaskService，模拟页面里照真实实现搭了一个假的），每个会话各管各的
  const nativeInfo = async () => JSON.parse(await evalOn(`JSON.stringify({ st: window.__zcperFailover.status(), opp: window.__fakeNative.opportunities.length, calls: window.__fakeNative.calls, sent: Object.fromEntries(Object.entries(window.__fakeTasks.sent).map(([k, v]) => [k, v.length])), task: window.__fakeTasks.calls })`));
  const callCount = (info, name) => info.calls.filter((c) => c[0] === name).length;
  // 会话接口上某个会话的某一种调用，按先后顺序列出参数
  const taskCalls = (info, name, taskId) => info.task.filter((c) => c[0] === name && (!taskId || c[1]?.taskId === taskId)).map((c) => c[1]);
  const loadedBeforeSend = (info, taskId) => info.task.findIndex((c) => c[0] === 'resumeTask' && c[1]?.taskId === taskId) < info.task.findIndex((c) => c[0] === 'sendPrompt' && c[1]?.taskId === taskId);
  const setGlmSession = async (id) => {
    await evalOn(`(() => { document.getElementById('composer-glm').closest('[data-session-id]').setAttribute('data-session-id', ${JSON.stringify(id)}); return true; })()`);
    await scan();
  };
  // 只显示智谱那个输入框：这一段先验证单个会话的完整流程
  await evalOn(`(() => { document.getElementById('composer-main').style.display = 'none'; document.getElementById('composer-side').style.display = 'none'; document.getElementById('composer-glm').style.display = ''; window.__fakeNativeReset({ usedPercent: 100 }); return true; })()`);
  await setPolicy({ failover: { resetUseWithinDays: 0 }, sessionPolicies: { 'sess-glm': { enabled: true, useReset: true } } });
  await cutGlm('sess-glm');
  const contOk = await waitFor(15000, async () => (await stateOf('sess-glm'))?.phase === 'continued');
  const info1 = await nativeInfo();
  check('账号套餐额度用尽、会话因额度用完停下时，自动用掉一次重置额度并继续', contOk && String(info1.st['sess-glm']?.note).includes('重置额度') && info1.opp === 1, JSON.stringify(info1.st['sess-glm'] || null));
  check('重置请求经应用自带的额度服务发出，参数正确，只发了一次', callCount(info1, 'use') === 1 && info1.calls.every((c) => c[1]), JSON.stringify(info1.calls));
  check('用完后把记录标成已读', callCount(info1, 'read') === 1, `标已读 ${callCount(info1, 'read')} 次`);
  const send1 = taskCalls(info1, 'sendPrompt', 'sess-glm');
  check('「继续」经应用的会话接口发给了这个会话：带会话编号、客户端模式和这一次的追踪号，只发了一次', send1.length === 1 && send1[0].content === '继续' && send1[0].clientMode === 'desktop-continuous' && typeof send1[0].traceId === 'string' && send1[0].traceId.length > 10, JSON.stringify(send1));
  check('发消息之前先让应用加载这个会话（应用自己的定时任务也是这个顺序）', taskCalls(info1, 'resumeTask', 'sess-glm').length === 1 && loadedBeforeSend(info1, 'sess-glm'), JSON.stringify(taskCalls(info1, 'resumeTask', 'sess-glm')));
  check('发送不经过输入区：输入框里没写过东西，还是空的', (await evalOn(`document.getElementById('editor-glm').__zcodeLexicalInputE2E.getText()`)) === '' && info1.sent['sess-glm'] === 1);
  await settleTurn('sess-glm');
  await setPolicy({ sessionPolicies: { 'sess-glm': { enabled: false } } });

  // 上一个场景刚重置过这个账号：台账期内同一账号的会话不会再重置一次。等台账期过去，再验证「没有机会」的情况
  await sleep(4200);
  await setGlmSession('sess-glm2');
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 100, opportunities: [] }); return true; })()`);
  await setPolicy({ sessionPolicies: { 'sess-glm2': { enabled: true, useReset: true, switchModel: false } } });
  await cutGlm('sess-glm2');
  const waitOk = await waitFor(15000, async () => (await stateOf('sess-glm2'))?.phase === 'waiting-reset');
  const info2 = await nativeInfo();
  check('手里没有重置机会、申请也没批时不会误用，改为等额度自动恢复', waitOk && callCount(info2, 'use') === 0 && !info2.sent['sess-glm2'], JSON.stringify(info2.st['sess-glm2'] || null));

  // 重置机会是动态下发的：官方客户端按节奏向服务端申请（最短间隔 5 分钟），这里照做。
  // 刚申请过且没批，紧接着再触发不该重复申请。
  const reqBefore = await evalOn('Number(window.__fakeNative.requestTotal || 0)');
  await setGlmSession('sess-glm2b');
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 100, opportunities: [] }); return true; })()`);
  await setPolicy({ sessionPolicies: { 'sess-glm2b': { enabled: true, useReset: true, switchModel: false } } });
  await cutGlm('sess-glm2b');
  await waitFor(15000, async () => (await stateOf('sess-glm2b'))?.phase === 'waiting-reset');
  await sleep(600);
  const info2b = await nativeInfo();
  const reqAfter = await evalOn('Number(window.__fakeNative.requestTotal || 0)');
  check('机会没到下次可申请的时间就不重复申请（官方节奏：最短间隔 5 分钟）', reqAfter === reqBefore && callCount(info2b, 'use') === 0, JSON.stringify({ before: reqBefore, after: reqAfter, calls: info2b.calls }));

  // 重置机会是隔一段时间才下发的：用尽那一刻手里没有，接续链退到「等额度」；之后机会下来了
  // （后台每分钟刷新一次，这里手动触发那一次刷新），额度还没恢复，就不该继续干等，马上用掉并继续。
  // 这时有两个会话在等同一家账号的额度：机会只有一次，只能用掉一次，另一个会话直接继续
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 100, opportunities: [Date.now() + 2 * 864e5] }); return true; })()`);
  await evalOn('window.__zcperFailover.refresh()');
  const resumedOk = await waitFor(15000, async () => (await stateOf('sess-glm2b'))?.phase === 'continued' && (await stateOf('sess-glm2'))?.phase === 'continued');
  const info2c = await nativeInfo();
  // 机会只有一次：两个会话谁先排到重置锁谁用掉它（按配置里的先后），另一个直接继续。
  // 用了的那个状态说明以「已用重置额度（… 到期的那次）」开头；没用的那个写的是「刚刚已经用过…，没有再用」
  const usedBy = ['sess-glm2', 'sess-glm2b'].find((k) => /^已用重置额度（.+ 到期的那次）/.test(String(info2c.st[k]?.note)));
  const skipped = ['sess-glm2', 'sess-glm2b'].find((k) => /没有再用/.test(String(info2c.st[k]?.note)));
  check('等待期间重置机会下发后，不等额度自己恢复，马上用掉并继续', resumedOk && callCount(info2c, 'use') === 1 && info2c.sent['sess-glm2b'] === 1 && info2c.sent['sess-glm2'] === 1 && Boolean(usedBy), JSON.stringify({ st: info2c.st, calls: info2c.calls, sent: info2c.sent }));
  check('同一家账号下另一个也在等的会话：不再用第二次机会，直接继续', Boolean(usedBy) && Boolean(skipped) && skipped !== usedBy && /已经用过重置额度/.test(String(info2c.st[skipped]?.note)) && /没有再用/.test(String(info2c.st[skipped]?.note)) && /已继续/.test(String(info2c.st[skipped]?.note)), JSON.stringify(info2c.st[skipped] || null));
  check('用完后在状态说明里写明用的是哪一次重置额度', /重置额度（.+ 到期的那次）/.test(String(info2c.st[usedBy]?.note)), String(info2c.st[usedBy]?.note));
  await Promise.all([settleTurn('sess-glm2'), settleTurn('sess-glm2b')]);
  await setPolicy({ sessionPolicies: { 'sess-glm2': { enabled: false }, 'sess-glm2b': { enabled: false } } });

  await setGlmSession('sess-glm3');
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 100, opportunities: [Date.now() + 5 * 864e5] }); window.dispatchEvent(new CustomEvent('zcper:quota-refresh')); return true; })()`);
  await setPolicy({ failover: { resetUseWithinDays: 1 }, sessionPolicies: { 'sess-glm3': { enabled: true, useReset: true, switchModel: false } } });
  await cutGlm('sess-glm3');
  const waitOk3 = await waitFor(15000, async () => (await stateOf('sess-glm3'))?.phase === 'waiting-reset');
  const info3 = await nativeInfo();
  check('设了天数门槛时，到期还早的重置机会会保留', waitOk3 && info3.opp === 1 && callCount(info3, 'use') === 0 && callCount(info3, 'request') === 0, JSON.stringify(info3.calls));
  // 关掉一个还在等额度的会话：它不再等
  await setPolicy({ sessionPolicies: { 'sess-glm3': { enabled: false } } });
  const offOk = await waitFor(6000, async () => { const a = await stateOf('sess-glm3'); return a?.phase === 'idle' && !a.awaitingQuota && !a.awaitingReset && a.timer === 0 && /已经关闭/.test(String(a.note)); });
  check('关掉某个会话的智能继续：它不再等额度', offOk, JSON.stringify(await stateOf('sess-glm3')));

  // —— 10c. 多个输入区同时在场：各用各的订阅重置，互不串 ——
  // 主栏是 MiniMax（已用尽，有重置卡），侧边对话是另一个订阅（没启用策略），智谱那个也已用尽。
  // 期望：MiniMax 会话用 MiniMax 的重置卡，智谱会话用智谱的重置额度，侧边对话不受影响。
  fake.used.clear(); // MiniMax 重新变成已用尽，两张卡都还在。必须先清再让页面刷新额度，否则刷新可能读到旧状态
  await evalOn(`(() => {
    for (const id of ['composer-main', 'composer-side', 'composer-glm']) document.getElementById(id).style.display = '';
    document.getElementById('composer-glm').closest('[data-session-id]').setAttribute('data-session-id', 'sess-glm4');
    window.__fakeNativeReset({ usedPercent: 100 });
    window.dispatchEvent(new CustomEvent('zcper:quota-refresh'));
    return true;
  })()`);
  await scan();
  const buttonsOk = await waitFor(8000, () => evalOn(`(() => { const b = [...document.querySelectorAll('[data-zcper-smart]')]; return b.length === 3 && b.every((x) => x.previousElementSibling?.getAttribute('data-testid') === 'chat-model-select-trigger'); })()`));
  const bindInfo = JSON.parse(await evalOn(`JSON.stringify({ list: window.__zcperFailover.composers(), btns: [...document.querySelectorAll('[data-zcper-smart]')].map((b) => ({ session: b.getAttribute('data-zcper-session'), model: b.previousElementSibling?.getAttribute('aria-label') })) })`));
  check('每个输入区旁各有一个智能继续按钮，对应它所在的会话', buttonsOk && bindInfo.list.length === 3 && bindInfo.btns.length === 3
    && bindInfo.btns.some((b) => b.session === 'sess-mm' && /MiniMax/.test(b.model)) && bindInfo.btns.some((b) => b.session === 'sess-side' && /other-pro/.test(b.model)) && bindInfo.btns.some((b) => b.session === 'sess-glm4' && /GLM/.test(b.model)), JSON.stringify(bindInfo));
  // 悬停说明：鼠标停在「智能继续」上，摆出这个输入区当前是哪家订阅、额度多少、真要重置会用哪一张
  await setPolicy({ failover: { resetUseWithinDays: 0 } }); // 上一段留下的天数门槛先清掉
  const hoverButton = (session) => evalOn(`(() => { const b = [...document.querySelectorAll('[data-zcper-smart]')].find((x) => x.getAttribute('data-zcper-session') === ${JSON.stringify(session)}); if (!b) return false; b.dispatchEvent(new MouseEvent('mouseenter')); return true; })()`);
  const tipText = () => evalOn(`(document.querySelector('.zcper-smart-tip')?.textContent || '')`);
  await hoverButton('sess-mm');
  const tipMmOk = await waitFor(6000, async () => /当前订阅/.test(await tipText()) && /自动重置/.test(await tipText()));
  const tipMm = await tipText();
  check('悬停 MiniMax 输入区的智能继续：摆出订阅、额度与将用的重置卡', tipMmOk && tipMm.includes('MiniMax') && /余 \d+%/.test(tipMm) && tipMm.includes('重置卡 2 张') && tipMm.includes('「完全重置」') && !tipMm.includes('本周') && !tipMm.includes('null'), tipMm.slice(0, 200));
  await hoverButton('sess-glm4');
  const tipGlmOk = await waitFor(6000, async () => /BigModel/.test(await tipText()) && /重置额度/.test(await tipText()));
  const tipGlm = await tipText();
  check('悬停智谱输入区的智能继续：摆出账号套餐、额度与重置额度次数', tipGlmOk && tipGlm.includes('GLM Coding Pro') && tipGlm.includes('重置额度 2 次') && tipGlm.includes('余 0%'), tipGlm.slice(0, 200));
  { const shot = await conn.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-smart-tip.png'), Buffer.from(shot.data, 'base64')); }
  await evalOn(`(() => { for (const b of document.querySelectorAll('[data-zcper-smart]')) b.dispatchEvent(new MouseEvent('mouseleave')); return true; })()`);
  check('鼠标移开后悬停说明消失', !(await evalOn(`Boolean(document.querySelector('.zcper-smart-tip'))`)));
  // —— 8b. 到期提醒：重置卡和重置额度都有有效期，还剩不到设定天数（默认 3 天）时提醒 ——
  // 与界面同一套算法：还剩几天按日历日算，到期时刻写成「今天 14:30」「明天 14:30」「12月26日 14:30」
  const leftText = (expireAt) => { const a = new Date(expireAt); const b = new Date(); const d = Math.round((new Date(a.getFullYear(), a.getMonth(), a.getDate()) - new Date(b.getFullYear(), b.getMonth(), b.getDate())) / 86400000); return d <= 0 ? '今天到期' : d === 1 ? '明天到期' : `${d} 天后到期`; };
  const whenText = (expireAt) => { const d = new Date(expireAt); const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; const left = leftText(expireAt); return left === '今天到期' ? `今天 ${hm}` : left === '明天到期' ? `明天 ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`; };
  const alertState = () => evalOn(`(() => { const of = (id) => [...document.querySelectorAll('[data-zcper-smart]')].find((x) => x.getAttribute('data-zcper-session') === id); const info = (b) => (b ? { expiring: b.classList.contains('expiring'), alert: Boolean(b.querySelector('.zcper-smart-alert')) } : null); return { mm: info(of('sess-mm')), side: info(of('sess-side')), glm: info(of('sess-glm4')) }; })()`);
  const leaveButtons = () => evalOn(`(() => { for (const b of document.querySelectorAll('[data-zcper-smart]')) b.dispatchEvent(new MouseEvent('mouseleave')); return true; })()`);
  // 提前天数设成 0：不提醒
  await setPolicy({ failover: { expiryReminderDays: 0 } });
  const remindOff = await waitFor(5000, async () => { const s = await alertState(); return s.mm && !s.mm.expiring && !s.mm.alert && s.glm && !s.glm.expiring && !s.glm.alert; });
  await hoverButton('sess-mm');
  await waitFor(5000, async () => /自动重置/.test(await tipText()));
  const tipOff = await tipText();
  await leaveButtons();
  check('个人面板里把提前天数设成 0：按钮上没有提醒，悬停说明里也没有「即将到期」这一行', remindOff && !tipOff.includes('即将到期') && !tipOff.includes('不用会作废'), tipOff.slice(0, 160));
  // 设回 3 天：重置卡（20 小时、30 小时后到期）和账号套餐的重置额度（2 天后到期的那次）都在提醒期内。
  // 智谱那个会话故意不启用策略：提醒不该依赖策略
  const useBefore8b = fake.hits.resetUse;
  const nativeSaved8b = JSON.parse(await evalOn('JSON.stringify(window.__fakeNative)'));
  await evalOn(`(() => { window.__fakeNativeReset({ opportunities: [Date.now() + 2 * 864e5, Date.now() + 12 * 864e5] }); window.dispatchEvent(new CustomEvent('zcper:quota-refresh')); return true; })()`);
  // 页面一打开就已经提醒过今天这一次了：先忘掉，才好验证「进入提醒期时弹一次」
  await evalOn(`(() => { window.__zcperFailover.forgetReminders(); window.__remindToasts = []; const old = new Set(document.querySelectorAll('.zcper-toast')); new MutationObserver(() => { for (const t of document.querySelectorAll('.zcper-toast')) if (!old.has(t) && t.textContent.includes('不用会作废') && !t.dataset.zcperCounted) { t.dataset.zcperCounted = '1'; window.__remindToasts.push(t.textContent); } }).observe(document.body, { childList: true, subtree: true }); return true; })()`);
  await setPolicy({ failover: { expiryReminderDays: 3 } });
  const remindOn = await waitFor(6000, async () => { const s = await alertState(); return s.mm?.expiring && s.mm?.alert && s.glm?.expiring && s.glm?.alert && !s.side?.expiring && !s.side?.alert; });
  const stOn = await alertState();
  check('还剩不到 3 天：订阅里有快到期的重置卡或重置额度时，这个输入区的智能继续按钮右上角出现琥珀色小圆点；没有快到期的输入区不出现；没启用策略的会话也一样提醒', remindOn && (await evalOn('window.__zcperFailover.policyFor("sess-glm4") === null')), JSON.stringify(stOn));
  const mmWhen = whenText(fake.cards[0].expire_time);
  const opps = JSON.parse(await evalOn('JSON.stringify(window.__fakeNative.opportunities)'));
  const soonOpps = opps.filter((t) => t - Date.now() <= 3 * 86400000);
  const oppWhen = whenText(soonOpps[0]);
  await hoverButton('sess-mm');
  const tipSoon = await waitFor(5000, async () => /即将到期/.test(await tipText()));
  const tipMmSoon = await tipText();
  await hoverButton('sess-glm4');
  await waitFor(5000, async () => /即将到期重置额度/.test(await tipText()));
  const tipGlmSoon = await tipText();
  check('悬停说明里多一行「即将到期」，写明是哪一个、哪天几点到期', tipSoon && soonOpps.length === 1
    && tipMmSoon.includes(`即将到期重置卡有 ${fake.cards.length} 张快到期，最早的一张「完全重置」${mmWhen}到期，不用会作废`)
    && tipGlmSoon.includes(`即将到期重置额度 1 次，最早的一次 ${oppWhen}到期，不用会作废`), JSON.stringify({ mm: tipMmSoon.slice(0, 220), glm: tipGlmSoon.slice(0, 220), mmWhen, oppWhen, opps: opps.length }));
  { const shot = await conn.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-expiry-tip.png'), Buffer.from(shot.data, 'base64')); }
  await leaveButtons();
  await sleep(300);
  const toastsOnce = JSON.parse(await evalOn('JSON.stringify(window.__remindToasts)'));
  await refreshQuota();
  await sleep(2500);
  await refreshQuota();
  await sleep(2500);
  const toastsTwice = JSON.parse(await evalOn('JSON.stringify(window.__remindToasts)'));
  check('进入提醒期时弹一次提示条；同一天里额度再刷新也不重复弹', toastsOnce.length === 2 && toastsOnce.some((t) => t === `重置卡有 ${fake.cards.length} 张快到期，最早的一张「完全重置」${mmWhen}到期，不用会作废`) && toastsOnce.some((t) => t === `重置额度 1 次，最早的一次 ${oppWhen}到期，不用会作废`) && toastsTwice.length === 2, JSON.stringify({ toastsOnce, toastsTwice }));
  // 环状弹窗标题行里的重置卡徽标
  await evalOn(`document.getElementById('ring').click()`);
  const badgeSoon = await waitFor(6000, async () => ((await sectionInfo())?.badges || []).some((b) => b.expiring));
  const infoSoon = await sectionInfo();
  check('环状弹窗标题行里的重置卡徽标变成琥珀色，文字带上还剩几天', badgeSoon && infoSoon.badges.some((b) => b.expiring && b.t === `重置卡 2 张 · ${leftText(fake.cards[0].expire_time)}` && b.inHead && b.afterTitle), JSON.stringify(infoSoon.badges));
  await clickSectionButtonLike('重置卡 2 张');
  const confirmInfo = await evalOn(`(() => { const b = document.querySelector('${SEC} .zcper-ctxpop-badge'); return b ? { cls: b.className, t: b.textContent } : null; })()`);
  check('提醒色的徽标点一次照常进入确认态，再点才用卡', confirmInfo?.cls.includes('confirm') && confirmInfo?.t === '确认用掉 1 张？', JSON.stringify(confirmInfo));
  const badgeColor = await evalOn(`(() => { const b = document.querySelector('${SEC} .zcper-ctxpop-badge'); if (!b) return null; const s = getComputedStyle(b); return { color: s.color, bg: s.backgroundColor }; })()`);
  check('确认态的徽标是实心的警告色底、字色取应用配套给的那个（不被提醒色盖住）', badgeColor && badgeColor.bg === 'rgb(255, 138, 48)' && badgeColor.color === 'rgb(0, 0, 0)', JSON.stringify(badgeColor));
  await sleep(5600); // 等确认态超时复原；这张卡不能在这里用掉
  const infoBack = await sectionInfo();
  check('只进入确认态不会用卡，超时后徽标恢复成提醒色', fake.hits.resetUse === useBefore8b && infoBack?.badges?.some((b) => b.expiring && !b.confirm && b.t.startsWith('重置卡 2 张')), JSON.stringify({ used: fake.hits.resetUse, before: useBefore8b, badges: infoBack?.badges }));
  await evalOn('window.__mockClosePopup()');
  await evalOn(`(() => { window.__fakeNativeReset(${JSON.stringify(nativeSaved8b)}); window.dispatchEvent(new CustomEvent('zcper:quota-refresh')); return true; })()`);

  // 两个会话因额度用完停下：各用自己订阅的重置，然后继续
  // 重置卡是动态的：缓存里还是旧列表时新发了一张更早到期的卡，执行时必须按最新列表选
  fake.cards.push({ card_id: '9003', source_type: 'test_card', out_biz_no: 'biz-9003', create_time: Date.now(), expire_time: Date.now() + 2 * 3600000, extra: '新下发的重置卡' });
  const resetUseBefore = fake.hits.resetUse;
  await setPolicy({ failover: { resetUseWithinDays: 0 }, sessionPolicies: { 'sess-mm': { enabled: true, useReset: true }, 'sess-glm4': { enabled: true, useReset: true, switchModel: false } } });
  await scan();
  await sleep(300);
  check('额度为零、但会话没有停在额度上（上一次是正常跑完的）：不重置也不接续', !(await stateOf('sess-mm')) && !(await stateOf('sess-glm4')) && fake.hits.resetUse === resetUseBefore, JSON.stringify({ mm: await phaseOf('sess-mm'), glm: await phaseOf('sess-glm4') }));
  await cutByQuota('sess-mm', { title: 'MiniMax 测试会话' });
  await cutGlm('sess-glm4', { title: '智谱四号会话' });
  const bothOk = await waitFor(25000, () => evalOn(`(() => { const s = window.__zcperFailover.status(); return s['sess-mm']?.phase === 'continued' && s['sess-glm4']?.phase === 'continued'; })()`));
  const iso = await nativeInfo();
  check('两个会话各自用自己订阅的重置，然后继续', bothOk && String(iso.st['sess-mm']?.note).includes('重置卡') && String(iso.st['sess-glm4']?.note).includes('重置额度')
    && fake.hits.resetUse === resetUseBefore + 1 && callCount(iso, 'use') === 1, JSON.stringify({ mm: iso.st['sess-mm'], glm: iso.st['sess-glm4'], resetUse: fake.hits.resetUse, native: iso.calls }));
  check('「继续」各发在各的会话里', iso.sent['sess-mm'] === 1 && iso.sent['sess-glm4'] === 1 && !iso.sent['sess-side'], JSON.stringify(iso.sent));
  const lastBody = JSON.parse(fake.usedBodies.at(-1) || '{}');
  check('执行时按最新的重置卡列表选，用掉最早到期的那张', lastBody.out_biz_no === 'biz-9003', fake.usedBodies.at(-1));
  check('没启用策略的会话不受影响', !iso.st['sess-side'], JSON.stringify(Object.keys(iso.st)));
  await Promise.all([settleTurn('sess-mm'), settleTurn('sess-glm4')]);
  await setPolicy({ sessionPolicies: { 'sess-glm4': { enabled: false } } });

  // —— 10d. 多个窗口之间，以及停下之后的几种情况 ——
  // 同一个会话刚接过续、不到一分钟又被额度拒绝时会按间隔放慢（见下面的场景），所以下面每个场景换一个新会话
  // 正在运行的会话不碰：额度归零也不重置、不换模型，也不往正在运行的会话里发「继续」。等它真停了再处理
  await sleep(4200); // 等上一个场景的台账期过去（下面的场景要用到重置）
  fake.used.clear(); // MiniMax 又用尽了
  await refreshQuota();
  await setPolicy({ sessionPolicies: { 'sess-mm': { enabled: true, useReset: true, switchModel: true } } });
  await register('sess-mm', { running: true }); // 回合进行中。索引里的状态还是上一次的 completed（真机上也是：回合进行中索引不更新）
  const useBefore10d = fake.hits.resetUse;
  const mmSentBefore10d = await sentOf('sess-mm');
  const setModelsOf = (info, taskId) => info.task.filter((c) => c[0] === 'setModel' && c[1]?.taskId === taskId).length;
  const setModelBefore10d = setModelsOf(await nativeInfo(), 'sess-mm');
  await scan();
  await sleep(1500); // 多给它时间：要动手早就动了
  check('正在运行的会话遇到额度归零：不重置、不换模型，也不发「继续」', fake.hits.resetUse === useBefore10d && (await sentOf('sess-mm')) === mmSentBefore10d && setModelsOf(await nativeInfo(), 'sess-mm') === setModelBefore10d, await phaseOf('sess-mm'));
  await register('sess-mm', { running: false }); // 回合正常跑完
  await scan();
  await sleep(500);
  check('额度为零、回合正常跑完：什么都不会发', (await sentOf('sess-mm')) === mmSentBefore10d && fake.hits.resetUse === useBefore10d, await phaseOf('sess-mm'));
  await setPolicy({ sessionPolicies: { 'sess-mm': { enabled: false } } });

  // 接续之后回合马上又停下、额度还是零：不连发「继续」，这一轮也不再重置（重置多半还没生效，再扣一张就浪费了），
  // 按间隔放慢再试，不停手。间隔和「请求过多」的一样，这里调成 3 秒。额度恢复后自动继续
  await sleep(4200);
  fake.used.clear();
  const useBeforeRapid = fake.hits.resetUse;
  await setPolicy({ failover: { busyBackoff: { firstMinutes: 0.05, maxMinutes: 0.1 } }, sessionPolicies: { 'sess-mm-rapid': { enabled: true, useReset: true } } });
  await cutByQuota('sess-mm-rapid', { title: '接连被拒的会话' });
  check('会话因额度用完停下：重置后「继续」确实发给了这个会话', await waitFor(15000, async () => (await stateOf('sess-mm-rapid'))?.phase === 'continued' && (await sentOf('sess-mm-rapid')) === 1), await phaseOf('sess-mm-rapid'));
  fake.forceZero = true; // 假接口继续报零：模拟重置之后额度迟迟不恢复，接续的那一回合马上又被拒绝
  await settleTurn('sess-mm-rapid'); // 那一回合结束
  setTask('sess-mm-rapid', { status: 'error', model: MM, title: '接连被拒的会话', lastError: quotaError() }); // 应用记下新的一趟出错
  await scan();
  const rapidOk = await waitFor(15000, async () => { const s = await stateOf('sess-mm-rapid'); return s?.phase === 'waiting-reset' && /额度还是不够/.test(String(s.note)); });
  const rapidSt = await stateOf('sess-mm-rapid');
  check('接续后马上又被额度拒绝：不连发「继续」、不再重置，记下重试的时刻', rapidOk && (await sentOf('sess-mm-rapid')) === 1 && fake.hits.resetUse === useBeforeRapid + 1
    && rapidSt.rejects === 1 && rapidSt.retryAt > vnow() - 1000 && rapidSt.retryAt <= vnow() + 3200 && /再试/.test(String(rapidSt.note)), JSON.stringify(rapidSt));
  // 重试的时刻到了：重新判断一遍。额度还是零，手里还有重置卡，但刚才用过的重置没把额度换回来，这一轮不再用第二张
  await sleep(5200);
  await scan();
  const rapidAfter = await stateOf('sess-mm-rapid');
  check('重试的时刻到了：额度还是零就接着等，这一轮不再用第二张重置卡', (await sentOf('sess-mm-rapid')) === 1 && fake.hits.resetUse === useBeforeRapid + 1 && rapidAfter?.phase === 'waiting-reset' && rapidAfter.awaitingQuota === true && /重置没有把额度换回来/.test(String(rapidAfter.note)), JSON.stringify(rapidAfter));
  fake.forceZero = false;
  await refreshQuota(); // 别的窗口重置了（这里是假接口恢复），额度数据一显示有余量
  const wokeOk = await waitFor(15000, async () => (await stateOf('sess-mm-rapid'))?.phase === 'continued' && /额度已恢复/.test(String((await stateOf('sess-mm-rapid'))?.note)) && (await sentOf('sess-mm-rapid')) === 2);
  check('等额度的会话：额度被别的窗口重置回来后自动继续，不再用重置', wokeOk && fake.hits.resetUse === useBeforeRapid + 1, await phaseOf('sess-mm-rapid'));
  await settleTurn('sess-mm-rapid');
  await setPolicy({ failover: { busyBackoff: { firstMinutes: 0, maxMinutes: 0 } }, sessionPolicies: { 'sess-mm-rapid': { enabled: false } } });

  // 别的窗口刚刚重置过同一个账号：这个窗口手里的额度数据还是零，也只能发「继续」，不能再扣一张卡
  await sleep(4200); // 等上一个场景的台账期过去，这次模拟的「别的窗口的重置」才会记进台账
  fake.used.clear();
  await setPolicy({ sessionPolicies: { 'sess-mm-other': { enabled: true, useReset: true } } });
  const otherBegin = await otherWindowReset({ kind: 'minimax' }, '一次重置卡');
  const useBeforeOther = fake.hits.resetUse;
  await cutByQuota('sess-mm-other');
  const otherOk = await waitFor(15000, async () => (await stateOf('sess-mm-other'))?.phase === 'continued');
  const otherSt = await stateOf('sess-mm-other');
  check('别的窗口刚重置过：这个窗口不再扣卡，只发「继续」', otherBegin.grant === true && otherOk && fake.hits.resetUse === useBeforeOther && (await sentOf('sess-mm-other')) === 1 && /已经用过一次重置卡/.test(String(otherSt.note)) && /已继续/.test(String(otherSt.note)), JSON.stringify(otherSt));
  await settleTurn('sess-mm-other');
  await setPolicy({ sessionPolicies: { 'sess-mm-other': { enabled: false } } });

  // 同一个会话在另一个窗口里已经继续过了：这个窗口连「继续」也不再发。
  // 索引里它还停在这趟出错上（回合进行中索引不更新），靠后台服务里的登记知道那边处理过了
  await setPolicy({ sessionPolicies: { 'sess-other-window': { enabled: true, useReset: true } } });
  const errSame = quotaError();
  setTask('sess-other-window', { status: 'error', model: MM, lastError: errSame });
  await register('sess-other-window');
  const sameBegin = await otherWindowClaim('sess-other-window', eventOf(errSame), { finish: true, sent: true });
  await scan();
  const sameOk = await waitFor(10000, async () => (await stateOf('sess-other-window'))?.phase === 'continued');
  const sameSt = await stateOf('sess-other-window');
  check('同一个会话在另一个窗口里已经继续过了：这个窗口连「继续」也不再发', sameBegin.grant === true && sameOk && (await sentOf('sess-other-window')) === 0 && /已经自动继续过了/.test(String(sameSt.note)), JSON.stringify(sameSt));
  await setPolicy({ sessionPolicies: { 'sess-other-window': { enabled: false } } });

  // 别的窗口正在处理同一个会话（登记在它手里）：这个窗口不出手。
  // 那个窗口一直没动静（关掉了）：登记到期作废，这个窗口接手。额度其实已经恢复，接手的窗口只需要发「继续」
  fake.used.add('biz-9002');
  await refreshQuota();
  await setPolicy({ sessionPolicies: { 'sess-mm-held': { enabled: true, useReset: true } } });
  const errHeld = quotaError();
  setTask('sess-mm-held', { status: 'error', model: MM, lastError: errHeld });
  await register('sess-mm-held');
  const heldBegin = await otherWindowClaim('sess-mm-held', eventOf(errHeld), { fresh: true }); // 那个窗口看着它停下
  // 刚改过策略、又刷新过额度，页面里可能已有一轮查看在进行：这时再让它查看会被略过，所以要反复查看到它处理了这个会话为止
  const heldSeen = await waitFor(2500, async () => { await scan(); return /正在自动继续/.test(String((await stateOf('sess-mm-held'))?.note)); });
  const heldSt = await stateOf('sess-mm-held');
  check('别的窗口正在处理同一个会话：这个窗口不重置、也不发「继续」', heldBegin.grant === true && heldSeen && (await sentOf('sess-mm-held')) === 0 && /正在自动继续/.test(String(heldSt?.note)), JSON.stringify(heldSt));
  await sleep(3100); // 那个窗口 3 秒没有续期（回归里把登记时长从 90 秒缩到了 3 秒）
  await scan();
  const tookOk = await waitFor(15000, async () => (await sentOf('sess-mm-held')) === 1);
  check('那个窗口迟迟没有动静（关掉了）：登记作废后，这个窗口接手', tookOk && fake.hits.resetUse === useBeforeOther, await phaseOf('sess-mm-held'));
  await setPolicy({ sessionPolicies: { 'sess-mm-held': { enabled: false } } });

  // 智能继续没在看着的时候就已经停下的会话（脚本启动前就停下了、或者停下之后才打开这个会话的策略）：
  // 不自动接续，免得给早就搁下的老会话续上一条「继续」。状态说明里写明原因；界面上没有手动入口
  await setPolicy({ sessionPolicies: { 'sess-mm-old': { enabled: true, useReset: true } } });
  const errOld = await stopBeforeWatched('sess-mm-old');
  await scan();
  await sleep(300);
  const oldSt = await stateOf('sess-mm-old');
  check('智能继续没在看着的时候就已经停下的会话：不自动接续，状态说明里写明原因', (await sentOf('sess-mm-old')) === 0 && oldSt?.phase === 'idle' && /智能继续还没有运行/.test(String(oldSt.note)), JSON.stringify(oldSt));
  check('这样的会话只问过一次，也没有占着接续登记', (await evalOn(`window.__zcperFailover.sessions().handled['sess-mm-old']?.state`)) === 'done' && (await evalOn(`(async () => { const b = window.__ZCODE_PERSONAL__; const call = (route, body) => fetch(b.helperUrl + route, { method: 'POST', headers: { 'x-zcper-token': b.token, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()); const j = await call('/action/continue-claim', { session: 'sess-mm-old', event: ${JSON.stringify(eventOf(errOld))} }); if (j.grant) await call('/action/continue-release', { session: 'sess-mm-old', ticket: j.ticket }); return j.grant === true; })()`)), JSON.stringify(await stateOf('sess-mm-old')));
  // 界面上没有手动入口：之后每一遍查看也不会把这样的会话续上，需要时由使用者自己发「继续」
  await sleep(1500);
  await scan();
  check('之后每一遍查看都不会续上这样的会话', (await sentOf('sess-mm-old')) === 0 && /智能继续还没有运行/.test(String((await stateOf('sess-mm-old'))?.note)), await phaseOf('sess-mm-old'));
  await setPolicy({ sessionPolicies: { 'sess-mm-old': { enabled: false } } });

  // 有别的窗口看着它停下，只是那个窗口已经关了（它的登记撤掉了）：这个窗口没看着它发生，也接手
  await setPolicy({ sessionPolicies: { 'sess-mm-takeover': { enabled: true, useReset: true } } });
  const errTake = await stopBeforeWatched('sess-mm-takeover');
  const takeBegin = await otherWindowClaim('sess-mm-takeover', eventOf(errTake), { fresh: true, release: true });
  await scan();
  const takeOk = await waitFor(15000, async () => (await stateOf('sess-mm-takeover'))?.phase === 'continued' && (await sentOf('sess-mm-takeover')) === 1);
  check('别的窗口看着它停下、但那个窗口已经关了：这个窗口没看着它发生，也接手', takeBegin.grant === true && takeOk, await phaseOf('sess-mm-takeover'));
  await settleTurn('sess-mm-takeover');
  await setPolicy({ sessionPolicies: { 'sess-mm-takeover': { enabled: false } } });

  // 停下之后额度已经恢复了，页面手里的额度数据还是零：接续链先重读一遍额度，有余量就不重置，直接继续
  fake.used.clear();
  await refreshQuota(); // 页面手里的额度数据：零
  await setPolicy({ sessionPolicies: { 'sess-mm-fresh': { enabled: true, useReset: true } } });
  fake.used.add('biz-9001'); // 额度已经恢复，页面还不知道
  const useBeforeFresh = fake.hits.resetUse;
  await cutByQuota('sess-mm-fresh');
  const freshOk = await waitFor(15000, async () => (await stateOf('sess-mm-fresh'))?.phase === 'continued');
  const freshSt = await stateOf('sess-mm-fresh');
  check('停下之后额度已经恢复、页面手里的额度数据还是零：重读一遍发现有余量，不重置，直接继续', freshOk && fake.hits.resetUse === useBeforeFresh && (await sentOf('sess-mm-fresh')) === 1 && /额度已恢复，已继续/.test(String(freshSt.note)), JSON.stringify(freshSt));
  await setPolicy({ sessionPolicies: { 'sess-mm-fresh': { enabled: false } } });

  // 账号套餐：手里没有重置额度时停在「等额度」，额度恢复后（比如别的窗口重置了）自动继续
  await setPolicy({ sessionPolicies: { 'sess-glm-wait': { enabled: true, useReset: true, switchModel: false } } });
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 100, opportunities: [] }); return true; })()`);
  await cutGlm('sess-glm-wait');
  const glmWaitOk = await waitFor(15000, async () => (await stateOf('sess-glm-wait'))?.phase === 'waiting-reset');
  check('账号套餐：没有重置额度时停在「等额度」', glmWaitOk && (await sentOf('sess-glm-wait')) === 0, await phaseOf('sess-glm-wait'));
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 0, opportunities: [] }); return true; })()`);
  await evalOn('window.__zcperFailover.refresh()'); // 后台每分钟刷新一次额度，这里是那一次刷新
  const glmWokeOk = await waitFor(15000, async () => (await stateOf('sess-glm-wait'))?.phase === 'continued' && (await sentOf('sess-glm-wait')) === 1);
  check('账号套餐：等额度的会话在额度恢复后自动继续', glmWokeOk, await phaseOf('sess-glm-wait'));
  await settleTurn('sess-glm-wait');
  await setPolicy({ sessionPolicies: { 'sess-glm-wait': { enabled: false } } });

  // 账号套餐同理：别的窗口刚重置过，只继续
  await setPolicy({ sessionPolicies: { 'sess-glm-other': { enabled: true, useReset: true, switchModel: false } } });
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 100 }); window.dispatchEvent(new CustomEvent('zcper:quota-refresh')); return true; })()`);
  const glmOtherBegin = await otherWindowReset({ kind: 'native', id: GLM }, '一次重置额度');
  await cutGlm('sess-glm-other');
  const glmOtherOk = await waitFor(15000, async () => (await stateOf('sess-glm-other'))?.phase === 'continued');
  const glmOtherInfo = await nativeInfo();
  check('账号套餐：别的窗口刚重置过，这个窗口不再用掉重置额度，只发「继续」', glmOtherBegin.grant === true && glmOtherOk && callCount(glmOtherInfo, 'use') === 0 && glmOtherInfo.sent['sess-glm-other'] === 1, JSON.stringify(glmOtherInfo.st['sess-glm-other'] || null));
  await settleTurn('sess-glm-other');
  await setPolicy({ sessionPolicies: { 'sess-glm-other': { enabled: false } } });

  // 显示在这个窗口里的会话，输入框里有使用者还没发的草稿：不替他发，也不为这一次用重置
  await setMmSession('sess-mm-draft');
  fake.used.clear(); // MiniMax 用尽：验证不会为这一次用重置
  await refreshQuota();
  await setPolicy({ sessionPolicies: { 'sess-mm-draft': { enabled: true, useReset: true } } });
  await evalOn(`window.__mockEditors.mm.set(['还没发出去的草稿']); true`);
  const useBeforeDraft = fake.hits.resetUse;
  await cutByQuota('sess-mm-draft');
  const draftOk = await waitFor(10000, async () => /还没发出去的内容/.test(String((await stateOf('sess-mm-draft'))?.note)));
  check('输入框里有还没发的草稿：不覆盖、不发送，也不用重置', draftOk && fake.hits.resetUse === useBeforeDraft && (await sentOf('sess-mm-draft')) === 0 && (await evalOn(`window.__mockEditors.mm.text()`)) === '还没发出去的草稿', await phaseOf('sess-mm-draft'));
  await evalOn(`window.__mockEditors.mm.set([]); true`);
  setTask('sess-mm-draft', { status: 'completed', model: MM }); // 使用者自己处理过了
  await setPolicy({ sessionPolicies: { 'sess-mm-draft': { enabled: false } } });
  await setMmSession('sess-mm');

  // —— 10e. 会话不在这个窗口里、发送失败、换模型、先让显示它的窗口处理 ——
  // 会话眼下没有显示在任何输入区里（开在别的窗口，或者哪个窗口都没开）：照样接续
  fake.used.add('biz-9002'); // 额度可用：只需要发「继续」
  await refreshQuota();
  const useBeforeAway = fake.hits.resetUse;
  const mmSentBeforeAway = await sentOf('sess-mm');
  await setPolicy({ sessionPolicies: { 'sess-away': { enabled: true, useReset: true } } });
  await cutByQuota('sess-away', { title: '不在窗口里的会话' });
  const awayOk = await waitFor(15000, async () => (await stateOf('sess-away'))?.phase === 'continued');
  const awayInfo = await nativeInfo();
  const awayLoads = taskCalls(awayInfo, 'resumeTask', 'sess-away');
  const awaySends = taskCalls(awayInfo, 'sendPrompt', 'sess-away');
  check('没显示在任何输入区里的会话因额度用完停下：照样接续，先让应用按索引里的工作区加载它，再把「继续」发给它', awayOk && awayLoads.length === 1 && awayLoads[0].workspacePath === '/ws/mm' && awaySends.length === 1 && loadedBeforeSend(awayInfo, 'sess-away') && fake.hits.resetUse === useBeforeAway, JSON.stringify({ loads: awayLoads, sends: awaySends }));
  check('发送不经过输入区：页面上显示着的那个输入框一个字都没动', (await evalOn(`document.getElementById('editor-mm').__zcodeLexicalInputE2E.getText()`)) === '' && (await sentOf('sess-mm')) === mmSentBeforeAway);
  await setPolicy({ sessionPolicies: { 'sess-away': { enabled: false } } });

  // 会话停在这趟出错上，但已经在运行了（使用者自己点了继续，索引要到回合结束才更新）：不再发
  await setPolicy({ sessionPolicies: { 'sess-mm-busy': { enabled: true, useReset: true } } });
  setTask('sess-mm-busy', { status: 'error', model: MM, lastError: quotaError() });
  await register('sess-mm-busy', { running: true });
  await scan();
  await sleep(400);
  check('索引里还停在这趟出错上、但会话已经在运行：不再发「继续」', (await sentOf('sess-mm-busy')) === 0 && !(await stateOf('sess-mm-busy')), await phaseOf('sess-mm-busy'));
  await register('sess-mm-busy', { running: false });
  setTask('sess-mm-busy', { status: 'completed', model: MM });
  await setPolicy({ sessionPolicies: { 'sess-mm-busy': { enabled: false } } });

  // 切换候选模型：经会话接口给会话换模型（和模型选择菜单里选一项是同一个调用），再把「继续」发给这个会话。
  // MiniMax 用尽、账号下没有重置卡：按候选顺序切到 GLM-5.3
  fake.used.clear();
  const cardsSaved = fake.cards;
  fake.cards = [];
  await refreshQuota();
  const useBeforeSwitch = fake.hits.resetUse;
  await setPolicy({ failover: { candidates: [{ model: 'glm-5.3' }] }, sessionPolicies: { 'sess-mm-switch': { enabled: true, useReset: true, switchModel: true } } });
  await cutByQuota('sess-mm-switch', { title: '要换模型的会话' });
  // 状态说明在换完模型的那一刻读下来：接续出来的那一回合在跑的时候，下一遍查看可能已经换上别的说明
  let switchNote = '';
  const switchOk = await waitFor(15000, async () => { const s = await stateOf('sess-mm-switch'); if (s?.phase !== 'failed-over') return false; switchNote = String(s.note || ''); return true; });
  const switchInfo = await nativeInfo();
  const setModelCalls = taskCalls(switchInfo, 'setModel', 'sess-mm-switch');
  check('额度用尽、没有重置可用：按候选给会话换模型，然后继续', switchOk && /已切换到 GLM-5.3，已继续/.test(switchNote)
    && setModelCalls.length === 1 && setModelCalls[0].modelSelection?.providerId === GLM && setModelCalls[0].modelSelection?.modelId === 'GLM-5.3' && typeof setModelCalls[0].traceId === 'string'
    && switchInfo.sent['sess-mm-switch'] === 1 && loadedBeforeSend(switchInfo, 'sess-mm-switch') && fake.hits.resetUse === useBeforeSwitch, JSON.stringify({ st: switchInfo.st['sess-mm-switch'], setModel: setModelCalls }));
  await settleTurn('sess-mm-switch');
  await setPolicy({ failover: { candidates: [] }, sessionPolicies: { 'sess-mm-switch': { enabled: false } } });
  fake.cards = cardsSaved;

  // 发送、加载失败（应用报错）：如实写进状态说明，不记成「已处理」，过一会儿再试；应用恢复后接续上
  fake.used.add('biz-9001');
  await refreshQuota();
  await setPolicy({ sessionPolicies: { 'sess-mm-failsend': { enabled: true, useReset: true }, 'sess-away2': { enabled: true, useReset: true } } });
  await evalOn(`window.__fakeTasks.failSend = '模拟：会话运行时还没就绪'; true`);
  await cutByQuota('sess-mm-failsend');
  const failOk = await waitFor(10000, async () => /没有继续成功/.test(String((await stateOf('sess-mm-failsend'))?.note)));
  const failSt = await stateOf('sess-mm-failsend');
  check('发送失败：状态说明里写明原因，这一趟没有记成「已处理」', failOk && /模拟：会话运行时还没就绪/.test(String(failSt.note)) && (await sentOf('sess-mm-failsend')) === 0 && (await evalOn(`window.__zcperFailover.sessions().handled['sess-mm-failsend']?.state`)) === 'own' && failSt.awaitingQuota === true && failSt.retryAt > Date.now() - 1000, JSON.stringify(failSt));
  await evalOn(`window.__fakeTasks.failSend = ''; window.__fakeTasks.failLoad = '模拟：打不开会话文件'; true`);
  await cutByQuota('sess-away2');
  const loadOk = await waitFor(10000, async () => /应用没能打开这个会话/.test(String((await stateOf('sess-away2'))?.note)) && /打不开会话文件/.test(String((await stateOf('sess-away2'))?.note)));
  check('应用没能打开会话（消息发不出去）：状态说明里写明原因', loadOk && (await sentOf('sess-away2')) === 0, await phaseOf('sess-away2'));
  await evalOn(`window.__fakeTasks.failSend = ''; window.__fakeTasks.failLoad = ''; true`);
  await sleep(1300); // 回归里「隔多久再试」从 60 秒缩到了 1.2 秒
  await scan();
  check('应用恢复后，下一遍查看时两个会话都接续上', await waitFor(15000, async () => (await sentOf('sess-mm-failsend')) === 1 && (await sentOf('sess-away2')) === 1), JSON.stringify({ a: await stateOf('sess-mm-failsend'), b: await stateOf('sess-away2') }));
  await setPolicy({ sessionPolicies: { 'sess-mm-failsend': { enabled: false }, 'sess-away2': { enabled: false } } });

  // 会话不在这个窗口里显示时，先让显示它的窗口处理（那个窗口里的会话是应用加载过的）；
  // 过了那段时间还没有窗口处理，这个窗口再接手
  await evalOn('window.__zcperFailover.tune({ foreignGraceMs: 1500 }); true');
  await setPolicy({ sessionPolicies: { 'sess-mm-grace': { enabled: true, useReset: true } } });
  await cutByQuota('sess-mm-grace');
  await sleep(300);
  const earlySent = await sentOf('sess-mm-grace');
  await sleep(1400);
  await scan();
  const lateOk = await waitFor(15000, async () => (await sentOf('sess-mm-grace')) === 1);
  await evalOn('window.__zcperFailover.tune({ foreignGraceMs: 0 }); true');
  check('不在这个窗口里显示的会话：先让显示它的窗口处理，这段时间里（平时 15 秒，回归里 1.5 秒）这个窗口不出手；过了还没有窗口处理，这个窗口接手', earlySent === 0 && lateOk, JSON.stringify({ earlySent, st: await stateOf('sess-mm-grace') }));
  await setPolicy({ sessionPolicies: { 'sess-mm-grace': { enabled: false } } });

  // —— 10f. 等待没有期限，等的过程中盯着所有可用的额度来源 ——
  // 离额度恢复还很远（10 小时）、手里也没有重置卡：照样等，不会因为「等不了」而放弃
  const cardsSavedF = fake.cards;
  fake.cards = [];
  fake.used.clear();
  fake.resetInMs = 10 * 3600 * 1000;
  await refreshQuota();
  await sleep(800);
  await setPolicy({ sessionPolicies: { 'sess-mm-long': { enabled: true, useReset: true, switchModel: false } } });
  await cutByQuota('sess-mm-long', { title: '要等很久的会话' });
  const longOk = await waitFor(15000, async () => (await stateOf('sess-mm-long'))?.phase === 'waiting-reset');
  const longSt = await stateOf('sess-mm-long');
  check('离额度恢复还有 10 小时、也没有重置卡：照样等，不放弃', longOk && longSt.awaitingQuota === true && /^账号下暂时没有重置卡，等 \d\d:\d\d 额度恢复后自动继续$/.test(String(longSt.note)), JSON.stringify(longSt));
  fake.resetInMs = undefined;
  fake.used.add('biz-9001'); // 额度恢复
  await refreshQuota();
  const longWoke = await waitFor(15000, async () => { await scan(); return (await stateOf('sess-mm-long'))?.phase === 'continued' && (await sentOf('sess-mm-long')) === 1; });
  check('等的过程中额度恢复：自动继续', longWoke, await phaseOf('sess-mm-long'));
  await settleTurn('sess-mm-long');
  await setPolicy({ sessionPolicies: { 'sess-mm-long': { enabled: false } } });

  // 等的过程中新下来一张重置卡：马上用掉并继续，不等额度自己恢复
  fake.used.clear();
  await refreshQuota();
  await sleep(800);
  await setPolicy({ sessionPolicies: { 'sess-mm-card': { enabled: true, useReset: true, switchModel: false } } });
  await cutByQuota('sess-mm-card', { title: '等重置卡的会话' });
  const noCardOk = await waitFor(15000, async () => (await stateOf('sess-mm-card'))?.phase === 'waiting-reset');
  const useBeforeCard = fake.hits.resetUse;
  check('手里没有重置卡：先等', noCardOk && (await sentOf('sess-mm-card')) === 0, await phaseOf('sess-mm-card'));
  fake.cards = [{ card_id: '9004', source_type: 'test_card', out_biz_no: 'biz-9004', create_time: Date.now(), expire_time: Date.now() + 2 * 3600000, extra: '新下来的重置卡' }];
  await refreshQuota();
  const cardOk = await waitFor(15000, async () => { await scan(); return (await stateOf('sess-mm-card'))?.phase === 'continued' && (await sentOf('sess-mm-card')) === 1; });
  check('等的过程中新下来一张重置卡：马上用掉并继续', cardOk && fake.hits.resetUse === useBeforeCard + 1 && /已用重置卡/.test(String((await stateOf('sess-mm-card'))?.note)), JSON.stringify(await stateOf('sess-mm-card')));
  await settleTurn('sess-mm-card');
  await setPolicy({ sessionPolicies: { 'sess-mm-card': { enabled: false } } });
  fake.cards = cardsSavedF;

  // 等的过程中，候选模型所在的另一家订阅额度先恢复：换到那个模型继续，不等当前这家恢复
  fake.used.clear();
  fake.otherUsed = 100; // 另一家订阅也用尽了
  await refreshQuota();
  await sleep(800);
  // 候选写「提供方编号/模型名」，不写它属于哪家订阅：智能继续自己按提供方的接口地址去对
  await setPolicy({ failover: { candidates: [] }, sessionPolicies: { 'sess-mm-cand': { enabled: true, useReset: false, switchModel: true, candidates: [{ model: 'other/other-pro' }] } } });
  await cutByQuota('sess-mm-cand', { title: '等别的订阅恢复的会话' });
  const noCandOk = await waitFor(15000, async () => (await stateOf('sess-mm-cand'))?.phase === 'waiting-reset');
  check('候选模型所在的订阅也没有额度：先等', noCandOk && (await sentOf('sess-mm-cand')) === 0, await phaseOf('sess-mm-cand'));
  fake.otherUsed = 20; // 另一家订阅的额度窗口先到点
  await refreshQuota();
  const candOk = await waitFor(15000, async () => { await scan(); return (await stateOf('sess-mm-cand'))?.phase === 'failed-over' && (await sentOf('sess-mm-cand')) === 1; });
  const candInfo = await nativeInfo();
  const candSet = taskCalls(candInfo, 'setModel', 'sess-mm-cand');
  check('等的过程中另一家订阅先恢复：换到那家订阅上的候选模型继续', candOk && /已切换到 other-pro，已继续/.test(String(candInfo.st['sess-mm-cand']?.note)) && candSet.length === 1 && candSet[0].modelSelection?.providerId === 'other', JSON.stringify({ st: candInfo.st['sess-mm-cand'], setModel: candSet }));
  await settleTurn('sess-mm-cand');
  await setPolicy({ failover: { candidates: [] }, sessionPolicies: { 'sess-mm-cand': { enabled: false } } });
  fake.otherUsed = 80;

  // 候选在账号套餐上：看套餐自己的额度。套餐用尽时不会换过去，等套餐恢复了再换。
  // 这里把套餐的额度明确设成用尽，不靠前面各段留下的状态；同时记下每次「用掉重置额度」是从哪里调起来的，出问题时好查
  await evalOn(`(() => {
    window.__fakeNativeReset({ usedPercent: 100 });
    const s = window.__fakeServices.usageStatsService;
    if (!s.__traced) {
      s.__traced = true;
      const orig = s.useCodingPlanReset.bind(s);
      s.useCodingPlanReset = async (p) => {
        (window.__useTrace = window.__useTrace || []).push({ at: Date.now() % 100000, via: String(new Error().stack || '').split('\\n').slice(2, 8).map((x) => x.trim().replace(/^at /, '').split(' (')[0]).join(' < ') });
        return orig(p);
      };
    }
    window.dispatchEvent(new CustomEvent('zcper:quota-refresh'));
    return true;
  })()`);
  const nativeState = () => evalOn(`JSON.stringify({ used: window.__fakeNative.usedPercent, opportunities: window.__fakeNative.opportunities.length, uses: (window.__useTrace || []).slice(-3) })`);
  await setPolicy({ sessionPolicies: { 'sess-mm-nativecand': { enabled: true, useReset: false, switchModel: true, candidates: [{ model: `${GLM}/GLM-5.3` }] } } });
  await cutByQuota('sess-mm-nativecand', { title: '候选在账号套餐上的会话' });
  const nativeWaitOk = await waitFor(15000, async () => (await stateOf('sess-mm-nativecand'))?.phase === 'waiting-reset');
  check('候选模型所在的账号套餐也用尽了：先等，不换过去', nativeWaitOk && (await sentOf('sess-mm-nativecand')) === 0, `${await phaseOf('sess-mm-nativecand')} 套餐：${await nativeState()}`);
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 0, opportunities: [] }); return true; })()`);
  await evalOn('window.__zcperFailover.refresh()'); // 每分钟那一次刷新：候选所在的套餐也一起刷新
  const nativeCandOk = await waitFor(15000, async () => { await scan(); return (await stateOf('sess-mm-nativecand'))?.phase === 'failed-over' && (await sentOf('sess-mm-nativecand')) === 1; });
  const nativeCandInfo = await nativeInfo();
  check('候选所在的账号套餐先恢复：换到那个模型继续', nativeCandOk && /已切换到 GLM-5.3，已继续/.test(String(nativeCandInfo.st['sess-mm-nativecand']?.note)), JSON.stringify(nativeCandInfo.st['sess-mm-nativecand']));
  await settleTurn('sess-mm-nativecand');
  await setPolicy({ sessionPolicies: { 'sess-mm-nativecand': { enabled: false } } });
  await evalOn(`(() => { window.__fakeNativeReset({ usedPercent: 100, opportunities: [] }); return true; })()`); // 还原

  fake.used.add('biz-9001'); // 还原：后面的小节按「额度可用」来写
  await refreshQuota();

  // 候选模型在浮层里选，按会话保存：一开始是空的；下拉里是这个会话能选的模型，不含当前模型；能添加、上移、移除
  const openPop = (session) => evalOn(`(() => { [...document.querySelectorAll('[data-zcper-smart]')].find((x) => x.getAttribute('data-zcper-session') === ${JSON.stringify(session)}).click(); return true; })()`);
  const closePop = () => evalOn(`(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); return true; })()`);
  await setPolicy({ failover: { candidates: [] }, sessionPolicies: { 'sess-mm': { enabled: true, switchModel: true, useReset: false } } });
  await waitFor(6000, () => evalOn(`window.__zcperFailover.policyFor('sess-mm') !== null`));
  await openPop('sess-mm');
  const pickerInfo = () => evalOn(`(() => { const p = document.querySelector('.zcper-smart-pop .cands'); if (!p) return JSON.stringify({ missing: true }); return JSON.stringify({ rows: [...p.querySelectorAll('.cand')].map((r) => r.querySelector('.m').textContent), adding: Boolean(p.querySelector('.cand-pick')), options: [...p.querySelectorAll('.cand-opt')].map((o) => o.textContent), groups: [...p.querySelectorAll('.cand-group')].map((g) => g.textContent), empty: p.querySelector('.empty')?.textContent || '', hintText: p.querySelector('.hint')?.textContent || '', addText: p.querySelector('.cand-add')?.textContent || '', addDisabled: Boolean(p.querySelector('.cand-add')?.disabled) }); })()`);
  const toggleAdd = () => evalOn(`(() => { const b = document.querySelector('.zcper-smart-pop .cands .cand-add'); if (!b) return 'no-button'; b.click(); return 'ok'; })()`);
  const pick = (value) => evalOn(`(() => { const o = [...document.querySelectorAll('.zcper-smart-pop .cands .cand-opt')].find((x) => x.getAttribute('data-value') === ${JSON.stringify(value)}); if (!o) return 'no-option'; o.click(); return 'ok'; })()`);
  const setSearch = (text) => evalOn(`(() => { const i = document.querySelector('.zcper-smart-pop .cands .cand-search'); if (!i) return 'no-search'; i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); return 'ok'; })()`);
  const rowBtn = (row, text) => evalOn(`(() => { const r = document.querySelectorAll('.zcper-smart-pop .cands .cand')[${row}]; if (!r) return 'no-row'; const b = [...r.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(text)}); if (!b) return 'no-btn'; b.click(); return 'ok'; })()`);
  // 浮层和「添加」面板实际渲染出来的颜色、尺寸。颜色按真机 2026-12-28 读到的写：应用的菜单底色是 rgb(43, 43, 43)，
  // 文字是 rgb(230, 230, 230)。之前这里用的是浏览器自带的下拉框：列表是系统画的白底，字色却跟着页面走，深色主题下看不清
  const popMetrics = () => evalOn(`(() => { const pop = document.querySelector('.zcper-smart-pop'); if (!pop) return JSON.stringify({ missing: true }); const q = (s) => pop.querySelector(s); const c = (el) => getComputedStyle(el); const list = q('.cand-list'); const btn = document.querySelector('[data-zcper-smart][data-zcper-session="sess-mm"]'); const box = pop.getBoundingClientRect(); return JSON.stringify({ hasSelect: Boolean(pop.querySelector('select')), hasSearch: Boolean(q('.cand-search')), listMaxHeight: list ? parseFloat(c(list).maxHeight) : null, listHeight: list ? list.getBoundingClientRect().height : null, popWidth: pop.getBoundingClientRect().width, popHeight: pop.getBoundingClientRect().height, popMaxHeight: parseFloat(c(pop).maxHeight), popOverflowY: c(pop).overflowY, popBg: c(pop).backgroundColor, popColor: c(pop).color, optColor: q('.cand-opt') ? c(q('.cand-opt')).color : null, optBg: q('.cand-opt') ? c(q('.cand-opt')).backgroundColor : null, searchColor: q('.cand-search') ? c(q('.cand-search')).color : null, searchBg: q('.cand-search') ? c(q('.cand-search')).backgroundColor : null, descColor: q('.desc') ? c(q('.desc')).color : null, checkboxAccent: q('label.main input') ? c(q('label.main input')).accentColor : null, popTop: box.top, popBottom: box.bottom, popLeft: box.left, popRight: box.right, popScrollable: pop.scrollHeight > pop.clientHeight + 1, listClass: list ? list.className : '', btnTop: btn ? btn.getBoundingClientRect().top : null, winW: window.innerWidth, winH: window.innerHeight }); })()`);
  // 相对亮度对比度（WCAG 的算法）
  // 颜色解析、把半透明的底色叠在它背后的颜色上、相对亮度（WCAG 的算法）
  const rgbOf = (s) => { const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(String(s)); return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null; };
  const over = (top, base) => [0, 1, 2].map((i) => top[i] * top[3] + base[i] * (1 - top[3]));
  const lumOf = (c) => [0, 1, 2].map((i) => c[i] / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (fg, bg, backdrop) => { const f = rgbOf(fg); const b = rgbOf(bg); const d = rgbOf(backdrop === undefined ? bg : backdrop); if (!f || !b || !d) return null; /* 没说垫在什么颜色上，就当垫在它自己的底色上 */ const bEff = over(b, d); const l1 = lumOf(over(f, bEff)); const l2 = lumOf(bEff); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  // 候选模型在浮层里选，按会话保存：一开始是空的；「添加候选模型」点开后是搜索框和按提供方分组的列表，
  // 选项是这个会话能选的模型，不含当前模型
  const pickerReady = await waitFor(8000, async () => { const p = JSON.parse(await pickerInfo()); return !p.missing && p.addDisabled === false && p.addText === '添加候选模型'; });
  await toggleAdd();
  const panelOpen = await waitFor(6000, async () => JSON.parse(await pickerInfo()).adding === true && JSON.parse(await pickerInfo()).options.length > 1);
  const emptyPick = JSON.parse(await pickerInfo());
  { const shot = await conn.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(APP, 'docs/screenshots/dev/test-smart-popover.png'), Buffer.from(shot.data, 'base64')); }
  const currentModel = await evalOn(`(window.__zcperFailover.composers().find((c) => c.sessionId === 'sess-mm') || {}).model || ''`);
  const metrics = JSON.parse(await popMetrics());
  const panelContrast = contrast(metrics.optColor, metrics.popBg);
  const searchContrast = contrast(metrics.searchColor, metrics.searchBg, metrics.popBg);
  const descContrast = contrast(metrics.descColor, metrics.popBg);
  check('「添加候选模型」点开后是浮层里的搜索框加按提供方分组的列表，没有浏览器自带的下拉框；列表最高 240 像素', pickerReady && panelOpen && !metrics.hasSelect && metrics.hasSearch && metrics.listMaxHeight === 240 && metrics.listHeight > 0 && metrics.listHeight <= 240.5 && emptyPick.groups.length >= 2 && emptyPick.groups.includes('BigModel Individual Coding Plan'), JSON.stringify({ metrics, groups: emptyPick.groups }));
  check('浮层、「添加」面板、搜索框、说明文字的颜色和应用一致：深色底配浅色字，对比度都不低于 4.5；勾选框跟着应用的主色', metrics.popBg === 'rgb(43, 43, 43)' && metrics.optColor === 'rgb(230, 230, 230)' && metrics.optBg === 'rgba(0, 0, 0, 0)' && metrics.searchColor === 'rgb(230, 230, 230)' && metrics.descColor === 'rgb(154, 160, 170)' && panelContrast >= 4.5 && searchContrast >= 4.5 && descContrast >= 4.5 && metrics.checkboxAccent === 'rgb(255, 255, 255)', JSON.stringify({ metrics, panelContrast, searchContrast, descContrast }));
  const inWindow = (m) => m.popTop >= 7.5 && m.popLeft >= 7.5 && m.popRight <= m.winW - 7.5 && m.popBottom <= m.winH - 7.5 && m.popBottom <= m.btnTop - 7.5;
  // 回归的窗口高 713 像素，按钮上方的空位比浮层的上限 560 像素大；开着「添加」面板时内容有 670 像素左右，超过上限
  check('浮层摆在按钮上方，整个在窗口里、不盖住按钮；宽 344 像素（连边和内边距），最高 560 像素', metrics.popWidth === 344 && metrics.popMaxHeight === 560 && metrics.popHeight <= 560.5 && metrics.popHeight > 400 && metrics.popOverflowY === 'auto' && inWindow(metrics), JSON.stringify({ popWidth: metrics.popWidth, popHeight: metrics.popHeight, popTop: metrics.popTop, popBottom: metrics.popBottom, btnTop: metrics.btnTop, winH: metrics.winH, popMaxHeight: metrics.popMaxHeight }));
  check('内容比上限高时先缩短候选列表（不少于 96 像素，约三行），浮层自己不用滚动', metrics.popHeight >= 559.5 && metrics.listHeight < 240 && metrics.listHeight >= 95.5 && metrics.popScrollable === false && metrics.listClass.includes('long'), JSON.stringify({ popHeight: metrics.popHeight, listHeight: metrics.listHeight, popScrollable: metrics.popScrollable, listClass: metrics.listClass }));
  check('一开始是空的；列表里是这个会话能选的模型，不含当前模型；列表下面一行小字说明顺序', emptyPick.empty === '还没有候选模型，从下面添加' && (!currentModel || !emptyPick.options.includes(currentModel)) && emptyPick.options.includes('GLM-5.3') && emptyPick.options.includes('other-pro') && emptyPick.hintText === '从上往下依次尝试，只对这个会话有效', JSON.stringify({ currentModel, p: emptyPick }));
  // 搜索框能筛：输入几个字，列表只剩名字对得上的；清空后全部回来
  await setSearch('flash');
  const filteredOk = await waitFor(6000, async () => { const p = JSON.parse(await pickerInfo()); return p.options.length > 0 && p.options.length < emptyPick.options.length && p.options.every((x) => /flash/i.test(x)); });
  const filteredCount = JSON.parse(await pickerInfo()).options.length;
  await setSearch('');
  const unfilteredOk = await waitFor(6000, async () => JSON.parse(await pickerInfo()).options.length === emptyPick.options.length);
  check('搜索框能筛模型：输入 flash 只剩名字带 flash 的，清空后全部回来', filteredOk && unfilteredOk, JSON.stringify({ all: emptyPick.options.length, filtered: filteredCount }));
  await pick(`${GLM}/GLM-5.3`);
  const oneOk = await waitFor(6000, async () => { const p = JSON.parse(await pickerInfo()); return p.rows.length === 1 && p.adding; });
  await pick('other/other-pro');
  const twoOk = await waitFor(6000, async () => JSON.parse(await pickerInfo()).rows.length === 2);
  check('点两项就加进候选：按点选的先后排，带上它属于哪家；面板留着，方便接着加', oneOk && twoOk && JSON.parse(await pickerInfo()).rows.join('|') === 'GLM-5.3 BigModel Individual Coding Plan|other-pro Other', await pickerInfo());
  // 窗口变矮（模拟 420 像素高）：按钮上方的空位只剩三百多像素，比开关和两个选项加起来还矮。浮层跟着变矮，
  // 先把列表缩到三行，其余在浮层里滚动，整个仍在窗口里、在按钮上方；窗口恢复大小后浮层变回来
  await conn.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 420, deviceScaleFactor: 1, mobile: false });
  const smallOk = await waitFor(6000, async () => { const m = JSON.parse(await popMetrics()); return m.winH === 420 && m.popTop >= 7.5 && m.popBottom <= m.btnTop - 7.5 && m.popHeight <= m.btnTop - 15.5 && m.popScrollable === true && m.listHeight >= 95.5 && m.listHeight < 150; });
  const small = JSON.parse(await popMetrics());
  check('窗口很矮时：浮层不超过按钮上方的空位，列表缩到三行左右，其余在浮层里滚动，整个在窗口里', smallOk, JSON.stringify({ popTop: small.popTop, popBottom: small.popBottom, popHeight: small.popHeight, btnTop: small.btnTop, listHeight: small.listHeight, winH: small.winH }));
  await conn.send('Emulation.clearDeviceMetricsOverride', {});
  const restoredOk = await waitFor(6000, async () => { const m = JSON.parse(await popMetrics()); return m.winH === 713 && m.popHeight >= 559.5 && m.popHeight <= 560.5 && m.popTop >= 7.5 && m.popBottom <= m.btnTop - 7.5 && m.listHeight < 240; });
  check('窗口恢复大小后，浮层跟着变回来', restoredOk, await popMetrics());
  await toggleAdd();
  const panelClosed = await waitFor(6000, async () => JSON.parse(await pickerInfo()).adding === false);
  check('再点一下「收起添加」，面板收起', panelClosed, await pickerInfo());
  await rowBtn(1, '↑');
  const movedOk = await waitFor(6000, async () => JSON.parse(await pickerInfo()).rows[0] === 'other-pro Other');
  await rowBtn(0, '×');
  const removedOk = await waitFor(6000, async () => JSON.parse(await pickerInfo()).rows.join('|') === 'GLM-5.3 BigModel Individual Coding Plan');
  const savedCands = JSON.parse(fs.readFileSync(path.join(DATA_ROOT, 'zcode-personal.json'), 'utf8')).quota?.sessionPolicies?.['sess-mm']?.candidates;
  check('候选模型能上移、移除，结果按会话保存', movedOk && removedOk && JSON.stringify(savedCands) === JSON.stringify([{ model: `${GLM}/GLM-5.3` }]), JSON.stringify({ savedCands, p: JSON.parse(await pickerInfo()) }));
  await closePop();

  // 浮层：最上面是总开关，下面是两个选项、候选模型列表（它每行有三个小按钮）和一行状态说明。
  // 没有别的按钮，也不列别的会话，文字里不出现配置键和参数
  const popInfo = () => evalOn(`(() => { const p = document.querySelector('.zcper-smart-pop'); if (!p) return JSON.stringify({ text: '', buttons: -1, checks: [] }); return JSON.stringify({ text: p.textContent, buttons: [...p.querySelectorAll('button')].filter((b) => !b.closest('.cands')).length, others: Boolean(p.querySelector('.others')), checks: [...p.querySelectorAll('label')].map((l) => ({ label: l.querySelector('div')?.textContent || '', checked: l.querySelector('input')?.checked, disabled: l.querySelector('input')?.disabled })) }); })()`);
  const labelsOf = (info) => info.checks.map((c) => c.label).join('|');
  await openPop('sess-mm');
  await waitFor(5000, async () => JSON.parse(await popInfo()).text);
  const on = JSON.parse(await popInfo());
  // 这个会话开着智能继续、勾了「切换候选模型」，没勾「自动用重置卡」（见上面的设置）
  check('浮层里是总开关加两个选项：开启智能继续、切换候选模型、自动用重置卡；各自勾没勾和设置一致', labelsOf(on) === '开启智能继续|切换候选模型|自动用重置卡' && on.checks[0].checked === true && on.checks[1].checked === true && on.checks[2].checked === false && on.checks.every((c) => !c.disabled) && !/等额度自动恢复/.test(on.text), JSON.stringify(on.checks));
  check('浮层里除了候选模型列表上的小按钮，没有别的按钮，也不列别的会话', on.buttons === 0 && on.others === false, JSON.stringify({ buttons: on.buttons, others: on.others }));
  check('浮层里的文字不出现配置键和参数', !/quota\.|candidates|useReset|switchModel|resetUseWithinDays|waitIfResetWithinMin|监控中|等待上限|临近恢复|另外/.test(on.text), on.text.slice(0, 500));
  // 每个选项写两行：做什么、条件。条件和实际的做法一致，数字跟着设置走
  const withinConfigured = Number(await evalOn(`(async () => { const b = window.__ZCODE_PERSONAL__; const c = await (await fetch(b.helperUrl + '/config', { headers: { 'x-zcper-token': b.token } })).json(); return c?.quota?.failover?.waitIfResetWithinMin; })()`)) || 30;
  check('两个选项各写两行：做什么、条件。条件里写了离自动恢复不到多少分钟时不做，数字和设置里的一致',
    on.text.includes('换到候选列表里还有额度的模型，然后继续。') && on.text.includes(`条件：当前订阅没有额度，重置用不上或者没有成功。离自动恢复不到 ${withinConfigured} 分钟时不换。`)
    && on.text.includes('用掉一次重置，然后继续。重置卡和账号套餐的重置额度都算。') && on.text.includes(`条件：当前订阅没有额度。到期最早的先用。离自动恢复不到 ${withinConfigured} 分钟时不用。开着多个窗口时也只用一次`)
    && (on.text.match(/离自动恢复不到 \d+ 分钟/g) || []).length === 2 && (on.text.match(/离自动恢复不到 \d+ 分钟/g) || []).every((s) => s === `离自动恢复不到 ${withinConfigured} 分钟`), on.text.slice(0, 600));
  // 说明写得短：浮层加宽到 320 像素之后，每个选项的做什么、条件各不超过三行
  const descLines = JSON.parse(await evalOn(`(() => { const p = document.querySelector('.zcper-smart-pop'); return JSON.stringify([...p.querySelectorAll('label:not(.main) .desc')].map((d) => Math.round(d.getBoundingClientRect().height / parseFloat(getComputedStyle(d).lineHeight)))); })()`));
  check('两个选项的说明各不超过三行', descLines.length === 4 && descLines.every((n) => n <= 3), JSON.stringify(descLines));
  await closePop();
  await setMmSession('sess-mm-off');
  await waitFor(5000, () => evalOn(`Boolean([...document.querySelectorAll('[data-zcper-smart]')].find((x) => x.getAttribute('data-zcper-session') === 'sess-mm-off'))`)); // 按钮跟着换到这个会话上
  await openPop('sess-mm-off');
  await waitFor(5000, async () => /未开启/.test(JSON.parse(await popInfo()).text));
  const off = JSON.parse(await popInfo());
  check('没开启的会话：总开关没勾，两个选项变灰、点不了，末尾一句说明怎么打开', labelsOf(off) === '开启智能继续|切换候选模型|自动用重置卡' && off.checks[0].checked === false && !off.checks[0].disabled && off.checks[1].disabled && off.checks[2].disabled && !off.checks[1].checked && !off.checks[2].checked && /未开启。勾选上面的开关后，这个会话因额度用完停下时会自动继续$/.test(off.text), JSON.stringify(off.checks) + off.text.slice(-60));
  await closePop();
  await setMmSession('sess-mm');

  // —— 10f 补. 总开关和两个选项各自管什么 ——
  // 总开关关着：两个选项勾了也不生效，会话因额度用完停下时什么都不做
  await sleep(4200); // 等台账期过去，下面「先用重置」的场景才能真正重置
  fake.used.clear(); // MiniMax 用尽，手里有重置卡
  await refreshQuota();
  await sleep(300);
  const useBeforeOff2 = fake.hits.resetUse;
  await setPolicy({ sessionPolicies: { 'sess-mm-off2': { enabled: false, useReset: true, switchModel: true, candidates: [{ model: 'other/other-pro' }] } } });
  // 先开着，让页面看到它这时候没停在额度上；再关掉开关；然后让它因额度停下
  await setPolicy({ sessionPolicies: { 'sess-mm-off2': { enabled: true, useReset: true, switchModel: true, candidates: [{ model: 'other/other-pro' }] } } });
  await policyReady('sess-mm-off2');
  setTask('sess-mm-off2', { status: 'completed', model: MM, title: '关着智能继续的会话' });
  await register('sess-mm-off2');
  await waitFor(12000, async () => { await scan(); return (await evalOn(`String(window.__zcperFailover.sessions().baseline["sess-mm-off2"] === null)`)) === 'true'; });
  await setPolicy({ sessionPolicies: { 'sess-mm-off2': { enabled: false } } });
  // 等页面读到新的设置（开关已经关了）再让它停下
  await waitFor(6000, () => evalOn(`window.__zcperFailover.policyFor('sess-mm-off2') === null`));
  setTask('sess-mm-off2', { status: 'error', model: MM, title: '关着智能继续的会话', lastError: quotaError() });
  await scan();
  await sleep(1200);
  check('总开关关着：重置和换模型勾了也不生效，会话因额度用完停下时什么都不做', fake.hits.resetUse === useBeforeOff2 && (await sentOf('sess-mm-off2')) === 0 && taskCalls(await nativeInfo(), 'setModel', 'sess-mm-off2').length === 0, JSON.stringify(await stateOf('sess-mm-off2')));

  // 只开总开关、两个选项都没勾：只等额度恢复，不用重置、不换模型；额度恢复后自动继续
  const useBeforeBase = fake.hits.resetUse;
  await setPolicy({ sessionPolicies: { 'sess-mm-base': { enabled: true } } });
  await cutByQuota('sess-mm-base', { title: '只开总开关的会话' });
  const baseOk = await waitFor(15000, async () => (await stateOf('sess-mm-base'))?.phase === 'waiting-reset');
  check('只开总开关、两个选项都没勾：手里有重置卡也不用，停在等额度恢复', baseOk && (await sentOf('sess-mm-base')) === 0 && fake.hits.resetUse === useBeforeBase && taskCalls(await nativeInfo(), 'setModel', 'sess-mm-base').length === 0, JSON.stringify(await stateOf('sess-mm-base')));
  fake.used.add('biz-9001'); // 额度恢复
  await refreshQuota();
  const baseWoke = await waitFor(15000, async () => { await scan(); return (await stateOf('sess-mm-base'))?.phase === 'continued' && (await sentOf('sess-mm-base')) === 1; });
  check('只开总开关的会话：额度恢复后自动继续', baseWoke && fake.hits.resetUse === useBeforeBase, JSON.stringify(await stateOf('sess-mm-base')));
  await settleTurn('sess-mm-base');
  await setPolicy({ sessionPolicies: { 'sess-mm-base': { enabled: false } } });

  // 重置和换模型都可用：先用重置（模型不变），重置用不了或者没成功才换模型
  await sleep(4200);
  fake.used.clear();
  await refreshQuota();
  await sleep(800);
  const useBeforePrio = fake.hits.resetUse;
  await setPolicy({ sessionPolicies: { 'sess-mm-both': { enabled: true, useReset: true, switchModel: true, candidates: [{ model: 'other/other-pro' }] } } });
  await cutByQuota('sess-mm-both', { title: '重置和换模型都能用的会话' });
  const prioOk = await waitFor(15000, async () => (await stateOf('sess-mm-both'))?.phase === 'continued' && (await sentOf('sess-mm-both')) === 1);
  const prioInfo = await nativeInfo();
  check('重置和换模型都可用：先用重置，不换模型', prioOk && fake.hits.resetUse === useBeforePrio + 1 && taskCalls(prioInfo, 'setModel', 'sess-mm-both').length === 0 && /已用重置卡/.test(String(prioInfo.st['sess-mm-both']?.note)), JSON.stringify(prioInfo.st['sess-mm-both']));
  await settleTurn('sess-mm-both');
  await setPolicy({ sessionPolicies: { 'sess-mm-both': { enabled: false } } });

  // 离自动恢复不到设定的时间（默认 30 分钟）：重置和换模型都不做，只等
  await sleep(4200);
  fake.used.clear();
  fake.resetInMs = 10 * 60 * 1000; // 10 分钟后自己恢复
  await refreshQuota();
  await sleep(800);
  const useBeforeSoon = fake.hits.resetUse;
  await setPolicy({ sessionPolicies: { 'sess-mm-soon': { enabled: true, useReset: true, switchModel: true, candidates: [{ model: 'other/other-pro' }] } } });
  await cutByQuota('sess-mm-soon', { title: '快到恢复时间的会话' });
  const soonOk = await waitFor(15000, async () => (await stateOf('sess-mm-soon'))?.phase === 'waiting-reset');
  await sleep(600);
  const soonInfo = await nativeInfo();
  check(`离自动恢复不到 ${withinConfigured} 分钟：重置和换模型都不做，只等`, soonOk && fake.hits.resetUse === useBeforeSoon && taskCalls(soonInfo, 'setModel', 'sess-mm-soon').length === 0 && !soonInfo.sent['sess-mm-soon'] && soonInfo.st['sess-mm-soon']?.note.includes(`离自动恢复不到 ${withinConfigured} 分钟，不用重置也不换模型`), JSON.stringify(soonInfo.st['sess-mm-soon']));
  await setPolicy({ sessionPolicies: { 'sess-mm-soon': { enabled: false } } });
  fake.resetInMs = undefined;
  fake.used.add('biz-9001'); // 还原：后面的小节按「额度可用」来写
  await refreshQuota();

  // 子智能体的视图复用会话面板：那里不放「智能继续」按钮（子会话不在会话索引里，智能继续管不到它）
  const sidePaneSetup = () => evalOn(`(() => { const el = document.getElementById('composer-side'); const pane = el.closest('[data-session-id]'); if (!pane.dataset.zcperTestidSaved) pane.dataset.zcperTestidSaved = pane.getAttribute('data-testid') || ''; el.style.display = ''; return true; })()`);
  await sidePaneSetup();
  const sideBtnShown = await waitFor(6000, () => evalOn(`Boolean([...document.querySelectorAll('[data-zcper-smart]')].find((x) => x.getAttribute('data-zcper-session') === 'sess-side'))`));
  await evalOn(`(() => { const el = document.getElementById('composer-side'); const pane = el.closest('[data-session-id]'); pane.setAttribute('data-testid', 'v4-session-pane-subagent-session-sess_subagent_agent_1'); el.style.display = 'none'; el.style.display = ''; return true; })()`);
  // 页面上显示着的输入区各有各的按钮，所以只看侧边对话的按钮和它算不算显示着的会话
  const sideListed = () => evalOn(`JSON.stringify([...document.querySelectorAll('[data-zcper-smart]')].map((b) => b.getAttribute('data-zcper-session')).concat(window.__zcperFailover.composers().map((c) => c.sessionId)))`);
  const sideGone = await waitFor(6000, async () => !(await sideListed()).includes('sess-side'));
  await evalOn(`(() => { const el = document.getElementById('composer-side'); const pane = el.closest('[data-session-id]'); const saved = pane.dataset.zcperTestidSaved || ''; if (saved) pane.setAttribute('data-testid', saved); else pane.removeAttribute('data-testid'); delete pane.dataset.zcperTestidSaved; el.style.display = 'none'; return true; })()`);
  check('子智能体的界面视图里没有「智能继续」按钮，也不把它当成显示着的会话', sideBtnShown && sideGone, JSON.stringify({ sideBtnShown, sideGone }));

  // 个人面板「功能开关」里的「会话级额度策略」是总闸：开着的时候在设置里关掉它，马上生效，不用刷新页面。
  // 关掉：按钮消失，在等的会话不再等，额度恢复了也不继续。打开：马上恢复
  fake.used.clear();
  await refreshQuota();
  await sleep(300);
  await setPolicy({ sessionPolicies: { 'sess-mm-feat': { enabled: true } } });
  await cutByQuota('sess-mm-feat', { title: '等总闸的会话' });
  const featWait = await waitFor(15000, async () => (await stateOf('sess-mm-feat'))?.phase === 'waiting-reset');
  await hostCall('/config', { features: { sessionFailover: false } });
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:config-changed')); true`); // 设置页保存之后页面里会派发这个事件
  const featOff = await waitFor(8000, async () => {
    await scan();
    const s = await stateOf('sess-mm-feat');
    return s?.phase === 'idle' && !s.awaitingQuota && /已经关闭/.test(String(s.note)) && (await evalOn(`document.querySelectorAll('[data-zcper-smart]').length`)) === 0 && (await evalOn(`window.__zcperFailover.policyFor('sess-mm-feat') === null`));
  });
  fake.used.add('biz-9001'); // 这时额度恢复了
  await refreshQuota();
  await sleep(900);
  check('在功能开关里关掉「会话级额度策略」：按钮消失，在等的会话不再等，额度恢复了也不继续', featWait && featOff && (await sentOf('sess-mm-feat')) === 0, JSON.stringify(await stateOf('sess-mm-feat')));
  await hostCall('/config', { features: { sessionFailover: true } });
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:config-changed')); true`);
  const featBack = await waitFor(10000, async () => { await scan(); return (await evalOn(`document.querySelectorAll('[data-zcper-smart]').length`)) > 0 && (await evalOn(`window.__zcperFailover.policyFor('sess-mm-feat') !== null`)) && (await sentOf('sess-mm-feat')) === 1; });
  check('打开后马上恢复：按钮回来，这个会话的智能继续还开着，接着把它继续上', featBack, JSON.stringify(await stateOf('sess-mm-feat')));
  await settleTurn('sess-mm-feat');
  await setPolicy({ sessionPolicies: { 'sess-mm-feat': { enabled: false } } });
  // —— 10g. Start Plan 这类一次性套餐的额度，和「请求过多」时的退避 ——
  // Start Plan 只有一条总量额度，数据结构和按窗口计的编码套餐不一样（下面是构造的示例数据）。
  // 「请求过多」（错误码 3008）时额度并没有用完：不动用重置、不换模型，隔一会儿再试，每被拒一次等得更久
  const START = 'account:bigmodel-start-plan';
  const START_REF = `${START}/GLM-5.4`;
  const START_ID = `native:${START}`;
  // 应用记下的一趟「请求过多」的出错，按接口报错的形状构造
  const busyError = () => ({
    code: '3008',
    message: 'Start Plan is busy and automatic model stream recovery reached the maximum retry count.',
    detail: `Turn execution failed\nprovider_code=3008 reason=rate_limited retryable=false\n进行中的请求过多，请稍后重试。\nprovider=${START} provider_code=3008 model=GLM-5.4 request=${randomUUID()} reason=rate_limited status=429 retryable=false`,
    attribution: { source: 'provider', reason: 'rate_limited', errorPhase: 'stream', exceptionKind: 'provider_business', providerId: START, modelId: 'GLM-5.4', statusCode: 429, providerErrorCode: '3008', retryable: false },
  });
  const cutStart = (session, error = busyError()) => cutByQuota(session, { workspacePath: '/ws/start', model: START_REF, title: 'Start Plan 上的会话', error });
  const describeOf = async (session) => JSON.parse(await evalOn(`window.__zcperFailover.describe(${JSON.stringify(session)}).then((d) => JSON.stringify(d))`));
  const busyRecord = async () => JSON.parse(await evalOn(`JSON.stringify(window.__zcperFailover.busy()[${JSON.stringify(START_ID)}] || null)`));
  const forgetBusy = () => evalOn('window.__zcperFailover.forgetBusy(); true');
  const nativeUse = async () => JSON.parse(await evalOn(`JSON.stringify({ opportunities: window.__fakeNative.opportunities.length, used: window.__fakeNative.calls.filter((c) => c[0] === 'use').length, remain: window.__fakeNative.startRemain })`));
  const setStartRemain = async (tokens) => {
    await evalOn(`window.__fakeNative.startRemain = ${Number(tokens)}; true`);
    await refreshQuota(); // 让页面重新读一遍额度
  };
  // 一个等着重试的会话再被拒一趟：等它上一回合结束（没在跑就直接过），再在索引里写下新的出错
  const rejectAgain = async (session, error = busyError()) => {
    await waitFor(3000, () => evalOn(`window.__fakeTasks.sessions[${JSON.stringify(session)}]?.running === false`));
    setTask(session, { status: 'error', model: START_REF, workspacePath: '/ws/start', title: 'Start Plan 上的会话', lastError: error, at: vnow() });
    await scan();
  };
  // 出问题时好查：这个会话在页面里的状态、办理记录、第一次看到它时停在哪趟出错上，索引里现在是哪趟出错
  const dbg = (session) => evalOn(`(() => {
    const k = ${JSON.stringify(session)};
    const s = window.__zcperFailover.sessions();
    const h = s.handled[k]; const r = s.rows[k];
    const ev = (x) => String(x || '').replace(/^.*request=/, '').slice(0, 8);
    return JSON.stringify({ at: Date.now() % 100000, state: (() => { const t = window.__zcperFailover.status()[k] || {}; return { phase: t.phase, throttled: t.throttled, awaiting: t.awaitingQuota, pre: t.preexisting, note: String(t.note).slice(0, 24) }; })(),
      handled: h ? { event: ev(h.event), state: h.state } : null, baseline: String(s.baseline[k]).slice(0, 8), row: r ? { status: r.status, event: ev(r.lastError?.detail), at: r.updatedAt % 100000 } : null,
      sent: (window.__fakeTasks.sent[k] || []).length, busy: window.__zcperFailover.busy()[${JSON.stringify(START_ID)}] || null, readFails: s.readFails, running: window.__fakeTasks.sessions[k]?.running });
  })()`);
  const dump = async (session, label) => console.log(`[10g] ${label}：${await dbg(session)}`);
  const waitsForRetry = async (session) => waitFor(12000, async () => { const s = await stateOf(session); return s?.phase === 'waiting-reset' && s.throttled === true; });
  // 让一个会话看起来连着在跑（回归里「连着运行多久才算正常」缩短到 1.5 秒）
  const runsFine = async (session) => {
    await waitFor(3000, () => evalOn(`window.__fakeTasks.sessions[${JSON.stringify(session)}]?.running === false`));
    await evalOn(`window.__fakeTasks.setRunning(${JSON.stringify(session)}, true); true`);
    await scan();
    await sleep(1700);
    await scan();
    await evalOn(`window.__fakeTasks.setRunning(${JSON.stringify(session)}, false); true`);
  };
  await evalOn('window.__zcperFailover.tune({ foreignGraceMs: 0, healthyMs: 1500, busyHoldMs: 4000 }); window.__fakeNativeReset(); true');
  await forgetBusy();
  await refreshQuota();
  // 退避时长从配置里读：第一次等 3 秒，最长 6 秒
  await setPolicy({ failover: { candidates: [], busyBackoff: { firstMinutes: 0.05, maxMinutes: 0.1 } }, sessionPolicies: { 'sess-sp-a': { enabled: true, useReset: true, switchModel: true } } });
  await cutStart('sess-sp-a');
  check('Start Plan 上因「请求过多」停下的会话：不动用重置、不换模型，先等一会儿再重试', await waitsForRetry('sess-sp-a') && (await sentOf('sess-sp-a')) === 0, await phaseOf('sess-sp-a'));
  const aWait = await stateOf('sess-sp-a');
  check('状态说明写明是订阅暂时限制请求次数、几点再自动继续；重置额度一张没少', /Start Plan 暂时限制请求次数，\d\d:\d\d 再自动继续/.test(String(aWait.note)) && JSON.stringify(await nativeUse()) === JSON.stringify({ opportunities: 2, used: 0, remain: 1234567 }), JSON.stringify({ note: aWait.note, native: await nativeUse() }));
  const aDesc = await describeOf('sess-sp-a');
  check('认得出这个会话在 Start Plan 上，额度按套餐总量算（编码套餐是按 5 小时窗口算，不是一回事）', aDesc?.model === 'GLM-5.4' && aDesc?.subscription === 'Start Plan' && aDesc?.quota?.length === 1 && /^套餐总量 余 1\.23%$/.test(String(aDesc.quota[0])), JSON.stringify(aDesc));
  const rec1 = await busyRecord();
  check('第一次被拒：等 3 秒（配置里写的起始时长）', rec1?.step === 1 && rec1.nextAt - rec1.lastFailAt >= 2900 && rec1.nextAt - rec1.lastFailAt <= 3100, JSON.stringify(rec1));
  const aRetried = await waitFor(12000, async () => { await scan(); return (await sentOf('sess-sp-a')) >= 1; });
  const aAfter = await stateOf('sess-sp-a');
  check('到了时间自动重试，不再因为「接续后马上被拒」就停手', aRetried && aAfter.phase === 'continued' && /^等了一会儿之后已自动继续$/.test(String(aAfter.note)) && (await sentOf('sess-sp-a')) === 1 && aAfter.lastContinueAt - rec1.lastFailAt >= 2900, JSON.stringify(aAfter));
  await dump('sess-sp-a', '第一次重试之后');
  await rejectAgain('sess-sp-a');
  await dump('sess-sp-a', '重试又被拒之后');
  await waitFor(6000, async () => (await busyRecord())?.step === 2);
  await dump('sess-sp-a', '等到第二级之后');
  const rec2 = await busyRecord();
  const aWait2 = await stateOf('sess-sp-a');
  check('重试又被拒：等得更久（6 秒），说明里写明已经重试过几次', rec2.nextAt - rec2.lastFailAt >= 5900 && rec2.nextAt - rec2.lastFailAt <= 6100 && /Start Plan 还在限制请求次数，\d\d:\d\d 再自动继续（已经重试过 1 次）/.test(String(aWait2.note)) && aWait2.throttled === true, JSON.stringify({ rec2, note: aWait2.note, dbg: await dbg('sess-sp-a') }));
  await waitFor(12000, async () => { await scan(); return (await sentOf('sess-sp-a')) >= 2; });
  await dump('sess-sp-a', '第二次重试之后');
  await rejectAgain('sess-sp-a');
  await waitFor(6000, async () => (await busyRecord())?.step === 3);
  const rec3 = await busyRecord();
  check('再被拒也不一直加倍：最长不超过配置里写的上限（6 秒）', rec3.nextAt - rec3.lastFailAt >= 5900 && rec3.nextAt - rec3.lastFailAt <= 6100, JSON.stringify(rec3));
  const aThird = await waitFor(12000, async () => { await scan(); return (await sentOf('sess-sp-a')) >= 3; });
  check('第三次重试之后的说明里写明是第几次重试', aThird && /第 3 次重试/.test(String((await stateOf('sess-sp-a')).note)), await dbg('sess-sp-a'));
  await runsFine('sess-sp-a');
  check('这个订阅上有会话连着正常运行一段时间：退避记录清掉，下次被拒从头等起', (await busyRecord()) === null, JSON.stringify(await busyRecord()));

  // 同一个订阅上有两个会话都被拒：共用一个重试时刻，到了时间一次只重试一个
  await evalOn('window.__fakeNativeReset(); true');
  await refreshQuota();
  await setPolicy({ failover: { busyBackoff: { firstMinutes: 0.1, maxMinutes: 0.2 } }, sessionPolicies: { 'sess-sp-a': { enabled: false }, 'sess-sp-c': { enabled: true, useReset: true, switchModel: true }, 'sess-sp-d': { enabled: true, useReset: true, switchModel: true } } });
  await forgetBusy();
  await cutStart('sess-sp-c');
  await waitsForRetry('sess-sp-c');
  const recC = await busyRecord();
  await cutStart('sess-sp-d');
  await waitsForRetry('sess-sp-d');
  const recD = await busyRecord();
  check('同一个订阅上另一个会话也被拒：两个共用一个重试时刻，不各等各的', recC?.step === 1 && recD?.step === 1 && recD.nextAt === recC.nextAt, JSON.stringify({ recC, recD }));
  const oneAtATime = await waitFor(15000, async () => { await scan(); return (await sentOf('sess-sp-c')) === 1 && (await sentOf('sess-sp-d')) === 0; });
  const dWait = await stateOf('sess-sp-d');
  check('到了重试时刻，同一个订阅一次只重试一个会话，另一个先等它的结果', oneAtATime && dWait.phase === 'waiting-reset' && dWait.throttled === true, JSON.stringify(dWait));
  await runsFine('sess-sp-c');
  const dFollowed = await waitFor(6000, async () => { await scan(); return (await sentOf('sess-sp-d')) === 1; });
  check('先重试的那个正常跑起来了：等着的那个不用再等，马上重试', (await busyRecord()) === null && dFollowed, JSON.stringify({ rec: await busyRecord(), d: await phaseOf('sess-sp-d') }));

  // 等「请求过多」过去的时候，额度真的用完了：改按额度用完处理
  await evalOn('window.__fakeNativeReset(); true');
  await refreshQuota();
  await setPolicy({ sessionPolicies: { 'sess-sp-c': { enabled: false }, 'sess-sp-d': { enabled: false }, 'sess-sp-e': { enabled: true, useReset: false, switchModel: false } } });
  await forgetBusy();
  await cutStart('sess-sp-e');
  await waitsForRetry('sess-sp-e');
  await setStartRemain(0);
  const eSwitched = await waitFor(12000, async () => { await scan(); const s = await stateOf('sess-sp-e'); return s?.phase === 'waiting-reset' && s.throttled === false; });
  const eWait = await stateOf('sess-sp-e');
  check('等的过程中额度真的用完了：改按额度用完处理；一次性套餐的额度不会自己恢复，说明里照实写', eSwitched && /^这份额度不会自己恢复，有了可用的重置或候选模型会马上继续$/.test(String(eWait.note)) && (await sentOf('sess-sp-e')) === 0, JSON.stringify(eWait));

  // 等的过程中使用者自己继续了一回，又被拒：接着等，重试时刻不往后推
  await setPolicy({ sessionPolicies: { 'sess-sp-e': { enabled: false }, 'sess-sp-f': { enabled: true, useReset: true, switchModel: true } } });
  await forgetBusy();
  await setStartRemain(1234567);
  await cutStart('sess-sp-f');
  await waitsForRetry('sess-sp-f');
  const recF1 = await busyRecord();
  await rejectAgain('sess-sp-f');
  const fKept = await waitFor(6000, async () => { const s = await stateOf('sess-sp-f'); return s?.phase === 'waiting-reset' && s.throttled === true && (await busyRecord())?.step === 1; });
  const recF2 = await busyRecord();
  check('等的过程中使用者自己继续了一回又被拒：接着等，重试时刻不往后推', fKept && recF2.nextAt === recF1.nextAt, JSON.stringify({ recF1, recF2 }));

  // 上一次重试隔了太久（回归里把「太久」缩短到 1 秒）之后又被拒：重新从第一级等起，不接着加倍
  await evalOn('window.__zcperFailover.tune({ busyStaleMs: 1000 }); true');
  await setPolicy({ sessionPolicies: { 'sess-sp-f': { enabled: false }, 'sess-sp-g': { enabled: true, useReset: true, switchModel: true } } });
  await forgetBusy();
  await cutStart('sess-sp-g');
  await waitsForRetry('sess-sp-g');
  await waitFor(15000, async () => { await scan(); return (await sentOf('sess-sp-g')) === 1; });
  await sleep(1700);
  await rejectAgain('sess-sp-g');
  await waitFor(6000, async () => { const s = await stateOf('sess-sp-g'); return s?.phase === 'waiting-reset' && s.throttled === true; });
  check('上一次重试隔了太久，之后又被拒：重新从第一级等起，不接着加倍', (await busyRecord())?.step === 1, JSON.stringify(await busyRecord()));

  // 后台读会话索引时正赶上有人在写（库被锁住）：这一轮查看整个跳过。等着的会话照样等，
  // 不被当成「已经继续过了」而放弃。用一个新会话来测，等待时间设长（30 秒），不和上面的用例抢时间。
  // 这里让回归自己写着索引、先不提交，和真实应用写入时一样，别的连接读会被拒
  await setPolicy({ failover: { busyBackoff: { firstMinutes: 0.5, maxMinutes: 0.5 } }, sessionPolicies: { 'sess-sp-g': { enabled: false }, 'sess-sp-lk': { enabled: true, useReset: true, switchModel: true } } });
  await forgetBusy();
  await cutStart('sess-sp-lk');
  await waitsForRetry('sess-sp-lk');
  const failsBefore = Number(await evalOn('window.__zcperFailover.sessions().readFails'));
  let locked = false;
  for (let i = 0; i < 20 && !locked; i++) {
    try {
      idxDb.exec('BEGIN EXCLUSIVE');
      locked = true;
    } catch {
      await sleep(50); // 后台服务正在读：等它读完再锁
    }
  }
  let during;
  try {
    await scan();
    during = { readFails: Number(await evalOn('window.__zcperFailover.sessions().readFails')), st: await stateOf('sess-sp-lk'), sent: await sentOf('sess-sp-lk') };
  } finally {
    idxDb.exec('COMMIT');
  }
  check('后台读会话索引时库正被锁住：这一轮查看整个跳过，等着重试的会话照样等', locked && during.readFails > failsBefore && during.st.throttled === true && during.st.awaitingQuota === true && during.sent === 0, JSON.stringify({ locked, failsBefore, during }));
  const afterUnlock = await waitFor(6000, async () => { await scan(); return Number(await evalOn('window.__zcperFailover.sessions().readFails')) === during.readFails; });
  const lkAfter = await stateOf('sess-sp-lk');
  check('锁释放之后再查看：读得出来，会话还在等，没有被放弃', afterUnlock && lkAfter.throttled === true && (await sentOf('sess-sp-lk')) === 0, JSON.stringify({ readFails: await evalOn('window.__zcperFailover.sessions().readFails'), lk: lkAfter }));
  await setPolicy({ sessionPolicies: { 'sess-sp-lk': { enabled: false } } });
  // 还原：退避时长回到默认，这一段的会话都关掉策略
  await setPolicy({ failover: { busyBackoff: { firstMinutes: 0, maxMinutes: 0 } }, sessionPolicies: { 'sess-sp-g': { enabled: false } } });
  await evalOn('window.__zcperFailover.tune({ healthyMs: 15000, busyHoldMs: 90000, busyStaleMs: 1800000 }); window.__zcperFailover.forgetBusy(); window.__fakeNativeReset(); true');
  await refreshQuota();

  // 还原：关掉这一段用到的会话的策略，智谱输入框恢复隐藏
  const touched = ['sess-glm', 'sess-glm2', 'sess-glm2b', 'sess-glm3', 'sess-glm4', 'sess-mm', 'sess-mm9c', 'sess-mm-rapid', 'sess-mm-other', 'sess-other-window', 'sess-mm-held', 'sess-mm-fresh',
    'sess-glm-wait', 'sess-glm-other', 'sess-mm-draft', 'sess-away', 'sess-away2', 'sess-mm-busy', 'sess-mm-switch', 'sess-mm-failsend', 'sess-mm-grace', 'sess-mm-old', 'sess-mm-takeover', 'sess-mm-off2', 'sess-mm-base', 'sess-mm-both', 'sess-mm-soon', 'sess-mm-feat'];
  await setPolicy({ failover: { resetUseWithinDays: 0, candidates: [] }, sessionPolicies: Object.fromEntries(touched.map((k) => [k, { enabled: false }])) });
  await evalOn(`(() => { document.getElementById('composer-glm').style.display = 'none'; window.dispatchEvent(new CustomEvent('zcper:quota-refresh')); return true; })()`);

  // —— 11. 重新加载构建：再次运行默认不重复启动；--reload 与面板按钮都让页面换到新一代脚本 ——
  // 这几条都从终端敲：启动器不能再先转后台，否则提示只进日志、终端里看到的是「提前退出」
  const rerun = await runInTty([]);
  check('启动器在运行时再次运行不会重复启动', rerun.code === 0 && rerun.out.includes('已在运行') && readState()?.pid === daemonPid, rerun.out.trim().split('\n')[0]);
  const reloadOut = await runInTty(['--reload']);
  check('终端里 --reload 通知运行中的启动器', reloadOut.code === 0 && reloadOut.out.includes('重新加载') && !reloadOut.out.includes('提前退出'), reloadOut.out.trim().split('\n')[0]);
  check('页面刷新并换到新一代脚本', await waitFor(15000, () => evalOn('Boolean(window.__zcperInjected) && window.__zcperBootedGen === 1')));
  // 新一代脚本必须在新文档创建之初就生效。模块顶层碰文档头会让脚本在那一刻报错中止，
  // 页面要等启动器 12 秒一轮的补注入才生效，界面上有一段没有任何增强的空窗。
  const bootDelay = await evalOn('Math.round(window.__zcperBootedAt)');
  check('新文档创建之初就完成注入', bootDelay >= 0 && bootDelay < 800, `页面打开后 ${bootDelay} 毫秒`);
  // 旧脚本若没注销会与新脚本叠加，页面会反复刷新；在页面上留个记号，过几秒还在说明页面稳定了
  await evalOn('window.__zcperTestMarker = 1');
  await sleep(3500);
  check('刷新后页面稳定，没有反复刷新', (await evalOn('window.__zcperTestMarker === 1 && window.__zcperBootedGen === 1')) && readState()?.gen === 1);
  // 接口一生效页面就刷新，发请求的那条调试连接会被刷新打断，所以只管发出、不等返回
  const sent = await evalOn(`(() => { const b = window.__ZCODE_PERSONAL__; fetch(b.helperUrl + '/action/reload-inject', { method: 'POST', headers: { 'x-zcper-token': b.token } }).catch(() => {}); return true; })()`);
  check('个人面板的「重新加载增强」请求已发出', sent === true);
  check('面板按钮触发的重新加载同样生效', await waitFor(15000, () => evalOn('Boolean(window.__zcperInjected) && window.__zcperBootedGen === 2')));

  // —— 12. 后台服务断开：头像标志变红、弹窗明确提示 ——
  await evalOn('window.__mockClosePopup()');
  // 用 --stop 停（同样从终端）：ZCode 不受影响，辅助服务随之关闭
  const stopOut = await runInTty(['--stop']);
  check('终端里 --stop 停掉启动器', stopOut.code === 0 && stopOut.out.includes('已停止启动器') && !stopOut.out.includes('提前退出'), stopOut.out.trim().split('\n')[0]);
  daemonPid = 0;
  let helperClosed = false;
  for (let i = 0; i < 30 && !helperClosed; i++) {
    try { await fetch(`http://127.0.0.1:${HELPER}/health`, { signal: AbortSignal.timeout(800) }); } catch { helperClosed = true; }
    if (!helperClosed) await sleep(300);
  }
  check('停止启动器后辅助服务端口关闭', helperClosed);
  const stopAgain = await runInTty(['--stop']);
  check('没有启动器在运行时 --stop 明确告知', stopAgain.code === 0 && stopAgain.out.includes('没有在运行'), stopAgain.out.trim().split('\n')[0]);
  await evalOn(`document.getElementById('ring').click()`);
  await waitFor(3000, () => evalOn(`Boolean(document.querySelector('${SEC}'))`));
  await evalOn(`window.dispatchEvent(new CustomEvent('zcper:quota-refresh'))`);
  check('后台断开后弹窗明确提示', await waitFor(8000, async () => (await sectionInfo())?.text.includes('后台服务未连接')));
  check('后台断开后头像标志变红', await waitFor(8000, () => evalOn(`Boolean(document.querySelector('#zcper-avatar-mark.zcper-avatar-down'))`)));
};

const run = async () => {
  try {
    await main();
  } catch (err) {
    console.log('主驱动失败:', err?.message || err);
    console.log('启动器日志尾部:', launcherLog.slice(-500).replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''));
    results.push({ name: '主驱动段', ok: false });
  } finally {
    await cleanup();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `回归失败 ${failed.length} 项` : `回归全部通过（${results.length} 项）`);
  process.exit(failed.length ? 1 : 0);
};

await run();
