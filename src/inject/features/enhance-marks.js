// 标出增强元素：打开后，本项目加到界面上的元素都描一圈虚线边，并写出它在「功能开关」里的名字；
// 没描边的都是 ZCode 原生的。只画标记，不改任何功能的行为。
// 默认关闭，由 features.enhanceMarks 控制，改动即时生效。
// 描边由样式表照选择器画：不动各功能的节点，克隆原生节点的功能也就不会把标记带到克隆件上。
// 名字标签画在单独的一层里，不占位置；放不下标签的小元素（链接、小圆点、图标按钮）只描边，
// 鼠标停上去才出名字。
import { getConfig, h, onConfigChanged } from '../core.js';
import { FEATURE_DEFS } from './settings-view.js';

const STYLE_ID = '__zcper_marks_style__';
const ON_ATTR = 'data-zcper-marks'; // 挂在 <html> 上，样式表照它决定画不画描边
const NAME_OF = Object.fromEntries(FEATURE_DEFS.map(([key, label]) => [key, label]));

// 要标的元素：选择器 → 功能开关里的键，名字取那里的；功能开关里没有的（个人面板对话框）直接写名字。
// 第三个值给 true 的是铺满窗口的元素：描边画在里侧，画在外侧会落到窗口外面
const TARGETS = [
  ['#zcper-avatar-mark', 'badge'],
  ['.zcper-pp-overlay', '个人面板', true],
  ['.zcper-dash-overlay', 'dashboard', true],
  ['[data-zcper-ctxpop]', 'contextPop'],
  ['.zcper-ctxpop-speed', 'sessionSpeed'],
  ['[data-zcper-entry]', 'panelEntry'],
  ['[data-zcper-settings-group]', 'settingsEntry'],
  ['[data-zcper-settings-page]', 'settingsEntry'],
  ['[data-zcper-settings-crumb]', 'settingsEntry'],
  ['[data-zcper-fold-title]', 'settingsNavFold'],
  ['[data-zcper-panel]', 'pluginPanelsEntry'],
  ['[data-zcper-pinned-panel]', 'pluginPanelsEntry'],
  ['[data-zcper-mypanel]', 'pluginPanelsEntry'],
  ['[data-zcper-card-acts]', 'pluginCuration'],
  ['[data-zcper-hidden-bar]', 'pluginCuration'],
  ['[data-zcper-pinned-plugin]', 'pluginCuration'],
  ['[data-zcper-hidden-plugin]', 'pluginCuration'],
  ['[data-zcper-project-item]', 'projectMenu'],
  ['[data-zcper-prompt-enhance]', 'promptEnhance'],
  ['[data-zcper-provider-models]', 'providerModels'],
  ['[data-zcper-provider-models-list]', 'providerModels'],
  ['[data-zcper-smart]', 'sessionFailover'],
  ['.zcper-smart-pop', 'sessionFailover'],
  ['[data-zcper-session-link]', 'sessionLinks'],
].map(([sel, key, inset]) => ({ sel, name: NAME_OF[key] || key, inset: Boolean(inset) }));
const ALL_SEL = TARGETS.map((t) => t.sel).join(', ');

const MARK_CSS = `
${TARGETS.map((t) => `html[${ON_ATTR}] ${t.sel} { outline: 1.5px dashed var(--color-warning, #d97706); outline-offset: ${t.inset ? -4 : 2}px; }`).join('\n')}
/* 标签层：铺满窗口、不接收鼠标事件，压在弹窗之上、提示条之下 */
.zcper-marks-layer { position: fixed; inset: 0; z-index: 2147483000; pointer-events: none; overflow: hidden; }
.zcper-marks-tag {
  position: absolute; left: 0; top: 0; max-width: 280px; padding: 0 6px; border-radius: 4px;
  font-size: 11px; line-height: 16px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  color: var(--color-warning-foreground, #fff); background: var(--color-warning, #d97706);
}
`;

let layer = null; // 标签层，里面是各个元素的标签和一个跟着鼠标走的标签
let hoverTag = null;
let observer = null;
let timer = 0;
let raf = 0;
const tags = new Map(); // 标到的元素 → { el: 标签, w、h: 标签自身的大小 }

function ensureMarksStyle() {
  document.getElementById(STYLE_ID)?.remove(); // 换了新一代构建时替换旧样式
  const el = document.createElement('style');
  el.id = STYLE_ID;
  (document.head || document.documentElement).append(el);
  el.textContent = MARK_CSS;
  return el;
}

function nameOf(el) {
  for (const t of TARGETS) if (el.matches(t.sel)) return t.name; // 一个元素带几个标记时只标一次，按表里的先后
  return null;
}

function mountLayer() {
  if (layer?.isConnected) return;
  layer = h('div', { class: 'zcper-marks-layer' });
  hoverTag = h('div', { class: 'zcper-marks-tag', hidden: '' });
  layer.append(hoverTag);
  document.body.append(layer);
}

function sync() {
  raf = 0;
  if (!document.documentElement.hasAttribute(ON_ATTR)) return;
  mountLayer();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const seen = new Set();
  for (const el of document.querySelectorAll(ALL_SEL)) {
    const name = nameOf(el);
    if (!name) continue;
    const r = el.getBoundingClientRect();
    // 不在窗口里的、没画出来的（收起着的、透明度为零的悬停按钮）不标
    if (r.width < 1 || r.height < 1 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true })) continue;
    seen.add(el);
    let t = tags.get(el);
    if (!t) {
      t = { el: h('div', { class: 'zcper-marks-tag' }), w: 0, h: 0 };
      layer.append(t.el);
      tags.set(el, t);
    }
    if (t.el.textContent !== name) {
      // 文字变了才量一次大小：标签藏起来以后量到的是 0
      t.el.textContent = name;
      t.el.hidden = false;
      t.w = t.el.offsetWidth;
      t.h = t.el.offsetHeight;
    }
    // 标签比元素还宽、或快和元素一样高：放进去会把它整个盖住。只描边，鼠标停上去才出名字
    t.el.hidden = t.w + 8 > r.width || t.h + 4 > r.height;
    t.el.style.transform = `translate(${Math.round(r.left + 2)}px, ${Math.round(r.top + 2)}px)`;
  }
  for (const [el, t] of tags) {
    if (seen.has(el)) continue;
    t.el.remove();
    tags.delete(el);
  }
}

function schedule() {
  if (raf) return;
  raf = requestAnimationFrame(sync);
}

// 鼠标停到只描边的元素上：名字跟在鼠标旁边
function onPointerOver(ev) {
  const el = ev.target instanceof Element ? ev.target.closest(ALL_SEL) : null;
  const t = el ? tags.get(el) : null;
  if (!t?.el.hidden) {
    hoverTag.hidden = true;
    return;
  }
  hoverTag.textContent = t.el.textContent;
  hoverTag.hidden = false;
  const x = Math.max(0, Math.min(ev.clientX + 12, window.innerWidth - hoverTag.offsetWidth - 4));
  const y = Math.max(0, Math.min(ev.clientY + 16, window.innerHeight - hoverTag.offsetHeight - 4));
  hoverTag.style.transform = `translate(${x}px, ${y}px)`;
}

function startWatch() {
  if (observer) return;
  observer = new MutationObserver(schedule);
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
  window.addEventListener('resize', schedule);
  document.addEventListener('scroll', schedule, true);
  // 弹窗、菜单带过渡动画进场：位置要到动画结束才定下来
  document.addEventListener('transitionend', schedule, true);
  document.addEventListener('animationend', schedule, true);
  document.addEventListener('pointerover', onPointerOver, true);
  timer = setInterval(schedule, 600); // 悬停按钮浮现这类只改类名的变化不产生节点变动，定时补看
  schedule();
}

function stopWatch() {
  observer?.disconnect();
  observer = null;
  clearInterval(timer);
  cancelAnimationFrame(raf);
  raf = 0;
  window.removeEventListener('resize', schedule);
  document.removeEventListener('scroll', schedule, true);
  document.removeEventListener('transitionend', schedule, true);
  document.removeEventListener('animationend', schedule, true);
  document.removeEventListener('pointerover', onPointerOver, true);
  layer?.remove();
  layer = null;
  hoverTag = null;
  tags.clear();
}

function render(cfg) {
  const on = cfg?.features?.enhanceMarks === true; // 默认关闭：只有明确设为 true 才标
  document.documentElement.toggleAttribute(ON_ATTR, on);
  if (on) startWatch();
  else stopWatch();
}

export function startEnhanceMarks() {
  ensureMarksStyle();
  void getConfig().then(render).catch(() => { /* 宿主不在时保持关闭 */ });
  onConfigChanged(() => {
    void getConfig(true).then(render).catch(() => { /* ignore */ });
  });
}
