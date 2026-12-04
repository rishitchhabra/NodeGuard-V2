#!/usr/bin/env node
// Server-side admin tool (run over SSH). The dashboard has no password login, so this is the way to
// add the first handler, recover access, or change the Google sign-in settings.
//
//   node tools/handler.mjs list
//   node tools/handler.mjs add someone@gmail.com
//   node tools/handler.mjs remove someone@gmail.com
//   node tools/handler.mjs google <client-id> <client-secret> [allowed-domain]
//   node tools/handler.mjs google-domain gispilibhit.edu.in
//
// Uses NODEGUARD_DATA like the server (default: server/data). Restarting the server is not needed.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.resolve(process.env.NODEGUARD_DATA || path.join(ROOT, 'data'));
const db = openDb(path.join(DATA, 'nodeguard.db'));
const [cmd, a, b, c] = process.argv.slice(2);
const email = String(a || '').trim().toLowerCase();
const actor = 'ssh:' + (process.env.SUDO_USER || process.env.USER || 'admin');

switch (cmd) {
  case 'list':
    for (const u of db.prepare('SELECT username, pass_hash FROM users ORDER BY id').all()) console.log(u.username + (u.pass_hash === 'google' ? '' : '  (old password login, unused)'));
    console.log('Google sign-in:', db.getSetting('google_client_id') ? 'configured' : 'NOT configured', '· allowed domain:', db.getSetting('google_domain') || 'gmail.com');
    break;
  case 'add':
    if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email)) fail('Give a Google email address');
    db.prepare("INSERT INTO users(username, pass_hash, created_at) VALUES(?, 'google', ?) ON CONFLICT(username) DO UPDATE SET pass_hash = 'google'").run(email, Date.now());
    db.audit(actor, 'user_added', email, 'Google sign-in (server tool)');
    console.log(`${email} can now use "Sign in with Google".`);
    break;
  case 'remove': {
    const n = db.prepare('DELETE FROM users WHERE username = ?').run(email).changes;
    db.prepare('DELETE FROM sessions WHERE username = ?').run(email);
    if (n) db.audit(actor, 'user_removed', email, 'server tool');
    console.log(n ? `${email} removed.` : `${email} is not a handler.`);
    break;
  }
  case 'google':
    if (!/\.apps\.googleusercontent\.com$/.test(a || '') || !b) fail('Usage: google <client-id> <client-secret> [allowed-domain]');
    db.setSetting('google_client_id', a.trim());
    db.setSetting('google_client_secret', b.trim());
    if (c) db.setSetting('google_domain', c.trim().toLowerCase().replace(/^@/, ''));
    db.audit(actor, 'settings_changed', '', 'Google sign-in (server tool)');
    console.log('Google sign-in saved.');
    break;
  case 'google-domain':
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(a || '')) fail('Usage: google-domain gispilibhit.edu.in');
    db.setSetting('google_domain', a.trim().toLowerCase());
    db.audit(actor, 'settings_changed', '', `Google allowed domain ${a}`);
    console.log(`Only @${a} Google accounts can sign in now (existing handlers on other domains are refused).`);
    break;
  default:
    fail('Commands: list | add <email> | remove <email> | google <client-id> <client-secret> [domain] | google-domain <domain>');
}

function fail(msg) { console.error(msg); process.exit(1); }
