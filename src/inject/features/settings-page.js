// ZCode 设置页左侧导航里的「个人面板」分组。
// 应用（4.2.1）的设置页没有给第三方留扩展位置：导航项、内容区、搜索索引都写在应用自己的代码里。
// 做法与侧栏入口、「打开」页的卡片相同：照原生的分组和导航项克隆，在导航最后放一个「个人面板」分组，
// 里面每一项是一个分类（MiniMax 签到、功能开关、额度源、接续参数、维护）。点一项，右侧内容换成这一类的设置页；
// 点回原生分区、从搜索框跳到别的分区、关掉设置页，这三种情况都还原。原生分区在底下保持挂载，只是不显示。
//
// 设置页的结构（应用 4.2.1，2026-12-25 从应用包里读出来的）：
//   div[data-testid="settings-page"][data-active-section="分区编号"]
//     aside > nav > div.space-y-4 > div[role="group"][aria-labelledby="settings-sidebar-group-分组编号"] > 标题、若干导航项
//     section[data-settings-content-frame] > div[data-settings-panel-frame] > div > [div.h-12（面包屑，标题栏拖拽区）, main]
// 导航项：button[data-settings-section-nav="分区编号"]，选中时带 aria-current="page"。
// 设置搜索的索引是应用代码里写死的，搜不到这些项。
// 分组的折叠由 settings-nav-fold.js 统一处理，它按 aria-labelledby 认分组，这里的分组也照这个规矩起编号。
import { getConfig, h, scheduleOnce } from '../core.js';
import { crumbSeparator, dressNavItem, mountSection, openSettingsController, PAGE_CLS, SETTINGS_SECTIONS, setNavActive } from './settings-view.js';

const STYLE_ID = '__zcper_settings_page_style__';
const ROOT_SEL = '[data-testid="settings-page"]';
const NAV_ITEM_SEL = 'button[data-settings-section-nav]'; // 原生导航项（我们的项不带这个属性）
const GROUP_SEL = 'div[role="group"]';
const GROUP_ATTR = 'data-zcper-settings-group';
const ITEM_ATTR = 'data-zcper-nav-item'; // 我们的导航项；个人面板对话框里的分类项也是这个标记
const PAGE_ATTR = 'data-zcper-settings-page';
const ACTIVE_ATTR = 'data-zcper-settings-active';
// 我们选中的那一类。settings-nav-fold.js 据此让「个人面板」分组保持展开
const SECTION_ATTR = 'data-zcper-settings-section';
const CRUMB_ATTR = 'data-zcper-settings-crumb';
const GROUP_ID = 'zcper'; // 分组编号：aria-labelledby 是 settings-sidebar-group-zcper
const GROUP_LABEL = '个人面板';

// 只在我们的一项选中的那段时间生效。应用把工具类放在样式层里，这里不进层，所以不用提高优先级就能盖过它们
const PAGE_CSS = `
[${ACTIVE_ATTR}] [data-settings-panel-frame] main > :not([${PAGE_ATTR}]) { display: none; }
[${ACTIVE_ATTR}] [data-settings-panel-frame] nav[aria-label]:not([${CRUMB_ATTR}]) { display: none; }
[${ACTIVE_ATTR}] nav ${NAV_ITEM_SEL}[aria-current="page"] {
  background-color: transparent;
  color: var(--color-remote-foreground-muted, var(--color-foreground-subtle, inherit));
}
`;

let pageStyle = null;
function ensurePageStyle() {
  if (pageStyle?.isConnected) return;
  document.getElementById(STYLE_ID)?.remove(); // 换了新一代构建时替换旧样式
  pageStyle = document.createElement('style');
  pageStyle.id = STYLE_ID;
  pageStyle.textContent = PAGE_CSS;
  (document.head || document.documentElement).append(pageStyle);
}

// 我们的一项选中的那段时间里的状态
let st = null; // { root, nativeSection, section, group, page, ctl, mounted, crumb }
let boundNav = null; // 挂了点击监听的那个导航

// 设置页可能关着还留在页面里（只是不显示）：只认显示着的那个
function findRoot() {
  for (const root of document.querySelectorAll(ROOT_SEL)) {
    if (root.getClientRects().length) return root;
  }
  return null;
}

// 克隆出来的节点带着原生那一组的属性（分组编号、折叠模块加的标记），逐个去掉
const DROP_ATTRS = ['id', 'role', 'tabindex', 'aria-labelledby', 'aria-expanded', 'aria-current', 'aria-describedby', 'data-state', 'data-testid', 'data-zcper-folded', 'data-zcper-group', 'data-zcper-fold-title'];
function strip(el, attrs) {
  for (const a of attrs) el.removeAttribute(a);
  return el;
}

// 「个人面板」分组：容器和标题克隆最后一个原生分组的（窄栏下只显示图标、分组之间的分隔都跟着原生走），
// 里面的项克隆原生导航项
function buildGroup(nav) {
  const wrap = nav.querySelector(':scope > .space-y-4');
  const nativeGroups = wrap ? [...wrap.querySelectorAll(`:scope > ${GROUP_SEL}`)] : [];
  const template = nav.querySelector(NAV_ITEM_SEL);
  if (!wrap || !template || !nativeGroups.length) return null; // 结构和应用里读到的不一样，不放
  const last = nativeGroups[nativeGroups.length - 1];
  const titleId = `settings-sidebar-group-${GROUP_ID}`;
  const group = strip(last.cloneNode(false), DROP_ATTRS);
  group.setAttribute('role', 'group');
  group.setAttribute('aria-labelledby', titleId);
  group.setAttribute(GROUP_ATTR, '1');
  const title = last.firstElementChild?.cloneNode(false) || h('div');
  strip(title, DROP_ATTRS);
  title.id = titleId;
  title.textContent = GROUP_LABEL;
  group.append(title);
  for (const section of SETTINGS_SECTIONS) {
    const item = strip(template.cloneNode(true), [...DROP_ATTRS, 'data-settings-section-nav']);
    item.setAttribute(ITEM_ATTR, section.id);
    dressNavItem(item, section);
    setNavActive(item, false);
    item.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      activate(section.id);
    });
    group.append(item);
  }
  return group;
}

// 点了任何一个原生导航项：撤掉我们的页面。挂在捕获阶段，应用自己的跳转照常进行。
// 只认导航项：点分组标题（收起、展开那一组）不算
function onNavClick(ev) {
  if (st && ev.target.closest?.(NAV_ITEM_SEL)) deactivate();
}

// 保证导航最后有我们的分组。返回 { group, main, bar }
function ensureGroup(root) {
  const nav = root.querySelector('aside nav');
  if (!nav) return null;
  if (boundNav !== nav) {
    boundNav?.removeEventListener('click', onNavClick, true);
    nav.addEventListener('click', onNavClick, true);
    boundNav = nav;
  }
  const wrap = nav.querySelector(':scope > .space-y-4');
  let group = wrap?.querySelector(`:scope > [${GROUP_ATTR}]`) || null;
  if (!group || group.querySelectorAll(`:scope > [${ITEM_ATTR}]`).length !== SETTINGS_SECTIONS.length) {
    group?.remove(); // 应用重绘后项不全了：整个重做
    group = buildGroup(nav);
    if (!group) return null;
    wrap.append(group);
  } else if (wrap.lastElementChild !== group) {
    wrap.append(group); // 应用重排了分组，把我们的分组挪回最后
  }
  const main = root.querySelector('[data-settings-panel-frame] main');
  return { group, main, bar: main?.previousElementSibling || null };
}

function deactivate() {
  const s = st;
  st = null;
  if (!s) return;
  s.mounted?.stop();
  s.ctl.stop();
  s.page.remove();
  s.crumb?.remove();
  if (s.group.isConnected) for (const item of s.group.querySelectorAll(`:scope > [${ITEM_ATTR}]`)) setNavActive(item, false);
  if (s.root.isConnected) {
    s.root.removeAttribute(ACTIVE_ATTR);
    s.root.removeAttribute(SECTION_ATTR);
  }
}

// 显示我们的一类：导航里对应的项选中，右侧换成这一页，标题栏换成「个人面板 › 这一类」
function activate(id) {
  if (st) deactivate(); // 已经显示着我们的一页：先撤掉它（切到另一类、或被冲掉后重画都会走到这里）
  const root = findRoot();
  const p = root ? ensureGroup(root) : null;
  if (!p?.main) return;
  const section = SETTINGS_SECTIONS.find((x) => x.id === id) || SETTINGS_SECTIONS[0];
  root.setAttribute(ACTIVE_ATTR, '1');
  root.setAttribute(SECTION_ATTR, section.id);
  for (const item of p.group.querySelectorAll(`:scope > [${ITEM_ATTR}]`)) setNavActive(item, item.getAttribute(ITEM_ATTR) === section.id);
  const page = h('div', { class: PAGE_CLS, [PAGE_ATTR]: section.id });
  p.main.append(page);
  const ctl = openSettingsController();
  st = { root, nativeSection: root.getAttribute('data-active-section'), section: section.id, group: p.group, page, ctl, mounted: null, crumb: null };
  void ctl.ready().then(() => {
    if (st?.page !== page) return ctl.stop(); // 读取期间已经切走或关掉了
    st.mounted = mountSection(page, section.id, ctl, { page: true });
  }).catch((err) => {
    console.warn('[zcper] 设置页里的「个人面板」没有画出来:', err?.message || err);
    if (st?.page === page) page.append(h('div', { class: 'mt-2 max-w-2xl text-ui-base text-foreground-subtle', text: '配置读取失败' }));
  });
  // 标题栏原来的位置放我们自己的面包屑。原生那条不显示、不占位置（标题栏的高度由外面那一行定），
  // 这一条不接收鼠标事件，拖动窗口照旧
  const barInner = p.bar?.firstElementChild;
  if (barInner) {
    const crumb = h('nav', { 'aria-label': GROUP_LABEL, class: 'pointer-events-none flex h-full min-w-0 items-center overflow-hidden px-2.5', [CRUMB_ATTR]: '1' }, [
      h('ol', { class: 'flex min-w-0 items-center gap-0 overflow-hidden text-ui-base/relaxed' }, [
        h('li', { class: 'flex min-w-0 items-center gap-0' }, [h('span', { class: 'truncate text-foreground-subtle', text: GROUP_LABEL })]),
        h('li', { class: 'flex min-w-0 items-center gap-0' }, [crumbSeparator(), h('span', { 'aria-current': 'page', class: 'truncate px-2 text-foreground', text: section.label })]),
      ]),
    ]);
    barInner.append(crumb);
    st.crumb = crumb;
  }
  p.main.scrollTop = 0;
}

// 分区变了（搜索框里选了一项、面包屑里点了返回）就还原。属性的变动上面监听节点增删的观察器看不到，
// 所以给设置页根元素单独挂一个，设置页一出现就挂上（由 sync 调用）
let attrRoot = null;
const attrObs = new MutationObserver(() => {
  if (st && attrRoot && attrRoot.getAttribute('data-active-section') !== st.nativeSection) deactivate();
});
function watchRoot(root) {
  if (root === attrRoot) return;
  attrRoot = root;
  attrObs.disconnect();
  attrObs.observe(root, { attributes: true, attributeFilter: ['data-active-section'] });
}

// 自检：设置页在就保证分组在；我们的一项选着的时候分组或页面被应用重绘冲掉的话重画；设置页关掉了就清状态
function sync() {
  const root = findRoot();
  if (!root) {
    if (st) deactivate(); // 设置页关了（或藏起来了）
    return;
  }
  watchRoot(root);
  const p = ensureGroup(root);
  if (!p) return;
  if (st) {
    const intact = st.group === p.group && st.page.isConnected && st.group.querySelectorAll(`:scope > [${ITEM_ATTR}]`).length === SETTINGS_SECTIONS.length;
    if (!intact) activate(st.section); // activate 会先撤掉现在的，再按原来那一类重新显示
  } else {
    root.removeAttribute(ACTIVE_ATTR); // 上一次没来得及清理的标记
    root.removeAttribute(SECTION_ATTR);
  }
}

export function startSettingsPage() {
  void getConfig().then((c) => { if (c?.features?.settingsEntry !== false) bootSettingsPage(); }).catch(() => bootSettingsPage());
}

function bootSettingsPage() {
  ensurePageStyle();
  const scheduleSync = scheduleOnce(sync, 300);
  new MutationObserver(() => scheduleSync()).observe(document.body, { childList: true, subtree: true });
  setInterval(sync, 5000); // 兜底轮询（导航被应用换掉后自愈）
}
