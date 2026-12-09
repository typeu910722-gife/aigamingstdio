// 歪計劃 AI 工作室 — 多 AI 協作開發
// 成員可以是 Claude Code（CLI）、Codex（CLI）、NVIDIA 或任何 OpenAI 相容 API。
// 每開一個專案就會建立一組自己的成員，多個專案可同時進行。
// 零依賴：只用 Node 內建模組（需要 Node 18 以上）。執行：node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const crypto = require('crypto');

const ROOT = __dirname;
// 讀取 .env（不會上傳到 GitHub），例如 STUDIO_PASSWORD=你的密碼
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] == null) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {}
const DATA = path.join(ROOT, 'data');
const PUB = path.join(ROOT, 'public');
const WS_ROOT = path.join(ROOT, 'workspace');
const STATE_FILE = path.join(DATA, 'state.json');
const PORT = Number(process.env.PORT) || 5180;
const IS_WIN = process.platform === 'win32';
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(WS_ROOT, { recursive: true });

// ======================================================================
// 設定與狀態
// ======================================================================
// type: claude-cli / codex-cli = 呼叫本機 CLI（自己會讀寫檔案、跑指令）
//       openai = OpenAI 相容的聊天 API（由工作室代為讀寫檔案，不能跑指令）
const DEFAULT_AGENTS = {
  claude: { name: 'Claude Code', type: 'claude-cli', cmd: 'claude', color: '#d97757', enabled: true, builtin: true,
    desc: '可直接讀寫檔案、執行指令；擅長架構規劃與複雜遊戲邏輯' },
  codex: { name: 'Codex', type: 'codex-cli', cmd: 'codex', color: '#10a37f', enabled: true, builtin: true,
    desc: '可直接讀寫檔案、執行指令；擅長實作、除錯與測試' },
  nvidia: { name: 'NVIDIA', type: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: '', model: 'meta/llama-3.3-70b-instruct',
    color: '#76b900', enabled: true, builtin: true, keyUrl: 'https://build.nvidia.com/settings/api-keys',
    desc: '透過工作室讀寫檔案、執行指令（完全自主模式）；適合關卡資料、文案、獨立模組、樣式與程式審查' },
};
const DEFAULT_SETTINGS = { mode: 'real', lead: 'claude', maxReviewRounds: 2, timeoutMin: 25, maxTokens: 8192, roundGapHours: 5, autonomy: 'full', agents: DEFAULT_AGENTS };
const PALETTE = ['#5b9dff', '#c678dd', '#e5c07b', '#56b6c2', '#ff7eb6', '#98c379', '#f78c6c'];

let state = { settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)), projects: {}, order: [], agentHealth: {}, auth: {}, quota: {} };
try {
  const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const saved = (s.settings || {}).agents || {};
  const agents = {};
  for (const id of new Set([...Object.keys(DEFAULT_AGENTS), ...Object.keys(saved)])) {
    agents[id] = { ...(DEFAULT_AGENTS[id] || {}), ...saved[id] };
    if (DEFAULT_AGENTS[id]) Object.assign(agents[id], { type: DEFAULT_AGENTS[id].type, builtin: true, desc: (saved[id] && saved[id].descCustom) ? saved[id].desc : DEFAULT_AGENTS[id].desc });
    if (!agents[id].type) agents[id].type = 'openai';
  }
  state.settings = { ...DEFAULT_SETTINGS, ...s.settings, agents };
  state.agentHealth = s.agentHealth || {};
  state.auth = s.auth || {};
  state.quota = s.quota || {};
  state.projects = s.projects || {};
  state.order = (s.order || Object.keys(state.projects)).filter(id => state.projects[id]);
  if (s.project && !state.projects[s.project.id]) { state.projects[s.project.id] = s.project; state.order.push(s.project.id); } // 舊版單一專案
} catch {}
// .env 裡的 NVIDIA_API_KEY 優先（貼一次就好）
if (process.env.NVIDIA_API_KEY && state.settings.agents.nvidia) state.settings.agents.nvidia.apiKey = process.env.NVIDIA_API_KEY.trim();
// 重啟時把進行中的工作重設回可續跑狀態
for (const p of Object.values(state.projects)) {
  p.members = p.members || Object.keys(p.agents || {});
  p.agents = p.agents || {};
  for (const t of p.tasks) if (t.status === 'doing') t.status = t.rounds ? 'rework' : 'todo'; else if (t.status === 'reviewing') t.status = 'review';
  for (const a of Object.values(p.agents)) { a.status = 'idle'; a.taskId = null; a.activity = ''; }
  p.runningLoop = false; p.paused = false; p.round = p.round || 1;
  for (const t of p.tasks) t.round = t.round || 1;
  if (['proposing', 'negotiating', 'executing'].includes(p.phase)) { p.phase = 'stopped'; p.stopped = true; }
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(state, null, 1), e => { if (!e) fs.rename(tmp, STATE_FILE, () => {}); });
  }, 300);
}

// ---------------- 推播（SSE） ----------------
const clients = new Set();
function broadcast(type, payload) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) res.write(msg);
}
function redactedSettings() {
  const s = { ...state.settings, agents: {} };
  for (const [id, a] of Object.entries(state.settings.agents)) {
    const { apiKey, ...rest } = a;
    s.agents[id] = { ...rest, hasKey: !!apiKey, keyTail: apiKey ? apiKey.slice(-4) : '' };
  }
  return s;
}
function progress(p) {
  if (p.phase === 'done') return 100;
  if (p.tasks.length && ['executing', 'waiting', 'stopped', 'error'].includes(p.phase)) {
    const w = { todo: 0, doing: .4, rework: .4, review: .7, reviewing: .8, done: 1, failed: 1 };
    return Math.round(15 + 85 * p.tasks.reduce((a, t) => a + (w[t.status] || 0), 0) / p.tasks.length);
  }
  return p.phase === 'negotiating' ? 10 : p.phase === 'proposing' ? 4 : 0;
}
function meta() {
  return {
    settings: redactedSettings(), agentHealth: state.agentHealth, ready: readyAgents(), quota: state.quota,
    projects: state.order.map(id => state.projects[id]).filter(Boolean).map(p => ({
      id: p.id, title: p.title, phase: p.phase, pct: progress(p), createdAt: p.createdAt, paused: !!p.paused, round: p.round, rounds: maxRound(p), waitUntil: p.waitUntil,
      members: p.members, busy: Object.values(p.agents).some(a => a.status && a.status !== 'idle'),
    })),
  };
}
function pushMeta() { save(); broadcast('meta', meta()); }
function push(p) { save(); if (p) broadcast('project', p); broadcast('meta', meta()); }

const liveBuf = new Map(), liveTimers = new Map();
function sendLive(pid, id, text) {
  const k = pid + ':' + id;
  liveBuf.set(k, { pid, id, text });
  if (liveTimers.has(k)) return;
  liveTimers.set(k, setTimeout(() => { liveTimers.delete(k); broadcast('live', liveBuf.get(k)); }, 250));
}

// ---------------- 小工具 ----------------
const now = () => Date.now();
const uid = () => Math.random().toString(36).slice(2, 9);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const agentCfg = id => state.settings.agents[id];
const agentName = id => (agentCfg(id) || {}).name || id;
function agentReady(id) {
  const a = agentCfg(id);
  if (!a || !a.enabled) return false;
  if (state.settings.mode === 'sim') return true;
  if (a.type === 'openai') return !!(a.apiKey && a.baseUrl && a.model);
  const h = state.agentHealth[id] || {};
  return h.installed !== false && h.loggedIn !== false; // 確定沒裝或沒登入的就不加入
}
const readyAgents = () => Object.keys(state.settings.agents).filter(agentReady);
const maxRound = p => p.tasks.reduce((m, t) => Math.max(m, t.round || 1), 1);
const onQuota = id => !!(state.quota[id] && state.quota[id].until > now());
const hm = t => new Date(t).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

// 額度用完：辨識 CLI / API 的訊息，並推估恢復時間
class QuotaError extends Error { constructor(msg, until) { super(msg); this.quota = true; this.until = until; } }
const QUOTA_RE = /usage limit|limit reached|hit your (usage )?limit|rate[ _-]?limit|quota|insufficient[_ ]credits?|out of credits|too many requests|額度|用量上限/i;
function parseReset(text) {
  const t = String(text || '');
  let m = t.match(/\|(\d{10})\b/); if (m) return +m[1] * 1000;
  m = t.match(/try again in\s+(?:(\d+)\s*(?:h|hours?))?\s*(?:(\d+)\s*(?:m|min|mins|minutes?))?/i);
  if (m && (m[1] || m[2])) return now() + ((+m[1] || 0) * 60 + (+m[2] || 0)) * 60000 + 60000;
  m = t.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (m) {
    let h = +m[1] % 12; if (!m[3] && +m[1] >= 12) h = +m[1]; if (m[3] && m[3].toLowerCase() === 'pm') h += 12;
    const d = new Date(); d.setHours(h, +m[2] || 0, 0, 0); if (d.getTime() <= now()) d.setDate(d.getDate() + 1);
    return d.getTime() + 60000;
  }
  return now() + (state.settings.roundGapHours || 5) * 3600000;
}
function quotaFrom(text, force) {
  if (!force && !QUOTA_RE.test(String(text || ''))) return null;
  return new QuotaError(String(text || '額度用完').trim().slice(-300), parseReset(text));
}
const members = p => p.members.filter(id => agentCfg(id));
const isAlive = p => !!p && state.projects[p.id] === p && !p.stopped;

function addMsg(p, from, kind, title, text) {
  p.messages.push({ id: uid(), t: now(), from, kind, title, text: String(text || '').slice(0, 20000) });
  if (p.messages.length > 600) p.messages.splice(0, p.messages.length - 600);
  push(p);
}
function setAgent(p, id, patch) {
  p.agents[id] = { ...(p.agents[id] || {}), ...patch };
  push(p);
}
// 審查人：除了負責人之外，目前審查量最少的成員
function pickReviewer(p, owner, tasks = p.tasks) {
  let ids = members(p).filter(i => i !== owner);
  if (ids.length && ids.every(onQuota) && !onQuota(owner)) return owner; // 其他人都沒額度：先自審，不讓進度卡住
  if (ids.some(i => !onQuota(i))) ids = ids.filter(i => !onQuota(i));
  if (!ids.length) return owner;
  const load = id => tasks.filter(t => t.reviewer === id).length;
  return ids.reduce((best, i) => (load(i) < load(best) ? i : best), ids[0]);
}

// ======================================================================
// JSON 擷取
// ======================================================================
function extractJSON(text) {
  if (!text) return null;
  const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1]);
  for (const b of blocks.reverse()) { try { return JSON.parse(b.trim()); } catch {} }
  for (let end = text.lastIndexOf('}'); end > 0; end = text.lastIndexOf('}', end - 1)) {
    let depth = 0;
    for (let i = end; i >= 0; i--) {
      if (text[i] === '}') depth++;
      else if (text[i] === '{' && --depth === 0) { try { return JSON.parse(text.slice(i, end + 1)); } catch { break; } }
    }
  }
  return null;
}
const stripOps = t => String(t || '').replace(/<<<(FILE|EDIT)[\s\S]*?>>>END/g, '').replace(/<<<(READ|RUN)[^\n]*>>>/g, '');
const stripJSON = t => stripOps(t).replace(/```(?:json)?[\s\S]*?```/gi, '').trim();
const stripThink = t => String(t || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*?<\/think>/i, '').trim();

// ======================================================================
// 執行成員
// ======================================================================
const LIVE_MAX = 8000;
function describeTool(name, inp, dir = '') {
  const base = dir.replace(/\\/g, '/') + '/';
  const f = x => { const v = String(x || '').replace(/\\/g, '/'); return v.startsWith(base) ? v.slice(base.length) : v.split('/').slice(-2).join('/'); };
  switch (name) {
    case 'Read': return `📖 讀取 ${f(inp.file_path)}`;
    case 'Write': return `📝 建立 ${f(inp.file_path)}`;
    case 'Edit': case 'MultiEdit': return `✏️ 修改 ${f(inp.file_path)}`;
    case 'Bash': return `⚡ 執行 ${String(inp.command || '').slice(0, 120)}`;
    case 'Glob': return `🔍 找檔案 ${inp.pattern || ''}`;
    case 'Grep': return `🔍 搜尋「${String(inp.pattern || '').slice(0, 60)}」`;
    case 'TodoWrite': return `📋 更新待辦：${(inp.todos || []).map(t => (t.status === 'completed' ? '✔' : t.status === 'in_progress' ? '▶' : '○') + t.content).join('　').slice(0, 200)}`;
    case 'WebFetch': case 'WebSearch': return `🌐 查資料 ${inp.url || inp.query || ''}`;
    default: return `🔧 ${name}`;
  }
}
const running = new Map(); // `${pid}:${agentId}` -> child process 或 API handle
function killTree(c) {
  try {
    if (c.isApi) return c.kill();
    IS_WIN ? spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true }) : c.kill();
  } catch {}
}
function stopProject(p) {
  for (const [k, c] of running) if (k.startsWith(p.id + ':')) { c.killedByUser = true; killTree(c); }
}

function runAgent(p, id, prompt, kind) {
  if (state.settings.mode === 'sim') return simAgent(p, id, kind);
  const cfg = agentCfg(id);
  if (!cfg) return Promise.reject(new Error(`成員 ${id} 已被移除`));
  if (cfg.type === 'openai') return runApiAgent(p, id, prompt, kind);
  return runCliAgent(p, id, prompt);
}

// ---------------- CLI 成員（Claude Code / Codex） ----------------
function runCliAgent(p, id, prompt) {
  const cfg = agentCfg(id);
  const key = p.id + ':' + id;
  return new Promise((resolve, reject) => {
    let args, outFile = null;
    const full = state.settings.autonomy !== 'safe';
    if (cfg.type === 'codex-cli') {
      outFile = path.join(os.tmpdir(), `codex-last-${uid()}.txt`);
      // 完全自主：不設沙盒、不詢問（可連網、裝套件、跑任何指令）；安全模式：只能寫專案資料夾
      args = ['exec', ...(full ? ['--dangerously-bypass-approvals-and-sandbox'] : ['-s', 'workspace-write']), '--skip-git-repo-check', '-o', outFile, '-'];
    } else {
      // stream-json：每一步（思考、讀檔、改檔、跑指令）都即時吐出來，畫面才看得到進度
      args = ['-p', '--permission-mode', full ? 'bypassPermissions' : 'acceptEdits', '--output-format', 'stream-json', '--verbose'];
    }
    const child = spawn(cfg.cmd, args, { cwd: p.dir, shell: IS_WIN, env: process.env, windowsHide: true });
    running.set(key, child);
    let out = '', err = '', live = '';
    const push = t => { live = (live + t).slice(-LIVE_MAX); sendLive(p.id, id, live); };
    const onData = d => push(d.toString());
    const isClaude = cfg.type === 'claude-cli';
    let lineBuf = '', claudeText = '', claudeResult = null, claudeError = false;
    const onClaude = d => {
      lineBuf += d.toString();
      let i;
      while ((i = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, i).trim(); lineBuf = lineBuf.slice(i + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { push(line + '\n'); continue; }
        if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
          for (const c of ev.message.content) {
            if (c.type === 'text' && c.text) { claudeText += c.text + '\n'; push(c.text + '\n'); }
            else if (c.type === 'tool_use') push(describeTool(c.name, c.input || {}, p.dir) + '\n');
          }
        } else if (ev.type === 'result') {
          claudeResult = typeof ev.result === 'string' ? ev.result : null;
          claudeError = !!ev.is_error;
          if (ev.is_error) push('⚠️ ' + (ev.result || ev.subtype || '錯誤') + '\n');
        }
      }
    };
    child.stdout.on('data', d => { if (isClaude) onClaude(d); else { out += d; onData(d); } });
    child.stderr.on('data', d => { err += d; onData(d); });
    const timer = setTimeout(() => { child.timedOut = true; killTree(child); }, state.settings.timeoutMin * 60000);
    child.on('error', e => { clearTimeout(timer); running.delete(key); reject(new Error(`無法啟動 ${cfg.cmd}：${e.message}`)); });
    child.on('close', code => {
      clearTimeout(timer); running.delete(key);
      let result = isClaude ? (claudeResult != null ? claudeResult : claudeText) : out;
      if (outFile) { try { result = fs.readFileSync(outFile, 'utf8') || out; fs.unlinkSync(outFile); } catch {} }
      if (child.killedByUser) return reject(new Error('已停止'));
      if (child.timedOut) return reject(new Error(`${cfg.name} 超過 ${state.settings.timeoutMin} 分鐘逾時`));
      // 額度用完：失敗結束、Claude 回報錯誤，或整段輸出很短且是額度訊息
      const tail = (result + '\n' + err + '\n' + out).slice(-2000);
      if ((code !== 0 || claudeError || result.trim().length < 400) && QUOTA_RE.test(code !== 0 || claudeError ? tail : result)) return reject(quotaFrom(tail, true));
      if (code !== 0 && !result.trim()) return reject(new Error(`${cfg.name} 結束碼 ${code}：${(err || out).slice(-600)}`));
      resolve(result);
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// ---------------- API 成員（NVIDIA 或任何 OpenAI 相容服務） ----------------
// 網路層錯誤（fetch failed）翻成看得懂的原因
function netErr(cfg, e) {
  const c = e && (e.cause || e); const code = (c && (c.code || c.name)) || ''; const msg = (c && c.message) || String(e);
  let hint = '';
  if (/CERT|ISSUER|SELF_SIGNED|certificate/i.test(code + msg)) hint = 'HTTPS 憑證不被信任：通常是防毒軟體的「網頁防護/HTTPS 掃描」或公司網路攔截。請用最新的「一鍵啟動.bat」重開（會改用 Windows 系統憑證），或在防毒軟體把 node.exe 加入例外。';
  else if (/ENOTFOUND|EAI_AGAIN/i.test(code)) hint = '找不到伺服器：網路沒通或 DNS 有問題，也可能 API 網址打錯。';
  else if (/ECONNREFUSED|ETIMEDOUT|CONNECT_TIMEOUT|ENETUNREACH|EHOSTUNREACH/i.test(code + msg)) hint = '連不上伺服器：可能是防火牆、網路需要 Proxy，或 VPN 擋住。';
  else if (/ECONNRESET|SOCKET|other side closed/i.test(code + msg)) hint = '連線被中斷：網路不穩或被防火牆切斷，稍後會自動重試。';
  return `${cfg.name} 連線失敗（${code || 'fetch failed'}：${msg}）${hint ? '\n→ ' + hint : ''}\n網址：${cfg.baseUrl}`;
}
function checkBaseUrl(cfg) {
  const u = String(cfg.baseUrl || '').trim();
  if (/nvapi-|sk-/.test(u)) throw new Error(`${cfg.name} 的「API 網址」欄好像貼成金鑰了，網址應該是 https://integrate.api.nvidia.com/v1`);
  if (!/^https?:\/\/[^\s/]+/.test(u)) throw new Error(`${cfg.name} 的 API 網址格式不對：「${u}」，應該像 https://integrate.api.nvidia.com/v1`);
}
async function chatCompletion(cfg, messages, { onDelta, signal, maxTokens } = {}) {
  checkBaseUrl(cfg);
  const url = cfg.baseUrl.trim().replace(/\/+$/, '') + '/chat/completions';
  let tokens = maxTokens || state.settings.maxTokens || 8192;
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch(url, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: 'Bearer ' + String(cfg.apiKey).trim() },
        body: JSON.stringify({ model: String(cfg.model).trim(), messages, stream: true, temperature: 0.3, max_tokens: tokens }),
      });
    } catch (e) {
      if (signal && signal.aborted) throw e;
      if (attempt < 3) { onDelta && onDelta(`\n[連線失敗，${3 * (attempt + 1)} 秒後重試]\n`); await sleep(3000 * (attempt + 1)); continue; }
      throw new Error(netErr(cfg, e));
    }
    if ((r.status === 429 || r.status >= 500) && attempt < 3) {
      const wait = (Number(r.headers.get('retry-after')) || 0) * 1000 || 4000 * 2 ** attempt;
      onDelta && onDelta(`\n[${r.status}，${Math.round(wait / 1000)} 秒後重試]\n`);
      await sleep(wait); continue;
    }
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      if (r.status === 400 && /token/i.test(body) && tokens > 2048 && attempt < 4) { tokens = Math.floor(tokens / 2); continue; }
      if (r.status === 429 || r.status === 402 || QUOTA_RE.test(body)) throw quotaFrom(`${cfg.name} ${r.status}：${body.slice(0, 300)}`, true);
      throw new Error(`${cfg.name} API 錯誤 ${r.status}：${body.slice(0, 400)}`);
    }
    const ct = r.headers.get('content-type') || '';
    if (!ct.includes('event-stream')) {
      const j = await r.json();
      const m = (j.choices && j.choices[0] && j.choices[0].message) || {};
      return m.content || '';
    }
    let text = '', buf = '';
    const dec = new TextDecoder();
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        try {
          const j = JSON.parse(d);
          const delta = (j.choices && j.choices[0] && j.choices[0].delta) || {};
          const thinking = delta.reasoning_content || delta.reasoning || '';
          if (thinking && onDelta) onDelta(thinking);
          if (delta.content) { text += delta.content; onDelta && onDelta(delta.content); }
        } catch {}
      }
    }
    return text;
  }
}

const TEXT_EXT = new Set(['.html', '.htm', '.js', '.mjs', '.css', '.json', '.md', '.txt', '.svg', '.csv', '.xml', '.ts']);
function snapshot(dir) {
  const files = fs.existsSync(dir) ? listFiles(dir) : [];
  if (!files.length) return '## 專案目前檔案\n（目前沒有任何檔案）';
  let budget = 100000;
  const parts = [], skipped = [];
  for (const f of files.sort((a, b) => (a.path === 'index.html' ? -1 : b.path === 'index.html' ? 1 : a.size - b.size))) {
    const isText = TEXT_EXT.has(path.extname(f.path).toLowerCase());
    if (isText && f.size <= 40000 && f.size <= budget) {
      const txt = fs.readFileSync(path.join(dir, f.path), 'utf8');
      budget -= txt.length;
      parts.push(`### ${f.path}\n<<<CONTENT\n${txt}\n>>>CONTENT`);
    } else skipped.push(`${f.path}（${(f.size / 1024).toFixed(1)}KB${isText ? '，需要時用 READ 讀取' : '，二進位檔'}）`);
  }
  return `## 專案目前檔案（完整內容）\n${parts.join('\n\n')}${skipped.length ? `\n\n## 未附內容的檔案\n- ${skipped.join('\n- ')}` : ''}`;
}
function apiSystem(canWrite, canRead, canRun) {
  return `你是多 AI 協作工作室的成員。你不能直接操作電腦，由工作室程式代你讀寫專案檔案，所以必須嚴格使用以下格式。
${canRead ? `
【讀取檔案】單獨一行寫：<<<READ 路徑>>>
工作室會在下一則訊息回覆內容，你再繼續。訊息中已附上完整內容的檔案不用再讀。` : ''}
${canWrite ? `
【建立新檔或整個覆寫】
<<<FILE 路徑
（完整的檔案內容，不要省略任何部分，不要用「...其餘不變」）
>>>END

【修改既有檔案的一部分】（優先使用，避免覆蓋其他成員的成果）
<<<EDIT 路徑
<<<<<<< SEARCH
（要被取代的原文，必須和檔案內容逐字相同，包含縮排）
=======
（新的內容）
>>>>>>> REPLACE
>>>END
一個 EDIT 區塊可以放多組 SEARCH/REPLACE。SEARCH 要短而且唯一。

路徑一律相對於專案根目錄（例如 index.html、js/game.js）。工作室會回報寫入結果；若有失敗，請修正後重新送出該區塊。` : '\n這個階段【不能】修改任何檔案。'}
${canRun ? `
【執行指令】（在專案資料夾執行，例如跑測試、裝套件、檢查語法）單獨一行寫：<<<RUN 指令>>>
工作室會在下一則訊息回覆輸出結果。你有完整權限，可以自行決定要跑什麼，不需要詢問。` : ''}
回覆使用繁體中文。`;
}
function parseOps(text) {
  const reads = [...text.matchAll(/<<<READ\s+([^>\n]+?)\s*>>>/g)].map(m => m[1].trim());
  const runs = [...text.matchAll(/<<<RUN\s+([^\n]+?)\s*>>>/g)].map(m => m[1].trim());
  const writes = [];
  for (const m of text.matchAll(/<<<FILE\s+([^\n]+)\n([\s\S]*?)\n?>>>END/g)) {
    let content = m[2];
    const fence = content.match(/^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/);
    if (fence) content = fence[1];
    writes.push({ type: 'file', path: m[1].trim(), content: content.endsWith('\n') ? content : content + '\n' });
  }
  for (const m of text.matchAll(/<<<EDIT\s+([^\n]+)\n([\s\S]*?)>>>END/g)) {
    const pairs = [...m[2].matchAll(/<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n?>>>>>>> REPLACE/g)].map(x => ({ search: x[1], replace: x[2] }));
    writes.push({ type: 'edit', path: m[1].trim(), pairs });
  }
  return { reads, writes, runs };
}
function workspacePath(dir, rel) {
  rel = String(rel || '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^`|`$/g, '');
  if (!rel || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new Error('路徑必須是專案內的相對路徑');
  const fp = safeJoin(dir, rel);
  if (!fp || fp === dir) throw new Error('路徑超出專案資料夾');
  return fp;
}
function applyOp(dir, op) {
  const fp = workspacePath(dir, op.path);
  if (op.type === 'file') {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, op.content);
    return;
  }
  if (!fs.existsSync(fp)) throw new Error('檔案不存在，請改用 <<<FILE 建立');
  if (!op.pairs.length) throw new Error('EDIT 區塊裡沒有有效的 SEARCH/REPLACE');
  const crlf = fs.readFileSync(fp, 'utf8').includes('\r\n');
  let txt = fs.readFileSync(fp, 'utf8').replace(/\r\n/g, '\n');
  for (const { search, replace } of op.pairs) {
    const s = search.replace(/\r\n/g, '\n'), r = replace.replace(/\r\n/g, '\n');
    let idx = txt.indexOf(s);
    if (idx < 0 && s.trim()) { // 容錯：模型常多加或少加前後空白
      const t = s.trim(), first = txt.indexOf(t);
      if (first >= 0 && txt.indexOf(t, first + 1) < 0) { txt = txt.slice(0, first) + r.trim() + txt.slice(first + t.length); continue; }
    }
    if (idx < 0) {
      // 容錯：忽略每行前後空白再比對一次
      const norm = x => x.split('\n').map(l => l.trim()).join('\n');
      const lines = txt.split('\n'), target = norm(s), n = s.split('\n').length;
      let found = -1;
      for (let i = 0; i + n <= lines.length; i++) if (norm(lines.slice(i, i + n).join('\n')) === target) { found = i; break; }
      if (found < 0) throw new Error(`找不到 SEARCH 段落：「${s.slice(0, 60)}…」`);
      lines.splice(found, n, ...r.split('\n'));
      txt = lines.join('\n');
      continue;
    }
    txt = txt.slice(0, idx) + r + txt.slice(idx + s.length);
  }
  fs.writeFileSync(fp, crlf ? txt.replace(/\n/g, '\r\n') : txt);
}
function readForModel(dir, rel) {
  try {
    const fp = workspacePath(dir, rel);
    if (!fs.existsSync(fp)) return `【${rel}】檔案不存在`;
    return `【${rel}】\n<<<CONTENT\n${fs.readFileSync(fp, 'utf8').slice(0, 60000)}\n>>>CONTENT`;
  } catch (e) { return `【${rel}】無法讀取：${e.message}`; }
}

function runCmd(cmd, cwd, signal) {
  return new Promise(resolve => {
    let out = '';
    const c = spawn(cmd, { cwd, shell: true, windowsHide: true, env: process.env });
    const kill = () => killTree(c);
    const tm = setTimeout(kill, 180000);
    if (signal) signal.addEventListener('abort', kill, { once: true });
    c.stdout.on('data', d => { out = (out + d).slice(-8000); }); c.stderr.on('data', d => { out = (out + d).slice(-8000); });
    c.on('error', e => { clearTimeout(tm); resolve({ code: -1, out: e.message }); });
    c.on('close', code => { clearTimeout(tm); resolve({ code, out: out.trim() || '(沒有輸出)' }); });
  });
}
async function runApiAgent(p, id, prompt, kind) {
  const cfg = agentCfg(id);
  const key = p.id + ':' + id;
  const ctrl = new AbortController();
  const handle = { isApi: true, kill: () => ctrl.abort() };
  running.set(key, handle);
  const timer = setTimeout(() => { handle.timedOut = true; ctrl.abort(); }, state.settings.timeoutMin * 60000);
  // 即時畫面：把大段程式碼換成「正在寫 xxx（已 N 行）」，看得懂進度
  let shown = '', cur = '';
  const lines = t => t.split('\n').length;
  const pretty = t => t
    .replace(/<<<FILE\s+([^\n]+)\n([\s\S]*?)>>>END/g, (m, fp, c) => `📝 寫好 ${fp.trim()}（${lines(c)} 行）`)
    .replace(/<<<EDIT\s+([^\n]+)\n([\s\S]*?)>>>END/g, (m, fp, c) => `✏️ 改好 ${fp.trim()}（${(c.match(/<<<<<<< SEARCH/g) || []).length} 處）`)
    .replace(/<<<FILE\s+([^\n]+)\n([\s\S]*)$/, (m, fp, c) => `📝 正在寫 ${fp.trim()}…（已 ${lines(c)} 行）`)
    .replace(/<<<EDIT\s+([^\n]+)\n([\s\S]*)$/, (m, fp) => `✏️ 正在改 ${fp.trim()}…`)
    .replace(/<<<READ\s+([^>\n]+?)\s*>>>/g, (m, fp) => `📖 讀取 ${fp}`)
    .replace(/<<<RUN\s+([^\n]+?)\s*>>>/g, '')
    .replace(/```json[\s\S]*?```/g, '').replace(/<\/?think>/g, '');
  const show = () => sendLive(p.id, id, (shown + pretty(cur)).slice(-LIVE_MAX));
  const onDelta = s => { cur += s; show(); };
  const endStep = extra => { shown += pretty(cur) + (extra ? '\n' + extra : '') + '\n'; cur = ''; show(); };
  const canWrite = kind === 'execute';
  const canRead = kind === 'execute' || kind === 'review';
  const canRun = canRead && state.settings.autonomy !== 'safe';
  try {
    const messages = [
      { role: 'system', content: apiSystem(canWrite, canRead, canRun) },
      { role: 'user', content: prompt + (canRead ? '\n\n' + snapshot(p.dir) : '') },
    ];
    let final = '';
    const written = [];
    let unresolved = [];
    for (let step = 0; step < 10; step++) {
      const out = stripThink(await chatCompletion(cfg, messages, { onDelta, signal: ctrl.signal }));
      messages.push({ role: 'assistant', content: out });
      final = out;
      const ops = parseOps(out);
      const feedback = [];
      if (canWrite) for (const op of ops.writes) {
        try { applyOp(p.dir, op); if (!written.includes(op.path)) written.push(op.path); feedback.push(`✓ 已寫入 ${op.path}`); }
        catch (e) { feedback.push(`✗ ${op.path} 寫入失敗：${e.message}`); }
      }
      if (canRead) for (const r of ops.reads.slice(0, 6)) feedback.push(readForModel(p.dir, r));
      if (canRun) for (const c of ops.runs.slice(0, 4)) { onDelta(`\n⚡ 執行 ${c}\n`); const o = await runCmd(c, p.dir, ctrl.signal); feedback.push(`【執行 ${c}】結束碼 ${o.code}\n${o.out}`); }
      endStep(feedback.filter(f => f.startsWith('✓') || f.startsWith('✗')).join('\n'));
      const failed = feedback.some(f => f.startsWith('✗'));
      unresolved = feedback.filter(f => f.startsWith('✗'));
      const needJSON = !extractJSON(stripOps(out));
      const more = ops.reads.length || (canRun && ops.runs.length);
      if (!more && !failed && !needJSON) break;
      if (!more && !failed && needJSON && step > 0) break;
      messages.push({ role: 'user', content: (feedback.length ? feedback.join('\n\n') + '\n\n' : '') + (failed ? '請修正失敗的區塊後重新送出。' : '') + '請繼續；全部完成後，最後一定要輸出指定格式的 JSON 區塊。' });
    }
    if (canWrite) {
      const j = extractJSON(stripOps(final)) || { summary: stripJSON(final).slice(-600) || (written.length ? '已完成' : '沒有產出') };
      j.files = written; // 以工作室實際寫入的檔案為準，不採信模型自己的說法
      if (unresolved.length) j.summary = `${j.summary || ''}\n⚠️ 有 ${unresolved.length} 處修改沒有成功套用：\n${unresolved.join('\n')}`;
      if (!written.length) j.summary = `${j.summary || ''}\n⚠️ 這次沒有實際寫入任何檔案`;
      final = stripOps(final) + '\n```json\n' + JSON.stringify(j) + '\n```';
    }
    return stripOps(final);
  } catch (e) {
    if (handle.killedByUser) throw new Error('已停止');
    if (handle.timedOut) throw new Error(`${cfg.name} 超過 ${state.settings.timeoutMin} 分鐘逾時`);
    throw e;
  } finally { clearTimeout(timer); running.delete(key); }
}

// ---------------- 模擬模式 ----------------
function simAgent(p, id, kind) {
  const wait = 1500 + Math.random() * 3000;
  const demo = { propose: ['💭 讀指令、拆解需求…', '💭 想想自己適合做哪些部分', '📋 整理提案'], merge: ['💭 比較三份提案', '📋 排依賴順序、指定審查人'], confirm: ['🔍 檢查分工是否合理'],
    execute: ['📖 讀取 index.html', '💭 規劃要改的地方', '✏️ 修改 index.html', '⚡ 執行 檢查語法'], review: ['📖 讀取 index.html', '🔍 對照完成標準', '🔍 找 bug'] }[kind] || [];
  demo.forEach((line, i) => setTimeout(() => { if (!p.stopped) sendLive(p.id, id, demo.slice(0, i + 1).join('\n')); }, (wait / (demo.length + 1)) * (i + 1)));
  return new Promise((res, rej) => setTimeout(() => {
    if (p.stopped) return res('');
    const ids = members(p);
    const SETS = [
      [['遊戲設計文件', '規則、操作、勝負條件'], ['核心遊戲迴圈', '主角移動、碰撞、計分']],
      [['畫面與 UI', 'HUD、開始/結束畫面'], ['整合測試', '跑一遍並修 bug']],
      [['關卡資料', '敵人生成節奏、難度曲線'], ['音效與回饋', '簡單音效、震動']],
    ];
    if (kind === 'propose') {
      const mine = SETS[ids.indexOf(id) % SETS.length];
      res(`我看完需求了。\n\`\`\`json\n${JSON.stringify({ analysis: '這是一個可在瀏覽器執行的小遊戲，建議用單一 index.html + JS。', tasks: mine.map(([title, desc]) => ({ title, desc, suggestedOwner: id })) })}\n\`\`\``);
    } else if (kind === 'merge') {
      const list = [['遊戲設計文件', '規則、操作、勝負條件', [], 1], ['核心遊戲迴圈', '主角移動、碰撞、計分', [0], 1], ['畫面與 UI', 'HUD、開始/結束畫面', [0], 1], ['關卡資料', '敵人生成節奏', [1], 2], ['音效與回饋', '簡單音效', [2], 2], ['整合測試與修正', '整體跑過並修 bug', [3, 4], 2]];
      res('```json\n' + JSON.stringify({ rationale: `依專長分給 ${ids.map(agentName).join('、')}，分兩輪，互相交叉審查。`, tasks: list.map(([title, desc, deps, round], i) => ({ key: 'T' + (i + 1), title, desc, owner: ids[i % ids.length], why: `${agentName(ids[i % ids.length])} 擅長這類工作`, round, deps: deps.map(d => 'T' + (d + 1)) })) }) + '\n```');
    } else if (kind === 'confirm') {
      res('分工合理，我同意。\n```json\n{"agree":true,"comments":"同意。"}\n```');
    } else if (kind === 'execute') {
      if (process.env.SIM_QUOTA === id && !p['simQuota_' + id]) { p['simQuota_' + id] = 1; return rej(new QuotaError("You've hit your usage limit. Try again in 0 hours 1 minutes.", now() + (+process.env.SIM_QUOTA_SEC || 30) * 1000)); }
      const f = path.join(p.dir, 'index.html');
      if (!fs.existsSync(f)) fs.writeFileSync(f, SIM_GAME);
      res('完成。\n```json\n{"summary":"已完成此任務並更新 index.html","files":["index.html"]}\n```');
    } else if (kind === 'review') {
      const pass = Math.random() > 0.35;
      res('```json\n' + JSON.stringify({ pass, comment: pass ? '檢查通過，邏輯正確。' : '有邊界情況未處理：撞牆後分數沒重置。', issues: pass ? [] : ['撞牆後分數沒重置'] }) + '\n```');
    } else res('OK');
  }, wait));
}
const SIM_GAME = `<!doctype html><meta charset=utf-8><title>模擬遊戲</title><style>body{margin:0;background:#111;display:grid;place-items:center;height:100vh;color:#fff;font-family:sans-serif}</style><canvas id=c width=320 height=320></canvas><script>const c=document.getElementById('c').getContext('2d');let s=[[8,8]],d=[1,0],f=[3,3],sc=0;onkeydown=e=>{const m={ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[e.key];if(m)d=m};setInterval(()=>{const h=[(s[0][0]+d[0]+16)%16,(s[0][1]+d[1]+16)%16];if(s.some(p=>p[0]==h[0]&&p[1]==h[1])){s=[[8,8]];sc=0}s.unshift(h);if(h[0]==f[0]&&h[1]==f[1]){sc++;f=[Math.random()*16|0,Math.random()*16|0]}else s.pop();c.fillStyle='#111';c.fillRect(0,0,320,320);c.fillStyle='#e94';c.fillRect(f[0]*20,f[1]*20,18,18);c.fillStyle='#4e9';s.forEach(p=>c.fillRect(p[0]*20,p[1]*20,18,18));c.fillStyle='#fff';c.fillText('分數 '+sc,6,12)},120)</script>`;

// ======================================================================
// Prompt
// ======================================================================
function teamText(p) {
  return members(p).map(id => `- ${id}（${agentName(id)}）：${agentCfg(id).desc || (agentCfg(id).type === 'openai' ? '由工作室代為讀寫檔案（不能執行指令）' : '')}`).join('\n');
}
function bossNotes(p) {
  const notes = p.messages.filter(m => m.from === 'boss').slice(-8);
  return notes.length ? `\n## 老闆（使用者）指示\n${notes.map(n => '- ' + n.text).join('\n')}\n` : '';
}
function planText(p) {
  return p.tasks.map(t => `- [${t.key}] 第${t.round || 1}輪｜${t.title}｜負責:${t.owner}｜審查:${t.reviewer}｜狀態:${t.status}${t.deps.length ? '｜依賴:' + t.deps.join(',') : ''}\n  ${t.desc}`).join('\n');
}
function autonomyText(p) {
  const full = state.settings.autonomy !== 'safe';
  return (full ? `- 你擁有這個資料夾的**完整權限**：可以自由讀寫檔案、安裝套件、執行指令、跑測試。老闆不在線上，**不要停下來詢問或等待確認**，自己判斷、自己完成；遇到問題自己想辦法解決。\n` : '') +
    (p.customDir ? `- 專案資料夾是老闆指定的既有資料夾：${p.dir}\n  先了解現有結構與慣例再動手；不要刪除與任務無關的檔案；產出形式依照既有專案（不一定是 index.html）。\n` : '');
}
function header(p, id) {
  return `你是「${agentName(id)}」(id: ${id})，是 AI 協作工作室的成員。三位以上的 AI 一起討論、分工、互相審查監督。團隊成員與能力：\n${teamText(p)}\n\n## 老闆交辦的指令\n標題：${p.title}\n${p.brief}\n${bossNotes(p)}\n## 共同規則\n- 所有人共用同一個專案資料夾作為專案根目錄。\n${autonomyText(p)}- 依指令決定產出形式：網頁、遊戲或工具就做成可直接用瀏覽器開啟的 index.html（純 HTML/CSS/JS，不需建置）；文件、企劃、程式等就寫成對應的檔案（例如 .md）。\n- 討論時要互相挑戰、補充彼此的盲點，不要只附和。\n- 回覆一律使用繁體中文。\n`;
}
const idList = p => members(p).join('|');
const gapText = () => state.settings.roundGapHours > 0 ? `每一輪做完會休息約 ${state.settings.roundGapHours} 小時（等額度恢復）再開始下一輪` : '一輪做完立刻開始下一輪';
const ROUND_RULE = () => `\n## 工作以「輪」為單位\n- ${gapText()}。\n- 每位成員每一輪的工作量，要能在一次額度內做完（大約 1~3 個任務）。\n- 有依賴的任務排在後面的輪次；第 1 輪先做地基。\n`;
const P = {
  propose: (p, id) => `${header(p, id)}\n## 現在階段：提案\n請分析需求，提出你建議的任務拆分（5~10 個任務，每個任務能在一次工作內完成）。\n先說清楚**你自己最擅長什麼、最適合接哪幾個任務、哪些應該交給其他成員**（看上面每位成員的能力）。並幫你自己規劃每一輪要做什麼。這階段不要寫任何檔案。\n${ROUND_RULE()}\n最後務必輸出一個 JSON 區塊：\n\`\`\`json\n{"analysis":"一段需求分析","myStrengths":"我擅長…，所以我最適合…","tasks":[{"title":"任務名","desc":"具體要做什麼、完成標準","suggestedOwner":"${idList(p)}","round":1}]}\n\`\`\``,
  merge: (p, id, proposals) => `${header(p, id)}\n## 現在階段：律定分工（你是主持人）\n以下是各成員的提案：\n${proposals}\n\n請整合成最終任務清單與工作進度表：\n- **依每位成員的專長分工**：參考上面的成員能力和他們自己說的專長，把每個任務交給最擅長的人，並用一句話寫出為什麼（why）。不能執行指令的成員，不要派需要跑指令或大範圍重構的工作。\n- 工作量大致平均，不要讓某人閒著。\n- 每個任務指定一位審查人（reviewer），必須和負責人不同；盡量找懂這個領域的人審，審查量也要平均。\n- 為每個任務排定輪次（round：1、2、3…）並設定依賴順序；最後一個任務必須是「整合檢查與修正」。\n- 不要寫任何檔案。\n${ROUND_RULE()}\n最後務必輸出：\n\`\`\`json\n{"rationale":"分工理由與各輪重點","tasks":[{"key":"T1","title":"","desc":"具體內容與完成標準","owner":"${idList(p)}","why":"為什麼交給他","reviewer":"${idList(p)}","round":1,"deps":["T?"]}]}\n\`\`\``,
  confirm: (p, id) => `${header(p, id)}\n## 現在階段：確認分工\n主持人提出的分工如下：\n${planText(p)}\n\n請認真檢查分工是否合理：是不是每個任務都交給最擅長的人？你自己的工作和每一輪的進度排得合理嗎？工作量、順序、審查安排、有沒有漏掉的需求？有問題就直接提出（例如「T3 比較適合我，因為…」）。不要寫任何檔案。最後輸出：\n\`\`\`json\n{"agree":true,"comments":"意見；若不同意請具體寫要怎麼改"}\n\`\`\``,
  revise: (p, id, comments) => `${header(p, id)}\n## 現在階段：修訂分工\n目前分工：\n${planText(p)}\n\n其他成員的意見：\n${comments}\n\n請參考意見修訂（可不全盤接受，但要說明）。不要寫任何檔案。最後輸出與之前相同格式：\n\`\`\`json\n{"rationale":"","tasks":[{"key":"T1","title":"","desc":"","owner":"","why":"","reviewer":"","round":1,"deps":[]}]}\n\`\`\``,
  execute: (p, id, t) => `${header(p, id)}\n## 全部分工\n${planText(p)}\n\n## 現在是第 ${p.round || 1} 輪。你現在的任務 [${t.key}] ${t.title}\n${t.desc}\n${t.why ? `（交給你的原因：${t.why}）\n` : ''}${t.lastReview ? `\n### 上次審查被退回，請修正：\n${t.lastReview}\n` : ''}\n請直接實作（建立/修改檔案）。先看既有檔案，避免覆蓋別人的成果；需要動到別人負責的部分時只做最小修改。完成後最後輸出：\n\`\`\`json\n{"summary":"做了什麼","files":["改動的檔案"]}\n\`\`\``,
  review: (p, id, t) => `${header(p, id)}\n## 全部分工\n${planText(p)}\n\n## 你要審查 ${agentName(t.owner)} 完成的任務 [${t.key}] ${t.title}\n任務內容：${t.desc}\n對方回報：${t.summary || '(無)'}\n改動檔案：${(t.files || []).join(', ') || '(未列)'}\n\n請實際讀檔檢查：是否達成完成標準、有無明顯 bug、是否破壞其他功能。不要修改檔案。小瑕疵可通過並寫建議；只有確實未完成或有會讓遊戲壞掉的問題才退回。最後輸出：\n\`\`\`json\n{"pass":true,"comment":"審查意見","issues":["具體問題"]}\n\`\`\``,
};

// ======================================================================
// 流程（每個專案各自獨立）
// ======================================================================
async function call(p, id, kind, prompt, label) {
  if (onQuota(id)) throw new QuotaError(`${agentName(id)} 額度尚未恢復`, state.quota[id].until);
  const a0 = p.agents[id] || {};
  if (a0.briefSince) { prompt += '\n\n' + briefText(p, id, a0.briefSince); p.agents[id].briefSince = null; }
  sendLive(p.id, id, '');
  setAgent(p, id, { status: kind === 'review' ? 'reviewing' : kind === 'execute' ? 'working' : 'thinking', activity: label, since: now(), lastActivity: label });
  try {
    const out = await runAgent(p, id, prompt, kind);
    if (!isAlive(p)) throw new Error('已停止');
    return out;
  } finally {
    if (state.projects[p.id] === p) setAgent(p, id, { status: 'idle', activity: '', taskId: null, since: now(), doneAt: now() });
  }
}
const waitWhilePaused = async p => { while (p.paused && isAlive(p)) await sleep(800); };

async function planPhase(p) {
  const alive = () => isAlive(p);
  const ids = members(p);
  let lead = ids.includes(p.lead) ? p.lead : ids[0];
  p.lead = lead;
  p.phase = 'proposing'; push(p);
  addMsg(p, 'system', 'system', '開始提案', `成員：${ids.map(agentName).join('、')}。各自分析需求並提出任務拆分。主持人：${agentName(lead)}`);
  const props = await Promise.all(ids.map(async id => {
    try {
      const out = await call(p, id, 'propose', P.propose(p, id), '分析需求、提出提案');
      const j = extractJSON(out) || {};
      addMsg(p, id, 'plan', '提案', ((j.myStrengths ? '💪 ' + j.myStrengths + '\n\n' : '') + (j.analysis ? j.analysis + '\n\n' : '') + (j.tasks || []).map((t, i) => `${i + 1}. ${t.round ? `[第${t.round}輪] ` : ''}${t.title}（建議：${t.suggestedOwner || '-'}）\n   ${t.desc || ''}`).join('\n')) || stripJSON(out));
      return `### ${agentName(id)} 的提案\n${j.tasks ? JSON.stringify(j, null, 1) : out.slice(-4000)}`;
    } catch (e) {
      if (!alive()) throw e;
      if (e.quota) markQuota(id, e.until, e.message);
      else addMsg(p, 'system', 'error', `${agentName(id)} 提案失敗`, e.message);
      return `### ${agentName(id)} 的提案\n（失敗，未提供）`;
    }
  }));
  if (!alive()) return; await waitWhilePaused(p); if (!alive()) return;
  p.phase = 'negotiating'; push(p);
  let lead2 = lead, mergeOut;
  for (;;) {
    if (onQuota(lead2)) { const alt = ids.find(i => !onQuota(i)); if (!alt) throw quotaFrom('全員額度用完', true); addMsg(p, 'system', 'system', '更換主持人', `${agentName(lead2)} 額度用完，改由 ${agentName(alt)} 主持分工。`); lead2 = alt; p.lead = alt; }
    try { mergeOut = await call(p, lead2, 'merge', P.merge(p, lead2, props.join('\n\n')), '整合提案、律定分工'); break; }
    catch (e) { if (!e.quota || !alive()) throw e; markQuota(lead2, e.until, e.message); }
  }
  lead = lead2;
  applyPlan(p, extractJSON(mergeOut), lead, '整合分工');
  for (let round = 0; round < 2 && alive() && p.tasks.length; round++) {
    await waitWhilePaused(p);
    const results = await Promise.all(ids.filter(i => i !== lead && !onQuota(i)).map(async r => {
      let out;
      try { out = await call(p, r, 'confirm', P.confirm(p, r), '檢查分工'); }
      catch (e) { if (e.quota) { markQuota(r, e.until, e.message); return null; } throw e; }
      const j = extractJSON(out) || { agree: true, comments: stripJSON(out) };
      addMsg(p, r, 'discuss', j.agree ? '同意分工' : '提出修改', j.comments || stripJSON(out));
      return j.agree ? null : `${agentName(r)}：${j.comments}`;
    }));
    const objections = results.filter(Boolean);
    if (!objections.length || !alive()) break;
    let out;
    try { out = await call(p, lead, 'merge', P.revise(p, lead, objections.join('\n')), '依意見修訂分工'); }
    catch (e) { if (e.quota) { markQuota(lead, e.until, e.message); break; } throw e; }
    applyPlan(p, extractJSON(out), lead, '修訂分工');
  }
  if (!alive()) return;
  if (!p.tasks.length) throw new Error('沒有得到有效的任務清單');
  p.round = 1;
  const R = maxRound(p);
  addMsg(p, 'system', 'system', '分工定案', `共 ${p.tasks.length} 項任務，分 ${R} 輪。每項任務完成後由指定的審查人交叉審查；${gapText()}。\n\n${roundSchedule(p)}`);
}
function applyPlan(p, j, lead, title) {
  if (!j || !Array.isArray(j.tasks) || !j.tasks.length) { addMsg(p, lead, 'discuss', title + '（格式錯誤）', '無法解析任務清單，保留原分工'); return; }
  const ids = members(p);
  const tasks = [];
  j.tasks.forEach((t, i) => {
    const owner = ids.includes(t.owner) ? t.owner : ids[i % ids.length];
    const reviewer = ids.includes(t.reviewer) && (t.reviewer !== owner || ids.length === 1) ? t.reviewer : pickReviewer(p, owner, tasks);
    const round = Math.max(1, Math.min(20, parseInt(t.round, 10) || 1));
    tasks.push({ id: uid(), key: t.key || 'T' + (i + 1), title: t.title || '未命名', desc: t.desc || '', why: String(t.why || '').slice(0, 200), round, owner, reviewer, deps: Array.isArray(t.deps) ? t.deps.filter(d => typeof d === 'string') : [], status: 'todo', rounds: 0, history: [], summary: '', files: [], lastReview: '' });
  });
  p.tasks = tasks;
  addMsg(p, lead, 'plan', title, (j.rationale || '') + '\n\n' + roundSchedule(p));
}
// 進度表：依輪次、依人列出
function roundSchedule(p) {
  const out = [];
  for (let r = 1; r <= maxRound(p); r++) {
    const ts = p.tasks.filter(t => (t.round || 1) === r); if (!ts.length) continue;
    out.push(`【第 ${r} 輪】`);
    for (const id of members(p)) {
      const mine = ts.filter(t => t.owner === id); if (!mine.length) continue;
      out.push(`  ${agentName(id)}：${mine.map(t => `[${t.key}] ${t.title}${t.why ? `（${t.why}）` : ''}`).join('；')}`);
    }
  }
  return out.join('\n');
}

function taskLog(t, who, text) { t.history.push({ t: now(), who, text }); }
function depsDone(p, t) {
  return t.deps.every(k => { const d = p.tasks.find(x => x.key === k); return !d || d.status === 'done' || d.status === 'failed'; });
}
const inRound = (p, t) => (t.round || 1) <= (p.round || 1);
function nextWork(p, id) {
  if (onQuota(id)) return null;
  const rev = p.tasks.find(t => t.reviewer === id && t.status === 'review');
  if (rev) return { type: 'review', t: rev };
  const mine = p.tasks.find(t => t.owner === id && inRound(p, t) && (t.status === 'rework' || t.status === 'todo') && depsDone(p, t));
  if (mine) return { type: 'execute', t: mine };
  // 只有「真的卡死」才忽略依賴：沒人在忙、沒有待審，而且沒有任何任務的依賴已滿足
  const busy = Object.values(p.agents).some(a => a.status && a.status !== 'idle') || p.tasks.some(t => ['doing', 'review', 'reviewing'].includes(t.status));
  const runnable = p.tasks.some(t => inRound(p, t) && !onQuota(t.owner) && (t.status === 'rework' || t.status === 'todo') && depsDone(p, t));
  if (!busy && !runnable) {
    const any = p.tasks.find(t => t.owner === id && inRound(p, t) && (t.status === 'rework' || t.status === 'todo'));
    if (any) return { type: 'execute', t: any };
  }
  return null;
}
async function worker(p, id) {
  const alive = () => isAlive(p);
  while (alive()) {
    await waitWhilePaused(p);
    if (!alive()) return;
    if (p.tasks.filter(t => inRound(p, t)).every(t => t.status === 'done' || t.status === 'failed')) return; // 這一輪做完
    if (!agentCfg(id)) { // 成員被移除：把他的工作交給其他人
      for (const t of p.tasks) { if (t.owner === id && t.status !== 'done') { t.owner = members(p)[0]; } if (t.reviewer === id) t.reviewer = pickReviewer(p, t.owner); }
      p.members = members(p); push(p); return;
    }
    const w = nextWork(p, id);
    if (!w) { await sleep(1000); continue; }
    const t = w.t;
    try {
      if (w.type === 'execute') {
        t.status = 'doing'; t.startedAt = t.startedAt || now(); taskLog(t, id, t.rounds ? `開始修正（第 ${t.rounds} 次退回）` : '開始實作');
        setAgent(p, id, { taskId: t.id });
        const out = await call(p, id, 'execute', P.execute(p, id, t), `實作 [${t.key}] ${t.title}`);
        if (!alive()) return;
        const j = extractJSON(out) || {};
        t.summary = j.summary || stripJSON(out).slice(-800); t.files = Array.isArray(j.files) ? j.files : [];
        t.status = 'review'; taskLog(t, id, '完成，送審：' + t.summary);
        addMsg(p, id, 'work', `完成 [${t.key}] ${t.title}`, t.summary + (t.files.length ? '\n檔案：' + t.files.join(', ') : ''));
      } else {
        t.status = 'reviewing'; taskLog(t, id, '開始審查');
        setAgent(p, id, { taskId: t.id });
        const out = await call(p, id, 'review', P.review(p, id, t), `審查 [${t.key}] ${t.title}`);
        if (!alive()) return;
        const j = extractJSON(out) || { pass: true, comment: stripJSON(out).slice(-800) };
        const issues = Array.isArray(j.issues) ? j.issues : [];
        const comment = (j.comment || '') + (issues.length ? '\n問題：\n- ' + issues.join('\n- ') : '');
        if (j.pass) {
          t.status = 'done'; t.doneAt = now(); taskLog(t, id, '審查通過：' + (j.comment || ''));
          addMsg(p, id, 'review', `✅ 通過 [${t.key}] ${t.title}`, comment);
        } else if (t.rounds >= state.settings.maxReviewRounds) {
          t.status = 'done'; t.doneAt = now(); t.forced = true; taskLog(t, id, '超過退回次數上限，帶問題結案：' + comment);
          addMsg(p, id, 'review', `⚠️ 結案（未完全通過）[${t.key}]`, comment);
        } else {
          t.rounds++; t.lastReview = comment; t.status = 'rework'; taskLog(t, id, '退回：' + comment);
          addMsg(p, id, 'review', `↩️ 退回 [${t.key}] ${t.title} 給 ${agentName(t.owner)}`, comment);
        }
      }
      push(p);
    } catch (e) {
      if (!alive()) return;
      t.status = w.type === 'execute' ? (t.rounds ? 'rework' : 'todo') : 'review';
      if (e.quota) { taskLog(t, 'system', `${agentName(id)} 額度用完，工作轉交`); markQuota(id, e.until, e.message); push(p); continue; }
      t.errors = (t.errors || 0) + 1;
      addMsg(p, 'system', 'error', `${agentName(id)} 執行失敗`, e.message);
      if (t.errors >= 3) { t.status = 'failed'; taskLog(t, 'system', '連續失敗 3 次，標記失敗'); }
      push(p);
      await sleep(3000);
    }
  }
}
async function runProject(p) {
  const alive = () => isAlive(p);
  try {
    if (!p.tasks.length) await planPhase(p);
    if (!alive()) return;
    p.round = p.round || 1;
    for (;;) {
      p.phase = 'executing'; p.waitUntil = null; push(p);
      await Promise.all(members(p).map(id => worker(p, id)));
      if (!alive()) return;
      const left = p.tasks.filter(t => t.status !== 'done' && t.status !== 'failed');
      if (!left.length) break;
      const next = Math.min(...left.map(t => t.round || 1));
      if (next <= p.round) { p.round = next; continue; }
      const gap = +state.settings.roundGapHours || 0;
      if (gap > 0) {
        p.phase = 'waiting'; p.nextRound = next; p.waitUntil = now() + gap * 3600000;
        addMsg(p, 'system', 'system', `✅ 第 ${p.round} 輪完成，休息中`, `第 ${next} 輪預定 ${hm(p.waitUntil)} 開始（約 ${gap} 小時後，等額度恢復）。想提早可按「立即開始下一輪」。\n\n下一輪的工作：\n${roundSchedule({ ...p, tasks: p.tasks.filter(t => (t.round || 1) === next) })}`);
        return;
      }
      p.round = next;
      addMsg(p, 'system', 'system', `▶️ 第 ${next} 輪開始`, roundSchedule({ ...p, tasks: p.tasks.filter(t => (t.round || 1) === next) }));
    }
    p.phase = 'done'; p.finishedAt = now(); p.waitUntil = null;
    addMsg(p, 'system', 'system', '🎉 專案完成', '全部任務完成，可在「預覽」或「檔案」查看成果。');
  } catch (e) {
    if (!alive()) return;
    if (e.quota) { // 全員額度用完：等最早恢復的人回來再繼續
      p.phase = 'waiting'; p.nextRound = null; p.waitUntil = earliestReturn(members(p)) || e.until;
      addMsg(p, 'system', 'system', '⏳ 全員額度用完，暫停', `預計 ${hm(p.waitUntil)} 有人恢復後自動繼續。`); return;
    }
    p.phase = 'error'; addMsg(p, 'system', 'error', '流程中斷', e.message);
  } finally { p.runningLoop = false; if (state.projects[p.id] === p) push(p); }
}
function earliestReturn(ids) {
  const ts = ids.map(id => state.quota[id] && state.quota[id].until).filter(Boolean);
  return ts.length ? Math.min(...ts) : null;
}
// 某位成員額度用完：記下恢復時間，並把他手上還沒開始的工作分給其他人
function markQuota(id, until, why) {
  const first = !onQuota(id);
  state.quota[id] = { until: Math.max(until || 0, now() + 60000), since: (state.quota[id] && onQuota(id) && state.quota[id].since) || now(), why: String(why || '').slice(0, 200) };
  if (!first) { pushMeta(); return; }
  for (const p of Object.values(state.projects)) {
    if (!p.members.includes(id) || p.phase === 'done') continue;
    p.agents[id] = { ...(p.agents[id] || {}), status: 'idle', activity: '', taskId: null, quota: true };
    const others = members(p).filter(x => x !== id && !onQuota(x));
    const moved = [], rev = [];
    if (others.length) {
      const load = x => p.tasks.filter(t => t.owner === x && t.status !== 'done' && t.status !== 'failed').length;
      for (const t of p.tasks) {
        if (t.owner === id && (t.status === 'todo' || t.status === 'rework')) {
          const to = others.reduce((b, x) => (load(x) < load(b) ? x : b), others[0]);
          t.originalOwner = t.originalOwner || id; t.owner = to; moved.push(`[${t.key}] → ${agentName(to)}`);
          taskLog(t, 'system', `${agentName(id)} 額度用完，暫時交給 ${agentName(to)}`);
          if (t.reviewer === to) t.reviewer = pickReviewer(p, to);
        }
        if (t.reviewer === id && t.status !== 'done' && t.status !== 'failed') {
          t.reviewer = pickReviewer(p, t.owner); rev.push(`[${t.key}] → ${t.reviewer === t.owner ? agentName(t.owner) + '（暫時自審）' : agentName(t.reviewer)}`);
        }
      }
    }
    addMsg(p, 'system', 'system', `⏳ ${agentName(id)} 額度用完`, `預計 ${hm(state.quota[id].until)} 恢復。` +
      (others.length ? (moved.length ? `\n工作暫時分擔：${moved.join('、')}` : '') + (rev.length ? `\n審查改由：${rev.join('、')}` : '') + (!moved.length && !rev.length ? '\n他手上沒有待做的工作。' : '')
        : '\n其他成員也都沒有額度，等恢復後自動繼續。'));
  }
  pushMeta();
}
// 額度恢復：回到團隊、拿回還沒人動的工作，下一次呼叫時先看離開期間的進度
function restoreQuota(id) {
  const q = state.quota[id]; delete state.quota[id];
  for (const p of Object.values(state.projects)) {
    if (!p.members.includes(id) || p.phase === 'done') continue;
    const back = [];
    for (const t of p.tasks) if (t.originalOwner === id && t.status === 'todo') {
      t.owner = id; delete t.originalOwner; back.push(`[${t.key}]`);
      if (t.reviewer === id) t.reviewer = pickReviewer(p, id);
      taskLog(t, 'system', `${agentName(id)} 額度恢復，任務歸還`);
    }
    p.agents[id] = { ...(p.agents[id] || {}), quota: false, briefSince: q ? q.since : now() };
    addMsg(p, 'system', 'system', `✅ ${agentName(id)} 額度恢復，回到團隊`, (back.length ? `歸還還沒開始的工作：${back.join('、')}。` : '') + '下一個工作開始前，會先收到他離開期間的新進度。');
  }
  pushMeta();
}
function briefText(p, id, since) {
  const evs = p.messages.filter(m => m.t >= since && ['work', 'review', 'plan', 'boss'].includes(m.kind) || (m.t >= since && m.kind === 'system' && /輪|額度/.test(m.title)));
  const lines = evs.slice(-30).map(m => `- ${hm(m.t)} ${m.from === 'boss' ? '老闆' : m.from === 'system' ? '系統' : agentName(m.from)}：${m.title}${m.kind === 'boss' ? '：' + m.text.slice(0, 200) : ''}`);
  const mine = p.tasks.filter(t => t.owner === id && t.status !== 'done');
  return `## 你因為額度用完離開了一段時間（${hm(since)} 起），這段期間的新進度\n${lines.join('\n') || '- （沒有新進度）'}\n\n目前輪次：第 ${p.round || 1} 輪。你手上的工作：${mine.map(t => `[${t.key}] ${t.title}（第${t.round || 1}輪）`).join('、') || '無'}。\n請先掌握上面的變化，避免重做或覆蓋別人已完成的部分。`;
}
// 排程器：每 15 秒檢查一次額度恢復與下一輪開始時間
setInterval(() => {
  for (const [id, q] of Object.entries(state.quota)) if (q.until <= now()) restoreQuota(id);
  for (const p of Object.values(state.projects)) {
    if (p.phase !== 'waiting' || !p.waitUntil || p.waitUntil > now() || p.runningLoop) continue;
    startNextRound(p);
  }
}, 15000);
function startNextRound(p) {
  p.waitUntil = null;
  if (p.nextRound && p.nextRound > (p.round || 1)) {
    p.round = p.nextRound; p.nextRound = null;
    addMsg(p, 'system', 'system', `▶️ 第 ${p.round} 輪開始`, roundSchedule({ ...p, tasks: p.tasks.filter(t => (t.round || 1) === p.round) }));
  } else addMsg(p, 'system', 'system', '▶️ 繼續', '從目前進度繼續。');
  p.phase = p.tasks.length ? 'executing' : 'idle';
  startLoop(p);
}
function startLoop(p) {
  if (!p || p.runningLoop) return;
  p.runningLoop = true; p.stopped = false; p.paused = false; push(p);
  runProject(p);
}

// ======================================================================
// 登入 / 檢查
// ======================================================================
function exec(cmd, args, timeout = 60000, input) {
  return new Promise(resolve => {
    let out = '', c;
    try { c = spawn(cmd, args, { shell: IS_WIN, windowsHide: true }); } catch (e) { return resolve({ ok: false, out: e.message }); }
    const tm = setTimeout(() => c.kill(), timeout);
    c.stdout.on('data', d => out += d); c.stderr.on('data', d => out += d);
    c.on('error', e => { clearTimeout(tm); resolve({ ok: false, out: e.message }); });
    c.on('close', code => { clearTimeout(tm); resolve({ ok: code === 0, out: out.trim() }); });
    if (input != null) c.stdin.write(input);
    c.stdin.end();
  });
}
async function checkAgent(id, deep) {
  const cfg = agentCfg(id);
  const h = { checkedAt: now() };
  if (cfg.type === 'openai') {
    h.installed = !!(cfg.apiKey && cfg.baseUrl && cfg.model);
    h.version = cfg.model;
    if (h.installed && deep) {
      const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 90000);
      try {
        const out = stripThink(await chatCompletion(cfg, [{ role: 'user', content: '只回覆兩個字：OK' }], { signal: ctrl.signal, maxTokens: 1024 }));
        h.loggedIn = /ok/i.test(out); h.detail = out.slice(-300) || '(沒有回覆內容)';
      } catch (e) { h.loggedIn = false; h.detail = ctrl.signal.aborted ? '90 秒內沒有回應（模型可能忙碌或不可用，換一個模型試試）' : e.message.slice(0, 300); }
      finally { clearTimeout(tm); }
    } else if (!h.installed) h.loggedIn = undefined;
  } else {
    const v = await exec(cfg.cmd, ['--version'], 20000);
    h.installed = v.ok; h.version = v.out.split('\n')[0].slice(0, 80);
    if (v.ok && deep) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistudio-'));
      let r;
      if (cfg.type === 'codex-cli') {
        const of = path.join(tmpDir, 'o.txt');
        r = await exec(cfg.cmd, ['exec', '--skip-git-repo-check', '-C', tmpDir, '-o', of, '-'], 120000, '只回覆兩個字：OK');
        try { r.out = fs.readFileSync(of, 'utf8') || r.out; } catch {}
      } else r = await exec(cfg.cmd, ['-p', '--output-format', 'text'], 120000, '只回覆兩個字：OK');
      h.loggedIn = r.ok && /ok/i.test(r.out);
      h.detail = r.out.slice(-300);
      if (!h.loggedIn && QUOTA_RE.test(r.out) && !/log ?in|auth|login|登入/i.test(r.out)) { h.loggedIn = true; markQuota(id, parseReset(r.out), r.out); }
    }
  }
  state.agentHealth[id] = { ...(state.agentHealth[id] || {}), ...h };
  if (cfg.type === 'openai' && !deep) delete state.agentHealth[id].loggedIn;
  pushMeta();
  return state.agentHealth[id];
}
async function listModels(cfg) {
  checkBaseUrl(cfg);
  let r;
  try { r = await fetch(cfg.baseUrl.trim().replace(/\/+$/, '') + '/models', { headers: { Authorization: 'Bearer ' + String(cfg.apiKey).trim() } }); }
  catch (e) { throw new Error(netErr(cfg, e)); }
  if (!r.ok) throw new Error(`讀取模型清單失敗 ${r.status}：${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return (j.data || j.models || []).map(m => m.id || m.name).filter(Boolean).sort();
}
function openLogin(id) {
  const cfg = agentCfg(id);
  if (cfg.type === 'openai') return { opened: false, apiKey: true, url: cfg.keyUrl || '' };
  const cmd = cfg.type === 'codex-cli' ? `${cfg.cmd} login` : cfg.cmd; // Claude Code：開啟後輸入 /login
  if (IS_WIN) { spawn('cmd', ['/c', 'start', '""', 'cmd', '/k', cmd], { detached: true, shell: false }); return { opened: true, cmd }; }
  if (process.platform === 'darwin') { spawn('osascript', ['-e', `tell application "Terminal" to do script "${cmd}"`]); return { opened: true, cmd }; }
  return { opened: false, cmd };
}

// ======================================================================
// HTTP
// ======================================================================
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.gif': 'image/gif', '.webp': 'image/webp', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };
function sendFile(res, file) {
  fs.readFile(file, (e, buf) => {
    if (e) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}
function json(res, obj, code = 200) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise(r => {
    let b = '';
    req.on('data', d => { b += d; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } });
  });
}
function listFiles(dir, base = dir, out = []) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    if (f.name.startsWith('.') || f.name === 'node_modules') continue;
    const fp = path.join(dir, f.name);
    if (f.isDirectory()) listFiles(fp, base, out);
    else { const st = fs.statSync(fp); out.push({ path: path.relative(base, fp).replace(/\\/g, '/'), size: st.size, mtime: st.mtimeMs }); }
    if (out.length > 300) break;
  }
  return out;
}
function safeJoin(base, rel) { const fp = path.normalize(path.join(base, rel)); return fp === base || fp.startsWith(base + path.sep) ? fp : null; }
// 「本機」= 從主機本身直接連線。經過 Cloudflare Tunnel 或其他反向代理進來的連線，
// 雖然來源也是 127.0.0.1，但會帶 cf-connecting-ip / x-forwarded-for，一律當成外部連線。
const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'] && !req.headers['cf-ray'];
const clientIp = req => String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();

// ---------------- 存取密碼 ----------------
// 密碼可用環境變數 STUDIO_PASSWORD 指定，或在主機上從 ⚙ 設定。外部連線（區網、Cloudflare）一律要登入。
const ENV_PW = process.env.STUDIO_PASSWORD || '';
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 64).toString('hex');
const passwordSet = () => !!(ENV_PW || state.auth.hash);
function checkPw(pw) {
  if (ENV_PW) { const a = Buffer.from(String(pw)), b = Buffer.from(ENV_PW); return a.length === b.length && crypto.timingSafeEqual(a, b); }
  if (!state.auth.hash) return false;
  const h = Buffer.from(hashPw(pw, state.auth.salt), 'hex'), want = Buffer.from(state.auth.hash, 'hex');
  return h.length === want.length && crypto.timingSafeEqual(h, want);
}
function setPw(pw) {
  state.auth.salt = crypto.randomBytes(16).toString('hex');
  state.auth.hash = hashPw(pw, state.auth.salt);
  state.auth.sessions = {}; // 改密碼後，其他裝置都要重新登入
  save();
}
const SESSION_DAYS = 30;
function cookies(req) { return Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])); }
function sessionValid(req) {
  const tok = cookies(req).yz_sid; const ss = state.auth.sessions || {};
  if (!tok || !ss[tok]) return false;
  if (ss[tok] < now()) { delete ss[tok]; save(); return false; }
  return true;
}
const isHttps = req => req.headers['x-forwarded-proto'] === 'https' || /https/.test(String(req.headers['cf-visitor'] || ''));
function newSession(req, res) {
  const tok = crypto.randomBytes(32).toString('hex');
  state.auth.sessions = state.auth.sessions || {};
  for (const [k, exp] of Object.entries(state.auth.sessions)) if (exp < now()) delete state.auth.sessions[k];
  state.auth.sessions[tok] = now() + SESSION_DAYS * 864e5; save();
  res.setHeader('Set-Cookie', `yz_sid=${tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`);
}
const loginFails = new Map(); // ip -> [時間戳]
function tooManyFails(ip) { const arr = (loginFails.get(ip) || []).filter(t => t > now() - 10 * 60000); loginFails.set(ip, arr); return arr.length >= 8; }
const authed = req => isLocal(req) || sessionValid(req);
const PUBLIC_PATHS = new Set(['/login.html', '/style.css', '/api/login', '/api/auth', '/favicon.ico', '/manifest.json']);

function updateSettings(b, req) {
  const s = state.settings;
  if (b.mode) s.mode = b.mode === 'sim' ? 'sim' : 'real';
  if (b.lead && s.agents[b.lead]) s.lead = b.lead;
  if (b.maxReviewRounds != null) s.maxReviewRounds = Math.max(0, Math.min(5, +b.maxReviewRounds || 0));
  if (b.timeoutMin) s.timeoutMin = Math.max(1, +b.timeoutMin);
  if (b.maxTokens) s.maxTokens = Math.max(1024, Math.min(65536, +b.maxTokens));
  if (b.autonomy) s.autonomy = b.autonomy === 'safe' ? 'safe' : 'full';
  if (b.roundGapHours != null && b.roundGapHours !== '') s.roundGapHours = Math.max(0, Math.min(48, +b.roundGapHours || 0));
  if (b.agents) for (const [id, a] of Object.entries(b.agents)) {
    const cur = s.agents[id]; if (!cur) continue;
    if (a.enabled != null) cur.enabled = !!a.enabled;
    if (a.name) cur.name = String(a.name).slice(0, 30);
    if (cur.type === 'openai') {
      if (a.baseUrl) cur.baseUrl = String(a.baseUrl).trim();
      if (a.model) cur.model = String(a.model).trim();
      if (a.apiKey) cur.apiKey = String(a.apiKey).trim();
      if (a.clearKey) cur.apiKey = '';
    } else if (a.cmd && isLocal(req)) cur.cmd = String(a.cmd).trim(); // 只能在主機本機改指令路徑
    if (a.desc != null && String(a.desc).trim()) { cur.desc = String(a.desc).trim().slice(0, 300); cur.descCustom = true; } // 專長：給主持人分工參考
  }
  if (b.addAgent) {
    const a = b.addAgent;
    let base = String(a.name || 'ai').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 16) || 'ai', id = base, n = 2;
    while (s.agents[id]) id = base + n++;
    s.agents[id] = { name: String(a.name || id).slice(0, 30), type: 'openai', baseUrl: String(a.baseUrl || '').trim(), apiKey: String(a.apiKey || '').trim(), model: String(a.model || '').trim(),
      color: PALETTE[Object.keys(s.agents).length % PALETTE.length], enabled: true, desc: String(a.desc || '').slice(0, 200) || '由工作室代為讀寫檔案（不能執行指令）' };
    b.newId = id;
  }
  if (b.removeAgent && s.agents[b.removeAgent] && !s.agents[b.removeAgent].builtin) { delete s.agents[b.removeAgent]; delete state.agentHealth[b.removeAgent]; }
  pushMeta();
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (p === '/api/auth') return json(res, { passwordSet: passwordSet(), local: isLocal(req), authed: authed(req), envLocked: !!ENV_PW });
    if (p === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (tooManyFails(ip)) return json(res, { error: '嘗試太多次，請 10 分鐘後再試' }, 429);
      const b = await body(req);
      if (!passwordSet()) return json(res, { error: '尚未設定密碼：請在主機上開 http://localhost:' + PORT + '，到 ⚙ 設定密碼' }, 403);
      if (!checkPw(b.password || '')) { loginFails.get(ip).push(now()); await sleep(600); return json(res, { error: '密碼錯誤' }, 401); }
      newSession(req, res); return json(res, { ok: true });
    }
    if (!authed(req) && !PUBLIC_PATHS.has(p)) {
      if (p.startsWith('/api/') || p === '/events') return json(res, { error: '請先登入', login: true }, 401);
      res.writeHead(302, { Location: '/login.html' }); return res.end();
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const tok = cookies(req).yz_sid; if (tok && state.auth.sessions) { delete state.auth.sessions[tok]; save(); }
      res.setHeader('Set-Cookie', 'yz_sid=; Path=/; Max-Age=0'); return json(res, { ok: true });
    }
    if (p === '/api/password' && req.method === 'POST') {
      if (ENV_PW) return json(res, { error: '密碼由環境變數 STUDIO_PASSWORD 指定，請改環境變數' }, 400);
      const b = await body(req);
      if (passwordSet() && !isLocal(req) && !checkPw(b.current || '')) return json(res, { error: '目前密碼錯誤' }, 401);
      if (String(b.password || '').length < 8) return json(res, { error: '密碼至少 8 個字元' }, 400);
      setPw(b.password); if (!isLocal(req)) newSession(req, res);
      return json(res, { ok: true });
    }
    if (p === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: meta\ndata: ${JSON.stringify(meta())}\n\n`);
      for (const id of state.order) if (state.projects[id]) res.write(`event: project\ndata: ${JSON.stringify(state.projects[id])}\n\n`);
      for (const v of liveBuf.values()) if (v.text) res.write(`event: live\ndata: ${JSON.stringify(v)}\n\n`);
      clients.add(res); const ka = setInterval(() => res.write(': ka\n\n'), 20000);
      req.on('close', () => { clients.delete(res); clearInterval(ka); });
      return;
    }
    // 遊戲預覽：/game/<專案ID>/<檔案>
    const gm = p.match(/^\/game\/([\w-]+)\/(.*)$/);
    if (gm) {
      const pr = state.projects[gm[1]]; if (!pr) { res.writeHead(404); return res.end(); }
      const fp = safeJoin(pr.dir, decodeURIComponent(gm[2]) || 'index.html'); if (!fp) { res.writeHead(403); return res.end(); }
      return sendFile(res, fp);
    }
    if (p.startsWith('/api/')) {
      const b = req.method === 'POST' ? await body(req) : {};
      if (p === '/api/state') return json(res, { meta: meta(), projects: state.order.map(id => state.projects[id]).filter(Boolean) });
      if (p === '/api/settings') { updateSettings(b, req); return json(res, { ok: true, newId: b.newId, settings: redactedSettings() }); }
      if (p === '/api/models') { // 讀取 OpenAI 相容服務的模型清單（可用尚未儲存的金鑰）
        const saved = b.id && agentCfg(b.id) || {};
        const cfg = { baseUrl: b.baseUrl || saved.baseUrl, apiKey: b.apiKey || saved.apiKey };
        if (!cfg.baseUrl || !cfg.apiKey) return json(res, { error: '請先填 API 網址與金鑰' }, 400);
        try { return json(res, { models: await listModels(cfg) }); } catch (e) { return json(res, { error: e.message }, 400); }
      }
      const m = p.match(/^\/api\/agent\/(\w+)\/(check|login)$/);
      if (m && agentCfg(m[1])) {
        if (m[2] === 'check') return json(res, await checkAgent(m[1], !!b.deep));
        if (!isLocal(req) && agentCfg(m[1]).type !== 'openai') return json(res, { opened: false, cmd: '請在主機上操作登入' });
        return json(res, openLogin(m[1]));
      }
      if (p === '/api/browse') { // 資料夾瀏覽器（選專案資料夾用）
        let dir = String(u.searchParams.get('path') || b.path || '').trim();
        if (!dir) {
          const roots = IS_WIN ? 'CDEFGHIJ'.split('').map(l => l + ':\\').filter(d => { try { fs.accessSync(d); return true; } catch { return false; } }) : ['/'];
          return json(res, { path: '', parent: null, dirs: [...(state.settings.recentDirs || []).map(d => ({ name: '🕘 ' + d, path: d })), { name: '🏠 ' + os.homedir(), path: os.homedir() }, ...roots.map(d => ({ name: '💽 ' + d, path: d }))] });
        }
        dir = path.resolve(dir);
        try {
          const dirs = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.') && !['node_modules', '$RECYCLE.BIN', 'System Volume Information'].includes(e.name))
            .map(e => ({ name: e.name, path: path.join(dir, e.name) })).sort((a, b2) => a.name.localeCompare(b2.name)).slice(0, 500);
          const parent = path.dirname(dir); return json(res, { path: dir, parent: parent !== dir ? parent : '', dirs });
        } catch (e) { return json(res, { error: '無法開啟：' + e.message }, 400); }
      }
      if (p === '/api/project/new') {
        const ready = readyAgents();
        const chosen = Array.isArray(b.members) && b.members.length ? b.members.filter(id => ready.includes(id)) : ready;
        if (!chosen.length) return json(res, { error: '沒有可用的成員：請先登入 Claude Code / Codex，或設定 NVIDIA 金鑰' }, 400);
        const id = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '') + '-' + uid().slice(0, 4);
        let dir = path.join(WS_ROOT, id), customDir = false;
        if (b.dir && String(b.dir).trim()) {
          dir = path.resolve(String(b.dir).trim());
          try { fs.mkdirSync(dir, { recursive: true }); if (!fs.statSync(dir).isDirectory()) throw new Error(); } catch { return json(res, { error: '無法使用這個資料夾：' + dir }, 400); }
          if (dir === path.parse(dir).root || dir === os.homedir()) return json(res, { error: '不能直接用整個磁碟或使用者主資料夾，請指定一個專案資料夾' }, 400);
          customDir = true;
        } else fs.mkdirSync(dir, { recursive: true });
        const agents = {}; for (const a of chosen) agents[a] = { status: 'idle', activity: '', taskId: null };
        const pr = { id, title: String(b.title || '未命名遊戲').slice(0, 60), brief: String(b.brief || ''), dir, createdAt: now(), phase: 'idle', tasks: [], messages: [], agents, members: chosen,
          lead: chosen.includes(b.lead) ? b.lead : chosen.includes(state.settings.lead) ? state.settings.lead : chosen[0], customDir, round: 1 };
        if (customDir) { state.settings.recentDirs = [dir, ...(state.settings.recentDirs || []).filter(d => d !== dir)].slice(0, 8); }
        state.projects[id] = pr; state.order.unshift(id);
        if (!customDir) fs.writeFileSync(path.join(dir, 'BRIEF.md'), `# ${pr.title}\n\n${pr.brief}\n`);
        push(pr); startLoop(pr); return json(res, { ok: true, id });
      }
      // 以下都需要指定專案
      const pid = b.pid || u.searchParams.get('pid');
      const pr = state.projects[pid];
      if (!pr) return json(res, { error: '找不到專案' }, 400);
      if (p === '/api/project/pause') { pr.paused = !pr.paused; if (!pr.paused && !pr.runningLoop && !['done', 'stopped'].includes(pr.phase)) startLoop(pr); push(pr); return json(res, { paused: pr.paused }); }
      if (p === '/api/project/stop') {
        pr.stopped = true; pr.paused = false; stopProject(pr);
        for (const t of pr.tasks) if (t.status === 'doing') t.status = t.rounds ? 'rework' : 'todo'; else if (t.status === 'reviewing') t.status = 'review';
        for (const a of Object.values(pr.agents)) Object.assign(a, { status: 'idle', activity: '', taskId: null });
        pr.phase = pr.phase === 'done' ? 'done' : 'stopped'; pr.waitUntil = null;
        addMsg(pr, 'system', 'system', '已停止', '老闆按下停止。可按「繼續」從目前進度接著做。'); return json(res, { ok: true });
      }
      if (p === '/api/project/resume') {
        pr.paused = false;
        if (pr.phase === 'waiting' && !pr.runningLoop) { startNextRound(pr); return json(res, { ok: true }); }
        if (pr.runningLoop && !pr.stopped) { push(pr); return json(res, { ok: true }); }
        for (let i = 0; i < 60 && pr.runningLoop; i++) await sleep(500);
        if (pr.phase === 'stopped' || pr.phase === 'error') pr.phase = pr.tasks.length ? 'executing' : 'idle';
        for (const t of pr.tasks) if (t.status === 'failed') { t.status = t.rounds ? 'rework' : 'todo'; t.errors = 0; }
        addMsg(pr, 'system', 'system', '繼續', '從目前進度繼續。'); startLoop(pr); return json(res, { ok: true });
      }
      if (p === '/api/project/delete') {
        pr.stopped = true; stopProject(pr);
        delete state.projects[pid]; state.order = state.order.filter(x => x !== pid);
        broadcast('removed', { id: pid }); pushMeta();
        return json(res, { ok: true, note: '專案已從清單移除，檔案仍保留在 workspace 資料夾' });
      }
      if (p === '/api/project/nextround') { if (pr.phase === 'waiting') startNextRound(pr); return json(res, { ok: true }); }
      if (p === '/api/agent/quota') { // 手動標記 / 清除某位成員的額度狀態
        if (!agentCfg(b.id)) return json(res, { error: 'no agent' }, 400);
        if (b.clear) { if (state.quota[b.id]) restoreQuota(b.id); } else markQuota(b.id, now() + (+b.hours || state.settings.roundGapHours || 5) * 3600000, '老闆手動標記');
        return json(res, { ok: true });
      }
      if (p === '/api/project/rename') { if (b.title) pr.title = String(b.title).slice(0, 60); push(pr); return json(res, { ok: true }); }
      if (p === '/api/message') { addMsg(pr, 'boss', 'boss', '老闆指示', b.text || ''); return json(res, { ok: true }); }
      if (p === '/api/task') {
        const t = pr.tasks.find(x => x.id === b.id); if (!t) return json(res, { error: 'no task' }, 404);
        if (b.owner && members(pr).includes(b.owner) && b.owner !== t.owner) {
          t.owner = b.owner; if (t.reviewer === b.owner) t.reviewer = pickReviewer(pr, b.owner);
          taskLog(t, 'boss', `老闆改派給 ${agentName(b.owner)}`);
        }
        if (b.reviewer && members(pr).includes(b.reviewer) && b.reviewer !== t.reviewer) { t.reviewer = b.reviewer; taskLog(t, 'boss', `老闆改由 ${agentName(b.reviewer)} 審查`); }
        if (b.action === 'redo') {
          t.status = 'rework'; t.errors = 0; t.lastReview = b.note || '老闆要求重做'; taskLog(t, 'boss', '老闆要求重做：' + (b.note || ''));
          if (pr.phase === 'done') pr.phase = 'executing';
          if (!pr.runningLoop && pr.phase !== 'stopped') startLoop(pr);
        }
        push(pr); return json(res, t);
      }
      if (p === '/api/task/add') {
        const ids = members(pr); const owner = ids.includes(b.owner) ? b.owner : ids[0];
        const t = { id: uid(), key: 'T' + (pr.tasks.length + 1), title: b.title || '新任務', desc: b.desc || '', round: pr.round || 1, owner, reviewer: pickReviewer(pr, owner), deps: [], status: 'todo', rounds: 0, history: [], summary: '', files: [], lastReview: '' };
        pr.tasks.push(t); taskLog(t, 'boss', '老闆新增任務');
        if (pr.phase === 'done') pr.phase = 'executing';
        push(pr); if (!pr.runningLoop && pr.phase !== 'stopped') startLoop(pr); return json(res, t);
      }
      if (p === '/api/files') return json(res, fs.existsSync(pr.dir) ? listFiles(pr.dir) : []);
      if (p === '/api/file') { const fp = safeJoin(pr.dir, u.searchParams.get('path') || ''); if (!fp || !fs.existsSync(fp)) return json(res, { error: 'not found' }, 404); return json(res, { text: fs.readFileSync(fp, 'utf8').slice(0, 200000) }); }
      return json(res, { error: 'not found' }, 404);
    }
    const fp = safeJoin(PUB, p === '/' ? 'index.html' : decodeURIComponent(p));
    if (!fp) { res.writeHead(403); return res.end(); }
    return sendFile(res, fp);
  } catch (e) { json(res, { error: e.message }, 500); }
});
server.listen(PORT, () => {
  console.log(`\n  歪計劃 AI 工作室 已啟動 → http://localhost:${PORT}`);
  console.log(`  Node ${process.version}｜系統憑證：${process.execArgv.includes('--use-system-ca') ? '使用中' : '未使用'}${process.env.NODE_USE_ENV_PROXY ? '｜Proxy：跟隨系統' : ''}\n`);
  for (const id of Object.keys(state.settings.agents)) checkAgent(id, false).catch(() => {});
});
