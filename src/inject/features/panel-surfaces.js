// 面板枚举与打开的共享模块：插件面板入口、提示词增强、智能继续、账号套餐额度显示共用。
// 仪表盘的「打开面板」组件（widgets/plugin-panel.js）自带一份同样的实现，不导入本文件。
// 机制（fiber 找 bridge/open 函数）移植自 duanluan/zcode-pro（Apache-2.0）。
// 打开面板必须挂在某个会话上：优先当前选中会话，其次侧栏最后一行。

// openSidePane 源码里的日志串（4.2.1 已验证存在），用于从 Context Provider 定位
const OPEN_FN_MARK = '打开插件 UI';

function eachFiber(visit) {
  const rootEl = document.getElementById('root');
  const key = rootEl && Object.keys(rootEl).find((k) => k.startsWith('__reactContainer$'));
  if (!key) return;
  let visited = 0;
  const walk = (f) => {
    if (!f || visited > 200000) return false;
    visited++;
    if (visit(f)) return true;
    return walk(f.child) || walk(f.sibling);
  };
  walk(rootEl[key]);
}

let containerMissAt = 0;
// 应用把全部后台服务（usageStatsService、pluginUiBridgeService 等）放在同一个对象里，
// 经组件树很靠上的一个上下文下发。沿组件树找到这个对象；找不到时一分钟内不再重找。
export function findServiceContainer() {
  if (containerMissAt && Date.now() - containerMissAt < 60000) return null;
  let holder = null;
  const seen = new Set();
  const scan = (o, depth) => {
    if (!o || typeof o !== 'object' || seen.has(o) || holder || depth > 6) return;
    seen.add(o);
    if (typeof o.pluginUiBridgeService === 'object' && o.pluginUiBridgeService) {
      holder = o;
      return;
    }
    for (const v of Object.values(o)) {
      if (v && typeof v === 'object') scan(v, depth + 1);
    }
  };
  eachFiber((f) => {
    for (const hookStore of [f.memoizedProps, f.memoizedState]) {
      if (!hookStore || typeof hookStore !== 'object') continue;
      scan(hookStore, 0);
      if (holder) return true;
    }
    return false;
  });
  if (!holder) containerMissAt = Date.now();
  return holder;
}

export function findBridge() {
  const svc = findServiceContainer()?.pluginUiBridgeService;
  return svc && typeof svc === 'object' ? svc : null;
}

export function sessionScope() {
  const rows = [...document.querySelectorAll('[data-task-item-key]')];
  const cur = rows.find((e) => `${e.className}`.includes('bg-selected')) || rows[rows.length - 1];
  const key = cur ? cur.getAttribute('data-task-item-key') : '';
  if (!key) return null;
  const i = key.lastIndexOf(':');
  return i > 0 ? { workspacePath: key.slice(0, i), sessionId: key.slice(i + 1) } : null;
}

export function findOpenSidePane() {
  let found = null;
  eachFiber((f) => {
    const et = f.elementType;
    if (et && typeof et === 'object' && typeof et.$$typeof === 'symbol'
      && String(et.$$typeof).includes('react.context')) {
      const val = f.memoizedProps && f.memoizedProps.value;
      if (typeof val === 'function' && val.toString().includes(OPEN_FN_MARK)) {
        found = val;
        return true;
      }
    }
    return false;
  });
  return found;
}

export function surfaceTitle(s) {
  const title = s.title;
  if (typeof title === 'string' && title) return title;
  if (title && typeof title === 'object') {
    return title.zh || title['zh-CN'] || title.en || Object.values(title)[0] || '';
  }
  return s.pluginName || s.id;
}

export function openSurface(surface, scope) {
  const sc = scope || sessionScope();
  if (!sc) throw new Error('需要一个会话才能打开插件面板');
  const open = findOpenSidePane();
  if (!open) throw new Error('找不到打开面板的应用接口');
  const title = surfaceTitle(surface);
  open({
    parentSessionId: sc.sessionId,
    pluginId: surface.pluginId,
    surfaceId: surface.id,
    serverName: surface.server,
    resourceUri: surface.resourceUri,
    remoteSessionId: null,
    title,
    workspacePath: sc.workspacePath,
  });
  return title;
}
