// 侧边面板新标签页里第三方插件的面板入口。应用自己的「打开」页只列内置工具和它推荐的官方插件，
// 自己写的、第三方市场的插件面板没有任何入口（埋在深层）。
//
// 「打开」页的结构（应用 4.2.1，2026-12-25 从应用包里读出来的）：可滚动的正文里纵向排着几个区块，
// 其中两块用同一种卡片（带 data-side-pane-open-tab-item 标识，整张卡片是一个按钮：图标、名称、说明，
// 右侧一个「打开」胶囊）：「打开」（内置工具，区块带 data-testid="new-tab-tools"）和「应用插件」
// （区块带 data-testid="side-pane-ui-recommendations"）。本功能只往「打开」那一块放卡片。
// 此前按卡片标识找网格，两块都找到了：两边各多一张克隆卡片、各挂一个「我的面板」区块，
// 而「应用插件」里的那张是照第一张卡片（PDF）克隆的，带着 PDF 的图标和「启用」按钮。
//
// 放法：没加进「我的面板」的第三方面板，卡片追加在「打开」的内置工具后面，样子和内置工具完全一样
// （整卡克隆内置工具的卡片，再换图标、名称、说明），点击走官方 openSidePane 在侧边面板打开——
// 与插件市场页「打开」是同一条调用路径。悬停卡片出现「加到我的面板」，点了以后这张卡片挪到紧挨着
// 「打开」的「我的面板」区块：标题、两列网格、卡片都照「应用插件」那一块的样子，同一个面板只出现一处。
// 「我的面板」里的卡片悬停出现「移除」，点了挪回「打开」。没有条目时「我的面板」整块不出现。
// 条目存在配置 quota.sidebarPanel.entries（[{ id, label }]）。
//
// 枚举与打开机制在 panel-surfaces.js 共享模块（最初移植自 duanluan/zcode-pro 的 newtab-panels.js，Apache-2.0）。
import { getConfig, h, onConfigChanged, saveConfigPatch, scheduleOnce } from '../core.js';
import { findBridge, openSurface, sessionScope, surfaceTitle } from './panel-surfaces.js';

const STYLE_ID = '__zcper_myp_style__';

// 自有样式只有卡片右上角悬停才出现的两个小按钮。区块、卡片、网格的样子都来自应用自己的工具类
// （区块的标题行和网格克隆自「打开」区块，卡片克隆自内置工具的卡片），主题随之变化，这里不写颜色
const MYPANEL_CSS = `
[data-zcper-panel], [data-zcper-pinned-panel] { position: relative; }
.zcper-pin, .zcper-unpin {
  position: absolute; right: 6px; top: 6px; z-index: 3;
  appearance: none; cursor: pointer; font-size: 11px; line-height: 16px;
  opacity: 0; transition: opacity 0.12s;
  color: inherit;
  background: var(--color-popover, rgba(128,128,128,0.2));
  border: 1px solid var(--color-border, rgba(128,128,128,0.3));
  border-radius: 6px;
}
.zcper-pin { padding: 2px 8px; }
.zcper-unpin {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; padding: 0; border-color: transparent; border-radius: 999px;
  color: var(--color-foreground-subtle, #9aa0aa);
}
.zcper-pin:hover, .zcper-unpin:hover { background: var(--color-hover, rgba(128,128,128,0.2)); }
[data-zcper-panel]:hover .zcper-pin,
[data-zcper-pinned-panel]:hover .zcper-unpin { opacity: 1; }
.zcper-pin:focus-visible, .zcper-unpin:focus-visible { opacity: 1; }
.zcper-pin:disabled, .zcper-unpin:disabled { opacity: 0.6; cursor: default; }
.zcper-pin svg, .zcper-unpin svg { width: 14px; height: 14px; }
/* 加进过「我的面板」、但插件已经不在了的面板：卡片变暗，胶囊写「不可用」 */
[data-zcper-pinned-panel].missing { opacity: 0.55; }
`;

// 官方市场的 pluginId 后缀：这些面板已有官方入口，不重复注入
const OFFICIAL_SUFFIX = '@zcode-plugins-official';

// 「打开」区块（内置工具）。只往它的网格里放卡片，不碰「应用插件」
const TOOLS_SECTION = '[data-testid="new-tab-tools"]';

// 通用面板图标（lucide layout-dashboard 同款路径），替换克隆卡片原图标
const PANEL_ICON = '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="12" rx="1"/>';

// 样式节点在启动时才插入，不能写在模块顶层：宿主把本脚本登记成「每个新文档创建时执行」，
// 那一刻 head 与 documentElement 都还不存在，顶层碰 DOM 会让整包脚本中止。
let mypStyle = null;
function ensureMypStyle() {
  if (mypStyle?.isConnected) return;
  document.getElementById(STYLE_ID)?.remove(); // 换了新一代构建时替换旧样式
  mypStyle = document.createElement('style');
  mypStyle.id = STYLE_ID;
  mypStyle.textContent = MYPANEL_CSS;
  (document.head || document.documentElement).append(mypStyle);
}

let roundInflight = false;
const inflight = new WeakSet(); // 正在枚举面板的网格：await listSurfaces 期间挡住重入

// 配置镜像（同步可用）：getConfig 是异步的，画卡片时需要同步读「我的面板」的条目；启动与每次配置变更时翻新。
let cfgMirror = null;
// 每个网格已枚举到的第三方面板清单（重画时直接用，不重复请求）
const surfacesByGrid = new WeakMap();

function pinnedEntries() {
  return Array.isArray(cfgMirror?.quota?.sidebarPanel?.entries) ? cfgMirror.quota.sidebarPanel.entries : [];
}

function isPinned(id) {
  return pinnedEntries().some((e) => e.id === id);
}

// 加进或移出「我的面板」。保存成功后配置变更事件会触发重画：卡片在「打开」和「我的面板」之间挪动
async function togglePin(surface, label, remove) {
  const prev = pinnedEntries();
  const exists = prev.find((e) => e.id === surface.id);
  const next = remove || exists
    ? prev.filter((e) => e.id !== surface.id)
    : [...prev, { id: surface.id, label: label || surfaceTitle(surface) }];
  await saveConfigPatch({ quota: { sidebarPanel: { entries: next } } });
}

function xIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  for (const d of ['M18 6 6 18', 'm6 6 12 12']) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

// 「打开」的网格：每个打开着的新标签页各有一份（没激活的那份只是 display:none），全部收集
function findNewTabGrids() {
  const grids = new Set();
  for (const sec of document.querySelectorAll(TOOLS_SECTION)) {
    const item = sec.querySelector('[data-side-pane-open-tab-item]');
    if (item?.parentElement) grids.add(item.parentElement);
  }
  return [...grids];
}

// 这个网格对应的「我的面板」区块（在「打开」区块的下一个兄弟位置）
function myPanelOf(grid) {
  return grid.closest(TOOLS_SECTION)?.parentElement?.querySelector(':scope > [data-zcper-mypanel]') || null;
}

async function thirdPartySurfaces(bridge, workspacePath) {
  try {
    const list = await bridge.listSurfaces({ workspacePath });
    return (list || []).filter((s) => !String(s.pluginId || '').endsWith(OFFICIAL_SUFFIX));
  } catch {
    return [];
  }
}

// 整卡克隆原生卡片，换成这个面板的内容。pinned 为真时右上角的悬停按钮是「移除」，否则是「加到我的面板」；
// missing 表示这个面板已经枚举不到了（插件停用或卸载），只留个变暗的卡片等用户移除
function buildCard(template, surface, { pinned = false, missing = false } = {}) {
  const card = template.cloneNode(true);
  card.removeAttribute('data-side-pane-open-tab-item');
  card.removeAttribute('data-testid');
  card.setAttribute(pinned ? 'data-zcper-pinned-panel' : 'data-zcper-panel', surface.id);
  card.setAttribute('data-zcper-panel-name', surface.pluginName || '');
  if (missing) card.classList.add('missing');
  const title = surfaceTitle(surface);
  // 图标换成通用面板图形：原生卡片里内置工具是 svg、官方插件是图片，两种都处理
  const avatar = card.firstElementChild;
  if (avatar) {
    avatar.querySelectorAll('img').forEach((img) => img.remove());
    let svg = avatar.querySelector('svg');
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      avatar.append(svg);
    }
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'size-6 text-foreground-subtle' })) svg.setAttribute(k, v);
    svg.innerHTML = PANEL_ICON;
  }
  const titleEl = card.querySelector('span.font-semibold');
  if (titleEl) titleEl.textContent = title;
  const desc = `${surface.pluginName || ''} · 插件面板`;
  const descEl = card.querySelector('span.truncate[title]');
  if (descEl) {
    descEl.textContent = desc;
    descEl.setAttribute('title', desc);
  }
  // 卡片右侧的胶囊（原生卡片里是个纯展示的元素，文字是「打开」）
  const pill = card.lastElementChild;
  if (pill && pill.tagName === 'SPAN') pill.textContent = missing ? '不可用' : '打开';
  if (missing) card.setAttribute('title', '这个面板所属的插件已经不在了，可以从「我的面板」移除');
  card.addEventListener('click', (ev) => {
    // 克隆卡片会冒泡到官方容器（被当成再开一个新标签页），拦下只走面板打开
    ev.stopPropagation();
    if (missing) return;
    const sc = sessionScope();
    if (!sc) {
      console.warn('[zcper] 需要至少一个会话才能打开插件面板');
      return;
    }
    try {
      openSurface(surface, sc);
    } catch (err) {
      console.warn('[zcper] 打开插件面板失败:', err?.message);
    }
  });
  const btn = h('button', { type: 'button', class: pinned ? 'zcper-unpin' : 'zcper-pin', title: pinned ? '从「我的面板」移除，放回「打开」' : '加到「我的面板」' });
  if (pinned) btn.append(xIcon());
  else btn.textContent = '加到我的面板';
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    btn.disabled = true;
    void togglePin(surface, title, pinned).catch(() => { btn.disabled = false; });
  });
  card.append(btn);
  return card;
}

// 「我的面板」区块：标题行和网格克隆自「打开」区块（类名一致，窄时一列、宽时两列），卡片克隆自内置工具的卡片
function buildSection(toolsSection, template, surfaces) {
  const sec = h('section', { class: 'min-w-0', 'data-zcper-mypanel': '1', 'data-testid': 'zcper-my-panels' });
  const titleRow = toolsSection.firstElementChild?.cloneNode(false) || h('div');
  titleRow.replaceChildren(h('h2', { class: 'text-ui-lg font-semibold text-foreground', text: '我的面板' }));
  const grid = template.parentElement?.cloneNode(false) || h('div');
  for (const e of pinnedEntries()) {
    const surface = surfaces.find((x) => x.id === e.id);
    // 枚举不到时用配置里记的名称占位：插件只是暂时没就绪时仍能点开
    grid.append(buildCard(template, surface || { id: e.id, pluginName: '', title: e.label || e.id }, { pinned: true, missing: !surface }));
  }
  sec.append(titleRow, grid);
  return sec;
}

// 按当前配置重画一个「打开」网格：没加进「我的面板」的面板出卡片，加进去的出区块。先清掉上一次放的
function renderGrid(grid, surfaces) {
  for (const old of grid.querySelectorAll(':scope > [data-zcper-panel]')) old.remove();
  myPanelOf(grid)?.remove();
  const template = grid.querySelector(':scope > [data-side-pane-open-tab-item]');
  const toolsSection = grid.closest(TOOLS_SECTION);
  if (!template || !toolsSection) return;
  for (const s of surfaces) {
    if (!isPinned(s.id)) grid.append(buildCard(template, s));
  }
  if (pinnedEntries().length) toolsSection.insertAdjacentElement('afterend', buildSection(toolsSection, template, surfaces));
}

async function injectAll(grids) {
  const todo = grids.filter((g) => !surfacesByGrid.has(g) && !inflight.has(g));
  if (!todo.length || roundInflight) return;
  if (!todo.some((g) => g.querySelector(':scope > [data-side-pane-open-tab-item]'))) return;
  const scope = sessionScope();
  if (!scope) return; // 没有任何会话时暂不注入，下次 DOM 变动再试
  const bridge = findBridge();
  if (!bridge) return;
  roundInflight = true;
  for (const g of todo) inflight.add(g);
  let surfaces;
  try {
    surfaces = await thirdPartySurfaces(bridge, scope.workspacePath);
  } finally {
    roundInflight = false;
    for (const g of todo) inflight.delete(g);
  }
  for (const g of todo) {
    if (!g.isConnected) continue; // 等待期间网格可能已被 React 换掉
    surfacesByGrid.set(g, surfaces);
    renderGrid(g, surfaces);
  }
}

// 配置变更（加进、移出「我的面板」）后，各个网格按新配置重画
function refreshAll() {
  for (const grid of findNewTabGrids()) {
    const surfaces = surfacesByGrid.get(grid);
    if (surfaces) renderGrid(grid, surfaces);
  }
}

function tryInject() {
  if (document.hidden) return;
  const grids = findNewTabGrids();
  for (const grid of grids) {
    // React 重绘可能冲掉我们放的卡片和区块：数量对不上就按当前配置补回
    const surfaces = surfacesByGrid.get(grid);
    if (!surfaces) continue;
    const wantCards = surfaces.filter((s) => !isPinned(s.id)).length;
    const haveCards = grid.querySelectorAll(':scope > [data-zcper-panel]').length;
    const wantSection = pinnedEntries().length > 0;
    if (haveCards !== wantCards || wantSection !== Boolean(myPanelOf(grid))) renderGrid(grid, surfaces);
  }
  void injectAll(grids);
}

export function startPluginPanelsEntry() {
  void getConfig().then((c) => { if (c?.features?.pluginPanelsEntry === false) return; bootPluginPanelsEntry(); }).catch(() => bootPluginPanelsEntry());
}

function bootPluginPanelsEntry() {
  ensureMypStyle();
  // 配置读到后重画一次：枚举面板比读配置先完成时，卡片是按空配置画的，已加进「我的面板」的面板会先出现在「打开」里
  void getConfig().then((c) => { cfgMirror = c; refreshAll(); }).catch(() => { /* 宿主不在时用空配置 */ });
  onConfigChanged(() => {
    void getConfig(true).then((c) => {
      cfgMirror = c;
      refreshAll();
    }).catch(() => { /* ignore */ });
  });
  const scheduleInject = scheduleOnce(tryInject, 300);
  const obs = new MutationObserver(() => scheduleInject());
  obs.observe(document.body, { childList: true, subtree: true });
  setInterval(tryInject, 5000); // 兜底轮询（网格被 React 换掉后自愈）
}
