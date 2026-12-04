// Simulated interactive panel: speaks the exact same protocol as the Android agent.
// Usage: node tools/sim-board.mjs <serverUrl> <enrollCode> <boardId> [className] [--replace PIN]
import crypto from 'node:crypto';
import WebSocket from 'ws';

const [server = 'http://localhost:8080', code, boardId = 'SIM-01', className] = process.argv.slice(2);
const replaceIdx = process.argv.indexOf('--replace');
const pin = replaceIdx > 0 ? process.argv[replaceIdx + 1] : null;
const log = (...a) => console.log(`[${boardId}]`, ...a);
const uuid = () => crypto.randomUUID();

async function post(path, body) {
  const r = await fetch(server + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) throw new Error(`${r.status} ${d.error}`);
  return d;
}

const info = await post('/api/agent/setup-info', { enrollCode: code });
const cls = info.classes.find((c) => c.name === className);
const check = await post('/api/agent/check-id', { enrollCode: code, boardId });
log('check-id:', JSON.stringify(check));
const enr = await post('/api/agent/enroll', {
  enrollCode: code, boardId, classId: cls?.id, location: 'Sim room', replace: !!pin, pin,
  info: { manufacturer: 'SimCorp', model: 'SmartBoard 75', androidVersion: '11', sdk: 30, agentVersion: '2.0.0-sim' },
});
log('enrolled uid', enr.uid);

const APPS = [['com.android.chrome', 'Chrome'], ['cn.wps.moffice_eng', 'WPS Office'], ['com.example.whiteboard', 'Whiteboard'], ['com.google.android.youtube', 'YouTube']];
let policy = null;
const local = new Map(); // assignmentId -> item

const ws = new WebSocket(server.replace(/^http/, 'ws') + '/ws/agent', { headers: { authorization: `Board ${enr.uid}:${enr.key}` } });
const send = (m) => ws.send(JSON.stringify(m));

ws.on('open', () => {
  log('connected');
  send({ t: 'hello', info: { manufacturer: 'SimCorp', model: 'SmartBoard 75', androidVersion: '11', sdk: 30, agentVersion: '2.0.0-sim' }, policyVersion: null, contentVersion: null });
  // a morning of usage
  const now = Date.now();
  let t = now - 3 * 3600_000;
  const sessions = [];
  for (let i = 0; i < 12; i++) {
    const [pkg, label] = APPS[i % APPS.length];
    const len = (5 + Math.random() * 20) * 60_000;
    sessions.push({ uid: `${pkg}@${Math.round(t)}`, package: pkg, label, start: Math.round(t), end: Math.round(t + len) });
    t += len + 60_000;
  }
  const events = [
    { uid: uuid(), ts: now - 3 * 3600_000, type: 'boot' },
    { uid: uuid(), ts: now - 2 * 3600_000, type: 'usb_mounted', detail: '/storage/1A2B-3C4D (SanDisk)' },
    { uid: uuid(), ts: now - 2 * 3600_000 + 5000, type: 'file_open', detail: '/storage/1A2B-3C4D/notes/chapter3.pdf', package: 'cn.wps.moffice_eng' },
    { uid: uuid(), ts: now - 3600_000, type: 'file_create', detail: '/sdcard/Download/game.apk' },
    { uid: uuid(), ts: now - 1800_000, type: 'app_installed', package: 'com.fun.game', detail: 'Fun Game 1.2' },
  ];
  const id = uuid();
  send({ t: 'batch', id, sessions, events });
  status();
});

let app = 0;
function status() {
  const [pkg, label] = APPS[app++ % APPS.length];
  send({ t: 'status', status: { currentApp: pkg, currentLabel: label, screenOn: true, filterActive: true, alwaysOn: true, lockdown: false,
    perms: { usage: true, files: true, overlay: true, battery: true, vpn: true }, storageFree: 18e9, storageTotal: 32e9, otherVpn: false } });
}
const statusTimer = setInterval(status, 4000);

function isBlocked(host) {
  const parts = host.split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    const d = parts.slice(i).join('.');
    if (policy.allow.includes(d)) return false;
    if (policy.block.includes(d)) return true;
  }
  return false;
}

ws.on('message', async (data) => {
  const m = JSON.parse(data);
  if (m.t === 'ack') return log('batch acked');
  if (m.t === 'policy') {
    policy = m;
    log(`policy v${m.version}: ${m.block.length} blocked, ${m.allow.length} allowed, identity=${JSON.stringify(m.board)}`);
    send({ t: 'policy_applied', version: m.version });
    for (const host of ['www.youtube.com', 'm.youtube.com', 'khanacademy.org', 'dns.google']) {
      if (isBlocked(host)) send({ t: 'batch', id: uuid(), sessions: [], events: [{ uid: uuid(), ts: Date.now(), type: 'blocked_site', detail: host, package: 'com.android.chrome' }] });
    }
  }
  if (m.t === 'content') {
    log(`content v${m.version}: ${m.items.length} items`);
    const want = new Set(m.items.map((i) => i.assignmentId));
    for (const id of local.keys()) if (!want.has(id)) { local.delete(id); log('deleted local assignment', id); }
    for (const it of m.items) {
      if (local.has(it.assignmentId)) continue;
      send({ t: 'content_status', items: [{ assignmentId: it.assignmentId, state: 'downloading', progress: 0 }] });
      // fetch first half then resume with Range, to exercise resumable downloads
      const auth = { authorization: `Board ${enr.uid}:${enr.key}` };
      const half = Math.floor(it.size / 2);
      const a = await fetch(`${server}/api/agent/files/${it.fileId}`, { headers: { ...auth, range: `bytes=0-${half - 1}` } });
      const p1 = Buffer.from(await a.arrayBuffer());
      send({ t: 'content_status', items: [{ assignmentId: it.assignmentId, state: 'downloading', progress: 50 }] });
      const b = await fetch(`${server}/api/agent/files/${it.fileId}`, { headers: { ...auth, range: `bytes=${half}-` } });
      const p2 = Buffer.from(await b.arrayBuffer());
      const sha = crypto.createHash('sha256').update(Buffer.concat([p1, p2])).digest('hex');
      const ok = sha === it.sha256 && a.status === 206 && b.status === 206;
      log(`downloaded ${it.name} into "${it.folder}" (${a.status}/${b.status}) sha ok=${ok}`);
      local.set(it.assignmentId, it);
      send({ t: 'content_status', items: [{ assignmentId: it.assignmentId, state: ok ? 'ready' : 'failed', progress: 100, error: ok ? null : 'checksum mismatch' }] });
    }
    send({ t: 'content_applied', version: m.version });
  }
  if (m.t === 'cmd') {
    log('command', m.type, JSON.stringify(m.payload));
    send({ t: 'cmd_result', id: m.id, ok: true, message: `sim executed ${m.type}` });
  }
});
ws.on('close', (c, r) => { log('closed', c, r.toString()); clearInterval(statusTimer); process.exit(0); });
ws.on('error', (e) => log('error', e.message));
