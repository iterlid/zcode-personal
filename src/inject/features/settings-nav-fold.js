// ZCode 设置页左侧导航按分组折叠。
// 设置页的导航分三组（基础设置、Agent 能力、数据与统计），每组十来项，一屏放不下。
// 这里让分组标题可以点：点一下收起或展开这一组里的各项，平时只看分组标题，需要时再点开。
// 我们自己放的「个人面板」分组（settings-page.js）也是同样的结构，一并处理。
//
// 分组的结构（应用 4.2.1，2026-12-25 从应用包里读出来的）：
//   nav > div.space-y-4 > div[role="group"][aria-labelledby="settings-sidebar-group-分组编号"].space-y-1
//        > div#settings-sidebar-group-分组编号（标题）、若干 button（原生项带 data-settings-section-nav）
// 默认全部收起；换了分区或刚打开设置页时，当前所在分区属于哪一组，哪一组自动展开，免得看不到自己在哪。
// 收起状态记在 localStorage（zcper:settings-folded）。应用自己的小屏布局本来就只显示图标、标题只给读屏用，
// 所以折叠只在宽栏生效（与应用同一个断点）。
import { getConfig, scheduleOnce } from '../core.js';

const STYLE_ID = '__zcper_settings_fold_style__';
const FOLD_KEY = 'zcper:settings-folded';
const ROOT_SEL = '[data-testid="settings-page"]';
const NAV_ITEM_SEL = 'button[data-settings-section-nav]';
const GROUP_SEL = 'div[role="group"][aria-labelledby^="settings-sidebar-group-"]';
// 「个人面板」分组里选中的那一类，由 settings-page.js 标在设置页根元素上。它选中时那个分组要保持展开
const OURS_SECTION_ATTR = 'data-zcper-settings-section';
const OURS_ITEM_SEL = 'button[data-zcper-nav-item]'; // 「个人面板」分组里的项
const CHEVRON = '<path d="m9 18 6-6-6-6"/>';

const FOLD_CSS = `
@media (min-width: 64rem) {
  ${GROUP_SEL}[data-zcper-folded="1"] > button { display: none; }
  [data-zcper-fold-title] { display: flex; align-items: center; gap: 6px; border-radius: 8px; cursor: pointer; }
  [data-zcper-fold-title]:hover { color: var(--color-foreground, inherit); background: var(--color-hover, transparent); }
  [data-zcper-fold-title]:focus-visible { outline: 2px solid var(--color-primary, #4f7cff); outline-offset: -2px; }
  .zcper-fold-chevron {
    flex: none; width: 14px; height: 14px; margin-left: auto;
    color: var(--color-foreground-subtlest, inherit); transition: transform 0.15s;
  }
  ${GROUP_SEL}[data-zcper-folded="0"] > [data-zcper-fold-title] .zcper-fold-chevron { transform: rotate(90deg); }
}
@media (prefers-reduced-motion: reduce) {
  .zcper-fold-chevron { transition: none; }
}
`;

let foldStyle = null;
function ensureFoldStyle() {
  if (foldStyle?.isConnected) return;
  document.getElementById(STYLE_ID)?.remove(); // 换了新一代构建时替换旧样式
  foldStyle = document.createElement('style');
  foldStyle.id = STYLE_ID;
  foldStyle.textContent = FOLD_CSS;
  (document.head || document.documentElement).append(foldStyle);
}

function loadFolded() {
  try {
    const v = JSON.parse(localStorage.getItem(FOLD_KEY) || 'null');
    if (Array.isArray(v)) return new Set(v);
  } catch { /* 存坏了就按默认 */ }
  return null; // 没存过：默认全部收起
}
function saveFolded(set) {
  try { localStorage.setItem(FOLD_KEY, JSON.stringify([...set])); } catch { /* 存不了就只在这次打开期间有效 */ }
}

let folded = loadFolded(); // 用户收起的分组编号；null 表示还没存过

const groupIdOf = (group) => (group.getAttribute('aria-labelledby') || '').replace('settings-sidebar-group-', '');

function setFolded(group, isFolded) {
  group.setAttribute('data-zcper-folded', isFolded ? '1' : '0');
  group.firstElementChild?.setAttribute('aria-expanded', String(!isFolded));
}

// 点分组标题：收起或展开这一组
function toggleGroup(group) {
  const id = groupIdOf(group);
  const nowFolded = group.getAttribute('data-zcper-folded') !== '1';
  if (folded === null) {
    // 第一次操作：把各组现在的实际状态记下来当起点（默认收起，当前分区所在的那组展开）
    folded = new Set([...group.parentElement.querySelectorAll(`:scope > ${GROUP_SEL}`)].filter((g) => g.getAttribute('data-zcper-folded') === '1').map(groupIdOf));
  }
  if (nowFolded) folded.add(id);
  else folded.delete(id);
  saveFolded(folded);
  setFolded(group, nowFolded);
}

function makeTitleToggle(title, group) {
  title.setAttribute('data-zcper-fold-title', '1');
  title.setAttribute('role', 'button');
  title.setAttribute('tabindex', '0');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'zcper-fold-chevron' })) svg.setAttribute(k, v);
  svg.innerHTML = CHEVRON;
  title.append(svg);
  title.addEventListener('click', () => toggleGroup(group));
  title.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
    ev.preventDefault(); // 不拦下空格键的话会滚动导航
    toggleGroup(group);
  });
}

let lastSection = undefined; // 上次摆的时候所在的分区；undefined 表示设置页是新打开的

// 按记录摆好每个分组的收起状态，给标题装上折叠开关
function apply(root) {
  const nav = root.querySelector('aside nav');
  if (!nav) return;
  // 选中的是原生分区，或者「个人面板」分组里的某一类
  const ours = root.getAttribute(OURS_SECTION_ATTR);
  const active = ours ? `zcper:${ours}` : root.getAttribute('data-active-section');
  let activeGroup = null;
  if (ours) {
    activeGroup = nav.querySelector(`${GROUP_SEL} > ${OURS_ITEM_SEL}[data-zcper-nav-item="${CSS.escape(ours)}"]`)?.closest(GROUP_SEL) || null;
  } else if (active) {
    const btn = nav.querySelector(`${NAV_ITEM_SEL}[data-settings-section-nav="${CSS.escape(active)}"]`);
    activeGroup = btn?.closest(GROUP_SEL) || null;
  }
  const activeId = activeGroup ? groupIdOf(activeGroup) : null;
  // 换了分区、或者设置页刚打开：当前分区所在的分组自动展开，免得看不到自己在哪（从搜索框跳进一个收起的分组时就会碰到）。
  // 分区没变时不碰它：用户手动收起当前所在的分组是允许的，要等真的换到别的分区才再展开
  const sectionChanged = active !== lastSection;
  lastSection = active;
  if (sectionChanged && activeId && folded?.has(activeId)) {
    folded.delete(activeId);
    saveFolded(folded);
  }
  for (const group of nav.querySelectorAll(GROUP_SEL)) {
    const id = groupIdOf(group);
    const title = group.firstElementChild;
    if (!title || title.id !== `settings-sidebar-group-${id}`) continue; // 结构和应用里读到的不一样，不动它
    group.setAttribute('data-zcper-group', id); // 分组编号，检查和调试时按它找分组
    setFolded(group, folded ? folded.has(id) : id !== activeId);
    if (!title.hasAttribute('data-zcper-fold-title')) makeTitleToggle(title, group);
  }
}

// 分区变了就重新摆一遍。属性的变动上面监听节点增删的观察器看不到，所以给设置页根元素单独挂一个，
// 设置页一出现就挂上（由 sync 调用）
let attrRoot = null;
const attrObs = new MutationObserver(() => scheduleSync());
let scheduleSync = () => {};
function watchRoot(root) {
  if (root === attrRoot) return;
  attrRoot = root;
  attrObs.disconnect();
  attrObs.observe(root, { attributes: true, attributeFilter: ['data-active-section', OURS_SECTION_ATTR] });
}

// 设置页可能关着还留在页面里（只是不显示）：只认显示着的那个
function findRoot() {
  for (const root of document.querySelectorAll(ROOT_SEL)) {
    if (root.getClientRects().length) return root;
  }
  return null;
}

function sync() {
  const root = findRoot();
  if (root) {
    watchRoot(root);
    apply(root);
  } else {
    lastSection = undefined; // 设置页关了：下次打开按「刚打开」处理
  }
}

export function startSettingsNavFold() {
  void getConfig().then((c) => { if (c?.features?.settingsNavFold !== false) bootSettingsNavFold(); }).catch(() => bootSettingsNavFold());
}

function bootSettingsNavFold() {
  ensureFoldStyle();
  scheduleSync = scheduleOnce(sync, 300);
  new MutationObserver(() => scheduleSync()).observe(document.body, { childList: true, subtree: true });
  setInterval(sync, 5000); // 兜底轮询（导航被应用换掉后自愈）
}
