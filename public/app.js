const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = (p, body) => fetch(p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}).then(r => { if (r.status === 401 && p !== '/api/password') { location.href = '/login.html'; return new Promise(() => {}); } return r.json(); });

// META：設定、成員健康狀態、專案清單摘要；PROJ：各專案完整資料
let META = null, PROJ = {}, live = {}, curTab = 'live', openTaskId = null;
let curPid = localStorage.getItem('curPid') || null;
const cur = () => (curPid && PROJ[curPid]) || null;
const papi = (p, body = {}) => api(p, { ...body, pid: curPid });

const PHASES = [['proposing', '提案'], ['negotiating', '律定分工'], ['executing', '執行與互審'], ['done', '完成']];
const PHASE_TXT = { idle: '準備中', proposing: '提案中', negotiating: '分工中', executing: '執行中', waiting: '休息中', done: '完成', stopped: '已停止', error: '出錯' };
const STATUS = { idle: '閒置', thinking: '思考中', working: '實作中', reviewing: '審查中' };
const TS = { todo: '待辦', doing: '進行中', review: '待審查', reviewing: '審查中', rework: '退回修改', done: '完成', failed: '失敗' };
const COLS = [['todo', '待辦', ['todo']], ['doing', '進行中', ['doing']], ['review', '審查中', ['review', 'reviewing']], ['rework', '退回修改', ['rework']], ['done', '完成', ['done', 'failed']]];
const TYPE_TXT = { 'claude-cli': '本機 CLI', 'codex-cli': '本機 CLI', openai: 'API' };
const agentCfg = id => (META.settings.agents[id] || { name: id === 'boss' ? '老闆' : id === 'system' ? '系統' : id + '（已移除）', color: id === 'boss' ? '#e8b04b' : '#555' });
const color = id => agentCfg(id).color;
const name = id => agentCfg(id).name;
const initial = id => id === 'boss' ? '闆' : id === 'system' ? '⚙' : name(id).slice(0, 1).toUpperCase();
const ago = t => { const s = Math.floor((Date.now() - t) / 1000); return s < 60 ? s + ' 秒' : s < 3600 ? Math.floor(s / 60) + ' 分' : Math.floor(s / 3600) + ' 小時 ' + Math.floor(s % 3600 / 60) + ' 分'; };
const dur = ms => { const s = Math.floor(ms / 1000); return s < 60 ? s + ' 秒' : s < 3600 ? Math.floor(s / 60) + ' 分' : Math.floor(s / 3600) + ' 時 ' + Math.floor(s % 3600 / 60) + ' 分'; };
const hm = t => new Date(t).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
const quotaOf = id => { const q = META.quota && META.quota[id]; return q && q.until > Date.now() ? q : null; };
const cd = until => { const s = Math.max(0, Math.floor((until - Date.now()) / 1000)); return `${Math.floor(s / 3600)}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const chip = id => `<span class="chip" style="--c:${color(id)}">${esc(name(id))}</span>`;

// ---------- SSE ----------
function connect() {
  const es = new EventSource('/events');
  es.addEventListener('meta', e => { META = JSON.parse(e.data); if (!curPid || !META.projects.some(p => p.id === curPid)) selectProject(META.projects[0] ? META.projects[0].id : null, true); scheduleRender(); });
  es.addEventListener('project', e => { const p = JSON.parse(e.data); PROJ[p.id] = p; if (p.id === curPid) scheduleRender(); });
  es.addEventListener('removed', e => { const { id } = JSON.parse(e.data); delete PROJ[id]; });
  es.addEventListener('live', e => {
    const d = JSON.parse(e.data); live[d.pid + ':' + d.id] = d.text;
    if (d.pid !== curPid) return;
    for (const el of [document.querySelector(`#live-${d.id}`), document.querySelector(`#lv-${d.id}`)]) {
      if (!el) continue;
      const stick = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      el.textContent = d.text || '（等待輸出…）';
      if (stick) el.scrollTop = el.scrollHeight;
    }
  });
  es.onerror = () => { es.close(); fetch('/api/auth').then(r => r.json()).then(a => { if (!a.authed) location.href = '/login.html'; else setTimeout(connect, 2000); }).catch(() => setTimeout(connect, 3000)); };
}
let renderQueued = false;
function scheduleRender() { if (renderQueued) return; renderQueued = true; requestAnimationFrame(() => { renderQueued = false; if (META) render(); }); }

function selectProject(id, silent) {
  curPid = id; if (id) localStorage.setItem('curPid', id); else localStorage.removeItem('curPid');
  feedKey = ''; openTaskId = null;
  if (!silent) { scheduleRender(); if (curTab === 'preview' || curTab === 'files') setTab(curTab); }
}

// ---------- Render ----------
function render() {
  const p = cur();
  $('#modeTag').textContent = META.settings.mode === 'sim' ? '模擬模式' : '';
  $('#projTitle').textContent = p ? p.title : '尚未開案';
  renderProjbar();
  const pi = p ? PHASES.findIndex(x => x[0] === (p.phase === 'waiting' ? 'executing' : p.phase)) : -1;
  $('#steps').innerHTML = PHASES.map(([k, l], i) => `<li class="${pi === i ? 'cur' : pi > i ? 'done' : ''}">${pi > i ? '✓ ' : ''}${l}</li>`).join('') + (p && ['stopped', 'error'].includes(p.phase) ? `<li class="cur" style="background:var(--bad);color:#fff">${PHASE_TXT[p.phase]}</li>` : '') + (p && p.phase === 'waiting' ? `<li class="cur" style="background:var(--info);color:#fff">休息中・${hm(p.waitUntil)} 開始</li>` : '') + (p && p.tasks.length > 0 && (p.tasks.some(t => (t.round || 1) > 1)) ? `<li>第 ${p.round || 1}/${Math.max(...p.tasks.map(t => t.round || 1))} 輪</li>` : '') + (p && p.paused ? '<li class="cur" style="background:var(--warn)">暫停中</li>' : '');
  const sum = p && META.projects.find(x => x.id === p.id);
  const pct = sum ? sum.pct : 0;
  $('#overallBar').style.width = pct + '%'; $('#overallPct').textContent = pct + '%';
  const running = p && p.runningLoop && !p.stopped;
  $('#btnPause').hidden = !running; $('#btnPause').textContent = p && p.paused ? '繼續' : '暫停';
  $('#btnStop').hidden = !running;
  $('#btnResume').hidden = !(p && !running && ['stopped', 'error'].includes(p.phase));
  renderSetup(); renderAgents(); renderLive(); renderBoard(); renderMatrix(); renderFeed();
  if (openTaskId) renderTask(openTaskId);
  if (!p) $('#kanban').innerHTML = `<div class="welcome"><h1>在上面輸入指令就開始</h1><p>Claude Code、Codex、NVIDIA 會同時思考、各自提案，接著討論出分工，一起動手做，每一項成果都由另一位 AI 審查，不過關就退回重做。<br>右邊「討論紀錄」可以看到他們的對話；做到一半想改方向，直接在討論框下指示。每下一個新指令就是一個新專案，可以同時進行。</p></div>`;
}

function renderProjbar() {
  const list = META.projects;
  $('#projbar').innerHTML = list.map(s => `<button class="pj ${s.id === curPid ? 'on' : ''}" onclick="selectProject('${s.id}')" title="${esc(s.title)}">
      <span class="dot ${s.busy ? 'busy' : s.phase}"></span><span class="pt">${esc(s.title)}</span><small>${s.phase === 'done' ? '完成' : s.pct + '%'}</small>
    </button>`).join('') + `<button class="pj add" onclick="openNew()">＋</button>` +
    (cur() ? `<span class="pjtools"><button class="ghost mini" onclick="renameProject()">改名</button><button class="ghost mini danger" onclick="deleteProject()">移除</button></span>` : '');
  $('#projbar').hidden = !list.length;
}

function healthBadges(id, a) {
  const h = META.agentHealth[id] || {};
  const q = quotaOf(id);
  if (q) return `<span class="bd bad">⏳ 額度用完・${hm(q.until)} 恢復</span>`;
  if (META.settings.mode === 'sim') return '<span class="bd">模擬</span>';
  if (a.type === 'openai') {
    return `<span class="bd ${a.hasKey ? 'ok' : 'bad'}">${a.hasKey ? '已設定金鑰' : '未設定金鑰'}</span>` +
      (h.loggedIn != null ? `<span class="bd ${h.loggedIn ? 'ok' : 'bad'}">${h.loggedIn ? '連線正常' : '連線失敗'}</span>` : '');
  }
  return `<span class="bd ${h.installed ? 'ok' : h.installed === false ? 'bad' : ''}">${h.installed ? '已安裝' : h.installed === false ? '未安裝' : '檢查中'}</span>` +
    (h.loggedIn != null ? `<span class="bd ${h.loggedIn ? 'ok' : 'bad'}">${h.loggedIn ? '已登入' : '未登入'}</span>` : '');
}

function renderAgents() {
  const p = cur();
  const ids = Object.keys(META.settings.agents);
  // 有專案時：先列這個專案的成員，再列沒加入的
  const order = p ? [...p.members.filter(id => META.settings.agents[id]), ...ids.filter(id => !p.members.includes(id))] : ids;
  // 保留使用者手動展開的即時輸出
  const openLive = new Set([...document.querySelectorAll('.agent details.live[open]')].map(d => d.dataset.id));
  $('#agents').innerHTML = order.map(id => {
    const a = META.settings.agents[id];
    const inProj = p && p.members.includes(id);
    const st = (inProj && p.agents[id]) || { status: 'idle' };
    const tasks = inProj ? p.tasks.filter(t => t.owner === id) : [];
    const done = tasks.filter(t => t.status === 'done').length;
    const reviews = inProj ? p.tasks.filter(t => t.reviewer === id && t.history.some(x => x.who === id && /^(審查通過|退回|超過)/.test(x.text))).length : 0;
    const pend = inProj ? p.tasks.filter(t => t.reviewer === id && t.status === 'review').length : 0;
    const busy = st.status !== 'idle';
    const dim = !a.enabled || (p && !inProj);
    const liveTxt = live[curPid + ':' + id];
    return `<div class="agent ${dim ? 'dim' : ''}" style="--c:${a.color}">
      <div class="hd"><div class="av ${busy ? 'busy' : ''}">${esc(a.name[0])}</div>
        <div class="who2"><div class="nm">${esc(a.name)} <small class="ty">${TYPE_TXT[a.type] || ''}</small></div><div class="badges">${healthBadges(id, a)}</div>
        ${a.type === 'openai' && a.model ? `<div class="model" title="${esc(a.model)}">${esc(a.model)}</div>` : ''}</div>
        ${p ? (inProj ? `<span class="pill ${st.status}">${STATUS[st.status] || st.status}</span>` : '<span class="pill">未加入</span>') : ''}</div>
      ${inProj ? `<div class="act">${busy ? `${esc(st.activity)} <span class="el">· ${ago(st.since)}</span>` : '<span class="el">等待工作</span>'}</div>
      <div class="bar"><i style="width:${tasks.length ? done / tasks.length * 100 : 0}%;background:${a.color}"></i></div>
      <div class="stats"><div><b>${done}/${tasks.length}</b><span>負責完成</span></div><div><b>${reviews}</b><span>已審查</span></div><div><b>${pend}</b><span>待我審</span></div></div>
      ${tasks.length ? `<ul class="mytasks">${tasks.map(t => `<li class="${st.taskId === t.id ? 'cur' : ''}" onclick="openTask('${t.id}')">${icon(t.status)} <span>[${esc(t.key)}] ${esc(t.title)}</span></li>`).join('')}</ul>` : ''}
      <details class="live" data-id="${id}" ${busy || openLive.has(id) ? 'open' : ''}><summary>即時輸出</summary><pre id="live-${id}">${esc(liveTxt || '（目前沒有輸出）')}</pre></details>` : ''}
      <div class="btns"><button class="ghost" onclick="checkAgent('${id}', this)">測試連線</button>${cur() && inProj ? `<button class="ghost" onclick="toggleQuota('${id}')">${quotaOf(id) ? '額度恢復了' : '額度用完'}</button>` : ''}${a.type === 'openai' ? `<button class="ghost" onclick="openKey('${id}')">${a.hasKey ? '設定' : '設定金鑰'}</button>` : `<button class="ghost" onclick="loginAgent('${id}')">登入</button>`}</div>
    </div>`;
  }).join('');
}
const icon = s => ({ todo: '○', doing: '◐', review: '◑', reviewing: '◑', rework: '↩', done: '✔', failed: '✖' }[s] || '○');

// ---------- 即時畫面：三個 AI 並排，顯示正在做什麼 ----------
const STATUS_ICON = { idle: '💤', thinking: '💭', working: '🛠️', reviewing: '🔍' };
function renderLive() {
  const g = $('#liveGrid'), p = cur();
  if (!p) { g.innerHTML = `<div class="welcome"><h1>在上面輸入指令就開始</h1><p>Claude Code、Codex、NVIDIA 會同時思考、各自提案，討論出分工後一起動手，每一項成果都由另一位審查，不過關就退回重做。<br>這個畫面會即時顯示他們每個人正在想什麼、讀哪個檔、改哪個檔。</p></div>`; return; }
  // 記住每格的捲動位置，重畫後還原
  const scroll = {};
  g.querySelectorAll('pre[id^="lv-"]').forEach(el => scroll[el.id] = { top: el.scrollTop, stick: el.scrollHeight - el.scrollTop - el.clientHeight < 60 });
  const R = p.tasks.length ? Math.max(...p.tasks.map(t => t.round || 1)) : 0;
  const phaseTip = { proposing: '各自分析指令、說明專長並提案', negotiating: '主持人依專長分工、排輪次，其他人檢查', executing: `${R > 1 ? `第 ${p.round || 1}/${R} 輪・` : ''}同時動手，完成的互相審查`, done: '全部完成', stopped: '已停止', error: '流程出錯',
    waiting: `第 ${p.round || 1} 輪完成。${p.nextRound ? `第 ${p.nextRound} 輪` : '工作'}在 ${hm(p.waitUntil)} 開始（剩 <span class="cdn" data-until="${p.waitUntil}">${cd(p.waitUntil)}</span>）<button class="mini" onclick="papi('/api/project/nextround')">立即開始</button>` }[p.phase] || '';
  const ids = p.members.filter(id => META.settings.agents[id]);
  g.style.setProperty('--n', Math.min(ids.length, 3));
  g.innerHTML = `<div class="livetip">${phaseTip ? `<b>${esc(PHASE_TXT[p.phase] || '')}</b>　${phaseTip}` : ''}${p.customDir ? `<span class="dirtag" title="${esc(p.dir)}">📁 ${esc(p.dir)}</span>` : ''}</div>` + ids.map(id => {
    const a = META.settings.agents[id], st = p.agents[id] || { status: 'idle' };
    const busy = st.status && st.status !== 'idle';
    const mine = p.tasks.filter(t => t.owner === id), done = mine.filter(t => t.status === 'done').length;
    const pend = p.tasks.filter(t => t.reviewer === id && (t.status === 'review' || t.status === 'reviewing')).length;
    const task = st.taskId && p.tasks.find(t => t.id === st.taskId);
    const q = quotaOf(id);
    return `<div class="lcard ${busy ? 'busy ' + st.status : ''} ${q ? 'quota' : ''}" style="--c:${a.color}">
      <div class="lh"><div class="av ${busy ? 'busy' : ''}">${esc(a.name[0])}</div>
        <div class="ln"><b>${esc(a.name)}</b><small>${a.type === 'openai' ? esc(a.model || '') : TYPE_TXT[a.type]}</small></div>
        ${q ? `<span class="pill quota">⏳ 額度用完</span>` : `<span class="pill ${st.status || 'idle'}">${STATUS_ICON[st.status || 'idle']} ${STATUS[st.status || 'idle']}</span>`}</div>
      <div class="lact">${q ? `<span class="el">約 ${hm(q.until)} 恢復（剩 <span class="cdn" data-until="${q.until}">${cd(q.until)}</span>），工作已由其他人分擔</span>` : busy ? `${esc(st.activity)}<span class="tick" data-since="${st.since}">${dur(Date.now() - st.since)}</span>` : `<span class="el">${st.lastActivity ? '剛完成：' + esc(st.lastActivity) : '等待工作'}</span>`}</div>
      ${task ? `<div class="ltask" onclick="openTask('${task.id}')">[${esc(task.key)}] ${esc(task.desc).slice(0, 120)}${task.why ? `<br><span class="why">💪 ${esc(task.why)}</span>` : ''}</div>` : `<div class="strength">💪 ${esc(a.desc || '')}</div>`}
      <div class="lstat"><span>負責 <b>${done}/${mine.length}</b></span><span>待我審 <b>${pend}</b></span><div class="bar"><i style="width:${mine.length ? done / mine.length * 100 : 0}%;background:${a.color}"></i></div></div>
      <pre id="lv-${id}" class="lout">${esc(live[curPid + ':' + id] || (busy ? '（等待輸出…）' : '（目前沒有輸出）'))}</pre>
    </div>`;
  }).join('');
  g.querySelectorAll('pre[id^="lv-"]').forEach(el => { const s0 = scroll[el.id]; el.scrollTop = !s0 || s0.stick ? el.scrollHeight : s0.top; });
}
setInterval(() => {
  document.querySelectorAll('.tick[data-since]').forEach(el => el.textContent = dur(Date.now() - +el.dataset.since));
  document.querySelectorAll('.cdn[data-until]').forEach(el => el.textContent = cd(+el.dataset.until));
}, 1000);

function renderBoard() {
  const p = cur(); if (!p) return;
  if (!p.tasks.length) { $('#kanban').innerHTML = `<div class="welcome"><h1>${p.phase === 'proposing' ? '成員提案中…' : p.phase === 'negotiating' ? '正在律定分工…' : p.phase === 'error' ? '流程出錯' : p.phase === 'stopped' ? '已停止' : '等待開始'}</h1><p>成員：${p.members.map(chip).join(' ')}</p><p>分工定案後任務會出現在這裡。右邊「討論紀錄」可以看到他們的提案與討論。</p></div>`; return; }
  const activeIds = Object.values(p.agents).map(a => a.taskId).filter(Boolean);
  $('#kanban').innerHTML = COLS.map(([k, l, sts]) => {
    const ts = p.tasks.filter(t => sts.includes(t.status));
    return `<div class="kcol"><h4>${l}<span>${ts.length}</span></h4>${ts.map(t => card(t, activeIds.includes(t.id))).join('') || '<div class="empty">—</div>'}</div>`;
  }).join('');
}
function card(t, active) {
  return `<div class="card ${active ? 'active' : ''}" style="--c:${color(t.status === 'reviewing' || t.status === 'review' ? t.reviewer : t.owner)}" onclick="openTask('${t.id}')">
    <div class="k">${esc(t.key)} <span class="rtag">R${t.round || 1}</span> ${t.originalOwner ? '<span class="tag warn">代班</span>' : ''} ${t.rounds ? `<span class="tag">退回 ${t.rounds}</span>` : ''} ${t.forced ? '<span class="tag warn">帶問題結案</span>' : ''} ${t.status === 'failed' ? '<span class="tag">失敗</span>' : ''}</div>
    <div class="t">${esc(t.title)}</div>
    <div class="who">${chip(t.owner)} → 審 ${chip(t.reviewer)}</div></div>`;
}

function renderMatrix() {
  const p = cur(); if (!p) { $('#matrix').innerHTML = ''; return; }
  const sum = p.members.map(id => {
    const own = p.tasks.filter(t => t.owner === id), rev = p.tasks.filter(t => t.reviewer === id);
    return `<div class="box" style="--c:${color(id)}"><b>${esc(name(id))}</b><div>負責 ${own.length} 項・完成 ${own.filter(t => t.status === 'done').length}</div><div>審查 ${rev.length} 項・退回別人 ${rev.reduce((a, t) => a + t.rounds, 0)} 次</div><small>${esc((p.agents[id] || {}).activity || '閒置')}</small></div>`;
  }).join('');
  $('#matrix').innerHTML = `<div class="summary">${sum}</div>` + (p.tasks.length ? `<table class="mx"><thead><tr><th>#</th><th>輪</th><th>任務</th><th>負責</th><th>審查</th><th>狀態</th><th>退回</th><th>用時</th></tr></thead><tbody>${p.tasks.map(t => `<tr onclick="openTask('${t.id}')"><td>${esc(t.key)}</td><td>${t.round || 1}</td><td>${esc(t.title)}${t.why ? `<br><small>💪 ${esc(t.why)}</small>` : ''}</td><td>${chip(t.owner)}</td><td>${chip(t.reviewer)}</td><td><span class="st ${t.status}">${TS[t.status]}</span></td><td>${t.rounds || ''}</td><td><small>${t.startedAt ? dur((t.doneAt || Date.now()) - t.startedAt) + (t.doneAt ? '' : '…') : ''}</small></td></tr>`).join('')}</tbody></table>` : '<div class="empty">尚未有任務</div>');
}

let feedKey = '';
function renderFeed() {
  const p = cur(), f = $('#feed');
  if (!p) { f.innerHTML = '<div class="empty">開案後這裡會顯示他們的討論</div>'; feedKey = ''; return; }
  const last = p.messages[p.messages.length - 1];
  const key = p.id + ':' + p.messages.length + ':' + (last ? last.id : '');
  if (key === feedKey) return;
  const fresh = !feedKey.startsWith(p.id + ':');
  feedKey = key;
  const atBottom = f.scrollHeight - f.scrollTop - f.clientHeight < 80;
  const KIND = { plan: '提案/分工', discuss: '討論', work: '回報', review: '審查', system: '', error: '錯誤', boss: '' };
  f.innerHTML = p.messages.map(m => `<div class="msg ${m.from === 'boss' ? 'boss' : ''} ${m.kind}">
    <div class="av" style="--c:${color(m.from)};background:${color(m.from)}">${esc(initial(m.from))}</div>
    <div class="bub"><div class="mh"><b>${esc(name(m.from))}</b>${KIND[m.kind] ? `<span class="kind">${KIND[m.kind]}</span>` : ''}<span>${hm(m.t)}</span></div>
    ${m.title && m.kind !== 'boss' ? `<div class="mt">${esc(m.title)}</div>` : ''}
    <div class="tx ${m.text.length > 140 || m.text.split('\n').length > 3 ? 'clip' : ''}" onclick="this.classList.remove('clip')">${esc(m.text)}</div></div></div>`).join('');
  if (atBottom || fresh) f.scrollTop = f.scrollHeight;
}

// ---------- Task detail ----------
function openTask(id) { openTaskId = id; renderTask(id); const d = $('#dlgTask'); if (!d.open) d.showModal(); }
function renderTask(id) {
  const p = cur(); const t = p && p.tasks.find(x => x.id === id); if (!t) return;
  const keep = $('#redoNote') && $('#taskBody').dataset.id === id && { note: $('#redoNote').value, owner: $('#reassign').value, rev: $('#rereview').value, focus: document.activeElement && document.activeElement.id };
  const opts = sel => p.members.map(a => `<option value="${a}" ${a === sel ? 'selected' : ''}>${esc(name(a))}</option>`).join('');
  $('#taskBody').innerHTML = `<h3>[${esc(t.key)}] ${esc(t.title)} <span class="st ${t.status}">${TS[t.status]}</span></h3>
    <div class="who" style="display:flex;gap:6px;align-items:center;margin-bottom:8px;flex-wrap:wrap">負責 ${chip(t.owner)} 審查 ${chip(t.reviewer)} ${t.deps.length ? `<small>依賴：${esc(t.deps.join(', '))}</small>` : ''}</div>
    <p><small>第 ${t.round || 1} 輪${t.why ? `・💪 ${esc(t.why)}` : ''}${t.originalOwner ? `・原本是 ${esc(name(t.originalOwner))} 的工作（額度用完代班）` : ''}</small></p>
    <div class="tdesc">${esc(t.desc)}</div>
    ${t.summary ? `<p><b>成果回報：</b>${esc(t.summary)}</p>` : ''}
    ${t.files && t.files.length ? `<p><small>檔案：${t.files.map(esc).join('、')}</small></p>` : ''}
    ${t.lastReview && t.status !== 'done' ? `<p><b style="color:var(--bad)">退回意見：</b>${esc(t.lastReview)}</p>` : ''}
    <b>歷程</b><ul class="hist">${t.history.slice().reverse().map(h => `<li><time>${hm(h.t)}</time>${chip(h.who)} ${esc(h.text)}</li>`).join('') || '<li>尚無</li>'}</ul>
    <div class="row2"><label>負責人<select id="reassign">${opts(t.owner)}</select></label><label>審查人<select id="rereview">${opts(t.reviewer)}</select></label></div>
    <label>要求重做（附註）<input id="redoNote" placeholder="想改什麼？"></label>
    <div class="row"><button class="ghost" onclick="$('#dlgTask').close()">關閉</button><button class="ghost" onclick="redoTask('${t.id}')">要求重做</button><button onclick="reassign('${t.id}')">套用指派</button></div>`;
  $('#taskBody').dataset.id = id;
  if (keep) { $('#redoNote').value = keep.note; $('#reassign').value = keep.owner; $('#rereview').value = keep.rev; if (keep.focus) { const el = document.getElementById(keep.focus); if (el) el.focus(); } }
}
async function reassign(id) { await papi('/api/task', { id, owner: $('#reassign').value, reviewer: $('#rereview').value }); }
async function redoTask(id) { await papi('/api/task', { id, action: 'redo', note: $('#redoNote').value }); $('#dlgTask').close(); }
$('#dlgTask').addEventListener('close', () => { openTaskId = null; $('#taskBody').dataset.id = ''; });

// ---------- 首次設定提示 ----------
const autoChecked = new Set();
function renderSetup() {
  const bar = $('#setupBar');
  if (META.settings.mode === 'sim') { bar.hidden = true; return; }
  const items = [];
  for (const [id, a] of Object.entries(META.settings.agents)) {
    if (!a.enabled) continue;
    const h = META.agentHealth[id] || {};
    if (a.type === 'openai') {
      if (!a.hasKey) items.push(`<span class="si" style="--c:${a.color}"><b>${esc(a.name)}</b> 還沒有金鑰 <button class="mini" onclick="openKey('${id}')">貼上金鑰</button></span>`);
      else if (h.loggedIn === false) items.push(`<span class="si bad" style="--c:${a.color}"><b>${esc(a.name)}</b> 連線失敗 <button class="mini ghost" onclick="openKey('${id}')">檢查設定</button></span>`);
      else if (h.loggedIn == null && !autoChecked.has(id)) { autoChecked.add(id); api(`/api/agent/${id}/check`, { deep: true }); }
    } else {
      if (h.installed === false) items.push(`<span class="si bad" style="--c:${a.color}"><b>${esc(a.name)}</b> 尚未安裝：關掉後重新雙擊「一鍵啟動.bat」</span>`);
      else if (h.installed && h.loggedIn === false) items.push(`<span class="si" style="--c:${a.color}"><b>${esc(a.name)}</b> 還沒登入 <button class="mini" onclick="loginAgent('${id}')">登入</button> <button class="mini ghost" onclick="checkAgent('${id}', this)">我登入好了</button></span>`);
      else if (h.installed && h.loggedIn == null) {
        items.push(`<span class="si" style="--c:${a.color}"><b>${esc(a.name)}</b> 檢查登入中…</span>`);
        if (!autoChecked.has(id)) { autoChecked.add(id); api(`/api/agent/${id}/check`, { deep: true }); }
      }
    }
  }
  bar.innerHTML = items.length ? `<span class="st0">開始前：</span>${items.join('')}<small>（沒設定好的 AI 不會加入，其他照常工作）</small>` : '';
  bar.hidden = !items.length;
}

// ---------- 成員：登入 / 測試 / 金鑰 ----------
async function checkAgent(id, btn) {
  if (META.settings.mode === 'sim') return alert('目前是模擬模式，不需要連線。到設定切回「正式」再測。');
  const a = META.settings.agents[id];
  if (a.type === 'openai' && !a.hasKey) return openKey(id);
  btn.disabled = true; btn.textContent = '測試中…';
  const h = await api(`/api/agent/${id}/check`, { deep: true });
  btn.disabled = false; btn.textContent = '測試連線';
  if (a.type === 'openai') { if (!h.loggedIn) alert(`${name(id)} 連線失敗：\n\n${h.detail || ''}\n\n請檢查金鑰、網址與模型名稱。`); return; }
  if (!h.installed) alert(`${name(id)} 尚未安裝或找不到指令。\n\n安裝方式：\n${a.type === 'codex-cli' ? 'npm i -g @openai/codex' : 'npm i -g @anthropic-ai/claude-code'}\n\n若已安裝在別處，到設定填完整路徑。`);
  else if (!h.loggedIn) alert(`${name(id)} 已安裝但測試失敗（可能未登入）。\n\n${h.detail || ''}\n\n按「登入」完成登入後再測一次。`);
}
async function toggleQuota(id) {
  if (quotaOf(id)) return papi('/api/agent/quota', { id, clear: true });
  if (confirm(`把 ${name(id)} 標記為額度用完？他手上還沒開始的工作會分給其他人，${META.settings.roundGapHours || 5} 小時後自動回來。`)) papi('/api/agent/quota', { id });
}
async function loginAgent(id) {
  const r = await api(`/api/agent/${id}/login`, {});
  const tip = META.settings.agents[id].type === 'codex-cli' ? '在跳出的視窗中用 ChatGPT 帳號登入。' : '在跳出的視窗中輸入 /login，選擇 Claude 帳號（Pro/Max）登入，完成後關掉視窗。';
  alert(r.opened ? `已在主機上開啟終端機：${r.cmd}\n${tip}\n完成後按「測試連線」。` : `請在主機終端機執行：${r.cmd}\n${tip}`);
}

let keyEditing = null; // 正在編輯的成員 id；null = 新增
function openKey(id) {
  keyEditing = id || null;
  const f = $('#keyForm'), a = id ? META.settings.agents[id] : null;
  f.reset(); $('#modelList').innerHTML = ''; $('#keyHint').textContent = '';
  $('#keyTitle').textContent = a ? `設定 ${a.name}` : '新增 AI';
  f.name.value = a ? a.name : '';
  f.baseUrl.value = a ? a.baseUrl : '';
  f.model.value = a ? a.model : '';
  f.desc.value = a && !a.builtin ? (a.desc || '') : '';
  $('#descWrap').hidden = !!(a && a.builtin);
  f.apiKey.placeholder = a && a.hasKey ? `已設定（••••${a.keyTail}），留空表示不變` : 'API 金鑰';
  f.apiKey.required = !(a && a.hasKey);
  $('#btnRemoveAgent').hidden = !(a && !a.builtin);
  $('#keyNote').innerHTML = a && a.keyUrl ? `到 <a href="${esc(a.keyUrl)}" target="_blank">${esc(new URL(a.keyUrl).host)}</a> 免費註冊，產生 <code>nvapi-</code> 開頭的金鑰貼到下面。模型可以按「載入清單」挑選，寫程式建議選 coder 或大型模型。`
    : '任何 OpenAI 相容的服務都能加入：NVIDIA、OpenRouter、Groq、DeepSeek、本機 Ollama（http://localhost:11434/v1）等。';
  $('#dlgKey').showModal();
}
$('#btnModels').onclick = async () => {
  const f = $('#keyForm'); $('#keyHint').textContent = '讀取中…';
  const r = await api('/api/models', { id: keyEditing, baseUrl: f.baseUrl.value.trim(), apiKey: f.apiKey.value.trim() });
  if (r.error) { $('#keyHint').textContent = r.error; return; }
  $('#modelList').innerHTML = r.models.map(m => `<option value="${esc(m)}">`).join('');
  $('#keyHint').textContent = `共 ${r.models.length} 個模型，點「模型」欄位就能挑選。`;
  f.model.focus();
};
$('#btnRemoveAgent').onclick = async () => {
  if (!keyEditing || !confirm(`移除 ${name(keyEditing)}？進行中的專案會把他的工作交給其他成員。`)) return;
  await api('/api/settings', { removeAgent: keyEditing }); $('#dlgKey').close();
};
$('#dlgKey').addEventListener('close', async () => {
  if ($('#dlgKey').returnValue !== 'ok') return;
  const f = $('#keyForm');
  const data = { name: f.name.value.trim(), baseUrl: f.baseUrl.value.trim(), model: f.model.value.trim(), desc: f.desc.value.trim() };
  if (f.apiKey.value.trim()) data.apiKey = f.apiKey.value.trim();
  let id = keyEditing;
  if (id) await api('/api/settings', { agents: { [id]: data } });
  else { const r = await api('/api/settings', { addAgent: data }); id = r.newId; }
  if (id && META.settings.mode !== 'sim') api(`/api/agent/${id}/check`, { deep: true }).then(h => { if (!h.loggedIn) alert(`${data.name} 已儲存，但連線測試失敗：\n${h.detail || ''}`); });
});

// ---------- 專案 ----------
function openNew() {
  const ids = Object.keys(META.settings.agents).filter(i => META.settings.agents[i].enabled);
  const ready = new Set(META.ready);
  $('#memberPick').innerHTML = ids.map(i => `<label class="mp" style="--c:${color(i)}"><input type="checkbox" value="${i}" ${ready.has(i) ? 'checked' : 'disabled'}> ${esc(name(i))}${ready.has(i) ? '' : ' <small>（未設定）</small>'}</label>`).join('') || '<small>沒有啟用的成員，請到 ⚙ 設定。</small>';
  const syncLead = () => {
    const picked = [...document.querySelectorAll('#memberPick input:checked')].map(x => x.value);
    const curLead = $('#leadSel').value || META.settings.lead;
    $('#leadSel').innerHTML = picked.map(i => `<option value="${i}" ${i === curLead ? 'selected' : ''}>${esc(name(i))}</option>`).join('');
    const unchecked = META.settings.mode === 'real' ? picked.filter(i => META.settings.agents[i].type !== 'openai' && !(META.agentHealth[i] || {}).loggedIn) : [];
    $('#newHint').textContent = !picked.length ? '至少要選一位成員。' : unchecked.length ? `提醒：${unchecked.map(name).join('、')} 尚未通過「測試連線」。` : picked.length === 1 ? '只有一位成員時，會由他自己審查自己。' : '';
  };
  $('#memberPick').onchange = syncLead; $('#leadSel').innerHTML = ''; syncLead();
  $('#dlgNew').showModal();
}
$('#btnNew').onclick = openNew;
// ---------- 資料夾 ----------
let cmdDir = '';
function setCmdDir(d) { cmdDir = d || ''; $('#cmdDirTxt').textContent = cmdDir ? cmdDir.split(/[\\/]/).filter(Boolean).pop() || cmdDir : '新資料夾'; $('#cmdDir').title = cmdDir || '指定工作資料夾（不指定 = 自動建立新資料夾）'; $('#cmdDir').classList.toggle('on', !!cmdDir); }
$('#cmdDir').onclick = () => cmdDir ? (confirm(`目前指定：${cmdDir}\n\n按「確定」改選其他資料夾，按「取消」改回自動建立新資料夾。`) ? openBrowse(setCmdDir) : setCmdDir('')) : openBrowse(setCmdDir);
let brPick = null;
async function browseTo(pth) {
  const r = await fetch('/api/browse?path=' + encodeURIComponent(pth || '')).then(x => x.json());
  if (r.error) { $('#brHint').textContent = r.error; return; }
  $('#brHint').textContent = r.path ? '點資料夾進入，確定後按「使用這個資料夾」。AI 會在這裡擁有完整讀寫權限。' : '選一個起點';
  $('#brPath').value = r.path;
  $('#brList').innerHTML = (r.parent !== null && r.path ? `<li data-p="${esc(r.parent)}">⬆️ 上一層</li>` : '') + r.dirs.map(d => `<li data-p="${esc(d.path)}">${d.name.match(/^[🕘🏠💽]/u) ? '' : '📁 '}${esc(d.name)}</li>`).join('') || '<li>（沒有子資料夾）</li>';
  $('#brList').querySelectorAll('li[data-p]').forEach(li => li.onclick = () => browseTo(li.dataset.p));
}
function openBrowse(cb) { brPick = cb; $('#dlgBrowse').showModal(); browseTo(''); }
$('#brGo').onclick = () => browseTo($('#brPath').value.trim());
$('#brPath').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); browseTo($('#brPath').value.trim()); } };
$('#brOk').onclick = () => { const v = $('#brPath').value.trim(); if (!v) return alert('請先選一個資料夾'); $('#dlgBrowse').close(); brPick && brPick(v); };
$('#cmdBar').onsubmit = async e => {
  e.preventDefault();
  const text = $('#cmdInput').value.trim(); if (!text) return;
  const btn = $('#cmdBar button'); btn.disabled = true;
  const r = await api('/api/project/new', { title: text.split('\n')[0].slice(0, 24), brief: text, dir: cmdDir });
  btn.disabled = false;
  if (r.error) return alert(r.error);
  $('#cmdInput').value = ''; setCmdDir(''); selectProject(r.id); setTab('live');
  if (innerWidth <= 760) go('live');
};
$('#dlgNew').addEventListener('close', async () => {
  if ($('#dlgNew').returnValue !== 'ok') return;
  const f = new FormData($('#newForm'));
  const membersPicked = [...document.querySelectorAll('#memberPick input:checked')].map(x => x.value);
  const r = await api('/api/project/new', { title: f.get('title'), brief: f.get('brief'), lead: f.get('lead'), members: membersPicked, dir: f.get('dir') });
  if (r.error) return alert(r.error);
  $('#newForm').reset(); selectProject(r.id); setTab('live');
});
async function renameProject() { const p = cur(); const t = prompt('新的專案名稱', p.title); if (t && t.trim()) papi('/api/project/rename', { title: t.trim() }); }
async function deleteProject() {
  const p = cur(); if (!confirm(`從清單移除「${p.title}」？\n進行中的工作會停止；做好的檔案仍保留在 workspace 資料夾。`)) return;
  await papi('/api/project/delete'); delete PROJ[p.id];
  const next = META.projects.find(x => x.id !== p.id); selectProject(next ? next.id : null);
}
$('#btnPause').onclick = () => papi('/api/project/pause');
$('#btnStop').onclick = () => confirm('停止這個專案所有成員目前的工作？（進度會保留，可再繼續）') && papi('/api/project/stop');
$('#btnResume').onclick = () => papi('/api/project/resume');
$('#bossForm').onsubmit = e => { e.preventDefault(); const v = $('#bossInput').value.trim(); if (!v || !cur()) return; papi('/api/message', { text: v }); $('#bossInput').value = ''; };

// ---------- 設定 ----------
function renderSetAgents() {
  const s = META.settings;
  $('#setAgents').innerHTML = Object.entries(s.agents).map(([id, a]) => `<div class="agentset" style="--c:${a.color}">
    <label><input type="checkbox" data-en="${id}" ${a.enabled ? 'checked' : ''}> <b>${esc(a.name)}</b> <small>${TYPE_TXT[a.type]}</small></label>
    ${a.type === 'openai' ? `<div class="aset"><small>${esc(a.model || '未選模型')}・${a.hasKey ? '金鑰 ✓' : '<span style="color:var(--bad)">未設定金鑰</span>'}</small><button type="button" class="ghost mini" onclick="openKey('${id}')">編輯</button></div>`
      : `<input type="text" data-cmd="${id}" value="${esc(a.cmd)}" title="指令或完整路徑（只能在主機上修改）">`}
    <textarea data-desc="${id}" rows="2" placeholder="擅長什麼？例如：架構規劃、遊戲邏輯">${esc(a.desc || '')}</textarea>
  </div>`).join('');
}
$('#btnSettings').onclick = () => {
  const s = META.settings, f = $('#setForm');
  f.mode.value = s.mode; f.autonomy.value = s.autonomy || 'full'; f.roundGapHours.value = s.roundGapHours ?? 5; f.maxReviewRounds.value = s.maxReviewRounds; f.timeoutMin.value = s.timeoutMin; f.maxTokens.value = s.maxTokens || 8192;
  renderSetAgents();
  fetch('/api/auth').then(r => r.json()).then(a => {
    AUTH = a;
    $('#pwState').textContent = a.envLocked ? '密碼由 .env 的 STUDIO_PASSWORD 指定（要改請改 .env 後重開）' : a.passwordSet ? '已設定。外部連線（手機、Cloudflare 網址）需要輸入密碼。' : '⚠️ 尚未設定：外部裝置目前無法使用工作室。';
    $('#pwBox').hidden = a.envLocked; $('#pwCur').hidden = !a.passwordSet || a.local;
    $('#btnLogout').hidden = a.local;
  });
  $('#dlgSet').showModal();
};
$('#btnAddAgent').onclick = () => openKey(null);
let AUTH = {};
$('#btnSetPw').onclick = async () => {
  const pw = $('#pwNew').value; if (pw.length < 8) return alert('密碼至少 8 個字元');
  const r = await api('/api/password', { password: pw, current: $('#pwCur').value });
  if (r.error) return alert(r.error);
  $('#pwNew').value = ''; $('#pwCur').value = ''; alert('密碼已更新，其他裝置需要重新登入。');
};
$('#btnLogout').onclick = async () => { await api('/api/logout', {}); location.href = '/login.html'; };
$('#dlgSet').addEventListener('close', () => {
  if ($('#dlgSet').returnValue !== 'ok') return;
  const f = $('#setForm'), agents = {};
  for (const id of Object.keys(META.settings.agents)) {
    const en = f.querySelector(`[data-en="${id}"]`), cmd = f.querySelector(`[data-cmd="${id}"]`), desc = f.querySelector(`[data-desc="${id}"]`);
    agents[id] = { enabled: en ? en.checked : true }; if (cmd) agents[id].cmd = cmd.value.trim();
    if (desc && desc.value.trim() !== (META.settings.agents[id].desc || '')) agents[id].desc = desc.value.trim();
  }
  api('/api/settings', { mode: f.mode.value, autonomy: f.autonomy.value, roundGapHours: f.roundGapHours.value, maxReviewRounds: f.maxReviewRounds.value, timeoutMin: f.timeoutMin.value, maxTokens: f.maxTokens.value, agents });
});

// ---------- Tabs ----------
function setTab(t) {
  curTab = t;
  document.querySelectorAll('#centerTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  document.querySelectorAll('.tabbody').forEach(b => b.hidden = b.id !== 'tab-' + t);
  $('#main').classList.toggle('liveview', t === 'live');
  if (t === 'preview') {
    const src = curPid ? `/game/${curPid}/index.html` : 'about:blank';
    $('#preview').src = src + (curPid ? '?' + Date.now() : ''); $('#pvOpen').href = src;
  }
  if (t === 'files') loadFiles();
}
document.querySelectorAll('#centerTabs button').forEach(b => b.onclick = () => setTab(b.dataset.tab));
$('#pvReload').onclick = () => setTab('preview');
async function loadFiles() {
  const fs = cur() ? await fetch('/api/files?pid=' + curPid).then(r => r.json()) : [];
  $('#fileView').textContent = '點左邊檔案查看內容';
  $('#fileList').innerHTML = Array.isArray(fs) && fs.length ? fs.sort((a, b) => a.path.localeCompare(b.path)).map(f => `<li data-p="${esc(f.path)}"><span>${esc(f.path)}</span><small>${(f.size / 1024).toFixed(1)}K</small></li>`).join('') : '<li>尚無檔案</li>';
  document.querySelectorAll('#fileList li[data-p]').forEach(li => li.onclick = async () => {
    document.querySelectorAll('#fileList li').forEach(x => x.classList.remove('on')); li.classList.add('on');
    const r = await fetch(`/api/file?pid=${curPid}&path=${encodeURIComponent(li.dataset.p)}`).then(r => r.json()); $('#fileView').textContent = r.text ?? r.error;
  });
}

// ---------- Mobile nav ----------
function go(pane) {
  document.querySelectorAll('#mobnav button').forEach(b => b.classList.toggle('on', b.dataset.go === pane));
  if (pane === 'live' || pane === 'board') { setTab(pane); pane = 'board'; }
  const narrow = innerWidth <= 760;
  document.querySelectorAll('.col').forEach(c => c.classList.toggle('show', narrow ? c.dataset.pane === pane : (c.dataset.pane === 'chat' && pane === 'chat' && !c.classList.contains('show'))));
}
document.querySelectorAll('#mobnav button').forEach(b => b.onclick = () => go(b.dataset.go));
if (innerWidth <= 760) go('live');
setInterval(() => { const p = cur(); if (p && Object.values(p.agents).some(a => a.status !== 'idle')) renderAgents(); }, 5000);
$('#main').classList.add('liveview');
connect();
