// 宿主主流程：定位 ZCode、确保它带调试端口运行、启动辅助服务、连接 CDP 注入、常驻跟随。
// 流程设计沿用 duanluan/zcode-pro（Apache-2.0）。
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpConnection, fetchBrowserWsUrl } from './cdp.mjs';
import { loadConfig, startHelper } from './helper.mjs';
import { installDirFromExe, resolveDataRootDir, resolveZcodeExecutable } from './paths.mjs';

// 项目根：main.mjs 在 <根>/src/host/ 下，往上三级
const APP_DIR = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const ENTRY = path.join(APP_DIR, 'src', 'host', 'cli.mjs');
const DIST_INJECT = path.join(APP_DIR, 'dist', 'inject.js');
const DEFAULT_CDP_PORT = 9339;
const DEFAULT_HELPER_PORT = 47901;

function usage() {
  console.log(`zcode-personal — 个人版 ZCode 增强

用法: zcode-personal [选项]

选项:
  --cdp-port <端口>       调试端口，默认 ${DEFAULT_CDP_PORT}
  --helper-port <端口>    本机辅助服务端口，默认 ${DEFAULT_HELPER_PORT}
  --zcode-path <路径>     显式指定 ZCode 可执行文件
  --reload                启动器已在运行时，让它重新加载最新构建（界面刷新一次，不用退出 ZCode）
  --restart               启动器已在运行时，先停掉它再重新启动
  --stop                  停掉运行中的启动器（ZCode 不受影响，界面上的增强随之失效）
  --inject-only           只接管已在运行的实例，不启动新实例
  -v, --verbose           详细日志
  -h, --help              本帮助

环境变量: ZCPERSONAL_ZCODE_PATH、ZCPERSONAL_CDP_PORT、ZCPERSONAL_HELPER_PORT（命令行参数优先）`);
}

export function parseArgs(argv) {
  const envNum = (v) => {
    const n = parseInt(v, 10);
    return n > 0 ? n : undefined;
  };
  const out = {
    cdpPort: envNum(process.env.ZCPERSONAL_CDP_PORT) ?? DEFAULT_CDP_PORT,
    helperPort: envNum(process.env.ZCPERSONAL_HELPER_PORT) ?? DEFAULT_HELPER_PORT,
    zcodePath: process.env.ZCPERSONAL_ZCODE_PATH || '',
    injectOnly: false,
    daemon: false, // 内部参数：已经是后台进程，不再转后台
    reload: false,
    restart: false,
    stop: false,
    verbose: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const name = eq > -1 ? a.slice(0, eq) : a;
    const inlineVal = eq > -1 ? a.slice(eq + 1) : undefined;
    const take = () => {
      if (inlineVal !== undefined) return inlineVal;
      const v = argv[++i];
      if (v === undefined) throw new Error(`${name} 缺少参数值`);
      return v;
    };
    switch (name) {
      case '--cdp-port': {
        const n = parseInt(take(), 10);
        if (!n || n <= 0) throw new Error('--cdp-port 需要正整数');
        out.cdpPort = n;
        break;
      }
      case '--helper-port': {
        const n = parseInt(take(), 10);
        if (!n || n <= 0) throw new Error('--helper-port 需要正整数');
        out.helperPort = n;
        break;
      }
      case '--zcode-path': out.zcodePath = take(); break;
      case '--inject-only': case '--no-launch': out.injectOnly = true; break;
      case '--daemon': out.daemon = true; break;
      case '--reload': out.reload = true; break;
      case '--restart': out.restart = true; break;
      case '--stop': out.stop = true; break;
      case '-v': case '--verbose': out.verbose = true; break;
      case '-h': case '--help': usage(); process.exit(0); break;
      default: throw new Error(`未知参数: ${a}（--help 查看用法）`);
    }
  }
  return out;
}

async function cdpAlive(port) {
  try {
    await fetchBrowserWsUrl(port, 1500);
    return true;
  } catch {
    return false;
  }
}

async function waitForCdp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdpAlive(port)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function launchZcode(exe, cdpPort) {
  const env = { ...process.env };
  // 绝不能把 ELECTRON_RUN_AS_NODE 带给 ZCode，否则它也变成纯 Node 模式，窗口出不来
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(exe, [`--remote-debugging-port=${cdpPort}`], { detached: true, stdio: 'ignore', env });
  child.on('error', () => { /* spawn 失败由后续 waitForCdp 超时兜底 */ });
  child.unref();
}

// 是否已有别的 ZCode 实例在跑（pgrep 结果排除自己和父进程）
function zcodeProcessExists(exe) {
  return new Promise((resolve) => {
    execFile('pgrep', ['-f', exe], (err, stdout) => {
      if (err) return resolve(false);
      const pids = stdout
        .split('\n')
        .map((s) => parseInt(s, 10))
        .filter((n) => n && n !== process.pid && n !== process.ppid);
      resolve(pids.length > 0);
    });
  });
}

// ---------------------------------------------------------------------------
// 运行状态文件：记录当前启动器的进程号与端口。配置、额度、签到这些后台服务都跑在
// 启动器进程里，所以要知道「启动器是不是还活着」；再次运行启动器时据此判断是接管、
// 重新加载还是重新启动，避免重复启动互相抢端口。
// ---------------------------------------------------------------------------

function statePathFor(dataRoot) {
  return path.join(dataRoot, 'zcode-personal.state.json');
}

function readState(dataRoot) {
  try {
    const v = JSON.parse(fs.readFileSync(statePathFor(dataRoot), 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function writeState(dataRoot, value) {
  try {
    fs.writeFileSync(statePathFor(dataRoot), `${JSON.stringify(value)}\n`, { mode: 0o600 });
  } catch {
    // 状态文件写不进去不影响启动，只是失去重复运行的检测
  }
}

function clearState(dataRoot, pid) {
  // 只清自己的记录：期间若有新的启动器接管，状态文件已是它的
  const s = readState(dataRoot);
  if (s && s.pid !== pid) return;
  try {
    fs.unlinkSync(statePathFor(dataRoot));
  } catch {
    // 本来就不存在
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 进程号可能被系统分给别的程序，核对命令行确实是我们自己的启动器
function isLauncherProcess(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('cli.mjs');
  } catch {
    return true; // 没有 /proc 的系统退而只看进程是否存在
  }
}

function findRunningLauncher(dataRoot, cdpPort) {
  const st = readState(dataRoot);
  if (!st || st.status !== 'ready' || Number(st.cdpPort) !== cdpPort) return null;
  if (!processAlive(st.pid) || !isLauncherProcess(st.pid)) return null;
  return st;
}

async function stopLauncher(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 20 && processAlive(pid); i++) {
    await new Promise((r) => setTimeout(r, 250));
  }
}

// 启动失败时把原因记进状态文件：从终端启动时真正干活的是后台进程，
// 终端里的那个进程靠读状态文件把失败原因告诉用户。
export function noteStartupError(message) {
  try {
    const raw = process.argv.slice(2);
    if (!raw.includes('--daemon') || raw.includes('--inject-only')) return;
    const dataRoot = resolveDataRootDir();
    const st = readState(dataRoot);
    if (st && st.pid === process.pid) writeState(dataRoot, { ...st, status: 'error', error: message });
  } catch {
    // 记录失败就算了，错误照常打印到日志
  }
}

// ---------------------------------------------------------------------------
// 注入源与注入
// ---------------------------------------------------------------------------

export function isInjectableUrl(href, installDir) {
  // 空地址与 about:blank 放行：应用启动早期页面目标还没有最终 URL，此时必须注入，
  // addScriptToEvaluateOnNewDocument 会随后续导航在真实页面上重放；
  // 真正的白名单由注入串开头的护栏在页面里按 location.href 再判一次
  if (!href || href === 'about:blank') return true;
  try {
    const u = new URL(href);
    if (u.protocol !== 'file:') return false;
    const p = decodeURIComponent(u.pathname);
    const root = installDir.endsWith('/') ? installDir : `${installDir}/`;
    return p.startsWith(root);
  } catch {
    return false;
  }
}

function buildInjectSource({ bundle, helperPort, token, features, injectRoot, gen }) {
  // 护栏：页面里按真实 location 再判一次是否是 ZCode 自己的 file:// 页面，
  // 不是就整段跳过，引导头里的 token 不会落到任何外部页面。
  const rootPrefix = JSON.stringify(`${injectRoot}/`);
  const cond = `(function(){try{var u=new URL(location.href);if(u.protocol!=='file:')return false;` +
    `if(decodeURIComponent(u.pathname).indexOf(${rootPrefix})!==0)return false;return true;}catch(e){return false;}})()`;
  // gen 是注入代次：重新加载构建时加一，页面发现代次变了就刷新一次换用新脚本
  const bootstrap = `window.__ZCODE_PERSONAL__={helperUrl:${JSON.stringify(`http://127.0.0.1:${helperPort}`)},` +
    `token:${JSON.stringify(token)},features:${JSON.stringify(features)},gen:${Number(gen) || 0}};`;
  return `if(${cond}){${bootstrap}\n${bundle}\n}`;
}

// dist/inject.js 读取缓存，mtime+size 双键；构建中的半截文件（前后 stat 不一致）沿用旧包
let injectCache = { source: null, mtime: -1, size: -1 };
export function getInjectBundle() {
  try {
    const a = fs.statSync(DIST_INJECT);
    const raw = fs.readFileSync(DIST_INJECT, 'utf8');
    const b = fs.statSync(DIST_INJECT);
    if (a.mtimeMs !== b.mtimeMs || a.size !== b.size) return injectCache.source;
    if (injectCache.mtime === a.mtimeMs && injectCache.size === a.size && injectCache.source) return injectCache.source;
    injectCache = { source: raw, mtime: a.mtimeMs, size: a.size };
    return raw;
  } catch {
    return injectCache.source;
  }
}

// 每个页面只保留一份「新文档加载时执行」的注入脚本：先注销旧的再登记新的。
// 多份叠加的话，刷新后它们会依次执行，把页面反复刷回旧版本。
async function replaceRegistration(conn, sessionId, targetId, source, link) {
  const old = link.scripts.get(targetId);
  if (old !== undefined) {
    try {
      await conn.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: old }, sessionId);
    } catch {
      // 会话可能已失效
    }
    link.scripts.delete(targetId);
  }
  const { identifier } = await conn.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: false }, sessionId);
  link.scripts.set(targetId, identifier);
}

async function injectPage(conn, sessionId, targetInfo, ctx, link) {
  if (!isInjectableUrl(targetInfo.url, ctx.injectRoot)) return;
  try {
    await conn.send('Page.enable', {}, sessionId);
    // 新文档加载时执行的脚本覆盖之后的每次刷新，再对当前文档执行一次兜底；
    // 重复启动由注入侧的幂等守卫挡住。
    await replaceRegistration(conn, sessionId, targetInfo.targetId, ctx.source, link);
    await conn.send('Runtime.evaluate', { expression: ctx.source, silent: true }, sessionId);
    link.injected.set(targetInfo.targetId, sessionId);
    if (ctx.verbose) console.log(`[zcper] 已注入: ${targetInfo.url || '(空白页)'}`);
  } catch (err) {
    if (ctx.verbose) console.warn(`[zcper] 注入失败 ${targetInfo.url}: ${err?.message}`);
  }
}

// 浏览器级自动接管：现存页面和之后新开的页面都走 attachedToTarget 进来
async function connectAndInject({ cdpPort, source, injectRoot, verbose }) {
  const wsUrl = await fetchBrowserWsUrl(cdpPort);
  const conn = new CdpConnection(wsUrl);
  await conn.connect();
  // link 汇总这一次连接上的注入记录：injected 是已注入的页面，scripts 是各页面登记的脚本编号
  const link = { conn, injected: new Map(), scripts: new Map() };
  conn.onSession('', (msg) => {
    if (msg.type === 'attached') {
      const { sessionId, targetInfo } = msg;
      if (targetInfo?.type === 'page') {
        void injectPage(conn, sessionId, targetInfo, { source, injectRoot, verbose }, link);
      }
    } else if (msg.type === 'detached') {
      for (const [tid, sid] of link.injected) {
        if (sid === msg.sessionId) {
          link.injected.delete(tid);
          link.scripts.delete(tid);
        }
      }
    }
  });
  await conn.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  return link;
}

// 把所有「代次或 token 不是当前值」的页面重新注入：接管残留的旧代页面、重新加载构建都走这里。
// 页面被注入侧的刷新守卫挡住时（30 秒内已刷新 2 次），主循环下一轮会再试。
async function reinjectPages(link, ctx) {
  if (!link || link.conn.closed) return 0;
  const { conn } = link;
  const expect = `${ctx.token}|${ctx.gen}`;
  let count = 0;
  for (const [sessionId, targetId] of [...conn.attachedTargets.entries()]) {
    try {
      const r = await conn.send('Runtime.evaluate', {
        expression: `String(window.__zcperBootedToken || '') + '|' + String(window.__zcperBootedGen ?? '')`,
        returnByValue: true,
      }, sessionId);
      if (r?.result?.value === expect) continue; // 已是当前代
      const href = await conn.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sessionId);
      if (!isInjectableUrl(href?.result?.value || '', ctx.injectRoot)) continue;
      await conn.send('Page.enable', {}, sessionId);
      await replaceRegistration(conn, sessionId, targetId, ctx.source, link);
      await conn.send('Runtime.evaluate', { expression: ctx.source, silent: true }, sessionId);
      link.injected.set(targetId, sessionId);
      count++;
    } catch {
      // 页面可能正在导航，下一轮再试
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// 后台化：从终端启动时，真正干活的是脱离终端的后台进程。
// 配置、额度、签到这些后台服务都跑在启动器进程里，关终端或按 Ctrl+C 不能把它们带走。
// ---------------------------------------------------------------------------

function daemonize(argv, dataRoot) {
  const logPath = path.join(dataRoot, 'zcode-personal.log');
  const fd = fs.openSync(logPath, 'a', 0o600);
  const child = spawn(process.execPath, [...process.execArgv, ENTRY, ...argv, '--daemon'], {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: process.env,
  });
  return new Promise((resolve) => {
    let done = false;
    const finish = (code, message) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      try { fs.closeSync(fd); } catch { /* 已关闭 */ }
      child.unref();
      if (message) console.log(message);
      resolve(code);
    };
    let timer = 0;
    child.once('error', (err) => finish(1, `[zcper] 后台启动失败: ${err.message}`));
    // 后台进程把启动结果写进状态文件，这里轮询读出来告诉用户
    child.once('spawn', () => {
      const startedAt = Date.now();
      timer = setInterval(() => {
        const st = readState(dataRoot);
        if (st?.pid === child.pid && st.status === 'ready') {
          finish(0, `[zcper] 启动器已在后台运行（进程 ${child.pid}），关闭终端不影响 ZCode 增强。\n` +
            `       日志: ${logPath}`);
        } else if (st?.pid === child.pid && st.status === 'error') {
          finish(1, `[zcper] 启动失败: ${st.error || '未知原因'}\n       详情见日志: ${logPath}`);
        } else if (!processAlive(child.pid)) {
          finish(1, `[zcper] 后台启动器提前退出，详情见日志: ${logPath}`);
        } else if (Date.now() - startedAt > 45000) {
          finish(1, `[zcper] 等待后台启动器就绪超时，详情见日志: ${logPath}`);
        }
      }, 500);
    });
  });
}

async function runHost(args, { exe, installDir, dataRoot, log }, { managed }) {
  const token = randomBytes(16).toString('hex');
  // 状态文件始终是整份写入，所以先在内存里合并再落盘：只写改动的那几项会把「就绪」状态冲掉，
  // 之后 --stop、--reload 会以为没有启动器在运行
  let state = { pid: process.pid, cdpPort: args.cdpPort, helperPort: args.helperPort, startedAt: Date.now() };
  const markState = (patch) => {
    state = { ...state, ...patch };
    if (managed) writeState(dataRoot, state);
  };
  const fail = (message) => {
    console.error(message);
    markState({ status: 'error', error: message });
    process.exit(1);
  };
  // SIGUSR1 默认会打开 Node 调试器，这里改成「重新加载最新构建」的信号
  let reloadOnSignal = () => {};
  process.on('SIGUSR1', () => {
    void reloadOnSignal().catch((err) => log('重新加载失败:', err?.message));
  });
  markState({ status: 'starting' });

  // 1. 确保 ZCode 带调试端口运行
  if (!(await cdpAlive(args.cdpPort))) {
    if (args.injectOnly) {
      return fail(`[zcper] 调试端口 ${args.cdpPort} 不通，接管失败。需要 ZCode 以 --remote-debugging-port=${args.cdpPort} 启动。`);
    }
    if (await zcodeProcessExists(exe)) {
      return fail('[zcper] 检测到已有 ZCode 在运行（未带调试端口）。请先退出它再运行 zcode-personal。');
    }
    log('启动 ZCode:', exe);
    launchZcode(exe, args.cdpPort);
    if (!(await waitForCdp(args.cdpPort, 30000))) {
      return fail('[zcper] 等待 ZCode 调试端口超时（30 秒）');
    }
  }

  // 2. 辅助服务（随机 token 只通过注入引导头进页面）
  const bundle = getInjectBundle();
  if (!bundle) return fail('[zcper] 缺少 dist/inject.js，请先运行 npm run build');
  const cfg = loadConfig(dataRoot);
  // 开发用覆盖：ZCPERSONAL_INJECT_ROOT 可把注入白名单指到别的目录（联调测试应用用），正式使用不要设
  const injectRoot = process.env.ZCPERSONAL_INJECT_ROOT || installDir;
  // 注入代次：每次重新加载构建加一，页面据此前后对照决定是否刷新
  const ctx = { cdpPort: args.cdpPort, token, injectRoot, verbose: args.verbose, gen: 0, source: '' };
  let link = null;
  const buildSource = () => {
    ctx.source = buildInjectSource({
      bundle: getInjectBundle(),
      helperPort: args.helperPort,
      token,
      features: cfg.features,
      injectRoot,
      gen: ctx.gen,
    });
  };
  buildSource();
  // 补注入一律排队执行：定时补注入与手动重新加载撞在一起时，两轮交错登记会在页面上
  // 留下两份「新文档加载时执行」的脚本，之后每次重新加载页面都会多刷新一次。
  let reinjectQueue = Promise.resolve();
  const queuedReinject = () => {
    const run = reinjectQueue.then(() => reinjectPages(link, ctx));
    reinjectQueue = run.catch(() => {});
    return run;
  };
  const reload = async () => {
    if (!link || link.conn.closed) throw new Error('与 ZCode 的调试连接未就绪');
    ctx.gen += 1;
    buildSource();
    markState({ gen: ctx.gen }); // 状态文件里的代次跟着走，外部能看出当前是第几代
    return queuedReinject();
  };
  reloadOnSignal = reload;

  let helperApi;
  try {
    helperApi = await startHelper({ port: args.helperPort, token, dataRoot, verbose: args.verbose, onReload: reload });
  } catch (err) {
    return fail(`[zcper] 辅助服务启动失败（端口 ${args.helperPort} 可能被占用）: ${err.message}`);
  }

  // 3. 连接并注入
  try {
    link = await connectAndInject(ctx);
  } catch (err) {
    helperApi.dispose();
    return fail(`[zcper] 连接 ZCode 调试端口失败: ${err.message}`);
  }
  markState({ status: 'ready', gen: ctx.gen });

  // 4. 常驻主循环：连接断了就探测 ZCode 还在不在，在则重连（重复注册由幂等守卫挡住），
  //    ZCode 退出则启动器跟着退出。连接正常时定期把不是当前代次的页面补注入。
  let reconnecting = false;
  let tick = 0;
  const timer = setInterval(() => {
    void (async () => {
      try {
        if (!link.conn.closed || reconnecting) {
          tick++;
          if (tick % 4 === 0) await queuedReinject();
          return;
        }
        reconnecting = true;
        if (await cdpAlive(args.cdpPort)) {
          log('CDP 连接断开，重连');
          link = await connectAndInject(ctx);
          markState({ status: 'ready', gen: ctx.gen });
        } else {
          console.log('[zcper] ZCode 已退出，启动器随之退出');
          shutdown();
        }
      } catch (err) {
        // 重连或补注入出错都不退出：辅助服务一断，页面上的配置、额度、签到就都没了数据
        console.warn('[zcper] 主循环出错，稍后重试:', err?.message || err);
      } finally {
        reconnecting = false;
      }
    })();
  }, 3000);

  const shutdown = () => {
    clearInterval(timer);
    try { link?.conn.close(); } catch { /* ignore */ }
    try { helperApi.dispose(); } catch { /* ignore */ }
    if (managed) clearState(dataRoot, process.pid);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => {
    if (managed) clearState(dataRoot, process.pid);
  });

  console.log('[zcper] zcode-personal 已接管，ZCode 退出后启动器自动退出');
}

export async function run(argv = []) {
  const args = parseArgs(argv);
  const log = (...a) => { if (args.verbose) console.log('[zcper]', ...a); };

  const exe = resolveZcodeExecutable(args.zcodePath || undefined);
  const installDir = installDirFromExe(exe);
  const dataRoot = resolveDataRootDir();
  fs.mkdirSync(dataRoot, { recursive: true });
  const shared = { exe, installDir, dataRoot, log };

  // 接管模式只用于联调测试，不写状态文件，也不转后台
  if (args.injectOnly) return runHost(args, shared, { managed: false });

  // 已有启动器在管同一个 ZCode 的几种情况都不需要新的后台进程，在当前进程里直接处理。
  // 必须排在转后台之前：转出去以后提示只会进日志文件，终端里看到的是「后台启动器提前退出」。
  const running = findRunningLauncher(dataRoot, args.cdpPort);
  if (args.stop) {
    if (!running) {
      console.log('[zcper] 启动器没有在运行。');
      return 0;
    }
    await stopLauncher(running.pid);
    console.log(`[zcper] 已停止启动器（进程 ${running.pid}）。ZCode 不受影响，界面上的增强会提示后台服务未连接。`);
    return 0;
  }
  if (running) {
    if (args.reload) {
      process.kill(running.pid, 'SIGUSR1');
      console.log(`[zcper] 已通知运行中的启动器（进程 ${running.pid}）重新加载最新构建，界面会刷新一次。`);
      return 0;
    }
    if (!args.restart) {
      // 默认什么都不做，避免把正在用的界面刷新掉
      console.log(`[zcper] 启动器已在运行（进程 ${running.pid}），ZCode 增强已生效，无需重复启动。\n` +
        '       加载最新构建: zcode-personal --reload（界面刷新一次）\n' +
        '       重新启动:     zcode-personal --restart\n' +
        '       停止增强:     zcode-personal --stop');
      return 0;
    }
  }

  if (process.stdin.isTTY && !args.daemon) return daemonize(argv, dataRoot);

  if (running) await stopLauncher(running.pid); // --restart：先停旧的，再以新进程接管
  return runHost(args, shared, { managed: true });
}
