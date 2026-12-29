// 提示词增强：输入框旁加一个按钮，把写好的提问交给模型改写得更完整，替换回输入框；原文可以一键撤销。
// 做法（参考 zcode-pro 的同名功能；主栏与侧边对话各有各的输入区，按钮和读写都按输入区各管各的）：
// - 改写调用应用自己的文字生成服务（zcodeAgentService.generateWorkspaceText）：用输入区当前选的模型，
//   凭证由应用去取，本功能不接触任何密钥；不产生一轮对话，用量由应用记在该工作区一个会话的名下
//   （请求来源记为 prompt_enhance，应用的模型轨迹面板里显示为「提示优化」）
// - 读写都走应用挂在输入框上的编辑器接口（读出状态、整体替换状态），不碰 React 的内部状态，也不逐字模拟输入
// - 输入框里引用的文件、图片等卡片换成记号交给模型，写回时换回原来的卡片；开头的命令或技能卡片留在原位，不交给模型
// - 写回之前核对输入框的内容和归属都没变；改写结果把记号弄丢或弄多了就不替换
// - 改写成功后按钮变成「撤销」，直到用户改动文字、发送或者换会话
import { getConfig, onConfigChanged, scheduleOnce } from '../core.js';
import { showToast } from '../ui.js';
import { findServiceContainer } from './panel-surfaces.js';

const STYLE_ID = '__zcper_prompt_enhance_style__';
const COMPOSER_SEL = '[data-testid="v4-composer"]';
const INPUT_SEL = '[data-testid="v4-composer-input"]';
const TRIGGER_SEL = '[data-testid="chat-model-select-trigger"]';
// 输入区里写明当前模型配置的隐藏元素：data-provider、data-model、data-thought、data-thought-levels
const MODEL_CONFIG_SEL = '[data-testid="v4-model-config"]';
const VOICE_SEL = '[data-testid="v4-composer-voice-input"]';
// 回合进行中发送按钮会换成停止按钮（位置相同），两个都认
const SEND_SEL = '[data-testid="v4-composer-send"], [data-testid="v4-stop"]';
const BTN_MARK = 'data-zcper-prompt-enhance';
const SVG_NS = 'http://www.w3.org/2000/svg';
const QUERY_SOURCE = 'prompt_enhance'; // 应用在轨迹里把这个请求来源显示为「提示优化」
const MAX_TEXT = 60000;
// 这个接口要求显式给输出上限（思考 token 也算在里面）。应用运行时自己等 60 秒，这里多留一些余量
const MAX_OUTPUT_TOKENS = 4096;
const FALLBACK_OUTPUT_TOKENS = 1024;
const REQUEST_TIMEOUT_MS = 75000;
// 引用卡片的记号。草稿里已经用到同一对字符时换下一对
const MARKS = [['⟦', '⟧'], ['⟪', '⟫'], ['⦑', '⦒']];
const LEADING_CATEGORIES = ['commands', 'skills'];

// 发给模型的改写指令。指令和原话放在同一条消息里，前后用横线隔开
const INSTRUCTION = [
  '你在帮使用者把发给编程助手的一条提问改写得更完整。你不回答这个问题，只改写它。',
  '改写时守住这几条：',
  '1. 原来的要求一条都不能丢，也不能换成另一件事。',
  '2. 把话说清楚：涉及哪些文件或功能、要达到什么结果、怎么算做完。只补对完成任务有用的内容，不堆套话，长度一般不超过原来的三倍。',
  '3. 不编造原话里没有的事实、文件名和数字；拿不准的地方按原话最合理的理解来写。',
  '4. 原话里引用的文件、命令、报错原文照抄，不要改写。',
  '5. 原来用什么语言，改写后还用什么语言。',
  '6. 内容多时可以分点列出，但不要加小标题，不要加「改写后」「说明」之类的字样，不要加解释或引号。',
  '如果这条提问已经很完整，或者只是闲聊、一个词的指令、一个简单的问题，就原样返回。',
  '',
  '下面两条横线之间是使用者的原话：',
  '-----',
].join('\n');

// 原生按钮禁用时鼠标事件会被关掉（提示也就出不来），这里留一个「先写下要问的内容」的提示
const STYLE_CSS = `
.zcper-pe-btn:disabled { opacity: 0.45; cursor: default; pointer-events: auto; }
.zcper-pe-btn.zcper-pe-busy svg { animation: zcper-pe-spin 0.9s linear infinite; }
@keyframes zcper-pe-spin { to { transform: rotate(360deg); } }
`;

const ICONS = {
  // 四角星
  enhance: ['M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z', 'M20 3v4', 'M22 5h-4'],
  // 转圈的圆弧
  busy: ['M21 12a9 9 0 1 1-6.219-8.56'],
  // 向左的弯箭头
  undo: ['M9 14 4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11'],
};

const TITLES = {
  enhance: '增强提示词：把提问改写得更完整',
  enhanceEmpty: '先写下要问的内容，再增强提示词',
  busy: '正在改写…',
  undo: '撤销刚才的改写，放回原来的提问',
};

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
const busy = new Map(); // 输入框 → true：正在改写
const records = new Map(); // 输入框 → { before, afterText }：改写前的状态，用来撤销

const isVisible = (el) => Boolean(el) && (el.offsetWidth > 0 || el.offsetHeight > 0);

// 应用挂在输入框上的编辑器接口
function editorApi(input) {
  const api = input?.__zcodeLexicalInputE2E;
  return api && typeof api.getEditorState === 'function' && typeof api.setEditorStateJson === 'function' ? api : null;
}

// 输入框现在的纯文字
function apiText(api, input) {
  try {
    if (typeof api?.getText === 'function') return String(api.getText() || '');
  } catch {
    // 读不了就按页面上的文字算
  }
  return String(input?.innerText || input?.textContent || '');
}

function stateJson(api) {
  return JSON.stringify(api.getEditorState().toJSON());
}

// 页面上可见的输入区，连同各自的输入框
function composers() {
  return [...document.querySelectorAll(COMPOSER_SEL)]
    .filter(isVisible)
    .map((box) => {
      const input = box.matches(`${INPUT_SEL}, [contenteditable=true]`)
        ? box
        : box.querySelector(INPUT_SEL) || [...box.querySelectorAll('[contenteditable=true]')].find(isVisible);
      return { box, input };
    })
    .filter((c) => c.input);
}

// 按钮放在语音输入按钮左边；没有语音按钮时放在发送（或停止）按钮左边。
// 语音按钮外面通常包着一层容器（鼠标停上去出提示），放在那层容器的外面，免得鼠标停在我们的按钮上弹出语音的提示
function anchorOf(c) {
  const scope = [c.box, c.box.closest('[data-session-id]')].find((s) => s?.querySelector(`${VOICE_SEL}, ${SEND_SEL}`)) || c.box;
  const voice = [...scope.querySelectorAll(VOICE_SEL)].find(isVisible);
  if (voice) {
    const wrap = voice.parentElement;
    return wrap && wrap !== scope && !wrap.contains(c.box) ? { before: wrap, like: voice } : { before: voice, like: voice };
  }
  const send = [...scope.querySelectorAll(SEND_SEL)].find(isVisible);
  return send ? { before: send, like: send } : null;
}

function ensureButton(c, anchor) {
  let btn = c.box.querySelector(`[${BTN_MARK}]`);
  const parent = anchor?.before?.parentElement;
  if (!parent) {
    btn?.remove(); // 输入区没有可以落脚的位置
    return null;
  }
  // 已经在位就不动（免得每次扫描都重建）；位置变了就挪过去
  if (btn && btn.nextElementSibling !== anchor.before) {
    btn.remove();
    btn = null;
  }
  if (!btn) {
    // 外观沿用旁边那个按钮：类名和尺寸属性（data-variant、data-size）照抄，图标只换里面的路径
    btn = anchor.like.cloneNode(false);
    for (const a of ['id', 'data-testid', 'data-voice-state', 'aria-pressed', 'aria-controls', 'aria-describedby', 'data-state', 'tabindex']) btn.removeAttribute(a);
    if (btn.hasAttribute('data-variant')) btn.setAttribute('data-variant', 'ghost');
    btn.setAttribute('type', 'button');
    btn.classList.add('zcper-pe-btn');
    btn.setAttribute(BTN_MARK, '1');
    btn.replaceChildren();
    // 不抢输入框的焦点：光标留在输入框里，写回后才能放到末尾
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      void onButton(c);
    });
    anchor.before.before(btn);
  }
  return btn;
}

// 图标：svg 的尺寸和线宽照着旁边那个按钮的来，只换里面的路径
function paintIcon(btn, like, key) {
  if (btn.dataset.zcperIcon === key) return;
  btn.dataset.zcperIcon = key;
  let svg = btn.querySelector('svg');
  if (!svg) {
    const src = like?.querySelector('svg');
    svg = src ? src.cloneNode(false) : document.createElementNS(SVG_NS, 'svg');
    if (src) svg.setAttribute('class', String(src.getAttribute('class') || '').replace(/\blucide-[a-z0-9-]+/g, 'lucide-sparkles'));
    else {
      svg.setAttribute('class', 'lucide lucide-sparkles size-4');
      for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '24', height: '24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) {
        svg.setAttribute(k, v);
      }
    }
    btn.append(svg);
  }
  for (const child of [...svg.children]) child.remove();
  for (const d of ICONS[key]) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
}

function syncComposer(c) {
  const anchor = anchorOf(c);
  const btn = ensureButton(c, anchor);
  if (!btn) return;
  const { input } = c;
  const api = editorApi(input);
  let rec = records.get(input) || null;
  // 改写之后文字又动过（接着输入、发送、清空）：原文不再适合整段放回去
  if (rec && (!api || apiText(api, input) !== rec.afterText)) {
    records.delete(input);
    rec = null;
  }
  const key = busy.get(input) ? 'busy' : rec ? 'undo' : 'enhance';
  paintIcon(btn, anchor.like, key);
  btn.classList.toggle('zcper-pe-busy', key === 'busy');
  const empty = !api || !apiText(api, input).trim();
  btn.disabled = key === 'busy' || (key === 'enhance' && empty);
  const title = key === 'enhance' && empty ? TITLES.enhanceEmpty : TITLES[key];
  btn.title = title;
  btn.setAttribute('aria-label', title);
}

// ---------------------------------------------------------------------------
// 编辑器内容的读写（纯函数）
// ---------------------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const nodeText = (n) => (n.t === 'mention' ? String(n.node.markdown || '') : n.t === 'text' ? n.text : n.t === 'break' ? '\n' : '\n\n');

// 把编辑器状态读成可以改写的草稿：{ text, head, mentions, mark }。
// 只认段落里的纯文字、段内换行、引用卡片三类节点，遇到别的（图片、附件等）返回 null，表示这次不改写。
// 段落之间是两个换行，段内换行是一个换行，写回时按同样的规则拆回去
function readDraft(state) {
  const paras = state?.root?.children;
  if (!Array.isArray(paras) || !paras.length) return null;
  const parts = [];
  for (let p = 0; p < paras.length; p += 1) {
    const para = paras[p];
    if (para?.type !== 'paragraph') return null;
    if (p > 0) parts.push({ t: 'para' });
    for (const node of para.children || []) {
      if (!node || typeof node !== 'object') return null;
      if (node.type === 'text') {
        if (typeof node.text === 'string' && node.text) parts.push({ t: 'text', text: node.text });
      } else if (node.type === 'linebreak') {
        parts.push({ t: 'break' });
      } else if (node.type === 'prompt-mention' && typeof node.markdown === 'string') {
        parts.push({ t: 'mention', node, category: String(node.category || '') });
      } else {
        return null;
      }
    }
  }
  // 开头的命令或技能卡片、开头的 /xxx 或 $xxx 留在原位，不交给模型（卡片后面紧跟的空格跟着卡片留下）
  const head = [];
  const first = parts[0];
  // 紧跟在开头引用后面的空白也留在开头（应用插入卡片时会补一个空格；编辑器里相邻的文字可能分在两个节点里）
  const takeLeadSpace = () => {
    const lead = parts[0];
    if (lead?.t !== 'text') return;
    const m = /^(\s*)([\s\S]*)$/.exec(lead.text);
    if (m[1]) head.push({ t: 'text', text: m[1] });
    if (m[2]) parts[0] = { t: 'text', text: m[2] };
    else parts.shift();
  };
  if (first?.t === 'mention' && LEADING_CATEGORIES.includes(first.category)) {
    head.push(parts.shift());
    takeLeadSpace();
  } else if (first?.t === 'text') {
    const m = /^([/$]\S+)(\s*)([\s\S]*)$/.exec(first.text);
    if (m) {
      head.push({ t: 'text', text: m[1] + m[2] });
      if (m[3]) parts[0] = { t: 'text', text: m[3] };
      else {
        parts.shift();
        if (!m[2]) takeLeadSpace();
      }
    }
  }
  let raw = '';
  const mentions = [];
  for (const part of parts) {
    if (part.t === 'mention') {
      mentions.push(part.node);
      raw += '\u0000'; // 引用卡片的占位，下面统一换成记号
    } else {
      raw += nodeText(part);
    }
  }
  // 全文（含留在开头的部分）里已经用到的记号字符不能再用
  const all = head.map(nodeText).join('') + raw;
  const mark = MARKS.find(([o, c]) => !all.includes(o) && !all.includes(c));
  if (!mark) return null;
  let n = 0;
  const text = raw.replace(/\u0000/g, () => `${mark[0]}${(n += 1)}${mark[1]}`);
  return { text, head, mentions, mark };
}

// 改写结果里的记号是否完好：1 到 count 每个恰好出现一次，没有别的记号
function marksIntact(text, count, mark) {
  const times = (s) => text.split(s).length - 1;
  if (times(mark[0]) !== count || times(mark[1]) !== count) return false;
  for (let i = 1; i <= count; i += 1) {
    if (times(`${mark[0]}${i}${mark[1]}`) !== 1) return false;
  }
  return true;
}

// 按改写结果重新拼编辑器状态：空行分段，段内换行是换行节点，记号换回原来的卡片节点，
// 留在开头的部分原样放到第一个段落最前。调用前已经核对过记号
function buildState(orig, draft, rewritten) {
  const { root } = orig;
  const tpl = root.children.find((c) => c?.type === 'paragraph') || { direction: null, format: '', indent: 0, type: 'paragraph', version: 1, textFormat: 0, textStyle: '' };
  const { children: _children, ...paraMeta } = tpl;
  const textNode = (text) => ({ detail: 0, format: 0, mode: 'normal', style: '', text, type: 'text', version: 1 });
  const inlineOf = (str) => {
    const nodes = [];
    String(str).split('\n').forEach((piece, i) => {
      if (i > 0) nodes.push({ type: 'linebreak', version: 1 });
      if (piece) nodes.push(textNode(piece));
    });
    return nodes;
  };
  const markRe = new RegExp(`${escapeRe(draft.mark[0])}(\\d+)${escapeRe(draft.mark[1])}`, 'g');
  const inlineWithMarks = (block) => {
    const nodes = [];
    let last = 0;
    for (const m of block.matchAll(markRe)) {
      if (m.index > last) nodes.push(...inlineOf(block.slice(last, m.index)));
      nodes.push({ ...draft.mentions[Number(m[1]) - 1] });
      last = m.index + m[0].length;
    }
    if (last < block.length) nodes.push(...inlineOf(block.slice(last)));
    return nodes;
  };
  const paragraphs = String(rewritten).split(/\n{2,}/)
    .map((block) => ({ ...paraMeta, children: inlineWithMarks(block) }))
    .filter((p) => p.children.length);
  if (!paragraphs.length) paragraphs.push({ ...paraMeta, children: [] });
  if (draft.head.length) {
    // 留在开头的几段文字合成一个文字节点
    const headNodes = [];
    for (const p of draft.head) {
      if (p.t === 'mention') headNodes.push({ ...p.node });
      else if (headNodes.at(-1)?.type === 'text') headNodes.at(-1).text += p.text;
      else headNodes.push(...inlineOf(p.text));
    }
    // 开头的文字和正文开头的文字是连着的，合成一个节点
    const bodyFirst = paragraphs[0].children[0];
    const headLast = headNodes.at(-1);
    if (bodyFirst?.type === 'text' && headLast?.type === 'text') {
      bodyFirst.text = headLast.text + bodyFirst.text;
      headNodes.pop();
    }
    paragraphs[0].children.unshift(...headNodes);
  }
  return { root: { ...root, children: paragraphs } };
}

// 模型的回答只取改写后的提问本身：去掉思考过程、代码围栏、包在最外层的引号
function cleanResult(raw) {
  let text = String(raw ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = /^```[a-z]*[^\n]*\n([\s\S]*?)\n```$/i.exec(text);
  if (fence) text = fence[1].trim();
  const quotes = ['"', "'", '“”', '「」', '『』'];
  for (const q of quotes) {
    const [open, close = open] = q;
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, text.length - close.length).trim();
      break;
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// 调用应用的文字生成服务
// ---------------------------------------------------------------------------

// 输入区当前选的模型。输入区里有一个隐藏元素写着当前的供应商编号、模型名和思考档位（都是原始值，不用再解码），
// 可选的思考档位它也一并列出；读不到时退回解析模型选择按钮上的标识（形如 custom:<编码后的供应商编号>:<模型名>）
function modelOf(box) {
  const cfg = box.querySelector(MODEL_CONFIG_SEL);
  const providerId = (cfg?.getAttribute('data-provider') || '').trim();
  const modelId = (cfg?.getAttribute('data-model') || '').trim();
  if (providerId && modelId) {
    const levels = (cfg.getAttribute('data-thought-levels') || '').split(',').map((s) => s.trim()).filter(Boolean);
    return { providerId, modelId, thought: (cfg.getAttribute('data-thought') || '').trim(), levels };
  }
  const value = box.querySelector(TRIGGER_SEL)?.getAttribute('data-model-current-value') || '';
  const m = /^[a-z]+:(.+)$/i.exec(value);
  if (!m) return null;
  const decode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const parts = m[1].split(':');
  // 内置供应商的编号自己带冒号（builtin:xxx）：第二段也属于编号
  const builtin = parts.length >= 3 && parts[0] === 'builtin';
  const id = decode(builtin ? `${parts[0]}:${parts[1]}` : parts[0]);
  const name = parts.slice(builtin ? 2 : 1).map(decode).join(':');
  return id && name ? { providerId: id, modelId: name, thought: '', levels: [] } : null;
}

// 沿组件树向上找两样东西：输入区所属的工作区（输入框往上第一层组件的属性里就有 workspacePath），
// 以及模型选择视图（各供应商、各模型的参数规格在更上层的组件属性里）
function contextOf(el) {
  const key = el ? Object.keys(el).find((k) => k.startsWith('__reactFiber$')) : null;
  let f = key ? el[key] : null;
  const out = { workspacePath: '', workspaceIdentity: undefined, view: null };
  for (let i = 0; f && i < 60 && !(out.workspacePath && out.view); i += 1, f = f.return) {
    const p = f.memoizedProps;
    if (!p || typeof p !== 'object') continue;
    if (!out.workspacePath && typeof p.workspacePath === 'string' && p.workspacePath) {
      out.workspacePath = p.workspacePath;
      out.workspaceIdentity = typeof p.workspaceIdentity === 'string' ? p.workspaceIdentity : undefined;
    }
    if (p.modelSelectionView && typeof p.modelSelectionView === 'object') out.view = p.modelSelectionView;
  }
  return out;
}

// 这个模型的参数规格：可选的思考档位、输出上限
function specsOf(view, model) {
  const provider = view?.providers?.find((p) => p?.providerId === model.providerId);
  return provider?.models?.find((m) => m?.modelId === model.modelId)?.config?.optionSpecs || {};
}

// 档位列表：规格里可能是数组，也可能是以档位名为键的对象；每一项是档位名，或带 value 字段的对象
function levelsOf(specs) {
  const v = specs.reasoningLevel?.values;
  const list = Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v) : [];
  return list.map((x) => String(typeof x === 'string' ? x : x?.value ?? x?.id ?? x?.level ?? '')).filter(Boolean);
}

// 调用一次，带超时
function generate(svc, params) {
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('模型在限定时间内没有返回')), REQUEST_TIMEOUT_MS);
  });
  return Promise.race([svc.generateWorkspaceText(params), timeout]).finally(() => clearTimeout(timer));
}

// 接口报错时原因在 err.data.code 和 err.message 里
const isOutputLimitError = (err) => String(err?.message || '').includes('maxOutputTokens');
function describeError(err) {
  const code = typeof err?.data?.code === 'string' ? err.data.code : '';
  const msg = String(err?.message || err);
  if (code === 'provider_not_found' || code === 'model_not_found') return '没有认出输入区当前选的模型';
  if (code === 'model_request_timeout' || /timeout|timed out/i.test(msg)) return '模型在限定时间内没有返回';
  if (code === 'invalid_model_request') {
    if (/maxOutputTokens/i.test(msg)) return '模型不接受这次请求的输出上限';
    if (/Reasoning level/i.test(msg)) return '模型不认这个思考档位';
  }
  return msg;
}

// 发给模型的内容：有引用卡片时先交代记号，然后是指令和原话
function buildRequest(draft) {
  const lines = [];
  if (draft.mentions.length) {
    const [open, close] = draft.mark;
    const pairs = draft.mentions.map((n, i) => `${open}${i + 1}${close} 是「${String(n.markdown || '').slice(0, 200)}」`).join('；');
    lines.push(`这条提问里有 ${open}1${close} 这样的记号，每个记号代表使用者在输入框里引用的一项内容。记号对照：${pairs}。改写后必须原样保留每一个记号：不增、不减、不改写记号本身，位置按语义放在合适的地方。`);
  }
  lines.push(INSTRUCTION, draft.text, '-----', '只输出改写后的提问。');
  return lines.join('\n');
}

// 用输入区当前选的模型改写。返回 { text, unchanged }；模型认为不用改时 unchanged 为真
async function requestRewrite(draft, box, input) {
  const svc = findServiceContainer()?.zcodeAgentService;
  if (typeof svc?.generateWorkspaceText !== 'function') throw new Error('没有找到应用的文字生成服务');
  const ctx = contextOf(input);
  if (!ctx.workspacePath) throw new Error('没有找到输入区所属的工作区');
  const model = modelOf(box);
  if (!model) throw new Error('没有认出输入区当前选的模型');
  // 改写是件简单的事，思考档位取最低的一档（应用自己的辅助调用也这么取）。这个接口要求档位和输出上限都必须显式给，
  // 输出上限还不能超过模型允许的值
  const specs = specsOf(ctx.view, model);
  const reasoningLevel = model.levels[0] || levelsOf(specs)[0] || model.thought;
  if (!reasoningLevel) throw new Error('没有认出这个模型的思考档位');
  const allowed = Number(specs.maxOutputTokens?.max);
  let maxOutputTokens = allowed > 0 ? Math.min(MAX_OUTPUT_TOKENS, Math.floor(allowed)) : MAX_OUTPUT_TOKENS;
  const params = () => ({
    workspacePath: ctx.workspacePath,
    ...(ctx.workspaceIdentity ? { workspaceIdentity: ctx.workspaceIdentity } : {}),
    selection: { providerId: model.providerId, modelId: model.modelId, options: { reasoningLevel } },
    messages: [{ role: 'user', content: buildRequest(draft) }],
    querySource: QUERY_SOURCE,
    maxOutputTokens,
  });
  let res;
  try {
    res = await generate(svc, params());
  } catch (err) {
    // 规格里没写输出上限、模型实际允许的又比我们用的小：退到更小的值再试一次
    if (!(maxOutputTokens > FALLBACK_OUTPUT_TOKENS && isOutputLimitError(err))) throw err;
    maxOutputTokens = FALLBACK_OUTPUT_TOKENS;
    res = await generate(svc, params());
  }
  const text = cleanResult(res?.text);
  if (!text && /max|length|limit/i.test(String(res?.finishReason || ''))) throw new Error('模型的输出被截断了，没有拿到改写结果');
  return { text, unchanged: text === draft.text.trim() };
}

// ---------------------------------------------------------------------------
// 按钮动作
// ---------------------------------------------------------------------------

// 光标放到输入框末尾。点按钮时没有抢焦点，所以输入框原来有焦点就仍有；用户已经点到别处去了就不动焦点
function caretToEnd(input) {
  try {
    if (document.activeElement !== input) return;
    const last = input.lastChild;
    if (!last) return;
    const range = document.createRange();
    range.selectNodeContents(last);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  } catch {
    // 光标放不到末尾不影响结果
  }
}

const sessionOf = (box) => box.closest('[data-session-id]')?.getAttribute('data-session-id') || '';

async function enhance(c) {
  const { box, input } = c;
  const api = editorApi(input);
  if (!api) {
    showToast('没有找到输入框的编辑接口，无法改写');
    return;
  }
  let state;
  try {
    state = api.getEditorState().toJSON();
  } catch {
    showToast('没有读出输入框里的内容，没有改写');
    return;
  }
  const draft = readDraft(state);
  if (!draft) {
    showToast('输入框里有暂不支持改写的内容，没有替换');
    return;
  }
  if (!apiText(api, input).trim()) return; // 按钮是灰的，这里只是保险
  if (draft.text.length > MAX_TEXT) {
    showToast(`输入框里的内容太长（超过 ${MAX_TEXT} 字），没有改写`);
    return;
  }
  const before = stateJson(api);
  const session = sessionOf(box);
  busy.set(input, true);
  syncComposer(c);
  try {
    const res = await requestRewrite(draft, box, input);
    // 等待期间输入框换了内容（或换了会话）：不替换
    if (editorApi(input) !== api || sessionOf(box) !== session || stateJson(api) !== before) {
      showToast('输入框的内容在改写期间变了，没有替换');
      return;
    }
    if (!res.text) {
      showToast('模型没有返回改写结果，输入框没有改动');
      return;
    }
    if (res.unchanged) {
      showToast('这个问题已经比较完整，没有改动');
      return;
    }
    if (!marksIntact(res.text, draft.mentions.length, draft.mark)) {
      showToast('改写结果没有保住引用的内容，没有替换');
      return;
    }
    api.setEditorStateJson(JSON.stringify(buildState(state, draft, res.text)));
    records.set(input, { before, afterText: apiText(api, input) });
    caretToEnd(input);
    showToast('已改写输入框里的提问，点旁边的按钮可以撤销');
  } catch (err) {
    showToast(`改写失败：${describeError(err)}`);
  } finally {
    busy.delete(input);
    syncComposer(c);
  }
}

function undo(c) {
  const rec = records.get(c.input);
  const api = editorApi(c.input);
  if (!rec || !api) return;
  try {
    api.setEditorStateJson(rec.before);
    records.delete(c.input);
    caretToEnd(c.input);
  } catch (err) {
    showToast(`没能撤销：${err?.message || err}`);
  }
  syncComposer(c);
}

function onButton(c) {
  if (!enabled || busy.has(c.input)) return;
  if (records.has(c.input)) undo(c);
  else void enhance(c);
}

function scan() {
  if (!enabled) {
    for (const btn of document.querySelectorAll(`[${BTN_MARK}]`)) btn.remove();
    return;
  }
  // 输入区已经不在页面上的，改写状态和撤销记录一并丢掉
  for (const input of [...busy.keys(), ...records.keys()]) {
    if (!input.isConnected) {
      busy.delete(input);
      records.delete(input);
    }
  }
  for (const c of composers()) syncComposer(c);
}

// scheduleOnce 返回的是包装函数：挂着的时候再调不会重新排队。输入时每次按键都会触发监听，最多每 300 毫秒同步一次
const scheduleScan = scheduleOnce(scan, 300);

export function startPromptEnhance() {
  ensureStyle();
  const apply = (cfg) => {
    enabled = cfg?.features?.promptEnhance !== false;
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
  window.__zcperPromptEnhance = {
    // 调试用：按钮数、有没有在改写、有没有可撤销的（不含输入框内容）
    state: () => ({
      enabled,
      buttons: document.querySelectorAll(`[${BTN_MARK}]`).length,
      busy: busy.size,
      undoable: records.size,
    }),
  };
  new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true, characterData: true });
  window.addEventListener('resize', scheduleScan);
  scheduleScan();
}
