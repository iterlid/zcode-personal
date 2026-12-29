// 新标签页「应用插件」推荐列表的编排：把不需要的推荐隐藏掉，把自己的插件置顶到前面。
// 操作在卡片原地：悬停卡片浮现「置顶/隐藏」，被隐藏的收进列表末尾「已隐藏」栏可恢复。
// 推荐列表来自云端动态数据，每项结构相同（图标 + 名称 + 描述 + 启用/安装按钮），
// 因此按结构特征识别而非固定选择器。
// 排序不用移动 DOM 节点（React 会与框架抢节点导致报错），改用 CSS order：
// 置顶项按 attribute 序号取负值 order，其余保持原有相对顺序。
// 编排结果由宿主配置 pluginCuration 驱动（hidden/pinned 两个名单，按插件名称匹配）。

import { getConfig, h, onConfigChanged, saveConfigPatch, scheduleOnce } from '../core.js';

const STYLE_ID = '__zcper_curation_style__';
const HIDDEN_ATTR = 'data-zcper-hidden-plugin';
const PINNED_ATTR = 'data-zcper-pinned-plugin';

const CURATE_CSS_BASE = `
[${HIDDEN_ATTR}] { display: none !important; }
[data-zcper-cur-host] { position: relative; }
[data-zcper-cur-host] .zcper-cur-acts {
  position: absolute; top: 6px; right: 6px; z-index: 5;
  display: flex; gap: 4px; opacity: 0; transition: opacity 0.12s;
}
[data-zcper-cur-host]:hover .zcper-cur-acts { opacity: 1; }
.zcper-cur-acts button {
  appearance: none; cursor: pointer; padding: 2px 8px; border-radius: 6px; font-size: 11px;
  color: var(--color-text-primary, inherit);
  background: var(--color-menu, rgba(128,128,128,0.2));
  border: 1px solid var(--color-border, rgba(128,128,128,0.3));
}
.zcper-cur-acts button.pin.on {
  color: var(--color-primary-foreground, #fff);
  background: var(--color-primary, #4f7cff); border-color: var(--color-primary, #4f7cff);
}
[data-zcper-hidden-bar] { margin: 8px 0 0; font-size: 12px; color: var(--color-text-secondary, #9aa0aa); }
[data-zcper-hidden-bar] > button {
  appearance: none; cursor: pointer; border: 0; background: none; padding: 2px 4px;
  color: var(--color-text-secondary, #9aa0aa); font-size: 12px;
}
[data-zcper-hidden-bar] > button:hover { color: var(--color-text-primary, inherit); }
.zcper-hidden-list { display: flex; flex-direction: column; gap: 2px; margin-top: 4px; }
.zcper-hidden-list .row { display: flex; align-items: center; gap: 8px; }
.zcper-hidden-list .row .nm { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.zcper-hidden-list .row button {
  appearance: none; cursor: pointer; border: 0; background: none; padding: 2px 6px;
  color: var(--color-text-secondary, #9aa0aa); font-size: 12px; flex: none;
}
.zcper-hidden-list .row button:hover { color: var(--color-text-primary, inherit); }
`;

let curation = { hidden: [], pinned: [] };
let discovered = []; // 已发现的推荐插件名（事件通报给需要的地方）
let styleEl = null;
let hiddenBarOpen = false; // 已隐藏栏展开态（跨扫描保留）
let hiddenBarSig = '';     // 已隐藏栏内容签名，变了才重建，避免高频重画抢点击

// 置顶顺序用 attribute 表达序号 + CSS 规则实现，不写 inline style：
// React 重渲染会覆盖它管的 style 属性，attribute 不受影响。
function buildCss() {
  const rules = [CURATE_CSS_BASE];
  (curation.pinned || []).forEach((name, i) => {
    rules.push(`[${PINNED_ATTR}="${i}"] { order: ${-1000 + i} !important; }`);
  });
  return rules.join('\n');
}

function ensureCurationStyle() {
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    (document.head || document.documentElement).append(styleEl);
  }
  styleEl.textContent = buildCss();
}

// —— 编排写入：每次都读最新配置再改，避免并发覆盖；保存后配置事件触发重扫 ——

async function mutateCuration(fn) {
  const cfg = await getConfig(true).catch(() => null);
  const cur = {
    hidden: Array.isArray(cfg?.pluginCuration?.hidden) ? cfg.pluginCuration.hidden : [],
    pinned: Array.isArray(cfg?.pluginCuration?.pinned) ? cfg.pluginCuration.pinned : [],
  };
  await saveConfigPatch({ pluginCuration: fn(cur) });
}

const toggleHidden = (name) => mutateCuration((cur) => ({
  hidden: cur.hidden.includes(name) ? cur.hidden.filter((n) => n !== name) : [...cur.hidden, name],
  pinned: cur.pinned,
}));

const togglePin = (name) => mutateCuration((cur) => ({
  hidden: cur.hidden,
  pinned: cur.pinned.includes(name) ? cur.pinned.filter((n) => n !== name) : [...cur.pinned, name],
}));

// —— 找到推荐区与卡片 ——

function leafByText(text) {
  for (const el of document.querySelectorAll('*')) {
    if (el.children.length === 0 && (el.textContent || '').trim() === text) return el;
  }
  return null;
}

// 推荐区容器：「应用插件」标题所在的分区（含多张卡片）
function findSection() {
  const title = leafByText('应用插件');
  if (!title) return null;
  let sec = title.parentElement;
  for (let i = 0; i < 6 && sec; i++) {
    if (sec.querySelectorAll('button').length >= 6) break;
    sec = sec.parentElement;
  }
  return sec || null;
}

const ACTION_WORDS = ['启用', '安装', '启用中', '已启用', '卸载'];

// 卡片：含「启用/安装」按钮的最近祖先（按钮的父层通常就是整行卡片）
function cardOf(button) {
  let el = button.parentElement;
  for (let i = 0; i < 3 && el; i++) {
    // 卡片层判定：同一祖先内不再有第二个动作按钮
    const actions = [...el.querySelectorAll('button')].filter((b) => ACTION_WORDS.includes((b.textContent || '').trim()));
    if (actions.length <= 1) return el;
    el = el.parentElement;
  }
  return button.parentElement;
}

// 卡片名：卡内第一个非按钮文字的叶子文本（名称行）
function nameOf(card) {
  const leaves = [...card.querySelectorAll('*')].filter(
    (e) => e.children.length === 0 && (e.textContent || '').trim() && !ACTION_WORDS.includes((e.textContent || '').trim()),
  );
  if (!leaves.length) return '';
  // 名称通常是加粗那行（font-semibold/font-medium），否则取第一个
  const bold = leaves.find((e) => /font-(semibold|medium|bold)/.test(String(e.className)));
  return ((bold || leaves[0]).textContent || '').trim();
}

// 扫描推荐区，产出卡片清单
function collectCards() {
  const sec = findSection();
  if (!sec) return { sec: null, cards: [] };
  const buttons = [...sec.querySelectorAll('button')].filter((b) => ACTION_WORDS.includes((b.textContent || '').trim()));
  const out = [];
  const seen = new Set();
  for (const b of buttons) {
    const card = cardOf(b);
    if (!card || seen.has(card)) continue;
    seen.add(card);
    const name = nameOf(card);
    if (!name) continue;
    out.push({ card, name });
  }
  return { sec, cards: out };
}

// —— 卡片原地操作与「已隐藏」栏 ——

function ensureCardActs(card, name, isHidden, isPinned) {
  let acts = card.querySelector('[data-zcper-card-acts]');
  if (!acts) {
    acts = h('div', { 'data-zcper-card-acts': '1', class: 'zcper-cur-acts' });
    const pin = h('button', { class: 'pin', text: '置顶', title: '置顶到推荐列表最前' });
    pin.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation(); // 不能冒泡到卡片（会被当成启用/安装）
      void togglePin(name);
    });
    const hide = h('button', { class: 'hide', text: '隐藏', title: '从推荐列表隐藏（列表末尾可恢复）' });
    hide.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void toggleHidden(name);
    });
    acts.append(pin, hide);
    card.append(acts);
  }
  // 状态每次扫描同步（React 重渲染或名单变化后保持正确）。
  // 文字变了才写：重写 textContent 会改掉文字节点，触发本功能的页面监听再来一轮扫描。
  const pin = acts.querySelector('.pin');
  const pinText = isPinned ? '取消置顶' : '置顶';
  if (pin.textContent !== pinText) pin.textContent = pinText;
  pin.classList.toggle('on', isPinned);
  const hide = acts.querySelector('.hide');
  const hideText = isHidden ? '取消隐藏' : '隐藏';
  if (hide.textContent !== hideText) hide.textContent = hideText;
}

function ensureHiddenBar(sec, hidden) {
  const sig = JSON.stringify(hidden);
  let bar = sec.querySelector('[data-zcper-hidden-bar]');
  if (!hidden.length) {
    if (bar) { bar.remove(); hiddenBarSig = ''; }
    return;
  }
  // 名单和展开态都没变且栏还在：不动，避免重画抢走正在点击的手
  if (sig === hiddenBarSig && bar) return;
  hiddenBarSig = sig;
  if (!bar) {
    bar = h('div', { 'data-zcper-hidden-bar': '1' });
    sec.append(bar);
  }
  bar.replaceChildren();
  bar.append(h('button', {
    text: `${hiddenBarOpen ? '收起' : '展开'}（已隐藏 ${hidden.length} 个插件）`,
  }));
  bar.lastChild.addEventListener('click', () => {
    hiddenBarOpen = !hiddenBarOpen;
    hiddenBarSig = ''; // 强制下次扫描重建
    ensureHiddenBar(sec, hidden);
  });
  if (hiddenBarOpen) {
    const list = h('div', { class: 'zcper-hidden-list' });
    for (const n of hidden) {
      const row = h('div', { class: 'row' });
      row.append(h('span', { class: 'nm', text: n, title: n }));
      const restore = h('button', { text: '恢复' });
      restore.addEventListener('click', () => void toggleHidden(n));
      row.append(restore);
      list.append(row);
    }
    bar.append(list);
  }
}

// —— 应用编排 ——

function applyCuration() {
  const { sec, cards } = collectCards();
  if (!sec || !cards.length) return;
  const hidden = new Set(curation.hidden || []);
  const pinned = curation.pinned || [];
  const pinnedIndex = new Map(pinned.map((n, i) => [n, i]));
  const names = [];

  for (const { card, name } of cards) {
    names.push(name);
    const isHidden = hidden.has(name);
    if (isHidden) {
      card.setAttribute(HIDDEN_ATTR, '1');
    } else {
      card.removeAttribute(HIDDEN_ATTR);
    }
    // 置顶用 attribute 标记序号，实际顺序由 CSS 规则决定（不被 React 覆盖）
    const pinIdx = pinnedIndex.get(name);
    if (pinIdx !== undefined) {
      card.setAttribute(PINNED_ATTR, String(pinIdx));
    } else {
      card.removeAttribute(PINNED_ATTR);
    }
    // 原地操作：悬停浮现置顶/隐藏
    card.setAttribute('data-zcper-cur-host', '1');
    ensureCardActs(card, name, isHidden, pinIdx !== undefined);
  }

  ensureHiddenBar(sec, curation.hidden || []);

  // 新发现的插件名通报出去
  const merged = [...new Set([...discovered, ...names])];
  if (merged.length !== discovered.length) {
    discovered = merged;
    window.dispatchEvent(new CustomEvent('zcper:plugin-list', { detail: discovered }));
  }
}

const scheduleScan = scheduleOnce(applyCuration, 250);

export function startPluginCuration() {
  void getConfig().then((c) => { if (c?.features?.pluginCuration === false) return; bootPluginCuration(); }).catch(() => bootPluginCuration());
}

function bootPluginCuration() {
  ensureCurationStyle();
  const applyConfig = (cfg) => {
    curation = {
      hidden: Array.isArray(cfg?.pluginCuration?.hidden) ? cfg.pluginCuration.hidden : [],
      pinned: Array.isArray(cfg?.pluginCuration?.pinned) ? cfg.pluginCuration.pinned : [],
    };
    ensureCurationStyle(); // 置顶序号变了要重建 CSS 规则
    scheduleScan();
  };
  void getConfig().then(applyConfig);
  onConfigChanged(() => {
    void getConfig(true).then(applyConfig);
  });
  // 推荐列表是云端数据，渲染时机不定：观察器 + 兜底轮询
  const obs = new MutationObserver(() => scheduleScan());
  obs.observe(document.body, { childList: true, subtree: true });
  setInterval(applyCuration, 4000);
}

export function getCuratedPluginNames() {
  return discovered;
}
