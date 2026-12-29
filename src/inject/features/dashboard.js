// 自由仪表盘页：快捷键唤出的全屏覆盖层，组件按 12 列网格摆放。
// 覆盖层在打开时创建，关闭时整体移除；布局存配置 dashboard.layout，变更防抖后写回。
import { debounce, getConfig, h, onConfigChanged, saveConfigPatch } from '../core.js';
import { showToast } from '../ui.js';

// 样式放在功能模块自带的固定 id 标签里：这段 CSS 只服务仪表盘，和全局 ui.js 分开维护。
const STYLE_ID = '__zcper_dash_style__';
const GRID_COLS = 12;
const WIDGET_MIN_W = 1;
const WIDGET_MAX_W = 12;
const WIDGET_MIN_H = 2;
const WIDGET_MAX_H = 12;
const SAVE_DEBOUNCE_MS = 800;
const DEFAULT_SHORTCUT = 'alt+d';

const DASH_CSS = `
.zcper-dash-overlay,
.zcper-dash-overlay * {
  box-sizing: border-box;
}
.zcper-dash-overlay {
  position: fixed;
  inset: 0;
  z-index: 2147482000;
  display: flex;
  padding: 24px;
  background: var(--color-overlay-mask, rgba(0, 0, 0, 0.38));
}
.zcper-dash-overlay:focus {
  outline: none;
}
.zcper-dash-panel {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-radius: 12px;
  color: var(--color-text-primary, #1f2328);
  background: var(--color-background-primary, #ffffff);
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.28));
  box-shadow: 0 16px 48px var(--color-shadow, rgba(0, 0, 0, 0.25));
}
.zcper-dash-topbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  padding: 12px 16px;
  background: var(--color-background-secondary, #f6f7f9);
  border-bottom: 1px solid var(--color-border, rgba(128, 128, 128, 0.25));
}
.zcper-dash-title {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--color-text-primary, #1f2328);
}
.zcper-dash-add {
  position: relative;
  display: inline-flex;
}
.zcper-dash-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 7px 12px;
  border-radius: 6px;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.3;
  cursor: pointer;
  color: var(--color-text-primary, #1f2328);
  background: var(--color-background-primary, #ffffff);
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.35));
}
.zcper-dash-btn:hover {
  background: var(--color-background-hover, rgba(128, 128, 128, 0.12));
}
.zcper-dash-btn:focus-visible,
.zcper-dash-menu-item:focus-visible {
  outline: 2px solid var(--color-primary, #2f6feb);
  outline-offset: 1px;
}
.zcper-dash-btn.zcper-dash-btn-active {
  color: var(--color-primary-foreground, #ffffff);
  background: var(--color-primary, #2f6feb);
  border-color: var(--color-primary, #2f6feb);
}
.zcper-dash-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 30;
  display: none;
  flex-direction: column;
  gap: 2px;
  min-width: 160px;
  padding: 6px;
  border-radius: 8px;
  background: var(--color-menu, #ffffff);
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.3));
  box-shadow: 0 8px 24px var(--color-shadow, rgba(0, 0, 0, 0.22));
}
.zcper-dash-menu.zcper-dash-menu-open {
  display: flex;
}
.zcper-dash-menu-item {
  appearance: none;
  display: block;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 5px;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.3;
  text-align: left;
  cursor: pointer;
  color: var(--color-text-primary, #1f2328);
  background: transparent;
}
.zcper-dash-menu-item:hover {
  background: var(--color-background-hover, rgba(128, 128, 128, 0.14));
}
.zcper-dash-menu-empty {
  padding: 8px 10px;
  font-size: 12px;
  color: var(--color-text-secondary, #8a8f99);
}
.zcper-dash-body {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px;
}
.zcper-dash-empty {
  padding: 48px 16px;
  font-size: 13px;
  text-align: center;
  color: var(--color-text-secondary, #8a8f99);
}
.zcper-dash-grid {
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  grid-auto-rows: 88px;
  gap: 12px;
  align-items: stretch;
  min-height: 100%;
}
.zcper-dash-cell {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-radius: 10px;
  background: var(--color-background-secondary, #f6f7f9);
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.25));
}
.zcper-dash-grid.zcper-dash-grid-editing .zcper-dash-cell {
  cursor: grab;
  touch-action: none;
  user-select: none;
  border-style: dashed;
}
.zcper-dash-grid.zcper-dash-grid-editing .zcper-dash-cell-head,
.zcper-dash-grid.zcper-dash-grid-editing .zcper-dash-cell-body {
  pointer-events: none;
}
.zcper-dash-cell.zcper-dash-cell-dragging {
  z-index: 20;
  cursor: grabbing;
  opacity: 0.92;
  box-shadow: 0 10px 28px var(--color-shadow, rgba(0, 0, 0, 0.28));
  will-change: transform;
}
.zcper-dash-cell-head {
  display: flex;
  align-items: center;
  flex: none;
  padding: 8px 10px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--color-text-secondary, #8a8f99);
  border-bottom: 1px solid var(--color-border, rgba(128, 128, 128, 0.18));
}
.zcper-dash-cell-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.zcper-dash-cell-error {
  padding: 10px 12px;
  font-size: 12px;
  color: var(--color-danger, #d1242f);
}
.zcper-dash-resize {
  display: none;
  position: absolute;
  right: 2px;
  bottom: 2px;
  z-index: 5;
  width: 18px;
  height: 18px;
  cursor: nwse-resize;
  touch-action: none;
}
.zcper-dash-grid.zcper-dash-grid-editing .zcper-dash-resize {
  display: block;
}
.zcper-dash-resize::before {
  content: '';
  position: absolute;
  right: 4px;
  bottom: 4px;
  width: 10px;
  height: 10px;
  border-right: 2px solid var(--color-text-secondary, #8a8f99);
  border-bottom: 2px solid var(--color-text-secondary, #8a8f99);
  border-radius: 0 0 2px 0;
}
.zcper-dash-preview {
  z-index: 1;
  border-radius: 10px;
  pointer-events: none;
  border: 2px dashed var(--color-primary, #2f6feb);
  background: var(--color-primary-soft, rgba(47, 111, 235, 0.12));
}
.zcper-dash-preview.zcper-dash-preview-swap {
  border-color: var(--color-warning, #d97706);
  background: var(--color-warning-soft, rgba(217, 119, 6, 0.14));
}
.zcper-dash-note {
  appearance: none;
  display: block;
  flex: 1;
  width: 100%;
  min-height: 0;
  margin: 0;
  padding: 10px 12px;
  border: 0;
  outline: none;
  resize: none;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.6;
  color: var(--color-text-primary, #1f2328);
  background: transparent;
}
.zcper-dash-note::placeholder {
  color: var(--color-text-secondary, #8a8f99);
}
.theme-zai-dark .zcper-dash-overlay,
.dark .zcper-dash-overlay {
  background: var(--color-overlay-mask, rgba(0, 0, 0, 0.58));
}
.theme-zai-dark .zcper-dash-panel,
.dark .zcper-dash-panel {
  color: var(--color-text-primary, #e6e6e6);
  background: var(--color-background-primary, #1e1f22);
  border-color: var(--color-border, rgba(255, 255, 255, 0.16));
  box-shadow: 0 16px 48px var(--color-shadow, rgba(0, 0, 0, 0.55));
}
.theme-zai-dark .zcper-dash-topbar,
.dark .zcper-dash-topbar {
  background: var(--color-background-secondary, #24262c);
}
.theme-zai-dark .zcper-dash-title,
.dark .zcper-dash-title,
.theme-zai-dark .zcper-dash-btn,
.dark .zcper-dash-btn,
.theme-zai-dark .zcper-dash-menu-item,
.dark .zcper-dash-menu-item,
.theme-zai-dark .zcper-dash-note,
.dark .zcper-dash-note {
  color: var(--color-text-primary, #e6e6e6);
}
.theme-zai-dark .zcper-dash-btn,
.dark .zcper-dash-btn {
  background: var(--color-background-primary, #2a2c33);
  border-color: var(--color-border, rgba(255, 255, 255, 0.18));
}
.theme-zai-dark .zcper-dash-btn:hover,
.dark .zcper-dash-btn:hover,
.theme-zai-dark .zcper-dash-menu-item:hover,
.dark .zcper-dash-menu-item:hover {
  background: var(--color-background-hover, rgba(255, 255, 255, 0.1));
}
.theme-zai-dark .zcper-dash-btn.zcper-dash-btn-active,
.dark .zcper-dash-btn.zcper-dash-btn-active {
  color: var(--color-primary-foreground, #ffffff);
  background: var(--color-primary, #3b7bf6);
  border-color: var(--color-primary, #3b7bf6);
}
.theme-zai-dark .zcper-dash-menu,
.dark .zcper-dash-menu {
  background: var(--color-menu, #23252b);
  border-color: var(--color-border, rgba(255, 255, 255, 0.16));
}
.theme-zai-dark .zcper-dash-cell,
.dark .zcper-dash-cell {
  background: var(--color-background-secondary, #24262c);
  border-color: var(--color-border, rgba(255, 255, 255, 0.14));
}
`;

// 组件注册表：type -> { title, w, h, render }。w、h 是新增时的默认跨列跨行数。
const registry = new Map();

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function toInt(value, fallback) {
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

export function registerWidget(type, def) {
  if (typeof type !== 'string' || !type) {
    throw new Error('registerWidget: type 必须是非空字符串');
  }
  if (!def || typeof def.render !== 'function') {
    throw new Error('registerWidget: def.render 必须是函数');
  }
  registry.set(type, {
    title: typeof def.title === 'string' && def.title ? def.title : type,
    w: clamp(toInt(def.w, 4), WIDGET_MIN_W, WIDGET_MAX_W),
    h: clamp(toInt(def.h, 4), WIDGET_MIN_H, WIDGET_MAX_H),
    render: def.render,
    // 异步选择列表（如插件面板要先选哪个面板）：保留给添加菜单走二级列表
    pick: typeof def.pick === 'function' ? def.pick : undefined,
  });
}

// 内置便签组件，证明组件注册与渲染链路可用；内容在输入时同步到 item.data.text，失焦时保存。
registerWidget('note', {
  title: '便签',
  w: 4,
  h: 4,
  render(cellEl, item, ctx) {
    const ta = h('textarea', { class: 'zcper-dash-note', placeholder: '在这里写点东西' });
    ta.value = item.data && typeof item.data.text === 'string' ? item.data.text : '';
    const sync = () => {
      item.data = { ...(item.data || {}), text: ta.value };
    };
    ta.addEventListener('input', sync);
    ta.addEventListener('blur', () => {
      sync();
      ctx?.save?.();
    });
    cellEl.append(ta);
  },
});

// 运行期状态
let overlay = null;
let gridEl = null;
let emptyEl = null;
let addWrapEl = null;
let addBtnEl = null;
let menuEl = null;
let editBtnEl = null;
let menuOpen = false;
let editing = false;
let lastFocus = null;
let cancelGesture = null;
let layout = [];
let shortcut = parseShortcut(DEFAULT_SHORTCUT);
let enabled = true;

function ensureDashStyle() {
  let el = document.getElementById(STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    (document.head || document.documentElement).append(el);
    el.textContent = DASH_CSS;
  }
  return el;
}

// 快捷键解析：格式为「修饰键+主键」，修饰键至少一个，主键是单个字母或数字；统一转小写。
function parseShortcut(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.toLowerCase().split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const key = parts.pop();
  if (!/^[a-z0-9]$/.test(key)) return null;
  const mods = { ctrl: false, alt: false, shift: false, meta: false };
  for (const part of parts) {
    if (part === 'ctrl' || part === 'control') mods.ctrl = true;
    else if (part === 'alt' || part === 'option') mods.alt = true;
    else if (part === 'shift') mods.shift = true;
    else if (part === 'meta' || part === 'cmd' || part === 'command' || part === 'win' || part === 'super') mods.meta = true;
    else return null;
  }
  if (!mods.ctrl && !mods.alt && !mods.shift && !mods.meta) return null;
  return { ...mods, key };
}

function keyMatches(ev, key) {
  const actual = typeof ev.key === 'string' ? ev.key.toLowerCase() : '';
  if (actual === key) return true;
  // Alt、Shift 组合下有些键盘布局的 ev.key 会变成别的字符，用物理键位兜底。
  const code = typeof ev.code === 'string' ? ev.code : '';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase() === key;
  if (/^Digit[0-9]$/.test(code)) return code.slice(5) === key;
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6) === key;
  return false;
}

function matchesShortcut(ev, s) {
  return !!ev.altKey === s.alt &&
    !!ev.ctrlKey === s.ctrl &&
    !!ev.shiftKey === s.shift &&
    !!ev.metaKey === s.meta &&
    keyMatches(ev, s.key);
}

function onKeydown(ev) {
  if (ev.isComposing) return;
  if (overlay && (ev.key === 'Escape' || ev.key === 'Esc')) {
    ev.preventDefault();
    ev.stopPropagation();
    closeDashboard();
    return;
  }
  if (!enabled || !shortcut) return;
  if (!matchesShortcut(ev, shortcut)) return;
  if (ev.repeat) return;
  // 只在命中自己的快捷键时拦截事件，其他按键照常传给 ZCode。
  ev.preventDefault();
  ev.stopPropagation();
  if (overlay) closeDashboard();
  else openDashboard();
}

// 规范化布局数组：数值越界的项夹回有效范围，未知类型的项原样保留（只补 id 与数值字段）。
function normalizeLayout(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const type = typeof entry.type === 'string' ? entry.type : '';
    const def = registry.get(type);
    const w = clamp(toInt(entry.w, def ? def.w : 4), WIDGET_MIN_W, WIDGET_MAX_W);
    const h = clamp(toInt(entry.h, def ? def.h : 4), WIDGET_MIN_H, WIDGET_MAX_H);
    const col = clamp(toInt(entry.col, 1), 1, GRID_COLS - w + 1);
    const row = Math.max(1, toInt(entry.row, 1));
    const id = typeof entry.id === 'string' && entry.id ? entry.id : crypto.randomUUID();
    out.push({ ...entry, id, type, col, row, w, h });
  }
  return out;
}

function cloneLayout() {
  try {
    return JSON.parse(JSON.stringify(layout));
  } catch {
    return layout.map((it) => ({ ...it }));
  }
}

const scheduleSave = debounce(() => {
  saveConfigPatch({ dashboard: { layout: cloneLayout() } }).catch((err) => {
    console.warn('[zcper] 仪表盘布局保存失败:', err);
    showToast('仪表盘布局保存失败');
  });
}, SAVE_DEBOUNCE_MS);

function applyConfig(cfg) {
  const dash = cfg && typeof cfg === 'object' ? cfg.dashboard : null;
  const rawShortcut = dash && typeof dash.shortcut === 'string' ? dash.shortcut : DEFAULT_SHORTCUT;
  shortcut = parseShortcut(rawShortcut);
  enabled = cfg?.features?.dashboard !== false;
  if (!enabled) {
    if (overlay) closeDashboard();
    return;
  }
  const incoming = normalizeLayout(dash && Array.isArray(dash.layout) ? dash.layout : []);
  // 内容没变就不重建 DOM，避免自己保存布局后触发的事件把正在编辑的组件重建一遍。
  if (JSON.stringify(incoming) !== JSON.stringify(layout)) {
    layout = incoming;
    if (overlay) renderGrid();
  }
}

function abortGesture() {
  if (cancelGesture) {
    const fn = cancelGesture;
    cancelGesture = null;
    fn();
  }
}

function findOverlap(cand, excludeId) {
  let best = null;
  let bestArea = 0;
  for (const it of layout) {
    if (it.id === excludeId) continue;
    const ow = Math.min(cand.col + cand.w, it.col + it.w) - Math.max(cand.col, it.col);
    const oh = Math.min(cand.row + cand.h, it.row + it.h) - Math.max(cand.row, it.row);
    if (ow > 0 && oh > 0) {
      const area = ow * oh;
      if (area > bestArea) {
        bestArea = area;
        best = it;
      }
    }
  }
  return best;
}

function gridMetrics(grid) {
  const gridStyle = getComputedStyle(grid);
  const gap = parseFloat(gridStyle.columnGap) || 0;
  const rowHeight = parseFloat(gridStyle.gridAutoRows) || 88;
  const cellWidth = (grid.clientWidth - gap * (GRID_COLS - 1)) / GRID_COLS;
  return { gap, cellWidth, colStep: cellWidth + gap, rowStep: rowHeight + gap };
}

// 拖拽换位：按下后元件跟着指针用 transform 移动，不改变网格定位；网格内显示放置预览。
// 落点压到别的组件时预览显示对方的位置，松开后两个组件互换位置与尺寸；落在空位则只改位置。
function beginDrag(cell, item, ev) {
  if (!editing || ev.button !== 0) return;
  if (ev.target instanceof Element && ev.target.closest('.zcper-dash-resize')) return;
  if (!gridEl) return;
  ev.preventDefault();
  abortGesture();

  const grid = gridEl;
  const { colStep, rowStep } = gridMetrics(grid);
  if (colStep <= 0 || rowStep <= 0) return;
  const gridRect = grid.getBoundingClientRect();
  const cellRect = cell.getBoundingClientRect();
  const startX = ev.clientX;
  const startY = ev.clientY;
  const pointerId = ev.pointerId;
  let lastKey = '';
  let target = null;

  const preview = h('div', { class: 'zcper-dash-preview', 'aria-hidden': 'true' });
  preview.style.display = 'none';
  grid.append(preview);

  const showPreview = (slot, isSwap) => {
    const key = `${slot.col},${slot.row},${slot.w},${slot.h},${isSwap ? 1 : 0}`;
    if (key === lastKey) return;
    lastKey = key;
    preview.style.display = '';
    preview.classList.toggle('zcper-dash-preview-swap', isSwap);
    preview.style.gridColumn = `${slot.col} / span ${slot.w}`;
    preview.style.gridRow = `${slot.row} / span ${slot.h}`;
  };

  const onMove = (e) => {
    if (e.pointerId !== pointerId) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    cell.style.transform = `translate(${dx}px, ${dy}px)`;
    const relLeft = cellRect.left + dx - gridRect.left;
    const relTop = cellRect.top + dy - gridRect.top;
    const col = clamp(Math.round(relLeft / colStep) + 1, 1, GRID_COLS - item.w + 1);
    const row = Math.max(1, Math.round(relTop / rowStep) + 1);
    const cand = { col, row, w: item.w, h: item.h };
    const other = findOverlap(cand, item.id);
    if (other) {
      target = { mode: 'swap', otherId: other.id };
      showPreview(other, true);
    } else {
      target = { mode: 'move', col, row };
      showPreview(cand, false);
    }
  };

  const cleanup = () => {
    cell.removeEventListener('pointermove', onMove);
    cell.removeEventListener('pointerup', onUp);
    cell.removeEventListener('pointercancel', onCancel);
    cell.removeEventListener('lostpointercapture', onCancel);
    try { cell.releasePointerCapture(pointerId); } catch { /* 指针可能已释放 */ }
    preview.remove();
    cell.style.transform = '';
    cell.classList.remove('zcper-dash-cell-dragging');
    if (cancelGesture === cleanup) cancelGesture = null;
  };

  const finish = (commit) => {
    const picked = target;
    cleanup();
    if (!commit || !picked) return;
    if (picked.mode === 'swap') {
      const other = layout.find((it) => it.id === picked.otherId);
      if (!other) return;
      const oldSlot = { col: item.col, row: item.row, w: item.w, h: item.h };
      item.col = other.col;
      item.row = other.row;
      item.w = other.w;
      item.h = other.h;
      other.col = oldSlot.col;
      other.row = oldSlot.row;
      other.w = oldSlot.w;
      other.h = oldSlot.h;
      renderGrid();
      scheduleSave();
    } else if (picked.col !== item.col || picked.row !== item.row) {
      item.col = picked.col;
      item.row = picked.row;
      renderGrid();
      scheduleSave();
    }
  };

  const onUp = (e) => {
    if (e.pointerId === pointerId) finish(true);
  };
  const onCancel = (e) => {
    if (e.pointerId === pointerId) finish(false);
  };

  cell.classList.add('zcper-dash-cell-dragging');
  cell.addEventListener('pointermove', onMove);
  cell.addEventListener('pointerup', onUp);
  cell.addEventListener('pointercancel', onCancel);
  cell.addEventListener('lostpointercapture', onCancel);
  cancelGesture = cleanup;
  try { cell.setPointerCapture(pointerId); } catch { /* 捕获失败时依赖元件内事件 */ }
}

// 缩放：拖右下角手柄按网格步长改 w、h；w 限 1 到 12 且不超出第 12 列，h 限 2 到 12。
function beginResize(cell, handle, item, ev) {
  if (!editing || ev.button !== 0) return;
  ev.preventDefault();
  ev.stopPropagation();
  if (!gridEl) return;
  abortGesture();

  const { colStep, rowStep } = gridMetrics(gridEl);
  if (colStep <= 0 || rowStep <= 0) return;
  const startX = ev.clientX;
  const startY = ev.clientY;
  const pointerId = ev.pointerId;
  const maxW = Math.min(WIDGET_MAX_W, GRID_COLS - item.col + 1);
  let curW = item.w;
  let curH = item.h;

  const onMove = (e) => {
    if (e.pointerId !== pointerId) return;
    const dw = Math.round((e.clientX - startX) / colStep);
    const dh = Math.round((e.clientY - startY) / rowStep);
    const w = clamp(item.w + dw, WIDGET_MIN_W, maxW);
    const h = clamp(item.h + dh, WIDGET_MIN_H, WIDGET_MAX_H);
    if (w === curW && h === curH) return;
    curW = w;
    curH = h;
    cell.style.gridColumn = `${item.col} / span ${curW}`;
    cell.style.gridRow = `${item.row} / span ${curH}`;
  };

  const cleanup = () => {
    handle.removeEventListener('pointermove', onMove);
    handle.removeEventListener('pointerup', onUp);
    handle.removeEventListener('pointercancel', onCancel);
    handle.removeEventListener('lostpointercapture', onCancel);
    try { handle.releasePointerCapture(pointerId); } catch { /* 指针可能已释放 */ }
    if (cancelGesture === cleanup) cancelGesture = null;
  };

  const finish = (commit) => {
    const w = curW;
    const h = curH;
    cleanup();
    if (!commit) {
      cell.style.gridColumn = `${item.col} / span ${item.w}`;
      cell.style.gridRow = `${item.row} / span ${item.h}`;
      return;
    }
    if (w !== item.w || h !== item.h) {
      item.w = w;
      item.h = h;
      renderGrid();
      scheduleSave();
    }
  };

  const onUp = (e) => {
    if (e.pointerId === pointerId) finish(true);
  };
  const onCancel = (e) => {
    if (e.pointerId === pointerId) finish(false);
  };

  handle.addEventListener('pointermove', onMove);
  handle.addEventListener('pointerup', onUp);
  handle.addEventListener('pointercancel', onCancel);
  handle.addEventListener('lostpointercapture', onCancel);
  cancelGesture = cleanup;
  try { handle.setPointerCapture(pointerId); } catch { /* 捕获失败时依赖手柄内事件 */ }
}

function renderGrid() {
  if (!gridEl) return;
  abortGesture();
  gridEl.replaceChildren();
  let rendered = 0;
  for (const item of layout) {
    const def = registry.get(item.type);
    if (!def) continue; // 未知类型跳过渲染，数据仍留在 layout 里，保存时一并写回
    const cell = h('div', {
      class: 'zcper-dash-cell',
      'data-zcper-widget-id': item.id,
      'data-zcper-widget-type': item.type,
    });
    cell.style.gridColumn = `${item.col} / span ${item.w}`;
    cell.style.gridRow = `${item.row} / span ${item.h}`;
    const headTitle = item.data && typeof item.data.title === 'string' && item.data.title ? item.data.title : def.title;
    const head = h('div', { class: 'zcper-dash-cell-head', title: headTitle, text: headTitle });
    const body = h('div', { class: 'zcper-dash-cell-body' });
    try {
      def.render(body, item, { save: scheduleSave });
    } catch (err) {
      console.warn('[zcper] 仪表盘组件渲染失败:', item.type, err);
      body.replaceChildren();
      body.classList.add('zcper-dash-cell-error');
      body.textContent = '组件渲染失败';
    }
    const handle = h('div', { class: 'zcper-dash-resize', title: '拖动调整大小' });
    cell.append(head, body, handle);
    cell.addEventListener('pointerdown', (ev) => beginDrag(cell, item, ev));
    handle.addEventListener('pointerdown', (ev) => beginResize(cell, handle, item, ev));
    gridEl.append(cell);
    rendered++;
  }
  if (emptyEl) emptyEl.hidden = !(rendered === 0 && layout.length === 0);
  gridEl.classList.toggle('zcper-dash-grid-editing', editing);
}

function addWidget(type, data) {
  const def = registry.get(type);
  if (!def || !gridEl) return;
  let nextRow = 1;
  for (const it of layout) nextRow = Math.max(nextRow, it.row + it.h);
  layout.push({
    id: crypto.randomUUID(),
    type,
    col: 1,
    row: nextRow,
    w: def.w,
    h: def.h,
    ...(data && typeof data === 'object' ? { data } : {}),
  });
  renderGrid();
  scheduleSave();
}

function onDocMouseDown(ev) {
  if (addWrapEl && !addWrapEl.contains(ev.target)) closeMenu();
}

function openMenu() {
  if (!menuEl || !addBtnEl) return;
  menuOpen = true;
  menuEl.replaceChildren();
  for (const [type, def] of registry) {
    const item = h('button', {
      class: 'zcper-dash-menu-item',
      type: 'button',
      role: 'menuitem',
      'data-zcper-widget-type': type,
      text: def.title,
    });
    item.addEventListener('click', () => {
      closeMenu();
      // 带异步列表的组件（如插件面板）：先取选择列表，展示二级菜单
      if (typeof def.pick === 'function') void openPickMenu(type, def);
      else addWidget(type);
    });
    menuEl.append(item);
  }
  if (!registry.size) {
    menuEl.append(h('div', { class: 'zcper-dash-menu-empty', text: '没有可添加的组件' }));
  }
  menuEl.classList.add('zcper-dash-menu-open');
  addBtnEl.setAttribute('aria-expanded', 'true');
  document.addEventListener('mousedown', onDocMouseDown, true);
}

function closeMenu() {
  if (!menuOpen) return;
  menuOpen = false;
  menuEl?.classList.remove('zcper-dash-menu-open');
  menuEl?.replaceChildren();
  addBtnEl?.setAttribute('aria-expanded', 'false');
  document.removeEventListener('mousedown', onDocMouseDown, true);
}

// 二级选择菜单：pick 返回 [{label, data}]，点选后带着 data 添加组件
async function openPickMenu(type, def) {
  if (!menuEl || !addBtnEl) return;
  menuOpen = true;
  menuEl.replaceChildren();
  menuEl.classList.add('zcper-dash-menu-open');
  menuEl.append(h('div', { class: 'zcper-dash-menu-empty', text: '正在获取列表…' }));
  document.addEventListener('mousedown', onDocMouseDown, true);
  let choices = null;
  let errorText = '';
  try {
    choices = await def.pick();
  } catch (err) {
    errorText = err?.message || '获取列表失败';
  }
  if (!menuOpen || !menuEl) return; // 等待期间菜单被关掉
  menuEl.replaceChildren();
  if (errorText) {
    menuEl.append(h('div', { class: 'zcper-dash-menu-empty', text: errorText }));
    return;
  }
  if (!choices || !choices.length) {
    menuEl.append(h('div', { class: 'zcper-dash-menu-empty', text: '没有可选的项' }));
    return;
  }
  for (const choice of choices) {
    const it = h('button', {
      class: 'zcper-dash-menu-item',
      type: 'button',
      text: choice.label,
      title: choice.label,
    });
    it.addEventListener('click', () => {
      closeMenu();
      addWidget(type, choice.data);
    });
    menuEl.append(it);
  }
}

function onAddButtonClick(ev) {
  ev.stopPropagation();
  if (menuOpen) closeMenu();
  else openMenu();
}

function toggleEditing() {
  if (!gridEl) return;
  abortGesture();
  closeMenu();
  editing = !editing;
  gridEl.classList.toggle('zcper-dash-grid-editing', editing);
  if (editBtnEl) {
    editBtnEl.textContent = editing ? '完成编辑' : '编辑布局';
    editBtnEl.classList.toggle('zcper-dash-btn-active', editing);
    editBtnEl.setAttribute('aria-pressed', editing ? 'true' : 'false');
  }
}

function buildOverlay() {
  editing = false;
  const title = h('h2', { class: 'zcper-dash-title', text: '仪表盘' });

  addBtnEl = h('button', {
    class: 'zcper-dash-btn zcper-dash-add-btn',
    type: 'button',
    text: '添加组件',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
  });
  menuEl = h('div', { class: 'zcper-dash-menu', role: 'menu' });
  addWrapEl = h('div', { class: 'zcper-dash-add' }, [addBtnEl, menuEl]);
  addBtnEl.addEventListener('click', onAddButtonClick);

  editBtnEl = h('button', {
    class: 'zcper-dash-btn zcper-dash-edit-btn',
    type: 'button',
    text: '编辑布局',
    'aria-pressed': 'false',
  });
  editBtnEl.addEventListener('click', toggleEditing);

  const closeBtn = h('button', { class: 'zcper-dash-btn zcper-dash-close-btn', type: 'button', text: '关闭' });
  closeBtn.addEventListener('click', closeDashboard);

  const topbar = h('div', { class: 'zcper-dash-topbar' }, [title, addWrapEl, editBtnEl, closeBtn]);

  emptyEl = h('div', { class: 'zcper-dash-empty', text: '还没有组件，点击右上角的「添加组件」开始。' });
  gridEl = h('div', { class: 'zcper-dash-grid' });
  const body = h('div', { class: 'zcper-dash-body' }, [emptyEl, gridEl]);
  const panel = h('div', { class: 'zcper-dash-panel' }, [topbar, body]);

  overlay = h('div', {
    class: 'zcper-dash-overlay',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '仪表盘',
    tabindex: '-1',
  }, [panel]);
  (document.body || document.documentElement).append(overlay);
  try { overlay.focus({ preventScroll: true }); } catch { /* 忽略焦点失败 */ }
}

export function openDashboard() {
  if (overlay) return;
  ensureDashStyle();
  lastFocus = document.activeElement;
  buildOverlay();
  renderGrid();
  // 打开时再读一次配置，拿到别的入口最新写入的布局。
  void getConfig().then(applyConfig).catch(() => { /* 宿主不可达时沿用本地布局 */ });
}

export function closeDashboard() {
  abortGesture();
  closeMenu();
  const active = document.activeElement;
  if (overlay && active && overlay.contains(active) && typeof active.blur === 'function') {
    try { active.blur(); } catch { /* 忽略失焦失败 */ }
  }
  overlay?.remove();
  overlay = null;
  gridEl = null;
  emptyEl = null;
  addWrapEl = null;
  addBtnEl = null;
  menuEl = null;
  editBtnEl = null;
  editing = false;
  menuOpen = false;
  const restore = lastFocus;
  lastFocus = null;
  if (restore && restore.isConnected && typeof restore.focus === 'function') {
    try { restore.focus({ preventScroll: true }); } catch { /* 忽略焦点恢复失败 */ }
  }
}

let dashEnabled = true;

export function startDashboard() {
  ensureDashStyle();
  document.addEventListener('keydown', (e) => {
    if (!dashEnabled) return;
    onKeydown(e);
  }, true);
  const refreshEnabled = () => {
    void getConfig(true).then((c) => {
      const on = c?.features?.dashboard !== false;
      if (!on) { closeDashboard(); return; }
      dashEnabled = on;
    }).catch(() => { /* ignore */ });
  };
  void getConfig().then((c) => {
    dashEnabled = c?.features?.dashboard !== false;
    if (!dashEnabled) return;
    void getConfig(true).then(applyConfig).catch(() => { /* ignore */ });
  }).catch(() => { /* ignore */ });
  onConfigChanged(refreshEnabled);
  // 联调钩子：无头验证与调试用，正式功能不依赖
  window.__zcperDashboard = {
    open: openDashboard,
    close: closeDashboard,
    isOpen: () => Boolean(overlay),
  };
}
