// 智能继续在多个窗口之间的两道协调，都放在所有窗口共用的后台服务里（页面各跑一份脚本，互相看不见）。
//
// 一、重置的互斥与台账（createResetLock）。
// 「自动用重置卡」在每个窗口里各跑一份，而额度是整个账号一份：重置一次，所有窗口的额度都回来，
// 所以由后台服务决定同一时刻哪个窗口可以重置，别的窗口只发接续文本。
// - 重置锁：同一个账号同一时刻只发给一个窗口。持有它的窗口 60 秒内没交还就自动作废
//   （窗口中途关了也不会一直占着）
// - 台账：记下每个账号最近一次重置成功的时间。3 分钟内刚重置过的账号不再发重置锁，
//   直接告诉来排队的窗口「已经重置过，只继续」。别的窗口发现额度为零时手里的数据可能是
//   一分钟前的，不能靠它判断要不要重置
import { randomBytes } from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createResetLock({
  cooldownMs = 3 * 60 * 1000,
  leaseMs = 60 * 1000,
  waitMs = 45 * 1000,
  stepMs = 250,
  now = Date.now,
} = {}) {
  const locks = new Map(); // 账号 → { ticket, expiresAt }
  const ledger = new Map(); // 账号 → { at, label, session }

  // 这个账号现在有没有窗口持着有效的重置锁；过期了的顺手清掉
  const holder = (key) => {
    const held = locks.get(key);
    if (!held) return null;
    if (held.expiresAt <= now()) {
      locks.delete(key);
      return null;
    }
    return held;
  };

  // 这个账号最近一次重置成功的记录；过了台账期就不算
  const recent = (key) => {
    const entry = ledger.get(key);
    if (!entry) return null;
    if (now() - entry.at > cooldownMs) {
      ledger.delete(key);
      return null;
    }
    return entry;
  };

  return {
    holder,

    // 来排重置锁。别的窗口正在重置就等它做完（最多 waitMs），排到了先看台账：
    // 刚重置过就不发锁，告诉它只继续。拿到锁返回 { grant: true, ticket }，交还时要带上这个 ticket
    async begin(key, session = '') {
      const until = now() + waitMs;
      while (holder(key)) {
        if (now() >= until) return { grant: false, reason: 'busy' };
        await sleep(stepMs);
      }
      const done = recent(key);
      if (done) return { grant: false, reason: 'already-reset', at: done.at, label: done.label, session: done.session };
      const ticket = randomBytes(12).toString('base64url');
      locks.set(key, { ticket, expiresAt: now() + leaseMs, session });
      return { grant: true, ticket };
    },

    // 交还重置锁。used 为真表示这次真的用掉了一次重置，记进台账。
    // 记账不看锁还在不在：权过期之后窗口才报告「用掉了」，额度也确实被重置过，照样要记
    end(key, ticket, { used = false, label = '', session = '' } = {}) {
      if (used) ledger.set(key, { at: now(), label, session });
      const held = locks.get(key);
      if (held && held.ticket === ticket) locks.delete(key);
    },

    // 不经排队的重置成功了（使用者在弹窗里手动用卡）：也记一笔，正在排队的窗口就不会再重置一次
    record(key, { label = '', session = '' } = {}) {
      ledger.set(key, { at: now(), label, session });
    },
  };
}

// 接续的跨窗口登记：同一个会话的同一趟出错，只让一个窗口去处理，并且只处理有窗口看着它发生的那一趟。
// 配置是所有窗口共用的，每个窗口都会看到同一个停在额度上的会话。没有这道登记，几个窗口会各发一条「继续」。
// 后台服务按会话记三种记录：
// - 正在处理：拿到登记的窗口在处理（接续进行中，或者停在等额度）。它每次查看会话时续期，
//   leaseMs 内没续期就自动作废，别的窗口可以接手（窗口中途关了也不会一直占着）
// - 已处理：记下这个会话最近处理完的是哪一趟出错。同一趟出错再来登记，直接告诉它「已经处理过」
// - 看到过：记下有窗口看着它发生的是哪一趟出错（页面在自己的查看里看到会话从没停下变成停下，来登记时带 fresh）。
//   智能继续只自动接续这样的出错：会话停下的时候没有任何窗口开着智能继续的（脚本启动前就停下了、
//   停下之后才给这个会话打开策略），不自动接续。新打开的窗口、重新加载过的页面没有看着它发生，
//   靠这条记录知道「有别的窗口看着」，可以接手
// event 是页面给的一趟出错的标识（出错详情里那次请求的编号），同一会话的新一趟出错与它不同
export function createContinueClaim({ leaseMs = 90 * 1000, keepMs = 24 * 3600 * 1000, now = Date.now } = {}) {
  const claims = new Map(); // 会话编号 → { ticket, event, expiresAt }
  const finished = new Map(); // 会话编号 → { event, at, sent, note }
  const seen = new Map(); // 会话编号 → { event, at }

  const held = (session) => {
    const c = claims.get(session);
    if (!c) return null;
    if (c.expiresAt <= now()) {
      claims.delete(session);
      return null;
    }
    return c;
  };
  const keyOk = (session) => typeof session === 'string' && session.length > 0 && session.length <= 200;
  const eventOf = (event) => String(event).slice(0, 300);

  return {
    holder: (session) => held(session),

    // 要处理某个会话的某一趟出错。返回 { grant: true, ticket } 表示由这个窗口处理，续期和报告结果时要带上 ticket；
    // busy 表示另一个窗口正在处理（expiresAt 是它最晚没有续期的时间）；done 表示这一趟出错已经处理过。
    // 每种结果都带 known：有没有窗口看着这一趟出错发生。
    // fresh 为真表示来的这个窗口自己看着它发生（它看到会话从没停下变成停下），记进「看到过」
    claim(session, event = '', { fresh = false } = {}) {
      if (!keyOk(session)) return { grant: false, reason: 'bad-session', known: false };
      const ev = eventOf(event);
      if (fresh) seen.set(session, { event: ev, at: now() });
      const s = seen.get(session);
      const known = Boolean(s && s.event === ev && now() - s.at < keepMs);
      if (s && now() - s.at >= keepMs) seen.delete(session); // 过了太久的记录不再算
      const c = held(session);
      if (c) return { grant: false, reason: 'busy', expiresAt: c.expiresAt, known };
      const f = finished.get(session);
      if (f && f.event === ev && now() - f.at < keepMs) return { grant: false, reason: 'done', at: f.at, sent: f.sent, note: f.note, known };
      if (f && now() - f.at >= keepMs) finished.delete(session);
      const ticket = randomBytes(12).toString('base64url');
      claims.set(session, { ticket, event: ev, expiresAt: now() + leaseMs });
      return { grant: true, ticket, leaseMs, known };
    },

    // 持有者续期。登记已经过期、或者已经被别的窗口拿走时不生效，返回 false
    renew(session, ticket) {
      const c = held(session);
      if (!c || c.ticket !== ticket) return false;
      c.expiresAt = now() + leaseMs;
      return true;
    },

    // 不再处理这个会话（这次没做成，让别的窗口或者自己稍后再来）：只撤掉登记，不记「已处理」
    release(session, ticket) {
      const c = claims.get(session);
      if (c && c.ticket === ticket) claims.delete(session);
    },

    // 这一趟出错处理完了：发过继续（sent 为真），或者确认没有可用的动作。别的窗口看到后就不会再处理这一趟出错
    finish(session, ticket, { event = '', sent = false, note = '' } = {}) {
      const c = claims.get(session);
      if (!c || c.ticket !== ticket) return false;
      claims.delete(session);
      finished.set(session, { event: eventOf(event || c.event), at: now(), sent: sent === true, note: String(note).slice(0, 200) });
      return true;
    },

    finished: (session) => finished.get(session) || null,
    seen: (session) => seen.get(session) || null,
  };
}
