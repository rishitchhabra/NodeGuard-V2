// Computes what each board must enforce: global -> class -> board (most specific wins).
import crypto from 'node:crypto';

// Always blocked: DNS-over-HTTPS / DoT endpoints that browsers could use to skip the board's filter.
export const BYPASS_DOMAINS = [
  'dns.google', 'dns.google.com', 'cloudflare-dns.com', 'mozilla.cloudflare-dns.com', 'one.one.one.one',
  'chrome.cloudflare-dns.com', 'doh.opendns.com', 'dns.quad9.net', 'dns.adguard.com', 'dns.adguard-dns.com',
  'doh.cleanbrowsing.org', 'dns.nextdns.io', 'doh.mullvad.net', 'dns.alidns.com', 'doh.pub', 'dns.twnic.tw',
  'use-application-dns.net', // Firefox canary: tells Firefox not to auto-enable DoH
];

// Public DNS resolvers routed into the board's filter so apps with hardcoded DNS still get filtered.
export const BYPASS_DNS_IPS = [
  '8.8.8.8', '8.8.4.4', '1.1.1.1', '1.0.0.1', '9.9.9.9', '149.112.112.112',
  '208.67.222.222', '208.67.220.220', '94.140.14.14', '94.140.15.15', '223.5.5.5', '223.6.6.6',
];

export const PRESETS = {
  'Social media': ['facebook.com', 'fbcdn.net', 'instagram.com', 'cdninstagram.com', 'twitter.com', 'x.com', 'twimg.com',
    'snapchat.com', 'tiktok.com', 'tiktokcdn.com', 'tiktokv.com', 'reddit.com', 'redd.it', 'pinterest.com',
    'threads.net', 'discord.com', 'discord.gg', 'telegram.org', 't.me', 'web.whatsapp.com', 'sharechat.com', 'moj.com'],
  'Video streaming': ['youtube.com', 'youtu.be', 'googlevideo.com', 'ytimg.com', 'netflix.com', 'nflxvideo.net',
    'primevideo.com', 'hotstar.com', 'jiocinema.com', 'sonyliv.com', 'zee5.com', 'mxplayer.in', 'twitch.tv',
    'dailymotion.com', 'vimeo.com'],
  'Gaming': ['roblox.com', 'rbxcdn.com', 'epicgames.com', 'steampowered.com', 'steamcommunity.com', 'miniclip.com',
    'poki.com', 'crazygames.com', 'friv.com', 'y8.com', 'chess.com', 'krunker.io', 'agar.io', 'slither.io'],
  'AI tools': ['chatgpt.com', 'openai.com', 'oaiusercontent.com', 'gemini.google.com', 'bard.google.com', 'aistudio.google.com',
    'claude.ai', 'anthropic.com', 'copilot.microsoft.com', 'perplexity.ai', 'deepseek.com', 'meta.ai', 'grok.com', 'x.ai',
    'poe.com', 'character.ai', 'you.com', 'chat.mistral.ai', 'kimi.ai', 'qwen.ai', 'huggingface.co'],
};

/** "10-A" / "10-Red" → "Class 10", "Nursery B" → "Nursery", "LKG-A" → "LKG". null when no group can be read from the name. */
export function groupNameFor(className) {
  const name = String(className || '').trim();
  const num = /^(?:class\s*)?(\d{1,2})\s*[-\s]\s*\S/i.exec(name); // a class number then a section of any kind
  if (num) return 'Class ' + Number(num[1]);
  const m = /^(.+?)[\s-]+([A-Za-z])$/.exec(name);
  if (!m) return null;
  const base = m[1].trim();
  if (!/^[\w .&]+$/.test(base)) return null;
  return /^\d+$/.test(base) ? 'Class ' + base : base;
}

/** Normalize user input like "https://www.YouTube.com/watch?v=1" -> "youtube.com". Returns null if invalid. */
export function normalizeDomain(input) {
  let d = String(input || '').trim().toLowerCase();
  if (!d) return null;
  d = d.replace(/^[a-z]+:\/\//, '').replace(/^\*\./, '').split(/[/?#:]/)[0].replace(/\.$/, '');
  if (d.startsWith('www.')) d = d.slice(4);
  if (!/^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,63}$/.test(d)) return null;
  return d;
}

const RANK = { global: 0, group: 1, class: 2, board: 3 };

/** The group of the board's class ('-' when none), so group rules and content reach it. */
function groupOf(db, board) {
  if (board.class_id == null) return '-';
  const g = db.prepare('SELECT group_id FROM classes WHERE id = ?').get(board.class_id)?.group_id;
  return g == null ? '-' : String(g);
}

function sha(obj) {
  return crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

export function effectivePolicy(db, board) {
  const rows = db.prepare(
    `SELECT scope, domain, action FROM rules
     WHERE scope = 'global' OR (scope = 'group' AND scope_id = ?) OR (scope = 'class' AND scope_id = ?) OR (scope = 'board' AND scope_id = ?)`
  ).all(groupOf(db, board), board.class_id == null ? '-' : String(board.class_id), board.uid);

  const decided = new Map();
  for (const r of rows) {
    const cur = decided.get(r.domain);
    if (!cur || RANK[r.scope] > cur.rank) decided.set(r.domain, { rank: RANK[r.scope], action: r.action });
  }
  const block = [];
  const allow = [];
  for (const [domain, { action }] of decided) (action === 'allow' ? allow : block).push(domain);
  block.push(...BYPASS_DOMAINS.filter((d) => !decided.has(d)));
  block.sort();
  allow.sort();

  const pin = db.getSetting('agent_pin', '');
  const body = {
    block,
    allow,
    silent: BYPASS_DOMAINS, // blocked but not logged (browsers probe these constantly)
    bypassDnsIps: BYPASS_DNS_IPS,
    strictIp: db.getSetting('strict_ip', '0') === '1',
    pinHash: crypto.createHash('sha256').update(pin).digest('hex'),
    uploadIntervalSec: Number(db.getSetting('upload_interval_sec', '300')),
    liveStatus: true,
  };
  return { version: sha(body), ...body };
}

export function effectiveContent(db, board) {
  const items = db.prepare(
    `SELECT a.id AS assignmentId, a.folder, a.open_on_arrival AS openOnArrival, a.created_at AS assignedAt,
            f.id AS fileId, f.name, f.size, f.sha256, f.mime
     FROM assignments a JOIN files f ON f.id = a.file_id
     WHERE a.scope = 'all' OR (a.scope = 'group' AND a.scope_id = ?) OR (a.scope = 'class' AND a.scope_id = ?) OR (a.scope = 'board' AND a.scope_id = ?)
     ORDER BY a.id`
  ).all(groupOf(db, board), board.class_id == null ? '-' : String(board.class_id), board.uid)
    .map((r) => ({ ...r, openOnArrival: !!r.openOnArrival }));
  return { version: sha(items.map((i) => [i.assignmentId, i.sha256, i.folder])), items };
}

/** Boards targeted by a scope (used for content status and bulk commands). */
export function boardsInScope(db, scope, scopeId) {
  if (scope === 'all') return db.prepare('SELECT * FROM boards').all();
  if (scope === 'group') return db.prepare('SELECT b.* FROM boards b JOIN classes c ON c.id = b.class_id WHERE c.group_id = ?').all(Number(scopeId));
  if (scope === 'class') return db.prepare('SELECT * FROM boards WHERE class_id = ?').all(Number(scopeId));
  if (scope === 'board') return db.prepare('SELECT * FROM boards WHERE uid = ?').all(String(scopeId));
  return [];
}
