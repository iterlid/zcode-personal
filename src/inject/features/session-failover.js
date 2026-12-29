// 会话级额度策略（智能继续）：针对单个会话启用。会话的回合因为额度用尽被服务端拒绝而停下后，
// 先逐个判断三个条件，成立哪个就按哪个继续（见 judgeConditions）：
//   额度已有：当前订阅每个额度窗口都有余量，直接发「继续」。这是最基础的能力，智能继续开着就一直在
//   用重置（勾了「自动用重置卡」）：用掉一次重置，再发「继续」
//   换模型（勾了「切换候选模型」）：换到还有额度的候选模型，再发「继续」
// 用重置和换模型同时成立时先重置，重置没成功再换模型。离额度自动恢复不到 waitIfResetWithinMin 分钟时
//   两个都不做，只等。三个都不成立就等额度自己恢复，等待没有期限，每次额度数据到达都重新判断。
// 参数（配置 quota.failover / quota.sessionPolicies）：
// - candidates：全局候选模型顺序 [{model, source?}]，会话可覆写。model 是模型名（如 GLM-5.3-Flash），
//   也可以写成「提供方编号/模型名」；source 是该模型所属渠道在 quota.sources 里的 id，
//   几家提供方有同名模型时靠它选对那一家，切换前也用它确认对方还有余量
// - resetUseWithinDays：重置到期不足此天数才允许自动使用（最早到期的先用），到期更晚的保留；
//   0 表示不限
// 重置分两种：订阅自己的重置卡（目前是 MiniMax，经本项目后台服务使用）；ZCode 账号套餐的
//   「重置额度」机会（智谱、Z.ai，经应用自带的 usageStatsService 使用，见 plan-native.js）。
// - 等待没有期限：三个条件都不成立就一直等，额度因任何原因回来都续；等的过程中重置或候选模型
//   可用了（新下来一个重置、别的订阅的额度窗口先到点），也会接着续（见 tickWaiting）
// - 「请求过多」（错误码 3008 这类，额度并没有用完）不算额度用完：不动用重置、不换模型，按退避重试——
//   第一次等 1 分钟，每被拒一次加倍，最长 30 分钟（quota.failover.busyBackoff 可改）。退避按订阅记，
//   同一个订阅上的会话共用、一次只重试一个；有会话在这个订阅上正常跑起来就清掉（见 waitOutBusy）
// - 账号套餐里 Start Plan 这类一次性套餐只有一条总量额度，用完后不会自己恢复，见 plan-native.js
// - continueText：接续时发送的文本，默认「继续」
// - expiryReminderDays：重置卡与重置额度还剩几天到期时开始提醒，0 表示不提醒（见「到期提醒」一段）
// 看哪些会话：配置里启用了策略的会话。配置是所有窗口共用的，每个窗口都照它看一遍，所以会话开在
//   别的窗口里、或者眼下没有显示在任何窗口里，也照样接续。
// 什么时候接续：应用把每个会话停没停、为什么停记在它自己的会话索引里，后台服务只读取出来
//   （zcode-db.mjs 的 taskStates）。状态是 error、原因是限流或额度用尽的，就是因额度用完停下的会话。
//   正常跑完的、使用者手动停的不碰，归档的会话也不碰。
//   只自动接续「有窗口看着它停下」的那一趟出错：某个窗口的查看里，这个会话从没停下变成了额度出错。
//   智能继续没在运行的时候停下的（脚本启动前就停下了、停下之后才给这个会话打开策略）不自动接续，
//   免得给早就搁下的老会话续上一条「继续」。这类会话没有手动入口，需要时由使用者自己发「继续」。
//   新打开的窗口、重新加载过的页面没有看着它发生，靠后台服务记的「看到过」接手（见 takeOverIfSeen）。
// 怎么发：走应用自己的会话接口（见「应用提供的会话接口」一段），和输入区的发送按钮是同一条通道，
//   不依赖输入区，也不改动界面上正显示的会话。
// 多个窗口：重置一个账号只能做一次（见 consumeReset）；同一个会话的同一趟出错只让一个窗口处理
//   （见 claimFor）。别的窗口只在自己显示的会话上出手，或者等显示它的窗口迟迟没有动静时接手。
// 正在运行的会话不碰：等它真停了，下一次查看到这趟出错再处理。
import { getConfig, h, onConfigChanged, rpc, saveConfigPatch, scheduleOnce } from '../core.js';
import { getLastQuotaSummary, getQuotaLoadedAt, loadProviders, loadSummary, resolveSourceIdForModel, subscribeQuotaData } from './widgets/quota.js';
import { expiryLine, expiringReset, fmtExpire, reminderDaysOf, resetOutcomeText } from './quota-actions.js';
import { showToast } from '../ui.js';
import { forgetNativePlanSource, nativePlanOfRef, nativePlanOfValue, nativePlanRefresh, nativePlanSource, nativePlanReset, requestNativeOpportunity } from './plan-native.js';
import { findServiceContainer } from './panel-surfaces.js';

// ---------------------------------------------------------------------------
// 配置与会话身份
// ---------------------------------------------------------------------------

const TRIGGER_SEL = '[data-testid="chat-model-select-trigger"]';
const SEND_SEL = '[data-testid="v4-composer-send"]';
const STOP_SEL = '[data-testid="v4-stop"]';
const INPUT_SEL = '[data-testid="v4-composer-input"]';
// 刚发过接续文本后这么短时间内会话又被额度拒绝：说明额度并没有真正可用。不停手，按间隔放慢再试
// （间隔和「请求过多」的一样：1 分钟起，每次加倍，最长 30 分钟）
const MIN_CONTINUE_GAP_MS = 60 * 1000;
// 「请求过多」被拒之后的退避（见 waitOutBusy）：第一次等这么久，之后每被拒一次加倍，最长不超过 busyMaxMs。
// 默认 1 分钟起、30 分钟封顶，可以在配置 quota.failover.busyBackoff 里改（firstMinutes、maxMinutes）
let busyFirstMs = 60 * 1000;
let busyMaxMs = 30 * 60 * 1000;
let busyHoldMs = 90 * 1000; // 同一个订阅上刚有一个会话重试过，这么长时间里别的会话不再重试，等它的结果
let healthyMs = 15 * 1000; // 会话连着运行超过这么久，才算它所在的订阅已经不再限制请求
let busyStaleMs = 30 * 60 * 1000; // 上一次重试隔了这么久还被拒的，不算「重试又被拒」，重新从第一级等起
const BUSY_ROUND_MS = 5 * 1000; // 一回合在最近一次被拒之后这么久才正常跑完的，才算这个订阅不再限制请求
const SCAN_MS = 10 * 1000; // 多久看一遍各个启用了策略的会话
// 会话不在这个窗口里显示时，先让显示它的窗口处理；过了这么久还没有窗口处理，这个窗口再接手
let foreignGraceMs = 15 * 1000;
let retryMs = 60 * 1000; // 这次没做成（后台服务没应答、消息没发出去）时，隔多久再试

let cfg = { failover: {}, sessionPolicies: {} };
// 启用的渠道配置：模型名 → 渠道的解析要用（provider baseURL 匹配优先，界面文本兜底）
let sourcesCfg = [];

function failoverCfg() {
  const withinDays = Number(cfg.failover?.resetUseWithinDays); // 缺省 0：不限，额度耗尽就用最早到期的那张
  const minutes = (v, fallback) => {
    const n = Number(v);
    return n > 0 ? n * 60 * 1000 : fallback;
  };
  const first = minutes(cfg.failover?.busyBackoff?.firstMinutes, busyFirstMs);
  return {
    candidates: Array.isArray(cfg.failover?.candidates) ? cfg.failover.candidates : [],
    resetUseWithinDays: withinDays,
    waitIfResetWithinMin: Number(cfg.failover?.waitIfResetWithinMin) || 30,
    continueText: cfg.failover?.continueText || '继续',
    busyFirstMs: first,
    busyMaxMs: Math.max(first, minutes(cfg.failover?.busyBackoff?.maxMinutes, busyMaxMs)),
  };
}

function applyConfig(value) {
  // 注意嵌套：failover 与 sessionPolicies 都挂在 quota 键下
  cfg = { failover: value?.quota?.failover || {}, sessionPolicies: value?.quota?.sessionPolicies || {} };
  sourcesCfg = (value?.quota?.sources || [])
    .filter((s) => s.enabled)
    .map((s) => ({ id: s.id, name: s.name || s.id, match: s.match || s.name || s.id, baseUrlMatch: s.baseUrlMatch || '' }));
}

// 个人面板「功能开关」里的「会话级额度策略」（features.sessionFailover）是所有会话的总闸：它关着时哪个会话都不接续，
// 输入区旁也没有「智能继续」按钮。页面加载之后在设置里改它马上生效，不用刷新页面（见 setFeatureOn）
let featureOn = true;

// 某个会话的智能继续开着时返回它的设置，否则 null。总闸关着时一律 null
function policyFor(sessionKey) {
  if (!featureOn) return null;
  const p = cfg.sessionPolicies?.[sessionKey];
  return p && p.enabled ? p : null;
}

// 配置里启用了策略的会话，不管它开在哪个窗口
const enabledKeys = () => (featureOn ? Object.keys(cfg.sessionPolicies || {}).filter((k) => cfg.sessionPolicies[k]?.enabled) : []);

// 总闸开了还是关了。关掉：关掉浮层和悬停说明、摘掉所有按钮，在等的会话由下一遍查看收尾（见 scanOnce 开头）；
// 打开：把按钮放回去。两种情况都接着看一遍会话
function setFeatureOn(on) {
  if (featureOn === on) return;
  featureOn = on;
  if (!on) {
    closeSmartPopover();
    closeSmartTip();
    for (const btn of smartButtons()) btn.remove();
  }
  if (on) syncComposers();
  renderSmartButton();
  void scanSessions();
}

async function setSessionPolicy(sessionKey, patch) {
  const policies = { ...(cfg.sessionPolicies || {}) };
  policies[sessionKey] = { ...(policies[sessionKey] || {}), ...patch };
  await saveConfigPatch({ quota: { sessionPolicies: policies } });
}

// 输入区：模型选择按钮连同它所在的会话面板。应用在每个会话面板的根上标了 data-session-id，
// 输入区属于哪个会话以此为准。主栏与侧边对话各是一个面板，侧边对话不在左侧的会话列表里，
// 所以不能拿「左侧选中的会话」当作输入区的会话。
// 接续本身不靠它（发消息走会话接口）；它用来放「智能继续」按钮、读显示中的会话眼下选的模型，
// 以及判断一个会话是不是正显示在这个窗口里
// 子智能体的视图复用会话面板：面板根上的 data-testid 以 v4-session-pane-subagent-session 开头，上面写的会话编号
// 是子会话的（sess_subagent 开头）。子会话不在会话索引里，智能继续管不到它：那里不放按钮，也不把它当成显示着的会话
const isSubagentPane = (pane) => `${pane?.getAttribute('data-testid') || ''}`.startsWith('v4-session-pane-subagent-session')
  || /subagent/.test(pane?.getAttribute('data-session-id') || '');

function composers() {
  return [...document.querySelectorAll(TRIGGER_SEL)]
    .filter((t) => t.offsetWidth > 0 || t.offsetHeight > 0) // 页面上可能有隐藏的实例，不代表当前界面
    .map((trigger) => ({ trigger, pane: trigger.closest('[data-session-id]') }))
    .filter(({ pane }) => !isSubagentPane(pane))
    .map(({ trigger, pane }) => ({ trigger, sessionId: (pane?.getAttribute('data-session-id') || '').trim(), info: modelInfoOf(trigger) }));
}

const displayedHere = (key) => composers().some((c) => c.sessionId === key);

// 一个输入区当前模型的信息。有斜杠段时从触发器 aria-label 拆出供应商（如「MiniMax 2/deepseek-flash」），
// 没有时整个标签都算模型名。账号套餐的模型另有 data-model-current-value 属性，直接写明提供方编号，比文本准
function modelInfoOf(trigger) {
  const label = (trigger?.getAttribute('aria-label') || '').trim();
  const plan = nativePlanOfValue(trigger?.getAttribute('data-model-current-value'));
  const i = label.indexOf('/');
  const base = i > 0
    ? { provider: label.slice(0, i).trim(), model: label.slice(i + 1).trim().split(/\s+/)[0] }
    : { provider: '', model: label };
  return {
    ...base,
    label,
    plan,
    providerId: plan?.providerId || '',
    modelId: plan?.model || base.model,
    ref: plan ? `${plan.providerId}/${plan.model}` : '',
  };
}

// 后台服务从应用的会话索引里读出来的会话状态：{ status, model, workspacePath, workspaceIdentity, title, updatedAt, lastError }
const rows = new Map(); // sessionKey → 最近一次读到的索引记录
const providerNames = new Map(); // 提供方编号 → 配置里的名字，拼模型标签用
const switchedModels = new Map(); // sessionKey → 智能继续刚给它换成的模型（提供方编号/模型名），见 infoOfSession

const refreshProviderNames = (list) => {
  for (const p of list || []) if (p?.id) providerNames.set(p.id, p.name || p.id);
};

// 索引里记的模型是「提供方编号/模型名」，后面可以带 $思考档位，如 minimax/MiniMax-M4$max
function modelInfoOfRef(ref) {
  const raw = String(ref || '').trim();
  const i = raw.indexOf('/');
  const providerId = i > 0 ? raw.slice(0, i) : '';
  const modelId = (i > 0 ? raw.slice(i + 1) : raw).replace(/\$[^$]*$/, '');
  const who = (providerId && providerNames.get(providerId)) || providerId;
  return {
    ref: raw,
    providerId,
    modelId,
    label: who ? `${who}/${modelId}` : modelId,
    model: modelId,
    plan: nativePlanOfRef(raw),
  };
}

// 一个会话当前的模型。显示中的会话以输入区上现在选的为准（刚换了模型时索引还没更新）；
// 没显示的会话，刚由智能继续换过模型的以换成的为准（索引要到后面才更新），其余取索引里记的
function infoOfSession(key) {
  const shown = composers().find((c) => c.sessionId === key);
  if (shown) return shown.info;
  const row = rows.get(key);
  const switched = switchedModels.get(key);
  if (switched && String(row?.model || '').startsWith(switched)) switchedModels.delete(key); // 索引已经跟上来了
  if (switchedModels.has(key)) return modelInfoOfRef(switched);
  if (row?.model) return modelInfoOfRef(row.model);
  return { provider: '', model: '', modelId: '', providerId: '', ref: '', label: '', plan: null };
}

// 一个模型对应的额度条目：账号套餐来自应用自带的服务（不在订阅汇总里），
// 其余按「模型 → 渠道 → 订阅汇总条目」解析
async function sourceForInfo(info, summary, { force = false, ttlMs } = {}) {
  if (info.plan) {
    return nativePlanSource(info.plan, { force, ttlMs }).catch((err) => {
      console.warn('[zcper] 读取账号套餐额度失败:', err?.message || err);
      return null;
    });
  }
  const srcId = await resolveSourceIdForModel(info.label || info.model, sourcesCfg);
  return srcId ? (summary?.sources || []).find((x) => x.id === srcId || x.name === srcId) || null : null;
}

// ---------------------------------------------------------------------------
// 「请求过多」：服务端因为同一时间进行的请求太多而拒绝（智谱的错误码 3008，Start Plan 上最常见），
// 额度并没有用完。这时不动用重置、不换模型，也不连着重试：等一会儿再试，每被拒一次等得更久（退避）。
// 短时间内反复重试容易被服务端当成异常，所以第一次就等 busyFirstMs，之后加倍，最长 busyMaxMs。
// 退避记录按订阅记，同一个订阅上的会话共用，一次只重试一个会话，免得几个会话一起往上撞；
// 记录放在本地存储里，页面刷新、应用重开之后还在。这个订阅上有会话正常跑起来了，记录就清掉。
// ---------------------------------------------------------------------------

const BUSY_ERROR_CODES = new Set(['3008', '1302', '1305']); // 智谱：进行中的请求过多、并发数超限、当前请求过多
const BUSY_KEY = 'zcper:busy-backoff';

// 这一趟出错是不是「请求过多」：看错误码，或者出错信息里是不是这么写的
function stoppedByBusy(row) {
  const e = row?.lastError;
  if (!e) return false;
  if (BUSY_ERROR_CODES.has(String(e.providerErrorCode ?? '')) || BUSY_ERROR_CODES.has(String(e.code ?? ''))) return true;
  return /请求过多|并发|concurrency|too many requests|is busy/i.test(`${e.message || ''} ${e.detail || ''}`);
}

// 一个会话所属订阅的标识，退避记录按它记
function busyIdOf(info) {
  if (info?.plan) return `native:${info.plan.providerId}`;
  return info?.providerId ? `p:${info.providerId}` : `m:${info?.model || ''}`;
}

// 订阅标识 → { step 被拒了几轮, nextAt 最早重试时刻, attemptAt 最近一次重试的时刻, lastFailAt 最近一次被拒的时刻 }
const busyOf = new Map();
const runSince = new Map(); // 会话编号 → 这个窗口看到它连着运行的起点

function loadBusy() {
  try {
    const saved = JSON.parse(localStorage.getItem(BUSY_KEY) || '{}');
    for (const [id, b] of Object.entries(saved || {})) {
      // 一天前的记录没有用了
      if (b && Number.isFinite(b.step) && Number.isFinite(b.nextAt) && b.nextAt > Date.now() - 24 * 3600 * 1000) {
        busyOf.set(id, { step: b.step, nextAt: b.nextAt, attemptAt: Number(b.attemptAt) || 0, lastFailAt: Number(b.lastFailAt) || 0 });
      }
    }
  } catch {
    // 本地存储用不了：退避记录只在这次页面里有效
  }
}

function saveBusy() {
  try {
    localStorage.setItem(BUSY_KEY, JSON.stringify(Object.fromEntries(busyOf)));
  } catch {
    // 同上
  }
}

function clearBusy(id) {
  if (busyOf.delete(id)) saveBusy();
}

const busyDelayMs = (step) => {
  const fo = failoverCfg();
  return Math.min(fo.busyFirstMs * 2 ** Math.max(0, step - 1), fo.busyMaxMs);
};

// 每次查看时记一下这个会话的运行情况，顺带判断它所在的订阅是不是已经不再限制请求：
// 连着运行了 healthyMs 以上（重试之后没跑几秒又被拒的不算），或者有一回合在最近一次被拒之后正常跑完
function noteRunning(key, running, row) {
  if (!busyOf.size) return; // 没有任何订阅在等「请求过多」过去：不用算
  const id = busyIdOf(infoOfSession(key));
  const b = busyOf.get(id);
  const finishedOk = Boolean(b) && row?.status !== 'error' && Number(row?.updatedAt) > b.lastFailAt + BUSY_ROUND_MS;
  if (!running) {
    runSince.delete(key);
    if (finishedOk) clearBusy(id);
    return;
  }
  const since = runSince.get(key) ?? Date.now();
  runSince.set(key, since);
  if (b && (Date.now() - since >= healthyMs || finishedOk)) clearBusy(id);
}

// ---------------------------------------------------------------------------
// 到期提醒：重置卡和账号套餐的重置额度机会都有有效期，放着不用会作废。
// 还剩不到 expiryReminderDays 天（默认 3 天）时：「智能继续」按钮右上角亮一个琥珀色小圆点，
// 悬停说明里写明哪一个什么时候到期，每天弹一次提示条；弹窗里的重置卡徽标也会变成琥珀色（见 context-pop.js）。
// ---------------------------------------------------------------------------

const expiring = new Map(); // 会话标识 → 快到期的重置（expiringReset 的结果；没有就存 null）
const lastExpiring = new Map(); // 订阅标识 → 最近一次看到的快到期的重置
let expiringInflight = false;

const REMIND_KEY = 'zcper:expiry-reminded';
const reminded = new Map(); // 重置的标识 → 提醒过的日期

// 同一个快到期的重置每天只提醒一次。记在会话存储里，页面刷新、应用重开后今天也不会重复
function remindOnce(src, item) {
  const id = `${src?.id || ''}|${item.expireAt}`;
  const today = new Date().toDateString();
  if (reminded.get(id) === today) return;
  reminded.set(id, today);
  try {
    const seen = JSON.parse(sessionStorage.getItem(REMIND_KEY) || '{}');
    if (seen[id] === today) return;
    for (const k of Object.keys(seen)) if (seen[k] !== today) delete seen[k]; // 不是今天的记录没有用了
    seen[id] = today;
    sessionStorage.setItem(REMIND_KEY, JSON.stringify(seen));
  } catch {
    // 会话存储用不了：只在这次页面里去重
  }
  showToast(expiryLine(item), 9000);
}

// 看一遍各个会话当前订阅里有没有快到期的重置。MiniMax 的卡来自额度汇总（每分钟刷新一次）；
// 账号套餐的机会只读状态（不申请），最多每 4 分钟读一次。没启用策略的会话也读，否则提醒没有数据
async function refreshExpiring() {
  if (expiringInflight || !featureOn) return; // 总闸关着时不提醒
  expiringInflight = true;
  const days = reminderDaysOf(cfg.failover);
  const seen = new Set(); // 这一轮已经看过的订阅
  try {
    const shownKeys = new Set(composers().map((c) => c.sessionId));
    for (const key of new Set([...enabledKeys(), ...shownKeys])) {
      const info = infoOfSession(key);
      const mark = info.plan?.providerId || info.label;
      let item = null;
      if (!seen.has(mark)) {
        seen.add(mark);
        if (days > 0) {
          const src = await sourceForInfo(info, getLastQuotaSummary(), { ttlMs: 4 * 60 * 1000 }).catch(() => null);
          item = expiringReset(src, days);
          if (item) remindOnce(src, item);
        }
        lastExpiring.set(mark, item);
      }
      // 同一家订阅这一轮刚才看过了：按钮上的小圆点照刚才的结果
      if (shownKeys.has(key)) expiring.set(key, lastExpiring.get(mark) ?? null);
    }
  } finally {
    expiringInflight = false;
  }
  renderSmartButton();
}

// ---------------------------------------------------------------------------
// 每会话状态：idle（没事）→ exhausted（因额度停下，正在处理）→ continued（已继续）| failed-over（换模型后继续）
//   | waiting-reset（在等）| gave-up（这一下没能继续，原因写在 note 里）
// awaitingQuota：这个会话停在「等」上，每次查看、每次额度数据到达都重新判断一遍条件（见 tickWaiting）：
//   额度回来了、有了可用的重置或候选模型，就接着续。rejects 和 retryAt 是自动继续后被额度拒绝的次数
//   和下一次可以再试的时刻（见 scheduleRetry）
// ---------------------------------------------------------------------------

const states = new Map(); // sessionKey -> { phase, model, since, timer, note, awaitingQuota, throttled, lastContinueAt, rejects, retryAt, resuming }

function setStatus(sessionKey, patch) {
  const st = { phase: 'idle', note: '', ...(states.get(sessionKey) || {}), ...patch };
  // 「等额度」的标记只在停下来等的时候有意义：换了阶段就清掉，除非这次调用明确给了值
  if (patch.phase && patch.awaitingQuota === undefined) st.awaitingQuota = false;
  states.set(sessionKey, st);
  window.dispatchEvent(new CustomEvent('zcper:failover-status'));
}

function clearTimers(sessionKey) {
  const st = states.get(sessionKey);
  if (st?.timer) {
    clearTimeout(st.timer);
    st.timer = 0;
  }
}

// 这个窗口对每个会话最近一趟出错的处理记录（event 是那一趟出错的标识，见 errorEventOf）：
//   own：这个窗口在处理（接续进行中，或者停在等额度），ticket 是后台服务发的票据
//   foreign：另一个窗口在处理，到 retryAt 再来看；done：这一趟已经处理完；
//   retry：这次没做成，到 retryAt 再试
const handled = new Map();

// 这个窗口第一次看到某个会话时，它停在哪一趟出错上；当时没停在额度出错上是 null。
// 之后看到的出错与它不同，才是「这个窗口看着它停下的」（见 scanOnce）
const baseline = new Map();

// ---------------------------------------------------------------------------
// 应用提供的会话接口。真机（4.2.1）上它挂在组件树上下文的服务容器里（zcodeTaskService）。
// 用法照应用自己的定时任务和闲时任务：
// - listActiveTaskIds：某个工作区里正在运行的会话。索引里的状态在回合进行中不更新，运行与否只能问这里
// - resumeTask：让应用把会话加载进来。发消息、换模型之前要有这一步；它不改界面上显示的会话
// - sendPrompt：往会话里发一条消息，和输入区的发送按钮是同一条通道（sendConversationCommandV4）
// - getTaskConfigOptions / setModel：模型选项的列表、给会话换模型，与模型选择菜单里选一项是同一个调用
// ---------------------------------------------------------------------------

let taskSvcCache = { svc: null, missAt: 0 };

function taskService() {
  if (taskSvcCache.svc) return taskSvcCache.svc;
  if (taskSvcCache.missAt && Date.now() - taskSvcCache.missAt < 15000) return null;
  const svc = findServiceContainer()?.zcodeTaskService;
  if (typeof svc?.sendPrompt === 'function' && typeof svc?.resumeTask === 'function') {
    taskSvcCache.svc = svc;
    return svc;
  }
  taskSvcCache.missAt = Date.now();
  return null;
}

const wsKeyOf = (row) => `${row?.workspaceIdentity || ''}\n${row?.workspacePath || ''}`;

const targetOf = (key, row) => ({
  taskId: key,
  workspacePath: row.workspacePath,
  ...(row.workspaceIdentity ? { workspaceIdentity: row.workspaceIdentity } : {}),
});

async function runningIds(row) {
  const svc = taskService();
  if (!svc || !row?.workspacePath) return null;
  try {
    const list = await svc.listActiveTaskIds({ workspacePath: row.workspacePath, ...(row.workspaceIdentity ? { workspaceIdentity: row.workspaceIdentity } : {}) });
    return new Set(Array.isArray(list) ? list : []);
  } catch (err) {
    console.warn('[zcper] 查不到正在运行的会话:', err?.message || err);
    return null;
  }
}

const isSessionRunning = async (key, row) => Boolean((await runningIds(row))?.has(key));

const loadedSessions = new Set(); // 这个窗口里已经让应用加载过的会话

function newTraceId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

// 让应用把这个会话加载进来。应用没加载过它时，发消息、换模型都会被拒
async function loadSession(svc, key, row) {
  try {
    await svc.resumeTask(targetOf(key, row));
    loadedSessions.add(key);
  } catch (err) {
    throw new Error(`应用没能打开这个会话（${err?.message || err}）`);
  }
}

// 往会话里发一条消息。会话没在这个窗口里加载过就先加载；应用说它没加载（加载之后又被卸载了）就再加载一次重发
async function sendToSession(key, text) {
  const svc = taskService();
  if (!svc) throw new Error('应用还没有准备好，稍后再试');
  const row = rows.get(key);
  if (!row?.workspacePath) throw new Error('找不到这个会话所在的项目');
  const send = () => svc.sendPrompt({ taskId: key, traceId: newTraceId(), content: text, clientMode: 'desktop-continuous' });
  if (!loadedSessions.has(key)) await loadSession(svc, key, row);
  try {
    return await send();
  } catch (err) {
    if (!/not loaded/i.test(String(err?.message || err))) throw err;
    await loadSession(svc, key, row);
    return send();
  }
}

// 给会话换一个模型。cand 是候选配置 {model, source}，返回选中的那一项（含模型名）
async function switchSessionModel(key, row, cand, summary) {
  const svc = taskService();
  if (!svc) throw new Error('应用还没有准备好，稍后再试');
  if (!loadedSessions.has(key)) await loadSession(svc, key, row);
  const options = await svc.getTaskConfigOptions(targetOf(key, row));
  const list = (Array.isArray(options) ? options : []).find((o) => o?.id === 'model')?.options;
  const opt = pickModelOption(Array.isArray(list) ? list : [], cand, summary);
  if (!opt) throw new Error(`候选模型 ${cand?.model || ''} 不在可选的模型里`);
  const prefix = `${opt.modelProviderId}/`;
  const modelId = String(opt.value || '').startsWith(prefix) ? String(opt.value).slice(prefix.length) : opt.name;
  await svc.setModel({ ...targetOf(key, row), traceId: newTraceId(), modelSelection: { providerId: opt.modelProviderId, modelId } });
  switchedModels.set(key, `${opt.modelProviderId}/${modelId}`); // 索引里的模型要到后面才更新，这之前按换成的算
  return { ...opt, modelId };
}

// 候选模型在选项列表里对应哪一项。列表的每一项带着提供方编号和模型名，几家提供方可能有同名模型：
// 先找完全对得上的，再找名字里带着候选写的；候选带 source（额度数据源的编号）时，优先提供方对得上那家的
function pickModelOption(list, cand, summary) {
  const want = String(cand?.model || '').trim().toLowerCase();
  if (!want) return null;
  const norm = (v) => String(v || '').trim().toLowerCase();
  const of = (o) => {
    const provider = norm(o.modelProviderId);
    const name = norm(o.name);
    const full = norm(o.value) || `${provider}/${name}`;
    return { provider, name, full, label: `${norm(o.modelProviderName)}/${name}` };
  };
  const items = list.map((o) => ({ o, ...of(o) }));
  const exact = items.filter((x) => x.full === want || x.name === want || x.label === want);
  const loose = items.filter((x) => x.name.includes(want) || x.full.includes(want));
  const src = cand?.source ? (summary?.sources || []).find((s) => s.id === cand.source || s.name === cand.source) : null;
  const hints = [src?.name, src?.match].map(norm).filter(Boolean);
  const scoped = (pool) => (hints.length
    ? pool.find((x) => hints.some((hint) => [x.provider, x.full, norm(x.o.modelProviderName)].some((f) => f && (f.includes(hint) || hint.includes(f)))))
    : null);
  const pick = (pool) => ((pool.length > 1 && scoped(pool)) || pool[0])?.o || null;
  return pick(exact) || pick(loose);
}

// 输入区里现在还没发出去的文字。只看得见这个窗口里正显示的会话
function composerDraft(trigger) {
  const api = editorApiOf(trigger);
  return api ? String(api.getText() || '').trim() : '';
}

// 可见性判断：position:fixed 的元素 offsetParent 恒为 null（真实菜单常是 fixed），按尺寸判
function isVisible(el) {
  return Boolean(el) && (el.offsetWidth > 0 || el.offsetHeight > 0);
}

// 在接续的那个输入区里找东西。真机（4.2.1）上输入框、发送与停止按钮、模型选择按钮都在输入区节点
// （v4-composer）里面；应用的哪个版本把它们挪到了会话面板上，就再往外找一层
function findVisible(trigger, sel) {
  for (const scope of [trigger?.closest('[data-testid="v4-composer"]'), trigger?.closest('[data-session-id]')]) {
    if (!scope) continue;
    if (scope.matches(sel) && isVisible(scope)) return scope;
    const hit = [...scope.querySelectorAll(sel)].find(isVisible);
    if (hit) return hit;
  }
  return null;
}

// 这个输入区现在能不能发消息。running：回合进行中（显示的是停止按钮）；idle：可以发；
// unknown：两个按钮都没显示（输入区还没画完，或者应用的界面变了）
function composerState(trigger) {
  if (findVisible(trigger, STOP_SEL)) return 'running';
  return findVisible(trigger, SEND_SEL) ? 'idle' : 'unknown';
}

// 应用挂在输入框上的编辑器接口（提示词增强用的也是它）。真机的输入框是应用的富文本编辑器，
// 这里只读它里面的文字，不写
function editorApiOf(trigger) {
  const input = findVisible(trigger, `${INPUT_SEL}, [contenteditable=true]`);
  const api = input?.__zcodeLexicalInputE2E;
  return api && typeof api.getText === 'function' ? api : null;
}

const draftOfDisplayed = (key) => {
  const c = composers().find((x) => x.sessionId === key);
  return c ? composerDraft(c.trigger) : '';
};

// ---------------------------------------------------------------------------
// 接续动作链
// ---------------------------------------------------------------------------

// 自动用重置卡（策略项「自动用重置卡」）。两种来源：账号套餐的重置机会（只有到期时间，分 5 小时的和本周的两种）、
// 订阅自己的重置卡（来自当前订阅的额度汇总 resetCards，后台只保留未过期的，并按到期时间
// 从近到远排好）。都只动用到期不足 resetUseWithinDays 天的，最早到期的先用，到期更晚的按策略
// 保留；resetUseWithinDays 为 0 时不限。
// 没额度的是哪个窗口，就看哪个窗口的重置机会（resetKindOf）
function resetKindOf(src) {
  if (src?.kind !== 'native-plan') return 'card';
  return (src.lines || []).some((l) => `${l.name}`.includes('本周') && !(l.percent > 0)) ? 'week' : 'fiveHour';
}

function pickResetCard(src, fo) {
  const soonEnough = (expireAt) => fo.resetUseWithinDays <= 0 || expireAt - Date.now() <= fo.resetUseWithinDays * 24 * 3600 * 1000;
  if (src?.kind === 'native-plan') {
    // 手里没有机会时也往下走：nativePlanReset 会先申请一次，批不批由服务端定
    const times = src.resetOpportunities?.[resetKindOf(src)] || [];
    if (times.length && !soonEnough(times[0])) return { usable: false, reason: `最早的重置机会 ${fmtExpire(times[0])} 才到期，按设置先不用` };
    return { usable: true, expireAt: times[0] || null };
  }
  const cards = Array.isArray(src?.resetCards) ? src.resetCards : [];
  if (!cards.length) {
    // 没读回来和确实没有卡是两回事：前者执行时会再取一次
    if (src?.resetCardsError) return { usable: false, reason: `重置卡列表读取失败（${src.resetCardsError}）` };
    return { usable: false, reason: '账号下暂时没有重置卡' };
  }
  const first = cards[0];
  if (!soonEnough(first.expireAt)) {
    return { usable: false, reason: `最早的重置卡 ${fmtExpire(first.expireAt)} 才到期，按设置先不用` };
  }
  return { usable: true, card: first };
}

// 重新读一遍这个会话所属订阅的额度，不走缓存
async function freshSource(info) {
  const summary = info.plan ? getLastQuotaSummary() : await loadSummary(true);
  return sourceForInfo(info, summary, { force: true });
}

const agoText = (at) => {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  return seconds < 10 ? '刚刚' : seconds < 60 ? `${seconds} 秒前` : `${Math.round(seconds / 60)} 分钟前`;
};

// 用掉一次重置的完整过程，两种重置走同一套顺序。
// 多个窗口同时开着智能继续时，额度是一起用尽的：重置一次，所有窗口的额度都回来了。
// 所以同一个账号同一时刻只让一个窗口去重置，别的窗口等它做完，然后只发接续文本。
//   ① 向后台服务要这个账号的重置锁。后台服务是各窗口共用的，由它排队：别的窗口正在重置就等它做完；
//   ② 排到了先看台账：这个账号 3 分钟内刚被重置过（多半是别的窗口做的）→ 不动用重置，只接续；
//   ③ 再重新读一遍额度：等重置锁的这段时间里额度已经不是零了（使用者手动重置了、周期到点了）→ 同上；
//   ④ 额度还是零才真正用掉一次重置；用掉了就记进台账，然后交还重置锁。
// 后台服务拿不到重置锁（服务没在跑、或者等了很久别的窗口也没做完）时抛错、不重置：
// 宁可这一次不接续，也不能多扣一次。
// doUse 真正去用重置，返回 { used: '用掉了什么' }；它抛出的错误带 used 字段，表示重置可能已经用掉了
async function consumeReset(sessionKey, src, info, doUse) {
  const native = src.kind === 'native-plan';
  const target = { kind: native ? 'native' : 'minimax', id: native ? info.plan.providerId : '', session: sessionKey };
  let begun;
  try {
    begun = await rpc('/action/reset-begin', { method: 'POST', body: target });
  } catch (err) {
    throw new Error(`没有拿到重置锁（${err?.message || err}）`);
  }
  // 刚重置过的可能是别的窗口，也可能是这个会话自己（提前重置没能救下这一回合）。两种都只接续：
  // 「继续」发出去之前还会确认会话没有在运行，不会多发
  if (begun.reason === 'already-reset') {
    return { skipped: `${agoText(begun.at)}已经用过${begun.label || '一次重置'}，没有再用` };
  }
  if (!begun.grant) throw new Error('别的窗口正在重置，等了很久也没有结果，这次没有重置');
  let used = '';
  try {
    const fresh = await freshSource(info).catch(() => null);
    const win = windowLine(fresh);
    if (win && win.percent > 0) return { skipped: '额度已经恢复，没有用重置' };
    used = (await doUse(fresh, begun.ticket)).used;
    return { used };
  } catch (err) {
    if (err?.used) used = err.used;
    throw err;
  } finally {
    // 交还重置锁，用掉了的记进台账。后台服务没应答也没办法，重置锁在它那边一分钟内会自己过期
    await rpc('/action/reset-end', {
      method: 'POST',
      body: { ...target, ticket: begun.ticket, used: Boolean(used), label: used, session: sessionKey },
    }).catch(() => { /* 重置锁会自动过期 */ });
  }
}

// 能不能自动用一次重置（策略项「自动用重置卡」）。真要用的时候走 consumeReset
async function tryReset(src, fo, info, sessionKey) {
  let pick = pickResetCard(src, fo);
  if (!pick.usable && src?.kind !== 'native-plan' && src?.resetCardsError) {
    // 上次没读回来不等于没有卡：真要用的时候先重新取一次列表，取到了就照常用
    const fresh = await loadSummary(true).catch(() => null);
    const nowSrc = (fresh?.sources || []).find((s) => s.id === src.id || s.name === src.name) || src;
    const again = pickResetCard(nowSrc, fo);
    if (again.usable) {
      src = nowSrc;
      pick = again;
    }
  }
  if (!pick.usable) return { usable: false, reason: pick.reason };
  if (src?.kind === 'native-plan') {
    return {
      usable: true,
      label: '一次重置额度',
      use: () => consumeReset(sessionKey, src, info, async (fresh) => {
        const res = await nativePlanReset(info.plan, resetKindOf(fresh || src) === 'week' ? 'WEEK' : 'FIVE_HOUR');
        await sourceForInfo(info, getLastQuotaSummary(), { force: true }).catch(() => { /* 数据稍后会自动再取 */ });
        if (res.ok) return { used: res.usedExpireAt ? `重置额度（${fmtExpire(res.usedExpireAt)} 到期的那次）` : '一次重置额度' };
        // 提交上去了但没能确认：机会多半已经扣了，照样记账，别的窗口不能再重置一次
        if (res.submitted) throw Object.assign(new Error(res.reason || '重置没有成功'), { used: '一次重置额度（结果没有确认）' });
        throw new Error(res.reason || '重置没有成功');
      }),
    };
  }
  return {
    usable: true,
    label: `重置卡「${pick.card.name}」`,
    use: () => consumeReset(sessionKey, src, info, async (fresh, ticket) => {
      // 重置卡是动态的（会新发、会过期、可能在别处已经用掉）：用刚才重新取到的那份列表里最早到期的一张
      const now = pickResetCard(fresh || src, fo);
      if (!now.usable) throw new Error(now.reason);
      const card = now.card;
      const unsure = (message) => Object.assign(new Error(message), { used: `重置卡「${card.name}」（结果没有确认）` });
      let res;
      try {
        res = await rpc('/action/minimax-reset-use', { method: 'POST', body: { cardId: card.id, ticket, session: sessionKey } });
      } catch (err) {
        throw unsure(err?.message || String(err)); // 请求发到了后台服务却没等到结果，卡可能已经用了
      }
      if (!res?.ok) {
        if (res?.maybeUsed) throw unsure(res.error || '重置结果没有确认');
        throw new Error(res?.error || '重置失败');
      }
      const outcome = String(res.outcome || '');
      if (outcome !== 'SUCCESS' && outcome !== 'REPLAYED') throw new Error(resetOutcomeText(outcome));
      await loadSummary(true).catch(() => { /* 数据稍后会自动再拉 */ });
      return { used: `重置卡「${card.name}」` }; // 实际用的那张，写进状态说明
    }),
  };
}

// 这份订阅现在的额度：'has' 每个额度窗口都有余量；'none' 有窗口余量是 0；'unknown' 读不到。
// 账号套餐按窗口拆成几行（5 小时、本周，一次性套餐是套餐总量），要每一行都有余量才算有额度；
// 订阅汇总（MiniMax 这类）只看「当前窗口」那一行
function quotaState(src) {
  if (!src) return 'unknown';
  if (src.kind === 'native-plan') {
    const lines = (src.lines || []).filter((l) => l.percent !== undefined);
    return lines.length ? (lines.every((l) => l.percent > 0) ? 'has' : 'none') : 'unknown';
  }
  const win = windowLine(src);
  return win ? (win.percent > 0 ? 'has' : 'none') : 'unknown';
}

// 没额度的那些窗口里，最早自己恢复的时间。不会自己恢复的（一次性套餐的总量）或者读不到时为 0
function exhaustedResetAt(src) {
  const out = (src?.kind === 'native-plan' ? (src.lines || []).filter((l) => l.percent !== undefined) : [windowLine(src)])
    .filter((l) => l && !(l.percent > 0));
  return out.map((l) => l.resetAtMs || 0).filter((ms) => ms > Date.now()).sort((a, b) => a - b)[0] || 0;
}

// 离自动恢复还有多久（毫秒）。不会自己恢复的算无限久
function recoveryInMs(src) {
  const at = exhaustedResetAt(src);
  return at ? at - Date.now() : Infinity;
}

// 窗口行：优先找名字带「当前窗口」的行；来源没有按窗口拆分的行时（custom 源），取第一条带百分比的行
function windowLine(src) {
  return (src?.lines || []).find((l) => `${l.name}`.includes('当前窗口'))
    || (src?.lines || []).find((l) => l.percent !== undefined)
    || null;
}

// ---------------------------------------------------------------------------
// 跨窗口登记（后台服务里，见 reset-lock.mjs 的 createContinueClaim）
// ---------------------------------------------------------------------------

// 要处理某个会话的某一趟出错，先向后台服务登记。登记到了这个窗口才能动重置、发消息；
// 登记不到就把原因记进处理记录，返回 false。后台服务没应答时不接续：没有登记，几个窗口会各发一条。
// fresh 为真表示这个窗口看着这一趟出错发生，后台服务把它记进「看到过」
async function claimFor(key, event, { fresh = true } = {}) {
  let res;
  try {
    res = await rpc('/action/continue-claim', { method: 'POST', body: { session: key, event, fresh } });
  } catch (err) {
    console.warn('[zcper] 后台服务没有应答:', err?.message || err);
    handled.set(key, { event, state: 'retry', retryAt: Date.now() + retryMs });
    setStatus(key, { phase: 'gave-up', note: '暂时没法自动继续，稍后再试' });
    return false;
  }
  if (res?.grant) {
    handled.set(key, { event, state: 'own', ticket: res.ticket, known: res.known === true });
    return true;
  }
  if (res?.reason === 'busy') {
    handled.set(key, { event, state: 'foreign', retryAt: (Number(res.expiresAt) || Date.now()) + 1500 });
    setStatus(key, { note: '正在自动继续' });
    return false;
  }
  const note = String(res?.note || '');
  handled.set(key, { event, state: 'done', note });
  if (res?.reason === 'done') {
    setStatus(key, {
      phase: 'continued',
      lastContinueAt: res.sent ? Date.now() : undefined,
      note: res.sent ? '已经自动继续过了' : (note || '没有自动继续'),
    });
  } else {
    setStatus(key, { phase: 'gave-up', note: '没法自动继续这个会话' });
  }
  return false;
}

// 这个窗口还握着这个会话的登记吗。握着就续期；登记过期了（窗口在后台时定时器被浏览器放缓，续期晚了）
// 就重新登记一次；已经被别的窗口接走就返回 false
async function keepClaim(key) {
  const h = handled.get(key);
  if (h?.state !== 'own' || !h.ticket) return false;
  try {
    if ((await rpc('/action/continue-renew', { method: 'POST', body: { session: key, ticket: h.ticket } }))?.renewed) return true;
  } catch {
    return true; // 后台服务没应答：先当登记还在
  }
  return claimFor(key, h.event);
}

// 接续链停下来时处理登记。done：这一趟出错处理完了，记进后台服务，别的窗口不会再处理它；
// release：这次没做成，撤掉登记，过 retryMs 自己再看
async function settleClaim(key, kind, note = '', sent = false) {
  const h = handled.get(key);
  if ((kind !== 'done' && kind !== 'release') || h?.state !== 'own') return;
  handled.set(key, kind === 'done'
    ? { event: h.event, state: 'done', note }
    : { event: h.event, state: 'retry', retryAt: Date.now() + retryMs, note });
  await rpc(kind === 'done' ? '/action/continue-done' : '/action/continue-release', {
    method: 'POST',
    body: { session: key, ticket: h.ticket, event: h.event, note, sent },
  }).catch(() => { /* 后台服务没应答：登记到时间会自己作废 */ });
}

// 接续链的收尾：写下状态说明，处理登记，记下发消息的时刻
function endChain(key, { phase, note, settle = '', sent = false, ...extra }) {
  setStatus(key, { phase, note, ...extra });
  if (settle) return settleClaim(key, settle, note, sent);
  return Promise.resolve();
}

// 要停下来等额度之前，确认这个窗口握着这个会话的登记：之后每次查看会话都由它续期、额度回来也由它接续。
// 接续链开始前已经登记过，这里再确认一次。握不到就不等（登记在谁手里谁负责），返回 false
async function ensureOwned(key) {
  if (handled.get(key)?.state === 'own') return true;
  const row = rows.get(key);
  return claimFor(key, row ? errorEventOf(row) : '');
}

// 这个窗口没看着这一趟出错发生：它第一次看到这个会话时，这个会话已经停在这趟出错上了
// （这个窗口刚打开、脚本重新加载过、或者停下之后才打开这个会话的策略）。分两种情况：
// - 有别的窗口看着它发生，只是那个窗口已经不在了（它的登记到期作废）：由这个窗口接手，照常走接续链
// - 没有任何窗口看着它发生（停下的时候智能继续没在运行）：不自动接续。只问这一次，状态说明里写明原因；
//   没有手动入口，需要时由使用者自己发「继续」
async function takeOverIfSeen(key, event) {
  if (!(await claimFor(key, event, { fresh: false }))) return; // 正忙、已处理、后台服务没应答：处理记录已由 claimFor 记下
  if (handled.get(key)?.known) {
    enqueueChain(key, { event });
    return;
  }
  await settleClaim(key, 'release', '');
  handled.set(key, { event, state: 'done', note: '' });
  setStatus(key, { phase: 'idle', preexisting: true, note: '这个会话停下时智能继续还没有运行，所以没有自动继续。需要的话请手动继续' });
}

// ---------------------------------------------------------------------------
// 接续链本身
// ---------------------------------------------------------------------------

// 同一个会话同时只跑一条接续链：后台服务把处理权发给这个窗口的那一刻、持有登记的窗口续期时，
// 都可能各排一次
const chainedSessions = new Set();
function enqueueChain(key, opts = {}) {
  if (chainedSessions.has(key)) return;
  chainedSessions.add(key);
  void runChain(key, opts)
    .catch((err) => {
      console.warn('[zcper] 接续链出错:', err?.message || err);
      return endChain(key, { phase: 'gave-up', note: `自动继续时出错：${err?.message || err}`, settle: 'release' });
    })
    .finally(() => chainedSessions.delete(key));
}

// 给会话发接续文本。几种情况不发：它已经在运行（使用者自己继续了，或者提前做的重置让它没停下）；
// 使用者正在这个会话的输入框里写着东西（只在这个窗口里显示时看得到）；处理权已经不在这个窗口手里。
// 返回 { sent, reason, retryable }
async function continueSession(key) {
  const row = rows.get(key);
  if (!row?.workspacePath) return { sent: false, reason: '找不到这个会话所在的项目' };
  if (await isSessionRunning(key, row)) return { sent: false, reason: 'running' };
  const draft = draftOfDisplayed(key);
  if (draft) return { sent: false, reason: 'draft', draft };
  if (!(await keepClaim(key))) return { sent: false, reason: 'lost' };
  try {
    const res = await sendToSession(key, failoverCfg().continueText);
    return { sent: true, delivery: res?.delivery };
  } catch (err) {
    return { sent: false, reason: err?.message || String(err), retryable: true };
  }
}

// 接续链的最后一步：往这个会话发接续文本，把结果写进状态说明。
// done 是刚才做了什么（已用某张重置卡、已切换到某个模型、额度已恢复），写进状态说明。
// 换成模型之后阶段记为 failed-over，界面上要显示换成了哪个模型；其余都是 continued
async function finishWithContinue(key, done, { phase = 'continued', model } = {}) {
  const res = await continueSession(key);
  if (res.sent) return endChain(key, { phase, ...(model ? { model } : {}), lastContinueAt: Date.now(), note: `${done}，已继续`, settle: 'done', sent: true });
  if (res.reason === 'running') return endChain(key, { phase, note: `${done}；会话已经在运行，不用继续`, settle: 'done' });
  if (res.reason === 'lost') return endChain(key, { phase: 'gave-up', note: `${done}；由别的窗口继续` });
  if (res.reason === 'draft') return waitAndContinue(key, infoOfSession(key), { why: `${done}，但输入框里有还没发出去的内容，所以没有继续` });
  // 应用没有接受这条消息：过一会儿再试
  return scheduleRetry(key, `${done}，但没有继续成功（${res.reason}）`);
}

// 过一会儿再试：记下重试的时刻，到点由查看接手（见 tickWaiting）。不停手。
// fails 是自动继续之后连续被额度拒绝的次数：每多一次，间隔加倍（1 分钟起，最长 30 分钟，时长和「请求过多」的共用）；
// 消息没发出去的重试固定隔 retryMs。why 写进状态说明；extra 原样记进这个会话的状态
function scheduleRetry(key, why, { fails = 0, extra = {} } = {}) {
  const fo = failoverCfg();
  const delay = fails > 0 ? Math.min(fo.busyFirstMs * 2 ** (fails - 1), fo.busyMaxMs) : retryMs;
  const retryAt = Date.now() + delay;
  const hm = new Date(retryAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  setStatus(key, { phase: 'waiting-reset', awaitingQuota: true, rejects: fails, retryAt, note: `${why}，${hm} 再试`, ...extra });
  clearTimers(key);
  states.get(key).timer = setTimeout(() => { void tickWaiting(key); }, Math.max(0, delay));
}

// 停下来等。等待没有期限：每次额度数据到达（每分钟一次）、到了恢复时间点（外加 1 分钟确认余量），
// 都重新判断一遍条件（见 tickWaiting），有一条成立就接着续。
// why 是现在为什么只能等（哪些条件不成立、各是什么原因），写进状态说明。
// 一次性套餐（Start Plan 这类）的额度不会自己恢复，说明里照实写
async function waitAndContinue(key, info, { why = '', src = null } = {}) {
  const resetAt = exhaustedResetAt(src);
  const hm = resetAt ? new Date(resetAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
  const oneTime = (src?.lines || []).some((l) => l.oneTime);
  const waitText = oneTime
    ? '这份额度不会自己恢复，有了可用的重置或候选模型会马上继续'
    : (hm ? `等 ${hm} 额度恢复后自动继续` : '等额度恢复后自动继续');
  setStatus(key, { phase: 'waiting-reset', awaitingQuota: true, note: [why, waitText].filter(Boolean).join('，') });
  clearTimers(key);
  if (!resetAt) return;
  const waitMs = Math.max(0, resetAt - Date.now() + 60000);
  states.get(key).timer = setTimeout(() => { void tickWaiting(key); }, waitMs);
}

// 判断发送条件。三个条件各自独立判断，互不影响。成立的放进 met（每一条带着怎么做），不成立的原因放进 blocked：
//  - 额度已有：当前订阅每个额度窗口都有余量，直接发「继续」
//  - 用重置：勾了「自动用重置卡」，没额度，手里有没额度的那个窗口可用的重置
//  - 换模型：勾了「切换候选模型」，没额度，有现在能用的候选模型
// 离自动恢复不到 waitIfResetWithinMin 分钟时，重置和换模型都不成立：等一会儿额度就回来了，不动用手里的东西
async function judgeConditions(key, info, pol, src) {
  const fo = failoverCfg();
  const met = [];
  const blocked = [];
  if (quotaState(src) === 'has') {
    met.push({ id: 'recovered', run: () => finishWithContinue(key, '额度已恢复') });
    return { met, blocked };
  }
  if (quotaState(src) === 'unknown') blocked.push('读不到这家订阅的额度');
  const soon = recoveryInMs(src) <= fo.waitIfResetWithinMin * 60 * 1000;
  if (soon) blocked.push(`离自动恢复不到 ${fo.waitIfResetWithinMin} 分钟，不用重置也不换模型`);
  // 刚用过一次重置、接下去的「继续」还是被额度拒绝：这一轮不再用第二次（多半是重置还没生效，再扣一张就浪费了）
  const resetTried = Date.now() - (states.get(key)?.resetTriedAt || 0) < REJECT_MEMORY_MS;
  if (resetTried) blocked.push('刚才用过的重置没有把额度换回来');
  if (pol.useReset === true && !soon && !resetTried) {
    const reset = await tryReset(src, fo, info, key);
    if (!reset.usable) blocked.push(reset.reason);
    else {
      met.push({
        id: 'reset',
        run: async () => {
          const r = await reset.use();
          if (r.used) setStatus(key, { resetUsedAt: Date.now() }); // 用成功了：接着马上就被拒的话，这一轮不再用第二次
          return finishWithContinue(key, r.used ? `已用${r.used || reset.label}` : r.skipped);
        },
      });
    }
  }
  if (pol.switchModel === true && !soon) {
    const list = candidatesOf(pol);
    const cand = await firstUsableCandidate(list, key, info);
    if (!cand) blocked.push(list.length ? '候选模型现在也用不了' : '还没有候选模型');
    else {
      met.push({
        id: 'switch',
        run: async () => {
          const opt = await switchSessionModel(key, rows.get(key), cand, getLastQuotaSummary());
          return finishWithContinue(key, `已切换到 ${opt.name}`, { phase: 'failed-over', model: opt.name });
        },
      });
    }
  }
  return { met, blocked };
}

// 换过去之后又被额度拒绝的模型，这么长时间之内不再换回它（会话正常运行过就清掉）。
// 没有这一条，两个都读不到额度的订阅之间会来回换
const REJECT_MEMORY_MS = 30 * 60 * 1000;
const rejectedModels = new Map(); // 会话编号 → [{ providerId, modelId, at }]

function noteRejected(key, info) {
  const modelId = String(info?.modelId || info?.model || '').toLowerCase();
  const list = (rejectedModels.get(key) || []).filter((m) => Date.now() - m.at < REJECT_MEMORY_MS);
  if (!list.some((m) => m.providerId === (info?.providerId || '') && m.modelId === modelId)) {
    list.push({ providerId: info?.providerId || '', modelId, at: Date.now() });
  }
  rejectedModels.set(key, list);
}

const wasRejected = (key, parsed) => (rejectedModels.get(key) || []).some((m) => Date.now() - m.at < REJECT_MEMORY_MS
  && m.modelId === parsed.modelId.toLowerCase()
  && (!parsed.providerId || !m.providerId || m.providerId === parsed.providerId));

async function runChain(key) {
  const row = rows.get(key);
  const pol = policyFor(key) || {};
  const info = infoOfSession(key);
  if (!row?.workspacePath) return endChain(key, { phase: 'gave-up', note: '找不到这个会话所在的项目，没法继续', settle: 'done' });

  const st = states.get(key);
  if (st?.resuming) return;
  // 会话已经在运行：使用者自己继续过了，不用继续
  if (await isSessionRunning(key, row)) {
    rejectedModels.delete(key); // 会话正常运行着：之前被拒的记录都作废
    return endChain(key, { phase: 'continued', rejects: 0, retryAt: 0, resetTriedAt: 0, note: '会话已经在运行，不用继续', settle: 'done' });
  }
  // 还没到重试的时刻（上一次自动继续被拒之后在放慢）：接着等。到了就把时刻清掉，这次判断按新的来
  if (st?.awaitingQuota && st.retryAt && Date.now() < st.retryAt) return;
  if (st?.retryAt) setStatus(key, { retryAt: 0 });

  // 接续链开始前重新读一遍额度，不走缓存：停下之后额度可能已经恢复了（别的窗口重置过、周期到点了），
  // 页面手里的一份还是零
  const src = await freshSource(info).catch(() => null);
  // 这趟出错是「请求过多」：那是另一套逻辑，只按间隔重试，不动重置、不换模型（见 waitOutBusy）。
  // 例外是额度确实用完了：按额度用完来处理
  const busyErr = stoppedByBusy(row);
  if (busyErr && quotaState(src) !== 'none') {
    if (await ensureOwned(key)) await waitOutBusy(key, info, pol, src);
    return;
  }
  // 刚发的「继续」不到一分钟又被额度拒绝：额度并没有真的可用。不停手，按间隔放慢再试。
  // 同一趟出错只算一次被拒：到了重试时刻再看它，不再累加
  const event = errorEventOf(row);
  if (!busyErr && st?.lastContinueAt && Date.now() - st.lastContinueAt < MIN_CONTINUE_GAP_MS && st.rejectedEvent !== event) {
    noteRejected(key, info); // 这个模型记下来，会话正常运行之前不再换回它
    // 刚用完重置就被拒：这一轮不再用第二次（多半是重置还没生效，再扣一张就浪费了）
    const afterReset = Date.now() - (st.resetUsedAt || 0) < MIN_CONTINUE_GAP_MS;
    return scheduleRetry(key, '自动继续后额度还是不够', { fails: (st.rejects || 0) + 1, extra: { rejectedEvent: event, ...(afterReset ? { resetTriedAt: Date.now() } : {}) } });
  }
  // 使用者正在这个会话的输入框里写着东西：不替他发，也不为这一次用重置，过一会儿再看
  if (draftOfDisplayed(key)) {
    return waitAndContinue(key, info, { why: '输入框里有还没发出去的内容，发出去后自动继续', src });
  }

  const name = src?.name || src?.id || '这个订阅';
  setStatus(key, { phase: 'exhausted', model: info.model, note: `${name} 的额度已用完，回合被中断` });
  const { met, blocked } = await judgeConditions(key, info, pol, src);
  const find = (id) => met.find((c) => c.id === id);
  let why = blocked.join('，');
  // 额度已有：直接继续
  if (find('recovered')) return find('recovered').run();
  // 先重置；重置没成功再换模型
  if (find('reset')) {
    try {
      return await find('reset').run();
    } catch (err) {
      why = `重置没有成功（${err?.message || err}）`;
      console.warn('[zcper] 自动使用重置失败:', why);
    }
  }
  if (find('switch')) {
    try {
      return await find('switch').run();
    } catch (err) {
      why = `候选模型没有换成（${err?.message || err}）`;
      console.warn('[zcper] 切换候选失败:', why);
    }
  }
  // 现在能用的办法都用不上，或者只剩等待：等，等待没有期限
  return waitAndContinue(key, info, { why, src });
}

// 等待中的会话，每次查看、每次额度数据到达时再判断一遍。先用手里最近的额度数据判断（不重新读）：
// 有一条成立就交给 runChain，它重新读一遍额度再判断，成立才动手
async function tickWaiting(key) {
  const st = states.get(key);
  if (!st?.awaitingQuota || st.throttled || st.resuming || chainedSessions.has(key)) return;
  if (st.retryAt && Date.now() < st.retryAt) return; // 还没到重试的时刻
  // 到了重试的时刻：不管条件成不成立都把 runChain 走一遍，让它重新读额度，状态说明也换成当前的说法
  const due = Boolean(st.retryAt);
  const pol = policyFor(key);
  if (!pol) return;
  if (draftOfDisplayed(key)) return; // 使用者正在这个会话里写着东西：不替他发
  const info = infoOfSession(key);
  const src = await sourceForInfo(info, getLastQuotaSummary(), { ttlMs: 50 * 1000 }).catch(() => null);
  const { met } = await judgeConditions(key, info, pol, src);
  if (met.length || due) enqueueChain(key);
}

// 「请求过多」之后停下来等。等多久按这个订阅被拒的轮数算（见 busyDelayMs）：第一次等 busyFirstMs，
// 重试之后又被拒就加倍。同一轮里这个订阅上别的会话也被拒的，共用同一个重试时刻，不往后推。
// 到了时间由每次查看接手（见 tickBusy）
async function waitOutBusy(key, info, pol, src) {
  const id = busyIdOf(info);
  const row = rows.get(key);
  // 出错时刻取索引里的更新时间；它不合理（太旧，或者比现在还晚）时就取现在
  const updatedAt = Number(row?.updatedAt) || 0;
  const failedAt = updatedAt > Date.now() - 24 * 3600 * 1000 && updatedAt <= Date.now() + 60 * 1000 ? updatedAt : Date.now();
  const prev = busyOf.get(id);
  // 没有记录，或者记录里的重试时刻在这次出错之前就已经到了：算新一轮。否则是同一轮里又一个会话被拒，沿用原来的重试时刻
  const fresh = !prev || prev.nextAt < failedAt;
  // 上一轮重试过，这次出错就发生在那次重试之后不久：重试又被拒了，多等一级。
  // 离那次重试太久的（中间关过应用）不算：那时的情况说明不了现在
  const rejectedAgain = Boolean(prev?.attemptAt) && failedAt > prev.attemptAt && failedAt - prev.attemptAt < busyStaleMs;
  const step = fresh ? (rejectedAgain ? prev.step + 1 : 1) : prev.step;
  const nextAt = fresh ? failedAt + busyDelayMs(step) : prev.nextAt;
  // 新一轮里不带上一次的重试时刻：上一个结果已经出来了（被拒，或者隔了太久），它不再拦着下一次重试
  busyOf.set(id, { step, nextAt, attemptAt: fresh ? 0 : prev.attemptAt, lastFailAt: fresh ? failedAt : prev.lastFailAt });
  saveBusy();
  const name = src?.name || src?.id || '这个订阅';
  const hm = new Date(nextAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const note = step > 1
    ? `${name} 还在限制请求次数，${hm} 再自动继续（已经重试过 ${step - 1} 次）`
    : `${name} 暂时限制请求次数，${hm} 再自动继续`;
  setStatus(key, { phase: 'waiting-reset', awaitingQuota: true, throttled: true, event: errorEventOf(row), note });
  clearTimers(key);
}

// 等「请求过多」过去的会话不用等到时间了：等的过程中发现额度真的用完了，交回额度用完的处理，
// 由它按三个条件重新判断（见 judgeConditions）
function handToQuotaFlow(key) {
  setStatus(key, { awaitingQuota: false, throttled: false, resuming: false });
  enqueueChain(key);
}

// 等着「请求过多」过去的会话，每次查看时看一眼：到了时间就重试；这个订阅已经恢复正常就不用等到时间。
// 等的时候这个会话又停在了另一趟出错上（使用者自己继续过，又被拒），就按新的这一趟重新走接续链，由它决定还要等多久
async function tickBusy(key) {
  const st = states.get(key);
  if (!st?.throttled || !st.awaitingQuota || st.resuming || chainedSessions.has(key)) return;
  const row = rows.get(key);
  const event = row ? errorEventOf(row) : '';
  if (row && event !== st.event) {
    // 登记是按会话算的，手里还握着上一趟的登记时没法登记新的一趟：先撤掉，再登记新的
    await settleClaim(key, 'release', '');
    setStatus(key, { awaitingQuota: false, throttled: false });
    if (await claimFor(key, event, { fresh: true })) enqueueChain(key, { event });
    return;
  }
  const info = infoOfSession(key);
  const b = busyOf.get(busyIdOf(info));
  // 等的过程中额度真用完了：不用等到时间，改走额度用完的处理
  if (quotaState(await sourceForInfo(info, getLastQuotaSummary(), { ttlMs: 50 * 1000 }).catch(() => null)) === 'none') return handToQuotaFlow(key);
  if (!b) return resumeBusy(key); // 这个订阅上已经有会话正常跑起来了，记录被清掉了：不用等到时间
  if (Date.now() < b.nextAt) return;
  if (b.attemptAt && Date.now() - b.attemptAt < busyHoldMs) return; // 这个订阅上刚有会话重试过，等它的结果
  return resumeBusy(key);
}

// 到时间了，重试一次。发之前再看一眼额度：等的过程中真用完了，就不试了，改走额度用完的处理。
// 同一个订阅一次只重试一个会话，所以重试之前先把这次重试的时刻记下来，别的会话看到它会等一等；
// 结果是没有真的发出去（会话已经在运行、输入框里有没发出去的内容、处理权不在这个窗口）时再撤回
async function resumeBusy(key) {
  const st = states.get(key);
  if (!st?.awaitingQuota || st.resuming) return false;
  setStatus(key, { resuming: true });
  const info = infoOfSession(key);
  const id = busyIdOf(info);
  const before = busyOf.get(id);
  const undoAttempt = () => {
    const now = busyOf.get(id);
    if (now && now.attemptAt !== before?.attemptAt) {
      busyOf.set(id, { ...now, attemptAt: before?.attemptAt || 0 });
      saveBusy();
    }
  };
  try {
    if (quotaState(await freshSource(info).catch(() => null)) === 'none') return handToQuotaFlow(key);
    const b = busyOf.get(id);
    if (b) {
      busyOf.set(id, { ...b, attemptAt: Date.now() });
      saveBusy();
    }
    const tries = b?.step || 1; // 这一轮被拒的次数，也就是这次是第几次重试
    const res = await continueSession(key);
    if (res.sent) {
      const note = tries > 1 ? `等了一会儿之后已自动继续（第 ${tries} 次重试）` : '等了一会儿之后已自动继续';
      setStatus(key, { phase: 'continued', awaitingQuota: false, throttled: false, lastContinueAt: Date.now(), note });
      await settleClaim(key, 'done', note, true);
    } else if (res.reason === 'running') {
      undoAttempt();
      setStatus(key, { phase: 'continued', awaitingQuota: false, throttled: false, note: '会话已经在运行，不用继续' });
      await settleClaim(key, 'done', '会话已经在运行');
    } else if (res.reason === 'draft') {
      undoAttempt();
      setStatus(key, { note: '想自动重试，但输入框里有还没发出去的内容；发出去后自动继续' });
    } else if (res.reason === 'lost') {
      undoAttempt();
      setStatus(key, { phase: 'gave-up', awaitingQuota: false, throttled: false, note: '由别的窗口继续' });
    } else {
      undoAttempt();
      const now = busyOf.get(id);
      if (now) {
        busyOf.set(id, { ...now, nextAt: Date.now() + retryMs });
        saveBusy();
      }
      setStatus(key, { note: `自动重试没有发出去（${res.reason}），过一会儿再试` });
    }
    return res.sent;
  } finally {
    const now = states.get(key);
    if (now) now.resuming = false;
  }
}

// 一个会话按顺序试的候选模型：会话自己选的优先，没选过就用全局默认的
const candidatesOf = (pol) => (pol?.candidates?.length ? pol.candidates : failoverCfg().candidates) || [];
const refOf = (cand) => String((typeof cand === 'string' ? cand : cand?.model) || '').trim();

// 一个候选现在能不能用：不是会话当前的模型；它所在的订阅还有余量。查不到它属于哪家订阅的当作能用。
// 候选写成「提供方编号/模型名」（浮层里选出来的就是这样）或只写模型名都行。
// 账号套餐上的模型看套餐自己的额度；其余按订阅汇总里对应渠道的「当前窗口」余量看。
// key 是会话编号：换过去之后刚被额度拒绝过的模型，会话正常运行之前不再换回它（见 noteRejected）
async function candidateUsable(cand, info, summary, key = '') {
  const ref = refOf(cand);
  if (!ref) return false;
  const parsed = modelInfoOfRef(ref);
  const same = parsed.modelId.toLowerCase() === String(info.model || '').toLowerCase()
    && (!parsed.providerId || !info.providerId || parsed.providerId === info.providerId);
  if (same) return false;
  if (key && wasRejected(key, parsed)) return false;
  const plan = nativePlanOfRef(ref);
  if (plan) {
    const src = await nativePlanSource(plan, { ttlMs: 50 * 1000 }).catch(() => null);
    return quotaState(src) !== 'none';
  }
  const sourceId = (typeof cand === 'object' && cand?.source) || await resolveSourceIdForModel(parsed.label, sourcesCfg).catch(() => '');
  if (!sourceId) return true;
  const candSrc = (summary?.sources || []).find((s) => s.id === sourceId || s.name === sourceId);
  return quotaState(candSrc) !== 'none'; // 候选那家订阅也没余量，现在用不了
}

// 候选列表里从上往下第一个现在能用的候选
async function firstUsableCandidate(list, key, info) {
  for (const cand of list) {
    if (await candidateUsable(cand, info, getLastQuotaSummary(), key)) return cand;
  }
  return null;
}

// 这个会话能选的模型，和应用模型菜单里的是同一份。读一次记 10 分钟
const candidateOptionsCache = new Map(); // sessionKey → { at, list }
async function candidateOptions(key) {
  const svc = taskService();
  if (!svc) return candidateOptionsCache.get(key)?.list || null;
  if (!rows.get(key)?.workspacePath) await scanSessions(); // 刚打开智能继续的会话还没看过一遍：先看一遍，索引记录才在
  const row = rows.get(key);
  if (!row?.workspacePath) return candidateOptionsCache.get(key)?.list || null;
  const hit = candidateOptionsCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
  const list = await (async () => {
    if (!loadedSessions.has(key) && !displayedHere(key)) await loadSession(svc, key, row);
    const options = await svc.getTaskConfigOptions(targetOf(key, row));
    const all = (Array.isArray(options) ? options : []).find((o) => o?.id === 'model')?.options;
    return Array.isArray(all) ? all.filter((o) => o?.value) : [];
  })().catch((err) => {
    console.warn('[zcper] 读不到这个会话能选的模型:', err?.message || err);
    return null;
  });
  if (!list) return hit?.list || null;
  candidateOptionsCache.set(key, { at: Date.now(), list });
  return list;
}

// ---------------------------------------------------------------------------
// 账号套餐的重置额度是隔一段时间才下发的（闲时使用超过一定比例后陆续批下来，不是马上发）。
// 官方客户端的做法是定期刷状态、按节奏向服务端申请机会。这里照做：页面可见时每分钟把启用了策略的
// 账号套餐刷新一遍并申请一次（申请自己带节流，见 plan-native.js）。
// 刷新完再看一眼等额度的会话：额度回来了、或者有别的额度来源可用了，就接着续
// ---------------------------------------------------------------------------

async function refreshNativePlans() {
  if (document.visibilityState === 'hidden') return;
  const refreshed = new Set(); // 这一轮刷新过的账号套餐
  for (const key of enabledKeys()) {
    const plans = [];
    const cur = infoOfSession(key).plan;
    if (cur) plans.push(cur);
    const pol = cfg.sessionPolicies?.[key];
    // 勾了换模型的，候选在账号套餐上的，它的额度也要是新的
    if (pol?.enabled && pol.switchModel === true) {
      for (const cand of candidatesOf(pol)) {
        const p = nativePlanOfRef(refOf(cand));
        if (p) plans.push(p);
      }
    }
    for (const plan of plans) {
      if (refreshed.has(plan.providerId)) continue;
      refreshed.add(plan.providerId);
      await nativePlanRefresh(plan).catch(() => null);
    }
  }
  if (!refreshed.size) return;
  for (const key of enabledKeys()) {
    if (!states.get(key)?.awaitingQuota) continue;
    if (states.get(key).throttled) await tickBusy(key);
    else await tickWaiting(key);
  }
}

// ---------------------------------------------------------------------------
// 什么时候接续：隔一会儿把启用了策略的会话看一遍
// ---------------------------------------------------------------------------

// 应用记下的出错原因里，这些算是额度的事：归类为限流（rate_limited）、服务端以 429 拒绝，
// 或者错误信息里直接写着额度、使用上限。网络超时、内容被拦截、运行时故障不是额度的事，不接续
function stoppedByQuota(row) {
  if (row?.status !== 'error' || !row?.lastError) return false;
  const e = row.lastError;
  if (e.reason === 'rate_limited' || Number(e.statusCode) === 429) return true;
  return /使用上限|额度|quota|rate.?limit|usage limit/i.test(`${e.code || ''} ${e.message || ''}`);
}

// 一趟出错的标识：出错详情里带着那次请求的编号，每趟都不一样。没有请求编号的（运行时故障等）
// 退回用索引的更新时间，再加出错信息
function errorEventOf(row) {
  const req = /request=([^\s]+)/.exec(String(row?.lastError?.detail || ''));
  return req ? req[1] : `${row?.updatedAt}|${row?.lastError?.message || ''}`;
}

const firstSeen = new Map(); // 会话编号 + 出错标识 → 这个窗口第一次看到它的时刻

function gracePassed(key, event) {
  const id = `${key}|${event}`;
  if (!firstSeen.has(id)) firstSeen.set(id, Date.now());
  if (firstSeen.size > 300) firstSeen.clear();
  return Date.now() - firstSeen.get(id) >= foreignGraceMs;
}

let scanInflight = false;
let readFails = 0; // 调试用：有多少轮查看因为读不到会话索引而整个跳过

async function scanSessions() {
  if (scanInflight) return;
  scanInflight = true;
  try {
    await scanOnce();
  } catch (err) {
    console.warn('[zcper] 查看会话出错:', err?.message || err);
  } finally {
    scanInflight = false;
  }
}

// 看一遍启用了策略的会话：
// - 在等的会话：登记还在手里就续期，再判断一遍条件，有一条成立就接着续（「请求过多」的到时间就重试）；
//   会话已经被别人继续过了就不再等
// - 正在运行的会话：不碰
// - 因额度用完停下的会话（见 stoppedByQuota）：这一趟出错还没处理过就登记、走接续链。
//   不在这个窗口里显示的会话先让显示它的窗口处理，过一会儿没有窗口处理再接手。
//   只有这个窗口看着它停下的才这样（第一次看到这个会话时它已经停下的，见 takeOverIfSeen）
async function scanOnce() {
  if (!taskService()) return; // 应用还没就绪，下一轮再看
  await loadProviders().then(refreshProviderNames).catch(() => {});
  const keys = enabledKeys();
  const known = new Set(keys);
  for (const [key, st] of states) {
    // 策略关掉了的会话不再等额度
    if (known.has(key) || !(st.awaitingQuota || st.resuming)) continue;
    clearTimers(key);
    handled.delete(key);
    setStatus(key, { phase: 'idle', awaitingQuota: false, note: '这个会话的智能继续已经关闭' });
  }
  if (!keys.length) return;
  let tasks;
  try {
    tasks = (await rpc(`/zcode/task-states?ids=${encodeURIComponent(keys.join(','))}`))?.tasks || {};
  } catch (err) {
    // 读不到索引不等于这些会话都没有了：这一轮整个跳过，什么都不改，下一轮再读
    readFails += 1;
    console.warn('[zcper] 读不到应用的会话索引，这一轮不看会话:', err?.message || err);
    return;
  }
  const activeCache = new Map();
  const runningOf = (row) => {
    const k = wsKeyOf(row);
    if (!activeCache.has(k)) activeCache.set(k, runningIds(row));
    return activeCache.get(k);
  };
  for (const key of keys) {
    const row = tasks[key] || null;
    if (row) rows.set(key, row);
    else {
      rows.delete(key);
      baseline.delete(key);
    }
    // 第一次看到这个会话：记下它此刻停在哪一趟出错上。之后只有新出现的一趟出错，才是这个窗口看着它停下的
    if (row && !baseline.has(key)) baseline.set(key, stoppedByQuota(row) ? errorEventOf(row) : null);
    const st = states.get(key);
    if (st?.awaitingQuota) {
      const busy = row ? (await runningOf(row))?.has(key) : true;
      if (!row || busy || !stoppedByQuota(row)) {
        // 等的这段时间里会话已经被继续过了（使用者自己点的，或者别的窗口），不用再等
        clearTimers(key);
        setStatus(key, { phase: 'continued', awaitingQuota: false, throttled: false, rejects: 0, retryAt: 0, resetTriedAt: 0, note: '会话已经继续过了' });
        await settleClaim(key, 'done', '会话已经在运行');
        handled.delete(key);
        continue;
      }
      if (!(await keepClaim(key))) {
        // 登记被别的窗口接走了：接下去由它管
        if (states.get(key)?.awaitingQuota) {
          clearTimers(key);
          setStatus(key, { phase: 'gave-up', awaitingQuota: false, throttled: false, note: '由别的窗口继续' });
        }
        continue;
      }
      // 「请求过多」：到了重试的时刻就重试（见 tickBusy）；其余的再判断一遍条件（见 tickWaiting）
      if (st.throttled) await tickBusy(key);
      else await tickWaiting(key);
      continue;
    }
    if (chainedSessions.has(key) || !row) continue;
    if (row.archived || (row.hostId && row.hostId !== 'local')) continue; // 归档的、远程主机上的会话不碰
    const running = Boolean((await runningOf(row))?.has(key));
    noteRunning(key, running, row); // 记下运行情况；它所在的订阅不再限制请求时，清掉退避记录
    // 之前写过「没有自动接续」的会话后来自己动了（使用者手动续了）：把那句说明去掉
    if (st?.preexisting && (running || !stoppedByQuota(row))) setStatus(key, { phase: 'idle', note: '', preexisting: false });
    if (running) {
      // 会话正常运行着：之前被拒的记录都作废。在运行的不碰，等它真停了，下一次查看到这趟出错再处理
      rejectedModels.delete(key);
      if (st?.rejects || st?.retryAt || st?.resetTriedAt) setStatus(key, { rejects: 0, retryAt: 0, resetTriedAt: 0 });
      continue;
    }
    if (!stoppedByQuota(row)) continue;
    const event = errorEventOf(row);
    const h = handled.get(key);
    if (h?.event === event && (h.state === 'done' || Date.now() < (h.retryAt || 0))) continue;
    if (!displayedHere(key) && !gracePassed(key, event)) continue;
    if (baseline.get(key) === event) {
      await takeOverIfSeen(key, event); // 这个窗口没看着它停下
      continue;
    }
    if (await claimFor(key, event, { fresh: true })) enqueueChain(key, { event });
  }
}

// ---------------------------------------------------------------------------
// 启动与 UI
// ---------------------------------------------------------------------------

export function startSessionFailover() {
  void getConfig().then((c) => {
    if (c?.features?.sessionFailover === false) watchFeatureSwitch(); // 总闸关着：之后在设置里打开了，要马上启动
    else bootSessionFailover();
  }).catch(() => bootSessionFailover());
}

// 页面加载时总闸是关着的：等着它被打开。打开了就启动，不用刷新页面
function watchFeatureSwitch() {
  const off = onConfigChanged(() => {
    void getConfig(true).then((c) => {
      if (c?.features?.sessionFailover === false) return;
      off();
      bootSessionFailover();
    }).catch(() => { /* 这次没读到配置，下次改动再看 */ });
  });
}

function bootSessionFailover() {
  loadBusy(); // 「请求过多」的退避记录：页面刷新、应用重开之后接着用
  // 配置与数据的到达顺序不定，各自就位后都补看一次
  const load = (force) => getConfig(force)
    .then((value) => {
      applyConfig(value);
      setFeatureOn(value?.features?.sessionFailover !== false);
      void refreshExpiring(); // 提醒提前的天数可能改了
      if (smartPopEl) renderSmartPopover(); // 浮层开着时勾选项或别的会话可能变了
    })
    .then(() => scanSessions())
    .catch((err) => console.warn('[zcper] 额度策略读配置失败:', err?.message));
  void load(false);
  onConfigChanged(() => { void load(true); });
  subscribeQuotaData(() => {
    void scanSessions();
    refreshOpenSmartTip();
    void refreshExpiring(); // 额度数据每分钟到一次，顺带看一遍有没有快到期的重置
  });
  setInterval(() => { void scanSessions(); }, SCAN_MS);
  setInterval(() => { void refreshNativePlans(); }, 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void scanSessions(); });
  window.addEventListener('zcper:quota-refresh', () => { forgetNativePlanSource(); void scanSessions(); }); // 手动刷新时账号套餐的缓存也作废
  // 数据还没来时先拉一次（完成后会通知订阅者触发检查）
  void loadSummary(false).catch((err) => console.warn('[zcper] 额度策略拉数据失败:', err?.message));
  window.addEventListener('zcper:failover-status', renderSmartButton);
  installSmartButton();
  window.__zcperFailover = {
    status: () => Object.fromEntries(states),
    policyFor,
    refresh: () => refreshNativePlans(), // 手动触发一次账号套餐的刷新（后台每分钟也会跑）
    // 调试用：忘掉「今天已经提醒过」的记录，下次看到快到期的重置会再提醒
    forgetReminders: () => {
      reminded.clear();
      try {
        sessionStorage.removeItem(REMIND_KEY);
      } catch {
        // 会话存储用不了
      }
    },
    // 每个输入区对应的会话、当前模型，以及现在能不能发消息（running 回合进行中 / idle 可以发 / unknown 两个按钮都没显示）
    composers: () => composers().map((c) => ({ sessionId: c.sessionId, model: c.info.model, state: composerState(c.trigger) })),
    // 到期提醒：每个输入区当前订阅里快到期的重置（没有的是空字符串）
    expiring: () => Object.fromEntries(composers().map((c) => [c.sessionId, expiring.get(c.sessionId) ? expiryLine(expiring.get(c.sessionId)) : ''])),
    // 悬停说明里的依据：某个会话当前是哪家订阅、额度多少、真要重置会用哪一张
    describe: async (sessionKey) => {
      const info = infoOfSession(sessionKey);
      if (!info || (!rows.has(sessionKey) && !displayedHere(sessionKey))) return null;
      const src = await sourceForInfo(info, getLastQuotaSummary(), { ttlMs: 15000 }).catch(() => null);
      return {
        model: info.model,
        subscription: src ? (src.name || src.id) : '',
        planName: src?.planName || '',
        quota: (src?.lines || []).map((l) => `${l.name} 余 ${l.percent}%`),
        reset: src ? resetPlanText(src) : '没有匹配到订阅数据源',
        expiring: src ? expiryLineOrBlank(src) : '',
        policy: policyText(smartStateOf(sessionKey)),
      };
    },
    scan: () => scanSessions(), // 调试用：现在就把各个会话看一遍（平时每隔 SCAN_MS 看一次）
    // 调试用：各个订阅「请求过多」的退避记录（被拒了几轮、最早重试时刻），见 waitOutBusy
    busy: () => Object.fromEntries(busyOf),
    // 调试用：清掉「请求过多」的退避记录
    forgetBusy: () => {
      busyOf.clear();
      saveBusy();
    },
    // 调试用：各个会话在索引里的状态、这个窗口对它们最近一趟出错的办理记录、第一次看到它们时停在哪一趟出错上
    sessions: () => ({ rows: Object.fromEntries(rows), handled: Object.fromEntries(handled), baseline: Object.fromEntries(baseline), readFails }),
    // 调试用：调整等待时长（回归里把「先让显示它的窗口处理」的那段时间缩短）
    tune: (patch = {}) => {
      if (Number.isFinite(patch.foreignGraceMs)) foreignGraceMs = patch.foreignGraceMs;
      if (Number.isFinite(patch.retryMs)) retryMs = patch.retryMs;
      if (Number.isFinite(patch.busyFirstMs)) busyFirstMs = patch.busyFirstMs;
      if (Number.isFinite(patch.busyMaxMs)) busyMaxMs = patch.busyMaxMs;
      if (Number.isFinite(patch.busyHoldMs)) busyHoldMs = patch.busyHoldMs;
      if (Number.isFinite(patch.healthyMs)) healthyMs = patch.healthyMs;
      if (Number.isFinite(patch.busyStaleMs)) busyStaleMs = patch.busyStaleMs;
    },
  };
}

// ---------------------------------------------------------------------------
// 「智能继续」按钮与策略快速勾选浮层
// ---------------------------------------------------------------------------

const SMART_STYLE_ID = '__zcper_smart_style__';
const SMART_MARK = 'data-zcper-smart';

const SMART_CSS = `
.zcper-smart-btn {
  appearance: none; cursor: pointer; position: relative; margin-left: 6px;
  display: inline-flex; align-items: center; gap: 5px;
  padding: 2px 10px; border-radius: 999px; font-size: 11px; line-height: 17px;
  color: var(--color-text-secondary, #9aa0aa);
  background: var(--color-background-secondary, rgba(128,128,128,0.12));
  border: 1px solid var(--color-border, rgba(128,128,128,0.22));
}
.zcper-smart-btn:hover { background: var(--color-hover, rgba(128,128,128,0.2)); }
.zcper-smart-btn .zcper-smart-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--color-text-secondary, #9aa0aa); }
.zcper-smart-btn.on .zcper-smart-dot { background: var(--color-success, #34a853); }
.zcper-smart-btn.on { color: var(--color-text-primary, inherit); }
/* 执行中的按钮是主色底：配什么字色由应用给（深色主题下主色是白色，配黑字） */
.zcper-smart-btn.active { color: var(--color-primary-foreground, #fff); background: var(--color-primary, #4f7cff); border-color: var(--color-primary, #4f7cff); }
/* 到期提醒：按钮右上角一个琥珀色小圆点。左边的原点仍表示策略开没开 */
.zcper-smart-btn .zcper-smart-alert {
  position: absolute; top: -3px; right: -3px; width: 8px; height: 8px; border-radius: 50%;
  background: var(--color-warning, #d97706);
  box-shadow: 0 0 0 2px var(--color-background-primary, #1e2026);
  pointer-events: none;
}
.zcper-smart-pop {
  box-sizing: border-box; position: fixed; z-index: 2147482500; width: 344px; max-width: calc(100vw - 16px);
  max-height: calc(100vh - 16px); overflow-y: auto; /* 打开后按按钮周围的空位另设高度上限，见 placeNearAnchor */
  display: flex; flex-direction: column;
  padding: 12px; border-radius: 10px; font-size: 12px; line-height: 1.5;
  color: var(--color-text-primary, #e6e6e6);
  background: var(--color-menu, #23252b);
  border: 1px solid var(--color-border, rgba(128,128,128,0.3));
  box-shadow: 0 8px 28px rgba(0,0,0,0.35);
}
/* 高度不够时只压缩「添加」面板里的候选列表，其余几块不伸缩；列表压到 96 像素（约三行）还不够，才在整个浮层里滚动 */
.zcper-smart-pop > * { flex: none; }
.zcper-smart-pop > .cands { flex: 0 1 auto; }
.zcper-smart-pop .t { font-weight: 600; margin-bottom: 8px; }
.zcper-smart-pop label {
  display: flex; align-items: flex-start; gap: 8px; padding: 5px 0; cursor: pointer;
}
/* 勾选框的颜色跟着应用的主色走（深色主题下主色是白色），不用浏览器默认的蓝色 */
.zcper-smart-pop label input { margin-top: 2px; accent-color: var(--color-primary, #4f7cff); }
/* 总开关那一行字重一些；总开关关着时下面两个选项变淡、点不了 */
.zcper-smart-pop label.main { font-weight: 600; }
.zcper-smart-pop label.off { opacity: 0.5; cursor: default; }
.zcper-smart-pop .desc { color: var(--color-text-secondary, #9aa0aa); font-size: 11px; }
.zcper-smart-pop .st {
  margin-top: 8px; padding-top: 8px;
  border-top: 1px solid var(--color-border, rgba(128,128,128,0.2));
  color: var(--color-text-secondary, #9aa0aa);
}
.zcper-smart-pop .off-hint { color: var(--color-text-secondary, #9aa0aa); margin-top: 6px; }
/* 候选模型列表：勾选「切换候选模型」后出现在它下面，按会话保存，按顺序试 */
.zcper-smart-pop .cands { margin: 2px 0 4px 21px; display: flex; flex-direction: column; gap: 3px; min-height: 0; }
.zcper-smart-pop .cands .empty { color: var(--color-text-secondary, #9aa0aa); font-size: 11px; }
.zcper-smart-pop .cands .hint { color: var(--color-text-secondary, #9aa0aa); font-size: 11px; }
.zcper-smart-pop .cand { display: flex; align-items: center; gap: 2px; font-size: 11px; line-height: 18px; }
.zcper-smart-pop .cand .n { flex: none; width: 14px; text-align: right; color: var(--color-text-secondary, #9aa0aa); }
.zcper-smart-pop .cand .m { flex: 1; min-width: 0; margin-left: 5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zcper-smart-pop .cand .m small { color: var(--color-text-secondary, #9aa0aa); }
.zcper-smart-pop .cand button {
  appearance: none; cursor: pointer; flex: none; padding: 0 4px; border: none; border-radius: 4px;
  font-size: 11px; line-height: 18px; color: var(--color-text-secondary, #9aa0aa); background: none;
}
.zcper-smart-pop .cand button:hover { color: var(--color-text-primary, inherit); background: var(--color-hover, rgba(128,128,128,0.2)); }
.zcper-smart-pop .cand button:disabled { opacity: 0.35; cursor: default; background: none; }
.zcper-smart-pop .cand-add {
  appearance: none; cursor: pointer; max-width: 100%; margin-top: 2px; padding: 1px 6px; border-radius: 6px; font-size: 11px; line-height: 18px;
  color: var(--color-text-primary, inherit);
  background: var(--color-background-secondary, rgba(128,128,128,0.12));
  border: 1px solid var(--color-border, rgba(128,128,128,0.22));
}
.zcper-smart-pop .cand-add:hover:not(:disabled) { background: var(--color-hover, rgba(128,128,128,0.2)); }
.zcper-smart-pop .cand-add:disabled { opacity: 0.5; cursor: default; }
/* 「添加候选模型」的面板：搜索框加按提供方分组的列表，最高 240 像素，超出时滚动；浮层高度不够时列表跟着缩短。
   颜色都用浮层自己的这一套（和应用的深色主题一致），不用浏览器自带的下拉框 */
.zcper-smart-pop .cand-pick { margin: 4px 0 2px; display: flex; flex-direction: column; gap: 4px; min-height: 0; }
.zcper-smart-pop .cands > .cand-pick { flex: 0 1 auto; }
.zcper-smart-pop .cand-search {
  box-sizing: border-box; flex: none; width: 100%; padding: 3px 8px; border-radius: 6px; font-size: 11px; line-height: 18px; outline: none;
  color: var(--color-text-primary, #e6e6e6);
  background: var(--color-background-secondary, rgba(128,128,128,0.12));
  border: 1px solid var(--color-border, rgba(128,128,128,0.22));
}
.zcper-smart-pop .cand-search::placeholder { color: var(--color-text-secondary, #9aa0aa); }
.zcper-smart-pop .cand-search:focus { border-color: var(--color-border-hover, rgba(128,128,128,0.4)); }
.zcper-smart-pop .cand-list {
  box-sizing: border-box; flex: 0 1 auto; max-height: 240px; overflow-y: auto; padding: 2px; border-radius: 6px;
  border: 1px solid var(--color-border, rgba(128,128,128,0.2));
}
/* 列表里的选项多到要滚动时，缩短它最少留 96 像素（约三行）；选项少的列表本来就不高，不留 */
.zcper-smart-pop .cand-list.long { min-height: 96px; }
.zcper-smart-pop .cand-group { padding: 4px 6px 2px; font-size: 10px; line-height: 16px; color: var(--color-text-secondary, #9aa0aa); }
.zcper-smart-pop .cand-opt {
  padding: 3px 8px; border-radius: 5px; font-size: 12px; line-height: 18px; cursor: pointer;
  color: var(--color-text-primary, #e6e6e6);
}
.zcper-smart-pop .cand-opt:hover { background: var(--color-hover, rgba(128,128,128,0.2)); }
.zcper-smart-pop .cand-list .empty { padding: 4px 6px; color: var(--color-text-secondary, #9aa0aa); font-size: 11px; }
/* 悬停说明：鼠标停在「智能继续」上时出的一小块，摆出这个输入区的依据 */
.zcper-smart-tip {
  position: fixed; z-index: 2147482500; width: 320px; pointer-events: none;
  padding: 10px 12px; border-radius: 10px; font-size: 12px; line-height: 1.6;
  color: var(--color-text-primary, #e6e6e6);
  background: var(--color-menu, #23252b);
  border: 1px solid var(--color-border, rgba(128,128,128,0.3));
  box-shadow: 0 8px 28px rgba(0,0,0,0.35);
}
.zcper-smart-tip .t { font-weight: 600; margin-bottom: 6px; }
.zcper-smart-tip .row { display: flex; gap: 8px; }
.zcper-smart-tip .k { flex: none; width: 60px; color: var(--color-text-secondary, #9aa0aa); }
.zcper-smart-tip .v { min-width: 0; word-break: break-word; }
.zcper-smart-tip .st { margin-top: 6px; color: var(--color-text-secondary, #9aa0aa); font-size: 11px; }
`;

function ensureSmartStyle() {
  let el = document.getElementById(SMART_STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = SMART_STYLE_ID;
    (document.head || document.documentElement).append(el);
    el.textContent = SMART_CSS;
  }
}

// 界面上的文字只写给使用者看：说现在是什么情况、接下来会怎样，用平常的话。
// 内部怎么做到的（哪个窗口在看、登记、重置记录）、配置键名都不进界面；要核对细节用 window.__zcperFailover
// 浮层最上面是智能继续的开关：开着，会话因为额度用完停下时就等额度恢复、自动继续。下面是两个选项
// （key 对应 sessionPolicies 里的字段），每个选项写两行：做什么、条件，不混在一起。
// 条件里用到设置里的数字时写成函数，画的时候按当前的设置取值，改了设置说明跟着变
const withinMin = () => failoverCfg().waitIfResetWithinMin;
const joinSentences = (parts) => parts.filter(Boolean).join('。');
const SMART_MAIN = {
  label: '开启智能继续',
  desc: '会话因为额度用完停下时，等额度恢复后自动继续，没有时间限制',
};
const SMART_CHECKS = [
  {
    key: 'switchModel',
    label: '切换候选模型',
    what: '换到候选列表里还有额度的模型，然后继续。',
    when: () => `当前订阅没有额度，重置用不上或者没有成功。离自动恢复不到 ${withinMin()} 分钟时不换。`,
  },
  {
    key: 'useReset',
    label: '自动用重置卡',
    what: '用掉一次重置，然后继续。重置卡和账号套餐的重置额度都算。',
    when: () => joinSentences([
      '当前订阅没有额度',
      failoverCfg().resetUseWithinDays > 0 ? `只用 ${failoverCfg().resetUseWithinDays} 天内到期的，到期最早的先用` : '到期最早的先用',
      `离自动恢复不到 ${withinMin()} 分钟时不用`,
      '开着多个窗口时也只用一次',
    ]),
  },
];

// 每个输入区旁边各有一个「智能继续」按钮，按钮上记着它所在会话的标识。侧边对话不在左侧的
// 会话列表里，所以不能拿「左侧选中的会话」当按钮的会话。
let smartPopEl = null;
let smartAnchor = null;
let smartPopKey = ''; // 浮层当前对应的会话
let smartPopObserver = null; // 盯着浮层的大小：内容变高变矮后按新高度再摆一次
let smartOutsideClick = false; // 「点浮层外面就关掉」只装一次

// 浮层、悬停说明和按钮、窗口边缘之间各留 8 像素
const POP_GAP = 8;
// 浮层最高 560 像素，再高的内容先缩短「添加」面板里的候选列表，还不够就在浮层里滚动。
// 不设上限的话，展开列表后浮层有 670 像素左右，占了窗口大半个高度
const POP_MAX_H = 560;

// 把一块固定定位的界面摆在按钮旁边：优先摆在按钮上方，哪边空位大摆哪边（相等时在上方）。
// 高度不超过那一侧的空位，也不超过 maxHeight，所以不会伸出窗口，也不会盖住按钮。
// 只在打开时摆一次不够：之后内容变高（展开列表、候选增减）会往下长，伸出窗口底边，挡住的部分滚也滚不到。
// 所以内容变了、窗口大小变了都要再摆一次
function placeNearAnchor(el, anchor, maxHeight) {
  if (!el || !anchor) return;
  const r = anchor.getBoundingClientRect();
  const above = r.top - POP_GAP * 2;
  const below = window.innerHeight - r.bottom - POP_GAP * 2;
  const up = above >= below;
  el.style.maxHeight = `${Math.max(0, Math.min(maxHeight, up ? above : below))}px`;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const x = Math.max(POP_GAP, Math.min(r.right - w, window.innerWidth - w - POP_GAP));
  const y = up ? r.top - h - POP_GAP : r.bottom + POP_GAP;
  el.style.left = `${x}px`;
  el.style.top = `${Math.max(POP_GAP, Math.min(y, window.innerHeight - h - POP_GAP))}px`;
}

const placeSmartPopover = () => placeNearAnchor(smartPopEl, smartAnchor, POP_MAX_H);

function smartButtons() {
  return [...document.querySelectorAll(`[${SMART_MARK}]`)];
}

function smartStateOf(key) {
  // 读原始条目（不管 enabled）。两个选项默认不勾：打开智能继续只等于「等额度恢复后自动继续」，
  // 用重置、换模型要自己勾
  const raw = cfg.sessionPolicies?.[key] || {};
  return {
    enabled: featureOn && Boolean(raw.enabled),
    switchModel: raw.switchModel === true,
    useReset: raw.useReset === true,
  };
}

function renderSmartButton() {
  for (const btn of smartButtons()) {
    const key = btn.dataset.zcperSession || '';
    const pol = policyFor(key);
    const st = key ? states.get(key) : null;
    btn.classList.toggle('on', Boolean(pol));
    const active = st && ['failed-over', 'waiting-reset', 'continued', 'gave-up'].includes(st.phase);
    btn.classList.toggle('active', Boolean(pol && active));
    // 到期提醒的小圆点：这个输入区的订阅里有快到期的重置才在
    const soon = expiring.get(key);
    btn.classList.toggle('expiring', Boolean(soon));
    const alert = btn.querySelector('.zcper-smart-alert');
    if (soon && !alert) btn.append(h('span', { class: 'zcper-smart-alert' }));
    else if (!soon && alert) alert.remove();
    // 这里不设 title：原生提示会和悬停说明叠在一起
  }
}

// 候选模型的增删、排序都走这里：改的是这个会话自己的候选列表，改一次保存一次
function saveCandidates(key, list) {
  void setSessionPolicy(key, { candidates: list })
    .then(() => getConfig(true))
    .then((value) => {
      cfg = { failover: value?.quota?.failover || {}, sessionPolicies: value?.quota?.sessionPolicies || {} };
      renderSmartPopover();
    })
    .catch((err) => console.warn('[zcper] 候选模型没有保存上:', err?.message || err));
}

// 「切换候选模型」下面的候选列表：这个会话自己的候选（没选过时先显示全局默认的），按顺序试。
// 每行能往上移、往下移、移除；最下面是「添加候选模型」，点开后在浮层里出现一个搜索框和按提供方分组的列表。
// 不用浏览器自带的下拉框：它展开后是系统画的白色列表，字色却跟着页面走，深色主题下看不清，还会盖住浮层
const candAdding = new Set(); // 开着「添加」面板的会话
const candFilter = new Map(); // 会话编号 → 「添加」面板搜索框里的字

function candidatePicker(key) {
  const box = h('div', { class: 'cands' });
  let options = candidateOptionsCache.get(key)?.list || null;
  const paint = () => {
    const own = cfg.sessionPolicies?.[key]?.candidates;
    const list = (Array.isArray(own) ? own : cfg.failover?.candidates || [])
      .map((c) => (typeof c === 'string' ? { model: c } : c))
      .filter((c) => c?.model);
    const current = infoOfSession(key);
    const isCurrent = (o) => o.name === current.model && (!current.providerId || o.modelProviderId === current.providerId);
    box.replaceChildren();
    if (!list.length) box.append(h('div', { class: 'empty', text: '还没有候选模型，从下面添加' }));
    list.forEach((cand, i) => {
      const ref = refOf(cand);
      const opt = options?.find((o) => o.value === ref) || (options?.length ? pickModelOption(options, cand, null) : null);
      const rest = list.map((x) => ({ ...x }));
      const btn = (text, title, disabled, onClick) => h('button', { type: 'button', title, text, disabled: disabled ? 'true' : undefined, onclick: onClick });
      box.append(h('div', { class: 'cand' }, [
        h('span', { class: 'n', text: String(i + 1) }),
        h('span', { class: 'm', text: opt?.name || modelInfoOfRef(ref).model }, opt?.modelProviderName ? h('small', { text: ` ${opt.modelProviderName}` }) : null),
        btn('↑', '往上移，先试它', i === 0, () => { [rest[i - 1], rest[i]] = [rest[i], rest[i - 1]]; saveCandidates(key, rest); }),
        btn('↓', '往下移，后试它', i === list.length - 1, () => { [rest[i + 1], rest[i]] = [rest[i], rest[i + 1]]; saveCandidates(key, rest); }),
        btn('×', '不再把它当候选', false, () => saveCandidates(key, list.filter((_, j) => j !== i))),
      ]));
    });
    box.append(h('div', { class: 'hint', text: '从上往下依次尝试，只对这个会话有效' }));
    // 「添加候选模型」
    const adding = candAdding.has(key);
    const add = h('button', {
      type: 'button',
      class: 'cand-add',
      title: '添加一个候选模型，加在最后',
      text: adding ? '收起添加' : '添加候选模型',
    });
    if (!options) {
      add.textContent = '正在读取模型列表…';
      add.disabled = true;
    } else if (!options.length) {
      add.textContent = '读不到这个会话能选的模型';
      add.disabled = true;
    }
    add.addEventListener('click', () => {
      if (adding) candAdding.delete(key);
      else candAdding.add(key);
      paint();
    });
    box.append(add);
    if (adding && options) box.append(addPanel(key, options, list, isCurrent));
  };
  paint();
  // 模型列表是异步读的：读到后浮层还开着就补画一次
  void candidateOptions(key).then((list) => {
    options = list || [];
    if (box.isConnected) paint();
  });
  return box;
}

// 「添加候选模型」的面板：一个搜索框加按提供方分组的列表，最高 240 像素，超出时滚动。
// 点一项就加到候选的最后；面板留着，方便接着加。已经是候选的和当前模型不列
function addPanel(key, options, list, isCurrent) {
  const panel = h('div', { class: 'cand-pick' });
  const input = h('input', { type: 'text', class: 'cand-search', placeholder: '搜索模型', autocomplete: 'off' });
  const items = h('div', { class: 'cand-list' });
  input.value = candFilter.get(key) || '';
  const taken = new Set(list.map(refOf));
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    items.replaceChildren();
    let group = null;
    let shown = 0;
    for (const o of options) {
      if (taken.has(o.value) || isCurrent(o)) continue;
      if (q && !`${o.name} ${o.modelProviderName || ''}`.toLowerCase().includes(q)) continue;
      shown += 1;
      if (o.modelProviderName !== group) {
        group = o.modelProviderName;
        items.append(h('div', { class: 'cand-group', text: group || '其他' }));
      }
      const row = h('div', { class: 'cand-opt', 'data-value': o.value, text: o.name });
      row.addEventListener('click', () => saveCandidates(key, [...list, { model: o.value }]));
      items.append(row);
    }
    if (!shown) items.append(h('div', { class: 'empty', text: '没有匹配的模型' }));
    // 选项多到要滚动时，浮层高度不够就缩短这个列表，最少留三行；选项少的不用缩
    items.classList.toggle('long', shown >= 4);
  };
  input.addEventListener('input', () => { candFilter.set(key, input.value); draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    candAdding.delete(key);
    renderSmartPopover();
  });
  panel.append(input, items);
  draw();
  requestAnimationFrame(() => {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  return panel;
}

function renderSmartPopover() {
  if (!smartPopEl) return;
  const key = smartPopKey;
  const composer = composers().find((c) => c.sessionId === key);
  if (!key || !composer) {
    smartPopEl.replaceChildren(h('div', { class: 'off-hint', text: '这个输入区没有对应的会话' }));
    placeSmartPopover();
    return;
  }
  const state = smartStateOf(key);
  const save = (patch) => {
    void setSessionPolicy(key, { ...smartStateOf(key), ...patch }).then(() => {
      void getConfig(true).then((value) => {
        cfg = { failover: value?.quota?.failover || {}, sessionPolicies: value?.quota?.sessionPolicies || {} };
        renderSmartPopover();
        renderSmartButton();
      }).catch(() => { /* ignore */ });
    });
  };
  smartPopEl.replaceChildren();
  smartPopEl.append(h('div', { class: 't', text: `智能继续 · ${composer.info.model}` }));
  // 总开关：关掉，这个会话的智能继续什么都不做
  const main = h('input', { type: 'checkbox' });
  main.checked = state.enabled;
  main.addEventListener('change', () => save({ enabled: main.checked }));
  smartPopEl.append(h('label', { class: 'main' }, [
    main,
    h('span', {}, [h('div', { text: SMART_MAIN.label }), h('div', { class: 'desc', text: SMART_MAIN.desc })]),
  ]));
  for (const item of SMART_CHECKS) {
    const cb = h('input', { type: 'checkbox' });
    cb.checked = state[item.key];
    cb.disabled = !state.enabled; // 总开关关着时选项点不了
    cb.addEventListener('change', () => save({ [item.key]: cb.checked }));
    smartPopEl.append(h('label', { class: state.enabled ? '' : 'off' }, [
      cb,
      h('span', {}, [
        h('div', { text: item.label }),
        h('div', { class: 'desc', text: item.what }),
        h('div', { class: 'desc', text: `条件：${item.when()}` }),
      ]),
    ]));
    // 候选列表不能放进 label 里：点里面的按钮会连勾选一起点掉，所以跟在它后面
    if (item.key === 'switchModel' && state.enabled && state.switchModel) smartPopEl.append(candidatePicker(key));
  }
  // 一行状态说明，只写给使用者看：关着时说怎么打开；开着而没有新情况时说它会做什么
  const note = state.enabled
    ? (states.get(key)?.note || '已开启。这个会话因额度用完停下时，会自动继续')
    : '未开启。勾选上面的开关后，这个会话因额度用完停下时会自动继续';
  smartPopEl.append(h('div', { class: 'st', text: note }));
  // 内容换了，高度可能变了，按新高度再摆一次
  placeSmartPopover();
}

function openSmartPopover(anchor, key) {
  ensureSmartStyle();
  closeSmartTip();
  if (smartPopEl && smartAnchor !== anchor) closeSmartPopover(); // 换了按钮：前一个浮层连同它的监听一起收掉
  smartPopKey = key;
  smartAnchor = anchor;
  if (!smartPopEl) {
    smartPopEl = h('div', { class: 'zcper-smart-pop' });
    document.body.append(smartPopEl);
    if (!smartOutsideClick) {
      smartOutsideClick = true;
      document.addEventListener('mousedown', (e) => {
        if (!smartPopEl) return;
        if (!smartPopEl.contains(e.target) && e.target !== smartAnchor && !smartAnchor?.contains(e.target)) closeSmartPopover();
      }, true);
    }
    // 浮层大小一变（展开「添加」面板、候选增减、状态说明换了）就按新高度再摆一次
    smartPopObserver = new ResizeObserver(placeSmartPopover);
    smartPopObserver.observe(smartPopEl);
    window.addEventListener('resize', placeSmartPopover);
  }
  renderSmartPopover();
  // 这里不写 display：浮层是弹性布局，行内写 display: block 会盖掉它，高度不够时候选列表就不跟着缩短
  smartPopEl.style.visibility = 'hidden';
  requestAnimationFrame(() => {
    if (!smartPopEl) return;
    placeSmartPopover();
    smartPopEl.style.visibility = '';
  });
}

function closeSmartPopover() {
  candAdding.delete(smartPopKey); // 「添加」面板开着的话一并收起，下次打开浮层时从头开始
  smartPopObserver?.disconnect();
  smartPopObserver = null;
  window.removeEventListener('resize', placeSmartPopover);
  smartPopEl?.remove();
  smartPopEl = null;
  smartAnchor = null;
  smartPopKey = '';
}

// —— 悬停说明 ——
// 鼠标停在「智能继续」上时，摆出这个输入区的依据：当前是哪家订阅、额度还剩多少、
// 真要重置会用哪一张、策略勾了哪些。方便核对「会不会用错订阅、用错卡」。

let smartTipEl = null;
let smartTipAnchor = null;
let smartTipKey = '';
let smartTipTimer = 0;

function closeSmartTip() {
  clearTimeout(smartTipTimer);
  smartTipEl?.remove();
  smartTipEl = null;
  smartTipAnchor = null;
  smartTipKey = '';
}

const quotaLineText = (l) => `${l.name} 余 ${l.percent}%${l.resetAtMs ? ` · ${fmtExpire(l.resetAtMs)}` : ''}`;

// 「真要重置会用哪一张」：与接续链的判定同一套规则（pickResetCard），这里只是说清楚
function resetPlanText(src) {
  if (src.kind === 'native-plan') {
    const pick = pickResetCard(src, failoverCfg());
    if (!pick.usable) return pick.reason;
    const times = src.resetOpportunities?.[resetKindOf(src)] || [];
    if (!times.length) return '手里暂时没有重置额度，执行时会先向服务端申请一次';
    return `重置额度 ${times.length} 次，先用 ${fmtExpire(times[0])} 到期的那次`;
  }
  const pick = pickResetCard(src, failoverCfg());
  if (!pick.usable) return src.resetCardsError ? pick.reason : `${pick.reason}，有的时候这里会写明先用哪张`;
  return `重置卡 ${src.resetCards.length} 张，先用「${pick.card.name}」（${fmtExpire(pick.card.expireAt)} 到期）；执行时按最新列表重新选`;
}

// 这个订阅里快到期的重置怎么说；没有的是空字符串
function expiryLineOrBlank(src) {
  const soon = expiringReset(src, reminderDaysOf(cfg.failover));
  return soon ? expiryLine(soon) : '';
}

function policyText(state) {
  if (!state.enabled) return '未开启';
  const on = SMART_CHECKS.filter((item) => state[item.key]).map((item) => item.label);
  return on.length ? `等额度恢复后自动继续，另勾了${on.join('、')}` : '等额度恢复后自动继续';
}

function renderSmartTip(composer, src, loading) {
  if (!smartTipEl) return;
  const st = states.get(composer.sessionId);
  const row = (k, v) => h('div', { class: 'row' }, [h('span', { class: 'k', text: k }), h('span', { class: 'v', text: v || '—' })]);
  const loadedAt = src?.loadedAt || getQuotaLoadedAt();
  const age = loadedAt ? Math.max(0, Math.round((Date.now() - loadedAt) / 1000)) : null;
  // 与弹窗一致：本周维度暂不展示
  const lines = (src?.lines || []).filter((l) => !`${l.name}`.includes('本周')).map(quotaLineText).join('；');
  const soon = src ? expiringReset(src, reminderDaysOf(cfg.failover)) : null; // 快到期的重置，单独一行提醒
  // replaceChildren 会把 null 变成文字「null」，空行要先滤掉
  smartTipEl.replaceChildren(...[
    h('div', { class: 't', text: `智能继续 · ${composer.info.model}` }),
    row('当前订阅', src ? (src.name || src.id) : (loading ? '读取中…' : '没有匹配到订阅数据源')),
    src?.planName ? row('套餐', src.planName) : null,
    row('当前额度', lines || (loading ? '读取中…' : '')),
    row('自动重置', src ? resetPlanText(src) : (loading ? '读取中…' : '')),
    soon ? row('即将到期', expiryLine(soon)) : null,
    row('策略', policyText(smartStateOf(composer.sessionId))),
    h('div', { class: 'st', text: [
      st?.note || '',
      age === null ? '' : `数据更新于 ${age} 秒前`,
      '重置卡与重置额度会动态变化，执行时会重新读取',
    ].filter(Boolean).join('；') }),
    ].filter(Boolean));
  // 内容换了高度可能变，按新高度再摆一次（没打开时摆了也不显示）
  placeNearAnchor(smartTipEl, smartTipAnchor, Number.POSITIVE_INFINITY); // 悬停说明不限高，只受空位限制
}

// 说明开着时数据到了（后台刷新、手动刷新），按新数据重画
function refreshOpenSmartTip() {
  if (!smartTipEl || !smartTipKey) return;
  const composer = composers().find((c) => c.sessionId === smartTipKey);
  if (!composer) return closeSmartTip();
  void sourceForInfo(composer.info, getLastQuotaSummary(), { ttlMs: 15000 })
    .then((src) => {
      if (smartTipKey === composer.sessionId && smartTipEl) renderSmartTip(composer, src, false);
    })
    .catch(() => { /* 保持当前内容 */ });
}

async function openSmartTip(anchor, key) {
  const composer = composers().find((c) => c.sessionId === key);
  if (!composer) return;
  ensureSmartStyle();
  if (!smartTipEl) {
    smartTipEl = h('div', { class: 'zcper-smart-tip' });
    smartTipEl.style.visibility = 'hidden'; // 摆好位置之前不显示，免得先在窗口左上角闪一下
    document.body.append(smartTipEl);
  }
  smartTipAnchor = anchor;
  smartTipKey = key;
  renderSmartTip(composer, null, true); // 先出框架，数据回来再填
  // 数据只要 15 秒内取过的；更早的就现取。账号套餐先按节奏申请一次机会（没到时间不发请求），
  // 再读状态，这样刚批下来的机会也能看到
  if (composer.info.plan) await requestNativeOpportunity(composer.info.plan).catch(() => null);
  const src = await sourceForInfo(composer.info, getLastQuotaSummary(), { ttlMs: 15000 }).catch(() => null);
  if (smartTipKey !== key || !smartTipEl) return; // 鼠标已经移开
  renderSmartTip(composer, src, false);
  if (!composer.info.plan && Date.now() - getQuotaLoadedAt() >= 15000) {
    void loadSummary(false).catch(() => { /* 到达后由 refreshOpenSmartTip 重画 */ });
  }
  requestAnimationFrame(() => {
    if (!smartTipEl) return;
    placeNearAnchor(smartTipEl, smartTipAnchor, Number.POSITIVE_INFINITY);
    smartTipEl.style.visibility = '';
  });
}

function ensureSmartButton(c) {
  // 同一个父容器里查重：多次挂载周期可能留下重复按钮，只留一个并固定在触发器右侧
  const trigger = c.trigger;
  const parent = trigger.parentElement;
  const existing = parent ? [...parent.querySelectorAll(`[${SMART_MARK}]`)] : [];
  let btn = existing[0] || null;
  for (const extra of existing.slice(1)) extra.remove();
  if (!btn) {
    btn = h('button', { class: 'zcper-smart-btn', [SMART_MARK]: '1' });
    btn.append(h('span', { class: 'zcper-smart-dot' }), h('span', { text: '智能继续' }));
    btn.addEventListener('click', () => openSmartPopover(btn, btn.dataset.zcperSession || ''));
    // 停留一小会儿再出说明：鼠标只是路过时不闪
    btn.addEventListener('mouseenter', () => {
      clearTimeout(smartTipTimer);
      const key = btn.dataset.zcperSession || '';
      smartTipTimer = setTimeout(() => { void openSmartTip(btn, key); }, 180);
    });
    btn.addEventListener('mouseleave', closeSmartTip);
  }
  btn.dataset.zcperSession = c.sessionId;
  if (btn.previousElementSibling !== trigger) trigger.insertAdjacentElement('afterend', btn);
}

// 看一遍页面上的输入区：补上「智能继续」按钮、摘掉不用的。页面一有变动就会排一次（见 installSmartButton）。
// 接续本身不靠这里（会话的状态隔一会儿看一遍，见 scanOnce），这里只管按钮
function syncComposers() {
  const list = composers();
  const live = new Set(list.map((c) => c.trigger));
  // 触发器已经不在了（输入区隐藏或被卸载）的按钮一并摘掉
  for (const btn of smartButtons()) {
    if (!live.has(btn.previousElementSibling)) btn.remove();
  }
  if (smartAnchor && !smartAnchor.isConnected) closeSmartPopover();
  if (smartTipAnchor && !smartTipAnchor.isConnected) closeSmartTip();
  if (featureOn) for (const c of list) ensureSmartButton(c);
  renderSmartButton();
}

function installSmartButton() {
  ensureSmartStyle();
  const scheduleSync = scheduleOnce(syncComposers, 300); // 模型输出中页面变动不停，重设式等待会一直轮不到执行
  const obs = new MutationObserver(() => {
    if (!(document.querySelector(TRIGGER_SEL) || document.querySelector(`[${SMART_MARK}]`))) return;
    scheduleSync();
  });
  // 输入区被整个挂上或卸载是节点增删；只是显示/隐藏切换则是样式变化，两种都要看到
  obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'hidden'] });
  syncComposers();
}
