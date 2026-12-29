// 插件面板卡片：把 ZCode 插件的面板挂进仪表盘网格。
// 两种模式（存 item.data.mode，选择面板后可切换）：
// - launcher（默认）：卡片按钮走官方 openSidePane 在侧边面板打开，与插件市场"打开"同一条路径；
// - embed：先经官方路径打开（让应用创建沙箱实例），随后取侧边面板里 iframe 的沙箱地址，
//   在卡片内嵌一个同地址的 iframe。embed 依赖官方实例可多视图访问，属实验性，失败自动降级。
// 枚举与打开机制参考 duanluan/zcode-pro 的 newtab-panels.js（Apache-2.0）：面板清单来自
// React fiber 里的 pluginUiBridgeService.listSurfaces，打开函数从 Context Provider 按日志串挖出。
import { h } from '../../core.js';
import { registerWidget } from '../dashboard.js';

const STYLE_ID = '__zcper_panel_style__';

const PANEL_CSS = `
.zcper-panel { display: flex; flex-direction: column; height: 100%; font-size: 12px; }
.zcper-panel-info { color: var(--color-text-secondary, #8a8f99); line-height: 1.6; }
.zcper-panel-row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
.zcper-panel-btn {
  appearance: none; cursor: pointer; padding: 5px 12px; border-radius: 6px; font-size: 12px;
  color: var(--color-text-primary, inherit);
  background: var(--color-background-secondary, rgba(128,128,128,0.14));
  border: 1px solid var(--color-border, rgba(128,128,128,0.25));
}
.zcper-panel-btn:hover { background: var(--color-hover, rgba(128,128,128,0.24)); }
.zcper-panel-btn:disabled { opacity: 0.6; cursor: default; }
.zcper-panel-frame-wrap { position: relative; flex: 1; min-height: 0; margin-top: 8px; border-radius: 8px; overflow: hidden; border: 1px solid var(--color-border, rgba(128,128,128,0.2)); }
.zcper-panel-frame-wrap iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
.zcper-panel-error { color: var(--color-danger, #d93025); margin-top: 8px; line-height: 1.6; }
`;

function ensurePanelStyle() {
  let el = document.getElementById(STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    (document.head || document.documentElement).append(el);
    el.textContent = PANEL_CSS;
  }
}

// ---------------------------------------------------------------------------
// React fiber 工具（参考 zcode-pro 的实现，遍历上限防卡死）
// ---------------------------------------------------------------------------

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

// 打开插件面板的函数：Context Provider 的 value，源码里带这条日志串（4.2.1 验证过仍在）
const OPEN_FN_MARK = '打开插件 UI';

function findOpenSidePane() {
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

// 面板清单服务；找不到时记退避，60 秒内不重复全树扫描
let bridgeMissAt = 0;
function findBridge() {
  if (bridgeMissAt && Date.now() - bridgeMissAt < 60000) return null;
  let holder = null;
  const seen = new Set();
  const scan = (o) => {
    if (!o || typeof o !== 'object' || seen.has(o) || holder) return;
    seen.add(o);
    if (typeof o.pluginUiBridgeService === 'object' && o.pluginUiBridgeService) {
      holder = o.pluginUiBridgeService;
      return;
    }
    for (const v of Object.values(o)) {
      if (v && typeof v === 'object') scan(v);
    }
  };
  eachFiber((f) => {
    for (const hookStore of [f.memoizedProps, f.memoizedState]) {
      if (!hookStore || typeof hookStore !== 'object') continue;
      scan(hookStore);
      if (holder) return true;
    }
    return false;
  });
  if (!holder) bridgeMissAt = Date.now();
  return holder;
}

// 打开面板要挂在某个会话上：优先当前选中的侧栏会话行，其次最后一行
function sessionScope() {
  const rows = [...document.querySelectorAll('[data-task-item-key]')];
  const current = rows.find((e) => `${e.className}`.includes('bg-selected')) || rows[rows.length - 1];
  const key = current ? current.getAttribute('data-task-item-key') : '';
  if (!key) return null;
  const i = key.lastIndexOf(':');
  return i > 0 ? { workspacePath: key.slice(0, i), sessionId: key.slice(i + 1) } : null;
}

function surfaceTitle(s) {
  const title = s.title;
  if (typeof title === 'string' && title) return title;
  if (title && typeof title === 'object') {
    const zh = title.zh || title['zh-CN'] || title.zhCN || title['zh-cn'];
    if (zh) return zh;
    return title.en || Object.values(title)[0] || '';
  }
  return s.pluginName || s.id || '未命名面板';
}

// ---------------------------------------------------------------------------
// 枚举与打开
// ---------------------------------------------------------------------------

async function listSurfaces() {
  const scope = sessionScope();
  if (!scope) throw new Error('侧栏里需要一个会话才能列出插件面板');
  const bridge = findBridge();
  if (!bridge) throw new Error('找不到插件清单接口（应用可能还没就绪）');
  const list = await bridge.listSurfaces({ workspacePath: scope.workspacePath });
  return Array.isArray(list) ? list : [];
}

function openSurface(surface) {
  const scope = sessionScope();
  const open = findOpenSidePane();
  if (!open) throw new Error('找不到打开面板的应用接口');
  if (!scope) throw new Error('需要一个会话才能打开插件面板');
  const title = surfaceTitle(surface);
  open({
    parentSessionId: scope.sessionId,
    pluginId: surface.pluginId,
    surfaceId: surface.id,
    serverName: surface.server,
    resourceUri: surface.resourceUri,
    remoteSessionId: null,
    title,
    workspacePath: scope.workspacePath,
  });
  return title;
}

// 官方打开后侧边面板会出现沙箱 iframe，取它的地址用于嵌入
function waitForSandboxUrl(timeoutMs = 8000) {
  return new Promise((resolve) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const frames = [...document.querySelectorAll('iframe[src^="zcode-sandbox://plugin-"]')];
      const el = frames[frames.length - 1];
      if (el && el.getAttribute('src')) {
        clearInterval(timer);
        resolve(el.getAttribute('src'));
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        resolve(null);
      }
    }, 300);
  });
}

function toSurfaceData(s) {
  return {
    title: surfaceTitle(s),
    surfaceId: s.id,
    pluginId: s.pluginId || '',
    pluginName: s.pluginName || '',
    server: s.server || '',
    resourceUri: s.resourceUri || '',
  };
}

// ---------------------------------------------------------------------------
// 组件
// ---------------------------------------------------------------------------

function chooseButton(body, item, ctx, label) {
  const btn = h('button', { class: 'zcper-panel-btn', text: label || '选择面板…' });
  btn.addEventListener('click', () => {
    btn.disabled = true;
    btn.textContent = '正在获取面板列表…';
    listSurfaces()
      .then((surfaces) => {
        // 二级选择复用起一个简易下拉，避免依赖仪表盘内部菜单
        const picker = h('div', { class: 'zcper-panel-picker' });
        for (const s of surfaces) {
          const opt = h('button', { class: 'zcper-panel-btn', text: `${surfaceTitle(s)}${s.pluginName ? ` · ${s.pluginName}` : ''}` });
          opt.addEventListener('click', () => {
            item.data = { ...toSurfaceData(s), mode: 'launcher' };
            ctx?.save?.();
            btn.disabled = false;
            renderBody(body, item, ctx);
          });
          picker.append(opt);
        }
        if (!surfaces.length) picker.append(h('div', { class: 'zcper-panel-error', text: '当前会话没有已注册的插件面板' }));
        body.querySelector('.zcper-panel-picker')?.remove();
        body.append(picker);
        btn.disabled = false;
        btn.textContent = '重新选择…';
      })
      .catch((err) => {
        btn.disabled = false;
        btn.textContent = label || '选择面板…';
        body.querySelector('.zcper-panel-error')?.remove();
        body.append(h('div', { class: 'zcper-panel-error', text: err.message }));
      });
  });
  return btn;
}

function embedFrame(body, item, ctx) {
  const wrap = h('div', { class: 'zcper-panel-frame-wrap' });
  const frame = h('iframe', { src: item.data.sandboxUrl, title: item.data.title || '插件面板' });
  wrap.append(frame);
  const bar = h('div', { class: 'zcper-panel-row' }, [
    h('button', {
      class: 'zcper-panel-btn',
      text: '重新加载',
      onclick: () => { frame.src = item.data.sandboxUrl; },
    }),
    h('button', {
      class: 'zcper-panel-btn',
      text: '改为侧边打开',
      onclick: () => {
        item.data.mode = 'launcher';
        delete item.data.sandboxUrl;
        ctx?.save?.();
        renderBody(body, item, ctx);
      },
    }),
  ]);
  body.append(wrap, bar);
}

function renderBody(body, item, ctx) {
  ensurePanelStyle();
  body.classList.add('zcper-panel');
  body.replaceChildren();
  const data = item.data || {};
  if (!data.surfaceId) {
    body.append(
      h('div', { class: 'zcper-panel-info', text: '选择一个插件面板挂进这张卡片。打开面板需要侧栏里有至少一个会话。' }),
      h('div', { class: 'zcper-panel-row' }, [chooseButton(body, item, ctx)]),
    );
    return;
  }
  body.append(h('div', { class: 'zcper-panel-info', text: `${data.title}${data.pluginName ? ` · ${data.pluginName}` : ''}` }));

  if (data.mode === 'embed' && data.sandboxUrl) {
    embedFrame(body, item, ctx);
    return;
  }

  const openBtn = h('button', { class: 'zcper-panel-btn', text: '在侧边面板打开' });
  openBtn.addEventListener('click', () => {
    openBtn.disabled = true;
    try {
      openSurface(data);
    } catch (err) {
      body.querySelector('.zcper-panel-error')?.remove();
      body.append(h('div', { class: 'zcper-panel-error', text: err.message }));
    } finally {
      openBtn.disabled = false;
    }
  });
  const embedBtn = h('button', { class: 'zcper-panel-btn', text: '嵌入到卡片' });
  embedBtn.addEventListener('click', () => {
    embedBtn.disabled = true;
    embedBtn.textContent = '正在嵌入…';
    try {
      openSurface(data);
    } catch (err) {
      embedBtn.disabled = false;
      embedBtn.textContent = '嵌入到卡片';
      body.querySelector('.zcper-panel-error')?.remove();
      body.append(h('div', { class: 'zcper-panel-error', text: err.message }));
      return;
    }
    void waitForSandboxUrl().then((url) => {
      if (url) {
        item.data = { ...data, mode: 'embed', sandboxUrl: url };
        ctx?.save?.();
        renderBody(body, item, ctx);
      } else {
        // 没取到沙箱地址就保持侧边打开模式：面板其实已经打开了
        embedBtn.disabled = false;
        embedBtn.textContent = '嵌入到卡片';
        body.querySelector('.zcper-panel-error')?.remove();
        body.append(h('div', { class: 'zcper-panel-error', text: '未能取到面板界面地址，面板已在侧边面板打开' }));
      }
    });
  });
  const changeBtn = chooseButton(body, item, ctx, '换一个面板');
  body.append(h('div', { class: 'zcper-panel-row' }, [openBtn, embedBtn, changeBtn]));
}

registerWidget('plugin-panel', {
  title: '插件面板',
  w: 6,
  h: 6,
  // 添加菜单走异步二级列表；从卡片里"换一个面板"走同样的列表
  pick: async () => {
    const surfaces = await listSurfaces();
    return surfaces.map((s) => ({
      label: `${surfaceTitle(s)}${s.pluginName ? ` · ${s.pluginName}` : ''}`,
      data: { ...toSurfaceData(s), mode: 'launcher' },
    }));
  },
  render(body, item, ctx) {
    renderBody(body, item, ctx);
  },
});
