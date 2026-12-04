// Real-time push: every board keeps one WebSocket open to the server; the server pushes
// policy / content / commands the moment something changes. Dashboards also get live updates.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { effectivePolicy, effectiveContent } from './policy.js';

const PING_MS = 60_000;
const MAX_BATCH = 2000;

export class Hub {
  constructor(db, { authBoard, authAdmin }) {
    this.db = db;
    this.authBoard = authBoard;
    this.authAdmin = authAdmin;
    this.agents = new Map(); // board uid -> ws
    this.admins = new Set();
    this.hooks = {}; // set by the server: onHello(uid, boardBefore), onUpdateStatus(uid, msg)
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, perMessageDeflate: { threshold: 1024 } });
    this.stmt = {
      board: db.prepare('SELECT * FROM boards WHERE uid = ?'),
      seen: db.prepare('UPDATE boards SET last_seen = ? WHERE uid = ?'),
      status: db.prepare('UPDATE boards SET last_seen = ?, status_json = ? WHERE uid = ?'),
      info: db.prepare(`UPDATE boards SET last_seen = ?, manufacturer = ?, model = ?, android_version = ?, sdk = ?,
                        agent_version = ?, agent_build = ?, device_owner = ? WHERE uid = ?`),
      session: db.prepare(`INSERT OR IGNORE INTO usage_sessions(board_uid, class_id, uid, package, label, start_ts, end_ts)
                           VALUES(?, ?, ?, ?, ?, ?, ?)`),
      event: db.prepare(`INSERT OR IGNORE INTO events(board_uid, class_id, uid, ts, type, package, detail)
                         VALUES(?, ?, ?, ?, ?, ?, ?)`),
      delivery: db.prepare(`INSERT INTO delivery(assignment_id, board_uid, state, progress, error, updated_at)
                            SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM assignments WHERE id = ?)
                            ON CONFLICT(assignment_id, board_uid) DO UPDATE SET state = excluded.state,
                            progress = excluded.progress, error = excluded.error, updated_at = excluded.updated_at`),
      pendingCmds: db.prepare(`SELECT * FROM commands WHERE board_uid = ? AND status = 'pending'
                               AND (expires_at IS NULL OR expires_at > ?) ORDER BY id`),
      expireCmds: db.prepare(`UPDATE commands SET status = 'expired' WHERE status IN ('pending','sent') AND expires_at IS NOT NULL AND expires_at <= ?`),
      cmdSent: db.prepare(`UPDATE commands SET status = 'sent', sent_at = ? WHERE id = ?`),
      cmdDone: db.prepare(`UPDATE commands SET status = ?, result = ?, done_at = ? WHERE id = ? AND board_uid = ?`),
    };
  }

  attach(server) {
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/ws/agent') {
        const board = this.authBoard(req);
        if (!board) return reject(socket, 401);
        this.wss.handleUpgrade(req, socket, head, (ws) => this.onAgent(ws, board, req));
      } else if (url.pathname === '/ws/admin') {
        const user = this.authAdmin(url.searchParams.get('token'));
        if (!user) return reject(socket, 401);
        this.wss.handleUpgrade(req, socket, head, (ws) => this.onAdmin(ws, user));
      } else reject(socket, 404);
    });

    this.pinger = setInterval(() => {
      for (const ws of [...this.agents.values(), ...this.admins]) {
        if (ws.isAlive === false) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch {}
      }
      this.stmt.expireCmds.run(Date.now());
    }, PING_MS);
  }

  isOnline(uid) { return this.agents.has(uid); }
  onlineCount() { return this.agents.size; }

  // ---------------- boards ----------------
  onAgent(ws, board, req) {
    const uid = board.uid;
    const old = this.agents.get(uid);
    if (old) { old.replaced = true; old.close(4000, 'replaced'); }
    this.agents.set(uid, ws);
    ws.isAlive = true;
    ws.uid = uid;
    ws.ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data) => {
      ws.isAlive = true;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      try { this.onAgentMessage(ws, msg); } catch (e) { console.error('[agent msg]', uid, e.message); }
    });
    ws.on('close', () => {
      if (this.agents.get(uid) === ws) this.agents.delete(uid);
      if (ws.replaced) return;
      this.stmt.seen.run(Date.now(), uid);
      this.broadcastAdmin({ t: 'board', uid, online: false, lastSeen: Date.now() });
    });
    ws.on('error', () => {});
    this.stmt.seen.run(Date.now(), uid);
  }

  send(ws, msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  onAgentMessage(ws, msg) {
    const uid = ws.uid;
    const now = Date.now();
    switch (msg.t) {
      case 'hello': {
        const i = msg.info || {};
        const before = this.stmt.board.get(uid);
        this.stmt.info.run(now, s(i.manufacturer), s(i.model), s(i.androidVersion), Number(i.sdk) || null,
          s(i.agentVersion), Number(i.agentBuild) || null, i.deviceOwner ? 1 : 0, uid);
        ws.policyVersion = msg.policyVersion || null;
        ws.contentVersion = msg.contentVersion || null;
        this.syncBoard(uid);
        this.flushCommands(uid);
        this.hooks.onHello?.(uid, before);
        this.broadcastAdmin({ t: 'board', uid, online: true, lastSeen: now });
        break;
      }
      case 'status': {
        const status = { ...(msg.status || {}), ip: ws.ip, at: now };
        this.stmt.status.run(now, JSON.stringify(status), uid);
        this.broadcastAdmin({ t: 'board', uid, online: true, lastSeen: now, status });
        break;
      }
      case 'batch': {
        const board = this.stmt.board.get(uid);
        const sessions = (msg.sessions || []).slice(0, MAX_BATCH);
        const events = (msg.events || []).slice(0, MAX_BATCH);
        const alerts = [];
        this.db.tx(() => {
          for (const x of sessions) {
            if (!x.uid || !x.package || !(x.end > x.start)) continue;
            this.stmt.session.run(uid, board.class_id, s(x.uid), s(x.package), s(x.label), Number(x.start), Number(x.end));
          }
          for (const e of events) {
            if (!e.uid || !e.type) continue;
            const r = this.stmt.event.run(uid, board.class_id, s(e.uid), Number(e.ts) || now, s(e.type), s(e.package), s(e.detail));
            if (r.changes && ALERT_TYPES.has(e.type)) alerts.push({ type: e.type, ts: e.ts, detail: e.detail, package: e.package });
          }
        });
        this.send(ws, { t: 'ack', id: msg.id });
        if (alerts.length) this.broadcastAdmin({ t: 'alerts', uid, boardId: board.board_id, alerts: alerts.slice(-20) });
        break;
      }
      case 'content_status': {
        for (const it of msg.items || []) {
          this.stmt.delivery.run(Number(it.assignmentId), uid, s(it.state), Math.max(0, Math.min(100, Number(it.progress) || 0)),
            s(it.error), now, Number(it.assignmentId));
        }
        this.broadcastAdmin({ t: 'delivery', uid });
        break;
      }
      case 'cmd_result': {
        this.stmt.cmdDone.run(msg.ok ? 'done' : 'failed', s(msg.message), now, Number(msg.id), uid);
        this.broadcastAdmin({ t: 'command', uid, id: msg.id, ok: !!msg.ok, message: msg.message });
        break;
      }
      case 'update_status': this.hooks.onUpdateStatus?.(uid, msg); break;
      case 'policy_applied': ws.policyVersion = msg.version; break;
      case 'content_applied': ws.contentVersion = msg.version; break;
      default: break;
    }
  }

  /** Push policy/content to one board if its version differs. */
  syncBoard(uid) {
    const ws = this.agents.get(uid);
    if (!ws) return;
    const board = this.stmt.board.get(uid);
    if (!board) { ws.close(4001, 'removed'); return; }
    const policy = effectivePolicy(this.db, board);
    const identity = boardIdentity(this.db, board);
    // Identity (board ID / class / location) is part of the version so offline boards catch up on renames too.
    policy.version += '-' + crypto.createHash('sha1').update(JSON.stringify(identity)).digest('hex').slice(0, 6);
    if (policy.version !== ws.policyVersion) {
      this.send(ws, { t: 'policy', ...policy, board: identity });
      ws.policyVersion = policy.version;
    }
    const content = effectiveContent(this.db, board);
    if (content.version !== ws.contentVersion) {
      this.send(ws, { t: 'content', ...content });
      ws.contentVersion = content.version;
    }
  }

  /** Re-evaluate every connected board. Cheap: only changed boards receive anything. */
  syncAll() {
    for (const uid of this.agents.keys()) this.syncBoard(uid);
  }

  /** Board identity changed (ID / class / location): force a policy push so the board shows it. */
  refreshIdentity(uid) {
    const ws = this.agents.get(uid);
    if (ws) { ws.policyVersion = null; this.syncBoard(uid); }
  }

  flushCommands(uid) {
    const ws = this.agents.get(uid);
    if (!ws) return;
    for (const c of this.stmt.pendingCmds.all(uid, Date.now())) {
      this.send(ws, { t: 'cmd', id: c.id, type: c.type, payload: JSON.parse(c.payload || '{}') });
      this.stmt.cmdSent.run(Date.now(), c.id);
    }
  }

  /** Send a one-off message to a board if it is connected. */
  sendTo(uid, msg) {
    const ws = this.agents.get(uid);
    if (!ws) return false;
    this.send(ws, msg);
    return true;
  }

  disconnect(uid, reason = 'removed') {
    const ws = this.agents.get(uid);
    if (ws) { ws.replaced = true; ws.close(4001, reason); this.agents.delete(uid); }
  }

  // ---------------- dashboards ----------------
  onAdmin(ws, user) {
    this.admins.add(ws);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('close', () => this.admins.delete(ws));
    ws.on('error', () => {});
    this.send(ws, { t: 'hello', user, online: [...this.agents.keys()] });
  }

  broadcastAdmin(msg) {
    const data = JSON.stringify(msg);
    for (const ws of this.admins) if (ws.readyState === 1) ws.send(data);
  }

  close() {
    clearInterval(this.pinger);
    for (const ws of [...this.agents.values(), ...this.admins]) ws.terminate();
  }
}

const ALERT_TYPES = new Set(['blocked_site', 'filter_off', 'filter_lockdown', 'filter_bypass_vpn', 'agent_tamper', 'usb_mounted', 'app_installed']);

function s(v) { return v == null ? null : String(v).slice(0, 2000); }

function reject(socket, code) {
  socket.write(`HTTP/1.1 ${code} ${code === 401 ? 'Unauthorized' : 'Not Found'}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export function boardIdentity(db, board) {
  const cls = board.class_id ? db.prepare('SELECT name FROM classes WHERE id = ?').get(board.class_id) : null;
  return { boardId: board.board_id, location: board.location, className: cls?.name || '' };
}
