// 回归测试用的可控时钟。无头回归在页面的其他脚本之前把它装进页面（scripts/test-popup.mjs），它接管 Date 和
// setTimeout / setInterval。做法和 Playwright 的 page.clock、Cypress 的 cy.clock 是同一种：
// - 不拨动它时和平时完全一样：真实时间照常流动，到点的计时器照常触发；
// - 回归脚本调 window.__zcperClock.setJump(总共拨动的毫秒数) 把时间往前拨，到点的计时器按先后顺序逐个触发，
//   每触发一个就等页面发出去的网络请求收尾。所以「等台账期过去」「登记作废后别的窗口接手」这类事一瞬间就完成，
//   不用真的等几秒。后台服务那一侧的时钟由回归脚本同步拨动（src/host/clock.mjs）。
// 它只在回归里存在，正式使用的注入脚本里没有这个东西。
(() => {
  if (window.__zcperClock) return;
  const RealDate = window.Date;
  const realNow = () => RealDate.now();
  const realSetTimeout = window.setTimeout.bind(window);
  const realClearTimeout = window.clearTimeout.bind(window);
  // 已经拨了多少记在会话存储里：页面刷新之后，新文档从同一个位置接着走，不然刷新一下时间就退回去了
  const SAVED_KEY = '__zcperClockJump';
  let savedJump = 0;
  try { savedJump = Number(sessionStorage.getItem(SAVED_KEY)) || 0; } catch { /* 读不了就从零开始 */ }
  let jump = savedJump; // 已经往前拨了多少毫秒；虚拟时间 = 真实时间 + jump
  const vnow = () => realNow() + jump;

  // Date：不带参数的 new Date() 和 Date.now() 读虚拟时间，带参数的照旧
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(vnow());
      else super(...args);
    }
    static now() {
      return vnow();
    }
  }
  window.Date = FakeDate;

  let seq = 0;
  const timers = new Map(); // 编号 -> { at: 到点的虚拟时刻, fn, args, every: 间隔（0 表示只跑一次） }
  const NATIVE_ID_BASE = 1e9; // 交给浏览器自己跑的计时器，编号加上这个数，和虚拟计时器区分开
  const add = (fn, delay, args, every) => {
    seq += 1;
    timers.set(seq, { at: vnow() + delay, fn, args, every: every ? Math.max(delay, 1) : 0 });
    return seq;
  };
  window.setTimeout = (fn, ms, ...args) => {
    const delay = Number(ms) || 0;
    // 延迟为 0 的意思是「下一拍就跑」，不是在等时间：照旧交给浏览器。这样自己接着自己排的零延迟循环
    // 不会在拨时间时被当成无穷多个到点的计时器
    if (delay <= 0) return NATIVE_ID_BASE + realSetTimeout(fn, 0, ...args);
    return add(fn, delay, args, false);
  };
  window.setInterval = (fn, ms, ...args) => add(fn, Math.max(1, Number(ms) || 1), args, true);
  window.clearTimeout = (id) => {
    if (id >= NATIVE_ID_BASE) realClearTimeout(id - NATIVE_ID_BASE);
    else timers.delete(id);
  };
  window.clearInterval = window.clearTimeout;

  // 取出最早到点、并且不晚于 until 的那个计时器。只跑一次的取走，按间隔跑的排到 until 之后。
  // due 是它这一回到点的时刻（按间隔跑的计时器排到下一次之后，at 已经不是这一回的时刻了）
  const takeNext = (until) => {
    let best = null;
    for (const [id, t] of timers) {
      if (t.at <= until && (!best || t.at < best.t.at)) best = { id, t, due: t.at };
    }
    if (!best) return null;
    if (best.t.every) {
      // 一次拨过好几个周期时只触发一次（和 Playwright 的 fastForward 一样），免得拨一小时要把每秒一次的计时器跑三千六百遍
      const passed = Math.floor((until - best.t.at) / best.t.every);
      best.t.at += (passed + 1) * best.t.every;
    } else {
      timers.delete(best.id);
    }
    return best;
  };
  const fire = (t) => {
    try {
      t.fn.apply(window, t.args);
    } catch (err) {
      queueMicrotask(() => { throw err; }); // 和浏览器一样：计时器里抛的错不吞掉，报到控制台
    }
  };
  // 真实时间照常流动：过几毫秒看一眼有没有到点的计时器
  realSetTimeout(function loop() {
    for (let n = takeNext(vnow()); n; n = takeNext(vnow())) fire(n.t);
    realSetTimeout(loop, 4);
  }, 4);

  // 数着页面发出去、还没回来的网络请求（记着地址，排查时看得到卡在哪个请求上），拨时间时等它们收尾
  const inflightUrls = [];
  const realFetch = window.fetch;
  if (typeof realFetch === 'function') {
    window.fetch = function fetchCounted(...args) {
      const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || String(args[0]);
      inflightUrls.push(url);
      const done = () => { const i = inflightUrls.indexOf(url); if (i >= 0) inflightUrls.splice(i, 1); };
      return realFetch.apply(this, args).then(
        (res) => { done(); return res; },
        (err) => { done(); throw err; },
      );
    };
  }
  const inflight = () => inflightUrls.length;
  const channel = new MessageChannel();
  let onTurn = null;
  channel.port1.onmessage = () => { const fn = onTurn; onTurn = null; if (fn) fn(); };
  const turn = () => new Promise((resolve) => { onTurn = resolve; channel.port2.postMessage(0); }); // 让出一拍，不占时间
  const pause = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
  // 等请求收尾最多等一秒半：个别请求本来就要等很久（比如排队等别的窗口的重置锁），不能让拨时间一直卡在它上面
  const settle = async () => {
    const deadline = performance.now() + 1500;
    for (let i = 0; i < 2000 && performance.now() < deadline; i += 1) {
      if (inflight() > 0) await pause(1);
      else {
        await turn();
        if (inflight() === 0) { await turn(); if (inflight() === 0) { await turn(); if (inflight() === 0) return; } }
      }
    }
  };

  let queue = Promise.resolve(); // 拨动排成队一个一个来
  window.__zcperClock = {
    now: vnow,
    get jump() { return jump; },
    get pending() { return inflightUrls.slice(); }, // 还没回来的请求地址，排查用
    get waiting() { return [...timers.values()].map((t) => Math.round(t.at - vnow())).sort((a, b) => a - b).slice(0, 12); }, // 离到点还有多久（毫秒），最近的十二个
    // 把时间拨到「真实时间 + total 毫秒」。只能往前：total 不比已经拨的量大就不动。返回触发了多少个计时器。
    // 回归里有几处等待是同时在跑的，会同时来好几次拨动：两个一起拨会把时间拨乱，所以排队
    setJump: (total) => {
      const run = queue.then(() => jumpTo(total));
      queue = run.catch(() => {});
      return run;
    },
  };

  async function jumpTo(total) {
    const target = Math.max(0, Number(total) || 0);
    if (target <= jump) return 0;
    let fired = 0;
    for (let guard = 0; guard < 5000; guard += 1) {
      const n = takeNext(realNow() + target);
      if (!n) break;
      jump = Math.max(jump, n.due - realNow()); // 虚拟时间走到这个计时器这一回到点的那一刻再触发它
      fire(n.t);
      fired += 1;
      await settle();
    }
    jump = target;
    try { sessionStorage.setItem(SAVED_KEY, String(jump)); } catch { /* 存不了就算了，刷新后会退回去，下一次拨动再补上 */ }
    await settle();
    return fired;
  }
})();
