// ZCode 账号套餐（智谱 BigModel、Z.ai 的编码套餐）的额度与「重置额度」机会。
// 这类套餐不走本项目自己的后台服务：应用界面层已经有一个 usageStatsService，
// 查额度、查重置机会、用掉一次机会都由它经应用主进程去请求，凭证始终在应用手里。
// 服务对象从组件树上的上下文里取（panel-surfaces.js 的 findServiceContainer）。
import { findServiceContainer } from './panel-surfaces.js';

// 模型选择按钮的 data-model-current-value 形如
// custom:account%3Abigmodel-individual-coding-plan:GLM-5.4：第一段是类别，中间一段是提供方编号
// （编号里的冒号被编码成 %3A），最后一段是模型名。账号套餐的提供方编号固定以 account: 开头。
const NATIVE_PROVIDER = /^account:(bigmodel|zai)-(individual-coding-plan|start-plan)$/;

// 当前模型属于账号套餐时返回 { providerId, family, planKind, model }，否则 null
export function nativePlanOfValue(currentValue) {
  const raw = String(currentValue || '');
  const first = raw.indexOf(':');
  const second = raw.indexOf(':', first + 1);
  if (first <= 0 || second <= first) return null;
  let providerId = '';
  let model = '';
  try {
    providerId = decodeURIComponent(raw.slice(first + 1, second));
    model = decodeURIComponent(raw.slice(second + 1));
  } catch {
    return null;
  }
  const m = NATIVE_PROVIDER.exec(providerId);
  if (!m) return null;
  return { providerId, family: m[1], planKind: m[2], model };
}

// 应用在会话索引里记的模型是另一种写法，形如 account:bigmodel-individual-coding-plan/GLM-5.4$max：
// 斜杠前是提供方编号，后面是模型名，$ 后是思考档位。属于账号套餐时返回与 nativePlanOfValue 相同的结构，否则 null
export function nativePlanOfRef(ref) {
  const raw = String(ref || '');
  const slash = raw.indexOf('/');
  if (slash <= 0) return null;
  const dollar = raw.indexOf('$', slash + 1);
  const providerId = raw.slice(0, slash);
  const model = raw.slice(slash + 1, dollar > 0 ? dollar : undefined);
  const m = NATIVE_PROVIDER.exec(providerId);
  if (!m || !model) return null;
  return { providerId, family: m[1], planKind: m[2], model };
}

let svcCache = { svc: null, missAt: 0 };

// 应用界面层的额度服务；应用没加载完或版本变了拿不到时，15 秒内不再重找
export function nativeUsageService() {
  if (svcCache.svc) return svcCache.svc;
  if (svcCache.missAt && Date.now() - svcCache.missAt < 15000) return null;
  const svc = findServiceContainer()?.usageStatsService;
  if (typeof svc?.getEntitlementSnapshot === 'function' && typeof svc?.useCodingPlanReset === 'function') {
    svcCache.svc = svc;
    return svc;
  }
  svcCache.missAt = Date.now();
  return null;
}

// 调用参数：提供方编号加账号访问范围，与应用自己发请求时用的一致
const scopeOf = (plan) => ({
  preferredProviderId: plan.providerId,
  accountAccess: { type: 'zhipu-account', family: plan.family, planKind: plan.planKind },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function newKey() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

let sourceCache = { key: '', at: 0, value: null };

// 重置机会是动态的：闲时时段额度使用超过一定比例后，服务端会陆续批下来，不是马上发。
// 官方客户端的做法是额度界面可见时定期刷状态，并按节奏向服务端「申请」一次机会，
// 批不批、下次何时可再申请由服务端定。下面几个间隔照官方客户端的取值。
const ASK_MIN_GAP_MS = 5 * 60 * 1000; // 两次申请之间的最短间隔
const ASK_DEFAULT_GAP_MS = 10 * 60 * 1000; // 批了、或服务端没给下次时间时，隔这么久再申请
const ASK_RETRY_GAP_MS = 5 * 60 * 1000; // 网络类失败后的间隔
const ASK_FAIL_GAP_MS = 10 * 60 * 1000; // 被限流或其它失败后的间隔
const askState = new Map(); // providerId → { nextAskAt, retryKey, inflight }

function nextAskAt(res, now) {
  if (res?.granted) return now + ASK_DEFAULT_GAP_MS;
  let t = Number(res?.nextTryAt);
  if (Number.isFinite(t) && t > 0) {
    if (t < 1e12) t *= 1000; // 服务端给的是秒就换成毫秒
    return Math.max(t, now + ASK_MIN_GAP_MS);
  }
  return now + ASK_DEFAULT_GAP_MS;
}

// 向服务端申请一次重置机会。按官方客户端的节奏节流：没到下次可申请的时间就不发请求，
// 返回 null；发了请求返回 { granted, nextTryAt }。
export async function requestNativeOpportunity(plan) {
  const st = askState.get(plan.providerId) || { nextAskAt: 0, retryKey: null, inflight: null };
  askState.set(plan.providerId, st);
  if (Date.now() < st.nextAskAt) return null;
  if (st.inflight) return st.inflight;
  const svc = nativeUsageService();
  if (!svc) return null;
  const key = st.retryKey || newKey();
  st.inflight = (async () => {
    try {
      const res = await svc.requestCodingPlanResetOpportunity({ ...scopeOf(plan), idempotencyKey: key });
      st.retryKey = null;
      st.nextAskAt = nextAskAt(res, Date.now());
      return res?.granted === true ? { granted: true, nextTryAt: st.nextAskAt } : { granted: false, nextTryAt: st.nextAskAt };
    } catch (err) {
      const msg = String(err?.message || err);
      const throttled = /throttled|429/i.test(msg);
      const retryable = /2007|abort|fetch|network|timeout/i.test(msg);
      st.retryKey = retryable && !throttled ? key : null;
      st.nextAskAt = Date.now() + (retryable && !throttled ? ASK_RETRY_GAP_MS : ASK_FAIL_GAP_MS);
      return { granted: false, nextTryAt: st.nextAskAt, error: msg };
    } finally {
      st.inflight = null;
    }
  })();
  return st.inflight;
}

// 下次可以向服务端申请重置额度的时刻；从没申请过就是现在
export function nextOpportunityAskAt(plan) {
  return askState.get(plan.providerId)?.nextAskAt || 0;
}

// 刷新一遍：先按节奏申请一次机会（没到时间就不发），再重新读额度与机会状态。
// 给后台定时刷新和悬停说明用，保证看到的是最新的。
export async function nativePlanRefresh(plan) {
  await requestNativeOpportunity(plan);
  return nativePlanSource(plan, { force: true });
}

// 账号套餐的额度有两种结构（2026-12-26 从应用的额度服务读到）：
// - 编码套餐按窗口计：5 小时窗口是 TOKENS_LIMIT、单位 3（小时）、数量 5；周额度是 TOKENS_LIMIT、单位 6。
//   这两种限额的 percentage 是已用百分比，与官方界面的算法一致，剩余 = 100 - 已用。
// - Start Plan 这类一次性套餐只有一条总量限额：period 是 one_time，带 usage、remaining（都是 token 数），
//   percentage 是剩余比例（0 到 1），和上面的已用百分比不是一个意思。nextResetTime 是套餐到期的时间，
//   额度用完后不会自己恢复。应用给这个提供方起的名字也叫「BigModel - Coding Plan」，和编码套餐分不开，
//   所以一次性套餐按套餐的种类叫（Start Plan），套餐名另记在 planName 里。
const ONE_TIME_PERIODS = new Set(['one_time', 'one-time', 'onetime']);
const PLAN_KIND_NAMES = { 'start-plan': 'Start Plan', 'individual-coding-plan': 'Coding Plan' };

// 一次性套餐的总量限额：period 是 one_time 的那一条，或者既不是窗口限额、又带着已用和剩余 token 数的那一条。
// 取不到时返回 null
function totalLimitOf(limits) {
  const isWindow = (l) => l?.type === 'TOKENS_LIMIT' || l?.type === 'TIME_LIMIT';
  return limits.find((l) => l && (ONE_TIME_PERIODS.has(String(l.period)) || (!isWindow(l) && Number.isFinite(l.usage) && Number.isFinite(l.remaining)))) || null;
}

// 额度快照与重置机会，整理成与订阅数据源相同的结构，接续链按同一种方式取用：
// lines 每项 { name, percent（剩余百分比）, resetAtMs }。编码套餐的 percent 算法与官方界面一致；
// 一次性套餐的总量那一项带 oneTime: true、resetAtMs 为 0（不会自己恢复）。
export async function nativePlanSource(plan, { force = false, ttlMs = 20000 } = {}) {
  const key = plan.providerId;
  if (!force && sourceCache.key === key && sourceCache.value && Date.now() - sourceCache.at < ttlMs) {
    return sourceCache.value;
  }
  const svc = nativeUsageService();
  if (!svc) throw new Error('找不到应用自带的额度服务（应用可能还没加载完，或者版本变了）');
  const scope = scopeOf(plan);
  const [ent, rst] = await Promise.all([
    svc.getEntitlementSnapshot({
      ...scope,
      includeSubscription: true,
      allowDisabledPreferredProvider: true,
      requirePreferredProvider: true,
      allowEnvApiKey: false,
    }),
    svc.getCodingPlanResetStatus(scope).catch(() => null),
  ]);
  const limits = Array.isArray(ent?.quota?.limits) ? ent.quota.limits : [];
  // 5 小时窗口是 TOKENS_LIMIT、单位 3（小时）、数量 5；周额度是 TOKENS_LIMIT、单位 6
  const pick = (unit, number) => limits.find((l) => l && l.type === 'TOKENS_LIMIT' && l.unit === unit && (number == null || l.number === number));
  const line = (name, l) => (l && Number.isFinite(l.percentage)
    ? { name, percent: Math.max(0, Math.min(100, 100 - l.percentage)), resetAtMs: l.nextResetTime || 0 }
    : null);
  const expiries = (list) => (Array.isArray(list) ? list : []).map((r) => r?.expireAt).filter(Number.isFinite).sort((a, b) => a - b);
  // 一次性套餐的总量：剩余百分比按 token 数算（剩余 ÷（已用 + 剩余））；没有 token 数时，percentage 不超过 1 的
  // 当作剩余比例，否则当作已用百分比
  const total = totalLimitOf(limits);
  const oneTime = Boolean(total);
  const totalLine = (() => {
    if (!total) return null;
    const used = Number(total.usage);
    const rem = Number(total.remaining);
    const pct = rem >= 0 && used >= 0 && used + rem > 0
      ? (rem / (used + rem)) * 100
      : (Number(total.percentage) <= 1 ? Number(total.percentage) * 100 : 100 - Number(total.percentage));
    return Number.isFinite(pct) ? { name: '套餐总量', percent: Math.max(0, Math.min(100, Math.round(pct * 100) / 100)), resetAtMs: 0, oneTime: true } : null;
  })();
  const productName = (Array.isArray(ent?.subscription?.details) ? ent.subscription.details : []).map((d) => d?.productName).find(Boolean) || '';
  const kindName = PLAN_KIND_NAMES[plan.planKind] || plan.providerId;
  const source = {
    id: `native:${plan.providerId}`,
    name: oneTime ? (ent?.context?.displayName || kindName) : (ent?.provider?.name || plan.providerId),
    planName: ent?.context?.displayName || productName, // 套餐名，如「GLM Coding Pro」「ZCODE DEMO PLAN」
    kind: 'native-plan',
    loadedAt: Date.now(),
    lines: [line('5 小时', pick(3, 5)), line('本周', pick(6)), totalLine].filter(Boolean),
    resetOpportunities: {
      fiveHour: expiries(rst?.availableFiveHourResets),
      week: expiries(rst?.availableWeekResets),
    },
  };
  sourceCache = { key, at: Date.now(), value: source };
  return source;
}

export function forgetNativePlanSource() {
  sourceCache = { key: '', at: 0, value: null };
}

// 用掉一次重置机会，把额度窗口恢复满额。resetType 是 'FIVE_HOUR' 或 'WEEK'。
// 流程照官方界面：先重新读状态；手里没有机会时按节奏申请一次（能不能批由服务端定），
// 提交使用后按 0、250、750、1500 毫秒各查一次状态，「最近一次使用时间」变了才算完成。
// 每次请求带一个随机幂等号，同一次请求重复提交不会重复扣除机会。
// 返回 { ok: true, usedAt, usedExpireAt } 表示用成功了；ok 为假时带 submitted：
// 它为真表示使用请求已经提交上去、只是没能确认（多半已经扣了一次机会），调用方要按「可能已经用掉」处理；
// 它为假表示没有提交（手里没有机会），什么都没扣
export async function nativePlanReset(plan, resetType = 'FIVE_HOUR') {
  const svc = nativeUsageService();
  if (!svc) throw new Error('找不到应用自带的额度服务（应用可能还没加载完，或者版本变了）');
  const scope = scopeOf(plan);
  const isWeek = resetType === 'WEEK';
  const listKey = isWeek ? 'availableWeekResets' : 'availableFiveHourResets';
  const historyKey = isWeek ? 'latestWeekResetHistory' : 'latestFiveHourResetHistory';

  // 机会是动态下发的：先重新读一遍状态，不按之前的快照算
  let st = await svc.getCodingPlanResetStatus(scope);
  if (!(st?.[listKey] || []).length) {
    const ask = await requestNativeOpportunity(plan); // 没到下次可申请的时间时返回 null，不发请求
    st = await svc.getCodingPlanResetStatus(scope);
    if (!(st?.[listKey] || []).length) {
      const next = ask?.nextTryAt || nextOpportunityAskAt(plan);
      return {
        ok: false,
        submitted: false,
        reason: next > Date.now()
          ? `手里没有重置额度，下次可申请 ${new Date(next).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}（闲时使用超过一半后会陆续下发）`
          : '手里没有重置额度，申请也没有批（可能还没到条件，或者受次数和频率限制）',
        nextTryAt: next,
      };
    }
  }

  const before = st?.[historyKey]?.usedAt ?? null;
  const beforeList = (st?.[listKey] || []).map((o) => o.expireAt).filter(Boolean).sort((a, b) => a - b);
  try {
    await svc.useCodingPlanReset({ ...scope, idempotencyKey: newKey(), resetType });
  } catch (err) {
    // 提交这一步出错：请求可能已经到了服务端，结果不明
    return { ok: false, submitted: true, reason: err?.message || String(err) };
  }
  for (const wait of [0, 250, 750, 1500]) {
    if (wait) await sleep(wait);
    const s = await svc.getCodingPlanResetStatus(scope).catch(() => null);
    const usedAt = s?.[historyKey]?.usedAt;
    if (usedAt && usedAt !== before) {
      // 官方界面会把用过的记录标成已读；这里是替用户用的，照样标掉，免得界面上留一个未读提示
      if (s.hasUnreadHistory) await svc.markCodingPlanResetHistoryRead(scope).catch(() => { /* 官方界面下次刷新时会自己补标 */ });
      forgetNativePlanSource();
      // 服务端扣掉的是哪一次：拿用完之后的列表对一下少掉的那条；对不上（列表刷新有延迟）就按最早到期的那次报
      const afterList = (s?.[listKey] || []).map((o) => o.expireAt);
      const usedExpireAt = beforeList.find((t) => !afterList.includes(t)) ?? beforeList[0] ?? null;
      return { ok: true, usedAt, usedExpireAt };
    }
  }
  forgetNativePlanSource();
  return { ok: false, submitted: true, reason: '已提交，但状态还没确认，额度稍后会刷新' };
}
