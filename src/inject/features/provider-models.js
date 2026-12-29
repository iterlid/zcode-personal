// 「获取供应商模型」：模型设置里添加（或编辑）模型时，一键向供应商拉取模型列表，选一个填进模型 ID。
// 按钮挂在「添加模型」对话框里模型 ID 那一行。接口地址、密钥、接口格式读的是设置页上正在填的内容
// （包括还没保存的），交给后台去请求；密钥只在这一次请求里使用，这里不保存、不写日志。
// 账号登录类的供应商没有密钥输入框，不显示按钮。选中后只把模型 ID 填进去，保存由用户照常完成。
import { getConfig, h, onConfigChanged, rpc, scheduleOnce } from '../core.js';
import { showToast } from '../ui.js';

const STYLE_ID = '__zcper_provider_models_style__';
const ROW_SEL = '[data-model-identity-row]';
const DIALOG_SEL = '[role="dialog"]';
const BASE_URL_SEL = '[data-testid="model-provider-base-url-input"]';
const API_KEY_SEL = '[data-testid="model-provider-api-key-input"]';
const FORMAT_TRIGGER_SEL = '[data-testid="model-provider-api-format-trigger"]';
const ADDED_SEL = '[data-model-provider-model-id]';
const BTN_MARK = 'data-zcper-provider-models';
const LIST_MARK = 'data-zcper-provider-models-list';
// 接口格式的取值与应用一致；界面上读不准时传 auto，由后台两种写法都试一遍
const FORMATS = ['anthropic-messages', 'openai-chat-completions', 'openai-responses', 'google-interactions', 'google-generative-ai'];
const REQUEST_TIMEOUT_MS = 25000;

/* 颜色变量只用应用真实定义的名字（见 ui.js 的说明），半透明的灰底直接写死 */
const STYLE_CSS = `
/* 按钮放在模型 ID 输入框的右边，高度、圆角在代码里照输入框量。应用里输入框和它的说明文字同在一个纵向的
   容器里（标 data-model-identity-row 的那一行是纵向排列的，只有这一个子元素），这里把那个容器排成两列的网格：
   说明文字横跨两列，输入框占第一列，按钮占第二列。此前按钮被追加在那一行的末尾，落在输入框下方并被拉满宽度 */
.zcper-pm-host { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 8px; align-items: center; }
.zcper-pm-host > label { grid-column: 1 / -1; }
.zcper-pm-host > :not(label):not(.zcper-pm-btn) { grid-column: 1; min-width: 0; }
.zcper-pm-btn {
  appearance: none; grid-column: 2; height: 32px; padding: 0 10px;
  border: 1px solid var(--color-border, rgba(128,128,128,0.3)); border-radius: 8px;
  font-size: 12px; line-height: 1; white-space: nowrap; cursor: pointer;
  color: inherit; background: rgba(128,128,128,0.12);
}
.zcper-pm-btn:hover { background: rgba(128,128,128,0.2); }
.zcper-pm-btn:disabled { opacity: 0.55; cursor: default; }
/* 模型列表：挂在对话框里面、摆在按钮下方（定位方式与坐标在代码里 placeList 按对话框算）。
   纵向的弹性容器：搜索框在上面，条目区自己滚动，整体高度不超过对话框的底边 */
.zcper-pm-list {
  position: absolute; z-index: 1000; display: flex; flex-direction: column;
  width: 340px; max-width: calc(100% - 24px); box-sizing: border-box;
  padding: 8px; border: 1px solid var(--color-border, rgba(128,128,128,0.3)); border-radius: 10px;
  background: var(--color-popover, #1f2126); color: var(--color-foreground, inherit);
  box-shadow: 0 10px 32px rgba(0,0,0,0.4); font-size: 12px; text-align: left;
}
.zcper-pm-list .zcper-pm-search {
  width: 100%; box-sizing: border-box; flex: none; height: 30px; padding: 0 8px; margin: 0 0 6px;
  border: 1px solid var(--color-border, rgba(128,128,128,0.3)); border-radius: 6px;
  color: inherit; background: var(--color-input, rgba(128,128,128,0.1)); font-size: 12px; outline: none;
}
.zcper-pm-list .zcper-pm-search:focus { border-color: var(--color-border-hover, var(--color-border, rgba(128,128,128,0.3))); }
.zcper-pm-list .zcper-pm-items { flex: 0 1 auto; min-height: 0; max-height: 280px; overflow-y: auto; }
.zcper-pm-list .zcper-pm-item { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; cursor: pointer; }
.zcper-pm-list .zcper-pm-item:hover, .zcper-pm-list .zcper-pm-item.active { background: var(--color-hover, rgba(128,128,128,0.14)); }
.zcper-pm-list .zcper-pm-item .id { font-family: var(--font-mono, ui-monospace, Menlo, Consolas, monospace); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.zcper-pm-list .zcper-pm-item .nm { flex: 1; min-width: 0; color: var(--color-foreground-subtle, #9aa0aa); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.zcper-pm-list .zcper-pm-item .tag { flex: none; padding: 0 6px; border-radius: 999px; font-size: 11px; line-height: 18px; color: var(--color-foreground-subtle, #9aa0aa); background: var(--color-tag, rgba(128,128,128,0.14)); }
.zcper-pm-list .zcper-pm-empty { padding: 8px; color: var(--color-foreground-subtle, #9aa0aa); }
`;

function ensureStyle() {
  let el = document.getElementById(STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    (document.head || document.documentElement).append(el);
    el.textContent = STYLE_CSS;
  }
}

let enabled = true;
let listEl = null; // 打开着的模型列表
let listScroll = null; // 对话框内容滚动时跟着挪位的监听，关列表时摘掉

// 沿组件树向上找属性满足条件的那个组件（React 把组件属性挂在界面元素上）
function findPropOwner(el, match) {
  if (!(el instanceof Element)) return null;
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
  if (!key) return null;
  let fiber = el[key];
  for (let i = 0; fiber && i < 80; i += 1) {
    const props = fiber.memoizedProps;
    if (props && typeof props === 'object' && match(props)) return props;
    fiber = fiber.return;
  }
  return null;
}

// 「添加模型」对话框的属性：改草稿、模型 ID 失焦这两个方法在上面
const dialogProps = (input) => findPropOwner(input, (p) => typeof p.onDraftChange === 'function' && p.draft && typeof p.draft === 'object');

// 接口格式：先从下拉按钮的组件属性里读选中的值；读不到时按按钮文字里的接口路径判断
function readFormat() {
  const trig = document.querySelector(FORMAT_TRIGGER_SEL);
  if (!trig) return 'auto';
  const props = findPropOwner(trig, (p) => FORMATS.includes(p.value));
  if (props) return props.value;
  const text = trig.textContent || '';
  const byPath = [['/v1/messages', 'anthropic-messages'], ['/chat/completions', 'openai-chat-completions'], ['/responses', 'openai-responses'], ['/interactions', 'google-interactions'], ['streamGenerateContent', 'google-generative-ai']];
  const hit = byPath.find(([path]) => text.includes(path));
  return hit ? hit[1] : 'auto';
}

// 设置页上正在填的连接信息。apiKey 为 null 表示这个供应商没有密钥输入框（账号登录类）
function readConnection() {
  const baseUrl = (document.querySelector(BASE_URL_SEL)?.value || '').trim();
  const keyEl = document.querySelector(API_KEY_SEL);
  return { baseUrl, apiKey: keyEl ? keyEl.value.trim() : null, apiFormat: readFormat() };
}

function closeList() {
  if (listEl && listScroll) listEl.parentElement?.removeEventListener('scroll', listScroll, true);
  listEl?.remove();
  listEl = null;
  listScroll = null;
}

// 列表摆在按钮下方。应用的对话框容器靠位移把自己居中（translate），挂在它里面的固定定位元素相对的就是
// 对话框而不是窗口，按窗口坐标写会整体偏下去一截；对话框还裁掉溢出自己的内容。所以列表用绝对定位，
// 坐标按对话框的内边距盒算，高度不超过对话框的底边（2026-12-25 用户指出列表位置不对）。
// 找不到对话框时才挂到页面上，这时按窗口坐标固定定位
function placeList(list, btn, dialog) {
  const inDialog = dialog !== document.body;
  const r = btn.getBoundingClientRect();
  const d = dialog.getBoundingClientRect();
  const ds = getComputedStyle(dialog);
  const pad = Math.max(parseFloat(ds.paddingLeft) || 0, parseFloat(ds.paddingRight) || 0);
  const ox = inDialog ? d.left + (parseFloat(ds.borderLeftWidth) || 0) : 0; // 定位参照的左上角
  const oy = inDialog ? d.top + (parseFloat(ds.borderTopWidth) || 0) : 0;
  const roomW = inDialog ? dialog.clientWidth : window.innerWidth;
  const roomH = inDialog ? dialog.clientHeight : window.innerHeight;
  list.style.position = inDialog ? 'absolute' : 'fixed';
  // 横向：左缘与按钮对齐；按钮靠近对话框右缘、这样会伸出对话框时，改成右缘与按钮对齐。最后夹在对话框的内边距之间
  const width = list.offsetWidth;
  let left = r.left - ox;
  if (left + width > roomW - pad) left = r.right - ox - width;
  list.style.left = `${Math.round(Math.max(pad, Math.min(left, roomW - width - pad)))}px`;
  const below = r.bottom + 4 - oy; // 贴着按钮下沿
  const above = r.top - 4 - oy; // 贴着按钮上沿
  const roomBelow = roomH - below - pad;
  const roomAbove = above - pad;
  if (roomBelow < 120 && roomAbove > roomBelow) {
    // 底下放不下、上面更宽敞：放到按钮上方，贴着按钮的上沿
    list.style.top = 'auto';
    list.style.bottom = `${Math.round(Math.max(0, roomH - above))}px`;
    list.style.maxHeight = `${Math.round(Math.max(0, roomAbove))}px`;
    return;
  }
  list.style.bottom = 'auto';
  list.style.top = `${Math.round(below)}px`;
  // 高度不超过对话框底边（留出内边距的空隙），免得被对话框裁掉
  list.style.maxHeight = `${Math.round(Math.max(0, roomBelow))}px`;
}

// 把模型 ID 填进输入框：等价于用户输入后失焦，保存仍由用户来做
function fillId(input, id) {
  const props = dialogProps(input);
  if (props) {
    try {
      props.onDraftChange({ idValue: id });
      if (typeof props.onModelIdBlur === 'function') props.onModelIdBlur();
      return;
    } catch {
      // 退回直接改输入框
    }
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(input, id);
  else input.value = id;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

// 已经添加过的模型排在后面
function arrange(models) {
  const added = new Set([...document.querySelectorAll(ADDED_SEL)].map((el) => el.getAttribute('data-model-provider-model-id')));
  return [...models].sort((a, b) => Number(added.has(a.id)) - Number(added.has(b.id)) || a.id.localeCompare(b.id, 'en', { sensitivity: 'base' }));
}

function renderItems(box, models, query, onPick) {
  const q = query.trim().toLowerCase();
  const shown = models.filter((m) => !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q));
  const added = new Set([...document.querySelectorAll(ADDED_SEL)].map((el) => el.getAttribute('data-model-provider-model-id')));
  box.replaceChildren();
  if (!shown.length) {
    box.append(h('div', { class: 'zcper-pm-empty', text: q ? '没有匹配的模型' : '供应商没有返回任何模型' }));
    return;
  }
  for (const m of shown) {
    const row = h('div', { class: 'zcper-pm-item', role: 'option' }, [
      h('span', { class: 'id', text: m.id, title: m.id }),
      h('span', { class: 'nm', text: m.name || '', title: m.name || '' }),
      added.has(m.id) ? h('span', { class: 'tag', text: '已添加' }) : null,
    ]);
    row.addEventListener('click', () => onPick(m.id));
    box.append(row);
  }
}

function openList(btn, models, onPick) {
  closeList();
  const dialog = btn.closest(DIALOG_SEL) || document.body; // 放在对话框里面：Radix 会把焦点锁在对话框里，挂到外面会被抢回去
  const search = h('input', { class: 'zcper-pm-search', type: 'text', placeholder: '搜索模型，共 ' + models.length + ' 个', autocomplete: 'off' });
  const box = h('div', { class: 'zcper-pm-items', role: 'listbox' });
  const list = h('div', { class: 'zcper-pm-list', [LIST_MARK]: '1', role: 'presentation' }, [search, box]);
  const ordered = arrange(models);
  const paint = () => renderItems(box, ordered, search.value, (id) => {
    closeList();
    onPick(id);
  });
  paint();
  search.addEventListener('input', paint);
  dialog.append(list);
  listEl = list;
  placeList(list, btn, dialog);
  // 对话框的正文一滚动，按钮的位置就变了，列表跟着挪
  listScroll = () => placeList(list, btn, dialog);
  dialog.addEventListener('scroll', listScroll, true);
  search.focus();
}

async function onFetch(btn) {
  const conn = readConnection();
  if (!conn.baseUrl || !conn.apiKey) return;
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '获取中…';
  let timer = 0;
  try {
    const req = rpc('/action/provider-models', { method: 'POST', body: conn });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('请求超时')), REQUEST_TIMEOUT_MS);
    });
    const res = await Promise.race([req, timeout]);
    if (!res?.ok) throw new Error(res?.error || '获取失败');
    const input = btn.closest(ROW_SEL)?.querySelector('input');
    if (!input) throw new Error('找不到模型 ID 的输入框');
    openList(btn, res.models || [], (id) => {
      fillId(input, id);
      showToast(`已填入 ${id}，确认其他配置后保存`);
    });
  } catch (err) {
    showToast(`获取供应商模型失败：${err?.message || err}`);
  } finally {
    clearTimeout(timer);
    btn.disabled = false;
    btn.textContent = label;
  }
}

function syncButton() {
  const row = [...document.querySelectorAll(ROW_SEL)].find((r) => r.querySelector('input'));
  if (!row) return;
  const input = row.querySelector('input');
  // 按钮放在输入框旁边：输入框与它的说明文字所在的容器排成两列的网格（见样式 .zcper-pm-host）
  const host = input.parentElement || row;
  const conn = readConnection();
  let btn = row.querySelector(`[${BTN_MARK}]`);
  // 账号登录类的供应商没有密钥：不显示。只读的输入框（查看已有模型）也不显示
  if (conn.apiKey === null || input.readOnly) {
    btn?.remove();
    host.classList.remove('zcper-pm-host');
    return;
  }
  if (!btn) {
    btn = h('button', { class: 'zcper-pm-btn', type: 'button', [BTN_MARK]: '1', text: '获取供应商模型' });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void onFetch(btn);
    });
  }
  if (btn.parentElement !== host) host.append(btn);
  host.classList.add('zcper-pm-host');
  // 高度、圆角照输入框
  const is = getComputedStyle(input);
  const hgt = Math.round(input.getBoundingClientRect().height);
  if (hgt >= 24) btn.style.height = `${hgt}px`;
  btn.style.borderRadius = is.borderTopLeftRadius || '';
  const ready = Boolean(conn.baseUrl && conn.apiKey);
  btn.disabled = !ready || btn.textContent === '获取中…';
  btn.title = ready ? '向供应商拉取模型列表，选一个填进模型 ID（密钥只用于这一次请求）' : '先填好接口地址和密钥，再获取模型列表';
}

function scan() {
  if (!enabled) {
    closeList();
    for (const btn of document.querySelectorAll(`[${BTN_MARK}]`)) btn.remove();
    return;
  }
  if (!document.querySelector(`${DIALOG_SEL} ${ROW_SEL}`)) {
    closeList(); // 对话框关了
    return;
  }
  syncButton();
}

const scheduleScan = scheduleOnce(scan, 60);

export function startProviderModels() {
  ensureStyle();
  const apply = (cfg) => {
    enabled = cfg?.features?.providerModels !== false;
  };
  void getConfig().then(apply).catch(() => { /* 用默认 */ });
  onConfigChanged(() => {
    void getConfig(true)
      .then((cfg) => {
        apply(cfg);
        scheduleScan();
      })
      .catch(() => { /* ignore */ });
  });
  new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true });
  // 接口地址、密钥、接口格式变了：按钮能不能点要跟着变
  document.addEventListener('input', (e) => {
    if (e.target instanceof Element && e.target.matches(`${BASE_URL_SEL}, ${API_KEY_SEL}`)) scheduleScan();
  }, true);
  document.addEventListener('pointerdown', (e) => {
    if (listEl && e.target instanceof Element && !listEl.contains(e.target) && !e.target.closest(`[${BTN_MARK}]`)) closeList();
  }, true);
  // 对话框自己会响应 Esc 关闭：列表开着时先把 Esc 拦下来只关列表
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && listEl) {
      e.stopPropagation();
      e.preventDefault();
      closeList();
    }
  }, true);
  window.addEventListener('resize', () => {
    if (listEl) closeList();
  });
}
