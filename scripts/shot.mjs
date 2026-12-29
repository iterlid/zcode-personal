// 真机联调截图工具：看"原版样子"和"修改后样子"的回路。
// 用法（ZCode 需已用 bin/zcode-personal 启动，调试端口开着）：
//   node scripts/shot.mjs full [名字]              整窗截图
//   node scripts/shot.mjs el "<选择器>" [名字]     元素裁剪截图（scale 2）
//   node scripts/shot.mjs hover "<选择器>" [名字]  真实悬停该元素后截图（触发原生浮窗）
//   node scripts/shot.mjs toggle                  开/关全部个人功能（原版↔修改后）
// 通用选项：--port 9339 --wait 毫秒（截图前等待，默认 600）--out 目录（默认 docs/screenshots/dev）
// 例子：
//   node scripts/shot.mjs toggle && node scripts/shot.mjs full 原版
//   node scripts/shot.mjs toggle && node scripts/shot.mjs hover '[data-testid="chat-model-select-trigger"]' 修改后
import fs from 'node:fs';
import path from 'node:path';
import { CdpConnection, listPageTargets } from '../src/host/cdp.mjs';

function parseArgs(argv) {
  const out = { mode: argv[0] || 'full', selector: '', name: '', port: 9339, wait: 600, out: 'docs/screenshots/dev' };
  const positional = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = parseInt(argv[++i], 10) || 9339;
    else if (a === '--wait') out.wait = parseInt(argv[++i], 10) || 600;
    else if (a === '--out') out.out = argv[++i];
    else positional.push(a);
  }
  if ((out.mode === 'el' || out.mode === 'hover') && positional.length) out.selector = positional.shift();
  out.name = positional.shift() || out.mode;
  return out;
}

const args = parseArgs(process.argv.slice(2));
const targets = await listPageTargets(args.port);
// 选主界面页：优先有模型选择器的，否则第一个 file:// 页面
let page = null;
for (const t of targets.filter((t) => t.url.startsWith('file:'))) {
  const c = new CdpConnection(t.webSocketDebuggerUrl);
  await c.connect(5000);
  const r = await c.send('Runtime.evaluate', { expression: `!!document.querySelector('[data-testid="chat-model-select-trigger"]')`, returnByValue: true });
  if (r?.result?.value) { page = { conn: c, target: t }; break; }
  if (!page) page = { conn: c, target: t };
  c.close();
}
if (!page) {
  console.log('没有找到 ZCode 页面');
  process.exit(1);
}
const conn = page.conn;
await conn.send('Page.enable');

const evalJs = async (expr) => {
  const r = await conn.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || '页面执行出错');
  return r?.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 用 CDP 真实鼠标事件悬停（React 能感知，原生浮窗才会弹）
async function realHover(selector) {
  const rect = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!rect) throw new Error(`找不到元素: ${selector}`);
  await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(rect.x), y: Math.round(rect.y) });
}

async function shoot(name) {
  const params = { format: 'png', captureBeyondViewport: false };
  if (args.mode === 'el') {
    const rect = await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(args.selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
    if (!rect) throw new Error(`找不到元素: ${args.selector}`);
    params.clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 2 };
  }
  const r = await conn.send('Page.captureScreenshot', params);
  fs.mkdirSync(args.out, { recursive: true });
  const file = path.join(args.out, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  console.log('已保存', file);
}

if (args.mode === 'toggle') {
  // 读当前状态再取反，写成一次往返
  const next = await evalJs(`fetch(window.__ZCODE_PERSONAL__.helperUrl + '/config').then(r => r.json()).then(cfg => {
    const on = cfg.features.badge !== false || cfg.features.dashboard !== false || cfg.features.contextPop !== false;
    const next = { badge: !on, dashboard: !on, contextPop: !on };
    return fetch(window.__ZCODE_PERSONAL__.helperUrl + '/config', {
      method: 'POST',
      headers: { 'x-zcper-token': window.__ZCODE_PERSONAL__.token, 'content-type': 'application/json' },
      body: JSON.stringify({ features: next }),
    }).then(r => r.json()).then(() => (on ? '修改后→原版（功能已全关）' : '原版→修改后（功能已全开）'));
  })`);
  console.log(next);
} else {
  if (args.mode === 'hover') await realHover(args.selector);
  await sleep(args.wait);
  await shoot(args.name + '-' + new Date().toISOString().slice(5, 16).replace('T', '-'));
}
conn.close();
