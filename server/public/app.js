'use strict';
// Gyan Smart Class admin dashboard (no framework, no build step).

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = $('#view');

const state = {
  token: localStorage.getItem('ng_token'),
  user: localStorage.getItem('ng_user'),
  boards: [], classes: [], ws: null, route: '', live: new Set(),
};

// ------------------------------------------------------------ api
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { authorization: 'Bearer ' + state.token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && url !== '/api/login') { logout(); throw new Error('Please log in'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
const GET = (u) => api('GET', u);

function download(url) {
  const a = document.createElement('a');
  a.href = url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(state.token);
  a.click();
}

// ------------------------------------------------------------ ui helpers
/** Inline SVG icon from the sprite in index.html. */
const ic = (name, cls = '') => `<svg class="ico ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

/** Friendly empty state: icon, title, hint and an optional action. */
const emptyState = (title, hint = '', icon = 'inbox', action = '') =>
  `<div class="empty">${ic(icon)}<b>${esc(title)}</b>${hint ? `<div class="small">${hint}</div>` : ''}${action}</div>`;
const emptyRow = (cols, title, hint, icon) => `<tr><td colspan="${cols}" style="padding:0">${emptyState(title, hint, icon)}</td></tr>`;

function toast(msg, bad = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : '');
  t.setAttribute('role', bad ? 'alert' : 'status');
  t.innerHTML = ic(bad ? 'alert' : 'check') + '<span></span>';
  t.lastChild.textContent = msg;
  const remove = () => { t.classList.add('out'); setTimeout(() => t.remove(), 200); };
  t.onclick = remove;
  $('#toasts').append(t);
  setTimeout(remove, bad ? 7000 : 3500);
}
const fail = (e) => toast(e.message || String(e), true);

// Modal: Escape / backdrop / ✕ close it, focus goes into it and returns to the opener afterwards.
let modalOnClose = null, modalOpener = null;
function closeModal() {
  if ($('#modal').classList.contains('hidden')) return;
  $('#modal').classList.add('hidden');
  const cb = modalOnClose; modalOnClose = null;
  cb?.();
  modalOpener?.focus?.();
}
function modal(html, onMount, onClose) {
  modalOnClose?.(); // a dialog replaced by another counts as closed
  modalOnClose = onClose || null;
  if ($('#modal').classList.contains('hidden')) modalOpener = document.activeElement;
  const card = $('#modalCard');
  card.innerHTML = `<button class="btn icon ghost modal-x" data-close aria-label="Close">${ic('x', 'sm')}</button>` + html;
  const h = $('h2', card); if (h) h.id = 'modalTitle';
  $('#modal').classList.remove('hidden');
  $$('[data-close]', card).forEach((b) => (b.onclick = closeModal));
  onMount?.(card, closeModal);
  // Show a spinner and block double clicks while a dialog's action runs.
  $$('.modal-actions .btn.primary, .modal-actions .btn.solid', card).forEach((b) => {
    const run = b.onclick;
    if (run) b.onclick = async (e) => {
      if (b.getAttribute('aria-busy') === 'true') return;
      b.setAttribute('aria-busy', 'true');
      try { await run.call(b, e); } finally { b.removeAttribute('aria-busy'); }
    };
  });
  // Enter in a single-line field triggers the main action.
  $$('input:not([type=checkbox])', card).forEach((i) => i.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('.modal-actions .btn.primary, .modal-actions .btn.solid', card)?.click(); }
  }));
  (card.querySelector('input:not([type=checkbox]), textarea, select') || $('.modal-actions .btn:last-child', card) || card).focus();
  return closeModal;
}
$('#modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) { e.preventDefault(); closeModal(); }
  if (e.key === 'Tab' && !$('#modal').classList.contains('hidden')) { // keep focus inside the dialog
    const f = $$('button:not([disabled]), input:not([disabled]), select, textarea, a[href]', $('#modalCard'));
    if (!f.length) return;
    if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
    else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
  }
});
// Rows and cards marked data-href act as links (mouse and keyboard).
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-href]');
  if (el && !e.target.closest('a, button, input, select, label')) location.hash = el.dataset.href;
});
document.addEventListener('keydown', (e) => {
  const el = e.target.closest?.('[data-href]');
  if (el && e.target === el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); location.hash = el.dataset.href; }
});
const href = (h) => `data-href="${esc(h)}" tabindex="0"`;

/** Disable a button and show a spinner while an async action runs. */
async function busy(btn, fn) {
  if (btn.getAttribute('aria-busy') === 'true') return;
  btn.setAttribute('aria-busy', 'true');
  try { await fn(); } finally { btn.removeAttribute('aria-busy'); }
}

function confirmBox(title, text, okLabel = 'Confirm', danger = false) {
  return new Promise((resolve) => {
    let ok = false;
    modal(`<h2>${esc(title)}</h2><p>${text}</p><div class="modal-actions"><button class="btn" data-close>Cancel</button>
      <button class="btn ${danger ? 'danger solid' : 'primary'}" id="ok">${esc(okLabel)}</button></div>`, (el) => {
      $('#ok', el).onclick = () => { ok = true; closeModal(); };
    }, () => resolve(ok));
  });
}

const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const fmtClock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' d ago';
}
function dur(ms) {
  ms = Math.max(0, ms || 0);
  const m = Math.round(ms / 60000);
  if (m < 1) return '<1 min';
  if (m < 60) return m + ' min';
  return Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' m';
}
const size = (b) => (b > 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

const EVENT_LABEL = {
  blocked_site: 'Blocked website', file_open: 'File opened', file_create: 'File created', file_modify: 'File changed',
  file_delete: 'File deleted', file_move: 'File moved', content_opened: 'Class content opened', screen_on: 'Screen on',
  screen_off: 'Screen off', boot: 'Board started', shutdown: 'Board shut down', app_installed: 'App installed',
  app_removed: 'App removed', app_updated: 'App updated', usb_mounted: 'USB drive inserted', usb_removed: 'USB drive removed',
  filter_on: 'Web filter on', filter_off: 'Web filter OFF', filter_lockdown: 'Board has no internet (VPN setting)', filter_bypass_vpn: 'Other VPN detected', agent_started: 'Agent started',
  agent_tamper: 'Tamper attempt', setup_opened: 'Setup opened with PIN', content_ready: 'Content downloaded', teacher_upload: 'Teacher uploaded from phone', command: 'Command run',
  agent_updated: 'Board app updated', agent_update_failed: 'Board app update failed',
};
const ALERT = new Set(['blocked_site', 'filter_off', 'filter_lockdown', 'filter_bypass_vpn', 'agent_tamper', 'usb_mounted', 'app_installed']);
const evChip = (t) => `<span class="chip ${t === 'filter_off' || t === 'filter_lockdown' || t === 'agent_tamper' || t === 'filter_bypass_vpn' ? 'bad' : ALERT.has(t) ? 'warn' : ''}">${esc(EVENT_LABEL[t] || t)}</span>`;

const PALETTE = ['#0f766e', '#2563eb', '#d97706', '#9333ea', '#dc2626', '#0891b2', '#65a30d', '#db2777', '#4f46e5', '#ea580c'];
const colorFor = (() => { const m = new Map(); return (k) => { if (!m.has(k)) m.set(k, PALETTE[m.size % PALETTE.length]); return m.get(k); }; })();

function bars(rows, { label, value, fmt = dur, sub } = {}) {
  if (!rows.length) return emptyState('No data yet', 'Usage appears once boards are in use.', 'chart');
  const max = Math.max(...rows.map(value), 1);
  return `<div class="bars">${rows.map((r) => `<div class="bar-row"><div class="name" title="${esc(sub ? sub(r) : '')}">${esc(label(r))}</div>
    <div class="bar"><span style="width:${(value(r) / max) * 100}%"></span></div><div class="v">${fmt(value(r))}</div></div>`).join('')}</div>`;
}

function dayRange(key) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  const start = d.getTime();
  if (key === 'today') return { from: start, to: Date.now(), single: true };
  if (key === 'yesterday') return { from: start - 86400000, to: start, single: true };
  if (key === '7d') return { from: start - 6 * 86400000, to: Date.now() };
  return { from: start - 29 * 86400000, to: Date.now() };
}
const rangeSeg = (cur) => `<div class="seg" id="range">${[['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', '7 days'], ['30d', '30 days']]
  .map(([k, l]) => `<button data-k="${k}" class="${k === cur ? 'on' : ''}">${l}</button>`).join('')}</div>`;

async function loadBase() {
  [state.boards, state.classes, state.groups] = await Promise.all([GET('/api/boards'), GET('/api/classes'), GET('/api/groups')]);
}
/** Sections bucketed by group, in the server's order (grouped first, then sections without a group). */
function sectionsByGroup() {
  const out = [];
  for (const c of state.classes) {
    const key = c.groupId || 0;
    let g = out.find((x) => x.id === key);
    if (!g) out.push(g = { id: key, name: c.groupName || '', sections: [] });
    g.sections.push(c);
  }
  for (const g of state.groups || []) if (!out.some((x) => x.id === g.id)) out.push({ id: g.id, name: g.name, sections: [] });
  return out.sort((a, b) => (!a.id - !b.id) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}
const classOptions = (sel, empty = '— No class —') => `<option value="">${esc(empty)}</option>` +
  sectionsByGroup().filter((g) => g.sections.length).map((g) => `<optgroup label="${esc(g.id ? g.name : 'Other sections')}">${g.sections.map((c) =>
    `<option value="${c.id}" ${String(sel) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('');
const groupOptions = (sel, empty = '— No group —') => `<option value="">${esc(empty)}</option>` +
  (state.groups || []).map((g) => `<option value="${g.id}" ${String(sel) === String(g.id) ? 'selected' : ''}>${esc(g.name)}</option>`).join('');

function targetPicker(pre = {}) {
  return `<div class="pick" id="targets" role="group" aria-label="Targets">
    <label class="check"><input type="checkbox" data-scope="all" ${pre.all ? 'checked' : ''}> <b>All boards</b> <span class="muted small">(${state.boards.length})</span></label>
    ${state.classes.length || state.groups?.length ? '<div class="group">Classes</div>' : ''}
    ${sectionsByGroup().map((g) => {
      const sec = (c) => `<label class="check ${g.id ? 'sub' : ''}"><input type="checkbox" data-scope="class" data-id="${c.id}" data-group="${g.id || ''}" ${pre.classId == c.id ? 'checked' : ''}> ${esc(c.name)} <span class="muted small">${c.boards} board${c.boards === 1 ? '' : 's'}</span></label>`;
      if (!g.id) return g.sections.map(sec).join('');
      const n = g.sections.reduce((a, c) => a + c.boards, 0);
      return `<label class="check"><input type="checkbox" data-scope="group" data-id="${g.id}" ${pre.groupId == g.id ? 'checked' : ''}> <b>${esc(g.name)}</b> <span class="muted small">all ${g.sections.length} section${g.sections.length === 1 ? '' : 's'} · ${n} board${n === 1 ? '' : 's'}</span></label>${g.sections.map(sec).join('')}`;
    }).join('')}
    ${state.boards.length ? '<div class="group">Single boards</div>' : ''}
    ${state.boards.map((b) => `<label class="check"><input type="checkbox" data-scope="board" data-id="${b.uid}" ${pre.uid === b.uid ? 'checked' : ''}> <span class="dot ${b.online ? 'on' : ''}"></span>${esc(b.boardId)} <span class="muted small">${esc(b.className || '')} ${esc(b.location || '')}</span></label>`).join('')}
  </div><div class="pick-count" id="pickCount" aria-live="polite"></div>`;
}
// Ticks shown only because a group / class / "All boards" above covers them are disabled and not sent.
const readTargets = (el) => $$('#targets input:checked:not(:disabled)', el).map((i) => ({ scope: i.dataset.scope, id: i.dataset.id }));
/** Live "N boards selected" under a target picker, and a guard against sending to nobody. */
function pickedUids(el) {
  const sel = $$('#targets input:checked:not(:disabled)', el);
  const uids = new Set();
  if (sel.some((i) => i.dataset.scope === 'all')) state.boards.forEach((b) => uids.add(b.uid));
  for (const i of sel) {
    if (i.dataset.scope === 'board') uids.add(i.dataset.id);
    if (i.dataset.scope === 'class') state.boards.filter((b) => String(b.classId) === i.dataset.id).forEach((b) => uids.add(b.uid));
    if (i.dataset.scope === 'group') state.boards.filter((b) => String(b.groupId) === i.dataset.id).forEach((b) => uids.add(b.uid));
  }
  return uids;
}
function bindPicker(el, onChange) {
  const box = (scope, id) => $(`#targets input[data-scope="${scope}"][data-id="${id}"]`, el);
  // Show what a tick covers: ticking a group ticks (and locks) its sections and their boards; "All boards" ticks everything.
  // The person's own choice is remembered and comes back when the covering tick is removed.
  const cover = (i, covered) => {
    if (covered && !i.disabled) { i.dataset.own = i.checked ? '1' : ''; i.checked = true; i.disabled = true; }
    else if (!covered && i.disabled) { i.checked = i.dataset.own === '1'; i.removeAttribute('data-own'); i.disabled = false; }
    i.closest('label')?.classList.toggle('implied', covered);
  };
  const update = () => {
    const all = !!$('#targets input[data-scope=all]', el)?.checked;
    $$('#targets input[data-scope=group]', el).forEach((g) => cover(g, all));
    $$('#targets input[data-scope=class]', el).forEach((c) => cover(c, all || !!(c.dataset.group && box('group', c.dataset.group)?.checked)));
    $$('#targets input[data-scope=board]', el).forEach((i) => {
      const b = state.boards.find((x) => x.uid === i.dataset.id);
      cover(i, all || !!(b?.classId && box('class', b.classId)?.checked) || !!(b?.groupId && box('group', b.groupId)?.checked));
    });
    const sel = $$('#targets input:checked:not(:disabled)', el);
    const uids = pickedUids(el);
    $('#pickCount', el).textContent = sel.length ? `${uids.size} board${uids.size === 1 ? '' : 's'} selected` : 'Nothing selected yet';
    onChange?.(uids);
  };
  $$('#targets input', el).forEach((i) => (i.onchange = update));
  update();
}
function needTargets(el) {
  const t = readTargets(el);
  if (!t.length) { toast('Choose at least one class or board', true); return null; }
  return t;
}

// ------------------------------------------------------------ live updates
function connectLive() {
  if (state.ws) try { state.ws.close(); } catch {}
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/admin?token=${encodeURIComponent(state.token)}`);
  state.ws = ws;
  ws.onopen = () => { $('#live').className = 'live on'; $('#live').textContent = 'Live updates on'; };
  ws.onclose = () => {
    $('#live').className = 'live off'; $('#live').textContent = 'reconnecting…';
    if (state.token && state.ws === ws) setTimeout(connectLive, 3000);
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'board') {
      const b = state.boards.find((x) => x.uid === m.uid);
      if (b) { b.online = m.online; b.lastSeen = m.lastSeen; if (m.status) b.status = m.status; }
      liveRefresh(m.uid);
    } else if (m.t === 'alerts') {
      for (const a of m.alerts.slice(-3)) {
        if (a.type === 'blocked_site') continue; // too noisy for toasts; shown on overview
        toast(`${m.boardId}: ${EVENT_LABEL[a.type] || a.type}${a.detail ? ' — ' + a.detail : ''}`, a.type !== 'usb_mounted' && a.type !== 'app_installed');
      }
      liveRefresh(m.uid, true);
    } else if (m.t === 'boards_changed') {
      loadBase().then(() => liveRefresh(null, true));
    } else if (m.t === 'delivery') {
      if (state.route === 'content' || state.route.startsWith('board/')) liveRefresh(m.uid, true);
    } else if (m.t === 'teachers_changed') {
      updateTeacherBadge();
      if (state.route === 'teachers') liveRefresh(null, true);
    } else if (m.t === 'updates_changed') {
      updateAppBadge();
      if (state.route === 'app' || (m.uid && state.route.startsWith('board/' + m.uid))) liveRefresh(m.uid, true);
    } else if (m.t === 'command') {
      const b = state.boards.find((x) => x.uid === m.uid);
      toast(`${b?.boardId || 'Board'}: command ${m.ok ? 'done' : 'failed'}${m.message ? ' — ' + m.message : ''}`, !m.ok);
    }
  };
}

let refreshTimer = null;
function liveRefresh(uid, heavy = false) {
  // Debounced so a burst of updates causes one redraw.
  const r = state.route;
  const relevant = r === 'overview' || r === 'boards' || (uid && r === 'board/' + uid) || (heavy && (r === 'content' || r === 'activity' || r === 'teachers' || r === 'app'));
  if (!relevant) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(function tick() {
    // Never redraw under the handler's hands: wait while a dialog is open or they are typing/picking.
    if (isBusy()) { refreshTimer = setTimeout(tick, 2000); return; }
    render(true);
  }, heavy ? 800 : 300);
}
function isBusy() {
  if (!$('#modal').classList.contains('hidden')) return true;
  const a = document.activeElement;
  if (a && view.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
  return $$('textarea, input:not([type=checkbox])', view).some((x) => x.value && x.id !== 'q');
}

// ------------------------------------------------------------ router
const pages = {};
let renderSeq = 0;
async function render(soft = false) {
  const hash = location.hash.replace(/^#\/?/, '') || 'overview';
  state.route = hash;
  const [name, ...rest] = hash.split('/');
  $$('#nav a').forEach((a) => {
    const on = a.dataset.r === name || (name === 'board' && a.dataset.r === 'boards') || (name === 'subjects' && a.dataset.r === 'classes');
    a.classList.toggle('active', on);
    if (on) { a.setAttribute('aria-current', 'page'); document.title = a.textContent.trim() + ' · Gyan Smart Class'; } else a.removeAttribute('aria-current');
  });
  const page = pages[name] || pages.overview;
  const seq = ++renderSeq;
  const scroll = window.scrollY;
  if (!soft) {
    view.innerHTML = '<div class="skel" aria-busy="true" aria-label="Loading"><div style="height:48px;width:40%"></div><div style="height:110px"></div><div style="height:320px"></div></div>';
    view.style.animation = 'none'; void view.offsetWidth; view.style.animation = '';
  }
  try {
    await page(rest, seq);
    if (soft) window.scrollTo(0, scroll);
    else if (seq === renderSeq) { window.scrollTo(0, 0); if (document.activeElement === document.body || document.activeElement?.closest('#nav')) view.focus({ preventScroll: true }); }
  } catch (e) {
    if (seq === renderSeq) view.innerHTML = `<div class="banner bad">${ic('alert')}<span>${esc(e.message)}</span> <button class="btn sm" onclick="render()">Try again</button></div>`;
  }
}
window.addEventListener('hashchange', () => render());
const stale = (seq) => seq !== renderSeq;

// ------------------------------------------------------------ pages: overview
pages.overview = async (_, seq) => {
  const [o] = await Promise.all([GET('/api/overview'), loadBase()]);
  if (stale(seq)) return;
  const pending = o.delivery.filter((d) => d.state !== 'ready').reduce((a, d) => a + d.n, 0);
  const failed = o.delivery.find((d) => d.state === 'failed')?.n || 0;
  const lockdown = state.boards.filter((b) => b.online && b.status?.lockdown);
  const filtering = state.boards.filter((b) => b.online && b.status?.filterActive).length;
  const hour = new Date().getHours();
  view.innerHTML = `
    <div class="head"><div><h1>Good ${hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'}${state.user ? ', ' + esc(state.user.split('@')[0]) : ''}</h1>
      <p class="muted">${new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })} · ${o.online} of ${o.total} boards online</p></div>
      <div class="row"><button class="btn" id="ovMsg">${ic('message')}Message boards</button><a class="btn primary" href="#/content">${ic('upload')}Send content</a></div></div>
    ${o.filterOff.length ? `<div class="banner bad" role="alert">${ic('shield')}<span><b>Web filter is OFF</b> on ${o.filterOff.map((b) => `<a href="#/board/${b.uid}">${esc(b.boardId)}</a>`).join(', ')}. Websites are not being blocked there.</span></div>` : ''}
    ${lockdown.length ? `<div class="banner bad" role="alert">${ic('alert')}<span><b>No internet</b> on ${lockdown.map((b) => `<a href="#/board/${b.uid}">${esc(b.boardId)}</a>`).join(', ')}: turn off “Block connections without VPN” in the board's VPN settings.</span></div>` : ''}
    <div class="grid g4">
      <a class="card stat" href="#/boards"><div class="si">${ic('board')}</div><div><div class="n">${o.online}<small> / ${o.total}</small></div><div class="l">Boards online</div></div></a>
      <a class="card stat ${o.filterOff.length ? 'bad' : ''}" href="#/filter"><div class="si">${ic('shield')}</div><div><div class="n">${filtering}<small> / ${o.online}</small></div><div class="l">Online boards filtering websites</div></div></a>
      <a class="card stat warn" href="#/activity"><div class="si">${ic('ban')}</div><div><div class="n">${o.blockedToday}</div><div class="l">Blocked website attempts today</div></div></a>
      <a class="card stat ${failed ? 'bad' : 'info'}" href="#/content"><div class="si">${ic('download')}</div><div><div class="n">${pending}</div><div class="l">${failed ? `<span style="color:var(--bad)">${failed} failed</span> · ` : ''}Content deliveries in progress</div></div></a>
    </div>
    ${o.app.latest && (o.app.outdated || o.app.noUpdater) ? `<a class="banner warn mt" href="#/app" style="text-decoration:none;color:inherit">${ic('package')}<span><b>${o.app.outdated + o.app.noUpdater} board${o.app.outdated + o.app.noUpdater === 1 ? '' : 's'}</b> on an older version of the board app. Latest: ${esc(o.app.latest.versionName)} (build ${o.app.latest.versionCode}).</span><span class="btn sm">Update boards</span></a>` : ''}
    <div class="grid g3 mt">
      <div class="card"><div class="row between" style="margin-bottom:12px"><h2 style="margin:0">Top apps today</h2><a class="small" href="#/reports">All reports</a></div>
        ${bars(o.topApps, { label: (r) => r.label || r.package, value: (r) => r.ms, sub: (r) => `${r.package} · ${r.boards} boards` })}</div>
      <div class="card flush"><div class="card-head"><h2>Recent alerts</h2><a class="small" href="#/activity">View all</a></div>
        ${o.alerts.length ? `<div class="scroll" style="max-height:360px"><table>${o.alerts.map((a) => `<tr class="click" ${href('#/board/' + a.uid + '/activity')}><td>${evChip(a.type)}<div class="small" style="margin-top:4px;word-break:break-all">${esc(a.detail || a.package || '')}</div></td>
          <td class="small" style="text-align:right;white-space:nowrap"><b>${esc(a.boardId)}</b><div class="muted">${ago(a.ts)}</div></td></tr>`).join('')}</table></div>` : emptyState('All clear', 'No alerts from any board.', 'check')}
      </div>
    </div>
    <h2 class="section-title">Boards right now <span class="muted">${o.online} online</span></h2>
    ${o.brands?.length ? `<div class="chips" style="margin:-4px 0 14px">${o.brands.map((x) => `<a class="chip ${x.brand ? '' : 'warn'}" href="#/boards" data-brand="${esc(x.brand || '-')}">${esc(x.brand || 'Brand not set')} · ${x.n}</a>`).join('')}</div>` : ''}
    ${boardTiles(state.boards)}`;
  $('#ovMsg').onclick = () => sendMessage({ all: true });
  $$('[data-brand]').forEach((a) => (a.onclick = () => { state.boardFilter = { q: '', cls: '', ver: '', brand: a.dataset.brand }; }));
};

function boardTiles(list) {
  if (!list.length) return `<div class="card">${emptyState('No boards yet', 'On each board, install the app from the board app link and type the handler PIN.', 'board', '<a class="btn primary" href="#/settings">How to set up a board</a>')}</div>`;
  const sorted = [...list].sort((a, b) => (b.online - a.online) || a.boardId.localeCompare(b.boardId, undefined, { numeric: true }));
  return `<div class="tiles">${sorted.map((b) => {
    const st = b.status || {};
    const off = b.online && st.screenOn === false;
    const app = b.online ? (off ? 'Screen off' : st.currentLabel || st.currentApp || 'Idle') : 'Offline · seen ' + ago(b.lastSeen);
    const bad = b.online && (st.filterActive === false || st.lockdown);
    return `<a class="tile ${b.online ? '' : 'off'} ${bad ? 'alert' : ''}" href="#/board/${b.uid}" aria-label="${esc(b.boardId)}, ${esc(app)}">
      <div class="row between"><span class="id"><span class="dot ${b.online ? 'on' : ''}"></span>${esc(b.boardId)}</span>
      ${b.online && st.filterActive === false ? '<span class="chip bad">Filter off</span>' : st.lockdown && b.online ? '<span class="chip bad">No internet</span>' : ''}</div>
      <div class="small muted">${esc(b.className || 'No class')}${b.location ? ' · ' + esc(b.location) : ''}</div>
      <div class="app">${b.online ? ic(off ? 'moon' : 'play', 'sm') : ic('power', 'sm')}<span>${esc(app)}</span></div></a>`;
  }).join('')}</div>`;
}

// ------------------------------------------------------------ pages: boards
pages.boards = async (_, seq) => {
  await loadBase();
  if (stale(seq)) return;
  const f = state.boardFilter || { q: '', cls: '', ver: '', brand: '' };
  const brands = [...new Set(state.boards.map((b) => b.brand).filter(Boolean))].sort();
  const app = await GET('/api/releases/summary').catch(() => ({ latest: null }));
  if (stale(seq)) return;
  const latest = app.latest?.versionCode;
  const old = (b) => latest && !(b.agentBuild >= latest);
  const inCls = (b) => !f.cls || (f.cls === 'none' ? !b.classId : f.cls.startsWith('g') ? String(b.groupId) === f.cls.slice(1) : String(b.classId) === f.cls);
  const inBrand = (b) => !f.brand || (f.brand === '-' ? !b.brand : b.brand === f.brand);
  const list = state.boards.filter((b) => inCls(b) && inBrand(b) && (!f.ver || old(b)) &&
    (!f.q || `${b.boardId} ${b.location} ${b.model} ${b.manufacturer} ${b.brand}`.toLowerCase().includes(f.q.toLowerCase())));
  view.innerHTML = `
    <div class="head"><div><h1>Boards</h1><p class="muted">${state.boards.length} enrolled · ${state.boards.filter((b) => b.online).length} online</p></div>
      <div class="row"><span class="search">${ic('search', 'sm')}<input id="q" type="search" aria-label="Search boards" placeholder="Search ID, room, model" value="${esc(f.q)}"></span>
      <select id="cls" aria-label="Filter by class"><option value="">All classes</option><option value="none" ${f.cls === 'none' ? 'selected' : ''}>No class</option>
        ${state.groups?.length ? `<optgroup label="Groups">${state.groups.map((g) => `<option value="g${g.id}" ${f.cls === 'g' + g.id ? 'selected' : ''}>${esc(g.name)} (all)</option>`).join('')}</optgroup>` : ''}
        ${sectionsByGroup().filter((g) => g.sections.length).map((g) => `<optgroup label="${esc(g.id ? g.name : 'Other sections')}">${g.sections.map((c) => `<option value="${c.id}" ${f.cls == c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('')}</select>
      <select id="brand" aria-label="Filter by brand"><option value="">All brands</option>${brands.map((x) => `<option ${f.brand === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}<option value="-" ${f.brand === '-' ? 'selected' : ''}>Brand not set</option></select>
      ${latest ? `<select id="ver" aria-label="Filter by app version"><option value="">Any app version</option><option value="old" ${f.ver ? 'selected' : ''}>Older app version</option></select>` : ''}</div></div>
    <div class="card flush table-wrap"><table>
      <tr><th>Board ID</th><th>Class</th><th>Location</th><th>Now</th><th>Health</th><th>Brand</th><th>Board app</th><th>Last seen</th></tr>
      ${list.map((b) => {
        const st = b.status || {};
        return `<tr class="click" ${href('#/board/' + b.uid)}>
          <td style="white-space:nowrap"><span class="dot ${b.online ? 'on' : ''}" title="${b.online ? 'Online' : 'Offline'}"></span><a href="#/board/${b.uid}"><b>${esc(b.boardId)}</b></a></td><td>${esc(b.className || '—')}${b.groupName ? `<div class="muted small">${esc(b.groupName)}</div>` : ''}</td><td>${esc(b.location || '—')}</td>
          <td class="small">${b.online ? esc(st.screenOn === false ? 'Screen off' : st.currentLabel || st.currentApp || '—') : '<span class="muted">offline</span>'}</td>
          <td>${healthChips(b, true)}</td>
          <td class="small">${b.brand ? `<b>${esc(b.brand)}</b>` : '<span class="chip warn">Not set</span>'}<div class="muted">${esc(b.model || '')} · Android ${esc(b.androidVersion || '?')}</div></td>
          <td class="small" style="white-space:nowrap">${esc(b.agentVersion || '?')}${b.agentBuild ? `<div class="muted">build ${b.agentBuild}</div>` : ''}${old(b) ? `<div>${updateChip(b.update, true)}</div>` : ''}</td>
          <td class="small">${b.online ? 'now' : ago(b.lastSeen)}</td></tr>`;
      }).join('') || (state.boards.length ? emptyRow(8, 'No boards match', 'Try a different search, class or version.', 'search')
        : emptyRow(8, 'No boards yet', 'Set up a board and it appears here within seconds. See <a href="#/settings">Settings → Set up a new board</a>.', 'board'))}
    </table></div>`;
  $('#q').oninput = (e) => { state.boardFilter = { ...f, q: e.target.value }; clearTimeout(state.qt); state.qt = setTimeout(() => { render(true).then(() => { const q = $('#q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }); }, 250); };
  $('#cls').onchange = (e) => { state.boardFilter = { ...f, cls: e.target.value }; render(true); };
  $('#brand').onchange = (e) => { state.boardFilter = { ...f, brand: e.target.value }; render(true); };
  if ($('#ver')) $('#ver').onchange = (e) => { state.boardFilter = { ...f, ver: e.target.value }; render(true); };
};

function healthChips(b, compact = false) {
  const st = b.status || {};
  const p = st.perms || {};
  const items = [];
  if (b.deviceOwner) items.push(['ok', 'Device Owner']);
  if (!b.status || !b.status.at) return compact ? '<span class="muted small">—</span>' : '<span class="muted">No status reported yet</span>';
  items.push(st.filterActive ? ['ok', 'Filter on'] : ['bad', 'Filter off']);
  if (!compact || st.alwaysOn === false) items.push(st.alwaysOn ? ['ok', 'Always-on'] : ['warn', 'Not always-on']);
  if (st.lockdown) items.push(['bad', '"Block without VPN" on: no internet']);
  if (p.usage === false) items.push(['bad', 'No usage access']);
  else if (!compact) items.push(['ok', 'Usage access']);
  if (p.files === false) items.push(['warn', 'No file access']);
  else if (!compact) items.push(['ok', 'File access']);
  if (p.overlay === false) items.push(['warn', 'No "open now"']);
  if (p.battery === false && !compact) items.push(['warn', 'Battery optimised']);
  if (p.installs === false && !compact) items.push(['warn', 'Updates need a tap']);
  if (st.otherVpn) items.push(['bad', 'Other VPN active']);
  return `<div class="chips">${items.map(([c, t]) => `<span class="chip ${c}">${esc(t)}</span>`).join('')}</div>`;
}

// ------------------------------------------------------------ pages: one board
pages.board = async ([uid, tab], seq) => {
  state.boardTab = tab || state.boardTab || 'usage';
  const [b] = await Promise.all([GET('/api/boards/' + uid), state.classes.length ? null : loadBase()]);
  if (stale(seq)) return;
  const st = b.status || {};
  const tabName = tab || 'usage';
  view.innerHTML = `
    <div class="head"><div>
      <nav class="crumb" aria-label="Breadcrumb"><a href="#/boards">Boards</a>${ic('chevron', 'sm')}<span class="muted">${esc(b.boardId)}</span></nav>
      <h1 style="display:flex;align-items:center;gap:10px"><span class="dot ${b.online ? 'on' : ''}" style="margin:0"></span>${esc(b.boardId)}
        <span class="chip ${b.online ? 'ok' : ''}">${b.online ? 'Online' : 'Offline'}</span></h1>
      <p class="muted">${esc(b.className ? (b.groupName ? b.groupName + ' · ' : '') + b.className : 'No class')} · ${esc(b.location || 'no location')} · ${b.brand ? '<b>' + esc(b.brand) + '</b>' : 'brand not set'} ${esc(b.model || '')} · Android ${esc(b.androidVersion || '?')} · agent ${esc(b.agentVersion || '?')}</p>
    </div>
    <div class="row">
      <button class="btn" id="edit">${ic('edit', 'sm')}Edit</button>
      <button class="btn" id="msg">${ic('message', 'sm')}Message</button>
      <button class="btn primary" id="openNow">${ic('open', 'sm')}Open file now</button>
      <button class="btn" id="more" aria-label="More actions">${ic('more', 'sm')}More</button>
    </div></div>
    <div class="grid g2">
      <div class="card"><h3>Right now</h3>
        <div style="font-size:19px;font-weight:600;display:flex;gap:8px;align-items:center">${b.online ? (st.screenOn === false ? ic('moon') + 'Screen off' : ic('play') + esc(st.currentLabel || st.currentApp || 'Idle')) : ic('power') + 'Offline'}</div>
        <div class="muted small">${b.online ? (st.currentApp ? esc(st.currentApp) + ' · ' : '') + 'updated ' + ago(st.at) : 'last seen ' + fmtTime(b.lastSeen)}</div>
        ${st.storageFree ? `<div class="small mt muted">Storage free: ${size(st.storageFree)} of ${size(st.storageTotal)} · IP ${esc(st.ip || '?')}</div>` : ''}
      </div>
      <div class="card"><h3>Health</h3>${healthChips(b)}<div class="small muted" style="margin-top:8px">Enforcing ${b.policy.block} blocked domains, ${b.policy.allow} exceptions</div>
        <div class="small" style="margin-top:8px">Board app ${esc(b.agentVersion || '?')}${b.agentBuild ? ` (build ${b.agentBuild})` : ''}
          ${b.update && b.update.state !== 'done' ? ` · update to ${esc(b.update.versionName)}: ${updateChip(b.update, true)}${b.update.error ? `<div class="muted">${esc(b.update.error)}</div>` : ''}` : ''}</div></div>
    </div>
    <div class="tabs" id="tabs" role="tablist">${[['usage', 'App usage', 'chart'], ['activity', 'Activity & files', 'activity'], ['filter', 'Web filter', 'shield'], ['content', 'Content', 'folder'], ['commands', 'Commands', 'send']]
      .map(([k, l, i]) => `<button role="tab" aria-selected="${k === tabName}" data-t="${k}" class="${k === tabName ? 'on' : ''}">${ic(i, 'sm')}${l}</button>`).join('')}</div>
    <div id="tab" role="tabpanel"></div>`;
  $$('#tabs button').forEach((btn) => (btn.onclick = () => { location.hash = `#/board/${uid}/${btn.dataset.t}`; }));
  $('#edit').onclick = () => editBoard(b);
  $('#msg').onclick = () => sendMessage({ uid: b.uid });
  $('#openNow').onclick = () => openNow({ uid: b.uid });
  $('#more').onclick = () => moreActions(b);
  await boardTabs[tabName](b, $('#tab'), seq);
};

const boardTabs = {
  async usage(b, el, seq) {
    const key = state.usageRange || 'today';
    const r = dayRange(key);
    const u = await GET(`/api/boards/${b.uid}/usage?from=${r.from}&to=${r.to}`);
    if (stale(seq)) return;
    const total = u.apps.reduce((a, x) => a + x.ms, 0);
    el.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:12px">${rangeSeg(key)}
      <div class="row"><span class="muted">Total screen use: <b>${dur(total)}</b></span><button class="btn sm" id="csv">${ic('download','sm')}Export CSV</button></div></div>
      ${r.single ? `<div class="card" style="margin-bottom:16px"><h3>Timeline</h3>${timeline(u.sessions, r.from, r.from + 86400000)}</div>` : ''}
      <div class="grid g2">
        <div class="card"><h2>Time per app</h2>${bars(u.apps, { label: (x) => x.label || x.package, value: (x) => x.ms, sub: (x) => `${x.package} · ${x.sessions} sessions` })}</div>
        <div class="card flush table-wrap" style="max-height:520px;overflow:auto"><h2>Sessions</h2><table><tr><th>App</th><th>From</th><th>To</th><th>Duration</th></tr>
          ${u.sessions.map((s) => `<tr><td>${esc(s.label || s.package)}<div class="muted small">${esc(s.package)}</div></td><td class="small">${r.single ? fmtClock(s.start) : fmtTime(s.start)}</td>
          <td class="small">${fmtClock(s.end)}</td><td class="small">${dur(s.end - s.start)}</td></tr>`).join('') || emptyRow(4, 'No app use in this period', '', 'clock')}</table></div>
      </div>`;
    $$('#range button', el).forEach((btn) => (btn.onclick = () => { state.usageRange = btn.dataset.k; render(true); }));
    $('#csv', el).onclick = () => download(`/api/export/usage.csv?uid=${b.uid}&from=${r.from}&to=${r.to}`);
  },

  async activity(b, el, seq) {
    const key = state.usageRange || 'today';
    const r = dayRange(key);
    const type = state.evType || '';
    const ev = await GET(`/api/boards/${b.uid}/events?from=${r.from}&to=${r.to}&limit=1000${type ? '&type=' + type : ''}`);
    if (stale(seq)) return;
    const groups = { '': 'All events', 'file_open,file_create,file_modify,file_delete,file_move,content_opened,usb_mounted,usb_removed': 'Files & USB',
      blocked_site: 'Blocked websites', 'app_installed,app_removed,app_updated': 'Apps installed/removed',
      'screen_on,screen_off,boot,shutdown': 'Power & screen', 'filter_on,filter_off,filter_lockdown,filter_bypass_vpn,agent_tamper,agent_started,setup_opened': 'Security' };
    el.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:12px">${rangeSeg(key)}
      <div class="row"><select id="evType">${Object.entries(groups).map(([k, l]) => `<option value="${k}" ${k === type ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <button class="btn sm" id="csv">${ic('download','sm')}Export CSV</button></div></div>
      <div class="card flush table-wrap"><table><tr><th>Time</th><th>Event</th><th>Detail</th><th>App</th></tr>
      ${ev.map((e) => `<tr><td class="small" style="white-space:nowrap">${fmtTime(e.ts)}</td><td>${evChip(e.type)}</td><td class="small mono" style="word-break:break-all">${esc(e.detail || '')}</td><td class="small">${esc(e.package || '')}</td></tr>`).join('') ||
        emptyRow(4, 'No events in this period', 'Try a longer period or another event type.', 'activity')}</table></div>
      <p class="muted small">File events are best-effort on some Android 11+ boards; files opened from Gyan Smart Class are always recorded.</p>`;
    $$('#range button', el).forEach((btn) => (btn.onclick = () => { state.usageRange = btn.dataset.k; render(true); }));
    $('#evType', el).onchange = (e) => { state.evType = e.target.value; render(true); };
    $('#csv', el).onclick = () => download(`/api/export/events.csv?uid=${b.uid}&from=${r.from}&to=${r.to}${type ? '&type=' + type : ''}`);
  },

  async filter(b, el, seq) {
    const [own, eff, blocked] = await Promise.all([
      GET(`/api/rules?scope=board&scopeId=${b.uid}`), GET(`/api/boards/${b.uid}/policy`),
      GET(`/api/boards/${b.uid}/events?type=blocked_site&limit=100`)]);
    if (stale(seq)) return;
    el.innerHTML = `<div class="grid g2">
      <div class="card"><h2>Rules for this board only</h2>
        <p class="muted small">These add to the rules of ${esc(b.className ? 'class ' + b.className : 'all boards')}. An <b>exception</b> unblocks a site just on this board.</p>
        ${ruleForm('board', b.uid)}
        <div class="mt">${rulesTable(own)}</div></div>
      <div class="card"><h2>Effective on this board (${eff.block.length} blocked)</h2>
        <div style="max-height:200px;overflow:auto" class="chips">${eff.block.map((d) => `<span class="chip">${esc(d)}</span>`).join('')}</div>
        ${eff.allow.length ? `<h3 class="mt">Exceptions</h3><div class="chips">${eff.allow.map((d) => `<span class="chip ok">${esc(d)}</span>`).join('')}</div>` : ''}
        <h3 class="mt">Recent blocked attempts</h3>
        <table>${blocked.slice(0, 30).map((e) => `<tr><td class="small">${fmtTime(e.ts)}</td><td class="mono">${esc(e.detail)}</td></tr>`).join('') || `<tr><td style="padding:0">${emptyState('No blocked attempts', 'Nothing blocked on this board in the last 7 days.', 'check')}</td></tr>`}</table>
      </div></div>`;
    bindRuleForm(el);
  },

  async content(b, el, seq) {
    const c = await GET(`/api/boards/${b.uid}/content`);
    if (stale(seq)) return;
    el.innerHTML = `<div class="row" style="justify-content:flex-end;margin-bottom:12px"><button class="btn" id="browseBoard">${ic('folder', 'sm')}Browse like a teacher</button></div>
      <div class="card flush table-wrap"><table><tr><th>File</th><th>Folder on board</th><th>Status</th></tr>
      ${c.items.map((i) => `<tr><td><div class="row" style="gap:10px;flex-wrap:nowrap">${fileIcon(i.name)}<div>${esc(i.name)}<div class="muted small">${size(i.size)}</div></div></div></td><td>${esc(i.folder || '(top level)')}</td><td>${stateCell(i)}</td></tr>`).join('') ||
        emptyRow(3, 'No content on this board yet', c.dirs.length ? `Its subjects (${esc(c.dirs.filter((d) => !d.includes('/')).join(', '))}) are empty.` : 'Add subjects for its class, then upload files on the Content page.', 'folder')}</table></div>`;
    $('#browseBoard', el).onclick = () => { state.cv = { ...(state.cv || {}), mode: 'board', board: b.uid, bpath: '' }; location.hash = '#/content'; };
  },

  async commands(b, el, seq) {
    const list = await GET(`/api/boards/${b.uid}/commands`);
    if (stale(seq)) return;
    el.innerHTML = `<div class="card flush table-wrap"><table><tr><th>Sent</th><th>Command</th><th>By</th><th>Status</th><th>Result</th></tr>
      ${list.map((c) => `<tr><td class="small">${fmtTime(c.createdAt)}</td><td>${esc(c.type.replace('_', ' '))}<div class="muted small mono">${esc(c.payload)}</div></td>
      <td class="small">${esc(c.createdBy || '')}</td><td><span class="chip ${c.status === 'done' ? 'ok' : c.status === 'failed' || c.status === 'expired' ? 'bad' : 'warn'}">${c.status}</span></td>
      <td class="small">${esc(c.result || '')}</td></tr>`).join('') || emptyRow(5, 'No commands sent yet', 'Messages, open-now, lock and other commands are listed here.', 'send')}</table></div>`;
  },
};

function timeline(sessions, from, to) {
  const span = to - from;
  const segs = sessions.filter((s) => s.end > from && s.start < to);
  const seen = new Map();
  const html = segs.map((s) => {
    const a = Math.max(s.start, from), z = Math.min(s.end, to);
    const c = colorFor(s.package);
    seen.set(s.package, { c, label: s.label || s.package });
    return `<div class="seg-t" title="${esc(s.label || s.package)} ${fmtClock(s.start)}–${fmtClock(s.end)}" style="left:${((a - from) / span) * 100}%;width:${((z - a) / span) * 100}%;background:${c}"></div>`;
  }).join('');
  const hours = [0, 3, 6, 9, 12, 15, 18, 21, 24].map((h) => `<span>${String(h).padStart(2, '0')}:00</span>`).join('');
  const now = Date.now() > from && Date.now() < to ? `<div class="now" title="Now" style="left:${((Date.now() - from) / span) * 100}%"></div>` : '';
  return `<div class="timeline" role="img" aria-label="App use through the day">${html}${now}</div><div class="tl-axis">${hours}</div>
    <div class="legend">${[...seen.values()].map((v) => `<span style="--c:${v.c}">${esc(v.label)}</span>`).join('')}</div>`;
}

function stateCell(i) {
  const map = { ready: ['ok', 'On board'], downloading: ['warn', `Downloading ${i.progress}%`], queued: ['', 'Waiting for board'], failed: ['bad', 'Failed'], removed: ['', 'Removed'] };
  const [c, l] = map[i.state] || ['', i.state];
  return `<span class="chip ${c}">${esc(l)}</span>${i.state === 'downloading' ? `<div class="progress" style="margin-top:6px"><span style="width:${i.progress}%"></span></div>` : ''}${i.error ? `<div class="small" style="color:var(--bad)">${esc(i.error)}</div>` : ''}`;
}

async function editBoard(b) {
  state.brandList = (await GET('/api/settings').catch(() => ({}))).brands || [];
  modal(`<h2>Edit board</h2><div class="form">
    <label>Board ID<input id="bid" value="${esc(b.boardId)}"></label>
    <label>Location<input id="loc" value="${esc(b.location || '')}" placeholder="e.g. Room 204"></label>
    <label>Class<select id="cls">${classOptions(b.classId)}</select></label>
    <label>Brand<input id="brand" list="brandList" value="${esc(b.brand || '')}" placeholder="e.g. Teachmint"><datalist id="brandList">${(state.brandList || []).map((x) => `<option value="${esc(x)}">`).join('')}</datalist></label>
    <p class="muted small" style="margin:0">Changing the class switches the board to that class's rules and content immediately. Past usage keeps the old class.</p>
    </div><div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="save">Save</button></div>`, (el, close) => {
    $('#save', el).onclick = async () => {
      try {
        await api('PATCH', '/api/boards/' + b.uid, { boardId: $('#bid', el).value, location: $('#loc', el).value, classId: $('#cls', el).value || null, brand: $('#brand', el).value });
        close(); toast('Board updated'); await loadBase(); render(true);
      } catch (e) { fail(e); }
    };
  });
}

function moreActions(b) {
  modal(`<h2>${esc(b.boardId)}: more actions</h2><div class="form">
    <div class="row"><input id="pkg" placeholder="App package, e.g. com.android.chrome" style="flex:1">
      <button class="btn" id="launch">Launch app</button><button class="btn" id="closeApp">Close app</button></div>
    <div class="row"><button class="btn" id="sync">Sync now</button><button class="btn" id="lock">Lock screen</button>
      <button class="btn" id="reboot" ${b.deviceOwner ? '' : 'disabled title="Needs Device Owner mode"'}>Reboot</button></div>
    <hr style="border:0;border-top:1px solid var(--line);width:100%">
    <button class="btn danger" id="remove">Remove board and delete its history…</button>
    </div><div class="modal-actions"><button class="btn" data-close>Close</button></div>`, (el, close) => {
    const cmd = async (type, payload = {}) => {
      try { const r = await api('POST', '/api/commands', { targets: [{ scope: 'board', id: b.uid }], type, payload }); toast(r.deliveredNow ? 'Sent' : 'Queued: board is offline'); close(); } catch (e) { fail(e); }
    };
    $('#launch', el).onclick = () => cmd('launch_app', { package: $('#pkg', el).value.trim() });
    $('#closeApp', el).onclick = () => cmd('close_app', { package: $('#pkg', el).value.trim() });
    $('#sync', el).onclick = () => cmd('sync_now');
    $('#lock', el).onclick = () => cmd('lock_screen');
    $('#reboot', el).onclick = async () => { if (await confirmBox('Reboot board?', `${esc(b.boardId)} will restart now.`, 'Reboot', true)) cmd('reboot'); };
    $('#remove', el).onclick = async () => {
      if (!await confirmBox('Remove board?', `This deletes <b>${esc(b.boardId)}</b> and all of its usage and activity history. The board will stop reporting until it is set up again.`, 'Remove board', true)) return;
      try { await api('DELETE', '/api/boards/' + b.uid); toast('Board removed'); location.hash = '#/boards'; } catch (e) { fail(e); }
    };
  });
}

function sendMessage(pre) {
  modal(`<h2>Show a message on boards</h2><div class="form">
    <label>Message <span class="hint">Shown full screen in large text</span><textarea id="text" maxlength="500" placeholder="e.g. Assembly in 10 minutes"></textarea></label>
    <label>Show for<select id="secs"><option value="15">15 seconds</option><option value="30" selected>30 seconds</option><option value="60">1 minute</option><option value="300">5 minutes</option></select></label>
    <div><div class="small" style="margin-bottom:6px;font-weight:600">Send to</div>${targetPicker(pre)}</div>
    </div><div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go">${ic('send', 'sm')}Send message</button></div>`, (el, close) => {
    bindPicker(el);
    $('#go', el).onclick = async () => {
      if (!$('#text', el).value.trim()) { toast('Type a message first', true); $('#text', el).focus(); return; }
      const targets = needTargets(el); if (!targets) return;
      try {
        const r = await api('POST', '/api/commands', { targets, type: 'message', payload: { text: $('#text', el).value, seconds: Number($('#secs', el).value) || 30 } });
        close(); toast(`Message sent to ${r.deliveredNow}/${r.boards} boards (others get it when online)`);
      } catch (e) { fail(e); }
    };
  });
}

async function openNow(pre, fileId) {
  const files = await GET('/api/files').catch(fail);
  if (!files) return;
  if (!files.length) return toast('Upload a file in Content first', true);
  modal(`<h2>Open a file on boards now</h2><div class="form">
    <label>File<select id="file">${files.map((f) => `<option value="${f.id}" ${f.id === fileId ? 'selected' : ''}>${esc(f.name)} (${size(f.size)})</option>`).join('')}</select></label>
    <div><div class="small" style="margin-bottom:6px;font-weight:600">Open on</div>${targetPicker(pre)}</div>
    <p class="muted small" style="margin:0">If a board doesn't have the file yet it downloads it first, then opens it full screen. The request expires after 15 minutes if the board is offline.</p>
    </div><div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go">${ic('open', 'sm')}Open now</button></div>`, (el, close) => {
    bindPicker(el);
    $('#go', el).onclick = async () => {
      const targets = needTargets(el); if (!targets) return;
      try {
        const r = await api('POST', '/api/commands', { targets, type: 'open_content', payload: { fileId: Number($('#file', el).value) } });
        close(); toast(`Opening on ${r.deliveredNow}/${r.boards} boards`);
      } catch (e) { fail(e); }
    };
  });
}

// ------------------------------------------------------------ rules (shared by filter page & board page)
function ruleForm(scope, scopeId) {
  return `<form class="form rule-form" data-scope="${scope}" data-scope-id="${esc(scopeId || '')}">
    <label>Websites <span class="hint">One per line. Full links are fine; subdomains are included.</span>
    <textarea name="domains" placeholder="youtube.com&#10;instagram.com" style="min-height:76px"></textarea></label>
    <div class="row"><div class="seg act"><button type="button" data-a="block" class="on">Block</button><button type="button" data-a="allow">Exception (allow)</button></div>
    <input name="note" aria-label="Note" placeholder="Note (optional)" style="flex:1"><button class="btn primary" type="submit">${ic('plus', 'sm')}Add</button></div></form>`;
}
function bindRuleForm(root) {
  $$('.rule-form', root).forEach((form) => {
    let action = 'block';
    $$('.act button', form).forEach((b) => (b.onclick = () => { action = b.dataset.a; $$('.act button', form).forEach((x) => x.classList.toggle('on', x === b)); }));
    form.onsubmit = (e) => { e.preventDefault(); busy($('[type=submit]', form), () => submit()); };
    const submit = async () => {
      if (!form.domains.value.trim()) { toast('Type at least one website', true); form.domains.focus(); return; }
      try {
        const r = await api('POST', '/api/rules', { scope: form.dataset.scope, scopeId: form.dataset.scopeId, domains: form.domains.value, action, note: form.note.value });
        toast(`${r.added.length} site(s) ${action === 'allow' ? 'allowed' : 'blocked'} and pushed to boards${r.invalid.length ? ` · ignored: ${r.invalid.join(', ')}` : ''}`, !!r.invalid.length);
        render(true);
      } catch (err) { fail(err); }
    };
  });
  $$('[data-del-rule]', root).forEach((b) => (b.onclick = async () => {
    try { await api('DELETE', '/api/rules/' + b.dataset.delRule); toast('Rule removed'); render(true); } catch (e) { fail(e); }
  }));
}
function rulesTable(rules, showScope = false) {
  if (!rules.length) return emptyState('No rules here yet', 'Add sites above or use a quick preset.', 'shield');
  return `<div class="table-wrap"><table><tr><th>Site</th>${showScope ? '<th>Applies to</th>' : ''}<th>Type</th><th>Note</th><th></th></tr>
    ${rules.map((r) => `<tr><td class="mono">${esc(r.domain)}</td>${showScope ? `<td>${esc(r.scopeName)}</td>` : ''}
    <td><span class="chip ${r.action === 'allow' ? 'ok' : 'bad'}">${r.action === 'allow' ? 'exception' : 'blocked'}</span></td>
    <td class="small muted">${esc(r.note || '')}<div>${esc(r.createdBy || '')} · ${fmtTime(r.createdAt)}</div></td>
    <td class="actions"><button class="btn sm icon danger" data-del-rule="${r.id}" aria-label="Remove rule for ${esc(r.domain)}" title="Remove">${ic('trash', 'sm')}</button></td></tr>`).join('')}</table></div>`;
}

// ------------------------------------------------------------ pages: web filter
pages.filter = async (_, seq) => {
  await loadBase();
  const [rules, presets, blocked] = await Promise.all([GET('/api/rules'), GET('/api/rules/presets'), GET('/api/events?type=blocked_site&limit=200')]);
  if (stale(seq)) return;
  const scopeSel = state.filterScope || 'global:';
  const [scope, scopeId] = scopeSel.split(':');
  const shown = rules.filter((r) => r.scope === scope && (scope === 'global' || r.scopeId === scopeId));
  const counts = {};
  for (const e of blocked) counts[e.detail] = (counts[e.detail] || 0) + 1;
  view.innerHTML = `
    <div class="head"><div><h1>Web filter</h1><p class="muted">Rules apply instantly. Order: All boards → Group → Section → Single board (the most specific rule wins).</p></div></div>
    <div class="grid g3">
      <div class="card">
        <div class="row" style="justify-content:space-between;margin-bottom:14px"><h2 style="margin:0">Rules for</h2>
          <select id="scope" aria-label="Rules for"><option value="global:">All boards</option>
          ${state.groups?.length ? `<optgroup label="Groups (all their sections)">${state.groups.map((g) => `<option value="group:${g.id}" ${scopeSel === 'group:' + g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}</optgroup>` : ''}
          ${sectionsByGroup().filter((g) => g.sections.length).map((g) => `<optgroup label="${esc(g.id ? g.name + ' sections' : 'Other sections')}">${g.sections.map((c) => `<option value="class:${c.id}" ${scopeSel === 'class:' + c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('')}
          ${state.boards.length ? `<optgroup label="Single boards">${state.boards.map((b) => `<option value="board:${b.uid}" ${scopeSel === 'board:' + b.uid ? 'selected' : ''}>${esc(b.boardId)}</option>`).join('')}</optgroup>` : ''}</select></div>
        ${ruleForm(scope, scopeId)}
        <div class="row" style="margin-top:12px"><span class="muted small">Quick block:</span>
          ${Object.keys(presets).map((k) => `<button class="btn sm" data-preset="${esc(k)}">${esc(k)}</button>`).join('')}</div>
        <div class="mt">${rulesTable(shown)}</div>
      </div>
      <div class="card flush"><h2>Most blocked (7 days)</h2>
        ${Object.keys(counts).length ? `<table>${Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([d, n]) => `<tr><td class="mono">${esc(d)}</td><td class="small muted">${n}×</td></tr>`).join('')}</table>` : emptyState('No blocked attempts', 'Nobody tried to open a blocked site in the last 7 days.', 'check')}
        <h2 style="padding:14px 16px 0">Latest attempts</h2>
        <table>${blocked.slice(0, 20).map((e) => `<tr class="click" ${href('#/board/' + e.uid + '/filter')}><td class="small"><b>${esc(e.boardId)}</b><div class="muted">${ago(e.ts)}</div></td><td class="mono small">${esc(e.detail)}</td></tr>`).join('') || ''}</table>
      </div>
    </div>
    <div class="card mt flush"><h2>All rules</h2>${rulesTable(rules, true)}</div>
    <p class="muted small">Always blocked automatically: encrypted-DNS services (dns.google, cloudflare-dns.com…) that browsers could use to get around the filter. Subdomains are covered: blocking <code>youtube.com</code> also blocks <code>m.youtube.com</code>.</p>`;
  $('#scope').onchange = (e) => { state.filterScope = e.target.value; render(true); };
  $$('[data-preset]').forEach((b) => (b.onclick = async () => {
    const list = presets[b.dataset.preset];
    if (!await confirmBox(`Block "${b.dataset.preset}"?`, `${list.length} sites will be blocked on <b>${esc($('#scope').selectedOptions[0].textContent)}</b>:<br><span class="small muted">${list.map(esc).join(', ')}</span>`, 'Block all')) return;
    try { await api('POST', '/api/rules', { scope, scopeId, domains: list, action: 'block', note: b.dataset.preset }); toast('Preset applied'); render(true); } catch (e) { fail(e); }
  }));
  bindRuleForm(view);
};

// ------------------------------------------------------------ pages: classes
pages.classes = async (_, seq) => {
  await loadBase();
  if (stale(seq)) return;
  const members = (c) => state.boards.filter((b) => b.classId === c.id).map((b) => `<a href="#/board/${b.uid}">${esc(b.boardId)}</a>`).join(', ') || '<span class="muted">—</span>';
  const secRow = (c, grouped) => `<tr><td${grouped ? ' class="indent"' : ''}><b>${esc(c.name)}</b><div class="muted small">${esc(c.description || '')}</div></td><td>${c.boards}</td>
      <td class="small">${members(c)}</td>
      <td class="actions">${grouped && c.groupId ? '' : `<a class="btn sm" href="#/subjects/c${c.id}">${ic('folder', 'sm')}Subjects</a> `}<button class="btn sm" data-rules="class:${c.id}">${ic('shield', 'sm')}Web rules</button> <button class="btn sm" data-edit="${c.id}">Edit</button> <button class="btn sm icon danger" data-del="${c.id}" aria-label="Delete section ${esc(c.name)}" title="Delete">${ic('trash', 'sm')}</button></td></tr>`;
  const grpRow = (g) => {
    const n = g.sections.reduce((a, c) => a + c.boards, 0);
    return `<tr class="grp"><td><b>${esc(g.name)}</b><div class="muted small">${g.sections.length} section${g.sections.length === 1 ? '' : 's'}</div></td><td>${n}</td><td></td>
      <td class="actions"><a class="btn sm primary" href="#/subjects/${g.id}">${ic('folder', 'sm')}Subjects</a> <button class="btn sm" data-rules="group:${g.id}">${ic('shield', 'sm')}Group rules</button> <button class="btn sm" data-grename="${g.id}">Rename</button> <button class="btn sm icon danger" data-gdel="${g.id}" aria-label="Delete group ${esc(g.name)}" title="Delete group">${ic('trash', 'sm')}</button></td></tr>`;
  };
  const groups = sectionsByGroup();
  view.innerHTML = `
    <div class="head"><div><h1>Classes</h1><p class="muted">A <b>group</b> (e.g. Class 10) holds <b>sections</b> (10-A, 10-B…). Each board belongs to one section. Rules and content can target a whole group, one section or one board.</p></div>
      <div class="row"><button class="btn" id="reassign">${ic('calendar', 'sm')}Year-end: reassign boards</button><button class="btn" id="addGroup">${ic('plus', 'sm')}New group</button><button class="btn primary" id="add">${ic('plus', 'sm')}New section</button></div></div>
    <div class="card flush table-wrap"><table class="classes"><tr><th>Group / section</th><th>Boards</th><th>Boards in it</th><th></th></tr>
    ${groups.map((g) => g.id ? grpRow(g) + g.sections.map((c) => secRow(c, true)).join('') + (g.sections.length ? '' : '<tr><td class="indent muted small" colspan="4">No sections yet. Use “New section”, or Edit a section to move it here.</td></tr>')
      : `${groups.length > 1 ? '<tr class="grp"><td colspan="4"><b>Without a group</b> <span class="muted small">e.g. labs, library</span></td></tr>' : ''}${g.sections.map((c) => secRow(c, groups.length > 1)).join('')}`).join('') ||
      emptyRow(4, 'No classes yet', 'Click “New section” and type 10-A, 10-B, 10-C, 10-D. They go into a “Class 10” group automatically.', 'classes')}</table></div>`;
  $('#add').onclick = () => modal(`<h2>New section</h2><div class="form"><label>Name<input id="n" placeholder="e.g. 10-A"></label>
    <p class="muted small" style="margin:0">Add several at once with commas: 10-A, 10-B, 10-C</p>
    <label>Group<select id="g"><option value="auto">Automatic from the name (10-A → Class 10)</option>${groupOptions('', 'No group (e.g. Computer Lab)').replace('<option value="">', '<option value="none">')}</select></label>
    <label>Description<input id="d" placeholder="optional"></label></div>
    <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Create</button></div>`, (el, close) => {
    $('#ok', el).onclick = async () => {
      const gv = $('#g', el).value;
      const extra = gv === 'auto' ? {} : { groupId: gv === 'none' ? null : Number(gv) };
      try {
        for (const n of $('#n', el).value.split(',').map((x) => x.trim()).filter(Boolean)) await api('POST', '/api/classes', { name: n, description: $('#d', el).value, ...extra });
        close(); render(true);
      } catch (e) { fail(e); render(true); }
    };
  });
  $('#addGroup').onclick = () => modal(`<h2>New group</h2><div class="form"><label>Name<input id="n" placeholder="e.g. Class 10, Labs"></label>
    <p class="muted small" style="margin:0">Then add sections to it, or Edit existing sections to move them in.</p></div>
    <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Create</button></div>`, (el, close) => {
    $('#ok', el).onclick = async () => { try { await api('POST', '/api/groups', { name: $('#n', el).value }); close(); render(true); } catch (e) { fail(e); } };
  });
  $$('[data-rules]').forEach((b) => (b.onclick = () => { state.filterScope = b.dataset.rules; location.hash = '#/filter'; }));
  $$('[data-edit]').forEach((b) => (b.onclick = () => {
    const c = state.classes.find((x) => x.id == b.dataset.edit);
    modal(`<h2>Edit section</h2><div class="form"><label>Name<input id="n" value="${esc(c.name)}"></label>
      <label>Group<select id="g">${groupOptions(c.groupId)}</select></label>
      <p class="muted small" style="margin:0">Moving a section to another group switches its boards to that group's rules and content.</p></div>
      <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Save</button></div>`, (el, close) => {
      $('#ok', el).onclick = async () => { try { await api('PATCH', '/api/classes/' + c.id, { name: $('#n', el).value, groupId: $('#g', el).value ? Number($('#g', el).value) : null }); close(); render(true); } catch (e) { fail(e); } };
    });
  }));
  $$('[data-del]').forEach((b) => (b.onclick = async () => {
    const c = state.classes.find((x) => x.id == b.dataset.del);
    if (!await confirmBox('Delete section?', `<b>${esc(c.name)}</b> will be deleted together with its web rules and content assignments. Its ${c.boards} board(s) become unassigned. History is kept.`, 'Delete', true)) return;
    try { await api('DELETE', '/api/classes/' + c.id); render(true); } catch (e) { fail(e); }
  }));
  $$('[data-grename]').forEach((b) => (b.onclick = () => {
    const g = state.groups.find((x) => x.id == b.dataset.grename);
    modal(`<h2>Rename group</h2><label>Name<input id="n" value="${esc(g.name)}"></label><div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Save</button></div>`, (el, close) => {
      $('#ok', el).onclick = async () => { try { await api('PATCH', '/api/groups/' + g.id, { name: $('#n', el).value }); close(); render(true); } catch (e) { fail(e); } };
    });
  }));
  $$('[data-gdel]').forEach((b) => (b.onclick = async () => {
    const g = state.groups.find((x) => x.id == b.dataset.gdel);
    if (!await confirmBox('Delete group?', `<b>${esc(g.name)}</b> and its group-level web rules and content are deleted. Its ${g.sections} section(s) and their boards are <b>kept</b>, just without a group.`, 'Delete group', true)) return;
    try { await api('DELETE', '/api/groups/' + g.id); render(true); } catch (e) { fail(e); }
  }));
  $('#reassign').onclick = reassignDialog;
};

function reassignDialog() {
  modal(`<h2>Reassign boards to classes</h2>
    <p class="muted small">Change the class of many boards at once (e.g. at the start of a new session). Past usage keeps the class it had at that time.</p>
    <div class="pick" style="max-height:50vh">${state.boards.map((b) => `<div class="row" style="justify-content:space-between"><span><b>${esc(b.boardId)}</b> <span class="muted small">${esc(b.location || '')}</span></span>
      <select data-uid="${b.uid}" data-was="${b.classId || ''}">${classOptions(b.classId)}</select></div>`).join('') || emptyState('No boards yet', '', 'board')}</div>
    <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Apply changes</button></div>`, (el, close) => {
    $('#ok', el).onclick = async () => {
      const moves = $$('select[data-uid]', el).filter((s) => s.value !== s.dataset.was).map((s) => ({ uid: s.dataset.uid, classId: s.value || null }));
      if (!moves.length) return close();
      try { const r = await api('POST', '/api/classes/reassign', { moves }); close(); toast(`${r.moved} boards moved`); render(true); } catch (e) { fail(e); }
    };
  });
}

// ------------------------------------------------------------ content: helpers shared by upload, browse and subjects
/** "Class 10 (all sections)" + its sections, and sections without a group, as <option>s. Value: g<id> or c<id>. */
function ownerOptions(sel) {
  const groups = sectionsByGroup();
  return groups.filter((g) => g.id).map((g) => `<optgroup label="${esc(g.name)}"><option value="g${g.id}" ${sel === 'g' + g.id ? 'selected' : ''}>${esc(g.name)} · all sections</option>${g.sections.map((c) => `<option value="c${c.id}" ${sel === 'c' + c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('') +
    (groups.find((g) => !g.id)?.sections.length ? `<optgroup label="Sections without a group">${groups.find((g) => !g.id).sections.map((c) => `<option value="c${c.id}" ${sel === 'c' + c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>` : '');
}
const ownerQuery = (v) => v.startsWith('g') ? 'groupId=' + v.slice(1) : 'classId=' + v.slice(1);
/** All folder paths of a subject: [{ id, path }] sorted, built from the flat folder list. */
function folderList(folders) {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const pathOf = (f, d = 0) => (f.parentId && byId.get(f.parentId) && d < 20 ? pathOf(byId.get(f.parentId), d + 1) + ' / ' : '') + f.name;
  return folders.map((f) => ({ id: f.id, path: pathOf(f) })).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}
function fileIcon(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const kind = ext === 'pdf' ? 'pdf' : ['ppt', 'pptx', 'odp', 'key'].includes(ext) ? 'ppt' : ['doc', 'docx', 'odt', 'txt', 'rtf'].includes(ext) ? 'doc'
    : ['xls', 'xlsx', 'ods', 'csv'].includes(ext) ? 'xls' : ['mp4', 'mkv', 'avi', 'mov', 'webm'].includes(ext) ? 'vid'
    : ['mp3', 'wav', 'm4a', 'ogg'].includes(ext) ? 'aud' : ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'].includes(ext) ? 'img' : 'gen';
  return `<span class="ficon ${kind}" aria-hidden="true">${esc((ext || 'file').slice(0, 4).toUpperCase())}</span>`;
}
const deliveryCell = (d) => `<div class="small">${d.ready}/${d.boards} boards${d.failed ? ` · <span style="color:var(--bad)">${d.failed} failed</span>` : ''}</div><div class="progress" style="margin-top:4px"><span style="width:${d.boards ? (d.ready / d.boards) * 100 : 0}%"></span></div>`;

// ------------------------------------------------------------ pages: content
pages.content = async (_, seq) => {
  await loadBase();
  if (stale(seq)) return;
  const cv = state.cv || (state.cv = { owner: '', path: [], mode: 'class', board: '' });
  const owners = ownerOptions('');
  if (!cv.owner && state.classes.length) cv.owner = state.groups?.length ? 'g' + state.groups[0].id : 'c' + state.classes[0].id;
  if (!state.classes.length) {
    view.innerHTML = `<div class="head"><div><h1>Content</h1></div></div><div class="card">${emptyState('Create classes first', 'Content is uploaded into a class’s subjects. Add groups, sections and subjects on the Classes page.', 'classes', '<a class="btn primary" href="#/classes">Open Classes</a>')}</div>`;
    return;
  }
  view.innerHTML = `
    <div class="head"><div><h1>Content</h1><p class="muted">Upload files into a class’s subjects and folders. Teachers open them as icons in <b>Gyan Smart Class</b> on the board.</p></div></div>
    <div class="card" id="up"><h2>Upload</h2>
      <div class="upgrid">
        <label>Class<select id="uOwner">${ownerOptions(cv.upOwner || cv.owner)}</select></label>
        <label>Subject<select id="uSubj"></select></label>
        <label>Folder<select id="uFolder"></select></label>
      </div>
      <div id="uSections" class="chips mt"></div>
      <div class="drop mt" id="drop" role="button" tabindex="0" aria-label="Choose files">${ic('upload')}<div>Drop files here or <b>choose files</b></div><div class="small">PDF, slides, Word, video, images · any size</div></div>
      <input type="file" id="fileInput" multiple hidden>
      <div class="uploads" id="uploads"></div>
      <div class="row mt" style="justify-content:space-between"><label class="check"><input type="checkbox" id="ooa"> Open on the board as soon as it arrives</label>
        <button class="btn primary" id="uGo" disabled>${ic('send', 'sm')}Upload &amp; send</button></div>
    </div>
    <div class="card flush mt"><div class="card-head"><div class="tabs" role="tablist">
        <button class="tab ${cv.mode === 'class' ? 'on' : ''}" data-mode="class" role="tab">By class</button>
        <button class="tab ${cv.mode === 'board' ? 'on' : ''}" data-mode="board" role="tab">By board</button></div>
        <div class="row">${cv.mode === 'class' ? `<select id="bOwner" aria-label="Class">${owners.replace(`value="${cv.owner}"`, `value="${cv.owner}" selected`)}</select>`
          : `<select id="bBoard" aria-label="Board"><option value="">Choose a board…</option>${[...state.boards].sort((a, b) => a.boardId.localeCompare(b.boardId, undefined, { numeric: true })).map((b) => `<option value="${b.uid}" ${cv.board === b.uid ? 'selected' : ''}>${esc(b.boardId)}${b.className ? ' · ' + esc(b.className) : ''}</option>`).join('')}</select>`}</div></div>
      <div id="browser" class="browser"></div></div>`;

  // ---- upload form
  const up = { files: [], data: null };
  const uOwner = $('#uOwner'), uSubj = $('#uSubj'), uFolder = $('#uFolder');
  const chosenSections = () => $$('#uSections input:checked').map((i) => Number(i.value));
  const fillSubjects = (keep) => {
    const d = up.data; if (!d) return;
    const secs = chosenSections();
    const offEverywhere = (sid) => d.owner.type === 'group' && secs.length && secs.every((cid) => d.sections.find((x) => x.id === cid)?.off.includes(sid));
    const list = d.subjects.filter((x) => !offEverywhere(x.id));
    uSubj.innerHTML = list.length ? list.map((x) => `<option value="${x.id}" ${keep == x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('') : '<option value="">No subjects yet</option>';
    fillFolders(cv.upFolder);
  };
  const fillFolders = (keep) => {
    const sid = Number(uSubj.value);
    const fl = folderList(up.data?.folders.filter((f) => f.subjectId === sid) || []);
    uFolder.innerHTML = `<option value="">${sid ? '(the subject itself)' : '—'}</option>${fl.map((f) => `<option value="${f.id}" ${keep == f.id ? 'selected' : ''}>${esc(f.path)}</option>`).join('')}${sid ? '<option value="new">+ New folder…</option>' : ''}`;
    warnUnmapped(); canGo();
  };
  const warnUnmapped = () => {
    const d = up.data, sid = Number(uSubj.value);
    const notTaught = d?.owner.type === 'group' ? d.sections.filter((x) => chosenSections().includes(x.id) && x.off.includes(sid)).map((x) => x.name) : [];
    $('#uWarn')?.remove();
    if (notTaught.length) $('#uSections').insertAdjacentHTML('afterend', `<p class="muted small" id="uWarn" style="margin:6px 0 0">Not taught in ${notTaught.map(esc).join(', ')}: it won’t appear there.</p>`);
  };
  const canGo = () => { $('#uGo').disabled = !(up.files.length && uSubj.value && (up.data?.owner.type !== 'group' || chosenSections().length)); };
  const loadOwner = async () => {
    up.data = await GET('/api/subjects?' + ownerQuery(uOwner.value)).catch(fail);
    if (!up.data) return;
    const d = up.data, only = uOwner.value.startsWith('c') ? Number(uOwner.value.slice(1)) : null;
    $('#uSections').innerHTML = d.owner.type === 'group'
      ? `<span class="muted small">Sections:</span>${d.sections.map((x) => `<label class="check chip"><input type="checkbox" value="${x.id}" ${!only || only === x.id ? 'checked' : ''}> ${esc(x.name)}</label>`).join('')}`
      : '';
    $$('#uSections input').forEach((i) => (i.onchange = () => fillSubjects(uSubj.value)));
    fillSubjects(cv.upSubject);
    if (!d.subjects.length) $('#uSections').insertAdjacentHTML('beforeend', `<span class="small">No subjects in ${esc(d.owner.name)} yet. <a href="#/subjects/${d.owner.type === 'group' ? d.owner.id : 'c' + d.owner.id}">Add subjects</a></span>`);
  };
  uOwner.onchange = () => { cv.upOwner = uOwner.value; cv.upSubject = cv.upFolder = null; loadOwner(); };
  uSubj.onchange = () => { cv.upSubject = uSubj.value; fillFolders(); };
  uFolder.onchange = async () => {
    if (uFolder.value !== 'new') { cv.upFolder = uFolder.value; return; }
    const name = await promptBox('New folder', `Inside <b>${esc(uSubj.selectedOptions[0].textContent)}</b>`, 'e.g. Chapter 3');
    if (!name) { uFolder.value = ''; return; }
    try { const r = await api('POST', '/api/folders', { subjectId: Number(uSubj.value), name }); cv.upFolder = r.id; await loadOwner(); showBrowser(); } catch (e) { fail(e); uFolder.value = ''; }
  };
  const showPicked = () => {
    $('#uploads').innerHTML = up.files.map((f, i) => `<div class="upload-row" data-i="${i}"><div class="row between small"><span>${fileIcon(f.name)} ${esc(f.name)} <span class="muted">${size(f.size)}</span></span><b class="pct"><button class="link" data-rm="${i}" aria-label="Remove ${esc(f.name)}">${ic('x', 'sm')}</button></b></div><div class="progress"><span style="width:0"></span></div></div>`).join('');
    $$('[data-rm]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); up.files.splice(Number(b.dataset.rm), 1); showPicked(); }));
    canGo();
  };
  const input = $('#fileInput'), drop = $('#drop');
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } };
  input.onchange = () => { up.files.push(...input.files); input.value = ''; showPicked(); };
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); up.files.push(...e.dataTransfer.files); showPicked(); };
  $('#uGo').onclick = async () => {
    const d = up.data, secs = chosenSections();
    const targets = d.owner.type === 'group'
      ? (secs.length === d.sections.length ? [{ scope: 'group', id: d.owner.id }] : secs.map((id) => ({ scope: 'class', id })))
      : [{ scope: 'class', id: d.owner.id }];
    const subjectId = Number(uSubj.value), folderId = uFolder.value && uFolder.value !== 'new' ? Number(uFolder.value) : null;
    $('#uGo').disabled = true; $('#uGo').setAttribute('aria-busy', 'true');
    let ok = 0;
    for (let i = 0; i < up.files.length; i++) {
      const row = $(`.upload-row[data-i="${i}"]`);
      try {
        const id = await putFile(up.files[i], (p) => { $('span', row.lastChild).style.width = p + '%'; $('.pct', row).textContent = p + '%'; });
        await api('POST', '/api/assignments', { fileId: id, subjectId, folderId, targets, openOnArrival: $('#ooa').checked });
        $('.pct', row).textContent = 'Sent'; row.lastChild.classList.add('done'); ok++;
      } catch (e) { $('.pct', row).textContent = 'failed'; toast(`${up.files[i].name}: ${e.message}`, true); }
    }
    $('#uGo').removeAttribute('aria-busy');
    if (ok) {
      toast(`${ok} file${ok === 1 ? '' : 's'} sent. Boards are downloading.`);
      cv.owner = uOwner.value; cv.mode = 'class'; cv.path = [subjectId, folderId].filter(Boolean);
      up.files = []; setTimeout(() => render(true), 700);
    } else canGo();
  };
  loadOwner();

  // ---- browser
  $$('[data-mode]').forEach((b) => (b.onclick = () => { cv.mode = b.dataset.mode; render(true); }));
  if ($('#bOwner')) $('#bOwner').onchange = (e) => { cv.owner = e.target.value; cv.path = []; showBrowser(); };
  if ($('#bBoard')) $('#bBoard').onchange = (e) => { cv.board = e.target.value; cv.bpath = ''; showBrowser(); };
  const uploadHere = (subjectId, folderId) => {
    cv.upOwner = cv.owner; cv.upSubject = subjectId; cv.upFolder = folderId || null;
    uOwner.value = cv.owner; loadOwner(); $('#up').scrollIntoView({ behavior: 'smooth' });
  };
  async function showBrowser() {
    const box = $('#browser');
    if (!box) return;
    if (cv.mode === 'board') return showBoard(box);
    const t = await GET('/api/content/tree?' + ownerQuery(cv.owner)).catch(fail);
    if (!t || !$('#browser')) return;
    const [sid, fid] = cv.path;
    const sub = t.subjects.find((x) => x.id === sid);
    if (sid && !sub) cv.path = [];
    const crumbs = [`<button class="link" data-go="">${esc(t.section ? t.section.name : t.owner.name)}</button>`];
    let tiles = '', filesHtml = '', tools = '';
    if (!sub) {
      tiles = t.subjects.map((x) => folderTile(x.name, `${x.files.length} file${x.files.length === 1 ? '' : 's'}`, `data-go="${x.id}"`, true)).join('');
      if (!t.subjects.length) tiles = `<div style="grid-column:1/-1">${emptyState('No subjects yet', `Add subjects for ${esc(t.owner.name)} first.`, 'folder', `<a class="btn primary" href="#/subjects/${t.owner.type === 'group' ? t.owner.id : 'c' + t.owner.id}">Add subjects</a>`)}</div>`;
      tools = `<a class="btn sm" href="#/subjects/${t.owner.type === 'group' ? t.owner.id : 'c' + t.owner.id}">${ic('edit', 'sm')}Subjects</a>`;
    } else {
      const fl = new Map(sub.folders.map((f) => [f.id, f]));
      const chain = []; for (let f = fl.get(fid); f; f = fl.get(f.parentId)) chain.unshift(f);
      if (fid && !fl.get(fid)) cv.path = [sid];
      crumbs.push(`<button class="link" data-go="${sub.id}">${esc(sub.name)}</button>`);
      chain.forEach((f) => crumbs.push(`<button class="link" data-go="${sub.id}:${f.id}">${esc(f.name)}</button>`));
      const here = fl.get(fid) ? fid : null;
      const inThis = (f) => (here ? f.folderId === here : !f.folderId);
      const below = (id) => { let n = 0; const kids = sub.folders.filter((f) => f.parentId === id); for (const k of kids) n += below(k.id) + sub.files.filter((x) => x.folderId === k.id).length; return n; };
      tiles = sub.folders.filter((f) => (f.parentId || null) === here).map((f) => {
        const n = sub.files.filter((x) => x.folderId === f.id).length + below(f.id);
        return folderTile(f.name, `${n} file${n === 1 ? '' : 's'}`, `data-go="${sub.id}:${f.id}"`, false);
      }).join('');
      const files = sub.files.filter(inThis);
      filesHtml = files.length ? `<div class="table-wrap"><table><tr><th>File</th><th>Sent to</th><th>On boards</th><th></th></tr>${files.map((f) => `<tr>
          <td><div class="row" style="gap:10px;flex-wrap:nowrap">${fileIcon(f.name)}<div><b>${esc(f.name)}</b><div class="muted small">${size(f.size)} · ${fmtTime(f.createdAt)} · ${esc(f.createdBy || '')}</div></div></div></td>
          <td class="small">${esc(f.scopeName)}</td><td style="min-width:140px">${deliveryCell(f.delivery)}</td>
          <td class="actions"><button class="btn sm" data-status="${f.id}">Details</button> <button class="btn sm" data-opennow="${f.fileId}">${ic('open', 'sm')}Open now</button>
            <button class="btn sm icon" data-dl="${f.fileId}" aria-label="Download ${esc(f.name)}" title="Download">${ic('download', 'sm')}</button>
            <button class="btn sm icon danger" data-unsend="${f.id}" aria-label="Remove ${esc(f.name)}" title="Remove from boards">${ic('trash', 'sm')}</button></td></tr>`).join('')}</table></div>`
        : (!tiles ? emptyState('This folder is empty', 'Upload files here, or make a folder.', 'folder') : '');
      tools = `<button class="btn sm primary" data-uphere>${ic('upload', 'sm')}Upload here</button> <button class="btn sm" data-newfolder>${ic('plus', 'sm')}New folder</button>` +
        (here ? ` <button class="btn sm" data-renfolder>${ic('edit', 'sm')}Rename</button> <button class="btn sm danger" data-delfolder>${ic('trash', 'sm')}Delete folder</button>` : '');
      box.dataset.sub = sub.id; box.dataset.here = here || '';
    }
    box.innerHTML = `<div class="row between browser-bar"><nav class="crumbs" aria-label="Folder path">${crumbs.join('<span class="muted">›</span>')}</nav><div class="row">${tools}</div></div>
      ${tiles ? `<div class="ftiles">${tiles}</div>` : ''}${filesHtml}`;
    $$('[data-go]', box).forEach((b) => (b.onclick = () => { const [a, c] = b.dataset.go.split(':'); cv.path = [Number(a) || 0, Number(c) || 0].filter(Boolean); showBrowser(); }));
    $$('[data-dl]', box).forEach((b) => (b.onclick = () => download(`/api/files/${b.dataset.dl}/download`)));
    $$('[data-opennow]', box).forEach((b) => (b.onclick = () => openNow(t.owner.type === 'group' && !t.section ? { groupId: t.owner.id } : { classId: t.section?.id || t.owner.id }, Number(b.dataset.opennow))));
    $$('[data-status]', box).forEach((b) => (b.onclick = () => deliveryDetails(b.dataset.status)));
    $$('[data-unsend]', box).forEach((b) => (b.onclick = async () => {
      const f = sub.files.find((x) => x.id == b.dataset.unsend);
      if (!await confirmBox('Remove from boards?', `<b>${esc(f.name)}</b> will be deleted from ${esc(f.scopeName)}.`, 'Remove', true)) return;
      try { await api('DELETE', '/api/assignments/' + f.id); showBrowser(); } catch (e) { fail(e); }
    }));
    const here = Number(box.dataset.here) || null;
    if ($('[data-uphere]', box)) $('[data-uphere]', box).onclick = () => uploadHere(sub.id, here);
    if ($('[data-newfolder]', box)) $('[data-newfolder]', box).onclick = async () => {
      const name = await promptBox('New folder', `Inside <b>${esc([sub.name, ...((here && folderList(sub.folders).find((f) => f.id === here)?.path) ? [folderList(sub.folders).find((f) => f.id === here).path] : [])].join(' / '))}</b>. It shows on the boards right away, even while empty.`, 'e.g. Chapter 3');
      if (!name) return;
      try { await api('POST', '/api/folders', { subjectId: sub.id, parentId: here, name }); showBrowser(); if (Number(uSubj.value) === sub.id) loadOwner(); } catch (e) { fail(e); }
    };
    if ($('[data-renfolder]', box)) $('[data-renfolder]', box).onclick = async () => {
      const f = sub.folders.find((x) => x.id === here);
      const name = await promptBox('Rename folder', 'The folder is renamed on every board.', '', f.name);
      if (!name || name === f.name) return;
      try { await api('PATCH', '/api/folders/' + here, { name }); showBrowser(); } catch (e) { fail(e); }
    };
    if ($('[data-delfolder]', box)) $('[data-delfolder]', box).onclick = async () => {
      const f = sub.folders.find((x) => x.id === here);
      if (!await confirmBox('Delete folder?', `<b>${esc(f.name)}</b>, its folders and <b>all files in them</b> are removed from every board.`, 'Delete folder', true)) return;
      try { await api('DELETE', '/api/folders/' + here); cv.path = f.parentId ? [sub.id, f.parentId] : [sub.id]; showBrowser(); } catch (e) { fail(e); }
    };
  }
  async function showBoard(box) {
    if (!cv.board) { box.innerHTML = emptyState('Choose a board', 'See exactly what is on it: subject folders, files and the teachers’ uploads.', 'board'); return; }
    const c = await GET(`/api/boards/${cv.board}/content`).catch(fail);
    if (!c || !$('#browser')) return;
    const p = cv.bpath || '';
    const crumbs = [`<button class="link" data-bgo="">${esc(state.boards.find((b) => b.uid === cv.board)?.boardId || 'Board')}</button>`];
    let tiles = '', rows = '';
    if (p === '\u0000t' || p.startsWith('\u0000t/')) {
      crumbs.push('<button class="link" data-bgo="\u0000t">Teachers</button>');
      const tid = p.split('/')[1];
      if (!tid) tiles = c.teachers.map((t) => folderTile(t.name, `${t.files.length} file${t.files.length === 1 ? '' : 's'}`, `data-bgo="\u0000t/${t.id}"`, false)).join('');
      else {
        const t = c.teachers.find((x) => String(x.id) === tid);
        if (t) crumbs.push(`<span>${esc(t.name)}</span>`);
        rows = (t?.files || []).map((f) => `<tr><td><div class="row" style="gap:10px;flex-wrap:nowrap">${fileIcon(f.name)}<div><b>${esc(f.name)}</b><div class="muted small">${size(f.size)} · ${fmtTime(f.uploadedAt)}</div></div></div></td>
          <td class="small muted">From a phone</td><td class="actions"><button class="btn sm icon" data-dl="${f.id}" aria-label="Download ${esc(f.name)}" title="Download">${ic('download', 'sm')}</button></td></tr>`).join('');
      }
      if (!tiles && !rows) tiles = `<div style="grid-column:1/-1">${emptyState('No teacher uploads', 'Teachers upload from their phone with “Upload from phone” on the board.', 'teacher')}</div>`;
    } else {
      p.split('/').filter(Boolean).reduce((acc, part) => { const q = acc ? acc + '/' + part : part; crumbs.push(`<button class="link" data-bgo="${esc(q)}">${esc(part)}</button>`); return q; }, '');
      const kids = c.dirs.filter((d) => (p ? d.startsWith(p + '/') : true) && !d.slice(p ? p.length + 1 : 0).includes('/'));
      const count = (d) => c.items.filter((i) => i.folder === d || i.folder.startsWith(d + '/')).length;
      tiles = (p ? '' : folderTile('Teachers', `${c.teachers.reduce((a, t) => a + t.files.length, 0)} files`, 'data-bgo="\u0000t"', false, 'teacher')) +
        kids.map((d) => folderTile(d.split('/').pop(), `${count(d)} file${count(d) === 1 ? '' : 's'}`, `data-bgo="${esc(d)}"`, !p)).join('');
      rows = c.items.filter((i) => i.folder === p).map((i) => `<tr><td><div class="row" style="gap:10px;flex-wrap:nowrap">${fileIcon(i.name)}<div><b>${esc(i.name)}</b><div class="muted small">${size(i.size)} · ${fmtTime(i.assignedAt)}</div></div></div></td>
          <td>${stateCell(i)}</td><td class="actions"><button class="btn sm icon" data-dl="${i.fileId}" aria-label="Download ${esc(i.name)}" title="Download">${ic('download', 'sm')}</button></td></tr>`).join('');
      if (!kids.length && !rows && p) rows = '';
    }
    box.innerHTML = `<div class="row between browser-bar"><nav class="crumbs" aria-label="Folder path">${crumbs.join('<span class="muted">›</span>')}</nav>
        <span class="small ${c.online ? '' : 'muted'}"><span class="dot ${c.online ? 'on' : ''}"></span>${c.online ? 'Online' : 'Offline'}</span></div>
      ${tiles ? `<div class="ftiles">${tiles}</div>` : ''}${rows ? `<div class="table-wrap"><table><tr><th>File</th><th>On this board</th><th></th></tr>${rows}</table></div>` : (!tiles ? emptyState('This folder is empty', '', 'folder') : '')}`;
    $$('[data-bgo]', box).forEach((b) => (b.onclick = () => { cv.bpath = b.dataset.bgo; showBoard(box); }));
    $$('[data-dl]', box).forEach((b) => (b.onclick = () => download(`/api/files/${b.dataset.dl}/download`)));
  }
  showBrowser();
};

function folderTile(name, sub, attrs, subject, icon) {
  return `<button class="ftile ${subject ? 'subject' : ''}" ${attrs}><span class="fold" aria-hidden="true">${icon ? ic(icon) : ''}</span><b>${esc(name)}</b><span class="muted small">${esc(sub)}</span></button>`;
}

function putFile(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/files?name=' + encodeURIComponent(file.name));
    xhr.setRequestHeader('authorization', 'Bearer ' + state.token);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => {
      const d = (() => { try { return JSON.parse(xhr.responseText || '{}'); } catch { return {}; } })();
      if (xhr.status >= 300) reject(new Error(d.error || 'upload failed')); else resolve(d.id);
    };
    xhr.onerror = () => reject(new Error('network error'));
    xhr.send(file);
  });
}

async function deliveryDetails(assignmentId) {
  const list = await GET(`/api/assignments/${assignmentId}/status`).catch(fail);
  if (!list) return;
  modal(`<h2>Delivery status</h2><div class="table-wrap"><table><tr><th>Board</th><th>Status</th><th>Updated</th></tr>
    ${list.map((d) => `<tr><td><span class="dot ${d.online ? 'on' : ''}"></span>${esc(d.boardId)}</td><td>${stateCell(d)}</td><td class="small">${d.updatedAt ? ago(d.updatedAt) : '—'}</td></tr>`).join('') || emptyRow(3, 'No boards in this class yet', '', 'board')}
    </table></div><div class="modal-actions"><button class="btn" data-close>Close</button></div>`);
}

/** A one-field dialog. Resolves with the trimmed text, or null when cancelled. */
function promptBox(title, html, placeholder = '', value = '') {
  return new Promise((resolve) => {
    let done = false;
    modal(`<h2>${esc(title)}</h2><div class="form"><p class="muted small" style="margin:0">${html}</p><label>Name<input id="pv" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off"></label></div>
      <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">OK</button></div>`, (el, close) => {
      const inp = $('#pv', el); setTimeout(() => { inp.focus(); inp.select(); }, 30);
      const ok = () => { const v = inp.value.trim(); if (!v) return inp.focus(); done = true; close(); resolve(v); };
      $('#ok', el).onclick = ok;
      inp.onkeydown = (e) => { if (e.key === 'Enter') ok(); };
    }, () => { if (!done) resolve(null); });
  });
}

// ------------------------------------------------------------ pages: subjects of a group (master list + per-section mapping)
pages.subjects = async ([id], seq) => {
  await loadBase();
  const q = String(id || '').startsWith('c') ? 'classId=' + String(id).slice(1) : 'groupId=' + id;
  const [d, names] = await Promise.all([GET('/api/subjects?' + q), GET('/api/subjects/names')]);
  if (stale(seq)) return;
  const isGroup = d.owner.type === 'group';
  const sm = state.subjMap || (state.subjMap = {});
  if (!d.sections.some((x) => x.id === sm.section)) sm.section = d.sections[0]?.id;
  const sec = d.sections.find((x) => x.id === sm.section);
  const mapped = new Set(d.subjects.filter((x) => !sec?.off.includes(x.id)).map((x) => x.id));
  view.innerHTML = `
    <div class="head"><div><p class="small" style="margin:0 0 4px"><a href="#/classes">Classes</a> ›</p><h1>Subjects · ${esc(d.owner.name)}</h1>
      <p class="muted">${isGroup ? `The master list for all ${d.sections.length} section${d.sections.length === 1 ? '' : 's'} of ${esc(d.owner.name)}. Every subject is taught in every section unless you un-map it below.` : 'Subjects of this section. They appear as folders on its boards.'}</p></div></div>
    <div class="card"><h2>${isGroup ? 'Master list' : 'Subjects'}</h2>
      <div class="chips" id="master">${d.subjects.map((x) => `<span class="chip subj">${esc(x.name)}<span class="muted">${x.files ? ' · ' + x.files : ''}</span>
          <button class="link" data-ren="${x.id}" aria-label="Rename ${esc(x.name)}" title="Rename">${ic('edit', 'sm')}</button><button class="link" data-del="${x.id}" aria-label="Delete ${esc(x.name)}" title="Delete">${ic('x', 'sm')}</button></span>`).join('') || '<span class="muted small">No subjects yet.</span>'}</div>
      <div class="row mt"><input id="newSub" list="subNames" placeholder="e.g. Mathematics, Science, English" autocomplete="off" style="flex:1;min-width:0" aria-label="New subjects">
        <datalist id="subNames">${names.filter((n) => !d.subjects.some((x) => x.name.toLowerCase() === n.toLowerCase())).map((n) => `<option value="${esc(n)}">`).join('')}</datalist>
        <button class="btn primary" id="addSub">${ic('plus', 'sm')}Add</button></div>
      <p class="muted small">Add several at once with commas. Each subject is a folder on the boards${isGroup ? ' of every section where it is mapped' : ''}.</p>
    </div>
    ${isGroup ? `<div class="card mt"><div class="row between" style="margin-bottom:14px"><h2 style="margin:0">Map subjects to a section</h2>
        <label class="row" style="gap:8px">Section <select id="secSel">${d.sections.map((x) => `<option value="${x.id}" ${x.id === sm.section ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label></div>
      ${d.sections.length ? `<div class="mapgrid">
        <div><h3 class="maphead ok">Mapped subjects</h3><div class="maplist" id="onList"></div></div>
        <div><h3 class="maphead warn">Un-mapped subjects</h3><div class="maplist" id="offList"></div></div>
      </div>
      <p class="muted small">Click a subject to move it across. Un-mapped subjects don’t appear on that section’s boards.</p>
      <div class="row" style="justify-content:flex-end"><button class="btn primary" id="saveMap" disabled>Save (${esc(sec?.name || '')})</button></div>`
        : emptyState('No sections in this group', 'Add sections on the Classes page.', 'classes')}</div>` : ''}`;

  const add = async () => {
    const v = $('#newSub').value.trim(); if (!v) return $('#newSub').focus();
    try { await api('POST', '/api/subjects', { ...(isGroup ? { groupId: d.owner.id } : { classId: d.owner.id }), name: v }); toast('Added'); render(true); } catch (e) { fail(e); }
  };
  $('#addSub').onclick = add;
  $('#newSub').onkeydown = (e) => { if (e.key === 'Enter') add(); };
  $$('[data-ren]').forEach((b) => (b.onclick = async () => {
    const x = d.subjects.find((s) => s.id == b.dataset.ren);
    const name = await promptBox('Rename subject', 'The folder is renamed on every board.', '', x.name);
    if (!name || name === x.name) return;
    try { await api('PATCH', '/api/subjects/' + x.id, { name }); render(true); } catch (e) { fail(e); }
  }));
  $$('[data-del]').forEach((b) => (b.onclick = async () => {
    const x = d.subjects.find((s) => s.id == b.dataset.del);
    if (!await confirmBox('Delete subject?', `<b>${esc(x.name)}</b>, its folders${x.files ? ` and <b>${x.files} file${x.files === 1 ? '' : 's'}</b>` : ''} are removed from every board${isGroup ? ' in ' + esc(d.owner.name) : ''}.`, 'Delete subject', true)) return;
    try { await api('DELETE', '/api/subjects/' + x.id); render(true); } catch (e) { fail(e); }
  }));
  if (!isGroup || !sec) return;
  const draw = () => {
    const btn = (x, on) => `<button class="mapitem ${on ? 'on' : 'off'}" data-t="${x.id}">${esc(x.name)}</button>`;
    $('#onList').innerHTML = d.subjects.filter((x) => mapped.has(x.id)).map((x) => btn(x, true)).join('') || '<p class="muted small">None</p>';
    $('#offList').innerHTML = d.subjects.filter((x) => !mapped.has(x.id)).map((x) => btn(x, false)).join('') || '<p class="muted small">None. All subjects are taught here.</p>';
    $$('[data-t]').forEach((b) => (b.onclick = () => { const i = Number(b.dataset.t); mapped.has(i) ? mapped.delete(i) : mapped.add(i); $('#saveMap').disabled = false; draw(); }));
  };
  draw();
  $('#secSel').onchange = (e) => { sm.section = Number(e.target.value); render(true); };
  $('#saveMap').onclick = async () => {
    try { await api('PUT', `/api/classes/${sec.id}/subjects`, { mapped: [...mapped] }); toast(`Saved for ${sec.name}`); render(true); } catch (e) { fail(e); }
  };
};

// ------------------------------------------------------------ pages: teachers (phone uploads)
async function updateTeacherBadge() {
  try {
    const n = (await GET('/api/teachers')).filter((t) => t.isNew).length;
    const b = $('#teacherBadge'); b.textContent = n; b.classList.toggle('hidden', !n); b.title = `${n} new name(s) to check`;
  } catch {}
}

pages.teachers = async (_, seq) => {
  const [list, s] = await Promise.all([GET('/api/teachers'), GET('/api/settings')]);
  if (stale(seq)) return;
  const fresh = list.filter((t) => t.isNew);
  const totalFiles = list.reduce((a, t) => a + t.files, 0), totalBytes = list.reduce((a, t) => a + t.bytes, 0);
  view.innerHTML = `
    <div class="head"><div><h1>Teachers</h1><p class="muted">Teachers upload from their phone by scanning the QR code under <b>Upload from phone</b> in Gyan Smart Class.
      Each teacher's folder opens on every board. Files are kept ${s.teacherRetentionDays} days (<a href="#/settings">change</a>).</p></div>
      <button class="btn primary" id="addT">${ic('plus', 'sm')}Add names</button></div>
    ${fresh.length ? `<div class="banner warn">${ic('alert')}<span><b>${fresh.length} new name${fresh.length > 1 ? 's' : ''}</b> typed in by teachers. Check the spelling: rename to fix it, or rename to an existing name to merge the two folders.</span></div>` : ''}
    <div class="grid g4" style="margin-bottom:16px">
      <div class="card stat"><div class="si">${ic('teacher')}</div><div><div class="n">${list.length}</div><div class="l">Teachers in the list</div></div></div>
      <div class="card stat info"><div class="si">${ic('file')}</div><div><div class="n">${totalFiles}</div><div class="l">Files uploaded from phones</div></div></div>
      <div class="card stat"><div class="si">${ic('folder')}</div><div><div class="n">${size(totalBytes)}</div><div class="l">Storage used</div></div></div>
      <div class="card stat ${fresh.length ? 'warn' : ''}"><div class="si">${ic('alert')}</div><div><div class="n">${fresh.length}</div><div class="l">New names to check</div></div></div>
    </div>
    <div class="card flush table-wrap"><table><tr><th>Name</th><th>Files</th><th>Size</th><th>Last upload</th><th>Added</th><th></th></tr>
      ${list.map((t) => `<tr><td><b>${esc(t.name)}</b> ${t.isNew ? '<span class="chip warn">new, typed by teacher</span>' : ''}</td>
        <td>${t.files}</td><td class="small">${t.bytes ? size(t.bytes) : '—'}</td><td class="small">${t.lastUpload ? ago(t.lastUpload) : '<span class="muted">never</span>'}</td>
        <td class="small muted">${fmtTime(t.createdAt)}<div>${esc((t.createdBy || '').replace(/^phone@/, 'phone at '))}</div></td>
        <td class="actions">${t.isNew ? `<button class="btn sm" data-ok="${t.id}">${ic('check', 'sm')}Looks right</button> ` : ''}
          <button class="btn sm" data-files="${t.id}" ${t.files ? '' : 'disabled'}>${ic('folder', 'sm')}Files</button>
          <button class="btn sm" data-ren="${t.id}">Rename</button>
          <button class="btn sm icon danger" data-delt="${t.id}" aria-label="Remove ${esc(t.name)}" title="Remove">${ic('trash', 'sm')}</button></td></tr>`).join('') ||
        emptyRow(6, 'No teachers yet', 'Add the staff names now so teachers can pick theirs, or let them type it the first time they scan the QR.', 'teacher')}
    </table></div>`;
  updateTeacherBadge();
  const byId = (id) => list.find((t) => t.id == id);
  $('#addT').onclick = () => modal(`<h2>Add teacher names</h2><div class="form">
    <label>Names <span class="hint">One per line, or separated by commas</span><textarea id="names" placeholder="Mrs Anita Sharma&#10;Mr Rahul Verma"></textarea></label></div>
    <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Add</button></div>`, (el, close) => {
    $('#ok', el).onclick = async () => {
      try { const r = await api('POST', '/api/teachers', { names: $('#names', el).value }); close(); toast(`${r.added} name(s) added`); render(true); } catch (e) { fail(e); }
    };
  });
  $$('[data-ok]').forEach((b) => (b.onclick = () => busy(b, async () => { try { await api('PATCH', '/api/teachers/' + b.dataset.ok, { reviewed: true }); render(true); } catch (e) { fail(e); } })));
  $$('[data-ren]').forEach((b) => (b.onclick = () => {
    const t = byId(b.dataset.ren);
    modal(`<h2>Rename ${esc(t.name)}</h2><div class="form"><label>Name<input id="n" value="${esc(t.name)}" list="tnames"></label>
      <datalist id="tnames">${list.filter((x) => x.id !== t.id).map((x) => `<option value="${esc(x.name)}">`).join('')}</datalist>
      <p class="small muted" style="margin:0">Typing a name that already exists <b>merges</b> the two: all files move into that teacher's folder.</p></div>
      <div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="ok">Save</button></div>`, (el, close) => {
      $('#ok', el).onclick = async () => {
        try { const r = await api('PATCH', '/api/teachers/' + t.id, { name: $('#n', el).value }); close(); toast(r.merged ? 'Merged into the existing teacher' : 'Renamed'); render(true); } catch (e) { fail(e); }
      };
    });
  }));
  $$('[data-delt]').forEach((b) => (b.onclick = async () => {
    const t = byId(b.dataset.delt);
    if (!await confirmBox('Remove teacher?', `<b>${esc(t.name)}</b> is removed from the list${t.files ? ` and <b>${t.files} uploaded file(s) are deleted</b>` : ''}. This can't be undone.`, 'Remove', true)) return;
    try { await api('DELETE', '/api/teachers/' + t.id); toast('Teacher removed'); render(true); } catch (e) { fail(e); }
  }));
  $$('[data-files]').forEach((b) => (b.onclick = () => teacherFiles(byId(b.dataset.files))));
};

async function teacherFiles(t) {
  const files = await GET(`/api/teachers/${t.id}/files`).catch(fail);
  if (!files) return;
  modal(`<h2>${esc(t.name)}: files</h2><div class="table-wrap"><table><tr><th>File</th><th>Uploaded</th><th></th></tr>
    ${files.map((f) => `<tr><td>${esc(f.name)}<div class="muted small">${size(f.size)}</div></td>
      <td class="small">${fmtTime(f.uploadedAt)}${f.boardId ? `<div class="muted">at ${esc(f.boardId)}</div>` : ''}</td>
      <td class="actions"><button class="btn sm icon" data-tdl="${f.id}" aria-label="Download ${esc(f.name)}" title="Download">${ic('download', 'sm')}</button>
        <button class="btn sm icon danger" data-tdel="${f.id}" aria-label="Delete ${esc(f.name)}" title="Delete">${ic('trash', 'sm')}</button></td></tr>`).join('') ||
      emptyRow(3, 'No files', '', 'file')}</table></div>
    <div class="modal-actions"><button class="btn" data-close>Close</button></div>`, (el) => {
    $$('[data-tdl]', el).forEach((b) => (b.onclick = () => download(`/api/files/${b.dataset.tdl}/download`)));
    $$('[data-tdel]', el).forEach((b) => (b.onclick = async () => {
      if (!confirm('Delete this file from the teacher’s folder? It disappears from all boards.')) return;
      try { await api('DELETE', '/api/teacher-files/' + b.dataset.tdel); b.closest('tr').remove(); toast('File deleted'); if (state.route === 'teachers') render(true); } catch (e) { fail(e); }
    }));
  });
}

// ------------------------------------------------------------ pages: board app (remote updates)
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const UPDATE_STATE = {
  pending: ['', 'Queued'], downloading: ['info', 'Downloading'], ready: ['info', 'Downloaded'], waiting_tap: ['warn', 'Waiting for a tap'],
  needs_permission: ['warn', 'Needs permission'], installing: ['info', 'Installing…'], failed: ['bad', 'Failed'], done: ['ok', 'Updated'],
  manual: ['warn', 'Needs pendrive install'],
};
function updateChip(u, compact = false) {
  if (!u) return compact ? '<span class="chip">Not sent</span>' : '<span class="muted">—</span>';
  const [c, l] = UPDATE_STATE[u.state] || ['', u.state];
  return `<span class="chip ${c}">${esc(l)}${u.state === 'downloading' && u.progress ? ' ' + u.progress + '%' : ''}</span>`;
}
function updateDetail(u) {
  switch (u.state) {
    case 'pending': return u.online ? 'Starting download…' : 'Board is offline. Starts when it connects.';
    case 'ready': return u.mode === 'now' ? 'Installing in a moment' : u.mode === 'after' ? `Installs after ${clock(u.atMinute)}` : "Installs when the board isn't in use";
    case 'waiting_tap': return 'Android asks before installing on this board. Any teacher can tap “Install” on the banner in Gyan Smart Class.';
    case 'needs_permission': return 'Tap the banner in Gyan Smart Class on the board and allow “Install unknown apps” for Gyan Smart Class.';
    case 'installing': return 'The app restarts by itself in about 30 seconds.';
    case 'done': return `From ${esc(u.fromVersion || '?')}`;
    default: return esc(u.error || '');
  }
}
async function updateAppBadge() {
  try {
    const a = await GET('/api/releases/summary');
    const n = a.latest ? a.outdated + a.noUpdater : 0;
    const b = $('#appBadge'); b.textContent = n; b.classList.toggle('hidden', !n); b.title = `${n} board(s) on an older version`;
  } catch {}
}

pages.app = async ([relId], seq) => {
  const [d] = await Promise.all([GET('/api/releases'), loadBase()]);
  if (stale(seq)) return;
  const { releases, summary: sm, total } = d;
  const sel = releases.find((r) => String(r.id) === (relId || state.appRel)) ||
    releases.find((r) => Object.keys(r.rollout).length) || releases[0];
  const status = sel ? await GET(`/api/releases/${sel.id}/status`) : [];
  if (stale(seq)) return;
  const open = status.filter((x) => !['done', 'installing', 'manual'].includes(x.state)).length;
  view.innerHTML = `
    <div class="head"><div><h1>Board app</h1><p class="muted">Install new versions of <b>Gyan Smart Class</b> on the boards without a pendrive.</p></div>
      <div class="row"><button class="btn primary" id="upApk">${ic('upload', 'sm')}Upload new version</button><input type="file" id="apkInput" accept=".apk,application/vnd.android.package-archive" hidden></div></div>
    <div class="uploads" id="apkUploads"></div>
    ${sm.latest && sm.noUpdater ? `<div class="banner warn">${ic('alert')}<span><b>${sm.noUpdater} board${sm.noUpdater === 1 ? '' : 's'}</b> run an app that can't update itself yet. Install the latest version on ${sm.noUpdater === 1 ? 'it' : 'them'} once from a pendrive
      (<a href="#" id="dlLatest">download the APK</a>). After that, every update is remote.</span></div>` : ''}
    <div class="grid g4" style="margin-bottom:16px">
      <div class="card stat info"><div class="si">${ic('package')}</div><div><div class="n">${sm.latest ? esc(sm.latest.versionName) : '—'}</div><div class="l">${sm.latest ? `Latest version · build ${sm.latest.versionCode}` : 'No version uploaded yet'}</div></div></div>
      <div class="card stat ${sm.latest && sm.upToDate === total ? '' : ''}"><div class="si">${ic('check')}</div><div><div class="n">${sm.latest ? sm.upToDate : '—'}<small> / ${total}</small></div><div class="l">Boards up to date</div></div></div>
      <div class="card stat ${sm.outdated ? 'warn' : ''}"><div class="si">${ic('refresh')}</div><div><div class="n">${sm.latest ? sm.outdated : '—'}</div><div class="l">On an older version</div></div></div>
      <div class="card stat ${sm.latest && sm.noUpdater ? 'warn' : ''}"><div class="si">${ic('download')}</div><div><div class="n">${sm.latest ? sm.noUpdater : '—'}</div><div class="l">Need one pendrive install</div></div></div>
    </div>
    <div class="card flush table-wrap"><h2>Versions</h2><table><tr><th>Version</th><th>Uploaded</th><th>Size</th><th>Boards on it</th><th>Rollout</th><th></th></tr>
      ${releases.map((r, i) => {
        const ro = r.rollout, inFlight = Object.entries(ro).filter(([k]) => !['done', 'manual'].includes(k)).reduce((a, [, n]) => a + n, 0);
        return `<tr class="${sel && sel.id === r.id ? 'sel' : ''}"><td><b>${esc(r.versionName)}</b> <span class="muted small">build ${r.versionCode}</span> ${i === 0 ? '<span class="chip ok">latest</span>' : ''}</td>
        <td class="small">${fmtTime(r.uploadedAt)}<div class="muted">${esc(r.uploadedBy || '')}</div></td><td class="small">${size(r.size)}</td><td>${r.boardsOnIt}</td>
        <td class="small">${Object.keys(ro).length ? `${ro.done || 0} updated${inFlight ? ` · ${inFlight} in progress` : ''}${ro.failed ? ` · <span style="color:var(--bad)">${ro.failed} failed</span>` : ''}` : '<span class="muted">not sent</span>'}</td>
        <td class="actions">${i === 0 ? `<button class="btn sm primary" data-roll="${r.id}">${ic('send', 'sm')}Update boards…</button> ` : ''}
          <button class="btn sm" data-show="${r.id}">Status</button>
          <button class="btn sm icon" data-dlr="${r.id}" aria-label="Download version ${esc(r.versionName)}" title="Download APK">${ic('download', 'sm')}</button>
          <button class="btn sm icon danger" data-delr="${r.id}" aria-label="Delete version ${esc(r.versionName)}" title="Delete">${ic('trash', 'sm')}</button></td></tr>`;
      }).join('') || emptyRow(6, 'No version uploaded yet', 'Build the app (see the README), then click <b>Upload new version</b>. The build number must be higher than the one on the boards.', 'package')}
    </table></div>
    ${sel ? `<div class="card flush mt table-wrap"><div class="card-head"><h2>Rollout of ${esc(sel.versionName)} <span class="muted small">build ${sel.versionCode}</span></h2>
      ${open ? `<button class="btn sm danger" id="cancelAll">Cancel ${open} pending</button>` : ''}</div>
      <table><tr><th>Board</th><th>Status</th><th>Detail</th><th>Updated</th><th></th></tr>
      ${status.map((x) => `<tr><td style="white-space:nowrap"><span class="dot ${x.online ? 'on' : ''}"></span><a href="#/board/${x.uid}"><b>${esc(x.boardId)}</b></a>
          <div class="muted small">${esc(x.className || 'No class')} · ${esc(x.agentVersion || '?')}${x.deviceOwner ? ' · Device Owner' : ''}</div></td>
        <td style="white-space:nowrap">${updateChip(x)}${x.state === 'downloading' ? `<div class="progress" style="margin-top:4px;width:120px"><span style="width:${x.progress}%"></span></div>` : ''}</td>
        <td class="small" style="max-width:360px">${updateDetail(x)}</td><td class="small">${ago(x.updatedAt)}</td>
        <td>${['done', 'installing'].includes(x.state) ? '' : `<button class="btn sm" data-cancel="${x.uid}">Cancel</button>`}</td></tr>`).join('') ||
        emptyRow(5, 'Not sent to any board yet', sel === releases[0] ? 'Click <b>Update boards…</b> and start with one test board.' : '', 'send')}
      </table></div>` : ''}
    <div class="card mt"><h2>How updates install</h2><ol class="steps small">
      <li>The board downloads the new version in the background and checks it: same app, same signing key, newer build, intact file.</li>
      <li><b>Device Owner boards</b> (laptop setup) install it silently at the time you chose.</li>
      <li><b>Other boards</b>: Android may ask first. A banner appears in Gyan Smart Class and any teacher can tap <b>Install</b>. On Android 12 and newer, later updates are usually silent.</li>
      <li>The app restarts by itself in about 30 seconds. The web filter comes back on automatically.</li></ol></div>`;

  const input = $('#apkInput');
  $('#upApk').onclick = () => input.click();
  input.onchange = () => { if (input.files[0]) uploadApk(input.files[0]); input.value = ''; };
  if ($('#dlLatest')) $('#dlLatest').onclick = (e) => { e.preventDefault(); download('/api/releases/latest/download'); };
  const byId = (id) => releases.find((r) => r.id == id);
  $$('[data-roll]').forEach((b) => (b.onclick = () => rolloutDialog(byId(b.dataset.roll))));
  $$('[data-show]').forEach((b) => (b.onclick = () => { state.appRel = b.dataset.show; render(true); }));
  $$('[data-dlr]').forEach((b) => (b.onclick = () => download(`/api/releases/${b.dataset.dlr}/download`)));
  $$('[data-delr]').forEach((b) => (b.onclick = async () => {
    const r = byId(b.dataset.delr);
    if (!await confirmBox('Delete this version?', `<b>${esc(r.versionName)}</b> (build ${r.versionCode}) is removed from the server and any update to it that hasn't installed yet is cancelled. Boards that already have it keep it.`, 'Delete', true)) return;
    try { await api('DELETE', '/api/releases/' + r.id); toast('Version deleted'); state.appRel = null; render(true); } catch (e) { fail(e); }
  }));
  $$('[data-cancel]').forEach((b) => (b.onclick = () => busy(b, async () => {
    try { await api('POST', `/api/releases/${sel.id}/cancel`, { uid: b.dataset.cancel }); toast('Update cancelled for this board'); render(true); } catch (e) { fail(e); }
  })));
  if ($('#cancelAll')) $('#cancelAll').onclick = async () => {
    if (!await confirmBox('Cancel pending updates?', `${open} board(s) won't install <b>${esc(sel.versionName)}</b>. Boards that already updated keep the new version.`, 'Cancel updates', true)) return;
    try { const r = await api('POST', `/api/releases/${sel.id}/cancel`, {}); toast(`${r.cancelled} update(s) cancelled`); render(true); } catch (e) { fail(e); }
  };
};

function uploadApk(file) {
  const box = $('#apkUploads');
  const row = document.createElement('div');
  row.className = 'upload-row card';
  row.innerHTML = `<div class="row between small"><span>${ic('file', 'sm')} ${esc(file.name)} <span class="muted">${size(file.size)}</span></span><b class="pct">0%</b></div><div class="progress" role="progressbar" aria-label="Uploading ${esc(file.name)}"><span style="width:0"></span></div>`;
  box.append(row);
  const xhr = new XMLHttpRequest();
  xhr.open('PUT', '/api/releases');
  xhr.setRequestHeader('authorization', 'Bearer ' + state.token);
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) { const p = Math.round((e.loaded / e.total) * 100); $('span', row.lastChild).style.width = p + '%'; $('.pct', row).textContent = p < 100 ? p + '%' : 'Checking…'; } };
  xhr.onload = () => {
    const d = JSON.parse(xhr.responseText || '{}');
    row.remove();
    if (xhr.status >= 300) { toast(d.error || 'Upload failed', true); return; }
    toast(`Version ${d.versionName} (build ${d.versionCode}) uploaded`);
    if (d.warning) toast(d.warning, true);
    state.appRel = String(d.id);
    render(true);
    updateAppBadge();
  };
  xhr.onerror = () => { row.remove(); toast('Upload failed: check the connection', true); };
  xhr.send(file);
}

function rolloutDialog(r) {
  const tried = r.boardsOnIt > 0 || (r.rollout.done || 0) > 0;
  modal(`<h2>Update boards to ${esc(r.versionName)}</h2><div class="form">
    <div><div class="small" style="margin-bottom:6px;font-weight:600">Boards</div>${targetPicker()}</div>
    <div id="firstWarn"></div>
    <fieldset class="radios"><legend class="small" style="font-weight:600;margin-bottom:6px">When to install</legend>
      <label class="check"><input type="radio" name="when" value="idle" checked> <span><b>When the board isn't in use</b> (recommended)<div class="hint">Screen off, or on the home screen for 10 minutes. Never interrupts a lesson.</div></span></label>
      <label class="check"><input type="radio" name="when" value="after"> <span><b>After school</b> at <input id="at" type="time" value="16:00" aria-label="Install after" style="width:auto;display:inline-block;padding:4px 8px"></span></label>
      <label class="check"><input type="radio" name="when" value="now"> <span><b>Now</b><div class="hint">Closes whatever is on screen for about 30 seconds.</div></span></label>
    </fieldset>
    <p class="small muted" style="margin:0">Boards already on this version are skipped. Where Android asks before installing, a banner appears in Gyan Smart Class and any teacher can tap <b>Install</b>.</p>
    </div><div class="modal-actions"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go">${ic('send', 'sm')}Update boards</button></div>`, (el, close) => {
    bindPicker(el, (uids) => {
      const many = !tried && uids.size > 1;
      $('#firstWarn', el).innerHTML = many ? `<div class="banner warn" style="margin:0">${ic('alert')}<span>No board has this version yet. Update <b>one test board</b> first and check it works: Android can't go back to an older version without setting the board up again.</span></div>` : '';
      $('#go', el).innerHTML = `${ic('send', 'sm')}${many ? `Update ${uids.size} boards anyway` : uids.size ? `Update ${uids.size} board${uids.size === 1 ? '' : 's'}` : 'Update boards'}`;
    });
    $('#at', el).onfocus = () => { $('input[value=after]', el).checked = true; };
    $('#go', el).onclick = async () => {
      const targets = needTargets(el); if (!targets) return;
      const mode = $('input[name=when]:checked', el).value;
      try {
        const res = await api('POST', `/api/releases/${r.id}/rollout`, { targets, mode, at: $('#at', el).value });
        close();
        toast(`${res.queued} board(s) will update${res.upToDate ? ` · ${res.upToDate} already up to date` : ''}`);
        if (res.manual) toast(`${res.manual} board(s) need this version installed once from a pendrive`, true);
        state.appRel = String(r.id); render(true); updateAppBadge();
      } catch (e) { fail(e); }
    };
  });
}

// ------------------------------------------------------------ pages: activity
pages.activity = async (_, seq) => {
  await loadBase();
  const f = state.actFilter || { range: '7d', type: '', classId: '', uid: '', q: '' };
  const r = dayRange(f.range);
  const qs = new URLSearchParams({ from: r.from, to: r.to, limit: 1000, ...(f.type && { type: f.type }), ...(f.classId && { classId: f.classId }), ...(f.uid && { uid: f.uid }), ...(f.q && { q: f.q }) });
  const ev = await GET('/api/events?' + qs);
  if (stale(seq)) return;
  view.innerHTML = `
    <div class="head"><div><h1>Activity</h1><p class="muted">Everything boards reported: files, USB drives, blocked sites, installs, power, tampering.</p></div>
      <button class="btn" id="csv">${ic('download','sm')}Export CSV</button></div>
    <div class="row" style="margin-bottom:12px">${rangeSeg(f.range)}
      <select id="type"><option value="">All events</option>${Object.entries(EVENT_LABEL).map(([k, l]) => `<option value="${k}" ${f.type === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select id="cls"><option value="">All classes</option>${state.classes.map((c) => `<option value="${c.id}" ${f.classId == c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
      <select id="board"><option value="">All boards</option>${state.boards.map((b) => `<option value="${b.uid}" ${f.uid === b.uid ? 'selected' : ''}>${esc(b.boardId)}</option>`).join('')}</select>
      <input id="q" placeholder="Search file name, site, app" value="${esc(f.q)}"></div>
    <div class="card flush table-wrap"><table><tr><th>Time</th><th>Board</th><th>Class</th><th>Event</th><th>Detail</th></tr>
      ${ev.map((e) => `<tr><td class="small" style="white-space:nowrap">${fmtTime(e.ts)}</td><td><a href="#/board/${e.uid}/activity">${esc(e.boardId)}</a></td><td class="small">${esc(e.className || '')}</td>
      <td>${evChip(e.type)}</td><td class="small mono" style="word-break:break-all">${esc(e.detail || '')}${e.package ? ` <span class="muted">(${esc(e.package)})</span>` : ''}</td></tr>`).join('') ||
      emptyRow(5, 'No events match', 'Try a longer period or clear the filters.', 'activity')}</table></div>`;
  const set = (k, v) => { state.actFilter = { ...f, [k]: v }; render(true); };
  $$('#range button').forEach((b) => (b.onclick = () => set('range', b.dataset.k)));
  $('#type').onchange = (e) => set('type', e.target.value);
  $('#cls').onchange = (e) => set('classId', e.target.value);
  $('#board').onchange = (e) => set('uid', e.target.value);
  $('#q').onchange = (e) => set('q', e.target.value);
  $('#csv').onclick = () => download('/api/export/events.csv?' + qs);
};

// ------------------------------------------------------------ pages: reports & audit
pages.reports = async (_, seq) => {
  await loadBase();
  const f = state.repFilter || { range: '7d', classId: '' };
  const r = dayRange(f.range);
  const [sum, audit] = await Promise.all([GET(`/api/usage/summary?from=${r.from}&to=${r.to}${f.classId ? '&classId=' + f.classId : ''}`), GET('/api/audit?limit=300')]);
  if (stale(seq)) return;
  view.innerHTML = `
    <div class="head"><div><h1>Reports &amp; audit</h1></div>
      <div class="row">${rangeSeg(f.range)}<select id="cls"><option value="">All classes</option>${state.classes.map((c) => `<option value="${c.id}" ${f.classId == c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div></div>
    <div class="grid g2">
      <div class="card"><h2>App usage</h2>${bars(sum.apps.slice(0, 15), { label: (x) => x.label || x.package, value: (x) => x.ms, sub: (x) => `${x.package} · ${x.boards} boards` })}</div>
      <div class="card"><h2>Screen time per board</h2>${bars(sum.boards, { label: (x) => x.boardId, value: (x) => x.ms })}</div>
    </div>
    <div class="card mt"><h2>Export for auditing</h2><div class="row">
      <button class="btn" id="eu">Usage sessions (CSV)</button><button class="btn" id="ee">All events (CSV)</button><button class="btn" id="ea">Handler actions (CSV)</button></div>
      <p class="muted small">Exports use the period and class selected above. Each record keeps the class the board belonged to <i>at that time</i>.</p></div>
    <div class="card flush mt table-wrap"><h2>Handler actions</h2><table><tr><th>Time</th><th>Handler</th><th>Action</th><th>Target</th><th>Detail</th></tr>
      ${audit.map((a) => `<tr><td class="small" style="white-space:nowrap">${fmtTime(a.ts)}</td><td>${esc(a.actor)}</td><td><span class="chip">${esc(a.action.replace(/_/g, ' '))}</span></td>
      <td class="small">${esc(a.target || '')}</td><td class="small muted" style="word-break:break-word">${esc(a.detail || '')}</td></tr>`).join('')}</table></div>`;
  const set = (k, v) => { state.repFilter = { ...f, [k]: v }; render(true); };
  $$('#range button').forEach((b) => (b.onclick = () => set('range', b.dataset.k)));
  $('#cls').onchange = (e) => set('classId', e.target.value);
  const q = `from=${r.from}&to=${r.to}${f.classId ? '&classId=' + f.classId : ''}`;
  $('#eu').onclick = () => download('/api/export/usage.csv?' + q);
  $('#ee').onclick = () => download('/api/export/events.csv?' + q);
  $('#ea').onclick = () => download('/api/export/audit.csv');
};

// ------------------------------------------------------------ pages: settings
pages.settings = async (_, seq) => {
  const [s, users, app] = await Promise.all([GET('/api/settings'), GET('/api/users'), GET('/api/releases/summary')]);
  if (stale(seq)) return;
  view.innerHTML = `
    <div class="head"><div><h1>Settings</h1></div></div>
    <div class="grid g2">
      <div class="card"><h2>Set up a new board</h2>
        <ol class="steps small">
          <li>On the board, open the web browser and go to <b class="mono">${esc(s.publicUrl.replace(/^https?:\/\//, ''))}/app</b>. The app downloads. Tap it and install (allow "unknown apps" if Android asks).</li>
          <li>Open <b>Gyan Smart Class</b>. Type the <b>handler PIN</b> (below), then the <b>Board ID</b>, and pick the <b>Class</b>.</li>
          <li>Tap each permission button until all show ✓. The board appears under <a href="#/boards">Boards</a>.</li>
        </ol>
        <div class="row mt"><button class="btn primary" id="latestApk" ${app.latest ? '' : 'disabled title="Upload the board app on the Board app page first"'}>${ic('download', 'sm')}Download board app${app.latest ? ` (${esc(app.latest.versionName)})` : ''}</button>
          <button class="btn" id="copyAppLink" ${app.latest ? '' : 'disabled'}>${ic('copy', 'sm')}Copy download link</button></div>
        ${app.latest ? '<p class="muted small">No pendrive needed. If a board can’t open the link, download the file here and copy it to a pendrive.</p>' : '<p class="muted small">Upload the board app on the <a href="#/app">Board app</a> page first.</p>'}
        <dl class="kv mt"><dt>School server</dt><dd class="mono">${esc(s.publicUrl)}</dd></dl>
      </div>
      <div class="card"><h2>Handler PIN</h2>
        <p class="muted small">Typed on a board to set it up, to reopen setup later, and to re-register an existing Board ID. Keep it from teachers and students. Changing it doesn't affect boards already set up.</p>
        <div class="row"><span class="secret">${esc(s.agentPin)}</span></div>
        <div class="row mt"><input id="pin" aria-label="New PIN" placeholder="New PIN (4–8 digits)" inputmode="numeric" maxlength="8" autocomplete="off"><button class="btn" id="savePin">${ic('lock', 'sm')}Change PIN</button></div>
      </div>
      <div class="card"><h2>Board brands</h2>
        <p class="muted small">The brand list shown when setting up a board. A brand typed there under “Other…” is added here automatically.</p>
        <div class="chips" id="brandChips">${s.brands.map((x, i) => `<span class="chip">${esc(x)} <button class="link" data-rmbrand="${i}" aria-label="Remove ${esc(x)}">${ic('x', 'sm')}</button></span>`).join('') || '<span class="muted small">No brands yet.</span>'}</div>
        <div class="row mt"><input id="newBrand" aria-label="New brand" placeholder="e.g. Teachmint, BenQ" autocomplete="off"><button class="btn" id="addBrand">${ic('plus', 'sm')}Add</button></div>
        <p class="muted small">Removing a brand from the list doesn't change boards already set to it.</p>
      </div>
      <div class="card"><h2>Server</h2><div class="form">
        <label>Public address (what boards connect to)<input id="url" value="${esc(s.publicUrl)}" placeholder="https://boards.myschool.in"></label>
        <label>Keep usage & activity history for (days)<input id="ret" type="number" value="${s.retentionDays}"></label>
        <label>Keep teachers' phone uploads for (days) <span class="hint">Older files are deleted automatically</span><input id="tret" type="number" min="1" value="${s.teacherRetentionDays}"></label>
        <label>Boards upload usage every (seconds)<input id="upl" type="number" value="${s.uploadIntervalSec}"></label>
        <label class="check"><input type="checkbox" id="strict" ${s.strictIp ? 'checked' : ''}> Strict mode: also block the IP addresses of blocked sites</label>
        <p class="muted small" style="margin:0">Strict mode stops access by typing an IP address. Large sites share IPs with other services (e.g. YouTube and Google), so test before enabling.</p>
        <div><button class="btn primary" id="saveSrv">Save</button></div></div></div>
      <div class="card"><h2>Handlers</h2>
        <table>${users.map((u) => `<tr><td><b>${esc(u.username)}</b></td><td class="small muted">since ${fmtTime(u.createdAt)}</td><td>${u.username === state.user ? '<span class="chip">you</span>' : `<button class="btn sm danger" data-deluser="${u.id}">Remove</button>`}</td></tr>`).join('')}</table>
        <h3 class="mt" style="margin-top:20px">Add a handler</h3>
        <p class="muted small" style="margin:0 0 8px">They sign in with “Sign in with Google” using this account. Only @${esc(s.googleDomain || 'gmail.com')} accounts.</p>
        <div class="row" style="align-items:flex-end"><label style="flex:1">Google email<input id="ge" type="email" placeholder="name@${esc(s.googleDomain || 'gmail.com')}" autocomplete="off"></label><button class="btn" id="addGoogle">${ic('plus', 'sm')}Add</button></div>
      </div>
    </div>`;
  $('#latestApk').onclick = () => download('/api/releases/latest/download');
  $('#addGoogle').onclick = async () => { try { await api('POST', '/api/users', { googleEmail: $('#ge').value }); toast('Handler added. They can now sign in with Google.'); render(true); } catch (e) { fail(e); } };
  const saveBrands = async (list, msg) => { try { await api('PATCH', '/api/settings', { brands: list }); toast(msg); render(true); } catch (e) { fail(e); } };
  $('#addBrand').onclick = () => {
    const add = $('#newBrand').value.split(',').map((x) => x.trim()).filter(Boolean);
    if (add.length) saveBrands([...s.brands, ...add], add.length === 1 ? 'Brand added' : 'Brands added');
  };
  $('#newBrand').onkeydown = (e) => { if (e.key === 'Enter') $('#addBrand').click(); };
  $$('[data-rmbrand]').forEach((b) => (b.onclick = () => saveBrands(s.brands.filter((_, i) => i != b.dataset.rmbrand), 'Brand removed')));
  $('#copyAppLink').onclick = async () => {
    const link = s.publicUrl + '/app';
    try { await navigator.clipboard.writeText(link); toast('Copied: ' + link); } catch { toast(link); }
  };
  $('#savePin').onclick = async () => { if (!/^[0-9]{4,8}$/.test($('#pin').value)) { toast('The PIN must be 4 to 8 digits', true); return; } try { await api('PATCH', '/api/settings', { agentPin: $('#pin').value }); toast('PIN changed on all boards'); render(true); } catch (e) { fail(e); } };
  $('#saveSrv').onclick = async () => {
    try { await api('PATCH', '/api/settings', { publicUrl: $('#url').value, retentionDays: Number($('#ret').value), teacherRetentionDays: Number($('#tret').value), uploadIntervalSec: Number($('#upl').value), strictIp: $('#strict').checked }); toast('Saved'); render(true); } catch (e) { fail(e); }
  };
  $$('[data-deluser]').forEach((b) => (b.onclick = async () => {
    const u = users.find((x) => x.id == b.dataset.deluser);
    if (!await confirmBox('Remove handler?', `<b>${esc(u?.username)}</b> will no longer be able to sign in.`, 'Remove', true)) return;
    try { await api('DELETE', '/api/users/' + b.dataset.deluser); toast('Handler removed'); render(true); } catch (e) { fail(e); }
  }));
};

// ------------------------------------------------------------ auth
function showLogin(error) {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#loginError').textContent = typeof error === 'string' ? error : '';
  $('#googleBtn').focus();
}
function logout() {
  if (state.token) fetch('/api/logout', { method: 'POST', headers: { authorization: 'Bearer ' + state.token } }).catch(() => {});
  state.token = null;
  localStorage.removeItem('ng_token');
  const ws = state.ws; state.ws = null; try { ws?.close(); } catch {}
  showLogin();
}
async function start() {
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#who').textContent = state.user || '';
  $('#avatar').textContent = (state.user || '?').slice(0, 1);
  connectLive();
  render();
  updateTeacherBadge();
  updateAppBadge();
}
$('#logout').onclick = logout;
setInterval(() => { if (state.route === 'overview' || state.route === 'boards') render(true); }, 60000); // refresh "x min ago"

// Back from Google sign-in: the server put the session (or the reason it refused) in the URL fragment.
{
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.get('login-token')) {
    state.token = h.get('login-token'); state.user = h.get('user') || '';
    localStorage.setItem('ng_token', state.token); localStorage.setItem('ng_user', state.user);
  }
  if (h.get('login-token') || h.get('login-error')) history.replaceState(null, '', location.pathname + '#/overview');
  if (h.get('login-error')) { state.token = null; localStorage.removeItem('ng_token'); showLogin(h.get('login-error')); }
  else if (state.token) GET('/api/me').then(start).catch(() => showLogin()); else showLogin();
}
