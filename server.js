/**
 * FFC Setter Dashboard — SKELETON (minimal)
 * -----------------------------------------
 * Flow:  ManyChat (Telegram pipe)  --External Request-->  /manychat/inbound
 *        -> log msg, identify lead, run brain (suggest reply)
 *        -> APPROVE mode: queue suggestion, hold (setter sends from dashboard)
 *        -> AUTO mode:    return Dynamic Block v2 reply straight to ManyChat
 *        Setter dashboard = ManyChat-lookalike inbox (public/index.html)
 *        Hand off to saved ManyChat automations via POST /api/fire-flow (sendFlow)
 *
 * Deliberately cut for the skeleton: auth, SQLite (JSON file instead),
 * analytics, outcome-training, real voice transcription. Wire later.
 *
 * What's STUBBED and needs Michael: MANYCHAT_TOKEN (Settings->API, Pro plan),
 * ANTHROPIC_API_KEY (reuse ours) for real suggestions, and the real flow_ns
 * ids from GET /fb/page/getFlows for booking/qualify hand-offs.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3461;
// SEND_ENABLED: lets a HUMAN send from the dashboard (the Send button). Default off.
const SEND_ENABLED = (process.env.SEND_ENABLED || '').toLowerCase() === 'on';
// 🔒 AUTONOMOUS_ALLOWED: HARD CODE LOCK. While false, the app can NEVER auto-send to a lead — not even
// if someone sets AUTO_SEND_ENABLED=on by mistake. Enabling autonomous mode requires editing THIS line +
// a deploy (a deliberate code change), not a one-click env toggle. Keep false until we truly go autonomous.
const AUTONOMOUS_ALLOWED = false;
// AUTO_SEND_ENABLED: lets the app AUTONOMOUSLY reply (Auto mode) with ZERO human. Requires BOTH the hard lock
// above AND the env var. Default off, kept off.
const AUTO_SEND_ENABLED = AUTONOMOUS_ALLOWED && (process.env.AUTO_SEND_ENABLED || '').toLowerCase() === 'on';
// LIVE_V2_SIDS: which subscriber_ids get the suggestV2 state-machine brain (the one built/tested in the sim) instead of
// the old freeform suggest(). Default = Michael's TG only (safe test gate). Set to '*' to roll out to ALL leads. CSV supported.
const _v2sids = (process.env.LIVE_V2_SIDS || '1286533555').split(',').map(s => s.trim()).filter(Boolean);
const LIVE_V2_ALL = _v2sids.includes('*');
const LIVE_V2_SIDS = new Set(_v2sids);
// WHITEBOARD_EDIT_PW: separate from the dashboard gate (353535). Setters can VIEW the whiteboard but can't SAVE/EXPORT
// any change without this edit password — so no one accidentally breaks the live script. Saves (POST) are gated server-side.
const WHITEBOARD_EDIT_PW = process.env.WHITEBOARD_EDIT_PW || '3535';
const MANYCHAT_TOKEN = process.env.MANYCHAT_TOKEN || '';        // Pro plan, Settings -> API
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';  // reuse ours
const MC_BASE = 'https://api.manychat.com';
// GHL — look up the lead's REAL checkout name by email (ManyChat name is often a nickname)
const GHL_API_KEY = process.env.GHL_API_KEY || '';
const GHL_LOCATION_ID = process.env.GHL_LOCATION_ID || 'tXCdfKQO75A9wknq5eOa';
const GHL_BASE = 'https://services.leadconnectorhq.com';
// Telegram media (via the ffc-tg-proxy that sits in front of ManyChat)
const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN || '';           // FFC setter bot token (for getFile + download)
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';       // Whisper transcription for voice notes
const STORE = path.join(__dirname, 'conversations.json');

// ---------- Supabase (persistent store, survives deploys) ----------
// Uses PostgREST directly with the service-role key — no npm dependency.
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const SB_TABLE = 'ffc_setter_conversations';
const USE_DB = !!(SUPABASE_URL && SUPABASE_KEY);

async function sb(pathq, opts = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${pathq}`, {
    ...opts,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`supabase ${r.status}: ${await r.text().catch(() => '')}`);
  return r.status === 204 ? null : r.json().catch(() => null);
}

// upsert one conversation row (fire-and-forget on writes, awaited where it matters)
async function dbUpsert(c) {
  if (!USE_DB) return;
  const row = { id: c.id, subscriber_id: c.subscriber_id, name: c.name || '', updated: c.updated || Date.now(), data: c };
  await sb(`${SB_TABLE}?on_conflict=id`, {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(row, (k, v) => v instanceof Set ? [...v] : v), // Sets (e.g. suggestV2's c.sent) → arrays so they survive the round-trip
  });
}

// ---------- store (Supabase when configured, JSON file fallback for local) ----------
function loadFile() {
  try { return JSON.parse(fs.readFileSync(STORE, 'utf8')); }
  catch { return { conversations: USE_DB ? [] : seed() }; }
}
function save(db) { if (!USE_DB) fs.writeFileSync(STORE, JSON.stringify(db, null, 2)); }
let db = loadFile();

const FLOW_LAYOUT_ID = '__flow_layout__'; // the Main Script Flow whiteboard layout is stored as a special row
async function bootLoad() {
  if (!USE_DB) return;
  try {
    const rows = await sb(`${SB_TABLE}?select=id,data&order=updated.desc`);
    db.conversations = (rows || []).filter(r => !String(r.id).startsWith('__')).map(r => r.data).filter(Boolean);
    // one-time migration: old DM-only ladder used c.fuSent (0-5); the new paired ladder uses c.fuStep.
    // carry progress over so in-flight leads don't reset to FU1 (anchor from their last setter message).
    for (const c of db.conversations) {
      if (c.fuStep == null && c.fuSent != null) { c.fuStep = c.fuSent; const l = [...(c.messages || [])].reverse().find(m => m.dir === 'out' && !m.mirror); if (l && c.fuAnchorT == null) c.fuAnchorT = l.t; delete c.fuSent; }
    }
    console.log(`[db] loaded ${db.conversations.length} conversations from Supabase`);
  } catch (e) {
    console.error('[db] load failed, starting empty:', e.message);
    db.conversations = [];
  }
}

function seed() {
  // one demo convo so the dashboard renders live on first boot
  return [{
    id: 'demo-sarah',
    subscriber_id: '0000000001',
    name: 'Sarah J.',
    handle: '@sarahj_fit',
    channel: 'Telegram',
    avatarColor: '#F5A623',
    mode: 'approve',           // approve | auto
    tag: 'review',             // review | auto | hot
    updated: Date.now(),
    lead: { Stage: 'Qualifying', Source: 'Telegram Ad — Quote #4', 'Bought $6.95?': 'No', 'First msg': 'Today' },
    aiRead: ['Beginner', 'Price-sensitive', 'Warm'],
    nextStep: 'Push for the booking link once she reacts to price.',
    messages: [
      { dir: 'in',  text: 'hey saw your ad, what is this exactly?', t: Date.now() - 6e5 },
      { dir: 'out', text: "Hey Sarah! 🙌 It's the Faceless Funnel Challenge — a 10-day program to make money selling done-for-you digital products. Beginner-friendly. What's pulling you toward it?", t: Date.now() - 5e5 },
      { dir: 'in',  text: "i've never done anything online before tho", t: Date.now() - 4e5 },
      { dir: 'in',  text: 'how much is the elite thing again?', t: Date.now() - 1e5 },
    ],
    suggestion: { text: "Great question! The Challenge is just $6.95 to start. Elite is our full done-for-you tier — I'd rather walk you through what's included on a quick call so it actually fits your situation. Want me to grab you a time? 📅", confidence: 0.86 },
  }];
}

function convo(id) { return db.conversations.find(c => c.id === id); }
function touch(c) {
  c.updated = Date.now();
  save(db); // JSON fallback (no-op when USE_DB)
  if (USE_DB) dbUpsert(c).catch(e => console.error('[db] upsert failed:', e.message));
}

// ---------- ManyChat API helpers ----------
async function mc(endpoint, body) {
  if (!MANYCHAT_TOKEN) return { ok: false, stub: true, note: 'MANYCHAT_TOKEN not set — call skipped (skeleton)' };
  const r = await fetch(MC_BASE + endpoint, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${MANYCHAT_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: r.ok }));
}
// free-text reply to a subscriber (Telegram; no message_tag — Meta deprecated tags)
const sendText = (subscriber_id, text) =>
  mc('/fb/sending/sendContent', { subscriber_id, data: { version: 'v2', content: { type: 'telegram', messages: [{ type: 'text', text }] } } });
// fire a SAVED ManyChat automation (booking/qualify/tag sequence) — THE hand-off
const sendFlow = (subscriber_id, flow_ns) => mc('/fb/sending/sendFlow', { subscriber_id, flow_ns });

// ---------- Gmail send (support@ via OAuth2, raw Gmail API over fetch — no nodemailer dep) ----------
const GMAIL_CLIENT_ID = process.env.GMAIL_CLIENT_ID || '';
const GMAIL_CLIENT_SECRET = process.env.GMAIL_CLIENT_SECRET || '';
const GMAIL_REFRESH_TOKEN = process.env.GMAIL_REFRESH_TOKEN || '';
const GMAIL_SEND_AS = process.env.GMAIL_SEND_AS || 'support@facelessfunnelchallenge.com';
const GMAIL_FROM_NAME = process.env.GMAIL_FROM_NAME || 'Paul from Faceless Funnel Challenge';
const EMAIL_READY = !!(GMAIL_CLIENT_ID && GMAIL_CLIENT_SECRET && GMAIL_REFRESH_TOKEN);
let _gmailTok = { token: '', exp: 0 };
async function gmailAccessToken() {
  if (_gmailTok.token && Date.now() < _gmailTok.exp) return _gmailTok.token;
  const body = new URLSearchParams({ client_id: GMAIL_CLIENT_ID, client_secret: GMAIL_CLIENT_SECRET, refresh_token: GMAIL_REFRESH_TOKEN, grant_type: 'refresh_token' });
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const j = await r.json();
  if (!j.access_token) throw new Error('gmail token: ' + JSON.stringify(j).slice(0, 180));
  _gmailTok = { token: j.access_token, exp: Date.now() + (j.expires_in - 120) * 1000 }; // refresh 2min early
  return _gmailTok.token;
}
// build an RFC822 message and send via the Gmail API as support@. Plain-text (set html=true to send as HTML).
async function sendGmail({ to, subject, body, html }) {
  if (!EMAIL_READY) throw new Error('email not configured (GMAIL_* env missing)');
  if (!to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new Error('bad recipient email');
  const token = await gmailAccessToken();
  const headers = [
    `From: ${GMAIL_FROM_NAME} <${GMAIL_SEND_AS}>`,
    `To: ${to}`,
    `Subject: ${subject || '(no subject)'}`,
    'MIME-Version: 1.0',
    `Content-Type: text/${html ? 'html' : 'plain'}; charset="UTF-8"`,
    'Content-Transfer-Encoding: 7bit',
  ].join('\r\n');
  const raw = Buffer.from(headers + '\r\n\r\n' + (body || '')).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('gmail send: ' + JSON.stringify(j).slice(0, 200));
  return j; // { id, threadId, labelIds }
}

// ---- automation name <-> flow_ns cache (so the AI can reference flows by name) ----
// Only these are setter-sendable in the script; hide system/default/untitled flows from the brain.
const SENDABLE_FLOWS = ['Welcome VN', 'What is FFC', 'FFC Access Link', 'Proof', 'Booking Link'];
let FLOW_MAP = {};        // lowercased name -> flow_ns
let FLOW_MAP_AT = 0;
async function refreshFlowMap() {
  if (!MANYCHAT_TOKEN) return FLOW_MAP;
  if (Date.now() - FLOW_MAP_AT < 10 * 60000 && Object.keys(FLOW_MAP).length) return FLOW_MAP; // 10-min cache
  try {
    const r = await fetch(MC_BASE + '/fb/page/getFlows', { headers: { Authorization: `Bearer ${MANYCHAT_TOKEN}` } });
    const d = await r.json();
    const flows = (d && d.data && d.data.flows) || [];
    const m = {};
    for (const f of flows) { if (f.name && f.ns) m[f.name.toLowerCase().trim()] = f.ns; }
    FLOW_MAP = m; FLOW_MAP_AT = Date.now();
  } catch (e) { console.error('[flows] refresh failed:', e.message); }
  return FLOW_MAP;
}
// resolve an automation name the AI used -> flow_ns (exact, then contains match)
function flowNsByName(name) {
  const n = (name || '').toLowerCase().trim();
  if (!n) return null;
  if (FLOW_MAP[n]) return FLOW_MAP[n];
  const key = Object.keys(FLOW_MAP).find(k => k.includes(n) || n.includes(k));
  return key ? FLOW_MAP[key] : null;
}
// GET helper (getInfo etc.)
async function mcGet(endpoint) {
  if (!MANYCHAT_TOKEN) return null;
  const r = await fetch(MC_BASE + endpoint, { headers: { Authorization: `Bearer ${MANYCHAT_TOKEN}` } });
  return r.json().catch(() => null);
}
// pull the lead's saved email (ManyChat system field) once, cache it on the convo
async function enrichEmail(c) {
  if (!c || c.email || !MANYCHAT_TOKEN || !c.subscriber_id) return;
  try {
    const r = await mcGet(`/fb/subscriber/getInfo?subscriber_id=${encodeURIComponent(c.subscriber_id)}`);
    const d = r && r.data;
    if (d) { if (d.email) c.email = d.email; if (!c.handle && d.user_name) c.handle = '@' + d.user_name; touch(c); }
  } catch (e) {}
}
// title-case a name GHL stores lowercase ("craig dunnicliff" -> "Craig Dunnicliff")
const tc = s => (s || '').trim().replace(/\b\w/g, m => m.toUpperCase());
// look up the lead's REAL name from their checkout record in GHL (matched by email) — cache on convo
async function enrichRealName(c) {
  if (!c || !GHL_API_KEY || c.realNameV2) return;
  if (!c.email) return; // need an email to match on
  try {
    const url = `${GHL_BASE}/contacts/?locationId=${GHL_LOCATION_ID}&query=${encodeURIComponent(c.email)}&limit=5`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${GHL_API_KEY}`, Version: '2021-07-28' } });
    const d = await r.json().catch(() => null);
    const email = (c.email || '').toLowerCase();
    const hit = (d && d.contacts || []).find(x => (x.email || '').toLowerCase() === email) || (d && d.contacts || [])[0];
    c.realNameV2 = true;
    if (hit) {
      // GHL sometimes stuffs the full name in firstName and repeats the surname → dedupe tokens, keep order
      const raw = `${hit.firstName || ''} ${hit.lastName || ''}`.trim() || hit.contactName || '';
      const seen = new Set(), uniq = [];
      for (const p of raw.split(/\s+/).filter(Boolean)) { const k = p.toLowerCase(); if (!seen.has(k)) { seen.add(k); uniq.push(p); } }
      const full = tc(uniq.join(' '));
      const first = tc((hit.firstName || uniq[0] || '').trim().split(/\s+/)[0]); // single first name for messaging
      if (first) c.firstName = first;
      if (full) c.realName = full;
      // if the display name is still a nameless "Lead 1234" placeholder, upgrade it to the real name
      if (full && /^Lead \d{4}$/.test(c.name || '')) c.name = full;
    }
    touch(c);
  } catch (e) { c.realNameV2 = true; }
}

// ---------- the 7-Labs DM-setting playbook (the AI's reference for the ideal convo arc) ----------
// ===== THE SCRIPT = the whiteboard flow tree (single source of truth) =====
// Exported from flow.html "Export tree" → stored in the __sim_tree__ row. The old hardcoded
// condensed doc is GONE — the AI reads the live tree so it always matches the whiteboard.
const VN_TRANSCRIPTS = {
  'Welcome VN': "Hey, it's Paul here. I caught you just as I was walking in the door, so I thought I'd send you a quick voice note. Just wanted to say congrats on joining the challenge. I'm excited to connect with you and help you get started. So yeah, let's dive in and get you to that first sale.",
  'What is FFC': "So, the system is super, super simple. It's designed to get you up and running and selling digital products on autopilot. To start, we'll get you set up selling done-for-you digital products so you can launch in the shortest time possible. Best part is you keep 100% of the sales without dealing with any fulfillment or needing to create your own product. Your customers get instant access automatically, and if they have issues they contact the course/product creator directly, not you. And just so you're aware, we also offer an option where we can build your website for you, load it with already winning and proven digital products, and even set up your ads so you can start generating guaranteed sales. Hope that makes sense, just let me know if you have any questions.",
};
function _nodeBody(n) {
  const steps = (n.steps && n.steps.length) ? n.steps : (n.text ? [{ t: 'msg', text: n.text }] : []);
  return steps.map(s => s.t === 'flow' ? `⚡FIRE AUTOMATION: ${s.name}` : s.text).join('  |  ');
}
// render the tree into a navigable script the AI follows (blocks + labelled branches)
function renderTreeScript(tree) {
  if (!tree || !tree.nodes || !tree.nodes.length) return null;
  const byId = Object.fromEntries(tree.nodes.map(n => [n.id, n]));
  const outs = {};
  (tree.edges || []).forEach(e => { (outs[e.from] = outs[e.from] || []).push(e); });
  const incoming = new Set((tree.edges || []).map(e => e.to));
  const entry = tree.nodes.find(n => !incoming.has(n.id)) || tree.nodes[0];
  let o = 'FFC DM-SETTING SCRIPT — the SINGLE source of truth (the whiteboard flow tree). Follow it exactly; this REPLACES any older script you may have seen.\n\n';
  if (tree.rules && tree.rules.length) o += 'HARD RULES (override everything, always obey):\n' + tree.rules.map(r => '- ' + r).join('\n') + '\n\n';
  o += 'VOICE-NOTE AUTOMATIONS — what each already SAYS (never repeat its words in your own text):\n';
  Object.entries(VN_TRANSCRIPTS).forEach(([k, v]) => { o += `- ${k}: "${v}"\n`; });
  o += `\nSTART AT block: ${entry.id}\n\nFLOW — each block is a message to send; "→" shows where it branches based on the lead's reply:\n`;
  tree.nodes.forEach(n => {
    const kind = n.kind === 'route' ? 'JUNCTION' : (n.kind === 'button' ? 'BUTTON' : 'MSG');
    o += `\n[${n.id}] (${kind}) ${n.title || ''}\n`;
    const body = _nodeBody(n);
    if (body) o += `   ${body}\n`;
    (outs[n.id] || []).forEach(e => { o += `   → ${e.label ? '"' + e.label + '"' : '(next)'} → [${e.to}] ${(byId[e.to] || {}).title || ''}\n`; });
  });
  return o;
}
let _scriptCache = { text: null, at: 0 };
async function getScriptText() {
  if (_scriptCache.text && Date.now() - _scriptCache.at < 60000) return _scriptCache.text;
  let tree = null;
  try { tree = await getSpecial(SIM_TREE_ID, simTreeMem); } catch (e) {}
  const rendered = renderTreeScript(tree);
  _scriptCache = { text: rendered, at: Date.now() };
  return rendered;
}
const NO_SCRIPT = 'SCRIPT NOT LOADED — the whiteboard tree has not been exported yet. Tell the user to open /flow.html and click "Export tree".';

// strip internal/system lines (automation narration, placeholders) so the AI reasons on the REAL convo only
function cleanMsgs(c) {
  return (c.messages || []).filter(m => {
    const t = (m.text || '').trim();
    if (!t) return false;
    if (/^⚙️ fired automation:/.test(t)) return false;        // internal: "fired automation: X"
    if (/^📷 Sent an image/.test(t)) return false;            // media placeholder noise
    if (m.mirror && /(bot sent setup message|path - bot sent|online soon$|training video reminder)/i.test(t)) return false; // welcome-flow narration
    return true;
  });
}
function transcriptOf(c) {
  return cleanMsgs(c).map(m => `${m.dir === 'in' ? 'Lead' : 'Setter'}: ${m.text}`).join('\n');
}

// ---------- brain (suggestion) — real Claude if key, else stub ----------
async function suggest(c) {
  const lastIn = [...c.messages].reverse().find(m => m.dir === 'in');
  if (!ANTHROPIC_API_KEY) {
    return { text: `(stub suggestion — set ANTHROPIC_API_KEY) Re: "${lastIn ? lastIn.text : ''}"`, confidence: 0.5, stub: true };
  }
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
    await refreshFlowMap();
    const transcript = transcriptOf(c);
    const scriptText = (await getScriptText()) || NO_SCRIPT;
    const SYS = `You are Paul, an FFC (Faceless Funnel Challenge) DM setter. Warm, human, concise, never pushy. Goal: follow the script below to qualify the lead and book a call for the $5k Elite.
Read the transcript, work out WHERE in the script the lead is, and produce the next scripted move — adapted to their exact words, not copy-paste. Acknowledge what they actually said in one line before the next question. Never skip the Gate before sending any link. Use the script's wording and ONLY the emojis the script itself uses — do NOT add emojis (no 👇 etc.) that aren't in the script.

A single move can be MULTIPLE steps in order — e.g. fire the "Welcome VN" automation THEN send the Step 1 message. Available automations you may fire (use the exact name): ${SENDABLE_FLOWS.join(', ')}.

OUTPUT FORMAT — reply with ONLY a JSON array of steps, in order, no prose around it:
[{"fire":"Welcome VN"}, {"say":"Hey, it's Paul here! ..."}]
Use {"fire":"<automation name>"} to fire an automation, {"say":"<message>"} to send a text. Most turns are just one {"say":...}. Fire an automation only where the script calls for it (Welcome VN at the very start, What is FFC after Step 1, FFC Access Link if they can't find it, Proof + Booking Link in the green/yellow branches). Output valid JSON only.

SCRIPT:
${scriptText}`;
    const msg = await client.messages.create({
      model: 'claude-sonnet-5', max_tokens: 500, system: SYS,
      messages: [{ role: 'user', content: `Conversation so far:\n${transcript}\n\nGive the next move as a JSON array of steps, following the script for where this lead is.` }],
    });
    const out = (msg.content.find(b => b.type === 'text') || {}).text || '';
    const clean = ss => ss.filter(s => s.type === 'flow' || (s.text && s.text.trim()));
    let steps = clean(parseSteps(out));
    if (!steps.length) { // empty/blank output → ONE retry, then give up gracefully (never send a blank)
      const retry = await client.messages.create({
        model: 'claude-sonnet-5', max_tokens: 500, system: SYS,
        messages: [{ role: 'user', content: `Conversation so far:\n${transcript}\n\nGive the next move as a JSON array of steps. Output ONLY the JSON array, nothing else.` }],
      }).catch(() => null);
      if (retry) steps = clean(parseSteps((retry.content.find(b => b.type === 'text') || {}).text || ''));
    }
    return { steps, text: steps.filter(s => s.type === 'message').map(s => s.text).join('\n'), confidence: steps.length ? 0.8 : 0, empty: !steps.length };
  } catch (e) {
    return { text: `(brain error: ${e.message})`, confidence: 0, stub: true };
  }
}

// turn the AI's JSON step array into normalized steps; fall back to one plain message on any parse miss
function parseSteps(out) {
  let raw = (out || '').trim();
  const a = raw.indexOf('['), b = raw.lastIndexOf(']');
  if (a !== -1 && b > a) raw = raw.slice(a, b + 1);
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      const steps = [];
      for (const s of arr) {
        if (s && typeof s.say === 'string' && s.say.trim()) steps.push({ type: 'message', text: s.say.trim() });
        else if (s && typeof s.fire === 'string' && s.fire.trim()) steps.push({ type: 'flow', name: s.fire.trim(), flow_ns: flowNsByName(s.fire) });
      }
      if (steps.length) return steps;
    }
  } catch {}
  return [{ type: 'message', text: (out || '').trim() }]; // not JSON → treat whole thing as one message
}

// ======================= BRAIN v2 — state machine ("reason, then answer") =======================
// Tracks current node + a running lead profile. Each turn = a small bounded decision at a KNOWN
// position, then compose from the chosen node's verbatim text. Can't go blank, can't go off-script.
function _treeMaps(tree) {
  const byId = {}; (tree.nodes || []).forEach(n => { byId[n.id] = n; });
  const outg = {}; (tree.edges || []).forEach(e => { (outg[e.from] = outg[e.from] || []).push(e); });
  return { byId, outg };
}
function _msgText(n) { const s = n.steps || (n.text ? [{ t: 'msg', text: n.text }] : []); return s.filter(x => x.t !== 'flow').map(x => x.text).join(' | '); }
function _entryNode(tree) { const inc = new Set((tree.edges || []).map(e => e.to)); return (tree.nodes || []).find(n => !inc.has(n.id)) || (tree.nodes || [])[0]; }
// expand from a node through route junctions → the reachable SEND targets (message/button nodes) + the branch conditions to reach each
function nextOptions(tree, nodeId) {
  const { byId, outg } = _treeMaps(tree); const opts = []; const seenMsg = new Set(); const seenRoute = new Set();
  function walk(eid, labels, depth) {
    if (depth > 8) return; const n = byId[eid]; if (!n) return;
    if ((n.kind || 'msg') === 'route') { if (seenRoute.has(eid)) return; seenRoute.add(eid); (outg[eid] || []).forEach(e => walk(e.to, e.label ? labels.concat(e.label) : labels, depth + 1)); }
    else { if (seenMsg.has(eid)) return; seenMsg.add(eid); opts.push({ id: eid, condition: labels.join(' / ') || '(continue)', text: _msgText(n), title: n.title || '' }); }
  }
  // start from the node's CHILDREN (expand through route junctions) — never return the node itself
  (outg[nodeId] || []).forEach(e => walk(e.to, e.label ? [e.label] : [], 0));
  return opts;
}
function _sanitizeFill(v) {
  return String(v || '').replace(/[\[\]]/g, '').replace(/^[^:]{1,25}:\s*/, '').replace(/\s{2,}/g, ' ').trim(); // strip stray brackets + a leaked "label:" prefix
}
function fillBrackets(text, brackets) {
  return (text || '').replace(/\[[^\]]+\]/g, m => {
    if (brackets && brackets[m] != null && String(brackets[m]).trim()) return _sanitizeFill(brackets[m]);
    const inner = m.slice(1, -1);
    return inner.includes('/') ? inner.split('/')[0].trim() : inner.trim(); // graceful fallback, never leave literal [ ]
  });
}
async function suggestV2(c) {
  if (!ANTHROPIC_API_KEY) return { steps: [], empty: true };
  const tree = await getSpecial(SIM_TREE_ID, simTreeMem);
  if (!tree || !tree.nodes || !tree.nodes.length) return { steps: [], empty: true };
  const { byId, outg } = _treeMaps(tree);
  const entry = _entryNode(tree);
  c.leadProfile = c.leadProfile || {};
  c.sent = c.sent instanceof Set ? c.sent : new Set(Array.isArray(c.sent) ? c.sent : []); // node ids already sent — rehydrate from array (Supabase round-trip) or start fresh; never a bare {} (would crash .has)
  c.stayed = c.stayed || {};         // nodes we've already "stayed"/deflected on once
  c.addressed = c.addressed || {};   // topics already handled (price…) — don't re-explain, just acknowledge + advance
  c.pastGate = c.pastGate || false;  // once the Gate is reached, the script itself handles money → no standalone price deflection
  c.answeredFaqs = c.answeredFaqs || []; // FAQ ids already answered this convo → don't re-paste the same canned line (Bucket D)
  c.noProgress = c.noProgress || 0; // consecutive turns that didn't advance the node → feeds the stuck/looping hard-stopper (#14 guardrail)
  const firstMove = !c.messages.some(m => m.dir === 'out' && !m.mirror); // FIRST REAL setter move — ignore automation mirror outbounds (Welcome flow etc.), else a lead who went through the /start automation never hits the entry-node emit → VN dropped + opener reworded ("Hey!")
  // POSITION = TRANSCRIPT TRUTH (fix 2026-12-01). In approve-mode the setter frequently sends their OWN wording,
  // while suggestV2 advances c.nodeId on suggestion-GENERATION (not on send) → the saved pointer drifts AHEAD of the
  // real convo. (Live bug: pointer parked at green1 while the transcript was 3 nodes back at s3_job → the engine read a
  // PRE-gate answer as a GREEN gate-pass and fired Proof + booking to an unqualified lead, never asking the gate.)
  // FIX: every turn, map each REAL sent setter line (skip ⚙️/🎙️/⚡ automation mirrors) to its node via nearestNode and
  // RE-ANCHOR to the LAST one. nearestNode only returns a match above its 0.22 confidence floor → below that (e.g. FAQ /
  // price-deflection bubbles that aren't tree nodes) we keep the saved pointer. We route FROM the last-sent node forward,
  // so re-anchoring never re-sends it. This also replaces the old handover/reload resume (same nearestNode inference,
  // now run always so setter overrides self-heal instead of only when nodeId was missing).
  // CONFIDENT match only (0.6, not nearestNode's loose 0.22 floor): a mid-flow line partially overlaps unrelated nodes
  // (a sim showed a situation-question matching 'miss_support' @0.556 and hijacking the pointer → a booking-link skip).
  // A loose match must NOT override position; below the floor we KEEP the engine's saved pointer.
  const ANCHOR_CONF = 0.6;
  const _sentNodes = new Set();
  let _lastRealOut = null;
  if (!firstMove) {
    for (const m of c.messages) {
      if (m.dir !== 'out' || !m.text || /^\s*[⚙🎙⚡]/u.test(m.text)) continue;
      _lastRealOut = m;
      const [nn, sc] = nearestNodeScored(m.text, tree.nodes);
      if (nn && sc >= ANCHOR_CONF) c.sent.add(nn), _sentNodes.add(nn); // sent-set = transcript truth (no re-offering)
    }
    // RE-ANCHOR strictly to the LAST line that actually went out, and ONLY on a confident match — else trust the saved
    // pointer (where the engine thinks we are after that line). Anchoring to an EARLIER confident line would skip the last.
    if (_lastRealOut) {
      const [nn, sc] = nearestNodeScored(_lastRealOut.text, tree.nodes);
      if (nn && sc >= ANCHOR_CONF) c.nodeId = nn; // snap position to reality
    }
    if (!c.nodeId && entry) c.nodeId = entry.id; // no saved pointer + no confident anchor → safe fallback to entry
  }
  // GATE GUARD: pastGate is TRANSCRIPT-DERIVED, not a sticky latch — true ONLY if the gate question confidently went out.
  // Un-sticks a wrongly-latched pointer and becomes a real guard: GREEN / Proof / booking can't precede a real gate send.
  c.pastGate = _sentNodes.has('gate');
  let target = null, openerSwap = '', priceReply = '', brackets = {}, thought = '', stay = false, holding = '', preBookQuestion = false, preBookPrice = false, faq = null, _readDbg = '', _quoteDbg = '';
  const FAQS = await getFaqs(); // swappable DB (Supabase __faqs__) — see /api/faqs
  if (firstMove) {
    target = entry;
  } else {
    const cur = byId[c.nodeId] || entry;
    const opts = nextOptions(tree, cur.id);
    if (!opts.length) return { steps: [], empty: true, done: true }; // terminal reached
    const lastIn = [...c.messages].reverse().find(m => m.dir === 'in');
    // BURST AWARENESS: leads fire several bubbles in a row. Collect ALL consecutive inbound messages since our last outbound
    // and treat them as ONE lead turn — otherwise triage/routing would only ever read the final bubble and miss the rest.
    const _burst = []; for (let k = c.messages.length - 1; k >= 0; k--) { if (c.messages[k].dir === 'in') _burst.unshift(c.messages[k]); else break; }
    const _burstPlain = _burst.map(m => m.text).join(' ') || (lastIn ? lastIn.text : ''); // raw, for regex scans + bracket grounding
    const lastBurstText = _burst.length > 1 ? _burst.map((m, i) => `(msg ${i + 1}) ${m.text}`).join('\n') : _burstPlain; // labeled sequence when it's a real burst
    const _burstNote = _burst.length > 1 ? '\n(The lead sent several messages in a row — treat them as ONE turn. Respond to their overall / most recent intent. IMPORTANT: if a LATER message retracts or overrides an earlier one (e.g. "nvm", "forget it", "actually just send it", "I\'m in", "doesn\'t matter"), do NOT act on the retracted earlier question — go with their FINAL intent, which usually means there is nothing to handle so we simply move forward.)' : '';
    // ROUTING needs DIFFERENT burst guidance than triage: for routing, the ONLY thing that matters is the bubble that ANSWERS the question we asked — side-questions (price, "what's the catch") are handled by a separate step and must NOT sway the branch choice.
    const _burstNoteRouting = _burst.length > 1 ? '\n(The lead sent several messages in a row. To route, use ONLY the part that ANSWERS the question you asked — even if phrased as a question. IGNORE bubbles that are separate side-questions / objections handled elsewhere (price, "what\'s the catch", "is it legit") — they must NOT change which branch you pick. If no bubble answers your question, choose "stay".)' : '';
    const recent = transcriptOf(c).split('\n').slice(-6).join('\n');
    const Anthropic = require('@anthropic-ai/sdk'); const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
    // --- TRIAGE CALL (atomic, ONE job): did the lead ask something we must HANDLE before advancing? price / known-FAQ / novel-defer / none.
    // Kept SEPARATE from routing so the FAQ check is never dropped (the overloaded single call missed ~50% of scam-type Qs). ---
    let deferText = '', escalate = null;
    const sysT = `Triage the lead's latest DM(s) to an FFC (Faceless Funnel Challenge) setter. Decide if what the lead just sent contains something we must HANDLE before continuing the script. Pick ONE kind.
You (the setter) just said: "${_msgText(cur)}"
The lead just replied: "${lastBurstText}"${_burstNote}
Kinds:
- "price": they asked about the cost of the PROGRAM / ELITE / packages — how much IT costs, or payment plans for it. NOTE: a question about whether the CALL costs anything / "is the call free" is NOT price (the call is free — that's the "call_free" FAQ below). Pick "faq" for that, not "price".
- "faq": their message matches ONE of these FAQs — give its id in "faqId":
${FAQS.map(f => `   ${f.id}: ${f.trigger}`).join('\n')}
   IMPORTANT for OBJECTION-type FAQs (skeptical / won't-work / "been burned" / money-doubt): only pick "faq" if the lead is genuinely RAISING that concern as their point. If they're AGREEING / engaged and just drop a passing caveat ("yeah exactly, hoping it pays off, money's tight 😅", "for sure, just don't wanna waste it"), that is NOT raising an objection → pick "none" and let the script advance. Don't fire an objection-handler at someone who's already on board.
- "defer": a GENUINE question / request for info that is NOT price and matches NO FAQ above, AND the line you just said doesn't answer it.
- "none": no real question — they just answered / reacted / agreed, OR asked something your last line already covers, OR it's rhetorical ("why wait right?").
- "escalate": a HARD STOPPER — this turn should go to a HUMAN, not the bot. Pick this (with a short "escalateReason") when: they explicitly ask for a real person / "is this a bot" (reason "human_request"); they're ABUSIVE / threatening / trolling (reason "toxic"); the message is off-topic / about a DIFFERENT product or service, or something FFC doesn't do (e.g. "do you build apps / websites for my business", "can you help with my taxes", unrelated tech support) (reason "out_of_scope"); OR answering would require a SPECIFIC fact/claim we don't have and must NOT invent — a refund/cancellation policy, legal/tax/contract status, a personal guarantee, medical/financial advice, "will it work for MY <specific situation>" (reason "unanswerable"); OR a crisis / self-harm / genuinely serious human matter (reason "crisis"). A DEFER is for general/process questions we'll naturally cover; ESCALATE is for things we genuinely can't answer safely. When unsure between defer and escalate, prefer ESCALATE (safer to hand to a human than to wing it).
RULES: If it matches a FAQ, ALWAYS pick "faq" (that's our best answer — never skip it). Handle it if we safely can (faq/price/defer) BEFORE escalating — escalate is the last resort. Only "defer" when it's a real question with NO matching FAQ. When torn between "defer" and "none", pick "none".${c.answeredFaqs.length ? `\nALREADY ANSWERED earlier — do NOT re-send these canned answers: [${c.answeredFaqs.join(', ')}]. If the lead pushes the SAME one again, do NOT pick "faq"; pick "defer" with deferText = a brief "Totally hear you, like I mentioned [one-line gist of it]" acknowledgment (no new claim), so we don't robotically repeat ourselves.` : ''}
For "defer" ONLY, write "deferText": "<short warm ack naming their specific ask>, I'll make sure we get into exactly that, let me just get a quick feel for your situation first" — ONE sentence, acknowledge only, give NO actual answer/number/claim, and do NOT mention a "call" (they may not know one exists yet).
Output ONLY compact JSON: {"kind":"price|faq|defer|none|escalate","faqId":null,"deferText":"","escalateReason":""}`;
    let triage = null;
    for (let a = 0; a < 2 && !triage; a++) {
      const r = await client.messages.create({ model: 'claude-sonnet-5', max_tokens: 160, system: sysT, messages: [{ role: 'user', content: 'Triage. JSON only.' }] }).catch(() => null);
      const txt = r ? ((r.content.find(b => b.type === 'text') || {}).text || '') : '';
      try { const i = txt.indexOf('{'), j = txt.lastIndexOf('}'); triage = JSON.parse(txt.slice(i, j + 1)); } catch (e) {}
    }
    triage = triage || { kind: 'none' };
    if (triage.kind === 'faq' && triage.faqId) { faq = FAQS.find(f => f.id === triage.faqId) || null; if (faq && /price|cost|payment/i.test(faq.id)) faq = null; if (faq && !c.answeredFaqs.includes(faq.id)) c.answeredFaqs.push(faq.id); } // track so a repeat routes to a short "like I mentioned" defer instead of re-pasting
    else if (triage.kind === 'price') priceReply = 'price'; // non-empty flag → the price ladder picks the exact rung line
    else if (triage.kind === 'defer') deferText = (triage.deferText || '').trim();
    else if (triage.kind === 'escalate') escalate = { reason: (triage.escalateReason || 'uncertain') };
    // HARD-STOPPER structural triggers — don't rely on the model alone for the dangerous ones:
    const _ll = (_burstPlain || '').toLowerCase(); // scan the WHOLE burst — abuse/human-request may be in an earlier bubble, not the last
    if (/\b(real (person|human)|speak to (a |an )?(real )?(human|person|someone|rep|agent|advisor)|talk to (a |an )?(real )?(human|person|someone|rep|agent)|are you (a )?bot|is this (a )?bot|actual human)\b/.test(_ll)) escalate = { reason: 'human_request' }; // explicit human request always wins
    else if (/\b(kill myself|suicide|self[- ]?harm|end my life|want to die)\b/.test(_ll)) escalate = { reason: 'crisis' };
    else if (!faq && !priceReply && !deferText && (c.noProgress || 0) >= 3) escalate = escalate || { reason: 'stuck' }; // stuck/looping with nothing new to say → hand off, don't grind
    if (escalate) { // short-circuit BEFORE routing: flag a human (now) / block the auto-send (autonomous later)
      c.escalated = (c.escalated || 0) + 1;
      return { steps: [{ type: 'message', text: ESCALATE_HOLDING }], handoff: true, reason: escalate.reason, nodeId: c.nodeId, thought: '🛑 handoff: ' + escalate.reason, _dbg: { escalate: escalate.reason } };
    }
    // --- CALL A (tiny, near-unbreakable): pick a branch + note facts + opener. Question-handling is OWNED by TRIAGE above. ---
    const sysA = `You are Paul, an FFC DM setter on a SCRIPTED flow. Decide the ONE next move. Keep it tiny.

HARD RULES (obey):
${(tree.rules || []).map(r => '- ' + r).join('\n')}

You just sent: "${_msgText(cur)}"
What you know about this lead: ${JSON.stringify(c.leadProfile)}
The lead just replied: "${lastBurstText}"${_burstNoteRouting}

Pick the ONE option that matches how they answered:
${opts.map((o, i) => `${i}. WHEN ${o.condition} → "${o.text.slice(0, 110)}"`).join('\n')}

READ FIRST, THEN DECIDE — actually READ what they said, in their own words, before you pick. Don't keyword-match the option labels; comprehend the message. In "read", state plainly what the lead communicated about YOUR question using THEIR words (e.g. "he said he bought courses before but wants faceless + cheaper"). A message often has TWO parts: their answer to you + a side-question/objection. The side-question is ALREADY handled by a separate step — IGNORE it here and do NOT let its tone sway you (e.g. "yeah I watched it, but is this a scam?" → they DID watch it; "is this a scam" is handled elsewhere → route to the Watched option).
THEN pick "choice": the ONE option whose condition is actually TRUE given what they said.
CONTRADICTION RULE (critical, this is where routing usually fails): NEVER pick an option whose premise contradicts something the lead has told you — in THIS message or earlier (see "What you know about this lead" above). If choosing an option would make you assert something FALSE about them, it is DISQUALIFIED — even if a word in its label matches theirs. E.g. lead says "I bought some courses before" → the "first time / never invested" option is DISQUALIFIED (he just told you he has); pick the "has invested before" option. Lead talks about family/kids with no mention of a job → the "job/9-5" option is DISQUALIFIED; pick "family". Put the lead's EXACT words that justify your pick in "quote" — if you cannot quote anything of theirs that supports an option, you may not pick it.
If they ANSWERED but no option fits cleanly without contradicting them, pick the CLOSEST option that does NOT contradict them. Use "stay" ONLY when they did NOT answer at all (pure off-topic/aside) — never guess a branch they didn't actually choose.
A LUKEWARM / low-energy / unenthusiastic YES is still a YES — a flat "yeah ok", "sure", "i guess so", "fine", "alright" is agreement, so route it to the AFFIRMATIVE / positive option. Only pick a hesitation / objection / "not sure" branch when the lead voices an ACTUAL doubt, condition, or "not now" ("idk if it'd work", "depends", "need to think", "can't right now"). Do NOT read low enthusiasm as a no.
The scripted line is sent VERBATIM — it already has its own opener. Do NOT write your own acknowledgment on top of it.
- "openerSwap": usually EMPTY. Fill it with 1-3 words ONLY if the scripted line opens UPBEAT ("Nice", "Love that", "Perfect") AND that would be tone-deaf given the lead's mood right now — i.e. EITHER (a) they shared something HEAVY/sad (loss, bad news, real distress) → e.g. "Damn, sorry to hear that"; OR (b) they're clearly ANGRY / frustrated / calling us out / fed up ("you're dodging me", "stop wasting my time", "you made that up") → give a short CALM, de-escalating replacement, e.g. "I hear you" / "Fair enough" / "Totally fair" / "Alright". Do NOT swap for a calm or merely skeptical lead — keep the upbeat tone then. It REPLACES the script's opener only; never adds on top.
If you are about to send the BOOKING LINK, also flag whether the lead still has an unresolved question: "preBookQuestion" = true if their last message raised a QUESTION or a CONDITION the booking line doesn't answer (NOT a plain yes or just excitement); "preBookPrice" = true if that question is specifically about price/cost/payment.
Output ONLY compact JSON: {"read":"<what they actually said, in their words>","quote":"<lead's exact words that justify your pick; empty only if stay>","choice":<number or "stay">,"openerSwap":"","preBookQuestion":false,"preBookPrice":false,"facts":{"<key>":"<value learned this turn>"},"holdingReply":"<only if stay>"}`;
    let parsed = null;
    for (let a = 0; a < 2 && !parsed; a++) {
      const r = await client.messages.create({ model: 'claude-sonnet-5', max_tokens: 500, system: sysA, messages: [{ role: 'user', content: 'Decide. JSON only.' }] }).catch(() => null);
      const txt = r ? ((r.content.find(b => b.type === 'text') || {}).text || '') : '';
      try { const i = txt.indexOf('{'), j = txt.lastIndexOf('}'); parsed = JSON.parse(txt.slice(i, j + 1)); } catch (e) {}
    }
    // INVARIANT: a non-terminal node NEVER dies. If the model failed, keyword-advance instead of ending.
    if (!parsed) parsed = { choice: _heuristicChoice(_burstPlain, opts), facts: {} };
    _readDbg = (parsed.read || '').trim(); _quoteDbg = (parsed.quote || '').trim();
    openerSwap = (parsed.openerSwap || '').trim(); // priceReply / faq / deferText already set by TRIAGE above
    preBookQuestion = parsed.preBookQuestion === true; preBookPrice = parsed.preBookPrice === true;
    if (c.pastGate) priceReply = ''; // from the Gate onward, money talk is on-script — the branches handle it, no deflection
    // PRICE-BLOCKER LADDER (code-owned, deterministic — the model only FLAGS that price came up via a non-empty priceReply;
    // code decides the exact line so it can NEVER paraphrase or repeat). Rungs, each fires at most once:
    //   1 main packages deflect → 2 escalation → 3 firm pivot to the call → 4 short hold.
    if (priceReply) {
      if (!c.addressed.price) priceReply = PRICE_DEFLECT_LINE;                                     // rung 1 (addressed.price is set AFTER applySayOnce)
      else if (!c.priceEscalated) { priceReply = SAY_ONCE[0].escalation; c.priceEscalated = true; } // rung 2
      else if (!c.priceFinalPushed) { priceReply = PRICE_FINAL_PUSH; c.priceFinalPushed = true; }  // rung 3
      else priceReply = PRICE_HOLD_SHORT;                                                          // rung 4+
      if (!faq) faq = { id: '__pd__', answer: priceReply }; // route price through the SAME path as an FAQ: deflect = bubble 1, "and so [script]" = bubble 2
    }
    if (!faq && deferText) faq = { id: '__defer__', answer: deferText }; // precedence: price → known FAQ → defer. A novel question gets acknowledged (bubble 1) + bridged back to script (bubble 2)
    if (parsed.facts && typeof parsed.facts === 'object') Object.assign(c.leadProfile, parsed.facts);
    if (parsed.choice === 'stay' || parsed.choice === -1) { stay = true; holding = (parsed.holdingReply || '').trim(); }
    else { let idx = parseInt(parsed.choice, 10); if (isNaN(idx) || !opts[idx]) idx = _heuristicChoice(_burstPlain, opts); target = byId[opts[idx].id]; }
    // --- loop guards ---
    if (stay && c.stayed[cur.id]) { stay = false; target = byId[(opts.find(o => !c.sent.has(o.id)) || opts[0]).id]; }
    else if (stay) { c.stayed[cur.id] = 1; }
    // de-dupe guard: the chosen node was already sent. For a LINEAR advance (continue chain) that means loop → move to the next unsent step.
    // but at a ROUTING FORK (multiple labelled branch options), the lead's ANSWER picked this branch — NEVER divert to a sibling just because
    // it's already sent (that sends the OPPOSITE, contradicting branch — the Simone bug: a re-generate flipped Beginner→Tried-before). On a fork,
    // honour the answer and re-send the chosen branch; de-dupe only applies to non-fork (continue) steps.
    const _isFork = opts.length > 1 && opts.some(o => o.condition && o.condition !== '(continue)');
    if (!stay && target && c.sent.has(target.id) && !_isFork) { const u = opts.find(o => !c.sent.has(o.id)); if (u) target = byId[u.id]; else return { steps: [], empty: true, done: true }; }
    thought = stay ? 'off-script aside → brief hold, then re-ask' : `→ ${target.id}`;
    // deterministic backstop at the booking step — a flaky model flag must NOT drop a real question
    if (!stay && target && firesBooking(target)) {
      const ll = (_burstPlain || '').toLowerCase();
      if (/\b(price|cost|how much|payment plan|afford|expensive|cheaper|installment|instal|pay)\b/.test(ll)) { preBookQuestion = true; preBookPrice = true; }
      else if (ll.includes('?') || /\b(before i book|need to know|how long|is it legit|scam|guarantee|refund)\b/.test(ll)) preBookQuestion = true;
    }
    // --- CALL B (only if the chosen block has [ ] brackets): fill them in isolation ---
    if (!stay && target && /\[[^\]]+\]/.test(_msgText(target))) {
      brackets = await _fillBracketsAI(client, target, c.leadProfile, _burstPlain, recent);
    }
  }
  // compose (text always comes from the node → can't be blank)
  const steps = [];
  if (stay) {
    if (faq) { // known question / price deflect + no forward move → answer it (msg 1), then re-pose the current question bridged (msg 2)
      steps.push({ type: 'message', text: faq.answer });
      steps.push({ type: 'message', text: _bridgeOn(_shortReAsk(byId[c.nodeId] || entry)) });
    } else {
      steps.push({ type: 'message', text: holding || 'One sec, let me sort that for you.' });
    }
    c.noProgress = (c.noProgress || 0) + 1; // stayed → no node advance this turn (feeds the stuck hard-stopper)
    return { steps: applySayOnce(steps, c), nodeId: c.nodeId, thought, profile: c.leadProfile, confidence: 0.85 };
  }
  c.noProgress = 0; // advancing → reset the stuck counter
  if (faq) steps.push({ type: 'message', text: faq.answer }); // advance path: answer the FAQ first (msg 1), the bridged script move follows below
  const tsteps = target.steps || (target.text ? [{ t: 'msg', text: target.text }] : []);
  // pre-booking reassurance: if we're about to send the Booking Link and the lead still has an unresolved question, answer it FIRST
  let bookPrepend = '';
  if (firesBooking(target) && preBookQuestion) {
    if (preBookPrice && !c.addressed.price) { bookPrepend = BOOK_PRICE_COMBO; } // price asked at the link, never deflected → combo: main price line + call-reframe (applySayOnce marks addressed AFTER, so it isn't stripped)
    else bookPrepend = BOOK_REASSURE;                                                                       // already deflected, or a non-price question → generic call-reframe
  }
  let firstMsg = true;
  for (const s of tsteps) {
    if (s.t === 'flow') steps.push({ type: 'flow', name: s.name, flow_ns: flowNsByName(s.name) });
    else {
      let txt = fillBrackets(s.text, brackets);
      if (firstMsg) {
        if (openerSwap) txt = txt.replace(OPENER_RE, openerSwap.replace(/[.!,…\s]+$/, '').trim() + ', '); // swap the script's OWN opener for the de-escalating word, always ", " (robust even when the opener ends in an emoji)
        if (bookPrepend) txt = bookPrepend.replace(/[\s.]+$/, '') + '. ' + txt;                           // reassurance leads, then the booking line
        if (faq) txt = _bridgeOn(txt);                                                                    // FAQ / price deflect answered above (bubble 1) → bridge the script move: "I hear you, so.." → "and i hear you, so.."
        firstMsg = false;
      }
      steps.push({ type: 'message', text: txt });
    }
  }
  c.nodeId = target.id; c.sent.add(target.id);
  // CHAIN continue-arrows (no-wait): fire straight into the next message(s) in the SAME turn, no pause for a reply
  let chainFrom = target, hops = 0;
  while (hops++ < 5) {
    const ce = (outg[chainFrom.id] || []).find(e => _isCont(e)) || _autoContEdge(chainFrom, outg[chainFrom.id] || []);
    if (!ce) break;
    const nxt = byId[ce.to]; if (!nxt || c.sent.has(nxt.id)) break;
    const ns = nxt.steps || (nxt.text ? [{ t: 'msg', text: nxt.text }] : []);
    for (const s of ns) { if (s.t === 'flow') steps.push({ type: 'flow', name: s.name, flow_ns: flowNsByName(s.name) }); else steps.push({ type: 'message', text: fillBrackets(s.text, {}) }); }
    c.nodeId = nxt.id; c.sent.add(nxt.id); chainFrom = nxt;
  }
  if (c.nodeId === 'gate') c.pastGate = true; // reached the Gate → from here the script handles money itself
  const finalSteps = applySayOnce(steps, c);
  if (priceReply || bookPrepend === BOOK_PRICE_COMBO) c.addressed.price = true; // price was handled this turn — lock it so we never re-deflect (applySayOnce already kept the first occurrence)
  return { steps: finalSteps, nodeId: c.nodeId, thought, profile: c.leadProfile, confidence: 0.85, empty: !finalSteps.length,
    _dbg: { target: target && target.id, read: _readDbg, quote: _quoteDbg, faq: faq ? faq.id : null, bookNode: !!(target && firesBooking(target)), preBookQuestion, preBookPrice, pastGate: !!c.pastGate, addressedPrice: !!(c.addressed && c.addressed.price), bookPrepend: bookPrepend ? bookPrepend.slice(0, 25) : '' } };
}
// a "continue" arrow = fire straight into the next message without waiting for a reply (marked cont=true or label >> / ⚡)
function _isCont(e) { return !!(e && (e.cont || /(^|\s)(>>|⚡|continue)\b/i.test(e.label || ''))); }
// IMPLICIT continue: a node with exactly ONE unconditional out-edge whose own message is NOT a question is an ack/reflection
// ("Nice, so you already think like an owner." → gate). No branch = nothing to wait for → flow straight on, same turn.
// Questions (end in "?" after trailing emoji/space) still pause for the reply; conditional edges (a labelled branch) are untouched.
function _autoContEdge(node, outEdges) {
  if (!node || !Array.isArray(outEdges) || outEdges.length !== 1) return null;
  const e = outEdges[0];
  if ((e.label || '').trim()) return null; // labelled = a routing branch, not a continue
  const stripped = (_msgText(node) || '').replace(/[\s\u{1F300}-\u{1FAFF}☀-➿⬀-⯿]+$/u, '').trim();
  if (stripped.endsWith('?')) return null; // it's a question → wait for the reply
  return e;
}
// recognised SCRIPT openers — a swap ONLY ever replaces one of these (so the body can never be touched). Matches the leading ack phrase up to the first . , or !.
const OPENER_RE = /^((?:got it|gotcha|nice|love that|ah|i hear you|fair enough|fair|perfect|cool|sure|okay|ok|great|sweet|yeah|awesome|amazing|right|word|totally|for sure|haha)\b[^.?!,]*?(?:[.!,]|\s*[\u{1F300}-\u{1FAFF}☀-➿⬀-⯿]))\s*/iu; // terminates at sentence punct OR an emoji so it can't swallow the next clause ("Perfect 🙌 Here's the link")

// SAY-ONCE lines: a canned deflection is said at most ONCE per convo. After that, code STRIPS a repeat
// (keeps the human ack + the forward step). On a genuine block, the model uses the escalation line instead.
const SAY_ONCE = [
  { topic: 'price', sig: /different types of packages/i,
    strip: /we have different types of packages[^.?!]*?best fit for you[,.]?\s*/i,
    line: "We have different types of packages so it really comes down to what would be the absolute best fit for you.",
    escalation: "Totally get wanting a number, but honestly it really depends on your situation, so I can't throw out an exact figure." }, // CALL-FREE: this ladder only fires PRE-gate (post-gate priceReply is suppressed), where the lead hasn't heard of a call yet
];
const PRICE_DEFLECT_LINE = SAY_ONCE[0].line;
const BOOK_REASSURE = "For sure, the goal of the call is to see if there's a fit and our head coach can walk you through how everything works.";
// price-blocker ladder lines (rung 3 and 4) — a lead who keeps shoving for a number after the escalation
const PRICE_FINAL_PUSH = "Like I said, we've got different packages and the goal is always to make it work for you based on your situation, so I genuinely can't give you an exact number right now."; // CALL-FREE (pre-gate only)
const PRICE_HOLD_SHORT = "Like I said, it really just comes down to your situation 🙏"; // CALL-FREE (pre-gate only)
// price question RIGHT at the booking link, never deflected before → stack the main price deflect + the call-reframe into one line, one "For sure", then the link
const BOOK_PRICE_COMBO = "For sure, " + PRICE_DEFLECT_LINE.charAt(0).toLowerCase() + PRICE_DEFLECT_LINE.slice(1) + " " + BOOK_REASSURE.replace(/^For sure,\s*the\b/i, 'The');
const firesBooking = n => (n.steps || []).some(s => s.t === 'flow' && /booking link/i.test(s.name || ''));
// HARD-STOPPER (#14 guardrail): when the bot can't safely handle a turn it hands to a human. Claimless universal holding line (shown to the lead / flagged to the setter; in autonomous mode this is where the auto-send is BLOCKED).
const ESCALATE_HOLDING = "Let me grab the right person to help you with this properly, give me one sec 🙏";
// FAQ layer: a lead throws a random question/objection mid-flow → answer it (msg 1, canned/verbatim) then bridge back to the normal move (msg 2, "and "+script). PRICE is NOT here (own machinery).
// The FAQ DATABASE is a swappable Supabase row (__faqs__) — replace the whole thing with one POST /api/faqs, no code change. See getFaqs().
// "and "+script, lowercasing the first letter so msg 2 reads as a continuation ("Nice, so.." → "and nice, so..")
const _bridgeOn = s => { const t = (s || '').replace(/^\s+/, ''); const i = t.search(/[A-Za-z]/); return 'and ' + (i >= 0 ? t.slice(0, i) + t[i].toLowerCase() + t.slice(i + 1) : t); };
// SHORT re-ask: after answering an FAQ with no forward move, re-pose just the node's QUESTION, not its whole body. Grab the last clause before the final "?" (cut at the last sentence-ender/emoji boundary), strip a leading and/so so the bridge doesn't double up.
function _shortReAsk(node) {
  const msgs = (node.steps || []).filter(s => s.t === 'msg' && s.text); // the question lives in the LAST message step — ignore VN-intro steps
  let t = (msgs.length ? msgs[msgs.length - 1].text : (node.text || '')).replace(/\s{2,}/g, ' ').trim();
  const qi = t.lastIndexOf('?');
  let clause;
  if (qi === -1) { const s = (t.match(/[^.?!]*[.?!]/g) || [t]).map(x => x.trim()).filter(Boolean); clause = s.pop() || t; }
  else {
    const q = t.slice(0, qi + 1);
    let cut = 0; const re = /[.!?]\s+|[\u{1F300}-\u{1FAFF}☀-➿⬀-⯿]\s*/gu; let m;
    while ((m = re.exec(q)) !== null) { if (re.lastIndex < q.length) cut = re.lastIndex; }
    clause = q.slice(cut).trim();
  }
  return clause.replace(/^(and so|and|so|but|ok|okay)\b[,\s]*/i, '').trim();
}
// kill em/en-dashes (classic AI tell) — replace with a comma. Leaves regular hyphens (payment-plan) alone.
function _noAiDash(s) { return (s || '').replace(/(\d)\s*[—–]\s*(\d)/g, '$1-$2').replace(/\s*[—–]\s*/g, ', ').replace(/,\s*,/g, ',').replace(/^\s*,\s*/, '').replace(/\s{2,}/g, ' ').trim(); }
// final post-process on composed message steps: say-once dedup + de-AI-dash
function _normMsg(s) { return (s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function applySayOnce(steps, c) {
  c.addressed = c.addressed || {};
  for (const st of steps) {
    if (st.type !== 'message' || !st.text) continue;
    for (const so of SAY_ONCE) {
      if (so.sig.test(st.text)) {
        if (c.addressed[so.topic]) st.text = st.text.replace(so.strip, '').replace(/^\s*[,—–-]\s*/, '').replace(/\s{2,}/g, ' ').trim();
        else c.addressed[so.topic] = true;
      }
    }
    st.text = _noAiDash(st.text);
  }
  let out = steps.filter(s => s.type === 'flow' || (s.text && s.text.trim())); // drop any step emptied by stripping
  // Bucket D: never re-send a line that's a verbatim repeat of the PREVIOUS setter turn (the "you just asked me the same thing again" call-out)
  const prevOut = [...(c.messages || [])].reverse().find(m => m.dir === 'out' && m.text && !/^🎙️|^⚡/.test(m.text));
  const prevNorm = prevOut ? _normMsg(prevOut.text) : '';
  if (prevNorm && prevNorm.length > 20) {
    const deduped = out.filter(s => s.type === 'flow' || _normMsg(s.text) !== prevNorm);
    if (deduped.some(s => s.type === 'message')) out = deduped; // only drop if a real message still remains (never go empty)
  }
  return out;
}
// keyword-match the lead's reply to the best branch — the "never die" fallback when the model fumbles
function _heuristicChoice(leadText, opts) {
  const tw = new Set(_toks(leadText)); let best = 0, bs = -1;
  opts.forEach((o, i) => { const ow = new Set(_toks(o.condition + ' ' + o.text)); let ov = 0; tw.forEach(w => { if (ow.has(w)) ov++; }); if (ov > bs) { bs = ov; best = i; } });
  return best;
}
async function _fillBracketsAI(client, node, profile, leadText, transcript) {
  const text = _msgText(node); const brs = [...new Set((text.match(/\[[^\]]+\]/g) || []))];
  if (!brs.length) return {};
  const sys = `Fill the [ ] placeholders in this script message so the FINISHED sentence reads natural and grammatically correct. Read the whole sentence with your fill in — it MUST flow.
MESSAGE: "${text}"
GROUNDING RULE (critical): the ONLY facts you may state about the lead are ones they ACTUALLY said in the conversation below. NEVER invent or assume a job, number, feeling, goal, or history they didn't state.
Recent conversation:
${transcript || '(none yet)'}
Facts gathered: ${JSON.stringify(profile)}
Lead's latest message: "${leadText}"
Fill rules, IN PRIORITY ORDER:
1. If the lead actually expressed something that fits a placeholder, use THEIR OWN words (e.g. they said "got ghosted" → fill "got ghosted", NOT the placeholder's example word).
2. If the lead did NOT give that info, fill with a NEUTRAL phrasing that makes NO specific claim about them — a vague universal ("a better life for you", "more freedom") is fine, but NEVER a specific feeling / job / number / history they didn't mention (never "overwhelming", "the 9-5", "your business", "out of the 9-5" unless they literally said it).
3. The text after a colon in a placeholder (e.g. [their goal: a better life]) is ONLY a style example — use it as a fallback ONLY if it asserts nothing specific; never upgrade it into a factual claim about them.
4. For a "[a / b / c]" slash-placeholder, pick the option that fits what they actually said; if nothing fits, pick the most neutral.
- Keep it short, in the lead's voice, grammatically complete (add small connective words so "want [goal]" reads "want to supplement the income"). Match the EXACT slot: do NOT repeat a word that already sits right next to the placeholder (if the text says "want [goal]" your fill must not start with "want"; if it says "that got [word]" don't start with "got" — fill something that reads right after the existing words). Output ONLY the words that replace the placeholder — NEVER the placeholder name, a label, a colon, or brackets.
Output ONLY JSON mapping each exact placeholder string to its filled value, e.g. {"${brs[0]}":"..."}.`;
  const r = await client.messages.create({ model: 'claude-sonnet-5', max_tokens: 300, system: sys, messages: [{ role: 'user', content: 'Fill them. JSON only.' }] }).catch(() => null);
  const txt = r ? ((r.content.find(b => b.type === 'text') || {}).text || '') : '';
  try { const i = txt.indexOf('{'), j = txt.lastIndexOf('}'); return JSON.parse(txt.slice(i, j + 1)); } catch (e) { return {}; }
}

// ---------- Follow-Up suggestion generator (Phase 1) ----------
// The lead went quiet after we spoke. Draft the next NUDGE from Michael's proven FU bank,
// fitting wherever the conversation actually is. Suggestion-only — a setter approves it.
const FU_BANK = `PRE-BOOKING FOLLOW-UP LADDERS (one a day, escalating). Pick the line that fits where the convo actually is; don't repeat anything already sent.

NEVER REPLIED AT ALL (opening nudges): "[name]?" · "👀" · "I'd like to get a quick picture of where you're at and what you're after, so I can point you in the right direction. Is this your first time building something online, or have you had a go before?"

QUIET AFTER "did you watch the first video?": "👋" · "Quick one before we dive in, step one is the first training video, it's 10 minutes 👇 did you watch it yet?" (resend access link)

QUIET AFTER "why now?": "Just popping back here 😊" · "hey [name], you said you want [their goal, their words]. Is that still the plan or has something changed since we spoke?"

SHARED POOL LINES — each sent ONCE per lead EVER (check the transcript; never reuse one already sent):
- "Just curious where your head's at. 1 to 10, how serious are you about actually making this happen?"
- "Real quick, where are you at with this - still looking into it or has it dropped down the list?"
- "I don't want to keep filling up your inbox, so I'll leave you with one last message 😊 Is there a better time for us to pick this up?"  (the close — only near the end)

BUMPS (no-question pokes): "👋" · "Are you getting my messages? 🙂" — use at most ONCE, only early (FU1/FU2), never twice.

LATE / BREAK-UP: "Hey [name] 👋 how's the challenge going, did you get your first products up yet? And you said [their reason], how's that looking now?"`;

// FUE1 = a FIXED copy/paste email (NOT AI). Its only job: bounce them back to the live Telegram chat.
const FU_LINK = 'https://telegram.me/Paul_marvin_abbot';
// ── FU VARIATIONS (fixed, no AI). 3 per rung. A lead who re-enters a rung cycles to the next variant
//    (c.fuSeenDm[rung] / c.fuSeenEm[rung] counts the sends; index = count % 3). "[name]" fills from first name.
const FU_DM_VARIANTS = {
  1: ['[name]?', '[name] you about?', 'you still there [name]?'],
  2: ['Just popping back here 😊', 'Hey [name], circling back — still keen or has it dropped off?', "No rush [name], just didn't want this to slip through the cracks"],
  3: ['Real quick [name], still looking into this or has it dropped down the list?', 'Where you at with this [name]? Still interested or should I leave you to it?', 'Just curious [name], 1 to 10 how serious are you about actually making this happen?'],
  4: ["Last thing from me [name] 😊 is there a better time for us to pick this up?", "Not trying to fill your inbox [name], just let me know if now's not the right time", '[name], should I close this out or you still want in?'],
  5: ["Alright [name], I'll leave you to it — door's open if you ever change your mind 🙏", 'No worries [name], I\'ll stop here. Reach out anytime if you wanna get started', "Gonna leave it here [name] — you've got everything you need, just shout if you want a hand"],
};
const EMAIL_VARIANTS = {
  1: [
    { subject: 'did you see my reply?', body: `Hey, Paul here 👋\n\nShot you a message over on Telegram and wanted to make sure it didn't get buried — didn't want you thinking I left you on read lol.\n\nYou seeing my reply here? 👇\n${FU_LINK}\n\nEven a quick 👍 back lets me know you got it.\n\n— Paul` },
    { subject: 'you around?', body: `Hey, it's Paul 👋\n\nDropped you a message on Telegram and didn't hear back — just want to make sure it actually reached you.\n\nJump back in here 👇\n${FU_LINK}\n\n— Paul` },
    { subject: 'quick one', body: `Hey, Paul here.\n\nMy last message on Telegram went quiet — no stress, just didn't want you to miss it.\n\nHere's the thread 👇\n${FU_LINK}\n\nShoot me a reply when you get a sec.\n\n— Paul` },
  ],
  2: [
    { subject: 'did I lose you?', body: `Just checking in, our chat went quiet on Telegram and I don't want you to miss out on the help you've already got access to.\n\nYou can jump back in here 👇\n${FU_LINK}\n\nTalk soon,\nPaul` },
    { subject: 'still with me?', body: `Hey, Paul here.\n\nWe went quiet on Telegram — totally get it, life gets busy. But you've already got access to everything, would hate for it to sit there unused.\n\nPick it back up here 👇\n${FU_LINK}\n\nPaul` },
    { subject: 'you good?', body: `Hey, it's Paul.\n\nHaven't heard from you since our Telegram chat — just want to make sure you're not stuck on anything.\n\nI'm right here 👇\n${FU_LINK}\n\nPaul` },
  ],
  3: [
    { subject: 'last one from me', body: `Hey, Paul here.\n\nDon't want to keep cluttering your inbox so this'll be my last one. You've still got access to everything on your end — be a shame to let it go to waste.\n\nIf you wanna pick it back up, I'm right here 👇\n${FU_LINK}\n\nNo worries either way — door's open.\nPaul` },
    { subject: 'closing this out', body: `Hey, it's Paul.\n\nI'll stop reaching out after this — don't want to be that guy in your inbox. But everything's still there waiting if you want it.\n\nOne tap and we pick up where we left off 👇\n${FU_LINK}\n\nAll the best either way,\nPaul` },
    { subject: 'door is open', body: `Hey, Paul here.\n\nThis is my last nudge — no hard feelings if the timing's off. Just know the help you unlocked is still sitting there for you.\n\nWhenever you're ready 👇\n${FU_LINK}\n\nPaul` },
  ],
};
// pick the right variant for a lead based on how many times they've been through this rung on this channel
function pickFuDm(step, seen, firstName) {
  const list = FU_DM_VARIANTS[step] || ['[name]?'];
  let t = list[(seen || 0) % list.length];
  return firstName ? t.replace(/\[name\]/g, firstName) : t.replace(/\[name\]\??,?\s*/g, '').replace(/^\s*,\s*/, '').trim() || 'You there?';
}
function pickFuEmail(step, seen) {
  const list = EMAIL_VARIANTS[step] || EMAIL_VARIANTS[1];
  return list[(seen || 0) % list.length];
}

async function generateFuSuggestion(c, step) {
  // FU1 is ALWAYS just "[FirstName]?" — fixed, no AI (Michael's rule, stated repeatedly).
  if (step === 1) {
    const fn = c.firstName || (c.realName || '').trim().split(/\s+/)[0] || (c.name || '').trim().split(/\s+/)[0] || '';
    c.fuSuggestion = { text: fn ? `${fn}?` : 'You there?', step, t: Date.now() }; touch(c); return;
  }
  if (!ANTHROPIC_API_KEY) { c.fuSuggestion = { text: '(set ANTHROPIC_API_KEY)', step, t: Date.now(), stub: true }; return; }
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
    const transcript = transcriptOf(c);
    const scriptText = (await getScriptText()) || NO_SCRIPT;
    const firstName = c.firstName || (c.realName || '').trim().split(/\s+/)[0] || (c.name || '').trim().split(/\s+/)[0] || '';
    const tone = step <= 2 ? 'gentle' : step <= 4 ? 'a bit more direct' : 'a graceful break-up (give them an easy out)';
    const msg = await client.messages.create({
      model: 'claude-sonnet-5', max_tokens: 200,
      system: `You are Paul, an FFC (Faceless Funnel Challenge) DM setter. A lead went quiet — pick the NEXT follow-up NUDGE. This is follow-up #${step}.

⛔ ABSOLUTE RULE — VERBATIM FROM THE FU BANK. You do NOT write copy. You SELECT one exact line from the FU BANK below and reproduce it CHARACTER-FOR-CHARACTER.
- NO adding a greeting or the lead's name if the line doesn't already contain "[name]" (e.g. the line is "Just popping back here 😊" → output EXACTLY that, NOT "Hey Nathan, just popping back here 😊").
- NO rephrasing, NO combining lines, NO "in that style" custom writing. If it's not a line in the bank, it's WRONG.
- The ONLY edits allowed: substitute a literal bracket token that appears IN the chosen line ([name], [their goal], [their reason]) with the real value from the transcript; if unknown, drop just that token.
- NEVER re-send/re-ask a line from the main SCRIPT (script is only to identify the STAGE).

How to pick the line:
- Find the LAST thing we said that they didn't answer → which FU-bank ladder maps to it:
  · Never replied to the very first setter message → "NEVER REPLIED AT ALL" ladder (FU1 = literally "[name]?").
  · Quiet after "did you watch the first video?" → that ladder.
  · Quiet after "why now?" → that ladder.
- Follow-up #${step} = the Nth rung of that ladder (earlier = gentler).
- NEVER reuse a line already in the transcript — especially the once-ever SHARED POOL lines.
- Output ONLY the line text. No preamble, no quotes, no explanation.

FU BANK (your ONLY allowed source — copy a line verbatim):
${FU_BANK}

SCRIPT (reference ONLY — to identify the stage; do NOT copy lines from it):
${scriptText}`,
      messages: [{ role: 'user', content: `The lead's first name is: ${firstName || '(unknown)'} — use it to fill any [name] token (never leave the literal "[name]" in the output; if unknown, drop it).\n\nTranscript so far:\n${transcript}\n\nWrite follow-up #${step}.` }],
    });
    const fuOut = (msg.content.find(b => b.type === 'text') || {}).text || '';
    c.fuSuggestion = { text: fuOut.trim(), step, t: Date.now() };
  } catch (e) {
    c.fuSuggestion = { text: `(FU brain error: ${e.message})`, step, t: Date.now(), stub: true };
  }
  touch(c);
}
// AI-draft a 1:1 FU EMAIL (subject + body) for a lead in an email rung (fue1-3) — mirrors generateFuSuggestion.
async function generateEmailFuSuggestion(c, step) {
  if (!ANTHROPIC_API_KEY) { c.emailFuSuggestion = { subject: '', body: '(set ANTHROPIC_API_KEY)', step, t: Date.now(), stub: true }; return; }
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
    const transcript = transcriptOf(c);
    const firstName = c.firstName || (c.realName || '').trim().split(/\s+/)[0] || (c.name || '').trim().split(/\s+/)[0] || '';
    const tone = step === 1 ? 'warm, soft nudge — just re-open the door' : step === 2 ? 'lead with the value, then offer the quick call' : 'remove the friction — ask straight what is holding them back';
    const msg = await client.messages.create({
      model: 'claude-sonnet-5', max_tokens: 320,
      system: `You are Paul from the Faceless Funnel Challenge (FFC), writing a 1:1 FOLLOW-UP EMAIL to a lead who went quiet on DMs. This is email follow-up #${step} — tone = ${tone}.
RULES:
- Short, personal, human — reads like a real person typed it, NOT marketing. 2-5 short lines.
- Reference what you actually know about them from the transcript (their goal/situation) naturally.
- Goal: re-engage → get them on a quick call with our Head Coach. Never pushy, never desperate.
- Plain text only (no markdown, no links, no images). Sign off as "Paul".
- Output ONLY compact JSON: {"subject":"<short, lowercase-ish, under 6 words, NO emojis in the subject>","body":"<the email text>"}`,
      messages: [{ role: 'user', content: `Lead first name: ${firstName || '(unknown)'} — use naturally, drop if unknown (never leave a literal [name]).\n\nTranscript:\n${transcript}\n\nWrite FU email #${step}. JSON only.` }],
    });
    const txt = (msg.content.find(b => b.type === 'text') || {}).text || '';
    let p = null; try { const i = txt.indexOf('{'), j = txt.lastIndexOf('}'); p = JSON.parse(txt.slice(i, j + 1)); } catch (e) {}
    c.emailFuSuggestion = (p && p.body) ? { subject: (p.subject || '').trim(), body: (p.body || '').trim(), step, t: Date.now() } : { subject: '', body: txt.trim(), step, t: Date.now() };
  } catch (e) {
    c.emailFuSuggestion = { subject: '', body: `(email FU brain error: ${e.message})`, step, t: Date.now(), stub: true };
  }
  touch(c);
}

// ---------- server ----------
const app = express();
app.use(express.json());

// --- password gate: protects the UI + all data APIs; leaves machine webhooks OPEN ---
// (gating /manychat/* or /ingest/tg would break live lead capture)
const GATE_PW = process.env.GATE_PW || '353535';
const GATE_OPEN = ['/manychat/', '/ingest/', '/health', '/tg-file/'];
app.use((req, res, next) => {
  if (GATE_OPEN.some(p => req.path.startsWith(p))) return next();
  const h = req.headers.authorization || '';
  if (h.startsWith('Basic ')) {
    const pass = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
    if (pass === GATE_PW) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="FFC Setter"').status(401).send('Password required.');
});

// Always serve the latest UI: .html pages (all JS is inline) must revalidate every load so a deploy
// is picked up instantly — no more stale cached dashboard. Other static assets cache normally.
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  }
}));

// Build stamp (changes every deploy — the process restarts). The UI polls this and auto-reloads
// an OPEN tab when it changes, so setters never sit on a stale cached dashboard after a deploy.
const BUILD_VERSION = String(Date.now());
app.get('/api/version', (_req, res) => { res.set('Cache-Control', 'no-store'); res.json({ version: BUILD_VERSION }); });

// DEBUG: ring buffer of the last raw inbound payloads (to discover what ManyChat sends on media)
const RAW_INBOUND = [];
function captureRaw(tag, body) {
  RAW_INBOUND.unshift({ t: new Date().toISOString(), tag, body });
  if (RAW_INBOUND.length > 20) RAW_INBOUND.pop();
}
app.get('/api/debug/inbound', (req, res) => {
  if (req.query.key !== 'clawd26') return res.status(403).json({ error: 'nope' });
  res.json(RAW_INBOUND);
});

// 🔔 Telegram ping → setter group when a lead needs review. Keeps the web app as-is;
// setters just get a native push on an app they already have. Deep-links back to the lead.
// Secrets live as Render env vars (never in code); if unset, this no-ops silently.
const SETTER_TG_BOT = process.env.SETTER_TG_BOT_TOKEN || '';
const SETTER_TG_CHAT = process.env.SETTER_TG_CHAT_ID || '';
const LEADY_HOOK_URL = process.env.LEADY_HOOK_URL || ''; // Zapier Catch Hook → "leady-notifications" zap posts to Slack #leady-notifications
const SETTER_APP_URL = process.env.APP_URL || 'https://ffc-setter-dashboard.onrender.com';
const PING_COOLDOWN_MS = 150000; // don't re-ping the same lead within 2.5 min (burst messages)
async function notifyNeedsReview(c, preview) {
  if (!SETTER_TG_BOT && !SETTER_TG_CHAT && !LEADY_HOOK_URL) return; // nothing configured → no-op
  if (c._lastPingT && Date.now() - c._lastPingT < PING_COOLDOWN_MS) return;
  c._lastPingT = Date.now();
  const name = c.realName || c.name || 'Lead';
  const snip = (preview || '').replace(/\s+/g, ' ').slice(0, 160);
  const link = `${SETTER_APP_URL}/?lead=${encodeURIComponent(c.id)}`;
  // Telegram setter group
  if (SETTER_TG_BOT && SETTER_TG_CHAT) {
    const txt = `🔔 Needs review — ${name}\n"${snip}"\n→ ${link}`;
    try {
      await fetch(`https://api.telegram.org/bot${SETTER_TG_BOT}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: SETTER_TG_CHAT, text: txt, disable_web_page_preview: true })
      });
    } catch (e) { console.error('[setter-ping]', e.message); }
  }
  // Zapier Catch Hook → "leady-notifications" zap formats + posts to Slack #leady-notifications
  // (send raw fields; the zap builds the Slack message + "Open in app →" link)
  if (LEADY_HOOK_URL) {
    try {
      await fetch(LEADY_HOOK_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, preview: snip, link })
      });
    } catch (e) { console.error('[leady-ping]', e.message); }
  }
}

// 1) ManyChat External Request lands here on every inbound message
app.post('/manychat/inbound', async (req, res) => {
  // ManyChat passes subscriber fields; accept many possible shapes/keys
  const b = req.body || {};
  captureRaw('inbound', b);
  const pickv = (...ks) => { for (const k of ks) { if (b[k] != null && String(b[k]).trim() !== '') return String(b[k]).trim(); } return ''; };
  try { fs.appendFileSync(path.join(__dirname, 'inbound.log'), new Date().toISOString() + ' ' + JSON.stringify(b) + '\n'); } catch {}
  const sid = pickv('subscriber_id', 'id', 'user_id', 'contact_id', 'key') || 'unknown';
  const text = pickv('text', 'last_input_text', 'last_text_input', 'last_text', 'message', 'last_input');
  b.name = b.name || [pickv('first_name'), pickv('last_name')].filter(Boolean).join(' ') || pickv('full_name', 'username');
  let c = db.conversations.find(x => x.subscriber_id === sid);
  if (!c) {
    c = { id: 'mc-' + sid, subscriber_id: sid, name: b.name || 'Lead ' + sid.slice(-4), handle: b.user_name || '', channel: 'Telegram', avatarColor: '#0084FF', mode: 'approve', tag: 'review', updated: Date.now(), lead: {}, aiRead: [], nextStep: '', messages: [], suggestion: null };
    db.conversations.unshift(c);
  } else if (b.name && /^Lead \d{4}$/.test(c.name || '')) {
    c.name = b.name; // upgrade a nameless "Lead 1234" placeholder once a real name arrives
  }
  if (text) {
    // DEDUPE (2026-12-01): we run TWO forwards — Default Reply + a "needs-reply tag added" automation (the latter
    // catches replies swallowed while a contact is mid ManyChat-flow). Both can POST the SAME inbound. If the latest
    // stored inbound has identical text within 60s, this is the duplicate → ACK empty, don't re-log or re-run the brain.
    const _lastIn = [...c.messages].reverse().find(m => m.dir === 'in');
    if (_lastIn && _lastIn.text === text && (Date.now() - _lastIn.t) < 60000) {
      return res.json({ version: 'v2', content: { type: 'telegram', messages: [] } });
    }
    c.messages.push({ dir: 'in', text, t: Date.now() });
    notifyNeedsReview(c, text); // 🔔 fire-and-forget setter push (no-ops if env unset)
    c.fuStep = 0; c.fuDm = false; c.fuEm = false; delete c.fuAnchorT; delete c.fuSuggestion; delete c.emailFuSuggestion; // lead re-engaged → reset the paired FU ladder (re-anchors when the setter next replies)
    // BRIDGE: match this text to a recent proxy text to link tgId <-> this convo
    if (!c.tgId) {
      const n = norm(text);
      if (n && !COMMON.has(n) && n.length >= 3) {
        const hit = TG_TEXTS.find(e => e.norm === n && Date.now() - e.t < BRIDGE_WINDOW);
        if (hit && !convoByTg(hit.tgId)) linkTg(hit.tgId, c);
      }
    }
  } else {
    // media (null text): the proxy delivers the REAL file — don't log a placeholder.
    // record a media event so an unlinked proxy media can timing-match to this convo,
    // and claim any already-held media for a tgId within the window.
    MC_MEDIA.unshift({ convoId: c.id, t: Date.now(), claimed: !!c.tgId });
    if (MC_MEDIA.length > 60) MC_MEDIA.pop();
    if (c.tgId && HELD_MEDIA[c.tgId]) { const held = HELD_MEDIA[c.tgId]; delete HELD_MEDIA[c.tgId]; held.forEach(m => pushMedia(c, m)); }
    else if (!c.tgId) {
      const tgId = Object.keys(HELD_MEDIA).find(k => (HELD_MEDIA[k] || []).some(m => Date.now() - m.t < BRIDGE_WINDOW));
      if (tgId) linkTg(tgId, c);
    }
  }
  enrichEmail(c).catch(() => {}); // fire-and-forget: grab saved email on first contact
  // ⏱️ ACK MANYCHAT INSTANTLY, run the brain in the BACKGROUND. The External Request (Dynamic Block)
  // times out at ~10s; the brain (triage + routing LLM calls) measured ~13s → every slow turn errored
  // ("Error completing request" — 191 logged) and the inbound was lost. In APPROVE mode (the only live
  // posture) ManyChat doesn't need the suggestion in the response — the setter reads it off the dashboard —
  // so we reply empty NOW and fill the suggestion a few seconds later. AUTO mode (hard-locked off) stays
  // synchronous below since it must return the text to ManyChat.
  // BRAIN: suggestV2 (state machine) for gated sids, else old freeform suggest(). V2 falls back to suggest().
  const runBrain = async () => {
    let s;
    if (text) {
      await refreshFlowMap().catch(() => {}); // flow-name → ns map (10-min cache) so automation steps resolve
      const useV2 = LIVE_V2_ALL || LIVE_V2_SIDS.has(String(c.subscriber_id));
      if (useV2) {
        try {
          const v2 = await suggestV2(c);
          if (v2 && (v2.steps || []).length) {
            s = v2;
            s.text = s.text || (s.steps || []).filter(x => x.type === 'message').map(x => x.text).join('\n');
            c.needsHuman = v2.handoff ? (v2.reason || 'uncertain') : null; // hard-stopper → flag for a human
          } else s = await suggest(c); // V2 empty → old brain
        } catch (e) { console.error('[v2] fell back to suggest():', e.message); s = await suggest(c); }
      } else s = await suggest(c);
    } else s = c.suggestion; // no new text → keep existing suggestion
    c.suggestion = s; c.tag = c.mode === 'auto' ? 'auto' : 'review'; touch(c);
    return s;
  };

  if (!(c.mode === 'auto' && AUTO_SEND_ENABLED)) {
    touch(c); // persist the inbound message NOW (before the slow brain) so nothing is lost
    res.json({ version: 'v2', content: { type: 'telegram', messages: [] } }); // ACK instantly — setter sends from dashboard
    runBrain().catch(e => console.error('[inbound bg brain]', e.message)); // suggestion fills in a few sec later
    return;
  }
  // AUTO (hard-locked off): must await the brain to answer ManyChat with the text
  const s = await runBrain();
  c.messages.push({ dir: 'out', text: s.text, t: Date.now() }); touch(c);
  return res.json({ version: 'v2', content: { type: 'telegram', messages: [{ type: 'text', text: s.text }] } });
});

// 1b) MIRROR — ManyChat automations (e.g. the /start welcome flow) POST each of their
// steps here so the setter sees the full exchange the automation ran (email ask, access
// delivery, the lead's email reply). Does NOT generate an AI suggestion or send anything.
// Body: { subscriber_id, text, dir?: 'out'|'in' (default out), label? }
app.post('/manychat/mirror', (req, res) => {
  const b = req.body || {};
  const pickv = (...ks) => { for (const k of ks) { if (b[k] != null && String(b[k]).trim() !== '') return String(b[k]).trim(); } return ''; };
  try { fs.appendFileSync(path.join(__dirname, 'inbound.log'), new Date().toISOString() + ' MIRROR ' + JSON.stringify(b) + '\n'); } catch {}
  const sid = pickv('subscriber_id', 'id', 'user_id', 'contact_id', 'key');
  let text = pickv('text', 'message', 'last_input_text', 'last_text_input', 'last_text', 'last_input');
  const label = pickv('label');
  if (label) text = `⚙️ ${label}${text ? ': ' + text : ''}`;
  const MC_OK = { version: 'v2', content: { messages: [] } }; // ManyChat-compatible response (no "invalid format" warning)
  if (!sid || !text) return res.json(MC_OK);
  const dir = pickv('dir', 'direction').toLowerCase().startsWith('in') ? 'in' : 'out';
  let c = db.conversations.find(x => x.subscriber_id === sid);
  if (!c) {
    b.name = b.name || [pickv('first_name'), pickv('last_name')].filter(Boolean).join(' ') || pickv('full_name', 'username');
    c = { id: 'mc-' + sid, subscriber_id: sid, name: b.name || 'Lead ' + sid.slice(-4), handle: pickv('user_name'), channel: 'Telegram', avatarColor: '#0084FF', mode: 'approve', tag: 'review', updated: Date.now(), lead: {}, aiRead: [], nextStep: '', messages: [], suggestion: null };
    db.conversations.unshift(c);
  }
  // dedupe: ignore identical dir+text within 15s (ManyChat can retry External Requests)
  const last = c.messages.at(-1);
  if (last && last.dir === dir && last.text === text && Date.now() - last.t < 15000) return res.json(MC_OK);
  // mirrored automation narration (e.g. the Welcome flow). Status is derived purely from who
  // spoke last: an OUTBOUND welcome = we spoke last = "Replied" (waiting on them) → FU if they go
  // silent. Only the lead actually messaging back (via /manychat/inbound) = "Needs review".
  c.messages.push({ dir, text, t: Date.now(), mirror: true });
  if (dir === 'in' && pickv('email')) c.email = c.email || pickv('email');
  touch(c);
  res.json(MC_OK);
});

// 2) dashboard feeds
// status is DERIVED from the last message: they messaged last -> "review" (needs reply);
// we messaged last & recent -> "replied"; we messaged last & gone quiet -> escalates into the
// follow-up ladder FU1..FU5 by how long they've been silent (Follow-Up system, Phase 1 plumbing).
// FU ladder = a POINTER (c.fuSent, 0-5) + a GAP before the NEXT rung is due, measured from OUR last message.
// The rung is owned by the pointer (always fires in order, one at a time) — NOT derived from elapsed time
// (that was the old bug: sending FU1 re-read as FU1 forever). GAP[fuSent] = hours to wait before FU(fuSent+1).
// Cadence preserved from the old cumulative thresholds [1,13,37,61,133] → inter-rung gaps below. CONFIG — tweakable.
// FU1 @1h after our last msg · FU2 @+12h after FU1 sent · FU3 @+24h · FU4 @+24h · FU5 @+72h. Pointer resets to 0 on any lead reply.
const FU_GAPS_H = [1, 24, 24, 24, 24]; // FU1 +1h, then 24h between every rung after
// PAIRED FU LADDER (rebuilt 2026-12-01). Each rung N fires on BOTH channels at once → the lead shows in FU_N
// AND FUE_N (email pair only on rungs 1-3) simultaneously; the setter blasts both. Sending a channel clears that
// box; once both done (or DM-only on rungs 4-5) the lead goes dormant until the NEXT rung's timer, then reappears
// one rung up. Clock = c.fuAnchorT (start of the current rung's wait) — a PARTIAL send does NOT reset it, so the
// still-pending channel stays visible. c.fuStep = rungs fully completed (0-5); c.fuDm/c.fuEm = this rung's done-flags.
const FU_EMAIL_RUNGS = 3; // rungs 1..3 are DM+email paired; 4,5 are DM-only break-ups
function fuTags(c) {
  // outcome states pull a lead OUT of the FU sequence entirely (no nudges): booked a call / took the call / closed.
  if (c.closed || c.callBooked || c.booked || c.ltfu || c.won || c.blSent) return ['replied'];
  const last = c.messages && c.messages.at(-1);
  if (!last) return ['review'];
  if (last.dir === 'in' || last.mirror) { // lead (or a bot-automation mirror) spoke last → a human must act
    if (c.manualRepliedAt && last.t <= c.manualRepliedAt) return ['replied'];
    return ['review'];
  }
  const step = c.fuStep || 0;             // a REAL setter spoke last → FU flow
  if (step >= 5) return ['cold'];         // FU5 break-up done → Cold (reopens to review if they ever reply)
  const anchor = c.fuAnchorT || last.t;   // clock start for this rung (fallback: last setter msg)
  if ((Date.now() - anchor) / 3600000 < FU_GAPS_H[step]) return ['replied']; // dormant until this rung is due
  const n = step + 1;                      // rung n is ACTIVE — ONE box (fu_n) holds both the DM nudge + the email draft
  const dmDone = !!c.fuDm, emDone = (n > FU_EMAIL_RUNGS) || !!c.fuEm;
  return (dmDone && emDone) ? ['replied'] : ['fu' + n]; // stays in the box until BOTH channels are sent
}
const statusOf = (c) => fuTags(c)[0]; // primary single status (back-compat for existing callers)
// advance the ladder when the setter actually SENDS on a due rung. channel = 'dm' | 'email'.
function fuAdvance(c, channel) {
  const step = c.fuStep || 0; if (step >= 5) return;
  const anchor = c.fuAnchorT || ((c.messages.at(-1) || {}).t) || Date.now();
  if ((Date.now() - anchor) / 3600000 < FU_GAPS_H[step]) return; // rung not due → not an FU send, leave the ladder
  c.fuAnchorT = anchor; // MATERIALIZE the rung clock so a partial send can't let it fall back to the just-sent msg's time (that reset the gap → emptied the box → email card vanished unsent). Fixes the paired-FU "both disappear" bug for leads with no stored anchor.
  const n = step + 1;
  if (channel === 'dm') { c.fuDm = true; delete c.fuSuggestion; c.fuSeenDm = c.fuSeenDm || {}; c.fuSeenDm[n] = (c.fuSeenDm[n] || 0) + 1; } // DM sent → clear card + cycle variant
  else { c.fuEm = true; delete c.emailFuSuggestion; c.fuSeenEm = c.fuSeenEm || {}; c.fuSeenEm[n] = (c.fuSeenEm[n] || 0) + 1; }           // email sent → clear card + cycle variant
  if (c.fuDm && (c.fuEm || n > FU_EMAIL_RUNGS)) {                    // BOTH done → clear the box, dormant, start next rung's clock
    c.fuStep = step + 1; c.fuDm = false; c.fuEm = false; c.fuAnchorT = Date.now();
    delete c.fuSuggestion; delete c.emailFuSuggestion;
  }
}
app.get('/api/conversations', (_req, res) =>
  // display name = real GHL checkout name whenever we have it; TG name / "Lead 1234" is only a fallback
  res.json(db.conversations.map(c => { const tags = fuTags(c); return { id: c.id, name: c.realName || c.name, handle: c.handle, channel: c.channel, avatarColor: c.avatarColor, mode: c.mode, tag: tags[0], tags, closed: !!c.closed, callBooked: !!c.callBooked, booked: !!c.booked, blSent: !!c.blSent, ltfu: !!c.ltfu, won: !!c.won, updated: c.updated, preview: (c.messages.at(-1) || {}).text || '' }; })));

app.get('/api/conversation/:id', async (req, res) => {
  const c = convo(req.params.id); if (!c) return res.status(404).json({ error: 'not found' });
  if (!c.email) await enrichEmail(c); // backfill email on open
  if (!c.realNameV2) await enrichRealName(c); // backfill real checkout name from GHL
  // upgrade a leftover "Lead 1234" placeholder if we already know the real name (e.g. mirror-created leads)
  if (c.realName && /^Lead \d{4}$/.test(c.name || '')) { c.name = c.realName; touch(c); }
  // Follow-Up suggestion: if this lead is overdue (fu1..fu5) and we spoke last, draft the next
  // nudge (once per step). Non-blocking — the thread auto-refreshes to pick it up in a few sec.
  const rungM = fuTags(c).map(t => /^fu([1-5])$/.exec(t)).find(Boolean); // the active rung (one box holds both channels)
  if (req.query.refu) { delete c.fuSuggestion; delete c.emailFuSuggestion; } // ?refu=1 forces fresh drafts
  if (rungM) {
    const step = parseInt(rungM[1], 10);
    const fn = c.firstName || (c.realName || '').trim().split(/\s+/)[0] || (c.name || '').trim().split(/\s+/)[0] || '';
    // DM nudge — pick the variant for this rung + how many times they've cycled through it (always re-sync, no AI)
    if (!c.fuDm) {
      const text = pickFuDm(step, (c.fuSeenDm || {})[step] || 0, fn);
      if (!c.fuSuggestion || c.fuSuggestion.text !== text) { c.fuSuggestion = { text, step, t: Date.now() }; touch(c); }
    } else if (c.fuSuggestion) delete c.fuSuggestion;
    // email — only on an email rung (1-3); pick the variant for this rung + cycle count
    if (step <= FU_EMAIL_RUNGS && !c.fuEm) {
      const e = pickFuEmail(step, (c.fuSeenEm || {})[step] || 0);
      if (!c.emailFuSuggestion || c.emailFuSuggestion.subject !== e.subject || c.emailFuSuggestion.body !== e.body) {
        c.emailFuSuggestion = { ...e, step, t: Date.now() }; touch(c);
      }
    } else if (c.emailFuSuggestion) delete c.emailFuSuggestion;
  } else { if (c.fuSuggestion) delete c.fuSuggestion; if (c.emailFuSuggestion) delete c.emailFuSuggestion; }
  res.json(c);
});

// 3) setter approves / sends own text -> push to ManyChat
app.post('/api/send', async (req, res) => {
  const { id, text } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  const out = (text || (c.suggestion && c.suggestion.text) || '').trim(); if (!out) return res.status(400).json({ error: 'empty' });
  if (!SEND_ENABLED) { return res.json({ ok: false, blocked: true, note: 'Sending is OFF (SEND_ENABLED not set). Nothing was sent to the lead.' }); }
  const wasFuDm = fuTags(c).includes('fu' + ((c.fuStep || 0) + 1)); // is the DM rung active right now? (compute BEFORE send)
  const r = await sendText(c.subscriber_id, out);
  if (wasFuDm) fuAdvance(c, 'dm');                                   // FU DM sent → clear the FU box, advance when the pair's done
  else { c.fuAnchorT = Date.now(); c.fuDm = false; c.fuEm = false; } // normal reply → restart this rung's clock
  c.messages.push({ dir: 'out', text: out, t: Date.now() }); c.suggestion = null; touch(c);
  res.json({ ok: true, manychat: r });
});

// 3a) EMAIL — setter sends a 1:1 email from support@ to the lead (human-approved; same SEND_ENABLED gate as DMs).
// Logged into the convo as an outbound '📧' message so the thread shows the full cross-channel history.
app.get('/api/email-status', (_req, res) => res.json({ ready: EMAIL_READY, from: GMAIL_SEND_AS, fromName: GMAIL_FROM_NAME }));
// DEBUG (keyed): force a convo into a given FU rung to test the paired ladder live. body {id, step, agoH}
app.post('/api/debug/fu', (req, res) => {
  if (req.query.key !== 'clawd26') return res.status(403).json({ error: 'nope' });
  const { id, step = 0, agoH = 99 } = req.body || {};
  const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  if (!c.messages.length || c.messages.at(-1).dir !== 'out' || c.messages.at(-1).mirror) c.messages.push({ dir: 'out', text: '(fu-test anchor)', t: Date.now() });
  c.fuStep = step; c.fuDm = false; c.fuEm = false; c.fuAnchorT = Date.now() - agoH * 3600000; delete c.fuSuggestion; delete c.emailFuSuggestion; touch(c);
  res.json({ ok: true, tags: fuTags(c), fuStep: c.fuStep });
});
app.post('/api/send-email', async (req, res) => {
  const { id, to, subject, body } = req.body || {};
  const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  const dest = (to || c.email || '').trim();
  if (!dest) return res.status(400).json({ error: 'no recipient email on this lead' });
  if (!subject && !body) return res.status(400).json({ error: 'empty email' });
  if (!EMAIL_READY) return res.json({ ok: false, blocked: true, note: 'Email not configured (GMAIL_* env missing).' });
  if (!SEND_ENABLED) return res.json({ ok: false, blocked: true, note: 'Sending is OFF (SEND_ENABLED not set). Nothing was emailed.' });
  try {
    const rung = (c.fuStep || 0) + 1; // single-box model: a lead in fu_rung is also the email rung if rung<=FU_EMAIL_RUNGS & email not yet sent
    const wasFue = fuTags(c).includes('fu' + rung) && rung <= FU_EMAIL_RUNGS && !c.fuEm; // email side still pending on an active rung?
    const r = await sendGmail({ to: dest, subject: (subject || '').trim(), body: (body || '').trim() });
    if (!c.email) c.email = dest; // remember it
    if (wasFue) fuAdvance(c, 'email'); // FU email sent → clear the FUE box, advance when the pair's done
    c.messages.push({ dir: 'out', channel: 'email', to: dest, subject: (subject || '').trim(), text: (body || '').trim(), t: Date.now() });
    touch(c);
    res.json({ ok: true, gmail: { id: r.id } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 3b) setter approves a MULTI-STEP suggestion (fire automation(s) + message(s)) — run in order
app.post('/api/send-sequence', async (req, res) => {
  const { id, steps } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  const seq = Array.isArray(steps) && steps.length ? steps : (c.suggestion && c.suggestion.steps) || [];
  if (!seq.length) return res.status(400).json({ error: 'no steps' });
  if (!SEND_ENABLED) { return res.json({ ok: false, blocked: true, note: 'Sending is OFF (SEND_ENABLED not set). Nothing was sent to the lead.' }); }
  const done = [];
  const GAP_MS = 3000; // human-like pause between stacked messages/automations
  let first = true;
  for (const s of seq) {
    if (!first) await new Promise(r => setTimeout(r, GAP_MS));
    first = false;
    if (s.type === 'flow' || s.fire) {
      const name = s.name || s.fire;
      const ns = s.flow_ns || flowNsByName(name);
      if (!ns) { done.push({ skipped: name, reason: 'no matching automation' }); continue; }
      await sendFlow(c.subscriber_id, ns);
      if ((name || '').toLowerCase().trim() === 'booking link') c.blSent = true; // booking link out → BL Sent inbox
      c.messages.push({ dir: 'out', text: `⚙️ fired automation: ${name}`, t: Date.now() });
      done.push({ fired: name });
    } else {
      const t = (s.text || s.say || '').trim(); if (!t) continue;
      await sendText(c.subscriber_id, t);
      c.messages.push({ dir: 'out', text: t, t: Date.now() });
      done.push({ sent: t });
    }
  }
  c.suggestion = null; c.tag = 'replied'; touch(c);
  res.json({ ok: true, steps: done });
});

// ---------- Main Script Flow whiteboard layout (shared across browsers/setters) ----------
let flowLayoutMem = null; // in-memory cache + fallback when no DB
app.get('/api/flow-layout', async (_req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate'); // never serve a stale layout
  if (USE_DB) {
    try {
      const rows = await sb(`${SB_TABLE}?id=eq.${FLOW_LAYOUT_ID}&select=data`);
      const layout = rows && rows[0] && rows[0].data && rows[0].data.layout;
      return res.json({ layout: layout || flowLayoutMem || null });
    } catch (e) { return res.json({ layout: flowLayoutMem || null }); }
  }
  res.json({ layout: flowLayoutMem || null });
});
app.post('/api/flow-layout', async (req, res) => {
  if ((req.body && req.body.editpw) !== WHITEBOARD_EDIT_PW) return res.status(403).json({ error: 'locked', note: 'whiteboard is edit-locked — unlock with the edit password to save' });
  const layout = req.body && req.body.layout;
  if (!layout || typeof layout !== 'object') return res.status(400).json({ error: 'no layout' });
  flowLayoutMem = layout;
  if (USE_DB) {
    try {
      await sb(`${SB_TABLE}?on_conflict=id`, {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ id: FLOW_LAYOUT_ID, subscriber_id: '', name: '(flow layout)', updated: Date.now(), data: { layout } }),
      });
    } catch (e) { return res.json({ ok: true, mem: true, dbWarn: e.message }); }
  }
  res.json({ ok: true });
});

// ---- Simulation review dashboard: sims + the human comment bank (stored as special rows) ----
const SIMS_ID = '__sims__';
const SIM_COMMENTS_ID = '__sim_comments__';
const SIM_COUNTER_ID = '__sim_counter__'; // global ever-incrementing sim-number so ids never repeat across runs (keeps comments pinned to their exact convo)
let simsMem = null, simCommentsMem = null;
async function getSpecial(id, memFallback) {
  if (USE_DB) {
    try { const rows = await sb(`${SB_TABLE}?id=eq.${id}&select=data`); return (rows && rows[0] && rows[0].data && rows[0].data.payload) || memFallback || null; }
    catch (e) { return memFallback || null; }
  }
  return memFallback || null;
}
async function putSpecial(id, name, payload) {
  if (USE_DB) {
    try { await sb(`${SB_TABLE}?on_conflict=id`, { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ id, subscriber_id: '', name, updated: Date.now(), data: { payload } }) }); } catch (e) { return { ok: true, mem: true, dbWarn: e.message }; }
  }
  return { ok: true };
}
// the 100 simulated transcripts (generated offline, loaded here for review)
app.get('/api/sims', async (_req, res) => { res.set('Cache-Control', 'no-store'); res.json({ sims: await getSpecial(SIMS_ID, simsMem) || [] }); });
app.post('/api/sims', async (req, res) => { const sims = req.body && req.body.sims; if (!Array.isArray(sims)) return res.status(400).json({ error: 'no sims[]' }); simsMem = sims; res.json(await putSpecial(SIMS_ID, '(sims)', sims)); });
// the human comment bank — keyed by simId + turnIndex + nodeId so the AI can group feedback per tree node
// the resolved script tree exported from the whiteboard (flow.html "Export tree") → feeds the sim generator
const SIM_TREE_ID = '__sim_tree__';
const SIM_TREE_PREV_ID = '__sim_tree_prev__'; // one saved last-good tree (auto-backup taken before every overwrite)
const SIM_TREE_MIN_NODES = 20; // empty-tree guard floor: the real script is ~114 nodes; refuse to publish anything smaller
let simTreeMem = null, simTreePrevMem = null;
app.get('/api/sim-tree', async (_req, res) => { res.set('Cache-Control', 'no-store'); res.json({ tree: await getSpecial(SIM_TREE_ID, simTreeMem) || null }); });
app.get('/api/sim-tree-prev', async (_req, res) => { res.set('Cache-Control', 'no-store'); const t = await getSpecial(SIM_TREE_PREV_ID, simTreePrevMem); res.json({ tree: t || null, nodes: (t && Array.isArray(t.nodes)) ? t.nodes.length : 0 }); });
app.post('/api/sim-tree', async (req, res) => {
  if ((req.body && req.body.editpw) !== WHITEBOARD_EDIT_PW) return res.status(403).json({ error: 'locked', note: 'whiteboard is edit-locked' });
  const tree = req.body && req.body.tree;
  if (!tree || typeof tree !== 'object') return res.status(400).json({ error: 'no tree' });
  // GUARD 1 — empty-tree guard: never let a blank/tiny export nuke the live script. Keep the old one, reject.
  const nodeCount = Array.isArray(tree.nodes) ? tree.nodes.length : 0;
  if (nodeCount < SIM_TREE_MIN_NODES) return res.status(422).json({ error: 'empty-tree', note: `export rejected — tree looks empty (${nodeCount} nodes, floor ${SIM_TREE_MIN_NODES}). Live script kept.` });
  // GUARD 2 — auto-backup: snapshot the current live tree to __sim_tree_prev__ before overwriting it (only if it's a real tree).
  try { const cur = await getSpecial(SIM_TREE_ID, simTreeMem); if (cur && Array.isArray(cur.nodes) && cur.nodes.length) { simTreePrevMem = cur; await putSpecial(SIM_TREE_PREV_ID, '(sim tree prev)', cur); } } catch (e) {}
  simTreeMem = tree;
  const result = await putSpecial(SIM_TREE_ID, '(sim tree)', tree);
  res.json({ ...result, nodes: nodeCount, backedUp: true });
});
// GUARD 3 (backend) — restore the last-good tree (prev → live). editpw-gated like export; refuses if no valid backup.
app.post('/api/sim-tree/restore', async (req, res) => {
  if ((req.body && req.body.editpw) !== WHITEBOARD_EDIT_PW) return res.status(403).json({ error: 'locked', note: 'whiteboard is edit-locked' });
  const prev = await getSpecial(SIM_TREE_PREV_ID, simTreePrevMem);
  const nodeCount = (prev && Array.isArray(prev.nodes)) ? prev.nodes.length : 0;
  if (!prev || nodeCount < SIM_TREE_MIN_NODES) return res.status(422).json({ error: 'no-prev', note: 'no valid previous tree to restore' });
  simTreeMem = prev;
  const result = await putSpecial(SIM_TREE_ID, '(sim tree)', prev);
  res.json({ ...result, restored: true, nodes: nodeCount });
});

// ===== SHARED NOTES — one persistent, auto-saving scratchpad all setters share (Google-doc style, last-write-wins) =====
const NOTES_ID = '__notes__';
let notesMem = null;
app.get('/api/notes', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const n = await getSpecial(NOTES_ID, notesMem);
  res.json({ text: (n && n.text) || '', updated: (n && n.updated) || 0 });
});
app.post('/api/notes', async (req, res) => {
  const text = (req.body && typeof req.body.text === 'string') ? req.body.text : null;
  if (text == null) return res.status(400).json({ error: 'no text' });
  const payload = { text, updated: Date.now() };
  notesMem = payload;
  res.json(await putSpecial(NOTES_ID, '(notes)', payload));
});

// ===== FAQ DATABASE (swappable) — one Supabase row, replace the whole thing with one POST (no code change, no redeploy) =====
const FAQS_ID = '__faqs__';
let faqsMem = null, _faqsCache = { list: null, at: 0 };
async function getFaqs() {
  if (_faqsCache.list && Date.now() - _faqsCache.at < 60000) return _faqsCache.list;
  let list = [];
  try { list = await getSpecial(FAQS_ID, faqsMem); } catch (e) {}
  list = (Array.isArray(list) ? list : []).filter(f => f && f.id && f.answer); // only valid entries; empty = FAQ layer simply doesn't fire (fails safe)
  _faqsCache = { list, at: Date.now() };
  return list;
}
app.get('/api/faqs', async (_req, res) => { res.set('Cache-Control', 'no-store'); res.json({ faqs: await getSpecial(FAQS_ID, faqsMem) || [] }); });
app.post('/api/faqs', async (req, res) => { const faqs = req.body && req.body.faqs; if (!Array.isArray(faqs)) return res.status(400).json({ error: 'no faqs[]' }); faqsMem = faqs; _faqsCache = { list: null, at: 0 }; res.json(await putSpecial(FAQS_ID, '(faqs)', faqs)); }); // POST replaces the ENTIRE database

// ===== SIM ENGINE — lead-bot ↔ the REAL suggest() brain. Fully offline: never sends to ManyChat =====
const SIM_LIB = (() => { try { return require('./sim/avatars'); } catch (e) { return { AVATARS: [], ANSWER_STYLES: [], CURVEBALLS: [] }; } })();
let simRunBusy = false, simRunStatus = { running: false, done: 0, total: 0, startedAt: 0 };

async function leadReply(avatar, style, curveball, transcript, firstTurn, burst) {
  const Anthropic = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
  const burstLine = burst ? `\nTHIS TIME, fire off your reply as 2-3 SEPARATE quick text bubbles the way people really do (e.g. a thought, then another, then a quick afterthought/question/"actually nvm" correction). Put EACH bubble on its OWN line, nothing else — no numbering, no quotes.` : '';
  const sys = `You are a REAL person texting an Instagram DM setter from FFC. You are NOT an AI and never say you are.
What you know: you bought the $6.95 Faceless Funnel Challenge (learn to make money online selling digital products by posting FACELESS reels on Instagram). You watched the Elite webinar so you know a DONE-FOR-YOU program exists — but you do NOT know its price or backend. You text casually: lowercase, short, the odd typo, emojis sometimes.
YOUR CHARACTER (${avatar.label}): ${avatar.mindset}. Money: ${avatar.money}. You naturally lean toward: ${avatar.leans}. ${avatar.note}
HOW YOU TEXT (${style.id}): ${style.note}${curveball ? `\nAt a natural moment in the chat you will: ${curveball}.` : ''}
Reply with ONLY your next message as this person — no narration, no quotes, no labels. React naturally to what the setter just said.${burstLine}`;
  const r = await client.messages.create({
    model: 'claude-sonnet-5', max_tokens: 160, system: sys,
    messages: [{ role: 'user', content: `Conversation so far (you are "Lead"):\n${transcript || '(the setter is about to message you)'}\n\nWrite your next reply as the lead.${firstTurn ? ' This is the very start.' : ''}` }],
  });
  return ((r.content.find(b => b.type === 'text') || {}).text || '...').trim();
}

// best-effort: map a setter message to the nearest tree node (for the review tags)
let _simNodes = { nodes: [], at: 0 };
async function simTreeNodes() { if (Date.now() - _simNodes.at < 60000) return _simNodes.nodes; const t = await getSpecial(SIM_TREE_ID, simTreeMem); _simNodes = { nodes: (t && t.nodes) || [], at: Date.now() }; return _simNodes.nodes; }
function _toks(s) { return (s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 3); }
// token-overlap match of free text → the closest tree node. Returns [bestId, bestScore] (score unthresholded).
function nearestNodeScored(text, nodes) {
  const tw = new Set(_toks(text)); if (!tw.size) return [null, 0]; let best = null, bs = 0;
  for (const n of nodes) {
    const body = (n.steps || []).map(s => s.text || '').join(' ') + ' ' + (n.title || '');
    const ns = new Set(_toks(body)); if (!ns.size) continue;
    let ov = 0; for (const w of tw) if (ns.has(w)) ov++;
    const score = ov / Math.max(5, tw.size); if (score > bs) { bs = score; best = n.id; }
  }
  return [best, bs];
}
function nearestNode(text, nodes) { const [id, s] = nearestNodeScored(text, nodes); return s > 0.22 ? id : null; }

async function runOneSim(idx, avatar, style, curveball, version) {
  const isSM = version !== 'v1'; // v2/v3/… = the suggestV2 state-machine brain; v1 = the old stub. "version" labels the SPRINT, not a different code path (bump it each major sprint to track progress).
  const nodes = await simTreeNodes();
  const c = { messages: [], mode: 'approve' }; // ad-hoc convo — never stored, never sent
  const turns = []; let booked = false, handoff = null; const MAX = 14;
  for (let t = 0; t < MAX; t++) {
    let r = { steps: [] };
    try { r = isSM ? await suggestV2(c) : await suggest(c); } catch (e) {}
    const steps = r.steps || [];
    if (r.handoff) { handoff = r.reason || 'uncertain'; if (steps[0] && steps[0].text) turns.push({ role: 'setter', text: steps[0].text, nodeId: `🛑 handoff:${handoff}`, handoff: true }); break; } // hard-stopper: flag + end this sim
    if (!steps.length) break;
    for (const st of steps) {
      if (st.type === 'flow') {
        const vn = VN_TRANSCRIPTS[st.name];
        const text = vn ? `🎙️ Voice note (${st.name}): ${vn}` : `⚡ [sent: ${st.name}]`;
        c.messages.push({ dir: 'out', text, t: Date.now() });
        turns.push({ role: 'setter', text, nodeId: st.name, expectedNodeId: st.name });
        if (st.name === 'Booking Link') booked = true;
      } else {
        c.messages.push({ dir: 'out', text: st.text, t: Date.now() });
        turns.push({ role: 'setter', text: st.text, nodeId: isSM ? (r.nodeId || null) : nearestNode(st.text, nodes), thought: isSM ? r.thought : undefined });
      }
    }
    if (booked) break;
    const transcript = turns.map(x => `${x.role === 'lead' ? 'Lead' : 'Setter'}: ${x.text}`).join('\n');
    const burst = t > 0 && Math.random() < 0.25; // ~1 in 4 lead turns comes as a multi-bubble burst — proves the brain merges them
    let reply = '...'; try { reply = await leadReply(avatar, style, curveball, transcript, t === 0, burst); } catch (e) {}
    const bubbles = burst ? reply.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 3) : [reply];
    for (const b of bubbles) { turns.push({ role: 'lead', text: b }); c.messages.push({ dir: 'in', text: b, t: Date.now() }); } // each bubble = its own inbound; the brain collects the whole burst next turn
  }
  return { id: `sim_${version}_${String(idx).padStart(3, '0')}`, brain: version, avatar: avatar.label, answerStyle: style.id, curveball: curveball || null, status: 'unreviewed', outcome: booked ? 'booked' : handoff ? 'handoff' : 'ended', handoffReason: handoff || undefined, turns, profile: c.leadProfile || undefined };
}

app.get('/api/sim-run', (_req, res) => { res.set('Cache-Control', 'no-store'); res.json(simRunStatus); });
// debug: run ONE suggestV2 step positioned at a given node, surface any thrown error
app.get('/api/sim-debug', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const nodeId = req.query.node || 'b_w';
  // say supports `||`-separated bubbles to probe a BURST: say=how much||actually nvm just send the link → two consecutive inbound messages
  const _sayBubbles = String(req.query.say || 'honestly im just broke, bills piling up and need money fast').split('||').map(s => s.trim()).filter(Boolean);
  const c = { messages: [{ dir: 'out', text: 'prev', t: 1 }, ..._sayBubbles.map((text, i) => ({ dir: 'in', text, t: 2 + i }))], nodeId, mode: 'approve', leadProfile: { urgency: 'broke' }, sent: new Set([nodeId]), pastGate: req.query.pg === '1', addressed: req.query.priced === '1' ? { price: true } : {}, priceEscalated: req.query.esc === '1', priceFinalPushed: req.query.finalpush === '1', answeredFaqs: req.query.answered ? String(req.query.answered).split(',') : [] };
  try {
    const tree = await getSpecial(SIM_TREE_ID, simTreeMem);
    const diag = { treeLoaded: !!(tree && tree.nodes), nodeCount: tree && tree.nodes ? tree.nodes.length : 0, hasNode: !!(tree && tree.nodes && tree.nodes.find(n => n.id === nodeId)), opts: tree && tree.nodes ? nextOptions(tree, nodeId).map(o => o.id) : [] };
    const r = await suggestV2(c);
    res.json({ ok: true, diag, dbg: r._dbg, steps: r.steps, nodeId: r.nodeId, empty: r.empty, thought: r.thought, handoff: r.handoff || false, reason: r.reason });
  } catch (e) { res.json({ ok: false, error: e.message, stack: (e.stack || '').split('\n').slice(0, 5) }); }
});
app.post('/api/sim-run', async (req, res) => {
  if (!ANTHROPIC_API_KEY) return res.status(400).json({ error: 'no brain key on server' });
  if (simRunBusy) return res.status(409).json({ error: 'a sim run is already in progress', status: simRunStatus });
  const n = Math.min(Math.max(parseInt((req.body && req.body.n) || '6', 10), 1), 30);
  const append = !!(req.body && req.body.append);
  // SPRINT version label (bump each major sprint to track progress). v3 = 2026-11-30 (21 bucket fixes + triage/read-first + hard-stopper). v4 = 2026-12-01 (burst awareness + ack auto-continue + soft-yes routing). 'v1' = old stub brain.
  const version = (req.body && (req.body.version || req.body.brain)) === 'v1' ? 'v1' : (req.body && req.body.version) || 'v4';
  simRunBusy = true; simRunStatus = { running: true, done: 0, total: n, startedAt: Date.now() };
  res.json({ ok: true, started: n, note: 'generating in background — watch /sim-review.html' });
  (async () => {
    const { AVATARS, ANSWER_STYLES, CURVEBALLS } = SIM_LIB;
    let out = append ? ((await getSpecial(SIMS_ID, simsMem)) || []) : [];
    // GLOBAL, never-reused sim ids — so review comments stay pinned to the exact convo they were written on (ids never collide across runs)
    const _storedCounter = await getSpecial(SIM_COUNTER_ID, null);
    let counter = (typeof _storedCounter === 'number') ? _storedCounter : 0;
    if (typeof (req.body && req.body.startAt) === 'number') counter = Math.max(counter, req.body.startAt - 1); // optional: force the starting number (startAt:9 → ids begin at 009)
    for (let i = 0; i < n; i++) {
      const avatar = AVATARS[i % AVATARS.length];
      const forceStyle = req.body && req.body.style; // optional: force an answer style (e.g. "goes_silent") to test a specific path
      const style = (forceStyle && ANSWER_STYLES.find(s => s.id === forceStyle)) || ANSWER_STYLES[Math.floor(Math.random() * ANSWER_STYLES.length)];
      const cb = Math.random() < 0.4 ? CURVEBALLS[Math.floor(Math.random() * CURVEBALLS.length)] : null;
      try { out.push(await runOneSim(counter + i + 1, avatar, style, cb, version)); } catch (e) {}
      simsMem = out; await putSpecial(SIMS_ID, '(sims)', out); // save progressively so they appear as they finish
      simRunStatus.done = i + 1;
    }
    await putSpecial(SIM_COUNTER_ID, '(sim counter)', counter + n); // advance so the next run keeps climbing — never reuse an id
    simRunBusy = false; simRunStatus.running = false;
  })();
});
app.get('/api/sim-comments', async (_req, res) => { res.set('Cache-Control', 'no-store'); res.json({ comments: await getSpecial(SIM_COMMENTS_ID, simCommentsMem) || [] }); });
app.post('/api/sim-comments', async (req, res) => { const comments = req.body && req.body.comments; if (!Array.isArray(comments)) return res.status(400).json({ error: 'no comments[]' }); simCommentsMem = comments; res.json(await putSpecial(SIM_COMMENTS_ID, '(sim comments)', comments)); });

// 4) hand off to a SAVED ManyChat flow (booking/qualify/etc) — sendFlow
app.post('/api/fire-flow', async (req, res) => {
  const { id, flow_ns, name } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  if (!SEND_ENABLED) { return res.json({ ok: false, blocked: true, note: 'Sending is OFF (SEND_ENABLED not set). Automation NOT fired to the lead.' }); }
  const r = await sendFlow(c.subscriber_id, flow_ns);
  if ((name || '').toLowerCase().trim() === 'booking link') c.blSent = true; // booking link out → BL Sent inbox
  c.messages.push({ dir: 'out', text: `⚙️ fired automation: ${name || flow_ns}`, t: Date.now() }); touch(c);
  res.json({ ok: true, manychat: r });
});

// 5) per-conversation Approve <-> Auto toggle
app.post('/api/mode', (req, res) => {
  const { id, mode } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  c.mode = mode === 'auto' ? 'auto' : 'approve'; c.tag = c.mode === 'auto' ? 'auto' : 'review'; touch(c);
  res.json({ ok: true, mode: c.mode });
});

// ---------- Telegram media ingest (from ffc-tg-proxy) ----------
// Resolve a Telegram file_id -> fresh temporary download URL (file_path expires, file_id doesn't)
async function tgFileUrl(fileId) {
  if (!TG_BOT_TOKEN) return null;
  const r = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const d = await r.json().catch(() => null);
  const fp = d && d.result && d.result.file_path;
  return fp ? `https://api.telegram.org/file/bot${TG_BOT_TOKEN}/${fp}` : null;
}

// transcribe a voice/audio file_id with Whisper -> set message.transcript + readable text
async function transcribeVoice(c, msg) {
  if (!OPENAI_API_KEY) return;
  try {
    const url = await tgFileUrl(msg.fileId);
    if (!url) return;
    const audio = await (await fetch(url)).arrayBuffer();
    const form = new FormData();
    form.append('file', new Blob([audio]), 'voice.ogg');
    form.append('model', 'whisper-1');
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${OPENAI_API_KEY}` }, body: form,
    });
    const d = await r.json().catch(() => null);
    if (d && d.text) { msg.transcript = d.text.trim(); msg.text = `🎙️ Voice note (transcribed): ${msg.transcript}`; touch(c); }
  } catch (e) { console.error('[whisper] failed:', e.message); }
}

// ====== BRIDGE: link a lead's Telegram id <-> their ManyChat convo ======
// ManyChat hides the Telegram id, so we link the PERSON once (by matching a text both
// sides saw, or by the timing of a media event), cache it on the convo (c.tgId), then
// all their media flows into that one thread. Media before any link is held + flushed.
const BRIDGE_WINDOW = 25000;                 // ms: how close the two sides must be to match
const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const COMMON = new Set(['hi','hey','hello','yo','ok','okay','yes','no','yep','nope','sure','k','hiya','thanks','ty','👍','🙏']);
const TG_TEXTS = [];        // recent proxy texts: {tgId, name, username, norm, t}
const MC_MEDIA = [];        // recent ManyChat null-text (media) events: {convoId, t, claimed}
const HELD_MEDIA = {};      // tgId -> [messages] waiting for a link
const MEDIA_LABEL = { image: '📷 Photo', voice: '🎙️ Voice note', audio: '🎵 Audio', video: '🎬 Video', document: '📄 File' };
const convoByTg = tgId => db.conversations.find(c => c.tgId === tgId);

function pushMedia(c, m) {
  c.messages.push(m); touch(c);
  if (m.mediaType === 'voice' || m.mediaType === 'audio') transcribeVoice(c, m);
}
function linkTg(tgId, c) {         // bind a tgId to a convo + flush any held media
  if (!c || c.tgId === tgId) return;
  c.tgId = tgId;
  const held = HELD_MEDIA[tgId] || [];
  delete HELD_MEDIA[tgId];
  held.forEach(m => pushMedia(c, m));
  touch(c);
}

// unified feed from the ffc-tg-proxy: every Telegram message (text for linking, media to show)
app.post('/ingest/tg', async (req, res) => {
  const b = req.body || {};
  const tgId = String(b.subscriber_id || b.tgId || '').trim();
  if (!tgId) return res.status(400).json({ error: 'need tgId' });

  // --- MEDIA ---
  if (b.file_id) {
    const type = b.type || 'document';
    const label = type === 'document' ? ('📄 ' + (b.file_name || 'File')) : (MEDIA_LABEL[type] || '📎 Attachment');
    const msg = { dir: 'in', t: b.t || Date.now(), mediaType: type, fileId: b.file_id, text: b.caption || label, mirror: true };
    const linked = convoByTg(tgId);
    if (linked) { pushMedia(linked, msg); return res.json({ ok: true, id: linked.id, linked: true }); }
    // not linked yet: try to timing-match a very recent ManyChat media event, else hold
    const slot = MC_MEDIA.find(s => !s.claimed && Date.now() - s.t < BRIDGE_WINDOW);
    if (slot) { slot.claimed = true; const c = db.conversations.find(x => x.id === slot.convoId); if (c) { linkTg(tgId, c); pushMedia(c, msg); return res.json({ ok: true, id: c.id, linkedByTiming: true }); } }
    (HELD_MEDIA[tgId] = HELD_MEDIA[tgId] || []).push(msg);
    return res.json({ ok: true, held: true });
  }

  // --- TEXT (used only to link; the message itself is logged via ManyChat) ---
  const n = norm(b.text);
  if (n && !COMMON.has(n) && n.length >= 3) {
    TG_TEXTS.unshift({ tgId, name: b.name || '', username: b.username || '', norm: n, t: Date.now() });
    if (TG_TEXTS.length > 80) TG_TEXTS.pop();
    const linked = convoByTg(tgId);
    if (linked) linked.updated = Date.now();
  }
  res.json({ ok: true });
});

// serve a Telegram file through us so the bot token never hits the browser
app.get('/tg-file/:fileId', async (req, res) => {
  try {
    const url = await tgFileUrl(req.params.fileId);
    if (!url) return res.status(404).send('no file');
    const r = await fetch(url);
    if (!r.ok) return res.status(502).send('fetch fail');
    res.set('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.status(500).send(e.message); }
});

// 5b) manually mark a lead "Replied" (ManyChat not synced). Auto-reverts to "review"
// on their next inbound message. Pass {id} or {email} or {name} to match.
app.post('/api/mark-replied', (req, res) => {
  const b = req.body || {};
  const want = (b.replied === false) ? false : true;
  let c = b.id && convo(b.id);
  if (!c && b.email) { const e = String(b.email).toLowerCase(); c = db.conversations.find(x => (x.email || '').toLowerCase() === e); }
  if (!c && b.name) { const n = String(b.name).toLowerCase().trim(); c = db.conversations.find(x => (x.name || '').toLowerCase().trim() === n || (x.realName || '').toLowerCase().trim() === n); }
  if (!c) return res.status(404).json({ error: 'not found', q: b });
  c.manualRepliedAt = want ? Date.now() : 0;
  touch(c);
  res.json({ ok: true, id: c.id, name: c.name, status: statusOf(c) });
});

// 6) close / reopen a lead (moves them to the Closed list)
app.post('/api/close', (req, res) => {
  const { id, closed } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  c.closed = closed === false ? false : true; touch(c);
  res.json({ ok: true, closed: c.closed });
});

// mark a lead as Call TAKEN → drops them in the Call Taken bucket (pass {booked:false} to undo)
app.post('/api/call-booked', (req, res) => {
  const { id, booked } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  c.callBooked = booked === false ? false : true; touch(c);
  res.json({ ok: true, callBooked: c.callBooked });
});
// mark a lead as Call BOOKED (booked, awaiting the call) → out of the FU sequence (pass {set:false} to undo)
app.post('/api/book-call', (req, res) => {
  const { id, set } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  c.booked = set === false ? false : true; touch(c);
  res.json({ ok: true, booked: c.booked });
});
// mark a lead as BL Sent (booking link automation fired) — auto-set when the "Booking Link" flow fires; this is for manual correction (pass {set:false} to undo)
app.post('/api/blsent', (req, res) => {
  const { id, set } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  c.blSent = set === false ? false : true; touch(c);
  res.json({ ok: true, blSent: c.blSent });
});
// mark a lead as LTFU (long-term follow-up) → out of the standard FU sequence, own bucket (pass {set:false} to undo)
app.post('/api/ltfu', (req, res) => {
  const { id, set } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  c.ltfu = set === false ? false : true; touch(c);
  res.json({ ok: true, ltfu: c.ltfu });
});
// mark a lead as CLOSED WON (sale closed) → out of the standard FU sequence, own bucket (pass {set:false} to undo)
app.post('/api/won', (req, res) => {
  const { id, set } = req.body; const c = convo(id); if (!c) return res.status(404).json({ error: 'not found' });
  c.won = set === false ? false : true; touch(c);
  res.json({ ok: true, won: c.won });
});

// hard-delete a conversation (test cleanup) — removes from memory + Supabase + unlinks tgId
app.delete('/api/conversation/:id', async (req, res) => {
  const id = req.params.id;
  const idx = db.conversations.findIndex(c => c.id === id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const [gone] = db.conversations.splice(idx, 1);
  if (gone && gone.tgId) { for (const k of Object.keys(HELD_MEDIA)) if (k === gone.tgId) delete HELD_MEDIA[k]; }
  save(db);
  if (USE_DB) { try { await sb(`${SB_TABLE}?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); } catch (e) { return res.json({ ok: true, memory: true, dbWarn: e.message }); } }
  res.json({ ok: true, deleted: id });
});

// list saved flows (so we can grab flow_ns ids) — pass-through
app.get('/api/flows', async (_req, res) => {
  if (!MANYCHAT_TOKEN) return res.json({ stub: true, note: 'set MANYCHAT_TOKEN' });
  const r = await fetch(MC_BASE + '/fb/page/getFlows', { headers: { Authorization: `Bearer ${MANYCHAT_TOKEN}` } });
  res.json(await r.json().catch(() => ({ ok: r.ok })));
});

// ---------- canned / saved responses (stored in Supabase) ----------
const SB_CANNED = 'ffc_saved_replies';
app.get('/api/canned', async (_req, res) => {
  if (!USE_DB) return res.json([]);
  try { res.json(await sb(`${SB_CANNED}?select=id,title,text&order=created_at.asc`) || []); }
  catch (e) { res.json([]); }
});
app.post('/api/canned', async (req, res) => {
  const text = (req.body && req.body.text || '').trim(); if (!text) return res.status(400).json({ error: 'empty' });
  const title = (req.body && req.body.title || '').trim();
  if (!USE_DB) return res.status(503).json({ error: 'no db' });
  try { await sb(SB_CANNED, { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ title, text }) }); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/canned/:id', async (req, res) => {
  if (!USE_DB) return res.status(503).json({ error: 'no db' });
  try { await sb(`${SB_CANNED}?id=eq.${encodeURIComponent(req.params.id)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- bookmarks (setter quick links, stored in Supabase) ----------
const SB_BM = 'ffc_bookmarks';
app.get('/api/bookmarks', async (_req, res) => {
  if (!USE_DB) return res.json([]);
  try { res.json(await sb(`${SB_BM}?select=id,label,url&order=sort.asc,created_at.asc`) || []); }
  catch (e) { res.json([]); }
});
app.post('/api/bookmarks', async (req, res) => {
  const label = (req.body && req.body.label || '').trim();
  let url = (req.body && req.body.url || '').trim();
  if (!label || !url) return res.status(400).json({ error: 'label and url required' });
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  if (!USE_DB) return res.status(503).json({ error: 'no db' });
  try { await sb(SB_BM, { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ label, url }) }); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/bookmarks/:id', async (req, res) => {
  if (!USE_DB) return res.status(503).json({ error: 'no db' });
  try { await sb(`${SB_BM}?id=eq.${encodeURIComponent(req.params.id)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/health', (_req, res) => res.json({ ok: true, manychat: !!MANYCHAT_TOKEN, brain: !!ANTHROPIC_API_KEY, db: USE_DB, convos: db.conversations.length }));

bootLoad().finally(() => {
  app.listen(PORT, () => {
    console.log(`FFC Setter on http://localhost:${PORT}  (manychat:${!!MANYCHAT_TOKEN} brain:${!!ANTHROPIC_API_KEY} db:${USE_DB})`);
    console.log(`🔒 SEND POSTURE — humanSend(SEND_ENABLED):${SEND_ENABLED}  autoSend(AUTO_SEND_ENABLED):${AUTO_SEND_ENABLED}  hardLock(AUTONOMOUS_ALLOWED):${AUTONOMOUS_ALLOWED}  → ${AUTO_SEND_ENABLED ? '⚠️ BOT CAN AUTO-SEND' : 'bot CANNOT auto-send (human approval only)'}`);
  });
});
