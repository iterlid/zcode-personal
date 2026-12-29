// 侧边栏「个人面板」入口：加在原生 新建任务/自动化/插件市场 同一组里。
// 做法：克隆原生行（继承全部样式类与图标槽），替换文字与图标，绑定打开个人面板（配置）；
// React 重渲染冲掉后由观察器补挂。不碰原生行为：克隆行移出原位置文案，互不影响。
import { getConfig, scheduleOnce } from '../core.js';

const MARK = 'data-zcper-entry';
const ENTRY_TEXT = '个人面板';
// lucide layout-dashboard 同款路径（与原生图标描边风格一致）。设置页里的入口用的是同一个
export const DASH_ICON = '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="12" rx="1"/>';


function findAnchorRow() {
  // 锚点行：优先插件市场，回退新建任务。行容器从文字 span 向上爬（内容层 → 行层）
  for (const text of ['插件市场', '新建任务']) {
    for (const el of document.querySelectorAll('span')) {
      if ((el.textContent || '').trim() !== text) continue;
      let hop = el.parentElement;
      for (let i = 0; i < 4 && hop; i++) {
        if (String(hop.className).includes('h-8')) return hop;
        hop = hop.parentElement;
      }
    }
  }
  return null;
}

function buildEntryRow(anchorRow) {
  const row = anchorRow.cloneNode(true);
  row.removeAttribute('data-testid');
  row.setAttribute(MARK, '1');
  row.removeAttribute('id');
  // 文案替换：克隆行里的 truncate 文字 span
  const label = row.querySelector('span.truncate') || row.querySelector('span');
  if (label) label.textContent = ENTRY_TEXT;
  // 去掉克隆来的快捷键角标（如 Ctrl+N）——个人面板没有全局快捷键位
  for (const el of [...row.querySelectorAll('span, kbd, div')]) {
    if (el.children.length === 0 && /^(Ctrl|⌘|⌥)\+?[A-Z]?$/i.test((el.textContent || '').trim())) el.remove();
  }
  // 图标替换成仪表盘图形（保留原生 svg 的描边风格）
  const svg = row.querySelector('svg');
  if (svg) {
    svg.innerHTML = DASH_ICON;
    svg.setAttribute('viewBox', '0 0 24 24');
  }
  row.title = '打开个人面板（配置）';
  row.addEventListener('click', (e) => {
    e.stopPropagation();
    window.__zcperPersonalPanel?.open?.();
  });
  return row;
}

function attach() {
  const anchor = findAnchorRow();
  if (!anchor) return;
  const parent = anchor.parentElement;
  if (parent.querySelector(`[${MARK}]`)) return; // 已挂载（重渲染未冲掉就不动）
  const row = buildEntryRow(anchor);
  // 插入位置：锚点行（插件市场或新建任务）之后，与原生入口同组
  anchor.insertAdjacentElement('afterend', row);
}

// 页面变动频繁时也要挂得上：第一次变动后 300 毫秒必执行，后续变动不推迟
const scheduleAttach = scheduleOnce(attach, 300);

export function startPanelEntry() {
  void getConfig().then((c) => { if (c?.features?.panelEntry === false) return; bootPanelEntry(); }).catch(() => bootPanelEntry());
}

function bootPanelEntry() {
  const obs = new MutationObserver(() => {
    const parent = document.querySelector(`[${MARK}]`)?.parentElement;
    const anchor = findAnchorRow();
    if (!anchor) return;
    // 锚点变了（视图切换）或标记被冲掉：重新挂
    if (!parent || parent !== anchor.parentElement) scheduleAttach();
  });
  obs.observe(document.body, { childList: true, subtree: true });
  scheduleAttach();
}
