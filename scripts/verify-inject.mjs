// 联调验证脚本：连上调试端口，逐个页面检查注入状态。
// 用法: node scripts/verify-inject.mjs [端口]
import { CdpConnection, listPageTargets } from '../src/host/cdp.mjs';

const port = parseInt(process.argv[2] || '9339', 10);
const targets = await listPageTargets(port);
if (!targets.length) {
  console.log('没有找到任何 page 目标');
  process.exit(0);
}
for (const t of targets) {
  const conn = new CdpConnection(t.webSocketDebuggerUrl);
  try {
    await conn.connect(5000);
    const res = await conn.send('Runtime.evaluate', {
      expression:
        `JSON.stringify({url: location.href.slice(0, 80), ` +
        `boot: !!window.__ZCODE_PERSONAL__, injected: !!window.__zcperInjected, ` +
        `badge: !!document.getElementById('zcper-avatar-mark'), ready: document.readyState})`,
      returnByValue: true,
    });
    console.log(`[${t.title || '-'}]`, res?.result?.value ?? JSON.stringify(res));
  } catch (err) {
    console.log(`[${t.url?.slice(0, 60)}] 检查失败: ${err.message}`);
  } finally {
    conn.close();
  }
}
