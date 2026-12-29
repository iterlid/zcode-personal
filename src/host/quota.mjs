// 订阅额度数据源框架（宿主侧）。
// 两种数据源：
// - kind "minimax"：读本机 MiniMax 登录态调套餐余量与签到状态接口；
//   token 过期时委托给本机每日签到脚本（--status-only）完成续期并回写客户端登录态，
//   自己不做 OAuth 轮换，避免和签到脚本的凭证维护互相踩坏。
// - kind "custom"：配置里填 endpoint、请求头和 JSON 提取路径，接新订阅不改代码。
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// MiniMax 常量，与客户端 3.1.x 的真实请求对齐（参考 ~/.local/share/minimax-checkin/minimax_checkin.py）
const MINIMAX_REGIONS = {
  cn: { agent: 'https://agent.minimax.cn', platform: 'https://www.minimaxi.com', authDir: 'cn' },
  global: { agent: 'https://agent.minimax.io', platform: 'https://platform.minimax.io', authDir: 'en' },
};
const SIGN_SALT = 'I*7Cf%WZ#S&%1RlZJ&C2';
const SIGN_SUFFIX = 'ooui';
const CLIENT_ID = 'mcode-public';
const APP_ID = '3001';
const BIZ_ID = '3';
const VERSION_CODE = '22201';
// 签到脚本路径，凭证续期委托给它；可用环境变量覆盖
function minimaxScriptPath() {
  return (
    process.env.ZCPERSONAL_MINIMAX_SCRIPT ||
    path.join(os.homedir(), '.local/share/minimax-checkin/minimax_checkin.py')
  );
}

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

// MiniMax 两类接口的域名：platform 是账户与套餐接口，agent 是需要签名的客户端接口。
// 环境变量 ZCPERSONAL_MINIMAX_HOST_PLATFORM / ZCPERSONAL_MINIMAX_HOST_AGENT 可以指到别处，
// 无头回归测试用它把请求全部引到本地假服务，不碰真实账号。
function minimaxHost(region, kind) {
  const fromEnv = process.env[`ZCPERSONAL_MINIMAX_HOST_${kind.toUpperCase()}`];
  return fromEnv || MINIMAX_REGIONS[region]?.[kind] || MINIMAX_REGIONS.cn[kind];
}

function readJsonSafe(p) {
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

// 读 MiniMax 凭证：优先签到脚本维护的缓存（含续期后的新 token），回退客户端登录态。
// 联调测试用 ZCPERSONAL_MINIMAX_TOKEN_FILE 指定假凭证文件；设了它就只读这个文件，
// 文件里没有凭证就当未登录，绝不回退到本机真实登录态。
export function readMinimaxCredentials(region = 'cn') {
  const overrideFile = process.env.ZCPERSONAL_MINIMAX_TOKEN_FILE;
  const cached = readJsonSafe(overrideFile || path.join(os.homedir(), '.minimax/checkin/token.json'));
  const cred = cached.credentials || {};
  if (cred.accessToken) {
    return { ...cred, identity: cached.identity || {}, source: overrideFile ? 'override' : 'cache' };
  }
  if (overrideFile) return null;
  const authDir = MINIMAX_REGIONS[region]?.authDir || 'cn';
  for (const env of ['prod', 'staging']) {
    const p = path.join(os.homedir(), '.minimax/auth', env, authDir, CLIENT_ID, 'auth.json');
    const data = readJsonSafe(p);
    for (const record of Object.values(data.records || {})) {
      if (record && record.accessToken) {
        return {
          accessToken: record.accessToken,
          refreshToken: record.refreshToken || '',
          expiresAtMs: Number(record.expiresAtMs) || 0,
          identity: {},
          source: p,
        };
      }
    }
  }
  return null;
}

// token 过期（或临近过期 60 秒内）时跑一次签到脚本的 --status-only：它会续期并回写客户端登录态
function runMinimaxScript() {
  const script = minimaxScriptPath();
  if (!fs.existsSync(script)) {
    return Promise.reject(new Error(`签到脚本不存在（${script}），无法续期凭证`));
  }
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/python3',
      [script, '--status-only', '--json'],
      { timeout: 60000 },
      (err, stdout) => {
        if (err) return reject(new Error(`签到脚本执行失败: ${err.message}`));
        resolve(stdout);
      },
    );
  });
}

async function ensureFreshMinimaxToken(region) {
  let cred = readMinimaxCredentials(region);
  if (!cred) throw new Error('未找到 MiniMax 登录态（~/.minimax），请先登录 MiniMax Code 客户端');
  const expiringSoon = cred.expiresAtMs && Date.now() > cred.expiresAtMs - 60000;
  if (!expiringSoon) return cred;
  await runMinimaxScript();
  cred = readMinimaxCredentials(region);
  if (!cred) throw new Error('续期后仍读不到 MiniMax 凭证');
  return cred;
}

function minimaxPlatformHost(region) {
  return minimaxHost(region, 'platform');
}

// 复刻客户端的查询参数与签名（md5 三件套），签到状态接口在 agent 域名下需要签名。
// opts.host 覆盖请求域名（账户类接口在平台域名下），opts.query 是接口自己的查询参数，
// 与官方前端一致排在通用参数前面；签名串与实际请求用同一份参数顺序拼出，服务端按实际请求校验。
function minimaxSignedFetch(region, cred, apiPath, bodyObj, opts = {}) {
  const host = opts.host || minimaxHost(region, 'agent');
  const ident = cred.identity || {};
  const ms = Math.floor(Date.now() / 1000) * 1000;
  const offset = -new Date().getTimezoneOffset() * 60;
  const params = [
    ...Object.entries(opts.query || {}).map(([k, v]) => [k, String(v)]),
    ['device_platform', 'web'],
    ['biz_id', BIZ_ID],
    ['app_id', APP_ID],
    ['version_code', VERSION_CODE],
    ['unix', String(ms)],
    ['timezone_offset', String(offset)],
    ['is_desktop', '1'],
    ['desktop_version', String(ident.app_version || '3.1.0')],
    ['sys_language', 'zh'],
    ['lang', 'zh'],
    ['uuid', String(ident.uuid || '')],
    ['device_id', String(ident.device_id || '')],
    ['os_name', 'Linux'],
    ['browser_name', 'Chrome'],
    ['device_memory', '32'],
    ['cpu_core_num', '20'],
    ['browser_language', 'zh-CN'],
    ['browser_platform', 'Linux'],
    ['user_id', String(ident.user_id || '0')],
    ['op_ticket', 'undefined'],
    ['screen_width', '1746'],
    ['screen_height', '982'],
    ['token', 'null'],
  ];
  const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
  const signedPath = `${apiPath}?${params.map(([k, v]) => `${k}=${v}`).join('&')}&client=desktop`;
  const sec = Math.floor(ms / 1000);
  const query = `${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}&client=desktop`;
  return fetch(`${host}${apiPath}?${query}`, {
    method: bodyObj ? 'POST' : 'GET',
    headers: {
      'user-agent':
        'MiniMaxAgent Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) MiniMax/3.1.0 Chrome/148.0.7778.280 Safari/537.36',
      origin: host,
      referer: `${host}/`,
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      authorization: `Bearer ${cred.accessToken}`,
      // 客户端自研签名三件套
      yy: md5(encodeURIComponent(signedPath) + '_' + (bodyStr || '{}') + md5(String(ms)) + SIGN_SUFFIX),
      'x-timestamp': String(sec),
      'x-signature': md5(`${sec}${SIGN_SALT}${bodyStr}`),
    },
    body: bodyObj ? bodyStr : undefined,
  });
}

const MODEL_NAME_ZH = {
  general: '通用',
  video: '视频',
  music: '音乐',
  image: '图片',
  agent: '智能体',
  speech: '语音',
};

// 套餐余量：平台域名下的公开接口，只要 Bearer token，不用签名
async function fetchMinimaxRemains(region, cred) {
  const base = minimaxHost(region, 'platform');
  const res = await fetch(`${base}/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode`, {
    headers: { accept: 'application/json', authorization: `Bearer ${cred.accessToken}` },
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (!res.ok) throw new Error(`套餐余量接口 ${res.status}`);
  const data = await res.json();
  if (Number(data?.base_resp?.status_code) !== 0) {
    throw new Error(`套餐余量接口业务错误: ${data?.base_resp?.status_msg || '未知'}`);
  }
  const lines = [];
  for (const m of Array.isArray(data.model_remains) ? data.model_remains : []) {
    const name = MODEL_NAME_ZH[m.model_name] || m.model_name || '未知';
    pushRemainsLine(lines, `${name}·当前窗口`, m.current_interval_total_count, m.current_interval_usage_count, m.current_interval_remaining_percent, m.end_time);
    pushRemainsLine(lines, `${name}·本周`, m.current_weekly_total_count, m.current_weekly_usage_count, m.current_weekly_remaining_percent, m.weekly_end_time);
  }
  return lines;
}

// 把一个配额条目转成展示行。字段语义（2026-12-20 对照接口自带的百分比字段核实）：
// total_count 是这个窗口的配额总量，usage_count 是「剩余可用次数」而不是已用次数；
// remaining_percent 是权威的剩余百分比。有的条目（如 general）不按次数计，
// counts 全是 0 但百分比有值，此时只展示百分比。已用 = 总量 - 剩余可用。
function pushRemainsLine(lines, name, totalCount, usableCount, remainingPercent, resetAtMs) {
  const total = Number(totalCount) || 0;
  const usable = Number(usableCount) || 0;
  const percent = Number(remainingPercent);
  const hasPercent = Number.isFinite(percent);
  if (total > 0) {
    const used = Math.max(0, total - usable);
    lines.push({
      name,
      used,
      total,
      percent: Math.max(0, Math.min(100, Math.round(hasPercent ? percent : (usable / total) * 100))),
      resetAtMs: Number(resetAtMs) || 0,
    });
    return;
  }
  // 没有次数配额、只有百分比（按量计的模型）
  if (hasPercent) {
    lines.push({
      name,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      resetAtMs: Number(resetAtMs) || 0,
    });
  }
}

// 签到状态：agent 域名下需要签名的接口；失败不阻塞整卡，降级为空
async function fetchMinimaxCheckin(region, cred) {
  try {
    const res = await minimaxSignedFetch(region, cred, '/minimax-cloud/api/v1/signin/status');
    if (!res.ok) return null;
    const data = await res.json();
    if (Number(data?.base_resp?.status_code) !== 0) return null;
    const days = Array.isArray(data?.data?.days) ? data.data.days : [];
    const today = days.find((d) => d.is_today) || null;
    const claimed = days.filter((d) => d.status === 3).length;
    return {
      claimedDays: claimed,
      todayClaimable: today ? today.status === 2 : false,
      todayClaimed: today ? today.status === 3 : false,
    };
  } catch {
    return null;
  }
}

// 401 时续期一次再重试：fn 收到可用凭证，抛 UNAUTHORIZED 触发续期
async function withMinimaxAuthRetry(region, fn) {
  let cred = await ensureFreshMinimaxToken(region);
  try {
    return await fn(cred);
  } catch (err) {
    if (err?.message !== 'UNAUTHORIZED') throw err;
    await runMinimaxScript();
    cred = readMinimaxCredentials(region);
    if (!cred) throw new Error('续期后仍读不到 MiniMax 凭证');
    return fn(cred);
  }
}

// 卡片显示名：官方前端依次取 card_name / name / title 字段，extra 若是 JSON 再从里面找，
// 都没有就叫「完全重置」。
function resetCardName(card) {
  const KEYS = ['card_name', 'name', 'title'];
  const pick = (obj) => {
    if (!obj || typeof obj !== 'object') return '';
    for (const k of KEYS) {
      if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
    }
    return '';
  };
  const direct = pick(card);
  if (direct) return direct;
  if (typeof card.extra === 'string' && card.extra.trim()) {
    try {
      const fromExtra = pick(JSON.parse(card.extra));
      if (fromExtra) return fromExtra;
    } catch {
      // extra 是普通说明文字（如「MCode 全员重置卡发放」），不是 JSON
    }
  }
  return '完全重置';
}

// 可用重置卡（官方客户端「设置 → 用量 → 限额重置」里的那张卡）。
// 接口在平台域名下、带签名；只保留未过期的卡，按到期时间从近到远排。
// 与官方前端一致的请求：GET /backend/account/reset_card/list?page=1&size=20
async function fetchMinimaxResetCards(region, cred) {
  const res = await minimaxSignedFetch(region, cred, '/backend/account/reset_card/list', undefined, {
    host: minimaxPlatformHost(region),
    query: { page: 1, size: 20 },
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (!res.ok) throw new Error(`重置卡接口 ${res.status}`);
  const data = await res.json();
  const code = Number(data?.base_resp?.status_code);
  if (code === 1004) throw new Error('UNAUTHORIZED');
  if (code !== 0) throw new Error(data?.base_resp?.status_msg || `重置卡接口业务错误 ${code}`);
  const now = Date.now();
  const cards = (Array.isArray(data.cards) ? data.cards : [])
    .map((c) => ({
      id: String(c?.card_id ?? ''),
      sourceType: String(c?.source_type ?? ''),
      outBizNo: String(c?.out_biz_no ?? ''),
      createdAt: Number(c?.create_time) || 0,
      expireAt: Number(c?.expire_time) || 0,
      name: resetCardName(c),
    }))
    .filter((c) => c.id && c.sourceType && c.outBizNo && c.expireAt > now)
    .sort((a, b) => a.expireAt - b.expireAt);
  return { cards, total: Number(data.total) || cards.length };
}

// MiniMax 数据源主体：401 时续期一次再重试
async function minimaxQuota(source) {
  const region = MINIMAX_REGIONS[source.region] ? source.region : 'cn';
  const lines = await withMinimaxAuthRetry(region, (cred) => fetchMinimaxRemains(region, cred));
  const cred = readMinimaxCredentials(region);
  const checkin = await fetchMinimaxCheckin(region, cred);
  // 重置卡拿不到不拖累额度行，单独给出错误原因
  let resetCards = [];
  let resetCardsError;
  try {
    ({ cards: resetCards } = await withMinimaxAuthRetry(region, (c) => fetchMinimaxResetCards(region, c)));
  } catch (err) {
    resetCardsError = err?.message || String(err);
  }
  return { lines, checkin, resetCards, ...(resetCardsError ? { resetCardsError } : {}) };
}

// custom 数据源：按配置请求并把 JSON 路径映射成行
function pickPath(obj, dotPath) {
  let cur = obj;
  for (const key of String(dotPath || '').split('.')) {
    if (!key) continue;
    if (cur === undefined || cur === null) return undefined;
    cur = cur[key];
  }
  return cur;
}

async function customQuota(source) {
  if (!source.endpoint) throw new Error('custom 数据源缺少 endpoint 配置');
  const headers = { accept: 'application/json' };
  for (const [k, v] of Object.entries(source.headers || {})) headers[k.toLowerCase()] = v;
  let res;
  try {
    res = await fetch(source.endpoint, {
      method: source.method || 'GET',
      headers,
      body: source.body !== undefined ? JSON.stringify(source.body) : undefined,
    });
  } catch (err) {
    const cause = err?.cause?.code || err?.message || 'unknown';
    console.error(`[zcper] customQuota fetch 失败: ${source.endpoint} → ${cause}`, err?.cause?.message || '');
    throw new Error(`接口请求失败（${cause}）`);
  }
  if (!res.ok) throw new Error(`接口 ${res.status}`);
  const data = await res.json();
  const pick = source.pick || {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const lines = [];
  if (pick.used !== undefined || pick.total !== undefined) {
    const used = num(pickPath(data, pick.used));
    const total = num(pickPath(data, pick.total));
    const resetAt = pick.resetAt !== undefined ? num(pickPath(data, pick.resetAt)) : 0;
    lines.push({
      name: '余量',
      used,
      total,
      percent: total > 0 ? Math.max(0, Math.min(100, Math.round(((total - used) / total) * 100))) : 0,
      resetAtMs: resetAt,
    });
  }
  if (pick.balance !== undefined) {
    lines.push({ name: '余额', value: String(pickPath(data, pick.balance)) });
  }
  if (!lines.length) throw new Error('配置的 pick 路径没有取到任何字段');
  return { lines };
}

// 聚合入口：单源缓存，TTL 取配置 quota.refreshSeconds（默认 60 秒）
const summaryCache = new Map(); // sourceId -> { value, at }

// now 是「业务时间」的来源，平时就是 Date.now；回归测试会换成能往前拨的时钟（见 clock.mjs），
// 这样缓存过期不用真等
export async function getQuotaSummary(sources, { refreshSeconds = 60, force = false, now = Date.now } = {}) {
  const ttl = Math.max(15, Number(refreshSeconds) || 60) * 1000;
  const list = Array.isArray(sources) ? sources : [];
  const jobs = list.map(async (source) => {
    const id = source.id || source.kind;
    if (!source.enabled) {
      return { id, name: source.name || id, kind: source.kind, enabled: false, state: 'disabled' };
    }
    const cached = summaryCache.get(id);
    if (!force && cached && now() - cached.at < ttl) {
      return cached.value;
    }
    let value;
    try {
      const result = source.kind === 'minimax' ? await minimaxQuota(source) : source.kind === 'custom' ? await customQuota(source) : null;
      if (!result) {
        value = { id, name: source.name || id, kind: source.kind, enabled: true, state: 'error', error: `未知数据源类型: ${source.kind}`, updatedAt: now() };
      } else {
        value = { id, name: source.name || id, kind: source.kind, enabled: true, state: 'ok', ...result, updatedAt: now() };
      }
    } catch (err) {
      value = { id, name: source.name || id, kind: source.kind, enabled: true, state: 'error', error: err.message, updatedAt: now() };
    }
    summaryCache.set(id, { value, at: now() });
    return value;
  });
  return { sources: await Promise.all(jobs) };
}

// 清空额度缓存：用了重置卡或补签之后，下一次 /quota/summary 要拿到新数据
export function invalidateQuotaCache() {
  summaryCache.clear();
}

// 使用一张重置卡（会真实消耗卡片，界面侧必须先做确认）。
// 与官方前端一致的请求：POST /backend/account/reset_card/use，请求体是卡片自带的
// source_type 与 out_biz_no；out_biz_no 是这张卡的幂等号，结果不明时重试同一张卡不会重复扣。
// 返回 { outcome, cardId }，outcome 取值与官方前端一致：
// SUCCESS 成功 / REPLAYED 此前已完成 / EXPIRED 已过期 / NOT_FOUND 不存在 /
// RETRYABLE_FAIL 可重试的失败 / LOCK_BUSY 同一操作进行中。
export async function useMinimaxResetCard(cardId, region = 'cn') {
  const id = String(cardId ?? '');
  if (!id) throw new Error('缺少重置卡编号');
  const post = (cred, card) => minimaxSignedFetch(
    region,
    cred,
    '/backend/account/reset_card/use',
    { source_type: card.sourceType, out_biz_no: card.outBizNo },
    { host: minimaxPlatformHost(region) },
  );
  try {
    return await withMinimaxAuthRetry(region, async (cred) => {
      const { cards } = await fetchMinimaxResetCards(region, cred);
      const card = cards.find((c) => c.id === id);
      if (!card) return { outcome: 'NOT_FOUND', cardId: id };
      // 用卡请求发出去之后出的错都标上 sent：卡有没有扣不确定，调用方按「可能已经扣了」处理。
      // 401 和 1004 是没登录，服务端没有处理这次请求，不算
      const unknown = (message) => Object.assign(new Error(message), { sent: true });
      let res;
      try {
        res = await post(cred, card);
      } catch (err) {
        throw unknown(err?.message || String(err));
      }
      if (res.status === 401) throw new Error('UNAUTHORIZED');
      if (!res.ok) throw unknown(`重置接口 ${res.status}`);
      const data = await res.json();
      const code = Number(data?.base_resp?.status_code);
      if (code === 1004) throw new Error('UNAUTHORIZED');
      if (code !== 0) throw unknown(data?.base_resp?.status_msg || `重置接口业务错误 ${code}`);
      return { outcome: String(data?.outcome || ''), cardId: card.id };
    });
  } finally {
    invalidateQuotaCache();
  }
}

// 供签到按钮调用：手动签到走签到脚本的完整流程（含领取与凭证续期），需要用户在界面确认后触发。
// 脚本用 --json 时输出多行缩进的 JSON（前后可能夹着凭证续期之类的提示行），
// 所以按第一个左花括号到最后一个右花括号截取再解析。
export function runMinimaxCheckinClaim(region = 'cn') {
  const script = minimaxScriptPath();
  if (!fs.existsSync(script)) {
    return Promise.reject(new Error(`签到脚本不存在（${script}）`));
  }
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/python3',
      [script, '--json', '--region', region],
      { timeout: 120000 },
      (err, stdout, stderr) => {
        const out = String(stdout || '');
        const start = out.indexOf('{');
        const end = out.lastIndexOf('}');
        if (start >= 0 && end > start) {
          try {
            return resolve(JSON.parse(out.slice(start, end + 1)));
          } catch {
            // 输出不是完整 JSON 就走错误分支
          }
        }
        const why = String(stderr || '').trim().split('\n').filter(Boolean).pop();
        reject(new Error(why || err?.message || '签到脚本没有输出结果'));
      },
    );
  });
}
