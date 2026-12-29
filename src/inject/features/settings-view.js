// 个人面板的设置界面（共享）：几个分类，每个分类是一页设置——标题、一句说明、一张卡片，
// 卡片里一行一项（左边是名称和说明，右边是控件）。
// 两处使用，同一份渲染：
//   个人面板对话框（personal-panel.js）：左边是分类，右边是当前分类；
//   ZCode 设置页（settings-page.js）：左侧导航「个人面板」分组里的每一项是一个分类，右侧是当前分类。
// 样子照应用设置页的写法（应用 4.2.1，2026-12-25 从应用包里读出来的）：分区是「标题、说明、一列卡片」，
// 卡片、条目行、开关、输入框、按钮用的都是应用自己的工具类，主题跟着应用走。
// 折叠只做在左侧导航的分组上（settings-nav-fold.js），右侧不折叠。
// 所有修改经 saveConfigPatch 即时持久化，各功能监听配置变更即时生效。
import { getConfig, h, onConfigChanged, rpc, saveConfigPatch, scheduleOnce } from '../core.js';
import { ensureStyle } from '../ui.js';
import { checkinButton } from './quota-actions.js';
import { getLastQuotaSummary, getQuotaLoadedAt, getQuotaLoadError, loadSummary, subscribeQuotaData } from './widgets/quota.js';

const STYLE_ID = '__zcper_settings_style__';

// lucide 图标的路径。应用导航项里的图标也是这一套（24 格、描边），克隆原生导航项时只换里面的路径
const ICON = {
  calendarCheck: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="m9 16 2 2 4-4"/>',
  toggle: '<rect width="20" height="12" x="2" y="6" rx="6" ry="6"/><circle cx="16" cy="12" r="2"/>',
  database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>',
  sliders: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
};

// 分类，顺序就是导航里的顺序。desc 是这一页标题下面的说明
export const SETTINGS_SECTIONS = [
  { id: 'checkin', label: 'MiniMax 签到', icon: ICON.calendarCheck },
  { id: 'features', label: '功能开关', icon: ICON.toggle, desc: '每项功能都可以单独关闭，改动即时生效。' },
  { id: 'sources', label: '额度源', icon: ICON.database, desc: '每家订阅是一个额度源。当前模型属于哪一家，按提供方的接口地址识别；剩余额度从这一家的接口读取。' },
  { id: 'failover', label: '接续参数', icon: ICON.sliders, desc: '「智能继续」在额度用尽后怎么接续。这里是与订阅有关的全局参数；按会话的开关在输入区旁的「智能继续」按钮里。' },
  { id: 'maintenance', label: '维护', icon: ICON.refresh },
];
const SECTION_BY_ID = Object.fromEntries(SETTINGS_SECTIONS.map((s) => [s.id, s]));

// 应用自己的工具类。标题、卡片、条目行是设置页每个分区都在用的那几段；开关、输入框、按钮是应用里
// 同一种控件的类名（只去掉了用不到的校验出错和文件选择框那几条，并去掉按钮里管图标尺寸的几条）
const CLS = {
  title: 'text-ui-settings-title font-semibold tracking-tight text-foreground lg:text-ui-settings-title-lg',
  titlePlain: 'text-ui-settings-title font-semibold tracking-tight text-foreground', // 对话框里不带随窗口变大的那一档
  intro: 'mt-2 max-w-2xl text-ui-base text-foreground-subtle',
  card: 'group/card flex flex-col gap-4 overflow-hidden rounded-xl border border-border bg-card py-0 text-ui-base/relaxed text-foreground shadow-none',
  cardContent: 'space-y-0 px-0',
  row: 'border-t border-border px-4 py-3 first:border-t-0',
  rowGrid: 'grid items-center gap-4 grid-cols-[minmax(0,1fr)_192px]',
  rowLabel: 'text-ui-base font-medium text-foreground',
  rowDesc: 'mt-1 text-ui-base leading-6 text-foreground-subtle',
  control: 'flex w-full flex-nowrap items-center justify-end gap-2',
  detail: 'mt-3',
  badge: 'inline-flex items-center rounded-md bg-surface px-2.5 py-1 text-ui-sm font-medium text-foreground-subtle',
  switch: 'p-px peer group/switch relative inline-flex shrink-0 items-center rounded-full transition-all outline-none after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:ring-2 focus-visible:ring-input-border-focused/30 aria-invalid:ring-2 aria-invalid:ring-destructive/20 data-[size=default]:h-[18px] data-[size=default]:w-[32px] data-[size=sm]:h-[16px] data-[size=sm]:w-[28px] dark:aria-invalid:ring-destructive/40 data-checked:bg-primary data-unchecked:bg-primary/30 data-disabled:cursor-not-allowed data-disabled:opacity-50',
  switchThumb: 'pointer-events-none block rounded-full bg-primary-foreground ring-0 transition-transform group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3.5 group-data-[size=default]/switch:data-checked:translate-x-[calc(100%-2px)] group-data-[size=sm]/switch:data-checked:translate-x-[calc(100%-2px)] group-data-[size=default]/switch:data-unchecked:translate-x-0 group-data-[size=sm]/switch:data-unchecked:translate-x-0',
  input: 'w-full min-w-0 border border-input-border bg-input text-foreground transition-colors outline-none placeholder:text-foreground-subtlest hover:border-input-border-hover focus-visible:border-input-border-focused focus-visible:bg-input-focused focus-visible:ring-0 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 h-7 rounded-md px-2 py-0.5 text-ui-base md:text-ui-base/relaxed',
  btn: 'group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-ui-base/relaxed whitespace-nowrap transition-colors outline-none select-none disabled:pointer-events-none disabled:opacity-50 h-7 gap-1 px-2 text-ui-base',
  btnPrimary: 'bg-primary text-primary-foreground hover:bg-primary/80',
  btnOutline: 'border-border text-foreground hover:border-border-hover hover:bg-input/50 hover:text-foreground',
  btnGhost: 'text-foreground hover:bg-hover hover:text-foreground',
};

// 应用设置页导航项的类名：基础的一段，加上选中或未选中的一段
export const NAV_ITEM_CLS = {
  base: 'flex h-8 w-full items-center gap-2 rounded-xl px-2.5 text-left transition-colors',
  active: 'bg-surface-hover text-foreground',
  inactive: 'text-remote-foreground-muted hover:bg-surface-hover hover:text-foreground',
};

// 一页设置的外层：zcper-settings 加应用分区的排布（纵向、间隔 32）
export const SECTION_CLS = 'zcper-settings flex flex-col gap-8';
// 设置页里的一页再加应用给每个分区的内边距和最大宽度（对话框里内边距由内容区给）
export const PAGE_CLS = `${SECTION_CLS} mx-auto w-full max-w-4xl px-4 pb-8 pt-0 lg:px-8 lg:pb-10`;

/* 自己写的样式：对话框的两栏、数字项、行内编辑表单。颜色变量只用应用真实定义的名字，取不到才用写死的兜底色 */
const SETTINGS_CSS = `
.zcper-settings { container: zcper-settings / inline-size; font-size: 14px; line-height: 1.625; }
/* 各部分不收缩：对话框的内容区自己就是这个弹性容器，高度受面板限制，内容可收缩的话会被截掉又滚动不了
   （出过这个问题）。内容超高时由内容区滚动 */
.zcper-settings > * { flex: none; }
.zcper-badge { margin-left: 6px; }
/* 「删除」：外观是应用里没有底色的那种按钮，字色用应用的警示色（按钮的字色写在自己的样式里，覆盖工具类） */
.zcper-settings .zcper-btn-danger { color: var(--color-destructive, #e5534b); }
/* 签到那一行：左边状态文字，右边签到按钮（按钮用的是公共的操作按钮样式，这里只把尺寸调成和应用的按钮一样） */
.zcper-checkin-txt.ok { color: var(--color-success, #34a853); }
.zcper-checkin-txt.err { color: var(--color-destructive, #e5534b); }
.zcper-settings .zcper-act-btn { min-height: 28px; padding: 0 10px; border-radius: 6px; font-size: 14px; line-height: 1; }
/* 数字项：输入框占满右侧一列（应用里输入框都是这样），单位写在输入框右内侧 */
.zcper-numbox { position: relative; width: 100%; }
.zcper-numbox input { width: 100%; padding-right: 44px; text-align: left; }
.zcper-numbox input::-webkit-inner-spin-button, .zcper-numbox input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
.zcper-numbox-unit {
  position: absolute; right: 8px; top: 50%; transform: translateY(-50%);
  pointer-events: none; font-size: 12px; line-height: 1;
  color: var(--color-foreground-subtle, #9aa0aa);
}
/* 说明文字单独占一行（没有名称，只有说明） */
.zcper-notes p + p { margin-top: 6px; }
/* 行内编辑表单 */
.zcper-fld { display: grid; grid-template-columns: 104px minmax(0, 1fr); align-items: center; gap: 8px; }
.zcper-fld + .zcper-fld { margin-top: 8px; }
.zcper-fld > span { color: var(--color-foreground-subtle, #9aa0aa); }
.zcper-form-acts { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
/* 对话框：左边是分类，右边是当前分类（各自滚动） */
.zcper-settings-dialog { display: flex; flex: 1; min-height: 0; }
.zcper-settings-nav {
  flex: none; width: 168px; overflow-y: auto;
  display: flex; flex-direction: column; gap: 2px;
  padding: 12px 8px;
  border-right: 1px solid var(--color-border, rgba(128,128,128,0.25));
}
.zcper-settings-pane { flex: 1; min-width: 0; overflow-y: auto; padding: 16px 20px 20px; }
/* 容器窄到放不下两列时（仪表盘的组件等），名称在上、控件在下 */
@container zcper-settings (max-width: 30rem) {
  .zcper-settings .zcper-row-grid { grid-template-columns: minmax(0, 1fr); row-gap: 8px; }
  .zcper-settings .zcper-control { justify-content: flex-start; }
}
`;

let settingsStyle = null;
function ensureSettingsStyle() {
  if (settingsStyle?.isConnected) return;
  document.getElementById(STYLE_ID)?.remove(); // 换了新一代构建时替换旧样式
  settingsStyle = document.createElement('style');
  settingsStyle.id = STYLE_ID;
  settingsStyle.textContent = SETTINGS_CSS;
  (document.head || document.documentElement).append(settingsStyle);
}

// 功能开关定义：key → (标签, 说明)。标出增强元素（enhance-marks.js）照这里的标签写名字
export const FEATURE_DEFS = [
  ['badge', '注入标志', '侧栏头像右下角的小绿点'],
  ['enhanceMarks', '标出增强元素', '打开后，增强加到界面上的元素都描边并写出名字，没描边的是 ZCode 原生的'],
  ['dashboard', '仪表盘', 'alt+d 打开的自由面板（过渡保留）'],
  ['contextPop', '环状图标弹窗增强', '悬停/点击环追加剩余额度区块'],
  ['panelEntry', '侧栏「个人面板」入口', '顶部菜单组里的配置面板入口行'],
  ['settingsEntry', '设置页里的「个人面板」', 'ZCode 设置页左侧导航末尾的分组，里面是这里的各个分类'],
  ['settingsNavFold', '设置页导航分组折叠', '点分组标题收起或展开 ZCode 设置页左侧导航里的各项'],
  ['pluginPanelsEntry', '「打开」页的插件面板', '「打开」里列出第三方插件的面板，可加进「我的面板」'],
  ['pluginCuration', '应用插件推荐编排', '推荐列表的置顶/隐藏编排'],
  ['sessionFailover', '会话级额度策略', '「智能继续」的总开关：会话因额度用完停下时自动继续，每个会话在输入区旁的按钮里各自开关'],
  ['miniMaxQuota', '个人面板里的 MiniMax 签到', '个人面板里的「MiniMax 签到」这一页'],
  ['sessionSpeed', '弹窗里的输出速率', '环状图标弹窗里加一行输出速率（tokens/s），原生模型也加'],
  ['sessionLinks', '会话编号链接', '回答里的会话编号显示成任务名，可点击跳转'],
  ['providerModels', '获取供应商模型', '模型设置里添加模型时，可从供应商拉取模型列表'],
  ['projectMenu', '项目右键菜单增强', '项目菜单里加「打开文件夹」和「复制路径」'],
  ['promptEnhance', '提示词增强', '输入框旁加一个按钮，把提问改写得更完整（用当前会话选的模型）'],
];

function svgIcon(paths, cls) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: cls })) svg.setAttribute(k, v);
  svg.innerHTML = paths;
  return svg;
}

// 导航项：应用设置页导航项的结构（图标位加文字），样子与原生项一致
function navItem(section, active) {
  const item = h('button', { type: 'button', 'aria-label': section.label, 'data-zcper-nav-item': section.id, class: `${NAV_ITEM_CLS.base} ${active ? NAV_ITEM_CLS.active : NAV_ITEM_CLS.inactive}` });
  item.append(
    h('span', { class: 'flex size-4 shrink-0 items-center justify-center text-current' }, [svgIcon(section.icon, 'size-4 text-foreground')]),
    h('span', { class: 'min-w-0 flex-1' }, [h('span', { class: 'flex min-w-0 flex-1 items-center gap-2' }, [h('span', { class: 'truncate text-ui-base text-foreground', text: section.label })])]),
  );
  return item;
}

// 选中或未选中的样子。克隆原生导航项时也用这两段类名（与应用导航项组件里写的一致）
export function setNavActive(item, active) {
  item.classList.remove(...NAV_ITEM_CLS.active.split(' '), ...NAV_ITEM_CLS.inactive.split(' '));
  item.classList.add(...(active ? NAV_ITEM_CLS.active : NAV_ITEM_CLS.inactive).split(' '));
  if (active) item.setAttribute('aria-current', 'page');
  else item.removeAttribute('aria-current');
}

// 给克隆出来的原生导航项换上我们这一项的内容：图标路径、文字、无障碍名称
export function dressNavItem(item, section) {
  const svg = item.querySelector('span svg');
  if (svg) svg.innerHTML = section.icon;
  const label = item.querySelector('span.truncate');
  if (label) label.textContent = section.label;
  item.setAttribute('aria-label', section.label);
  item.setAttribute('title', section.label);
}

// 面包屑里两项之间的箭头（应用面包屑里就是这一个图标）
export function crumbSeparator() {
  return svgIcon(ICON.chevronRight, 'size-3.5 shrink-0 text-foreground-subtlest');
}

// 一项：左边名称和说明，右边控件。hook 用作标记，回归和外部按它找元素
function settingRow(label, desc, control, hook) {
  const row = h('div', { class: CLS.row, 'data-zcper-row': hook || '' });
  row.append(
    h('div', { class: `${CLS.rowGrid} zcper-row-grid` }, [
      h('div', { class: 'min-w-0' }, [
        h('div', { class: CLS.rowLabel }, Array.isArray(label) ? label : [label]),
        desc ? h('div', { class: CLS.rowDesc }, Array.isArray(desc) ? desc : [desc]) : null,
      ]),
      h('div', { class: `${CLS.control} zcper-control` }, Array.isArray(control) ? control : [control]),
    ]),
  );
  return row;
}

// 只有说明文字的一行（卡片末尾的备注）
function notesRow(paras, hook) {
  return h('div', { class: `${CLS.row} text-ui-base leading-6 text-foreground-subtle zcper-notes`, 'data-zcper-row': hook || '' }, paras.map((t) => h('p', { text: t })));
}

function button(text, variantCls, onClick, extra) {
  const b = h('button', { type: 'button', class: `${CLS.btn} ${variantCls}${extra ? ` ${extra}` : ''}`, text });
  b.addEventListener('click', onClick);
  return b;
}

// 应用里设置条目行右侧的那种开关。onToggle(新的取值, 回写函数)：存成功后调回写函数，开关才变色
function switchControl(checked, onToggle, hook) {
  const state = (v) => {
    btn.setAttribute('aria-checked', String(v));
    btn.setAttribute('data-state', v ? 'checked' : 'unchecked');
    thumb.setAttribute('data-state', v ? 'checked' : 'unchecked');
  };
  const btn = h('button', { type: 'button', role: 'switch', 'data-slot': 'switch', 'data-size': 'default', class: CLS.switch, 'data-zcper-switch': hook || '' });
  const thumb = h('span', { 'data-slot': 'switch-thumb', class: CLS.switchThumb });
  btn.append(thumb);
  state(Boolean(checked));
  btn.addEventListener('click', () => onToggle(btn.getAttribute('aria-checked') !== 'true', state));
  return btn;
}

function field(labelText, value, placeholder, onInput) {
  const input = h('input', { type: 'text', class: CLS.input, value: value || '', placeholder: placeholder || '' });
  input.addEventListener('input', () => onInput(input.value.trim()));
  return h('div', { class: 'zcper-fld' }, [h('span', { text: labelText }), input]);
}

// 额度源编辑表单（在这一行下面展开）
function renderSourceEditor(host, src, onSave, onClose) {
  const model = { ...src, pick: { ...(src.pick || {}) } };
  host.append(
    field('显示名', model.name, '', (v) => { model.name = v; }),
    field('渠道匹配', model.match, '界面文字关键字（如 MiniMax）', (v) => { model.match = v; }),
    field('baseURL 匹配', model.baseUrlMatch, 'provider baseURL 包含即命中', (v) => { model.baseUrlMatch = v; }),
  );
  if (model.kind === 'custom') {
    host.append(
      field('接口地址', model.endpoint, 'https://…/quota', (v) => { model.endpoint = v; }),
      field('用量字段', model.pick.used, 'JSON 路径如 data.used', (v) => { model.pick.used = v; }),
      field('总量字段', model.pick.total, 'JSON 路径如 data.total', (v) => { model.pick.total = v; }),
    );
  }
  host.append(h('div', { class: 'zcper-form-acts' }, [
    button('保存', CLS.btnPrimary, () => {
      onSave({ ...model });
      onClose();
    }),
    button('取消', CLS.btnOutline, onClose),
  ]));
}

// 一页设置的外框：标题、说明，下面是一列卡片的位置。返回放卡片的那个节点
function sectionHost(host, section, { page }) {
  const stack = h('div', { class: 'space-y-8' });
  host.append(
    h('div', {}, [
      h('div', { class: 'flex flex-wrap items-center justify-between gap-3' }, [
        h('div', { class: 'flex min-w-0 flex-wrap items-center gap-3' }, [h('h2', { class: page ? CLS.title : CLS.titlePlain, text: section.label })]),
      ]),
      section.desc ? h('p', { class: CLS.intro, text: section.desc }) : null,
    ]),
    stack,
  );
  return stack;
}

// 一张卡片（应用的卡片加它里面的内容层）。返回放行的那个节点
function card(stack) {
  const rows = h('div', { class: CLS.cardContent });
  stack.append(h('div', { class: CLS.card }, [rows]));
  return rows;
}

// 「重新加载增强」：让启动器重新读取 dist/inject.js 并刷新页面（注入代次加一，页面自己刷新）。
// 改完构建后点这里就能生效，不用退出 ZCode。按钮的两个状态由调用方给
export function bindReload(btn, onBusy, onFailed) {
  btn.addEventListener('click', () => {
    onBusy();
    rpc('/action/reload-inject', { method: 'POST' })
      .then((res) => {
        if (res?.ok) return; // 页面马上会被刷新
        onFailed(res?.error);
      })
      .catch((err) => onFailed(err?.message || err));
  });
  return btn;
}

// —— MiniMax 签到 ——
// 签到按钮原来只在 MiniMax 模型的环状弹窗里，模型切到别家时要先切回去才能签。
// 这里的一行不依赖当前模型：状态来自额度汇总（页面开着时每分钟刷新一次），
// 点按钮走本机签到脚本，和弹窗里的签到是同一个按钮、同样的两步确认。
let lastCheckinResult = null; // 刚签完的结果，留一小会儿再换回状态文字
const CHECKIN_RESULT_MS = 10000;

// 签到那一行显示什么：文字，以及现在给不给签到按钮
function checkinState(cfg, summary) {
  const all = cfg()?.quota?.sources || [];
  const source = all.find((x) => x.kind === 'minimax' && x.enabled !== false);
  if (!source) {
    return all.some((x) => x.kind === 'minimax')
      ? { text: 'MiniMax 额度源已停用，在「额度源」里打开后可以签到', act: false }
      : { text: '还没有 MiniMax 额度源，在「额度源」里添加后可以签到', act: false };
  }
  if (!summary) {
    // 整份数据都没读到多半是后台服务连不上，签到请求同样发不出去，所以不给按钮
    const err = getQuotaLoadError();
    return err ? { text: `签到状态读取失败：${err}`, act: false } : { text: '签到状态读取中…', act: false };
  }
  const data = (summary.sources || []).find((x) => x.id === source.id);
  // 只有 MiniMax 这一家没读到（比如余量接口出错）时照样给按钮：签到脚本自己会查状态，当天已签不会重复领
  if (data?.state === 'error') return { text: `签到状态读取失败：${data.error || '原因不明'}`, act: true };
  const ci = data?.checkin;
  // 汇总里还没有这个额度源（刚添加的）时记一笔 missing，由调用方补取一次
  if (!ci) return { text: '签到', act: true, missing: !data };
  return {
    text: `已签 ${ci.claimedDays} 天 · ${ci.todayClaimed ? '今日已领' : ci.todayClaimable ? '今日可领' : '今日不可领'}`,
    act: ci.todayClaimable,
  };
}

// 签到那一行：左边状态文字，右边签到按钮。cfg 是读当前配置的函数（额度源变了这里要跟着变）。
// place 把这一行放进卡片后再画：画的时候要看它还在不在页面上（不在了就停止刷新）。
// 返回 stop，页面切走或关掉后调用，取消订阅
function mountCheckinRow(cfg, place) {
  const text = h('div', { class: `${CLS.rowLabel} zcper-checkin-txt`, 'data-zcper-checkin-text': '1' });
  const controlBox = h('div', { class: `${CLS.control} zcper-control` });
  const row = h('div', { class: CLS.row, 'data-zcper-checkin': '1' }, [h('div', { class: `${CLS.rowGrid} zcper-row-grid` }, [h('div', { class: 'min-w-0' }, [text]), controlBox])]);
  place(row);
  let btn = null;
  let unsub = () => {};
  let resultTimer = 0;
  let refreshed = false;
  const stop = () => {
    clearTimeout(resultTimer);
    unsub();
    unsub = () => {};
  };
  const paint = (summary) => {
    if (!row.isConnected) return stop(); // 这一页已经不在了
    const state = checkinState(cfg, summary);
    const result = lastCheckinResult && Date.now() - lastCheckinResult.at < CHECKIN_RESULT_MS ? lastCheckinResult : null;
    text.textContent = result ? result.text : state.text;
    text.className = `${CLS.rowLabel} zcper-checkin-txt${result ? (result.ok ? ' ok' : ' err') : ''}`;
    // 签成功后显示结果的那几秒不给按钮：额度数据刷新成「今日已领」之前，手里还是签之前的状态。
    // 签失败时按钮照旧留着，可以马上重试
    const want = state.act && !(result && result.ok);
    // 只在要不要按钮变了时增删：状态文字刷新时不重建按钮，免得把确认态冲掉
    if (Boolean(btn) !== want) {
      btn?.remove();
      btn = want
        ? checkinButton((r) => {
          lastCheckinResult = { text: r.text, ok: r.ok, at: Date.now() };
          paint(getLastQuotaSummary());
        })
        : null;
      if (btn) controlBox.append(btn);
    }
    // 结果文字留一小会儿，到点就换回状态文字，不等下一次数据刷新
    clearTimeout(resultTimer);
    if (result) {
      resultTimer = setTimeout(() => {
        if (row.isConnected) paint(getLastQuotaSummary());
      }, result.at + CHECKIN_RESULT_MS - Date.now() + 100);
    }
    // 每次打开这一页只补取一次：万一后台始终不返回这个额度源，不能每次通知都再取
    if (state.missing && !refreshed) {
      refreshed = true;
      void loadSummary(true).catch(() => { /* 读不到时那一行会写明原因 */ });
    }
  };
  unsub = subscribeQuotaData(paint);
  paint(getLastQuotaSummary()); // 手里还没有数据时 subscribeQuotaData 不会回调，这里先画一次「读取中」
  // 手里的额度数据超过 15 秒就算旧的：打开这一页时现取一次，取到后这一行自己更新
  if (Date.now() - getQuotaLoadedAt() >= 15000) void loadSummary(false).catch(() => { /* 同上 */ });
  return stop;
}

// —— 各分类 ——

const SECTIONS = {
  // MiniMax 签到：一行，左边状态文字，右边签到按钮
  checkin: {
    render(host, ctl, opts) {
      const stack = sectionHost(host, SECTION_BY_ID.checkin, opts);
      // 「功能开关」里的「个人面板里的 MiniMax 签到」关掉时这一页只留一句说明
      if (ctl.cfg?.features?.miniMaxQuota === false) {
        card(stack).append(settingRow('签到已关闭', '在「功能开关」里打开「个人面板里的 MiniMax 签到」后，这里可以签到', null, 'checkin-off'));
        return () => {};
      }
      const rows = card(stack);
      return mountCheckinRow(() => ctl.cfg, (row) => rows.append(row));
    },
  },

  features: {
    render(host, ctl, opts, api) {
      const rows = card(sectionHost(host, SECTION_BY_ID.features, opts));
      for (const [key, label, desc] of FEATURE_DEFS) {
        rows.append(settingRow(label, desc, switchControl(ctl.cfg?.features?.[key] !== false, (next, done) => {
          void ctl.save({ features: { [key]: next } }).then((c) => {
            if (!c) return; // 存失败时开关保持原样
            done(next);
            api.touch();
          });
        }, `feature-${key}`), `feature-${key}`));
      }
      return () => {};
    },
  },

  sources: {
    render(host, ctl, opts, api, { openEditorFor } = {}) {
      const rows = card(sectionHost(host, SECTION_BY_ID.sources, opts));
      const sources = ctl.cfg?.quota?.sources || [];
      const saveSources = (next, after) => ctl.save({ quota: { sources: next } }).then((c) => { if (c && after) after(c); return c; });
      // 编辑表单：点「编辑」在这一行下面展开，再点一次收起
      const openEditor = (row, src) => {
        row.querySelector(':scope > .zcper-editor')?.remove();
        const box = h('div', { class: `${CLS.detail} zcper-editor` });
        row.append(box);
        renderSourceEditor(box, src, (nextSrc) => {
          void saveSources(sources.map((x) => (x.id === src.id ? nextSrc : x)), () => api.redraw({}));
        }, () => box.remove());
      };
      sources.forEach((src) => {
        const kindText = src.kind === 'custom' ? '自定义' : 'MiniMax';
        // 类型标签：自定义源都标；MiniMax 源的名称里已经写着 MiniMax 时不重复标
        const showKind = src.kind === 'custom' || !String(src.name || '').includes('MiniMax');
        const row = settingRow(
          [h('span', { text: src.name || src.id }), showKind ? h('span', { class: `${CLS.badge} zcper-badge`, 'data-zcper-kind': src.kind === 'custom' ? 'custom' : 'minimax', text: kindText }) : null],
          src.kind === 'custom' ? `接口地址 ${src.endpoint || '（未填）'}` : `匹配界面文字「${src.match || '—'}」，接口地址含 ${src.baseUrlMatch || '—'}`,
          [
            switchControl(src.enabled !== false, (next, done) => {
              void saveSources(sources.map((x) => (x.id === src.id ? { ...x, enabled: next } : x))).then((c) => {
                if (!c) return;
                done(next);
                api.touch();
              });
            }, `source-${src.id}`),
            button('编辑', CLS.btnOutline, () => openEditor(row, src)),
            button('删除', CLS.btnGhost, () => saveSources(sources.filter((x) => x.id !== src.id), () => api.redraw({})), 'zcper-btn-danger'),
          ],
          `source-${src.id}`,
        );
        rows.append(row);
        // 新添加的自定义源直接展开编辑表单：接口地址是必填的
        if (src.id === openEditorFor) openEditor(row, src);
      });
      rows.append(settingRow(
        '添加额度源',
        'MiniMax 源读取套餐余量并支持签到；自定义源按接口地址取用量和总量',
        [
          button('+ MiniMax 源', CLS.btnOutline, () => saveSources([...sources, { id: `minimax-${Date.now()}`, name: 'MiniMax', kind: 'minimax', enabled: true, region: 'cn', match: 'MiniMax', baseUrlMatch: 'minimaxi' }], () => api.redraw({}))),
          button('+ 自定义源', CLS.btnOutline, () => {
            const added = { id: `custom-${Date.now()}`, name: '新自定义源', kind: 'custom', enabled: true, endpoint: '', match: '', baseUrlMatch: '', pick: {} };
            void saveSources([...sources, added], () => api.redraw({ openEditorFor: added.id }));
          }),
        ],
        'source-add',
      ));
      return () => {};
    },
  },

  failover: {
    render(host, ctl, opts, api) {
      const rows = card(sectionHost(host, SECTION_BY_ID.failover, opts));
      let fo = ctl.cfg?.quota?.failover || {};
      const numRow = (label, desc, key, unit, { allowZero = false } = {}) => {
        const shown = () => fo[key] ?? (allowZero ? 0 : '');
        const input = h('input', { type: 'number', min: '0', class: CLS.input, 'data-zcper-num': key, value: shown() });
        input.addEventListener('change', () => {
          const v = Number(input.value);
          if (input.value === '' || !Number.isFinite(v) || v < 0 || (v === 0 && !allowZero)) { input.value = shown(); return; }
          if (v === fo[key]) return;
          // 只提交改动的这一项（后台按字段合并）：把整段连同当时的默认值写回去的话，
          // 以后代码里默认值变了，到不了已经保存过的配置
          void ctl.save({ quota: { failover: { [key]: v } } }).then((c) => {
            if (!c) { input.value = shown(); return; } // 存失败时改回原来的值
            fo = c.quota?.failover || {};
            api.touch();
          });
        });
        return settingRow(label, desc, h('div', { class: 'zcper-numbox' }, [input, h('span', { class: 'zcper-numbox-unit', text: unit })]), `num-${key}`);
      };
      rows.append(
        numRow('临近恢复阈值', '离额度自动恢复不到这么多分钟时优先等待，不切换模型', 'waitIfResetWithinMin', '分钟'),
        numRow('重置到期不足', '重置卡和重置额度还剩不到这么多天到期时，才自动使用；0 表示不限', 'resetUseWithinDays', '天', { allowZero: true }),
        numRow('到期提醒提前', '还剩这么多天到期时开始提醒，免得放着不用作废；0 表示不提醒', 'expiryReminderDays', '天', { allowZero: true }),
        notesRow([
          '「智能继续」勾选「自动用重置卡」后，额度耗尽时会用掉一次重置：智谱、Z.ai 账号套餐用它的「重置额度」机会，MiniMax 用重置卡。最早到期的先用。MiniMax 的重置卡也可以在环状弹窗里手动使用。',
          '重置卡和重置额度都有有效期，放着不用会作废：进入提醒期后「智能继续」按钮右上角会出现琥珀色小圆点，悬停能看到哪一个什么时候到期，每天弹一次提示。',
          'MiniMax 凭证直读 ~/.minimax 客户端登录态，不存本项目配置。',
        ], 'failover-notes'),
      );
      return () => {};
    },
  },

  maintenance: {
    render(host, ctl, opts) {
      const rows = card(sectionHost(host, SECTION_BY_ID.maintenance, opts));
      const btn = button('重新加载', CLS.btnOutline, () => {});
      bindReload(btn, () => { btn.disabled = true; btn.textContent = '正在重新加载…'; }, (msg) => { btn.disabled = false; btn.textContent = msg ? `重新加载失败：${msg}` : '重新加载失败'; });
      rows.append(settingRow('重新加载增强', '读取最新构建的脚本并刷新界面，当前没发出去的输入会丢失', btn, 'reload'));
      return () => {};
    },
  },
};

// 每一类画出来用到的配置。别处改了其中一样时这一页要重画
const SLICE = {
  checkin: (c) => c?.features?.miniMaxQuota !== false,
  features: (c) => c?.features,
  sources: (c) => c?.quota?.sources,
  failover: (c) => c?.quota?.failover,
};

// 一个打开着的设置界面共用的状态：配置、保存、监听配置变更。界面关掉时调 stop
export function openSettingsController() {
  let cfgData = null;
  let lastSelfSave = 0;
  let repaint = null; // 当前这一类的重画函数
  // 别处改了配置（比如「智能继续」的浮层改了接续参数）时让当前这一类重画。自己刚存过的不重画：
  // 存完已经原地改过界面，再画一遍会把刚点开的编辑表单关掉
  const refresh = scheduleOnce(() => {
    if (Date.now() - lastSelfSave < 1500) return;
    void getConfig(true).then((c) => { cfgData = c; repaint?.(); }).catch(() => { /* 读不到就保持原样 */ });
  }, 300);
  const off = onConfigChanged(refresh);
  return {
    ready: () => getConfig(true).then((c) => { cfgData = c; return c; }),
    get cfg() { return cfgData; },
    setRepaint(fn) { repaint = fn; },
    // 存一段配置。成功时返回更新后的完整配置，失败返回 null
    save(patch) {
      lastSelfSave = Date.now();
      return saveConfigPatch(patch).then((c) => { cfgData = c; return c; }).catch(() => null);
    },
    stop() { off(); refresh.cancel(); repaint = null; },
  };
}

// 画一个分类到 host（host 带 SECTION_CLS）。opts.page：按设置页里的分区画（标题随窗口变大）。
// 返回 { stop }：切到别的分类或关掉界面时调用
export function mountSection(host, id, ctl, opts = {}) {
  // 样式在这里装：设置页里可以直接打开我们的一页，不一定要先开过个人面板对话框
  ensureSettingsStyle();
  ensureStyle(); // 签到按钮用的是公共的操作按钮样式
  const section = SECTION_BY_ID[id] || SECTION_BY_ID.checkin;
  const slice = () => JSON.stringify(SLICE[section.id]?.(ctl.cfg) ?? null);
  const st = { stop: () => {}, painted: '' };
  const api = {
    // 重画这一类
    redraw: (extra) => {
      st.stop();
      host.replaceChildren();
      st.stop = SECTIONS[section.id].render(host, ctl, opts, api, extra || {}) || (() => {});
      st.painted = slice();
    },
    // 原地改过一项并存成功后调：记下现在的配置，免得之后把自己刚存的改动当成别处的变更再重画一遍
    touch: () => { st.painted = slice(); },
  };
  api.redraw(opts);
  ctl.setRepaint(() => {
    if (slice() === st.painted || host.querySelector('.zcper-editor')) return; // 正编辑着额度源时不打扰
    api.redraw({});
  });
  return {
    stop() {
      st.stop();
      ctl.setRepaint(null);
    },
  };
}

// 个人面板对话框与仪表盘「设置」组件的界面：左边是分类，右边是当前分类，打开时先显示签到。
// 返回 { stop }：关掉时调用，取消额度数据与配置变更的订阅
export function renderSettingsView(body) {
  ensureSettingsStyle();
  ensureStyle(); // 签到按钮用的是公共的操作按钮样式
  body.classList.add('zcper-settings-dialog');
  const ctl = openSettingsController();
  const nav = h('nav', { class: 'zcper-settings-nav', 'aria-label': '个人面板的分类' });
  const pane = h('div', { class: 'zcper-settings-pane' });
  body.append(nav, pane);
  let current = null;
  const show = (id) => {
    current?.stop();
    pane.replaceChildren();
    for (const item of nav.children) setNavActive(item, item.getAttribute('data-zcper-nav-item') === id);
    const host = h('div', { class: SECTION_CLS, 'data-zcper-section': id });
    pane.append(host);
    current = mountSection(host, id, ctl);
    pane.scrollTop = 0;
  };
  for (const section of SETTINGS_SECTIONS) {
    if (section.id === 'maintenance') continue; // 对话框的标题栏上已经有「重新加载增强」，这里不重复
    const item = navItem(section, section.id === 'checkin');
    item.addEventListener('click', () => show(section.id));
    nav.append(item);
  }
  // 配置读到后才画第一页。读取期间用户已经点了别的分类的话，不把他拉回签到页
  void ctl.ready().then(() => { if (!current) show('checkin'); }).catch((err) => {
    console.warn('[zcper] 个人面板的配置没有画出来:', err?.message || err);
    pane.append(h('div', { class: CLS.rowDesc, text: '配置读取失败' }));
  });
  return {
    stop() {
      current?.stop();
      current = null;
      ctl.stop();
    },
  };
}
