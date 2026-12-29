// 个人面板：配置对话框，照 ZCode 设置页的排法——左边是分类（MiniMax 签到、功能开关、额度源、接续参数），
// 右边是当前这一类的设置，打开时先显示签到。
// 日常配置入口：侧栏「个人面板」入口与环状弹窗的「设置 >」按钮都直达这里。
// 内容和 ZCode 设置页里的「个人面板」分组是同一份渲染（settings-view.js）；仪表盘（alt+d）过渡期保留。
import { h } from '../core.js';
import { bindReload, renderSettingsView } from './settings-view.js';

const STYLE_ID = '__zcper_pp_style__';

const PANEL_CSS = `
.zcper-pp-overlay {
  position: fixed; inset: 0; z-index: 2147483000;
  display: flex; align-items: center; justify-content: center; padding: 24px;
  background: rgba(0, 0, 0, 0.38);
}
.zcper-pp-overlay:focus { outline: none; }
/* 颜色变量只用应用真实定义的名字。面板是浮层：底色、字色、标题栏取浮层那一组，
   没有时才用写死的浅色兜底。此前写的 --color-background-primary 这些名字应用里并没有，
   真机上一直是兜底色在生效，深色主题下顶部两个按钮成了白底浅字（2026-12-25 用户指出） */
.zcper-pp-card {
  display: flex; flex-direction: column;
  width: min(780px, 94vw); height: min(560px, 86vh); /* 高度固定：切换分类时面板不跳动 */
  border-radius: 12px; overflow: hidden;
  color: var(--color-foreground, #1f2328);
  background: var(--color-popover, #ffffff);
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.28));
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.25);
}
.zcper-pp-head {
  display: flex; align-items: center; gap: 8px; flex: none;
  padding: 12px 16px;
  background: var(--color-popover-header, var(--color-panel, #f6f7f9));
  border-bottom: 1px solid var(--color-border, rgba(128, 128, 128, 0.25));
}
.zcper-pp-title { flex: 1; min-width: 0; margin: 0; font-size: 15px; font-weight: 600; }
/* 顶部的两个按钮：半透明灰底加边框，深浅主题下都成立；悬停时底色加重 */
.zcper-pp-close {
  appearance: none; cursor: pointer; padding: 5px 12px; border-radius: 6px; font-size: 12px;
  color: inherit;
  background: rgba(128, 128, 128, 0.14);
  border: 1px solid var(--color-border, rgba(128, 128, 128, 0.35));
}
.zcper-pp-close:hover { background: rgba(128, 128, 128, 0.24); }
.zcper-pp-close:disabled { opacity: 0.6; cursor: default; }
/* 正文是两栏（分类、当前分类，各自的滚动在 settings-view.js 里）；高度随面板，自己不滚动 */
.zcper-pp-body { flex: 1; min-height: 0; display: flex; overflow: hidden; }
/* 遮罩在深色主题下再深一些 */
.theme-zai-dark .zcper-pp-overlay,
.dark .zcper-pp-overlay { background: rgba(0, 0, 0, 0.58); }
`;

function ensurePpStyle() {
  let el = document.getElementById(STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    (document.head || document.documentElement).append(el);
    el.textContent = PANEL_CSS;
  }
}

let overlayEl = null;
let lastFocus = null;
let view = null; // 设置视图的句柄：关面板时取消它对额度和配置变更的订阅

// 重新加载增强：让启动器重新读取 dist/inject.js 并刷新页面（注入代次加一，页面自己刷新）。
// 改完构建后点这里就能生效，不用退出 ZCode。
function reloadButton() {
  const btn = h('button', { class: 'zcper-pp-close', text: '重新加载增强', title: '读取最新构建的脚本并刷新界面（当前没发出去的输入会丢失）' });
  bindReload(
    btn,
    () => { btn.disabled = true; btn.textContent = '正在重新加载…'; },
    (msg) => { btn.disabled = false; btn.textContent = msg ? `重新加载失败：${msg}` : '重新加载失败'; },
  );
  return btn;
}

export function openPersonalPanel() {
  if (overlayEl) return;
  ensurePpStyle();
  lastFocus = document.activeElement;
  const body = h('div', { class: 'zcper-pp-body' });
  const closeBtn = h('button', { class: 'zcper-pp-close', text: '关闭' });
  closeBtn.addEventListener('click', closePersonalPanel);
  const head = h('div', { class: 'zcper-pp-head' }, [
    h('h2', { class: 'zcper-pp-title', text: '个人面板' }),
    reloadButton(),
    closeBtn,
  ]);
  const card = h('div', {
    class: 'zcper-pp-card',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '个人面板',
  }, [head, body]);
  overlayEl = h('div', { class: 'zcper-pp-overlay', tabindex: '-1' }, [card]);
  (document.body || document.documentElement).append(overlayEl);
  try { overlayEl.focus({ preventScroll: true }); } catch { /* 忽略焦点失败 */ }
  view = renderSettingsView(body);
}

export function closePersonalPanel() {
  const active = document.activeElement;
  if (overlayEl && active && overlayEl.contains(active) && typeof active.blur === 'function') {
    try { active.blur(); } catch { /* 忽略失焦失败 */ }
  }
  view?.stop();
  view = null;
  overlayEl?.remove();
  overlayEl = null;
  const restore = lastFocus;
  lastFocus = null;
  if (restore && restore.isConnected && typeof restore.focus === 'function') {
    try { restore.focus({ preventScroll: true }); } catch { /* 忽略焦点恢复失败 */ }
  }
}

function onKeydown(ev) {
  if (!overlayEl) return;
  if (ev.key === 'Escape' || ev.key === 'Esc') {
    ev.preventDefault();
    ev.stopPropagation();
    closePersonalPanel();
  }
}

export function startPersonalPanel() {
  ensurePpStyle();
  document.addEventListener('keydown', onKeydown, true);
  // 联调钩子：侧栏入口、弹窗按钮与无头验证都从这里打开
  window.__zcperPersonalPanel = {
    open: openPersonalPanel,
    close: closePersonalPanel,
    isOpen: () => Boolean(overlayEl),
  };
}
