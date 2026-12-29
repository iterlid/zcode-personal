// 本机辅助服务：只监听 127.0.0.1，除 /health 外所有接口都要求随机 token。
// 职责：配置持久化（阶段 3 再加额度数据源与操作类接口）。
// 安全基线（沿用 zcode-pro 的做法）：随机 token 每次启动生成、校验失败一律 401、
// 只接受 127.0.0.1 的 Host 头（防 DNS rebinding）、请求体限制 1MB。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadProviderRegistry } from './providers.mjs';
import { createClock } from './clock.mjs';
import { getQuotaSummary, runMinimaxCheckinClaim, useMinimaxResetCard } from './quota.mjs';
import { createContinueClaim, createResetLock } from './reset-lock.mjs';
import { projectRoots, sessionRate, taskStates, taskTitles } from './zcode-db.mjs';
import { fetchProviderModels } from './provider-models.mjs';

const MAX_BODY = 1024 * 1024;
const CONFIG_VERSION = 1;

export function defaultConfig() {
  return {
    version: CONFIG_VERSION,
    features: {
      badge: true, // 头像注入标志
      enhanceMarks: false, // 标出增强元素：描边并写出功能名，默认关闭
      dashboard: true, // 仪表盘（alt+d / 侧栏入口）
      contextPop: true, // 环状图标弹窗增强
      panelEntry: true, // 侧栏「个人面板」入口
      pluginPanelsEntry: true, // 打开面板的第三方插件卡片
      pluginCuration: true, // 应用插件推荐列表编排
      sessionFailover: true, // 会话级额度策略
      sessionSpeed: true, // 环状弹窗里的输出速率（tokens/s）
      sessionLinks: true, // 回答里的会话编号显示成任务名链接
      providerModels: true, // 模型设置弹窗里的「获取供应商模型」按钮
      projectMenu: true, // 项目右键菜单的「打开文件夹 / 复制路径」
      promptEnhance: true, // 输入框旁的「增强提示词」按钮
    },
    dashboard: {
      shortcut: 'alt+d',
      layout: [], // [{id, type, col, row, w, h}]，编辑布局后由注入侧写回
    },
    pluginCuration: {
      hidden: [], // 隐藏的推荐插件名
      pinned: [], // 置顶的推荐插件名（按数组顺序）
    },
    quota: {
      refreshSeconds: 60,
      sources: [], // [{id, name, kind, enabled, ...kind 自带字段}]
      sidebarPanel: { entries: [], collapsed: false }, // 「打开」页里「我的面板」区块的条目：[{ id, label }]
      failover: {
        candidates: [], // 全局候选顺序 [{model, source?}]，source 是渠道在 sources 里的 id
        resetUseWithinDays: 0, // 重置到期不足此天数才自动使用；0 表示不限，额度耗尽就用最早到期的那张（与注入侧、说明文档一致）
        waitIfResetWithinMin: 30, // 离额度自动恢复不到这么多分钟时优先等待，不切换
        continueText: '继续',
        expiryReminderDays: 3, // 重置卡与重置额度还剩几天到期时开始提醒；0 表示不提醒
      },
      sessionPolicies: {}, // '<会话id>': {enabled, candidates?}，会话级额度策略
    },
  };
}

function deepMergeDefaults(defaults, loaded) {
  const out = Array.isArray(defaults) ? [...defaults] : { ...defaults };
  for (const key of Object.keys(loaded || {})) {
    const lv = loaded[key];
    const dv = out[key];
    if (lv && typeof lv === 'object' && !Array.isArray(lv) && dv && typeof dv === 'object' && !Array.isArray(dv)) {
      out[key] = deepMergeDefaults(dv, lv);
    } else {
      out[key] = lv;
    }
  }
  return out;
}

export function configPathFor(dataRoot) {
  return path.join(dataRoot, 'zcode-personal.json');
}

// 配置文件里的原始内容，不补默认值。文件不存在按空对象；
// 文件损坏时带上 _unreadable 标记：按默认值运行，但绝不回写覆盖，等用户修好文件
function readRawConfig(dataRoot) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPathFor(dataRoot), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return raw;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[zcper] 配置文件读取失败，按默认值运行（不会回写）:', err.message);
      return { _unreadable: true };
    }
    return {};
  }
}

// 对外给的配置 = 默认值 + 文件里用户设过的内容
export function loadConfig(dataRoot) {
  return deepMergeDefaults(defaultConfig(), readRawConfig(dataRoot));
}

export function saveConfig(dataRoot, cfg) {
  const p = configPathFor(dataRoot);
  const tmp = `${p}.tmp`;
  try { fs.unlinkSync(tmp); } catch { /* 不存在就算了 */ }
  // 原子写：先写临时文件再改名，mode 0600 限本人读写
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...CORS_HEADERS,
  });
  res.end(body);
}

const CORS_HEADERS = {
  // 注入页面在 file:// 下源为 null，跨源回调必须带 CORS 头；自定义 token 头还会先触发
  // OPTIONS 预检。接口本身靠随机 token 鉴权、不用 cookie，放开来源不影响安全性。
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// 用系统的文件管理器打开一个本机项目的文件夹。路径由后台从 ZCode 的项目记录里按项目编号查，
// 不接受页面直接给路径；打开之前再核对一次它确实是个存在的目录。
// 打开命令可用环境变量换掉（回归测试用它避免真的弹出文件管理器窗口）
function openCommand() {
  const custom = process.env.ZCPERSONAL_OPEN_CMD;
  return custom ? { file: custom, args: [] } : { file: 'xdg-open', args: [] };
}

export async function openProjectFolder(dataRoot, projectId) {
  const roots = await projectRoots(dataRoot, projectId);
  const target = roots.find((r) => r.primary)?.path || roots[0]?.path;
  if (!target) throw new Error('这个项目在本机没有可打开的文件夹');
  let st = null;
  try {
    st = await fs.promises.stat(target);
  } catch {
    throw new Error('项目的文件夹不存在，或者当前用户无权访问');
  }
  if (!st.isDirectory()) throw new Error('项目记录里的路径不是一个文件夹');
  const cmd = openCommand();
  await new Promise((resolve, reject) => {
    execFile(cmd.file, [...cmd.args, target], { timeout: 8000 }, (err) => {
      if (err) reject(new Error(err.code === 'ENOENT' ? '系统里找不到打开文件夹的命令（xdg-open）' : '没能打开文件夹'));
      else resolve();
    });
  });
  return target;
}

// MiniMax 数据源的区域。接口只认配置里第一个启用的 MiniMax 数据源，同一个区域就是同一个账号
function minimaxRegionOf(cfg) {
  const source = (cfg.quota.sources || []).find((s) => s.kind === 'minimax' && s.enabled);
  return source?.region === 'global' ? 'global' : 'cn';
}

// 重置锁按账号记：账号套餐按提供方编号（页面给的是应用额度服务用的那一个），MiniMax 按区域
function resetLockKeyOf(body, cfg) {
  const id = String(body?.id ?? '').trim();
  if (body?.kind === 'native' && id) return `native:${id.slice(0, 200)}`;
  if (body?.kind === 'minimax') return `minimax:${minimaxRegionOf(cfg)}`;
  return '';
}

export function startHelper({ port, token, dataRoot, verbose = false, onReload }) {
  // 业务时间（台账期、登记的有效期、额度缓存的保质期）都从这一个时钟读，平时就是真实时间。
  // 回归测试设了 ZCPERSONAL_TEST_CLOCK=1 之后多出一个只有测试才有的接口 POST /__test/clock，把时间往前拨
  const clock = createClock();
  const testClock = process.env.ZCPERSONAL_TEST_CLOCK === '1';
  // 台账期默认 3 分钟；无头回归用环境变量把它缩短，才好在几秒内验证「过期后可以重新重置」
  const cooldownMs = Number(process.env.ZCPERSONAL_RESET_COOLDOWN_MS);
  const resetLock = createResetLock({ now: clock.now, ...(cooldownMs > 0 ? { cooldownMs } : {}) });
  // 接续登记默认 90 秒没续期就作废；回归同样用环境变量缩短，才好在几秒内验证「窗口没续期，别的窗口接手」
  const continueLeaseMs = Number(process.env.ZCPERSONAL_CONTINUE_LEASE_MS);
  const continueClaim = createContinueClaim({ now: clock.now, ...(continueLeaseMs > 0 ? { leaseMs: continueLeaseMs } : {}) });
  const CONTINUE_ROUTES = {
    '/action/continue-claim': (body) => continueClaim.claim(body.session, body.event, { fresh: body.fresh === true }),
    '/action/continue-renew': (body) => ({ renewed: continueClaim.renew(body.session, body.ticket) }),
    '/action/continue-release': (body) => {
      continueClaim.release(body.session, body.ticket);
      return {};
    },
    '/action/continue-done': (body) => ({
      recorded: continueClaim.finish(body.session, body.ticket, { event: body.event, sent: body.sent === true, note: body.note }),
    }),
  };
  const hostOk = (req) => {
    const h = req.headers.host || '';
    return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
  };
  const tokenOk = (req) => Boolean(token) && req.headers['x-zcper-token'] === token;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (err?.message === 'BODY_TOO_LARGE') sendJson(res, 413, { error: 'body too large' });
      else sendJson(res, 500, { error: err?.message || String(err) });
    });
  });

  async function handle(req, res) {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const route = url.pathname;

    if (!hostOk(req)) return sendJson(res, 403, { error: 'host not allowed' });

    // CORS 预检：直接放行，真正的鉴权在后续实际请求里做
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...CORS_HEADERS, 'access-control-max-age': '600' });
      return res.end();
    }

    // 健康检查不需要 token，给启动器做就绪探测用
    if (route === '/health' && req.method === 'GET') return sendJson(res, 200, { ok: true });

    if (!tokenOk(req)) return sendJson(res, 401, { error: 'unauthorized' });

    // 只有回归测试才有（设了 ZCPERSONAL_TEST_CLOCK=1）：把业务时间往前拨，请求体 { jumpMs }（一共拨了多少）。平时没有这个接口
    if (testClock && route === '/__test/clock' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      return sendJson(res, 200, { ok: true, jump: clock.setJump(body.jumpMs) });
    }

    if (route === '/config' && req.method === 'GET') {
      return sendJson(res, 200, loadConfig(dataRoot));
    }

    // v2 provider 注册表（脱敏：无密钥）。注入侧用它把当前模型解析到 provider 的
    // baseURL，再由 baseURL 匹配额度数据源——权威识别不依赖界面显示文本
    if (route === '/providers' && req.method === 'GET') {
      return sendJson(res, 200, loadProviderRegistry(dataRoot));
    }

    if (route === '/config' && req.method === 'POST') {
      // 按顶层键合并：请求只提交自己的那段，不整份覆盖
      let patch;
      try {
        patch = JSON.parse(await readBody(req));
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return sendJson(res, 400, { error: 'expected object' });
      }
      if (patch.version !== undefined && patch.version !== CONFIG_VERSION) {
        return sendJson(res, 400, { error: 'version mismatch' });
      }
      const raw = readRawConfig(dataRoot);
      if (raw._unreadable) {
        return sendJson(res, 409, { error: 'config file unreadable, fix it first' });
      }
      // 落盘的只有用户设过的内容：以文件里现有的内容为底合并这次的改动，不把默认值写进文件。
      // 否则任何一次保存都会把当时的默认值固化下来，以后代码里默认值变了也到不了用户这里
      const next = deepMergeDefaults(raw, patch);
      saveConfig(dataRoot, next);
      if (verbose) console.log('[zcper] 配置已更新:', Object.keys(patch).join(', '));
      return sendJson(res, 200, deepMergeDefaults(defaultConfig(), next)); // 回给页面的仍是补齐默认值的完整配置
    }

    // 订阅额度聚合：单源带 TTL 缓存，POST /quota/refresh 强制刷新
    if (route === '/quota/summary' && (req.method === 'GET' || req.method === 'POST')) {
      const cfg = loadConfig(dataRoot);
      return sendJson(res, 200, await getQuotaSummary(cfg.quota.sources, {
        now: clock.now,
        refreshSeconds: cfg.quota.refreshSeconds,
        force: req.method === 'POST',
      }));
    }

    // 手动补签：界面侧必须先弹确认框再调这里
    if (route === '/action/minimax-checkin' && req.method === 'POST') {
      const cfg = loadConfig(dataRoot);
      const source = (cfg.quota.sources || []).find((s) => s.kind === 'minimax' && s.enabled);
      const region = source?.region === 'global' ? 'global' : 'cn';
      try {
        return sendJson(res, 200, { ok: true, result: await runMinimaxCheckinClaim(region) });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: err.message });
      }
    }

    // 使用重置卡：会真实消耗一张卡，界面侧必须先做两段确认再调这里
    if (route === '/action/minimax-reset-use' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      const cardId = String(body?.cardId ?? '');
      if (!cardId) return sendJson(res, 400, { error: 'missing cardId' });
      const cfg = loadConfig(dataRoot);
      const region = minimaxRegionOf(cfg);
      const lockKey = `minimax:${region}`;
      // 带了重置锁来的是智能继续，没带的是弹窗里手动用卡。智能继续必须确实持有这个账号的重置锁，
      // 绕过排队的请求不执行：同一时刻只能有一个窗口在重置
      const ticket = String(body?.ticket ?? '');
      if (ticket && resetLock.holder(lockKey)?.ticket !== ticket) {
        return sendJson(res, 200, { ok: false, error: '重置锁已经不在手里，这次没有用卡' });
      }
      const session = ticket ? String(body?.session ?? '').slice(0, 200) : '';
      try {
        const result = await useMinimaxResetCard(cardId, region);
        if (verbose) console.log(`[zcper] 已使用重置卡 ${cardId}: ${result.outcome}`);
        // 用掉了就记进台账（手动用卡也一样）：正在排队准备自动重置的窗口看到台账就只继续，不会再扣一张
        if (result.outcome === 'SUCCESS' || result.outcome === 'REPLAYED') {
          resetLock.record(lockKey, { label: '一次重置卡', session });
        }
        return sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        // 请求已经发出去、结果却没拿回来：卡可能已经扣了。同样记进台账，不让别的窗口紧接着再重置一次
        if (err?.sent === true) resetLock.record(lockKey, { label: '一次重置卡（结果没有确认）', session });
        return sendJson(res, 200, { ok: false, error: err.message, ...(err?.sent === true ? { maybeUsed: true } : {}) });
      }
    }

    // 智能继续用重置的第一步：向后台要这个账号的重置锁（见 reset-lock.mjs）。
    // 排到之后两种结果：拿到锁（返回 ticket，重置做完调 /action/reset-end 交还），
    // 或者台账里记着这个账号刚重置过（grant 为假、reason 是 already-reset），页面只发接续文本
    if (route === '/action/reset-begin' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      const key = resetLockKeyOf(body, loadConfig(dataRoot));
      if (!key) return sendJson(res, 400, { error: 'unknown reset target' });
      const begun = await resetLock.begin(key, String(body?.session ?? '').slice(0, 200));
      if (verbose) console.log(`[zcper] 重置锁 ${key}: ${begun.grant ? '已发出' : begun.reason}`);
      return sendJson(res, 200, { ok: true, ...begun });
    }

    // 重置做完后交还重置锁：用掉了、没做成、或者发现额度已经恢复不用重置，都要交还。
    // used 为真表示这次真的用掉了一次重置，记进台账
    if (route === '/action/reset-end' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      const key = resetLockKeyOf(body, loadConfig(dataRoot));
      if (key && body?.ticket) {
        resetLock.end(key, String(body.ticket), {
          used: body?.used === true,
          label: String(body?.label ?? '').slice(0, 200),
          session: String(body?.session ?? '').slice(0, 200),
        });
      }
      return sendJson(res, 200, { ok: true });
    }

    // 智能继续的跨窗口登记（见 reset-lock.mjs 的 createContinueClaim）。四个接口都按会话编号记：
    // claim 要处理某个会话的某一趟出错（fresh 为真表示来的窗口自己看着这趟出错发生）；renew 是持有者续期；
    // release 是这次不处理了、不记结果；done 是这一趟出错处理完了（发过继续，或者确认没有可用的动作），别的窗口不会再处理它
    if (CONTINUE_ROUTES[route] && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      const session = String(body?.session ?? '').slice(0, 200);
      const event = String(body?.event ?? '').slice(0, 300);
      const result = await CONTINUE_ROUTES[route]({ ...body, session, event });
      if (verbose && route === '/action/continue-claim') console.log(`[zcper] 接续登记 ${session}: ${result.grant ? '已发出' : result.reason}`);
      return sendJson(res, 200, { ok: true, ...result });
    }

    // ZCode 自己的本地数据（只读）：会话编号 → 任务名；项目编号 → 文件夹路径
    if (route === '/zcode/task-titles' && req.method === 'GET') {
      const ids = String(url.searchParams.get('ids') || '').split(',').map((x) => x.trim()).filter(Boolean);
      return sendJson(res, 200, { tasks: await taskTitles(dataRoot, ids) });
    }
    // 会话编号 → 停没停、出错原因、所用模型、工作区（智能继续用）
    if (route === '/zcode/task-states' && req.method === 'GET') {
      const ids = String(url.searchParams.get('ids') || '').split(',').map((x) => x.trim()).filter(Boolean);
      return sendJson(res, 200, { tasks: await taskStates(dataRoot, ids) });
    }
    // 当前会话的输出速率（环状弹窗里那一行），数据来自 ZCode 自己记的请求用量
    if (route === '/zcode/session-rate' && req.method === 'GET') {
      return sendJson(res, 200, await sessionRate(dataRoot, url.searchParams.get('session')));
    }
    if (route === '/zcode/project-roots' && req.method === 'GET') {
      return sendJson(res, 200, { roots: await projectRoots(dataRoot, url.searchParams.get('projectId')) });
    }

    // 打开一个本机项目的文件夹。界面侧是项目右键菜单里的「打开文件夹」
    if (route === '/action/open-project-folder' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      try {
        return sendJson(res, 200, { ok: true, path: await openProjectFolder(dataRoot, body?.projectId) });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: err.message });
      }
    }

    // 向供应商拉取模型列表。接口地址和密钥是弹窗里正在填的内容，只在这一次请求里使用
    if (route === '/action/provider-models' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return sendJson(res, 400, { error: 'invalid json' });
      }
      try {
        return sendJson(res, 200, { ok: true, ...(await fetchProviderModels(body)) });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: err.message });
      }
    }

    // 重新加载增强脚本：启动器重新读取 dist/inject.js 并刷新页面。
    // 界面上是个人面板里的「重新加载增强」按钮，改完构建不用退出 ZCode。
    if (route === '/action/reload-inject' && req.method === 'POST') {
      if (!onReload) return sendJson(res, 404, { error: 'reload not supported' });
      try {
        return sendJson(res, 200, { ok: true, pages: await onReload() });
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: err.message });
      }
    }

    return sendJson(res, 404, { error: 'not found' });
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      if (verbose) console.log(`[zcper] 辅助服务已启动: http://127.0.0.1:${port}`);
      resolve({
        server,
        dispose() {
          try {
            server.closeAllConnections();
          } catch { /* 老版本没有这个方法 */ }
          server.close();
        },
      });
    });
  });
}
