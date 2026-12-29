// 项目菜单增强：侧边栏项目分区的菜单里加两项——「打开文件夹」（用系统的文件管理器打开项目目录）、
// 「复制路径」。右键菜单和项目行右侧「…」的下拉菜单用的是同一批菜单项，两种菜单都加。
// 菜单项的样子照官方的「编辑项目」那一项克隆（类名沿用，自动跟随主题），插在它后面。
// 项目路径由后台按项目编号从 ZCode 的项目记录里查，只给本机项目；打开哪个目录由后台决定，
// 页面不能让它打开任意目录。
import { getConfig, onConfigChanged, rpc, scheduleOnce } from '../core.js';
import { showToast } from '../ui.js';

const MARK = 'data-zcper-project-item';
const MENU_SEL = '[role="menu"]';
const PROJECT_ITEM_SEL = '[data-testid^="virtual-project-"]';
const ROW_REMEMBER_MS = 5000;

let enabled = true;
let lastRow = null; // 最近一次被右键（或点了「…」）的项目分区：菜单出现时拿不准归属就用它
let lastRowAt = 0;

const isLocal = (row) => {
  const host = row.getAttribute('data-project-host');
  return host === null || host === 'local';
};

// 菜单出现时，正在打开菜单的那个项目行：Radix 会在被右键的那一行上标 data-state="open"，
// 在「…」按钮上标 aria-expanded="true"。拿不到时用最近一次右键的那一行兜底
function openProjectRow() {
  const trig = document.querySelector(
    '[data-testid="virtual-project-row"][data-state="open"], [data-testid="virtual-project-menu"][aria-expanded="true"], [data-testid="virtual-project-menu"][data-state="open"]',
  );
  const row = trig?.closest('section[data-project-id]');
  if (row) return row;
  return lastRow && Date.now() - lastRowAt < ROW_REMEMBER_MS ? lastRow : null;
}

function closeMenu(menu) {
  menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

const ICON_PATHS = {
  // 文件夹
  open: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'],
  // 两张叠着的纸
  copy: ['M8 8V6a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2', 'M4 10a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z'],
};

// 官方那一项里写文字的元素：最里面、没有子元素、文字非空的那一个
function labelElement(item) {
  const candidates = [...item.querySelectorAll('span, div, p')].filter((el) => !el.children.length && (el.textContent || '').trim());
  return candidates.at(-1) || null;
}

function makeItem(anchor, key, label, onClick) {
  const el = anchor.cloneNode(true);
  // 这几个是 Radix 管键盘导航用的，克隆件不参与，免得打乱上下键的顺序
  for (const a of ['id', 'data-testid', 'data-highlighted', 'data-radix-collection-item', 'tabindex', 'aria-disabled']) el.removeAttribute(a);
  el.setAttribute(MARK, key);
  el.setAttribute('role', 'menuitem');
  const svg = el.querySelector('svg');
  if (svg) {
    for (const c of [...svg.children]) c.remove();
    for (const d of ICON_PATHS[key]) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
  }
  const text = labelElement(el);
  if (text) text.textContent = label;
  else el.textContent = label;
  el.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return el;
}

async function rootsOf(row) {
  const id = row.getAttribute('data-project-id') || '';
  const res = await rpc(`/zcode/project-roots?projectId=${encodeURIComponent(id)}`).catch(() => null);
  return Array.isArray(res?.roots) ? res.roots : [];
}

async function openFolder(row) {
  const res = await rpc('/action/open-project-folder', { method: 'POST', body: { projectId: row.getAttribute('data-project-id') } }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
  if (!res?.ok) showToast(res?.error || '没能打开文件夹');
}

// 剪贴板：优先用标准接口；页面没有剪贴板权限时退回老办法
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const input = document.createElement('textarea');
    input.value = text;
    input.setAttribute('readonly', '');
    input.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.append(input);
    input.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    input.remove();
    return ok;
  }
}

async function copyPath(row) {
  const roots = await rootsOf(row);
  if (!roots.length) {
    showToast('没有查到这个项目的文件夹路径');
    return;
  }
  const ok = await copyText(roots.map((r) => r.path).join('\n'));
  if (!ok) {
    showToast('复制失败：页面没有剪贴板权限');
    return;
  }
  showToast(roots.length > 1 ? `已复制 ${roots.length} 个项目路径` : '已复制项目路径');
}

function handleMenu(menu) {
  if (menu.querySelector(`[${MARK}]`) || !menu.querySelector(PROJECT_ITEM_SEL)) return; // 已加过，或者不是项目菜单
  const row = openProjectRow();
  if (!row || !isLocal(row)) return;
  const anchor = menu.querySelector('[data-testid="virtual-project-edit"]') || [...menu.querySelectorAll('[role="menuitem"]')].at(-1);
  if (!anchor) return;
  const open = makeItem(anchor, 'open', '打开文件夹', () => {
    closeMenu(menu);
    void openFolder(row);
  });
  const copy = makeItem(anchor, 'copy', '复制路径', () => {
    closeMenu(menu);
    void copyPath(row);
  });
  anchor.after(open, copy);
  // 路径不急着取：菜单先出来，取到后写进悬停提示（项目有多个目录时在这里能看全）
  void rootsOf(row).then((roots) => {
    if (!roots.length || !open.isConnected) return;
    const tip = roots.map((r) => r.path).join('\n');
    open.title = `用系统的文件管理器打开${roots.length > 1 ? '主目录' : ''}：${roots[0].path}`;
    copy.title = `复制到剪贴板：\n${tip}`;
  });
}

function scanMenus() {
  if (!enabled) return;
  for (const menu of document.querySelectorAll(MENU_SEL)) handleMenu(menu);
}

const scheduleScan = scheduleOnce(scanMenus, 60);

export function startProjectMenu() {
  const apply = (cfg) => {
    enabled = cfg?.features?.projectMenu !== false;
  };
  void getConfig().then(apply).catch(() => { /* 用默认 */ });
  onConfigChanged(() => {
    void getConfig(true).then(apply).catch(() => { /* ignore */ });
  });
  // 记住被右键的项目分区和被点了「…」的那一行
  document.addEventListener('contextmenu', (e) => {
    const row = e.target instanceof Element ? e.target.closest('section[data-project-id]') : null;
    if (row) {
      lastRow = row;
      lastRowAt = Date.now();
    }
  }, true);
  document.addEventListener('pointerdown', (e) => {
    if (!(e.target instanceof Element) || !e.target.closest('[data-testid="virtual-project-menu"]')) return;
    const row = e.target.closest('section[data-project-id]');
    if (row) {
      lastRow = row;
      lastRowAt = Date.now();
    }
  }, true);
  new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true });
}
