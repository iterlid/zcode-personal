// 注入标志：个人版激活时，在侧栏头像右下角显示一个小绿点。
// 后台服务（启动器里的辅助服务）没在跑时变成红点并说明怎么恢复——
// 那种情况下配置、额度、签到全都取不到数据，必须让人一眼看出来。
// 纯提示用途，不拦截任何点击；配置 features.badge 设为 false 可关掉。
// React 重渲染会换掉头像节点，定时补挂保持标记常在。
import { getConfig, onConfigChanged } from '../core.js';
import { ensureStyle } from '../ui.js';

let el = null;
let timer = 0;
let helperDown = false;

const TITLE_OK = 'zcode-personal 已注入';
const TITLE_DOWN = 'zcode-personal 后台服务未连接：配置、额度、签到暂时不可用。重新运行 zcode-personal 启动器即可恢复，不用退出 ZCode';

// 定位头像宿主：Tailwind 的 group/avatar 容器（相对定位，角标挂它上面）
function findAvatarHost() {
  return document.querySelector('[class*="group/avatar"]') || null;
}

function applyState() {
  if (!el) return;
  el.classList.toggle('zcper-avatar-down', helperDown);
  el.title = helperDown ? TITLE_DOWN : TITLE_OK;
}

function attach() {
  if (el && el.isConnected) return;
  const host = findAvatarHost();
  if (!host) return;
  el = document.createElement('div');
  el.id = 'zcper-avatar-mark';
  applyState();
  host.append(el);
}

function render(cfg) {
  const enabled = cfg?.features?.badge !== false;
  if (!enabled) {
    el?.remove();
    el = null;
    clearInterval(timer);
    return;
  }
  attach();
}

export function startBadge() {
  ensureStyle();
  window.addEventListener('zcper:helper-down', () => {
    helperDown = true;
    applyState();
  });
  window.addEventListener('zcper:helper-up', () => {
    helperDown = false;
    applyState();
  });
  void getConfig().then(render).catch(() => attach()); // 宿主不在时按默认开启处理
  onConfigChanged(() => {
    void getConfig(true).then(render).catch(() => { /* ignore */ });
  });
  timer = setInterval(attach, 2500); // 重渲染后自动补挂
}
