// 真机自驱动调试器：点击/悬停/拖拽/键入/截图/控制台抓取，全部走 CDP 真实输入事件。
// 用法: node scripts/debug.mjs <命令> [参数] [--port 9339]
//   shot [名字]                  整窗截图 → docs/screenshots/dev/<名字>.png
//   click <x> <y>                坐标点击
//   move <x> <y>                移动鼠标到坐标（不点击）
//   clicksel <选择器> [序号]      点击第 N 个匹配元素的中心（默认第 0 个，真实鼠标事件）
//   hover <选择器> [序号]         悬停到元素中心
//   selinfo <选择器>              元素的位置/尺寸/可见性
//   drag <x1> <y1> <x2> <y2>     真实拖拽（16 步插值）
//   key <名> [修饰键]             按键，如 key d alt、key Escape；修饰: alt ctrl shift meta
//   type <文本>                  向当前焦点键入文本
//   eval <js>                    页面执行并返回
//   console [n]                  最近 n 条控制台消息（默认 20）
//   wait <毫秒>                  等待
import fs from 'node:fs';
import { CdpConnection, listPageTargets } from '../src/host/cdp.mjs';

const argv = process.argv.slice(2);
const portIdx = argv.indexOf('--port');
const port = portIdx >= 0 ? parseInt(argv.splice(portIdx, 2)[1], 10) : 9339;
const [cmd, ...rest] = argv;
const OUT = 'docs/screenshots/dev';

// modifiers 位：Alt=1 Ctrl=2 Meta=4 Shift=8
const MOD_BITS = { alt: 1, ctrl: 2, shift: 8, meta: 4 };
const KEY_CODES = { enter: [13, 'Enter'], escape: [27, 'Escape'], tab: [9, 'Tab'], backspace: [8, 'Backspace'] };

function parseKey(name) {
  if (KEY_CODES[name.toLowerCase()]) {
    const [vk, key] = KEY_CODES[name.toLowerCase()];
    return { key, code: key, windowsVirtualKeyCode: vk };
  }
  if (/^[a-z]$/i.test(name)) return { key: name.toLowerCase(), code: `Key${name.toUpperCase()}`, windowsVirtualKeyCode: name.toUpperCase().charCodeAt(0) };
  if (/^[0-9]$/.test(name)) return { key: name, code: `Digit${name}`, windowsVirtualKeyCode: 48 + Number(name) };
  return { key: name, code: name, windowsVirtualKeyCode: 0 };
}

const targets = await listPageTargets(port);
const vis = [];
for (const t of targets.filter((t) => t.url.startsWith('file:'))) {
  const c = new CdpConnection(t.webSocketDebuggerUrl);
  await c.connect(5000);
  const r = await c.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true });
  vis.push({ conn: c, target: t, visible: r?.result?.value === 'visible' });
  if (vis[vis.length - 1].visible) break;
}
const page = vis.find((v) => v.visible) || vis[0];
if (!page) {
  console.log('没有找到 ZCode 页面');
  process.exit(1);
}
const conn = page.conn;
await conn.send('Page.enable');
await conn.send('Runtime.enable');

const consoleBuf = [];
conn.onSession('', (m) => {
  if (m.type === 'event' && m.method === 'Runtime.consoleAPICalled') {
    consoleBuf.push({
      type: m.params.type,
      text: (m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 200),
    });
  }
});

const evalJs = async (expr) => {
  const r = await conn.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r?.exceptionDetails) return 'EXC: ' + (r.exceptionDetails.exception?.description || '').slice(0, 200);
  return r?.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mouse(type, x, y, extra = {}) {
  await conn.send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), pointerType: 'mouse', ...extra });
}

async function clickAt(x, y) {
  await mouse('mouseMoved', x, y);
  await sleep(60);
  await mouse('mousePressed', x, y, { button: 'left', clickCount: 1 });
  await sleep(40);
  await mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 });
}

async function clickSel(selector, index = 0) {
  const rect = await evalJs(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(selector)})]; const el = els[${index}]; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, vis: r.width > 0 && r.height > 0 }; })()`);
  if (!rect || typeof rect !== 'object') throw new Error(`找不到元素: ${selector}`);
  if (!rect.vis) throw new Error(`元素不可见: ${selector}`);
  await clickAt(rect.x, rect.y);
  console.log(`已点击 ${selector}[${index}] @ (${Math.round(rect.x)}, ${Math.round(rect.y)})`);
  return rect;
}

async function hoverSel(selector, index = 0) {
  const rect = await evalJs(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(selector)})]; const el = els[${index}]; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!rect) throw new Error(`找不到元素: ${selector}`);
  await mouse('mouseMoved', rect.x, rect.y);
  console.log(`已悬停 ${selector}`);
}

async function shoot(name) {
  fs.mkdirSync(OUT, { recursive: true });
  const file = `${OUT}/${name || 'shot'}-${new Date().toISOString().slice(5, 16).replace('T', '-')}.png`;
  const r = await conn.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  console.log('已保存', file);
}

async function drag(x1, y1, x2, y2) {
  await mouse('mouseMoved', x1, y1);
  await mouse('mousePressed', x1, y1, { button: 'left', clickCount: 1 });
  const steps = 16;
  for (let i = 1; i <= steps; i++) {
    await mouse('mouseMoved', x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps);
    await sleep(25);
  }
  await mouse('mouseReleased', x2, y2, { button: 'left', clickCount: 1 });
  console.log(`已拖拽 (${x1},${y1}) → (${x2},${y2})`);
}

async function pressKey(name, mods = []) {
  const spec = parseKey(name);
  const modBits = mods.reduce((acc, m) => acc | (MOD_BITS[m] || 0), 0);
  if (mods.includes('alt')) await conn.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: MOD_BITS.alt, key: 'Alt', windowsVirtualKeyCode: 18, code: 'AltLeft' });
  const base = { modifiers: modBits, ...spec };
  await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
  // char 事件只对可打印单字符有效，特殊键只发 keyDown/keyUp
  if (/^[a-z0-9]$/i.test(spec.key)) await conn.send('Input.dispatchKeyEvent', { type: 'char', text: spec.key, ...base });
  await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  if (mods.includes('alt')) await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 0, key: 'Alt', windowsVirtualKeyCode: 18, code: 'AltLeft' });
  console.log(`已按键 ${mods.join('+')}${mods.length ? '+' : ''}${name}`);
}

switch (cmd) {
  case 'shot': await shoot(rest[0]); break;
  case 'click': await clickAt(Number(rest[0]), Number(rest[1])); break;
  case 'move': await mouse('mouseMoved', Number(rest[0]), Number(rest[1])); console.log('已移动到', rest[0], rest[1]); break;
  case 'clicksel': await clickSel(rest[0], Number(rest[1] || 0)); break;
  case 'hover': await hoverSel(rest[0], Number(rest[1] || 0)); break;
  case 'selinfo': console.log(await evalJs(`(() => { const el = document.querySelector(${JSON.stringify(rest[0])}); if (!el) return '(无)'; const r = el.getBoundingClientRect(); return JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), text: (el.textContent || '').trim().slice(0, 60) }); })()`)); break;
  case 'drag': await drag(Number(rest[0]), Number(rest[1]), Number(rest[2]), Number(rest[3])); break;
  case 'key': await pressKey(rest[0], rest.slice(1)); break;
  case 'type': {
    const text = rest.join(' ');
    await conn.send('Input.insertText', { text });
    console.log('已键入:', text);
    break;
  }
  case 'eval': console.log(await evalJs(rest.join(' '))); break;
  case 'console': {
    const n = Number(rest[0] || 20);
    for (const e of consoleBuf.slice(-n)) console.log(`[${e.type}]`, e.text);
    if (!consoleBuf.length) console.log('(本次运行期间没有控制台消息)');
    break;
  }
  case 'wait': await sleep(Number(rest[0]) || 500); break;
  default:
    console.log('未知命令:', cmd, '— 可用: shot click clicksel hover selinfo drag key type eval console wait');
}
if (cmd !== 'console' && consoleBuf.some((e) => e.type === 'error')) {
  console.log('-- 本次运行捕获到页面报错:');
  for (const e of consoleBuf.filter((e) => e.type === 'error').slice(0, 5)) console.log('  [error]', e.text);
}
await sleep(120);
conn.close();
