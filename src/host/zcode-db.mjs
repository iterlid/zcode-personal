// 只读访问 ZCode 自己的本地数据库，给几个增强功能提供它们在界面上拿不到的数据：
// - tasks-index.sqlite（~/.zcode/v2/）：任务标题（会话编号 → 任务名）、项目与根目录（项目编号 → 文件夹路径）、
//   会话状态（停没停、出错原因、所用模型，智能继续用）
// - db.sqlite（~/.zcode/cli/db/）：模型请求的用量记录（算当前会话的输出速率）
// 一律只读打开、查完即关：常驻的只读连接会挡住 ZCode 自己整理日志文件。库不存在、结构变了，
// 或者运行时不带 node:sqlite 时返回空结果，由各项功能自行降级，不影响其他功能。
import fs from 'node:fs';
import path from 'node:path';

let sqlitePromise = null;
function loadSqlite() {
  if (!sqlitePromise) {
    sqlitePromise = import('node:sqlite').catch((err) => {
      sqlitePromise = null;
      throw err;
    });
  }
  return sqlitePromise;
}

// dataRoot 就是 ~/.zcode：本项目的配置和 ZCode 自己的数据放在同一个目录下
const tasksIndexFile = (dataRoot) => path.join(dataRoot, 'v2', 'tasks-index.sqlite');
const usageFile = (dataRoot) => path.join(dataRoot, 'cli', 'db', 'db.sqlite');

// 出错时返回带 __error 的对象，调用方按「没有数据」处理
async function query(file, fn) {
  if (!fs.existsSync(file)) return { __error: '数据库文件不存在' };
  let db = null;
  try {
    const { DatabaseSync } = await loadSqlite();
    db = new DatabaseSync(file, { readOnly: true });
    return fn(db);
  } catch (err) {
    return { __error: err?.message || String(err) };
  } finally {
    try {
      db?.close();
    } catch {
      // 已经关了
    }
  }
}

// 会话编号：ZCode 生成的是 sess_ 或 session_ 加一串字符；回归测试里的模拟编号用连字符，一并接受
const SESSION_ID_RE = /^(?:sess|session)[_-][A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_IDS = 200;

// 会话编号 → 任务名（顺带带上它所属的工作区与项目，点链接跳转时要用）。回答正文里的会话编号
// 要显示成任务名，一次最多查 200 个
export async function taskTitles(dataRoot, ids) {
  const clean = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => SESSION_ID_RE.test(String(id))))].slice(0, MAX_IDS);
  if (!clean.length) return {};
  const rows = await query(tasksIndexFile(dataRoot), (db) => {
    const stmt = db.prepare('SELECT task_id, title, cli_title, task_status, workspace_path, workspace_identity, project_id FROM tasks WHERE task_id = ? AND deleted = 0');
    const out = [];
    for (const id of clean) {
      const row = stmt.get(id);
      if (row) out.push(row);
    }
    return out;
  });
  if (!rows || rows.__error) return {};
  const out = {};
  for (const r of rows) {
    const text = (v) => (v == null ? '' : String(v));
    out[String(r.task_id)] = {
      title: text(r.title) || text(r.cli_title),
      status: text(r.task_status),
      workspacePath: text(r.workspace_path),
      workspaceIdentity: text(r.workspace_identity),
      projectId: text(r.project_id),
    };
  }
  return out;
}

// 智能继续要的会话状态（按会话编号查）：停没停、为什么停、用的哪个模型、在哪个工作区。
// 这些都是应用自己写进索引的：回合失败后状态写成 error，出错原因在 meta_json 的 lastError 里
// （reason 是应用的归类，如 rate_limited；detail 里带那次请求的编号）。
// 注意索引里的状态只在回合结束时更新，回合进行中它还是上一次的值（可能是 completed，也可能是 error）。
// 所以「现在是不是在运行」不能看这里，要问应用（注入侧的 listActiveTaskIds）
const MAX_ERROR_TEXT = 300;
export async function taskStates(dataRoot, ids) {
  const clean = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => SESSION_ID_RE.test(String(id))))].slice(0, MAX_IDS);
  if (!clean.length) return {};
  // 读的时候可能正赶上应用在写这个库（它提交的那几毫秒里，别的连接读会被拒）。稍等再读一次；
  // 两次都读不到就报错。读不到不等于这些会话不存在：当成空结果的话，页面会把等额度的会话放弃、
  // 把「看着它停下」的记录清掉。报错之后页面会把这一轮查看跳过去（2026-12-26 回归里出现过一次）
  const read = () => query(tasksIndexFile(dataRoot), (db) => {
    const stmt = db.prepare('SELECT task_id, task_status, model, workspace_path, workspace_identity, host_id, archived, updated_at, title, meta_json FROM tasks WHERE task_id = ? AND deleted = 0');
    const out = [];
    for (const id of clean) {
      const row = stmt.get(id);
      if (row) out.push(row);
    }
    return out;
  });
  let rows = await read();
  if (rows?.__error) {
    await new Promise((r) => setTimeout(r, 80));
    rows = await read();
  }
  if (!rows || rows.__error) throw new Error(`读不到应用的会话索引：${rows?.__error || '没有结果'}`);
  const out = {};
  for (const r of rows) {
    let meta = {};
    try {
      meta = r.meta_json ? JSON.parse(r.meta_json) : {};
    } catch {
      meta = {};
    }
    if (!meta || typeof meta !== 'object') meta = {};
    const err = meta.lastError && typeof meta.lastError === 'object' ? meta.lastError : null;
    const attr = err?.attribution && typeof err.attribution === 'object' ? err.attribution : {};
    const text = (v) => (v == null ? '' : String(v));
    out[String(r.task_id)] = {
      title: text(meta.title) || text(r.title),
      status: text(r.task_status),
      model: text(meta.model) || text(r.model),
      workspacePath: text(r.workspace_path),
      workspaceIdentity: text(r.workspace_identity),
      hostId: text(r.host_id),
      archived: Boolean(r.archived),
      updatedAt: Number(r.updated_at) || 0,
      lastError: err ? {
        code: text(err.code),
        message: String(err.message ?? '').slice(0, MAX_ERROR_TEXT),
        detail: String(err.detail ?? '').slice(0, MAX_ERROR_TEXT),
        reason: text(attr.reason),
        statusCode: Number(attr.statusCode) || 0,
        providerErrorCode: text(attr.providerErrorCode),
      } : null,
    };
  }
  return out;
}

// 当前会话的输出速率：最近几次请求合计，输出 token 合计 ÷ 净生成耗时合计。单次请求的算法与应用
// 开发者工具里的 TPS 是同一种；应用的工具取不到首个输出的时间时不显示，这里读的本地记录只记了
// 思考和文字的第一段，没有记工具调用的参数。
// 只看最近一次请求会跳得很厉害。只有工具调用、没有思考和文字的请求，ZCode 不记它的首 token 时间，
// 而它的时间几乎全花在等第一段内容上，单看它算出来只有每秒几个 token；测得出的请求之间快慢也差得
// 多（同一个会话里单次算出来从每秒 40 到 135 都有）。所以取多次请求合计。
// 查询必须走会话编号的索引：只按 session_id 查，规划器还会改去按请求来源扫全表（会话库有好几个 GB），
// 所以用 INDEXED BY 指定；索引名变了会报错，按没有数据处理
const RATE_ROWS = 200; // 最多往前看多少次请求
const RATE_REQUESTS = 5; // 最多合计几次请求
// 只算最近一次请求完成前这段时间内完成的请求。用 4 个会话各 400 次请求的记录试过：取 5 次、限 10 分钟，
// 相邻两次显示的变化超过三成的次数是 0 到 15 次；限 60 秒是 1 到 40 次，单次请求很长（一两分钟）时
// 60 秒里常常只装得下一次请求，等于没平均
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MIN_OUTPUT = 500; // 没有首 token 时间的请求，输出不到这个数就测不出速度
const RATE_CAP = 1000; // tokens/s，扣掉首 token 时间后超过它的是整段一次性返回，不是真实速度

// 一次请求的净生成耗时（毫秒）：请求总耗时减去等第一个 token 的时间。测不出速度的返回 null：
// - 没有首 token 时间的请求，整段耗时里有一段是等待。输出够多时等待占的比例小，按整段耗时算；
//   输出很少时几乎全是等待，不算
// - 扣掉首 token 时间后速率超过 RATE_CAP 的，是整段一次性返回，首末只差几十毫秒
function genMsOf(row) {
  const dur = Number(row.duration_ms);
  const ttft = Number(row.time_to_first_token_ms);
  const out = Number(row.output_tokens);
  if (!(dur > 0) || !(out > 0)) return null;
  if (ttft > 0) {
    const gap = dur - ttft;
    return gap > 0 && (out * 1000) / gap <= RATE_CAP ? gap : null;
  }
  return out >= RATE_MIN_OUTPUT ? dur : null;
}

// 返回 { tps, requests, outputTokens, genMs, skipped, stale }；算不出来时 tps 为 null，reason 说明原因：
// no-requests 是会话还没有完成的请求，unmeasurable 是有完成的请求但都测不出速度，
// unreadable 是用量库读不出来（error 带原因）。
// skipped 是同一模型、比用上的请求更新的请求里测不出速度的次数；stale 为 true 表示最近 10 分钟的请求
// 都测不出速度，显示的是往前找到的最近一次测得出的请求
export async function sessionRate(dataRoot, sessionId) {
  const none = (reason) => ({ tps: null, reason });
  const id = String(sessionId || '');
  if (!SESSION_ID_RE.test(id)) return none('no-requests');
  const rows = await query(usageFile(dataRoot), (db) => db.prepare(
    `SELECT completed_at, duration_ms, time_to_first_token_ms, output_tokens, provider_id, model_id
       FROM model_usage INDEXED BY model_usage_session_turn_idx
      WHERE session_id = ? AND query_source = 'main_turn' AND status = 'completed' AND completed_at IS NOT NULL
      ORDER BY completed_at DESC LIMIT ${RATE_ROWS}`,
  ).all(id));
  // 用量库读不出来（被占用、ZCode 升级后索引名变了）不等于会话没有完成的请求，分开报
  if (rows?.__error) return { tps: null, reason: 'unreadable', error: rows.__error };
  if (!rows || !rows.length) return none('no-requests');

  // 从最近一次请求往前，只取同一个模型的请求：会话中途换过模型时，不把两种模型的速度混在一起
  const modelOf = (r) => `${r.provider_id}|${r.model_id}`;
  const same = [];
  for (const r of rows) {
    if (modelOf(r) !== modelOf(rows[0])) break;
    same.push(r);
  }
  const measurable = (r) => {
    const genMs = genMsOf(r);
    return genMs ? { out: Number(r.output_tokens), genMs } : null;
  };
  const pack = (list, extra) => {
    const total = list.reduce((acc, r) => ({ out: acc.out + r.out, genMs: acc.genMs + r.genMs }), { out: 0, genMs: 0 });
    return { tps: (total.out * 1000) / total.genMs, requests: list.length, outputTokens: total.out, genMs: total.genMs, ...extra };
  };

  const anchor = Number(same[0].completed_at);
  const used = [];
  let skipped = 0;
  let i = 0;
  for (; i < same.length; i += 1) {
    if (used.length >= RATE_REQUESTS || Number(same[i].completed_at) < anchor - RATE_WINDOW_MS) break;
    const one = measurable(same[i]);
    if (one) used.push(one);
    else skipped += 1;
  }
  if (used.length) return pack(used, { skipped, stale: false });
  // 最近 10 分钟的请求都测不出速度：往前找最近一次测得出的请求，单独显示它的数值
  for (; i < same.length; i += 1) {
    const one = measurable(same[i]);
    if (one) return pack([one], { skipped: 0, stale: true });
  }
  return none('unmeasurable');
}

// 项目编号 → 文件夹路径。只给本机项目：远程主机上的目录在本机打不开。多个目录时主目录排最前
export async function projectRoots(dataRoot, projectId) {
  const id = String(projectId || '');
  if (!PROJECT_ID_RE.test(id)) return [];
  const rows = await query(tasksIndexFile(dataRoot), (db) => db.prepare(
    `SELECT r.root_path AS rootPath, r.is_primary AS isPrimary, r.position AS position
       FROM projects p JOIN project_roots r ON r.project_id = p.project_id
      WHERE p.project_id = ? AND p.deleted = 0 AND (p.host_id = 'local' OR p.host_id IS NULL)
      ORDER BY r.is_primary DESC, r.position ASC`,
  ).all(id));
  if (!rows || rows.__error) return [];
  return rows
    .filter((r) => typeof r.rootPath === 'string' && r.rootPath)
    .map((r) => ({ path: r.rootPath, primary: Boolean(r.isPrimary) }));
}
