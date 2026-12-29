// 回答里的会话编号显示成任务名链接：正文里出现的 sess_xxx、session_xxx 换成可点击的任务名，
// 鼠标放上去看原编号，点击跳到那个会话。
// 做法（参考 zcode-pro 的同名功能，改得更保守）：
// - 只处理回答区容器（类名里带 @md/conversation）里的纯文本节点；代码、链接、按钮、输入框一律不动
//   （输入框里的内容归编辑器管，动了会和它来回抢）
// - 正在输出的回合先不动，等它写完再处理：输出中的文字一直在变，这时换掉会被冲掉
// - 不碰 React 的内部状态，只把文本节点换成「文字 + 链接 + 文字」；React 重画后被换回去的文字
//   由页面监听重新处理
// 任务名来自后台只读 ZCode 的任务索引库；查不到就照旧显示原编号，仍可点击。
import { getConfig, onConfigChanged, rpc, scheduleOnce } from '../core.js';
import { showToast } from '../ui.js';

const STYLE_ID = '__zcper_session_links_style__';
const CONV_SEL = '[class*="@md/conversation"]';
const LINK_ATTR = 'data-zcper-session-link';
const SKIP_SEL = `pre, code, a, button, input, textarea, select, [contenteditable], [${LINK_ATTR}]`;
const LOADING_SEL = '[data-testid="chat-loading"]';
// 会话编号：sess_ 或 session_ 加一串字符（ZCode 现在生成的是 sess_ 加带连字符的十六进制）
const ID_RE = /(?<![A-Za-z0-9_])(?:sess|session)_[A-Za-z0-9][A-Za-z0-9_-]{7,}[A-Za-z0-9](?![A-Za-z0-9_])/g;
const QUICK_RE = /(?:sess|session)_/;
const MAX_LOOKUP = 200;

const STYLE_CSS = `
.zcper-sess-link {
  cursor: pointer;
  text-decoration: underline;
  text-decoration-color: var(--color-text-secondary, rgba(128, 128, 128, 0.6));
  text-underline-offset: 2px;
}
.zcper-sess-link:hover { text-decoration-color: currentColor; }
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
const done = new WeakSet(); // 处理过的文本节点
const titleCache = new Map(); // 会话编号 → 任务名（'' 表示查过、没有标题）
const infoCache = new Map(); // 会话编号 → { title, workspacePath, projectId, … }
const pending = new Set(); // 等着查任务名的会话编号

function streamingTurnOf(node) {
  const turn = node.parentElement?.closest('[class*="assistant-turn"]');
  return turn && turn.querySelector(LOADING_SEL) ? turn : null;
}

function handleText(node) {
  if (done.has(node)) return;
  const text = node.nodeValue;
  if (!text || !QUICK_RE.test(text)) {
    done.add(node);
    return;
  }
  if (streamingTurnOf(node)) return; // 正在输出：先不记，等写完后的下一次扫描
  const matches = [...text.matchAll(ID_RE)];
  if (!matches.length) {
    done.add(node);
    return;
  }
  done.add(node);
  const frag = document.createDocumentFragment();
  let pos = 0;
  for (const m of matches) {
    if (m.index > pos) frag.append(document.createTextNode(text.slice(pos, m.index)));
    frag.append(makeLink(m[0]));
    pos = m.index + m[0].length;
  }
  if (pos < text.length) frag.append(document.createTextNode(text.slice(pos)));
  node.replaceWith(frag);
}

function walk(node) {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      handleText(child);
      continue;
    }
    if (child.nodeType !== 1 || child.matches(SKIP_SEL)) continue;
    if (child.matches('[class*="assistant-turn"]') && child.querySelector(LOADING_SEL)) continue;
    walk(child);
  }
}

function makeLink(id) {
  const el = document.createElement('span');
  el.className = 'zcper-sess-link';
  el.setAttribute(LINK_ATTR, id);
  el.title = id; // 悬停看原编号
  const title = titleCache.get(id);
  el.textContent = title || id;
  if (title === undefined) {
    pending.add(id);
    scheduleLookup(); // 同一批里出现的编号合并成一次查询
  }
  return el;
}

let lastLookupError = '';
function lookup(ids) {
  return rpc(`/zcode/task-titles?ids=${ids.map(encodeURIComponent).join(',')}`)
    .then((r) => (r && typeof r.tasks === 'object' ? r.tasks : {}))
    .catch((err) => {
      lastLookupError = err?.message || String(err);
      return {};
    });
}

// 按编号找到页面上的链接，换成任务名。编号里只有字母、数字、下划线和连字符，直接拼进选择器是安全的；
// 这里的 CSS 是浏览器自带的那个对象（不能拿它当常量名）
function paintLinks(id, text) {
  for (const el of document.querySelectorAll(`[${LINK_ATTR}="${CSS.escape(id)}"]`)) {
    if (el.textContent !== text) el.textContent = text;
  }
}

const scheduleLookup = scheduleOnce(() => { void lookupPending(); }, 300);

async function lookupPending() {
  if (!pending.size) return;
  const ids = [...pending].slice(0, MAX_LOOKUP);
  for (const id of ids) pending.delete(id);
  const tasks = await lookup(ids);
  for (const id of ids) {
    const info = tasks[id];
    if (!info) {
      titleCache.set(id, '');
      continue;
    }
    titleCache.set(id, info.title || '');
    infoCache.set(id, info);
    if (info.title) paintLinks(id, info.title);
  }
}

// —— 点击跳转 ——

const rowOf = (id) => document.querySelector(`[data-task-item-key$=":${CSS.escape(id)}"]`);

function waitRow(id, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const row = rowOf(id);
      if (row || Date.now() - start > timeoutMs) {
        clearInterval(timer);
        resolve(row || null);
      }
    }, 100);
  });
}

// 应用没有按编号打开会话的接口，做法和手点一样：找到侧边栏里那个会话的行，点它。
// 会话所在的项目分区可能是折叠的（折叠时里面的会话行不在页面上），先按它所属的项目把分区展开。
async function openSession(id) {
  let row = rowOf(id);
  if (!row) {
    const info = infoCache.get(id) || (await lookup([id]))[id] || null;
    const section = info?.projectId ? document.querySelector(`section[data-project-id="${CSS.escape(info.projectId)}"]`) : null;
    if (section && section.getAttribute('data-state') !== 'open') {
      section.querySelector('[data-testid="virtual-project-toggle"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }
    row = await waitRow(id, 2000);
  }
  if (!row) {
    showToast('侧边栏里没有找到这个会话');
    return;
  }
  row.scrollIntoView?.({ block: 'nearest' });
  row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

function onClick(e) {
  if (!enabled || !(e.target instanceof Element)) return;
  const link = e.target.closest(`[${LINK_ATTR}]`);
  if (!link) return;
  e.preventDefault();
  e.stopPropagation();
  void openSession(link.getAttribute(LINK_ATTR));
}

// —— 扫描 ——

function scan() {
  if (!enabled) return;
  for (const conv of document.querySelectorAll(CONV_SEL)) walk(conv);
}

// scheduleOnce 返回的是一个包装函数：挂着的时候再调不会重新排队。页面输出中每次文字变化都会
// 触发监听，最多每 250 毫秒扫一次
const scheduleScan = scheduleOnce(scan, 250);

export function startSessionLinks() {
  ensureStyle();
  const apply = (cfg) => {
    enabled = cfg?.features?.sessionLinks !== false;
  };
  void getConfig().then(apply).catch(() => { /* 用默认 */ });
  onConfigChanged(() => {
    void getConfig(true)
      .then((cfg) => {
        const before = enabled;
        apply(cfg);
        if (!before && enabled) scheduleScan(); // 刚打开：把已有的内容补处理一遍
      })
      .catch(() => { /* ignore */ });
  });
  window.__zcperSessionLinks = {
    // 调试用：各缓存里有什么
    state: () => ({ pending: [...pending], titles: Object.fromEntries(titleCache), infos: [...infoCache.keys()], enabled, lastLookupError }),
  };
  document.addEventListener('click', onClick, true);
  // 输出中每次文字变化都会触发；scheduleOnce 不重设定时器，最多每 250 毫秒扫一次
  new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true, characterData: true });
  scheduleScan();
}
