// 额度相关的操作按钮：手动签到、使用重置卡。环状弹窗与仪表盘的额度卡片共用。
// 这两个操作有真实副作用，统一做成两段确认：第一次点击变成确认态，5 秒内再点才执行，超时复原。
import { h, rpc } from '../core.js';

// 签到脚本 --json 的输出转成人话。脚本在签到当天已签时不会重复领取（幂等），
// 失败时给出 claim_error；status：1 未开始、2 可领、3 已领、4 不可用。
export function claimResultText(result) {
  if (!result || typeof result !== 'object') return { ok: false, text: '完成，但脚本没有返回结果' };
  if (result.claim_error) return { ok: false, text: `签到失败：${String(result.claim_error).slice(0, 120)}` };
  if (result.claim_result === 1) {
    const total = (Number(result.points) || 0) + (Number(result.bonus_points) || 0);
    return { ok: true, text: `签到成功，获得 ${total} 积分` };
  }
  if (result.claim_result === 2 || result.status === 3) return { ok: true, text: '今天已经签过了' };
  if (result.status === 2) return { ok: false, text: '今天可签到，但领取没有成功，可以重试' };
  if (result.status === 4) return { ok: false, text: '今天的签到不可用' };
  if (result.status === 1) return { ok: false, text: '今天的签到还没开始' };
  return { ok: false, text: `已执行：${JSON.stringify(result).slice(0, 160)}` };
}

// 与官方前端一致的结果文案。REPLAYED 表示这张卡此前已经用过，服务端按幂等号重放结果，没有重复扣卡。
const RESET_OUTCOME_TEXT = {
  SUCCESS: '已重置，额度已恢复',
  REPLAYED: '已重置（此前已完成）',
  EXPIRED: '这张卡已过期',
  NOT_FOUND: '这张卡不可用',
  RETRYABLE_FAIL: '重置失败，可以重试',
  LOCK_BUSY: '同一张卡的操作正在进行，稍后再试',
};

export function resetOutcomeText(outcome) {
  return RESET_OUTCOME_TEXT[outcome] || '结果暂时无法确认，重试会用同一张卡';
}

const DAY_MS = 24 * 3600 * 1000;

// 到期时间：今天显示「今天 13:23」，明天显示「明天 13:23」，更远显示「12月30日 13:23」
export function fmtExpire(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((dayStart(d) - dayStart(new Date())) / DAY_MS);
  if (diffDays === 0) return `今天 ${hm}`;
  if (diffDays === 1) return `明天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

// —— 到期提醒 ——
export const DEFAULT_REMINDER_DAYS = 3;

// 提前几天开始提醒（配置 quota.failover.expiryReminderDays）：没设过按 3 天，设成 0 是不提醒。
// 参数是接续参数那一段（配置里的 quota.failover），各个模块手里的配置裁剪程度不一样，所以不从整份配置往下找
export function reminderDaysOf(failover) {
  const raw = failover?.expiryReminderDays;
  return raw == null || raw === '' ? DEFAULT_REMINDER_DAYS : Math.max(0, Number(raw) || 0);
}
// 重置卡和账号套餐的重置额度机会都有有效期，放着不用会作废。这里从订阅数据源里找出还剩不到 days 天
// 就到期的，取最早到期的那个：{ kind: 'card' | 'opportunity', name, expireAt, count }。
// 没有快到期的、或者 days 为 0（不提醒）时返回 null
export function expiringReset(src, days) {
  if (!src || !(days > 0)) return null;
  const now = Date.now();
  const soon = (list) => list.filter((t) => t > now && t - now <= days * DAY_MS);
  if (src.kind === 'native-plan') {
    const hour = soon(src.resetOpportunities?.fiveHour || []);
    const week = soon(src.resetOpportunities?.week || []);
    const pool = hour.length && (!week.length || hour[0] <= week[0]) ? hour : week;
    if (!pool.length) return null;
    return { kind: 'opportunity', name: pool === week ? '本周重置额度' : '重置额度', expireAt: pool[0], count: pool.length };
  }
  const cards = (Array.isArray(src.resetCards) ? src.resetCards : []).filter((c) => c?.expireAt > now && c.expireAt - now <= days * DAY_MS);
  return cards.length ? { kind: 'card', name: cards[0].name, expireAt: cards[0].expireAt, count: cards.length } : null;
}

// 还剩几天到期，按日历日算：「今天到期」「明天到期」「3 天后到期」
export function daysLeftText(expireAt) {
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((dayStart(new Date(expireAt)) - dayStart(new Date())) / DAY_MS);
  if (diffDays <= 0) return '今天到期';
  if (diffDays === 1) return '明天到期';
  return `${diffDays} 天后到期`;
}

// 提醒里怎么说这一个快到期的重置：是哪一个、哪天几点到期
export function expiryLine(item) {
  const when = `${fmtExpire(item.expireAt)}到期，不用会作废`;
  if (item.kind === 'card') {
    return item.count > 1
      ? `重置卡有 ${item.count} 张快到期，最早的一张「${item.name}」${when}`
      : `重置卡「${item.name}」${when}`;
  }
  return `${item.name} ${item.count} 次，最早的一次 ${when}`;
}

// className 换掉按钮的基础样式（弹窗标题行的徽标用），icon 是放在文字前的小图标
function confirmButton({ label, confirmLabel, busyLabel, title, primary, run, onResult, className, icon }) {
  const btn = h('button', { class: className || `zcper-act-btn${primary ? ' primary' : ''}`, title });
  const text = h('span', { class: 'zcper-act-text', text: label });
  if (icon) btn.append(icon);
  btn.append(text); // 文字放在独立的元素里：换文字时不会把图标一起冲掉
  const setText = (value) => { text.textContent = value; };
  let armed = false;
  let armedAt = 0;
  let timer = 0;
  const reset = () => {
    clearTimeout(timer);
    armed = false;
    btn.disabled = false;
    btn.classList.remove('confirm');
    setText(label);
  };
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation(); // 不冒泡到外层原生容器（弹窗、卡片），避免触发原生行为
    if (btn.disabled) return;
    if (!armed) {
      armed = true;
      armedAt = Date.now();
      btn.classList.add('confirm');
      setText(confirmLabel);
      timer = setTimeout(reset, 5000);
      return;
    }
    // 刚变成确认态后的瞬间连点不算确认：手滑的双击不能把卡用掉
    if (Date.now() - armedAt < 400) return;
    clearTimeout(timer);
    armed = false;
    btn.disabled = true;
    btn.classList.remove('confirm');
    setText(busyLabel);
    const done = (outcome) => {
      reset();
      onResult(outcome);
      // 无论成败都让额度数据重新拉一次：用卡、签到都会改变额度或状态
      window.dispatchEvent(new CustomEvent('zcper:quota-refresh'));
    };
    run().then(
      (res) => done(res?.ok ? { ok: true, res } : { ok: false, text: res?.error || '操作失败' }),
      (err) => done({ ok: false, text: `操作失败: ${err?.message || err}` }),
    );
  });
  return btn;
}

// 手动签到：走本机签到脚本的完整流程（含领取与凭证续期），当天已签时脚本会如实返回
export function checkinButton(onResult) {
  return confirmButton({
    label: '签到',
    confirmLabel: '确认签到？',
    busyLabel: '正在签到…',
    primary: true,
    title: '手动执行今天的签到',
    run: () => rpc('/action/minimax-checkin', { method: 'POST' }),
    onResult: (r) => onResult(r.ok ? claimResultText(r.res.result) : r),
  });
}

// 用一张重置卡的公共部分：确认文案、请求、结果转换。会真实消耗这张卡。
// 按钮长什么样由调用方决定（环状弹窗标题行的徽标，或卡片里的普通按钮）。
function resetCardFlow(card, onResult) {
  return {
    confirmLabel: `确认用「${card.name}」重置？`,
    busyLabel: '正在重置…',
    run: () => rpc('/action/minimax-reset-use', { method: 'POST', body: { cardId: card.id } }),
    onResult: (r) => {
      if (!r.ok) return onResult(r);
      const outcome = String(r.res?.outcome || '');
      onResult({ ok: outcome === 'SUCCESS' || outcome === 'REPLAYED', text: resetOutcomeText(outcome), outcome });
    },
  };
}

// 普通样式的重置按钮。opts.primary 让按钮显示为绿色（额度已用尽时突出）
export function resetButton(card, onResult, opts = {}) {
  return confirmButton({
    label: '重置',
    title: `使用一张重置卡（${fmtExpire(card.expireAt)}到期），额度恢复满额`,
    primary: Boolean(opts.primary),
    ...resetCardFlow(card, onResult),
  });
}

// 标题行里的重置入口徽标：位置与样子照官方面板的「获得N次重置额度」徽标
// （礼物图标加张数，绿色圆角底）。先用最早到期的那张。这张卡快到期时徽标换成琥珀色，
// 文字带上还剩几天（opts.expiring）
export function resetBadge(card, count, onResult, { expiring = false } = {}) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '1.5');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  icon.setAttribute('aria-hidden', 'true');
  for (const d of ['M12 7v14', 'M20 11v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8', 'M7.5 7a1 1 0 0 1 0-5A4.8 8 0 0 1 12 7a4.8 8 0 0 1 4.5-5 1 1 0 0 1 0 5', 'M3 7h18v4H3z']) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    icon.append(p);
  }
  return confirmButton({
    className: expiring ? 'zcper-ctxpop-badge expiring' : 'zcper-ctxpop-badge',
    icon,
    label: expiring ? `重置卡 ${count} 张 · ${daysLeftText(card.expireAt)}` : `重置卡 ${count} 张`,
    busyLabel: '正在重置…',
    title: `点一次进入确认，再点一次用掉一张重置卡，额度恢复满额。最早到期的一张 ${fmtExpire(card.expireAt)}到期${expiring ? '，不用会作废' : ''}`,
    ...resetCardFlow(card, onResult),
    confirmLabel: '确认用掉 1 张？', // 徽标里放不下长句：卡片名与到期时间在悬停提示里
  });
}
