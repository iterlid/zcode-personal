// 订阅额度卡片：显示各订阅数据源的配额使用情况，带手动刷新与自动刷新。
// 数据来自宿主服务 GET /quota/summary；line.percent 语义是剩余百分比。
// MiniMax 的卡片另带签到与重置卡入口（环状弹窗里是同一组按钮，这里按用户要求保留一份）。
import { getConfig, h, rpc } from '../../core.js';
import { registerWidget } from '../dashboard.js';
import { checkinButton, fmtExpire, resetButton } from '../quota-actions.js';

const STYLE_ID = '__zcper_quota_style__';

const QUOTA_CSS = `
.zcper-quota { display: flex; flex-direction: column; gap: 10px; font-size: 12px; }
.zcper-quota-src {
  padding: 8px 10px; border-radius: 8px;
  background: var(--color-background-primary, rgba(128,128,128,0.06));
  border: 1px solid var(--color-border, rgba(128,128,128,0.2));
}
.zcper-quota-src-name {
  display: flex; align-items: center; gap: 6px;
  font-weight: 600; margin-bottom: 6px;
  color: var(--color-text-primary, inherit);
}
.zcper-quota-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.zcper-quota-dot.ok { background: #34a853; }
.zcper-quota-dot.error { background: #d93025; }
.zcper-quota-dot.loading { background: #f9ab00; }
.zcper-quota-line { display: flex; align-items: center; gap: 8px; margin-top: 5px; }
.zcper-quota-line-name {
  width: 92px; flex: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  color: var(--color-text-secondary, #8a8f99);
}
.zcper-quota-bar {
  flex: 1; height: 8px; border-radius: 4px; overflow: hidden;
  background: var(--color-background-secondary, rgba(128,128,128,0.18));
}
.zcper-quota-bar-fill { height: 100%; border-radius: 4px; background: #34a853; }
.zcper-quota-bar-fill.warn { background: #f9ab00; }
.zcper-quota-bar-fill.bad { background: #d93025; }
.zcper-quota-line-num {
  width: 74px; flex: none; text-align: right; font-variant-numeric: tabular-nums;
  color: var(--color-text-secondary, #8a8f99);
}
.zcper-quota-extra { margin-top: 6px; color: var(--color-text-secondary, #8a8f99); }
.zcper-quota-acts { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.zcper-quota-error { color: var(--color-danger, #d93025); }
.zcper-quota-hint { color: var(--color-text-secondary, #8a8f99); }
.zcper-quota-foot { display: flex; align-items: center; gap: 8px; margin-top: 2px; }
.zcper-quota-refresh {
  appearance: none; cursor: pointer; padding: 3px 10px; border-radius: 6px; font-size: 12px;
  color: var(--color-text-primary, inherit);
  background: var(--color-background-secondary, rgba(128,128,128,0.14));
  border: 1px solid var(--color-border, rgba(128,128,128,0.25));
}
.zcper-quota-refresh:disabled { opacity: 0.6; cursor: default; }
.zcper-quota-time { color: var(--color-text-secondary, #8a8f99); }
`;

function ensureQuotaStyle() {
  let el = document.getElementById(STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    (document.head || document.documentElement).append(el);
    el.textContent = QUOTA_CSS;
  }
}

// ---------------------------------------------------------------------------
// 模块级共享状态：多个额度卡片实例共用一份数据与一个定时器，避免重复请求。
// 模型选择器旁的悬停浮层与会话级额度策略也从这里取数。
// ---------------------------------------------------------------------------
let lastSummary = null; // 最近一次 /quota/summary 结果
let lastLoadedAt = 0; // 最近一次成功取到数据的时间，判断数据是否陈旧
let lastError = null; // 最近一次拉取失败的原因；成功后清空。弹窗据此区分「后台没在跑」和「还没取到」
let inflight = null;
const liveBodies = new Set(); // 还挂在页面上的卡片容器
const dataSubscribers = new Set(); // (summary) => void，每次数据变化通知
let tickTimer = 0;
let autoSeconds = 60;

export function getLastQuotaSummary() {
  return lastSummary;
}

export function getQuotaLoadedAt() {
  return lastLoadedAt;
}

export function getQuotaLoadError() {
  return lastError;
}

// ---------------------------------------------------------------------------
// v2 provider 注册表（脱敏）与「模型 → 渠道源」解析。
// 识别链：触发器模型名 → v2 provider（models 含该模型）→ provider 的 baseURL
// → 额度源配置的 baseUrlMatch（包含即命中）。这是权威识别，不依赖界面显示文本；
// 显示文本互相包含作为兜底。
// ---------------------------------------------------------------------------

let providersCache = { value: [], at: 0 };
let providersInflight = null;

export async function loadProviders(force = false) {
  if (!force && providersCache.value.length && Date.now() - providersCache.at < 60000) {
    return providersCache.value;
  }
  if (providersInflight && !force) return providersInflight;
  providersInflight = rpc('/providers')
    .then((res) => {
      providersCache = { value: res?.providers || [], at: Date.now() };
      return providersCache.value;
    })
    .finally(() => {
      providersInflight = null;
    });
  return providersInflight;
}

// 从 aria-label 提取模型名：去掉思考档后缀与供应商段
export function modelFromAriaLabel(label) {
  let t = (label || '').trim();
  t = t.replace(/\s*(最高|高强度|绝对强度)\s*$/i, '');
  const i = t.indexOf('/');
  if (i > 0) t = t.slice(i + 1).trim();
  return t.split(/\s+/)[0] || '';
}

// 解析：label → sourceId。sources 为启用渠道的全量配置对象（含 match/baseUrlMatch）。
// baseURL 层：provider.models 含模型名（精确，或模型名包含 provider 的模型 id）→
// provider.baseURL 包含 source.baseUrlMatch → 命中；文本层兜底防止解析不到时静默失效。
export async function resolveSourceIdForModel(label, sources) {
  const model = modelFromAriaLabel(label);
  const whole = (label || '').toLowerCase();
  const providers = await loadProviders().catch(() => []);
  if (model && providers.length) {
    const prov =
      providers.find((p) => p.models.includes(model)) ||
      providers.find((p) => (p.models || []).some((mk) => mk && model.toLowerCase().includes(String(mk).toLowerCase())));
    if (prov?.baseURL) {
      const url = prov.baseURL.toLowerCase();
      const hit = sources.find((s) => {
        const bm = (s.baseUrlMatch || '').toLowerCase();
        return bm && url.includes(bm);
      });
      if (hit) return hit.id;
    }
  }
  const hit = sources.find((s) => {
    const m = (s.match || s.name || s.id || '').toLowerCase();
    return m && (whole.includes(m) || m.includes(whole));
  });
  return hit?.id || '';
}

export function subscribeQuotaData(fn) {
  dataSubscribers.add(fn);
  if (lastSummary) fn(lastSummary);
  scheduleTick(); // 订阅者也要定时刷新：没有订阅者时定时器是停着的
  return () => dataSubscribers.delete(fn);
}

export async function loadSummary(force) {
  if (inflight && !force) return inflight;
  inflight = rpc('/quota/summary', { method: force ? 'POST' : 'GET' })
    .then((value) => {
      lastSummary = value;
      lastLoadedAt = Date.now();
      lastError = null;
      // 卡片没挂载时（比如只有徽章或策略引擎在消费），订阅者也要拿到数据
      for (const fn of dataSubscribers) {
        try {
          fn(lastSummary);
        } catch { /* 单个订阅者异常不影响其他 */ }
      }
      return value;
    })
    .catch((err) => {
      lastError = err?.message || String(err);
      for (const fn of dataSubscribers) {
        try {
          fn(null);
        } catch { /* 单个订阅者异常不影响其他 */ }
      }
      throw err;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function paintAll() {
  for (const body of liveBodies) {
    if (!body.isConnected) {
      liveBodies.delete(body);
      continue;
    }
    paint(body);
  }
  for (const fn of dataSubscribers) {
    try {
      fn(lastSummary);
    } catch { /* 单个订阅者异常不影响其他 */ }
  }
  scheduleTick();
}

function scheduleTick() {
  clearInterval(tickTimer);
  // 卡片与徽章任一在消费数据就保持自动刷新
  if (!liveBodies.size && !dataSubscribers.size) return;
  tickTimer = setInterval(() => {
    void loadSummary(false).then(paintAll).catch(() => { /* 宿主不在时等下一轮 */ });
  }, Math.max(15, autoSeconds) * 1000);
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function lineRow(line) {
  const remain = Number.isFinite(line.percent) ? line.percent : null;
  let cls = '';
  if (remain !== null) {
    if (remain < 10) cls = 'bad';
    else if (remain < 40) cls = 'warn';
  }
  const num = line.value !== undefined
    ? line.value
    : remain !== null
      ? (line.total > 0 ? `${line.used}/${line.total} · 余 ${remain}%` : `余 ${remain}%`)
      : '';
  return h('div', { class: 'zcper-quota-line' }, [
    h('div', { class: 'zcper-quota-line-name', text: line.name, title: line.name }),
    line.value === undefined && remain !== null
      ? h('div', { class: 'zcper-quota-bar' }, [h('div', { class: `zcper-quota-bar-fill ${cls}`, style: `width:${remain}%` })])
      : null,
    h('div', { class: 'zcper-quota-line-num', text: num }),
  ].filter(Boolean));
}

function checkinText(checkin) {
  if (!checkin) return null;
  const state = checkin.todayClaimed ? '今日已领' : checkin.todayClaimable ? '今日可领' : '今日不可领';
  return `签到 ${checkin.claimedDays} 天 · ${state}`;
}

// MiniMax 卡片的操作行：手动签到、使用重置卡（与环状弹窗里是同一组按钮，仪表盘里保留一份）
function sourceActions(src) {
  if (src.kind !== 'minimax') return null;
  const ci = src.checkin;
  const card = Array.isArray(src.resetCards) ? src.resetCards[0] : null;
  const wantCheckin = !ci || ci.todayClaimable;
  if (!wantCheckin && !card) return null;
  const row = h('div', { class: 'zcper-quota-acts' });
  const result = h('span', { class: 'zcper-act-result' });
  const show = (r) => {
    result.textContent = r.text;
    result.className = `zcper-act-result ${r.ok ? 'ok' : 'err'}`;
  };
  if (wantCheckin) row.append(checkinButton(show));
  if (card) row.append(resetButton(card, show));
  row.append(result);
  return row;
}

function paint(body) {
  body.replaceChildren();
  if (!lastSummary) {
    body.append(h('div', {
      class: 'zcper-quota-hint',
      text: lastError ? '后台服务未连接：重新运行 zcode-personal 启动器即可恢复，不用退出 ZCode。' : '正在获取额度…',
    }));
    return;
  }
  const sources = Array.isArray(lastSummary.sources) ? lastSummary.sources : [];
  if (!sources.length) {
    body.append(h('div', { class: 'zcper-quota-hint', text: '还没有启用的订阅数据源，在配置文件 quota.sources 里添加。' }));
  }
  for (const src of sources) {
    if (src.enabled === false) continue;
    const card = h('div', { class: 'zcper-quota-src' });
    const dotCls = src.state === 'ok' ? 'ok' : src.state === 'error' ? 'error' : 'loading';
    card.append(h('div', { class: 'zcper-quota-src-name' }, [
      h('span', { class: `zcper-quota-dot ${dotCls}` }),
      h('span', { text: src.name || src.id }),
    ]));
    if (src.state === 'error') {
      card.append(h('div', { class: 'zcper-quota-error', text: src.error || '获取失败' }));
    } else if (src.state === 'disabled') {
      card.append(h('div', { class: 'zcper-quota-hint', text: '已停用' }));
    } else {
      for (const line of src.lines || []) card.append(lineRow(line));
      const extra = checkinText(src.checkin);
      if (extra) card.append(h('div', { class: 'zcper-quota-extra', text: extra }));
      const cards = Array.isArray(src.resetCards) ? src.resetCards : [];
      if (cards.length) {
        card.append(h('div', { class: 'zcper-quota-extra', text: `重置卡 ${cards.length} 张 · 最近到期 ${fmtExpire(cards[0].expireAt)}` }));
      }
      const acts = sourceActions(src);
      if (acts) card.append(acts);
    }
    body.append(card);
  }
  const foot = h('div', { class: 'zcper-quota-foot' });
  const btn = h('button', { class: 'zcper-quota-refresh', text: '刷新' });
  btn.addEventListener('click', () => {
    btn.disabled = true;
    void loadSummary(true).then(paintAll).catch(() => { btn.disabled = false; }).finally(() => { btn.disabled = false; });
  });
  foot.append(btn);
  if (lastSummary.updatedAt) foot.append(h('span', { class: 'zcper-quota-time', text: `更新于 ${fmtTime(lastSummary.updatedAt)}` }));
  body.append(foot);
}

// 签到等操作完成后广播这个事件，额度卡片立刻强制刷新
window.addEventListener('zcper:quota-refresh', () => {
  void loadSummary(true).then(paintAll).catch(() => { /* ignore */ });
});

registerWidget('quota', {
  title: '订阅额度',
  w: 5,
  h: 5,
  render(body, item, ctx) {
    ensureQuotaStyle();
    body.classList.add('zcper-quota');
    liveBodies.add(body);
    paint(body);
    void getConfig().then((cfg) => {
      autoSeconds = Math.max(15, Number(cfg?.quota?.refreshSeconds) || 60);
      scheduleTick();
    }).catch(() => { /* 用默认间隔 */ });
    if (!lastSummary) void loadSummary(false).then(paintAll).catch(() => paintAll());
    ctx?.save?.();
  },
});
