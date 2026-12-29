// 自有 UI 基建：全局样式（固定 id 的 style 标签）与 toast。
// 样式原则（沿用 zcode-pro 的做法）：自有元素一律 zcper- 前缀；颜色用 var(--color-xxx, 字面量兜底)
// 跟随应用主题；明暗分叉写在 .theme-zai-dark / .dark 双选择器里。
// 变量名必须是应用真实定义的（在真机页面样式表里查得到）：应用主色是 primary、字色是 foreground、
// 浮层底色是 popover、输入框是 input、次级文字是 foreground-subtle、危险操作是 destructive，
// 某种底色上配什么字色由成对的 xxx-foreground 给出。自起的名字取不到值，真机上只会落到兜底色，
// 而兜底色只按一种主题写（2026-12-25 个人面板的按钮在深色主题下白底浅字，就是这么来的）。

const BASE_CSS = `
#zcper-avatar-mark {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--color-success, #34a853);
  border: 2px solid var(--color-sidebar, var(--color-background, #1e2026));
  pointer-events: auto;
  z-index: 10;
}
/* 后台服务没在跑时标志变红：配置、额度、签到都取不到数据，一眼能看出要重新运行启动器 */
#zcper-avatar-mark.zcper-avatar-down {
  background: var(--color-danger, #e5534b);
}
/* 操作按钮（签到、使用重置卡）：弹窗与仪表盘卡片共用，两段确认时变橙色。
   绿底、橙底上配什么字色由应用给（浅色主题是白字，深色主题下绿和橙更亮，配的是黑字），不写死 */
.zcper-act-btn {
  appearance: none; cursor: pointer; padding: 2px 10px; border-radius: 6px; font-size: 12px; line-height: 19.5px;
  color: var(--color-foreground, inherit);
  background: rgba(128,128,128,0.14);
  border: 1px solid var(--color-border, rgba(128,128,128,0.25));
}
.zcper-act-btn:hover { background: rgba(128,128,128,0.26); }
.zcper-act-btn.primary {
  color: var(--color-success-foreground, #fff);
  background: var(--color-success, #34a853); border-color: transparent;
}
.zcper-act-btn.confirm {
  color: var(--color-warning-foreground, #fff);
  background: var(--color-warning, #d97706); border-color: transparent;
}
.zcper-act-btn:disabled { opacity: 0.6; cursor: default; }
.zcper-act-result { font-size: 12px; color: var(--color-foreground-subtle, #9aa0aa); }
.zcper-act-result.ok { color: var(--color-success, #2da44e); }
.zcper-act-result.err { color: var(--color-destructive, #d93025); }
.zcper-toast {
  position: fixed;
  left: 50%;
  bottom: 64px;
  transform: translateX(-50%);
  z-index: 2147483600;
  max-width: 70vw;
  padding: 8px 14px;
  border-radius: 8px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--color-foreground, #e6e6e6);
  background: var(--color-menu, #23252b);
  border: 1px solid var(--color-border, rgba(128,128,128,0.3));
  box-shadow: 0 4px 16px rgba(0,0,0,0.25);
}
`;

let styleEl = null;

export function ensureStyle() {
  if (styleEl && styleEl.isConnected) return styleEl;
  styleEl = document.getElementById('__zcper_style__');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = '__zcper_style__';
    (document.head || document.documentElement).append(styleEl);
    styleEl.textContent = BASE_CSS;
  }
  return styleEl;
}

export function showToast(text, ms = 2600) {
  ensureStyle();
  const el = document.createElement('div');
  el.className = 'zcper-toast';
  el.textContent = text;
  document.body.append(el);
  setTimeout(() => el.remove(), ms);
}
