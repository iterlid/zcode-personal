// 上下文弹窗增强：原生点击环状上下文图标会弹信息窗，原生套餐内容丰富、第三方模型
// 只有很少的信息。本功能在第三方模型的弹窗末尾追加我们自己的区块：
// 剩余额度、签到、重置卡。区块的排布照官方面板的「剩余额度」那一块：标题行里紧跟重置入口
// 徽标，下面是各条额度，最后是签到行。每一条都跟随「打开这个弹窗的那个环」对应的订阅——
// 主栏与侧边栏辅助对话各有一个环，各自的模型与渠道不同。
// 定位配方（沿用 zcode-pro status-bar 验证过的方法 + zcode-pro 未覆盖的弹窗部分）：
// - 上下文元素：输入框工具栏里 [title]/[aria-label] 形如「上下文已用 X / 总量 Y」的元素
// - 原生弹窗：点击上下文元素后出现的浮层
// 追加而非改写：原生弹窗是 React 管的，只往末尾插自己的区块，被重渲染冲掉就重插。
import { getConfig, h, onConfigChanged, rpc } from '../core.js';
import { getLastQuotaSummary, getQuotaLoadedAt, getQuotaLoadError, loadSummary, resolveSourceIdForModel, subscribeQuotaData } from './widgets/quota.js';
import { checkinButton, expiringReset, reminderDaysOf, resetBadge } from './quota-actions.js';
import { nativePlanOfValue } from './plan-native.js';

const STYLE_ID = '__zcper_ctxpop_style__';
const TRIGGER_SEL = '[data-testid="chat-model-select-trigger"]';

const CTXPOP_CSS = `
.zcper-ctxpop-sec {
  margin: 12px 13px 13px;
  padding-top: 12px;
  border-top: 1px solid var(--color-border, rgba(128,128,128,0.2));
  font-size: 12px; line-height: 19.5px; color: var(--color-text-primary, inherit);
}
.zcper-ctxpop-sec .zcper-ctxpop-head {
  display: flex; align-items: center; justify-content: space-between;
  margin: 0 0 12px;
}
.zcper-ctxpop-sec .zcper-ctxpop-head .zcper-ctxpop-title { display: flex; align-items: center; gap: 4px; min-width: 0; }
.zcper-ctxpop-sec .zcper-ctxpop-head .t { font-size: 14px; line-height: 22.75px; font-weight: 500; }
/* 重置入口徽标：位置、尺寸与配色照官方面板的「获得N次重置额度」徽标 */
.zcper-ctxpop-sec .zcper-ctxpop-badge {
  appearance: none; cursor: pointer; flex: none;
  display: inline-flex; align-items: center; gap: 4px;
  height: 20px; padding: 0 6px; border: 0; border-radius: 999px;
  font-size: 12px; line-height: 20px; font-weight: 500; white-space: nowrap;
  color: var(--color-interaction-confirmation-foreground, rgb(135, 217, 164));
  background: var(--color-interaction-confirmation-surface, rgba(70, 191, 114, 0.16));
}
.zcper-ctxpop-sec .zcper-ctxpop-badge:hover { background: var(--color-interaction-confirmation-surface-hover, rgba(70, 191, 114, 0.26)); }
.zcper-ctxpop-sec .zcper-ctxpop-badge.confirm { color: var(--color-warning-foreground, #fff); background: var(--color-warning, #d97706); }
.zcper-ctxpop-sec .zcper-ctxpop-badge:disabled { opacity: 0.6; cursor: default; }
.zcper-ctxpop-sec .zcper-ctxpop-badge svg { width: 12px; height: 12px; flex: none; }
/* 说明用的灰色徽标（账号没有卡，或卡列表没读回来）：不可点，不用重置的绿色 */
.zcper-ctxpop-sec .zcper-ctxpop-badge.empty,
.zcper-ctxpop-sec .zcper-ctxpop-badge.empty:hover {
  cursor: default;
  color: var(--color-text-secondary, #9aa0aa);
  background: var(--color-background-secondary, rgba(128, 128, 128, 0.14));
}
/* 快到期的重置卡：徽标换成琥珀色，提醒不用会作废。进入确认态后仍是实心琥珀色（下面的 confirm 规则） */
.zcper-ctxpop-sec .zcper-ctxpop-badge.expiring:not(.confirm) {
  color: var(--color-warning, #d97706);
  background: rgba(217, 119, 6, 0.14);
}
.zcper-ctxpop-sec .zcper-ctxpop-badge.expiring:not(.confirm):hover { background: rgba(217, 119, 6, 0.24); }
.zcper-ctxpop-sec .zcper-ctxpop-more {
  appearance: none; border: 0; background: none; cursor: pointer;
  color: var(--color-text-secondary, #9aa0aa); font-size: 12px; padding: 2px 4px;
}
.zcper-ctxpop-sec .zcper-ctxpop-more:hover { color: var(--color-text-primary, inherit); }
.zcper-ctxpop-sec .zcper-ctxpop-item {
  display: flex; align-items: center; gap: 8px; margin: 8px 0 0;
}
.zcper-ctxpop-sec .zcper-ctxpop-item .nm {
  flex: none; max-width: 38%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.zcper-ctxpop-sec .zcper-ctxpop-item .zcper-ctxpop-bar {
  flex: 1; height: 6px; border-radius: 3px; overflow: hidden;
  background: var(--color-background-secondary, rgba(128,128,128,0.16));
}
.zcper-ctxpop-sec .zcper-ctxpop-item .zcper-ctxpop-bar > div { height: 100%; border-radius: 3px; }
.zcper-ctxpop-sec .zcper-ctxpop-item .val {
  flex: none; font-variant-numeric: tabular-nums; color: var(--color-text-secondary, #9aa0aa);
}
.zcper-ctxpop-sec .zcper-ctxpop-checkin {
  margin-top: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
/* 签到行的说明文字与操作结果共用这一个位置：签完后结果文字顶替说明文字，仍在同一行 */
.zcper-ctxpop-sec .zcper-ctxpop-label {
  min-width: 0; text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.zcper-ctxpop-sec .zcper-ctxpop-hint { color: var(--color-text-secondary, #9aa0aa); }
/* 输出速率一行：排法照原生弹窗的「平均缓存命中率」那一行（左边标签、右边数值，数值用等宽字体） */
.zcper-ctxpop-sec .zcper-ctxpop-speed { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0 0 12px; }
.zcper-ctxpop-sec .zcper-ctxpop-speed .zcper-ctxpop-speed-val {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
.zcper-ctxpop-sec .zcper-act-result.ok { color: var(--color-success, #2da44e); }
.zcper-ctxpop-sec .zcper-act-result.err { color: var(--color-destructive, #d93025); }
`;

function ensureCtxPopStyle() {
  let el = document.getElementById(STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    (document.head || document.documentElement).append(el);
    el.textContent = CTXPOP_CSS;
  }
}

// —— 原生弹窗定位 ——

// 真机确认（2026-12-20）：点击环状图标弹出的容器是无 testid 的 Radix wrapper，
// 内容含「上下文容量」。composer-model-panel 是模型选择菜单的 testid，不是弹窗，
// 不能作为目标（否则区块会追加进模型菜单）。
function findNativePopup() {
  const wrappers = document.querySelectorAll('[data-radix-popper-content-wrapper], [role="dialog"]');
  for (const w of wrappers) {
    if (!w.closest('[data-zcper-ctxpop]') && (w.textContent || '').includes('上下文容量')) return w;
  }
  return null;
}

let enabled = true;
// 启用的渠道配置 [{id, name, match}]；当前模型是否命中在点击时实时判断（模型可能切换）
let sourcesCfg = [];
// 当前打开的弹窗属于哪个环（环 + 它所属的模型选择器）。额度、签到、重置卡都必须跟随
// 这个环对应的订阅；数据刷新重画区块时沿用同一个，不重新猜。
let popupPair = null;

// 可见的模型触发器可能不止一个：主栏会话与侧边栏辅助对话各有一个独立的
// 模型选择器，各自的模型/渠道不同，必须逐个匹配而不是只看文档第一个
function visibleTriggers() {
  return [...document.querySelectorAll(TRIGGER_SEL)].filter((t) => t.offsetWidth > 0 || t.offsetHeight > 0);
}

// 单个触发器的渠道匹配：aria-label 有两种形态——第三方带供应商段
// 「MiniMax 2/deepseek-flash 最高」，原生/部分只有「MiniMax-M3.1-Flash 最高」。
// 两层判定：缓存里的权威解析（模型名 → v2 provider baseURL → baseUrlMatch）优先，
// 文本互相包含同步兜底（解析未热时不空转）
const labelResCache = new Map(); // label → sourceId（'' 表示已判定不命中）

function refreshLabelResolutions() {
  for (const t of visibleTriggers()) {
    const label = (t.getAttribute('aria-label') || '').trim();
    if (!label || labelResCache.has(label)) continue;
    labelResCache.set(label, ''); // 先占位防止并发重复解析
    void resolveSourceIdForModel(label, sourcesCfg)
      .then((id) => labelResCache.set(label, id || ''))
      .catch(() => labelResCache.delete(label));
  }
}

function matchTrigger(trigger) {
  const label = (trigger?.getAttribute('aria-label') || '').trim();
  if (!label) return null;
  const cached = labelResCache.get(label);
  if (cached !== undefined) {
    const hit = sourcesCfg.find((s) => s.id === cached || s.name === cached);
    return hit ? { trigger, source: hit, label } : null;
  }
  let probe = label;
  const i = label.indexOf('/');
  if (i > 0) probe = label.slice(0, i).trim();
  const p = probe.toLowerCase();
  const whole = label.toLowerCase();
  const hit = sourcesCfg.find((s) => {
    const m = s.match.toLowerCase();
    return m && (p.includes(m) || m.includes(p) || whole.includes(m));
  });
  if (hit) labelResCache.set(label, hit.id);
  return hit ? { trigger, source: hit, label } : null;
}

// 当前弹窗对应订阅在额度汇总里的条目；弹窗来源不明（找不到打开它的环）时返回 null
function sourceOfPopup() {
  if (!popupPair) return null;
  const mt = matchTrigger(popupPair.trigger);
  if (!mt) return { unmatched: true };
  const summary = getLastQuotaSummary();
  if (!summary) return { loading: true };
  const src = (summary.sources || []).find((s) => s.id === mt.source.id || s.name === mt.source.id) || null;
  return src ? { src } : { unmatched: true };
}

// 到期时间格式：今天显示 HH:MM，其他日期显示 M月D日（贴近原生「93% · 16:00」「99% · 1月16日」）
function fmtReset(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

// 彩色进度条轮换（贴近原生蓝/紫/橙的三色节奏）
const BAR_COLORS = ['#3b82f6', '#8b5cf6', '#f59e0b'];

function quotaItem(line, index) {
  const remain = line.percent;
  // 单行排版：名称 + 色条 + 余量与重置时间（对齐原生紧凑范式）
  const reset = fmtReset(line.resetAtMs);
  const color = BAR_COLORS[index % BAR_COLORS.length];
  const val = reset ? `余 ${remain ?? '--'}% · ${reset}` : `余 ${remain ?? '--'}%`;
  return h('div', { class: 'zcper-ctxpop-item' }, [
    h('span', { class: 'nm', text: line.name, title: line.name }),
    h('div', { class: 'zcper-ctxpop-bar' }, [
      h('div', { style: `width:${remain ?? 0}%;background:${color}` }),
    ]),
    h('span', { class: 'val', text: val }),
  ]);
}

// 操作结果（签到、用卡）：操作刚完成后的几秒内保留结果文案。这期间额度数据会刷新并重画区块，
// 不保留就一闪而过；重置成功后卡片用掉、徽标会消失，结果更要单独留一行。
let lastActionResult = null; // { kind: 'checkin' | 'reset', text, ok, at }
const RESULT_KEEP_MS = 6000;

function freshResult(kind) {
  return lastActionResult && lastActionResult.kind === kind && Date.now() - lastActionResult.at < RESULT_KEEP_MS
    ? lastActionResult
    : null;
}

function applyResult(note, r) {
  note.textContent = r.text;
  note.className = `zcper-ctxpop-hint zcper-act-result ${r.ok ? 'ok' : 'err'}`;
}

function resultRow(r) {
  const note = h('span', { class: 'zcper-ctxpop-hint' });
  applyResult(note, r);
  return h('div', { class: 'zcper-ctxpop-checkin' }, [note]);
}

// 操作行（签到）：一行，左边说明文字，右边按钮（没有可做的操作时就没有按钮）。
// 操作完成后结果文字顶替说明文字，仍在同一行。
function actionRow(kind, labelText, makeButton) {
  const label = h('span', { class: 'zcper-ctxpop-hint zcper-ctxpop-label' });
  const fresh = freshResult(kind);
  if (fresh) applyResult(label, fresh);
  else label.textContent = labelText;
  const row = h('div', { class: 'zcper-ctxpop-checkin' }, [label]);
  const btn = makeButton ? makeButton((r) => {
    lastActionResult = { kind, text: r.text, ok: r.ok, at: Date.now() };
    applyResult(label, r);
  }) : null;
  if (btn) row.append(btn);
  return row;
}

// 签到行：可领时给「签到」按钮；状态取不到时也给（签到脚本自己会查状态，当天已签不会重复领）
function checkinRow(src) {
  const ci = src.checkin;
  const isMiniMax = src.kind === 'minimax';
  if (!isMiniMax && !ci) return null;
  const canAct = isMiniMax && (!ci || ci.todayClaimable);
  const label = ci
    ? `签到 ${ci.claimedDays} 天 · ${ci.todayClaimed ? '今日已领' : ci.todayClaimable ? '今日可领' : '今日不可领'}`
    : '签到';
  return actionRow('checkin', label, canAct ? (onResult) => checkinButton(onResult) : null);
}

// 重置入口：标题行里紧跟「剩余额度」的徽标（官方面板在这里放「获得N次重置额度」）。
// 官方客户端只在额度用尽时才出重置入口；这里只要还有卡就给出（卡片有有效期，由用户决定何时用）。
// 账号下没有卡、或者卡列表没读回来时，标题行留一个灰色的说明徽标：要让人分得清「账号现在没有卡」
// 和「重置功能没出来」，读取失败的原因放在悬停提示里。
function resetBadgeOf(src) {
  if (src.kind !== 'minimax') return null;
  const cards = Array.isArray(src.resetCards) ? src.resetCards : [];
  if (!cards.length) {
    const err = src.resetCardsError;
    return h('span', {
      class: 'zcper-ctxpop-badge empty',
      text: err ? '重置卡读取失败' : '暂无重置卡',
      title: err
        ? `重置卡列表没有读回来：${err}。额度下次刷新时会重新读取。`
        : '这个账号现在没有可用的重置卡。有卡时这里会出现重置入口，点一次进入确认，再点一次用掉一张。',
    });
  }
  // 最早到期的那张已经进入提醒期（见 expiringReset）：徽标换成琥珀色，文字带上还剩几天
  return resetBadge(cards[0], cards.length, (r) => {
    lastActionResult = { kind: 'reset', text: r.text, ok: r.ok, at: Date.now() };
    refreshOpenPopup();
  }, { expiring: Boolean(expiringReset(src, reminderDaysOf(cfgAll?.quota?.failover))) });
}

// —— 输出速率（tokens/s）——
// 数据来自后台读 ZCode 自己记的请求用量：最近几次请求合计，比只看最近一次稳（取哪几次在后台的 sessionRate 里）。
// 弹窗开着时每 2 秒刷新一次；只改这一行的文字，不重画整个区块（重画会让重置徽标的确认态复原）。
let speedEnabled = true;
let cfgAll = null; // 最近一次读到的完整配置
// 会话编号 → { state: loading | ok | none | error, tps, requests, outputTokens, genMs, skipped, stale, reason, error }
const speedCache = new Map();
let speedTimer = 0;
let speedSession = '';
let speedInflight = null;

// 打开弹窗的那个环属于哪个会话：输入区所在的面板上标着会话编号
function sessionIdOfPair(pair) {
  return (pair?.trigger?.closest('[data-session-id]')?.getAttribute('data-session-id') || '').trim();
}

// 原生模型（智谱、Z.ai 账号套餐）：弹窗里不加额度区块，它自己有
function isNativeModel(trigger) {
  return Boolean(nativePlanOfValue(trigger?.getAttribute('data-model-current-value')));
}

function loadSpeed(sessionId) {
  if (speedInflight) return speedInflight;
  if (!speedCache.has(sessionId)) speedCache.set(sessionId, { state: 'loading' });
  speedInflight = rpc(`/zcode/session-rate?session=${encodeURIComponent(sessionId)}`)
    .then((res) => {
      // 回复里没有 tps 这一项：后台服务还是改格式之前的程序（改了后台代码后只重新加载了界面）。
      // 这是读不回来，不能落到「会话还没有结束过一次请求」那句话上
      if (!res || typeof res !== 'object' || !('tps' in res)) {
        speedCache.set(sessionId, { state: 'error', error: '后台服务用的还是更新前的程序，重新运行启动器（./bin/zcode-personal --restart）后恢复' });
        return;
      }
      speedCache.set(sessionId, res.tps
        ? { state: 'ok', tps: res.tps, requests: res.requests, outputTokens: res.outputTokens, genMs: res.genMs, skipped: res.skipped || 0, stale: Boolean(res.stale) }
        // 用量库读不出来不等于会话没有完成的请求，照实说是读不出来
        : res.reason === 'unreadable'
          ? { state: 'error', error: `ZCode 的用量记录读不出来${res.error ? `：${res.error}` : ''}` }
          : { state: 'none', reason: res.reason });
    })
    .catch((err) => {
      speedCache.set(sessionId, { state: 'error', error: err?.message || String(err) });
    })
    .finally(() => {
      speedInflight = null;
    });
  return speedInflight;
}

function speedText(entry) {
  if (!entry || entry.state === 'loading') return '…';
  if (entry.state === 'ok') return `${entry.tps.toFixed(1)} tokens/s`;
  return entry.state === 'error' ? '读取失败' : '—';
}

function speedTip(entry) {
  if (!entry || entry.state === 'loading') return '正在读取输出速率…';
  if (entry.state === 'error') return `输出速率没有读回来：${entry.error}。弹窗开着时会自动重试`;
  if (entry.state === 'none') {
    return entry.reason === 'unmeasurable'
      ? '这个会话的请求都是只有工具调用、没有文字的短请求，测不出输出速率'
      : '这个会话还没有结束过一次请求，结束一次后这里就显示速度';
  }
  const tps = `${entry.tps.toFixed(1)} tokens/s`;
  const detail = `输出 ${entry.outputTokens} tokens，净生成 ${(entry.genMs / 1000).toFixed(1)} 秒`;
  const main = entry.stale
    ? `最近 10 分钟内完成的请求都测不出速度，这里显示的是更早一次请求的数值：${detail}，${tps}`
    : entry.requests > 1
      ? `最近 ${entry.requests} 次请求合计${detail}，平均 ${tps}`
      : `最近 1 次请求${detail}，即 ${tps}`;
  const skipped = entry.skipped ? `；另有 ${entry.skipped} 次请求测不出速度，没有计入` : '';
  return `${main}${skipped}。算法与应用开发者工具里的 TPS 是同一种：输出 token 数 ÷（请求总耗时 − 等第一个 token 的时间）`;
}

function speedRow() {
  const entry = speedCache.get(sessionIdOfPair(popupPair)) || { state: 'loading' };
  return h('div', { class: 'zcper-ctxpop-speed', title: speedTip(entry) }, [
    h('span', { class: 'zcper-ctxpop-hint', text: '输出速率' }),
    h('span', { class: 'zcper-ctxpop-speed-val', text: speedText(entry) }),
  ]);
}

function syncSpeedRow() {
  const row = findNativePopup()?.querySelector('.zcper-ctxpop-speed');
  const entry = speedCache.get(sessionIdOfPair(popupPair));
  if (!row || !entry || entry.state === 'loading') return;
  row.title = speedTip(entry);
  row.querySelector('.zcper-ctxpop-speed-val').textContent = speedText(entry);
}

async function speedTick() {
  if (!speedSession || document.visibilityState === 'hidden') return;
  await loadSpeed(speedSession);
  syncSpeedRow();
}

function startSpeedPolling(sessionId) {
  if (speedTimer && speedSession === sessionId) return;
  stopSpeedPolling();
  speedSession = sessionId;
  speedTimer = setInterval(() => { void speedTick(); }, 2000);
  void speedTick();
}

function stopSpeedPolling() {
  if (speedTimer) clearInterval(speedTimer);
  speedTimer = 0;
  speedSession = '';
}

function buildSection() {
  const sec = h('div', { class: 'zcper-ctxpop-sec', 'data-zcper-ctxpop': '1' });
  const found = sourceOfPopup();
  const src = found && found.src ? found.src : null;
  // 输出速率与订阅无关，任何模型的弹窗都加这一行；下面的额度区块只给匹配到数据源的第三方模型
  if (speedEnabled && sessionIdOfPair(popupPair)) sec.append(speedRow());
  if (!src) {
    // 第三方模型没匹配到数据源时说明一下；原生模型不加任何东西
    if (found?.unmatched && !isNativeModel(popupPair?.trigger)) {
      sec.append(h('div', { class: 'zcper-ctxpop-hint', text: '当前模型没有匹配的订阅数据源' }));
    }
    return sec;
  }
  const head = h('div', { class: 'zcper-ctxpop-head' }, [
    h('div', { class: 'zcper-ctxpop-title' }, [
      h('span', { class: 't', text: '剩余额度' }),
      resetBadgeOf(src),
    ]),
    h('button', {
      class: 'zcper-ctxpop-more',
      text: '设置 >',
      title: '打开个人面板（配置）',
      onclick: () => {
        // 让原生浮层自然关闭（Radix 监听 Escape），再开个人面板
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        window.__zcperPersonalPanel?.open?.();
      },
    }),
  ]);
  sec.append(head);
  if (found.loading) {
    // 取不到数据分两种：后台服务没在跑（启动器退出了），或者只是还没取回来
    const down = Boolean(getQuotaLoadError());
    sec.append(h('div', {
      class: 'zcper-ctxpop-hint',
      text: down ? '后台服务未连接。重新运行 zcode-personal 启动器即可恢复，不用退出 ZCode。' : '正在获取额度…',
    }));
    return sec;
  }
  // 上一次拉取失败（后台服务没在跑）：明确说出来，下面的数据是上次取到的
  if (getQuotaLoadError()) {
    sec.append(h('div', {
      class: 'zcper-act-result err',
      text: '后台服务未连接，以下是上次取到的数据。重新运行 zcode-personal 启动器即可恢复，不用退出 ZCode。',
    }));
  }
  if (src.state === 'error') {
    sec.append(h('div', { class: 'zcper-ctxpop-hint', text: src.error || '获取失败' }));
    return sec;
  }
  if (src.state === 'disabled') {
    sec.append(h('div', { class: 'zcper-ctxpop-hint', text: '这个订阅的数据源已停用' }));
    return sec;
  }
  const lines = (src.lines || []).filter((l) => !`${l.name}`.includes('本周')); // 本周维度暂不展示
  for (let i = 0; i < lines.length; i++) sec.append(quotaItem(lines[i], i));
  const ci = checkinRow(src);
  if (ci) sec.append(ci);
  // 刚用完卡：徽标已经消失，结果单独留一行
  const resetResult = freshResult('reset');
  if (resetResult) sec.append(resultRow(resetResult));
  return sec;
}

// —— 追加到原生面板内部（继承面板的内边距与圆角），React 重渲染冲掉后自动补回 ——

let popWatch = null; // 守着已追加区块的面板：被冲掉就补回，弹窗关了就清掉归属
let popupWatch = null; // 弹窗还没挂载时的短时观察（最多 2 秒）

function popupPanel(popup) {
  return popup.firstElementChild || popup;
}

function enrichPopup(popup, pair) {
  if (pair) popupPair = pair;
  const panel = popupPanel(popup);
  if (!panel || panel.closest('[data-zcper-ctxpop]')) return;
  if (!panel.querySelector(':scope > [data-zcper-ctxpop]')) panel.append(buildSection());
  const sid = sessionIdOfPair(popupPair);
  if (speedEnabled && sid) startSpeedPolling(sid);
  ensurePopWatch(panel);
}

// 数据取回来或变了：有打开的弹窗就按新数据重画区块
function refreshOpenPopup() {
  const popup = findNativePopup();
  const panel = popup ? popupPanel(popup) : null;
  const existing = panel?.querySelector(':scope > [data-zcper-ctxpop]');
  if (!existing) return;
  existing.replaceWith(buildSection());
}

function ensurePopWatch(panel) {
  if (popWatch) popWatch.disconnect();
  popWatch = new MutationObserver(() => {
    if (!panel.isConnected || !findNativePopup()) {
      // 弹窗关了：清掉归属与操作结果，下一个弹窗重新按打开它的环判定
      popWatch.disconnect();
      popWatch = null;
      popupPair = null;
      lastActionResult = null;
      stopSpeedPolling();
      return;
    }
    if (!panel.querySelector(':scope > [data-zcper-ctxpop]')) panel.append(buildSection());
  });
  popWatch.observe(panel, { childList: true });
  // 面板自己被整个移除时（关闭弹窗），面板内部的观察器收不到通知，所以要连着看几层祖先
  let anc = panel.parentElement;
  for (let i = 0; i < 3 && anc; i++, anc = anc.parentElement) {
    popWatch.observe(anc, { childList: true });
  }
}

// 弹窗出现就追加区块。原生弹窗要等一小会儿才挂载，所以观察最多 2 秒；
// 一开始就能找到弹窗时也照样观察：悬停切到点击时，旧弹窗还在退场、新弹窗稍后才挂载。
function watchForPopup(pair) {
  const popup = findNativePopup();
  if (popup) enrichPopup(popup, pair);
  if (popupWatch) popupWatch.disconnect();
  const start = Date.now();
  popupWatch = new MutationObserver(() => {
    const cur = findNativePopup();
    if (cur) enrichPopup(cur, pair);
    if (Date.now() - start > 2000) {
      popupWatch.disconnect();
      popupWatch = null;
    }
  });
  popupWatch.observe(document.body, { childList: true, subtree: true });
}

// 打开弹窗时保证有数据：还没有、或者上次取到的已经超过两分半（后台停了数据就不再更新），
// 就重新取一次；取失败了也重画区块，让「后台服务未连接」的提示出来。
// 悬停时鼠标在环上移动会连续触发，3 秒内不重复请求。
let lastEnsureAt = 0;
function ensureSummary() {
  const stale = Date.now() - getQuotaLoadedAt() > 150000;
  if (getLastQuotaSummary() && !stale && !getQuotaLoadError()) return;
  if (Date.now() - lastEnsureAt < 3000) return;
  lastEnsureAt = Date.now();
  void loadSummary(false)
    .then(refreshOpenPopup, refreshOpenPopup)
    .catch(() => { /* refreshOpenPopup 自己不会抛 */ });
}

// ---------------------------------------------------------------------------
// 环状图标悬停：命中渠道的模型，悬停环等效于点击环——出现的是同一个原生弹窗
// （含我们追加的剩余额度区块）。不合成任何点击，只在原生弹窗出现的瞬间追加区块；
// 原生模型的悬停行为不受影响。
// ---------------------------------------------------------------------------

// 定位环状图标：随版本布局不同——有的渲染在触发器按钮内部（圆环+模型名同按钮），
// 有的是触发器前面的兄弟元素。逐个可见触发器都找（主栏+侧边栏各一个），
// 返回「环+所属触发器」配对，悬停与渠道匹配都按配对关联。
function findRingPairs() {
  const out = [];
  for (const trig of visibleTriggers()) {
    let ring = null;
    for (const svg of trig.querySelectorAll('svg')) {
      if (svg.querySelectorAll('circle').length >= 1 && svg.getBoundingClientRect().width > 4) {
        ring = svg;
        break;
      }
    }
    if (!ring) {
      const sibs = [...trig.parentElement.children];
      const idx = sibs.indexOf(trig);
      for (let i = idx - 1; i >= 0; i--) {
        if (sibs[i].querySelectorAll('svg circle').length) {
          ring = sibs[i];
          break;
        }
      }
    }
    if (ring) out.push({ ring, trigger: trig });
  }
  return out;
}

// 点击落在哪个环上：多个环并存时（主栏与侧边栏）必须判准，点在不匹配渠道的环上
// 就什么都不做，绝不把别的订阅的额度画进这个弹窗
function pairForClick(target) {
  const pairs = findRingPairs();
  const direct = pairs.find((p) => p.ring.contains(target) || p.trigger.contains(target));
  if (direct) return direct;
  return pairs.length === 1 ? pairs[0] : null; // 只有一个环时，点击必然属于它
}

function watchClicks() {
  document.addEventListener('click', (e) => {
    if (!enabled || !(e.target instanceof Element)) return;
    const pair = pairForClick(e.target);
    if (!pair) return;
    const matched = Boolean(matchTrigger(pair.trigger));
    if (!matched && !speedEnabled) return; // 额度区块和输出速率都没有可加的：走原生行为
    if (matched) ensureSummary();
    watchForPopup(pair);
  }, true);
}

function watchRingHover() {
  document.addEventListener('mouseover', (e) => {
    if (!enabled || !(e.target instanceof Element)) return;
    const pair = findRingPairs().find((p) => p.ring.contains(e.target));
    if (!pair) return;
    // 逐触发器匹配渠道：主栏原生模型未命中时，侧边栏的命中环仍会增强
    const matched = Boolean(matchTrigger(pair.trigger));
    if (!matched && !speedEnabled) return; // 额度区块和输出速率都没有可加的：走原生行为
    if (matched) ensureSummary();
    watchForPopup(pair);
  }, true);
}

export function startContextPop() {
  ensureCtxPopStyle();
  const applyConfig = (cfg) => {
    enabled = cfg?.features?.contextPop !== false;
    speedEnabled = cfg?.features?.sessionSpeed !== false;
    cfgAll = cfg; // 到期提醒提前几天从这里读（见 resetBadgeOf）
    sourcesCfg = (cfg?.quota?.sources || []).filter((s) => s.enabled).map((s) => ({ id: s.id, name: s.name || s.id, match: s.match || s.name || s.id, baseUrlMatch: s.baseUrlMatch || '' }));
    refreshLabelResolutions();
  };
  void getConfig().then(applyConfig).catch(() => { /* 用默认 */ });
  onConfigChanged(() => {
    void getConfig(true).then((cfg) => {
      const before = `${speedEnabled}|${reminderDaysOf(cfgAll?.quota?.failover)}`;
      applyConfig(cfg);
      if (before !== `${speedEnabled}|${reminderDaysOf(cfgAll?.quota?.failover)}`) refreshOpenPopup(); // 开关或提醒天数变了，打开着的弹窗按新设置重画
    }).catch(() => { /* ignore */ });
  });
  subscribeQuotaData(refreshOpenPopup);
  watchClicks();
  watchRingHover();
  setInterval(refreshLabelResolutions, 10000); // provider 注册表缓存 60 秒翻新，低频补解析
}
