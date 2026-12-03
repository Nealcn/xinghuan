#!/usr/bin/env node
/*
  Agent 战术大屏 · 实时数据服务
  ------------------------------------------------------------------
  零依赖。只做一件事：把 Claude Code 的会话记录 tail 出来，聚合成
  神经星环认识的形状，通过 SSE 推给页面。

    node server.js                    跟随本项目最新的会话
    node server.js --project <目录>   锁定某个项目（别的 VS Code 窗口）
    node server.js --file <path>      锁定某个 .jsonl
    node server.js --port 9000        换端口
    node server.js --once             只打印一次快照就退出（调试用）
*/
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/* ================= 配置 ================= */

const HOME = os.homedir();
const PROJECTS_ROOT = path.join(HOME, '.claude', 'projects');
const ROOT = __dirname;                    // index.html 所在目录
const TICK_MS = 1000;                     // SSE 推送间隔
const TAIL_MAX = 4 * 1024 * 1024;         // 单次最多读 4MB，防一次性吃爆
const EVENT_KEEP = 400;                   // 事件环形缓冲长度
const SUBAGENT_LIVE_MS = 20000;           // 20s 内有写入 = 还在跑

// 工具 → 神经团索引。必须和 index.html 里的 AG 顺序严格一致。
const TOOL_AGENT = {
  Read: 1, NotebookRead: 1,
  Grep: 2, Glob: 2, ToolSearch: 2,
  Edit: 3, MultiEdit: 3, Write: 3, NotebookEdit: 3,
  Bash: 4, BashOutput: 4, KillShell: 4, KillBash: 4,
  Agent: 5, Task: 5, SendMessage: 5, TaskStop: 5, ListAgents: 5,
  WebFetch: 6, WebSearch: 6,
  TodoWrite: 8, ExitPlanMode: 8, EnterPlanMode: 8,
  Skill: 9,
  getDiagnostics: 11, ReportFindings: 11, Monitor: 11, ScheduleWakeup: 11,
  AskUserQuestion: 11, TaskOutput: 11, TaskCreate: 11, TaskGet: 11, TaskList: 11, TaskUpdate: 11,
};
const AGENT_COUNT = 14;
const REVIEW = 7, CRAWLER = 13, CHIEF = 0;

/* ================= 小工具 ================= */

const nfmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const clip = (s, n) => (s == null ? '' : String(s).replace(/\s+/g, ' ').trim().slice(0, n));
const base = (p) => (p ? String(p).split(/[\\/]/).pop() : '');

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const mimeOf = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';

/** 和 Claude Code 一致的目录名：把路径里的非字母数字全部换成 - */
function slugify(p) {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

/** 把工具调用压成一句人话，给日志面板用 */
function toolText(name, input) {
  const i = input || {};
  switch (name) {
    case 'Read': return `Read ${base(i.file_path)}${i.offset ? ':' + i.offset : ''}`;
    case 'Edit': return `Edit ${base(i.file_path)}`;
    case 'Write': return `Write ${base(i.file_path)}`;
    case 'NotebookEdit': return `Notebook ${base(i.notebook_path)}`;
    case 'Grep': return `Grep ${clip(i.pattern, 24)}`;
    case 'Glob': return `Glob ${clip(i.pattern, 24)}`;
    case 'Bash': return `Bash ${clip(i.command, 42)}`;
    case 'BashOutput': return `BashOutput ${clip(i.bash_id, 12)}`;
    case 'KillShell': return 'KillShell';
    case 'Agent': return `Agent ${clip(i.description || i.subagent_type, 30)}`;
    case 'SendMessage': return `SendMessage ${clip(i.summary || i.to, 26)}`;
    case 'TaskStop': return `TaskStop ${clip(i.task_id, 12)}`;
    case 'ListAgents': return 'ListAgents';
    case 'Skill': return `Skill ${clip(i.skill, 24)}`;
    case 'WebFetch': return `WebFetch ${clip(i.url, 34)}`;
    case 'WebSearch': return `WebSearch ${clip(i.query, 28)}`;
    case 'TodoWrite': return `TodoWrite ${(i.todos || []).length} 项`;
    case 'ExitPlanMode': return 'ExitPlanMode';
    case 'EnterPlanMode': return 'EnterPlanMode';
    case 'ReportFindings': return `ReportFindings ${(i.findings || []).length} 条`;
    case 'getDiagnostics': return 'getDiagnostics';
    case 'Monitor': return 'Monitor';
    case 'ScheduleWakeup': return 'ScheduleWakeup';
    default: return name || 'tool';
  }
}

/** 一次工具调用落到哪个神经团 —— 索引必须与 index.html 的 AG 对齐 */
function agentOf(name, input) {
  if (!name) return CHIEF;
  if (name.startsWith('mcp__')) return 10;                       // 外部 MCP
  const p = input && (input.file_path || input.notebook_path);
  if (p && /[\\/]memory[\\/]/.test(String(p))) return 12;          // 记忆 / 归档
  if (name === 'Write' && p && /\.(md|markdown)$/i.test(String(p))) return 12;
  return TOOL_AGENT[name] != null ? TOOL_AGENT[name] : CHIEF;
}

/* ================= 会话发现 ================= */
// Claude Code 的 CLI 和 VS Code 扩展写的是同一套记录（~/.claude/projects/<项目>/<会话>.jsonl），
// 所以别的 VS Code 窗口里跑的会话同样能接。难点是「同时开着多个窗口时跟哪一个」。

function listProjects() {
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()); }
  catch { return []; }
  return dirs.map((d) => ({ name: d.name, dir: path.join(PROJECTS_ROOT, d.name) }));
}

/** 某个项目目录里最新的会话文件 */
function newestIn(dir) {
  let files = [];
  try { files = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  let newest = null;
  for (const f of files) {
    if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;   // 跳过 subagents 子目录
    const fp = path.join(dir, f.name);
    let st;
    try { st = fs.statSync(fp); } catch { continue; }
    if (!newest || st.mtimeMs > newest.mtime) newest = { file: fp, mtime: st.mtimeMs };
  }
  return newest;
}

/** --project 既接受真实路径，也接受启动时打印的那个项目目录名 */
function normalizeProjectSlug(raw) {
  if (!raw) return null;
  try { if (fs.statSync(path.join(PROJECTS_ROOT, raw)).isDirectory()) return raw; } catch { /* 不是目录名 */ }
  return slugify(path.resolve(raw));
}

/**
 * 默认对齐哪个项目。依次尝试：--project → server.js 所在项目 → 启动目录。
 * server.js 放在 <项目>/repo/ 下，所以它的上一级通常就是 Claude Code 的工作目录。
 */
function resolveProjectSlug(preferSlug) {
  // 大小写不敏感：__dirname 给的是 C:\…，而 Claude 建目录时用的是小写 c--
  const byLower = new Map(listProjects().map((p) => [p.name.toLowerCase(), p.name]));
  const tries = [preferSlug, slugify(path.dirname(ROOT)), slugify(process.cwd())];
  for (const t of tries) {
    if (!t) continue;
    const hit = byLower.get(String(t).toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/** strict = 明确指定了项目（--project / 面板切换）：找不到就返回 null，不许退回全局最新 */
function discoverSession(preferFile, preferSlug, strict) {
  if (preferFile) {
    try {
      const st = fs.statSync(preferFile);
      return { file: path.resolve(preferFile), mtime: st.mtimeMs, slug: null };
    } catch { /* 指定的文件不在，退回自动发现 */ }
  }
  const slug = resolveProjectSlug(preferSlug);
  if (slug) {
    const hit = newestIn(path.join(PROJECTS_ROOT, slug));
    if (hit) return { ...hit, slug };
    if (strict) return null;                  // 锁定的项目暂时没有会话
  }
  if (strict) return null;
  // 兜底：全局最新，保证至少能看到东西
  let best = null;
  for (const p of listProjects()) {
    const hit = newestIn(p.dir);
    if (hit && (!best || hit.mtime > best.mtime)) best = { ...hit, slug: p.name };
  }
  return best;
}

/* ---------- 项目展示名：目录名把中文换成了 -，只能从会话里的 cwd 还原 ---------- */

// 只按文件缓存：cwd 对一个会话文件是常量，而 mtime 每秒都在变，
// 带上 mtime 会导致每帧都重读 64KB（snapshot 每个 SSE 连接每秒调一次）
const cwdCache = new Map();

function projectCwd(sessionFile) {
  if (!sessionFile) return null;
  if (cwdCache.has(sessionFile)) return cwdCache.get(sessionFile);

  let cwd = null, fd = null;
  try {
    fd = fs.openSync(sessionFile, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    // 逐行 parse 而不是正则：JSON 里的路径转义用正则很容易出错
    for (const ln of buf.subarray(0, n).toString('utf8').split('\n')) {
      if (!ln.trim()) continue;
      try {
        const o = JSON.parse(ln);
        if (o && typeof o.cwd === 'string' && o.cwd) { cwd = o.cwd; break; }
      } catch { /* 最后半行，跳过 */ }
    }
  } catch { /* 读不到就算了，退回 slug */ }
  finally { if (fd != null) try { fs.closeSync(fd); } catch {} }

  cwdCache.set(sessionFile, cwd);
  if (cwdCache.size > 400) cwdCache.clear();
  return cwd;
}

function projectLabel(sessionFile, slug) {
  const cwd = projectCwd(sessionFile);
  if (cwd) return path.basename(cwd) || cwd;
  return slug || '—';
}

/** 给 /api/projects 用的列表，按最近活动倒序 */
function listProjectSummaries() {
  const rows = [];
  for (const p of listProjects()) {
    const hit = newestIn(p.dir);
    if (!hit) continue;
    let sessions = 0;
    try { sessions = fs.readdirSync(p.dir).filter((f) => f.endsWith('.jsonl')).length; } catch { /* 忽略 */ }
    const cwd = projectCwd(hit.file);
    rows.push({
      slug: p.name,
      name: cwd ? (path.basename(cwd) || cwd) : p.name,
      cwd: cwd || '',
      mtime: hit.mtime,
      sessions,
      active: p.name === sessionSlug,
    });
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  const top = rows.slice(0, 20);
  // 当前跟随的项目就算很旧也要在列表里，否则面板上标不出「当前」
  const act = rows.find((r) => r.active);
  if (act && !top.includes(act)) top.push(act);
  return top;
}

/* ================= 增量 tail ================= */

function makeTicker() {
  return { file: null, offset: 0, rest: '' };
}

/** 读新增字节，按行切。返回解析后的对象数组。 */
function tail(t, file) {
  if (t.file !== file) { t.file = file; t.offset = 0; t.rest = ''; }
  let st;
  try { st = fs.statSync(file); } catch { return []; }
  if (st.size < t.offset) { t.offset = 0; t.rest = ''; }      // 文件被截断/重建
  if (st.size === t.offset) return [];

  // 从上次的位置接着读，单次最多 TAIL_MAX 字节；剩下的下一轮继续。
  // 不能直接跳到 size-TAIL_MAX，否则大文件回放时会丢掉开头的记录（比如只写一次的 cost-state）。
  const from = t.offset;
  const len = Math.min(TAIL_MAX, st.size - from);
  const buf = Buffer.allocUnsafe(len);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, len, from);
  } catch { return []; }
  finally { if (fd != null) try { fs.closeSync(fd); } catch {} }

  t.offset = from + len;                                       // 只推进真正读到的部分
  const text = t.rest + buf.toString('utf8');
  const lines = text.split('\n');
  t.rest = lines.pop();                                        // 最后半行留到下次
  const out = [];
  for (const ln of lines) {
    if (!ln.trim()) continue;
    try { out.push(JSON.parse(ln)); } catch { /* 坏行跳过 */ }
  }
  return out;
}

/* ================= 聚合器 ================= */

function createAggregator() {
  const S = {
    run: 1,                        // 代次：切换项目时 +1，前端据此判断要不要清场
    seq: 0,
    events: [],                    // 环形缓冲，前端按 seq 增量取
    toolStart: new Map(),          // tool_use_id → {ts,name,input,agent}
    running: new Map(),            // agent 索引 → 正在跑的工具
    outs: new Array(AGENT_COUNT).fill(0),
    tok: new Array(AGENT_COUNT).fill(0),
    bad: new Array(AGENT_COUNT).fill(0),
    calls: 0, ok: 0, fail: 0,
    tokIn: 0, tokOut: 0, cacheRead: 0, cacheCreate: 0,
    subagents: new Map(),          // id → {type,desc,model,lines,running,ts}
    model: '—', sessionId: '—', cwd: '—',
    lastText: '',
    // 去重：同一条 assistant 消息会被拆成多行重复写入，usage 完全相同
    msgSeen: new Set(),            // message.id 已计过 token
    toolSeen: new Set(),           // tool_use.id 已计过
    doneSeen: new Set(),           // tool_result 已计过
    pendingUsage: new Map(),       // message.id → usage，等该消息的 tool_use 出现再归属
    msgCat: new Map(),             // message.id → 归属神经团
    cost: null,                    // cost-state 给的权威累计
  };

  function push(ev) {
    ev.seq = ++S.seq;
    S.events.push(ev);
    if (S.events.length > EVENT_KEEP) S.events.splice(0, S.events.length - EVENT_KEEP);
    return ev;
  }

  /**
   * 切换项目时把聚合器整个归零。必须逐字段清——
   * 尤其是几个 seen/Map，漏了会把新会话的工具当成「已经处理过」。
   */
  function reset() {
    S.run++;
    S.seq = 0;
    S.events.length = 0;
    S.toolStart.clear();
    S.running.clear();
    S.outs.fill(0);
    S.tok.fill(0);
    S.bad.fill(0);
    S.calls = S.ok = S.fail = 0;
    S.tokIn = S.tokOut = S.cacheRead = S.cacheCreate = 0;
    S.subagents.clear();
    S.msgSeen.clear();
    S.toolSeen.clear();
    S.doneSeen.clear();
    S.pendingUsage.clear();
    S.msgCat.clear();
    S.cost = null;
    S.model = '—'; S.sessionId = '—'; S.cwd = '—';
    S.lastText = '';
  }

  /** 把一次 API 响应的 usage 记到某个神经团头上（同一条消息只调一次） */
  function creditUsage(u, agent, ts) {
    const inTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    const outTok = u.output_tokens || 0;
    // work = 不含缓存的真实增量，和底部 TOKENS 的口径对齐（那个数取自 cost-state）
    const work = (u.input_tokens || 0) + outTok;
    S.tokIn += inTok; S.tokOut += outTok;
    S.cacheRead += u.cache_read_input_tokens || 0;
    S.cacheCreate += u.cache_creation_input_tokens || 0;
    S.tok[agent] += work;
    push({ ts, kind: 'usage', agent, tok: work, inTok, outTok });
  }

  /** 处理一行会话记录 */
  function ingest(rec) {
    if (!rec || typeof rec !== 'object') return;
    if (rec.sessionId) S.sessionId = rec.sessionId;
    if (rec.cwd) S.cwd = rec.cwd;

    // cost-state：权威的累计用量与真实美元成本，优先于逐条累加
    if (rec.type === 'cost-state') {
      const mu = rec.modelUsage || {};
      let inTok = 0, outTok = 0, cacheRead = 0, cacheCreate = 0;
      for (const k of Object.keys(mu)) {
        const m = mu[k] || {};
        inTok += m.inputTokens || 0;
        outTok += m.outputTokens || 0;
        cacheRead += m.cacheReadInputTokens || 0;
        cacheCreate += m.cacheCreationInputTokens || 0;
      }
      S.cost = { usd: rec.totalCostUSD || 0, in: inTok, out: outTok, cacheRead, cacheCreate };
      if (rec.modelUsage) {
        const keys = Object.keys(mu);
        if (keys.length) S.model = keys[keys.length - 1];
      }
      return;
    }

    const msg = rec.message;
    if (!msg || typeof msg !== 'object') return;
    const ts = Date.parse(rec.timestamp || '') || Date.now();
    const mid = msg.id || rec.uuid || '';

    if (rec.type === 'assistant') {
      if (msg.model) S.model = msg.model;
      const blocks = Array.isArray(msg.content) ? msg.content : [];

      // 1) 先收 tool_use（同一条消息的多行里 tool_use.id 唯一，但仍防御）
      for (const b of blocks) {
        if (!b || b.type !== 'tool_use' || !b.id) continue;
        if (S.toolSeen.has(b.id)) continue;
        S.toolSeen.add(b.id);

        const agent = agentOf(b.name, b.input);
        const text = toolText(b.name, b.input);
        S.calls++;
        S.toolStart.set(b.id, { ts, name: b.name, input: b.input, agent, text });
        S.running.set(agent, { id: b.id, name: b.name, text, ts });
        push({ ts, kind: 'tool', phase: 'start', agent, tool: b.name, text, id: b.id });

        // 该消息第一次出现工具时，定下 token 的归属方
        if (mid && !S.msgCat.has(mid)) {
          S.msgCat.set(mid, agent);
          const pend = S.pendingUsage.get(mid);
          if (pend) { S.pendingUsage.delete(mid); creditUsage(pend, agent, ts); }
        }
      }

      // 2) usage 每条 message.id 只计一次（同一条消息会被拆成 2~4 行重复写入）
      const u = msg.usage;
      if (u && mid && !S.msgSeen.has(mid)) {
        S.msgSeen.add(mid);
        if (S.msgCat.has(mid)) creditUsage(u, S.msgCat.get(mid), ts);
        else S.pendingUsage.set(mid, u);        // tool_use 还没到，先挂着
        if (S.msgSeen.size > 20000) S.msgSeen.clear();
        if (S.msgCat.size > 20000) S.msgCat.clear();
        if (S.pendingUsage.size > 2000) S.pendingUsage.clear();
      }

      const txt = blocks.find((b) => b && b.type === 'text' && b.text);
      if (txt) S.lastText = clip(txt.text, 80);
      return;
    }

    if (rec.type === 'user') {
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const b of blocks) {
        if (!b || b.type !== 'tool_result' || !b.tool_use_id) continue;
        if (S.doneSeen.has(b.tool_use_id)) continue;
        S.doneSeen.add(b.tool_use_id);

        const start = S.toolStart.get(b.tool_use_id);
        const agent = start ? start.agent : CHIEF;
        const ok = !b.is_error;
        if (ok) S.ok++; else S.fail++;
        if (!ok) S.bad[agent] = 1;
        S.outs[agent]++;
        S.running.delete(agent);
        S.toolStart.delete(b.tool_use_id);
        push({
          ts, kind: 'tool', phase: 'done', agent, tool: start ? start.name : 'tool',
          text: start ? start.text : '', id: b.tool_use_id, ok,
        });
      }
    }
  }

  /** 扫子代理目录 */
  function scanSubagents(sessionFile) {
    // 子代理记录在 <项目目录>/<会话 id>/subagents/ 下
    const sid = path.basename(sessionFile).replace(/\.jsonl$/, '');
    const cands = [
      path.join(path.dirname(sessionFile), sid, 'subagents'),
      path.join(path.dirname(sessionFile), 'subagents'),
    ];
    const dir = cands.find((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
    if (!dir) return;
    let files = [];
    try { files = fs.readdirSync(dir); } catch { return; }
    const now = Date.now();
    for (const f of files) {
      if (!f.endsWith('.meta.json')) continue;
      const id = f.replace(/\.meta\.json$/, '');
      const fp = path.join(dir, f);
      let meta = null, mt = 0, lines = 0;
      try { meta = JSON.parse(fs.readFileSync(fp, 'utf8')); mt = fs.statSync(fp).mtimeMs; } catch { continue; }
      try {
        const ap = path.join(dir, id + '.jsonl');
        const st = fs.statSync(ap);
        mt = Math.max(mt, st.mtimeMs);
        lines = countLines(ap);
      } catch { /* 还没开始写 */ }
      S.subagents.set(id, {
        id, type: meta.agentType || 'agent', desc: meta.description || '', model: meta.model || '',
        lines, running: now - mt < SUBAGENT_LIVE_MS, ts: mt,
      });
    }
  }

  const lineCache = new Map();
  function countLines(fp) {
    let st;
    try { st = fs.statSync(fp); } catch { return 0; }
    const key = fp + ':' + st.size;
    if (lineCache.has(key)) return lineCache.get(key);
    let n = 0;
    try {
      const txt = fs.readFileSync(fp, 'utf8');
      for (let i = 0; i < txt.length; i++) if (txt.charCodeAt(i) === 10) n++;
    } catch { n = 0; }
    lineCache.set(key, n);
    if (lineCache.size > 200) lineCache.clear();
    return n;
  }

  /** 产出快照；sinceSeq 用于给 SSE 客户端做增量 */
  function snapshot(sessionFile, sinceSeq) {
    const subs = [...S.subagents.values()];
    const runningSubs = subs.filter((s) => s.running);
    const cur = [];
    for (let i = 0; i < AGENT_COUNT; i++) {
      const r = S.running.get(i);
      cur.push({
        i,
        cur: r ? { id: r.id, name: r.text, prog: Math.min(.95, (Date.now() - r.ts) / 4000) } : null,
        outs: S.outs[i],
        tok: Math.round(S.tok[i]),
        bad: S.bad[i],
      });
    }
    // cost-state 存在时以它为准（它是 Claude Code 自己的权威累计），否则退回逐条累加
    const c = S.cost;
    const tokIn = c ? c.in : S.tokIn;
    const tokOut = c ? c.out : S.tokOut;
    const cRead = c ? c.cacheRead : S.cacheRead;
    const cCreate = c ? c.cacheCreate : S.cacheCreate;
    const tokTotal = tokIn + tokOut;
    const billedIn = tokIn + cRead + cCreate;
    const cacheHit = billedIn ? cRead / billedIn : 0;

    return {
      ts: Date.now(),
      run: S.run,
      live: true,
      project: { slug: sessionSlug, name: projectLabel(sessionFile, sessionSlug) },
      session: {
        id: S.sessionId, file: sessionFile, model: S.model, cwd: S.cwd,
      },
      agents: cur,
      events: sinceSeq == null ? S.events.slice(-40) : S.events.filter((e) => e.seq > sinceSeq),
      seq: S.seq,
      metrics: {
        toolCalls: S.calls, ok: S.ok, fail: S.fail,
        tokens: tokTotal, tokIn, tokOut,
        cacheHit: Math.max(0, Math.min(1, cacheHit)),
        costUSD: c ? c.usd : null,
      },
      subagents: {
        running: runningSubs.length,
        total: subs.length,
        fail: 0,
        current: runningSubs.length ? `${runningSubs[0].type} · ${clip(runningSubs[0].desc, 40)}` : '',
        list: subs.slice(-6).map((s) => ({ type: s.type, desc: clip(s.desc, 40), running: s.running })),
      },
    };
  }

  return { ingest, scanSubagents, snapshot, reset, S };
}

/* ================= HTTP ================= */

const agg = createAggregator();
const ticker = makeTicker();
let sessionFile = null;
let sessionSlug = null;
let lastDiscover = 0;

const mtimeOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

/**
 * 决定这一刻跟哪个会话。
 * 同时开着好几个 VS Code 窗口时，谁最后敲字谁的文件最新——如果直接跟着最新走，
 * 画面会在两个窗口之间来回跳。所以：当前会话还活跃（60 秒内写过）就不让位，
 * 且新会话要比它新至少 5 秒才切。
 */
/** 换到另一个会话文件时把聚合器整体归零——跨会话的数据不能混在一起 */
function adoptSession(file, slug) {
  if (sessionFile === file) { sessionSlug = slug; return; }
  sessionFile = file;
  sessionSlug = slug;
  ticker.file = null; ticker.offset = 0; ticker.rest = '';
  agg.reset();
}

function refreshSession(preferFile, preferSlug) {
  const now = Date.now();
  if (preferFile) {
    adoptSession(path.resolve(preferFile), null);
    return sessionFile;
  }
  if (sessionFile && now - lastDiscover < 5000) return sessionFile;
  lastDiscover = now;

  // 明确锁定某个项目时不许退回全局最新，否则切到空项目会静默跳到别的窗口
  const cand = discoverSession(null, preferSlug, !!preferSlug);
  if (!cand) return sessionFile;
  if (!sessionFile) { adoptSession(cand.file, cand.slug); return sessionFile; }
  if (cand.file === sessionFile) { sessionSlug = cand.slug; return sessionFile; }

  const curM = mtimeOf(sessionFile);
  const curAge = now - curM;
  const clearlyNewer = cand.mtime - curM >= 5000;
  if (curAge < 60000 && curM > 0) return sessionFile;   // 当前还在写，不抢
  if (curM > 0 && !clearlyNewer) return sessionFile;
  adoptSession(cand.file, cand.slug);
  return sessionFile;
}

const PREFS = { file: null, slug: null };   // 由 CLI 参数决定，--file 优先级最高

function pump() {
  const f = refreshSession(PREFS.file, PREFS.slug);
  if (!f) return [];
  const recs = tail(ticker, f);
  for (const r of recs) agg.ingest(r);
  agg.scanSubagents(f);
  return recs;
}

function startServer(opts) {
  const preferFile = opts.file ? path.resolve(opts.file) : null;
  PREFS.file = preferFile;
  PREFS.slug = normalizeProjectSlug(opts.project);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }

    // 本地 three.js：断网也能显示 3D 星环
    if (url.pathname.startsWith('/vendor/')) {
      const rel = decodeURIComponent(url.pathname.slice('/vendor/'.length));
      const fp = path.join(ROOT, 'vendor', rel);
      if (!fp.startsWith(path.join(ROOT, 'vendor'))) {   // 防目录穿越
        res.writeHead(403, cors); return res.end('forbidden');
      }
      fs.readFile(fp, (err, buf) => {
        if (err) { res.writeHead(404, cors); return res.end('not found'); }
        res.writeHead(200, { ...cors, 'Content-Type': mimeOf(fp) });
        res.end(buf);
      });
      return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = path.join(ROOT, 'index.html');
      fs.readFile(html, (err, buf) => {
        if (err) { res.writeHead(404, cors); return res.end('index.html not found'); }
        res.writeHead(200, { ...cors, 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buf);
      });
      return;
    }

    // 大屏上的「项目」面板：列出最近活跃的项目，标出当前跟随的那个
    if (url.pathname === '/api/projects') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ active: sessionSlug, projects: listProjectSummaries() }));
      return;
    }

    // 运行时切换跟随的项目（不用重启）
    if (url.pathname === '/api/project') {
      if (req.method !== 'POST') {
        res.writeHead(405, { ...cors, Allow: 'POST', 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: '只接受 POST' }));
      }
      // 只允许本机来源改状态，挡掉随便一个网页用简单请求动配置
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        res.writeHead(403, { ...cors, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: '不允许的来源' }));
      }

      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4096) { body = ''; req.destroy(); } });
      req.on('end', () => {
        try {
          let slug = '';
          try { slug = String((JSON.parse(body || '{}') || {}).slug || '').trim(); } catch { /* 坏 JSON */ }
          if (!slug || !listProjects().some((p) => p.name === slug)) {
            res.writeHead(400, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify({ ok: false, error: '未知项目' }));
          }
          // 选的就是当前项目：什么都不动，避免无谓地重放整个会话
          if (slug !== (PREFS.slug || sessionSlug)) {
            PREFS.slug = normalizeProjectSlug(slug);
            PREFS.file = null;                     // 覆盖启动时的 --file 锁定
            sessionFile = null; sessionSlug = null; lastDiscover = 0;
            pump();                                // 换文件时 adoptSession 会 reset（run++）
            // 会话文件可能有几 MB，先连读几轮追平，剩下的交给每秒的 tick
            for (let i = 0; i < 12; i++) {
              let st;
              try { st = fs.statSync(sessionFile); } catch { break; }
              if (ticker.offset >= st.size) break;
              pump();
            }
          }
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, active: sessionSlug, run: agg.S.run, session: sessionFile }));
        } catch (e) {
          res.writeHead(500, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
        }
      });
      return;
    }

    if (url.pathname === '/api/state') {
      pump();
      const snap = agg.snapshot(sessionFile, null);
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(snap, null, 2));
      return;
    }

    if (url.pathname === '/api/stream') {
      res.writeHead(200, {
        ...cors,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      let seq = null, run = -1;             // seq = null 表示这一帧给全量
      const timer = setInterval(() => {
        try {
          pump();
          if (!sessionFile) {
            // 必须用无名的 data: 帧——浏览器的 onmessage 收不到自定义事件名
            res.write(`data: ${JSON.stringify({ live: false })}\n\n`);
            return;
          }
          // 切过项目 / 重置过聚合器：seq 归零，旧游标会让事件永远为空，必须重发全量
          if (agg.S.run !== run) { run = agg.S.run; seq = null; }
          const snap = agg.snapshot(sessionFile, seq);
          seq = snap.seq;
          res.write(`data: ${JSON.stringify(snap)}\n\n`);
        } catch (e) {
          res.write(`event: error\ndata: ${JSON.stringify({ message: String(e && e.message) })}\n\n`);
        }
      }, TICK_MS);
      const bye = () => { clearInterval(timer); try { res.end(); } catch {} };
      req.on('close', bye);
      req.on('error', bye);
      return;
    }

    if (url.pathname === '/health') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, session: sessionFile }));
      return;
    }

    res.writeHead(404, cors);
    res.end('not found');
  });

  let port = opts.port || 8787;
  const listen = () => {
    server.listen(port, '127.0.0.1', () => {
      const f = refreshSession(PREFS.file, PREFS.slug);
      console.log('');
      console.log('  AGENT 战术大屏 · 实时服务');
      console.log('  ────────────────────────────────────');
      console.log('  打开    http://localhost:' + port);
      console.log('  快照    http://localhost:' + port + '/api/state');
      console.log('  项目    ' + (sessionSlug || (PREFS.file ? '（指定文件）' : '（全局最新）')));
      console.log('  会话    ' + (f || '（还没找到，等一下会自动发现）'));
      if (!PREFS.file && !PREFS.slug) {
        console.log('');
        console.log('  想固定跟某个窗口：node server.js --project <该项目的目录>');
      }
      console.log('');
    });
  };
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && port < (opts.port || 8787) + 20) { port++; listen(); }
    else { console.error('启动失败：', e.message); process.exit(1); }
  });
  listen();
  return server;
}

/* ================= CLI ================= */

function parseArgs(argv) {
  const o = { port: Number(process.env.PORT) || 8787, file: '', project: '', once: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') o.port = Number(argv[++i]) || o.port;
    else if (a === '--file') o.file = argv[++i] || '';
    else if (a === '--project') o.project = argv[++i] || '';
    else if (a === '--once') o.once = true;
    else if (a === '--list') o.list = true;
  }
  return o;
}

const opts = parseArgs(process.argv);

// 列出所有项目，按最近活动排序——用来挑「跟哪个 VS Code 窗口」
if (opts.list) {
  const rows = listProjects().map((p) => {
    const hit = newestIn(p.dir);
    return hit ? { ...p, ...hit } : null;
  }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);

  const ago = (ms) => {
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 90) return s + ' 秒前';
    if (s < 5400) return Math.round(s / 60) + ' 分钟前';
    if (s < 172800) return Math.round(s / 3600) + ' 小时前';
    return Math.round(s / 86400) + ' 天前';
  };
  console.log('');
  console.log('  最近活动的项目（按写入时间排序）');
  console.log('  ────────────────────────────────────────────────');
  for (const r of rows.slice(0, 15)) {
    console.log('  ' + r.name.padEnd(46) + ago(r.mtime));
  }
  console.log('');
  console.log('  锁定其中一个：node server.js --project <上面那一列>');
  console.log('');
  process.exit(0);
}

if (opts.once) {
  PREFS.file = opts.file ? path.resolve(opts.file) : null;
  PREFS.slug = normalizeProjectSlug(opts.project);
  const f = refreshSession(PREFS.file, PREFS.slug);
  if (!f) { console.error('没找到会话文件'); process.exit(1); }
  // 大文件要分几轮才读完（每轮最多 TAIL_MAX），循环追平再输出
  for (let i = 0; i < 200; i++) {
    let st;
    try { st = fs.statSync(f); } catch { break; }
    if (ticker.offset >= st.size) break;
    pump();
  }
  console.log(JSON.stringify(agg.snapshot(f, null), null, 2));
  process.exit(0);
} else {
  startServer(opts);
}
