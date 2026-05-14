require('dotenv').config();
const express = require('express');
const session = require('express-session');
const multer  = require('multer');
const path    = require('path');
const fs      = require('fs');
const QRCode  = require('qrcode');
const crypto  = require('crypto');

const { getDb }                       = require('./db');
const { parseChatText, extractPairs } = require('./trainer');
const { draftReply }                  = require('./ai');
const {
  startScraper, getState, startListener, stopListener, stopAndDisconnect,
  getListenerState, sendReplyToChat, getPage, listActiveUsers,
} = require('./scraper');

const app    = express();
const upload = multer({ storage: multer.memoryStorage() });

app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 },  // 1 week
}));

// ─── Per-user SSE broadcast ───────────────────────────────────────────────────

const sseClientsByUser = new Map();  // username → Set<res>

function broadcastToUser(username, event, data) {
  const clients = sseClientsByUser.get(username);
  if (!clients || !clients.size) return;
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(chunk); } catch { clients.delete(res); }
  }
}

function getBroadcaster(username) {
  return (event, data) => broadcastToUser(username, event, data);
}

// ─── Auth helpers ─────────────────────────────────────────────────────────────

function sanitizeUsername(name) {
  return (name || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
}

async function requireSession(req, res, next) {
  if (!req.session?.username) {
    if (req.method === 'GET') return res.redirect('/setup');
    return res.status(401).json({ error: 'Not logged in', redirect: '/setup' });
  }
  // Ensure DB is ready before any handler runs
  await getDb(req.session.username).init().catch(() => {});
  next();
}

// ─── Setup / Auth routes ──────────────────────────────────────────────────────

app.get('/', (req, res) => {
  if (req.session && req.session.username) return res.redirect('/dashboard/');
  res.redirect('/setup');
});

app.get('/setup', (req, res) => {
  if (req.session && req.session.username) return res.redirect('/dashboard/');
  res.sendFile(path.join(__dirname, 'dashboard', 'setup.html'));
});

app.post('/setup', (req, res) => {
  const raw  = req.body?.name || '';
  const name = sanitizeUsername(raw);
  if (!name) return res.status(400).json({ error: 'Name is required' });
  req.session.username = name;
  req.session.displayName = raw.trim().slice(0, 32);
  res.json({ ok: true, username: name });
});

app.post('/logout', async (req, res) => {
  const username = req.session?.username;
  if (username) {
    await stopAndDisconnect(username).catch(() => {});
    sseClientsByUser.delete(username);
  }
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', requireSession, (req, res) => {
  res.json({
    username:    req.session.username,
    displayName: req.session.displayName || req.session.username,
  });
});

// ─── Static files (served without session check) ─────────────────────────────

app.use(express.static(path.join(__dirname)));

// ─── SSE ──────────────────────────────────────────────────────────────────────

app.get('/scrape/events', requireSession, (req, res) => {
  const { username } = req.session;
  res.setHeader('Content-Type',  'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection',    'keep-alive');
  res.flushHeaders();

  res.write(`event: state\ndata: ${JSON.stringify(getState(username))}\n\n`);

  if (!sseClientsByUser.has(username)) sseClientsByUser.set(username, new Set());
  sseClientsByUser.get(username).add(res);
  req.on('close', () => sseClientsByUser.get(username)?.delete(res));
});

// ─── Scraper / listener endpoints ────────────────────────────────────────────

app.get('/scrape/state',  requireSession, (req, res) => res.json(getState(req.session.username)));
app.get('/listen/state',  requireSession, (req, res) => res.json(getListenerState(req.session.username)));

app.post('/scrape/start', requireSession, async (req, res) => {
  const { username } = req.session;
  const current = getState(username);
  if (!['idle','done','error'].includes(current.phase))
    return res.status(409).json({ error: `Scraper already running (phase: ${current.phase})` });

  res.json({ ok: true, message: 'Scraper starting — watch /scrape/events' });
  startScraper(username, getBroadcaster(username)).catch(err => {
    broadcastToUser(username, 'state', { ...getState(username), phase: 'error', error: err.message });
  });
});

app.post('/listen/start', requireSession, async (req, res) => {
  const { username } = req.session;
  const current = getListenerState(username);
  const activePhases = ['listening', 'starting', 'waiting_qr', 'waiting_wa', 'selector_retry'];
  if (activePhases.includes(current.phase))
    return res.status(409).json({ error: `Listener already running (phase: ${current.phase})` });

  res.json({ ok: true, message: 'Listener starting — watch /scrape/events' });
  startListener(username, getBroadcaster(username)).catch(err => {
    broadcastToUser(username, 'listener_state', { ...getListenerState(username), phase: 'error', error: err.message });
  });
});

app.post('/listen/stop', requireSession, (req, res) => {
  stopListener(req.session.username);
  res.json({ ok: true });
});

// ─── AI test-reply ─────────────────────────────────────────────────────────────

app.post('/api/test-reply', requireSession, async (req, res) => {
  const { message } = req.body;
  if (!message?.trim()) return res.status(400).json({ error: 'message field required' });
  try {
    const reply = await draftReply(message.trim());
    res.json({ reply });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/learn', requireSession, (req, res) => {
  const { incoming, reply } = req.body;
  if (!incoming || !reply) return res.status(400).json({ error: 'incoming and reply required' });
  getDb(req.session.username).learnFromReply(incoming.trim(), reply.trim());
  res.json({ ok: true });
});

app.get('/api/style-count', requireSession, (req, res) => {
  const samples = getDb(req.session.username).getStyleSamples();
  res.json({ count: samples.length });
});

// ─── Legacy drafts (Baileys-era) ──────────────────────────────────────────────

app.get('/pending', requireSession, (req, res) =>
  res.json(getDb(req.session.username).listPending())
);

app.post('/approve/:id', requireSession, async (req, res) => {
  const { username } = req.session;
  const db    = getDb(username);
  const id    = Number(req.params.id);
  const draft = db.getDraft(id);
  if (!draft)                     return res.status(404).json({ error: 'Draft not found' });
  if (draft.status !== 'pending') return res.status(409).json({ error: `Draft already ${draft.status}` });
  try {
    const send = require('./index').sendMessage;
    await send(draft.jid, draft.draft);
    db.approveDraft(id, draft.draft);
    const inc = db.getIncomingForDraft(id);
    if (inc) db.learnFromReply(inc, draft.draft);
    res.json({ ok: true, sent: draft.draft });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/reject/:id', requireSession, (req, res) => {
  const db    = getDb(req.session.username);
  const id    = Number(req.params.id);
  const draft = db.getDraft(id);
  if (!draft)                     return res.status(404).json({ error: 'Draft not found' });
  if (draft.status !== 'pending') return res.status(409).json({ error: `Draft already ${draft.status}` });
  db.rejectDraft(id);
  res.json({ ok: true });
});

app.post('/edit/:id', requireSession, async (req, res) => {
  const { username } = req.session;
  const db   = getDb(username);
  const id   = Number(req.params.id);
  const { reply } = req.body;
  if (!reply?.trim()) return res.status(400).json({ error: 'reply field required' });
  const draft = db.getDraft(id);
  if (!draft)                     return res.status(404).json({ error: 'Draft not found' });
  if (draft.status !== 'pending') return res.status(409).json({ error: `Draft already ${draft.status}` });
  try {
    const text = reply.trim();
    const send = require('./index').sendMessage;
    await send(draft.jid, text);
    db.approveDraft(id, text);
    const inc = db.getIncomingForDraft(id);
    if (inc) db.learnFromReply(inc, text);
    res.json({ ok: true, sent: text });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Upload style training data ───────────────────────────────────────────────

app.post('/train', requireSession, upload.single('file'), (req, res) => {
  const { username } = req.session;
  if (!req.file) return res.status(400).json({ error: 'file field required' });
  const myName = req.body?.name || username;
  try {
    const content = req.file.buffer.toString('utf8');
    const pairs   = extractPairs(parseChatText(content), myName);
    for (const { incoming, reply } of pairs) getDb(username).learnFromReply(incoming, reply);
    res.json({ ok: true, samples: pairs.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Auto-reply queue ──────────────────────────────────────────────────────────

app.get('/replies/pending', requireSession, (req, res) =>
  res.json(getDb(req.session.username).listPendingReplies())
);

app.post('/reply/approve/:id', requireSession, async (req, res) => {
  const { username } = req.session;
  const db    = getDb(username);
  const id    = Number(req.params.id);
  const reply = db.getPendingReply(id);
  if (!reply)                    return res.status(404).json({ error: 'Reply not found' });
  if (reply.status !== 'pending') return res.status(409).json({ error: `Already ${reply.status}` });
  try {
    await sendReplyToChat(reply.phone_number, reply.chat_name, reply.draft, username);
    db.approvePendingReply(id);
    db.markReplySent(id);
    db.learnFromReply(reply.incoming, reply.draft);
    broadcastToUser(username, 'reply_update', { id, status: 'sent' });
    res.json({ ok: true, sent: reply.draft });
  } catch (err) {
    console.error(`[${username}][Server] Auto-send failed for id=${id}:`, err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/reply/reject/:id', requireSession, (req, res) => {
  const { username } = req.session;
  const db    = getDb(username);
  const id    = Number(req.params.id);
  const reply = db.getPendingReply(id);
  if (!reply)                    return res.status(404).json({ error: 'Reply not found' });
  if (reply.status !== 'pending') return res.status(409).json({ error: `Already ${reply.status}` });
  db.rejectPendingReply(id);
  broadcastToUser(username, 'reply_update', { id, status: 'rejected' });
  res.json({ ok: true });
});

app.post('/reply/edit/:id', requireSession, async (req, res) => {
  const { username } = req.session;
  const db   = getDb(username);
  const id   = Number(req.params.id);
  const text = req.body?.reply?.trim();
  if (!text) return res.status(400).json({ error: 'reply field required' });
  const reply = db.getPendingReply(id);
  if (!reply)                    return res.status(404).json({ error: 'Reply not found' });
  if (reply.status !== 'pending') return res.status(409).json({ error: `Already ${reply.status}` });
  try {
    db.updatePendingReplyDraft(id, text);
    await sendReplyToChat(reply.phone_number, reply.chat_name, text, username);
    db.approvePendingReply(id);
    db.markReplySent(id);
    db.learnFromReply(reply.incoming, text);
    broadcastToUser(username, 'reply_update', { id, status: 'sent' });
    res.json({ ok: true, sent: text });
  } catch (err) {
    console.error(`[${username}][Server] Auto-send failed for id=${id}:`, err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/reply/mark-sent/:id', requireSession, (req, res) => {
  const { username } = req.session;
  const db    = getDb(username);
  const id    = Number(req.params.id);
  const reply = db.getPendingReply(id);
  if (!reply) return res.status(404).json({ error: 'Reply not found' });
  db.markReplySent(id);
  if (reply.incoming && reply.draft) db.learnFromReply(reply.incoming, reply.draft);
  broadcastToUser(username, 'reply_update', { id, status: 'sent' });
  res.json({ ok: true });
});

// ─── Listener status API (used by qr.html) ───────────────────────────────────

app.get('/api/listener-status', (req, res) => {
  const username = req.session?.username;
  if (!username) return res.json({ running: false, phase: 'idle', loggedIn: false });

  const state = getListenerState(username);
  const page  = getPage(username);
  const pageAlive = !!(page && !page.isClosed());

  const runningPhases = new Set(['starting', 'waiting_qr', 'waiting_wa', 'selector_retry', 'listening']);
  const running  = runningPhases.has(state.phase) && pageAlive;
  const loggedIn = state.phase === 'listening' && pageAlive;

  res.json({ running, phase: state.phase, loggedIn, error: state.error || null });
});

// ─── QR data API (used by qr.html) ────────────────────────────────────────────

app.get('/api/qr-data', async (req, res) => {
  const username      = req.session?.username;
  const listenerPhase = username ? (getListenerState(username).phase || 'idle') : 'idle';

  const qrFile = path.join(__dirname, 'qr.tmp');
  if (!fs.existsSync(qrFile)) return res.json({ status: 'waiting', listenerPhase });

  let payload;
  try { payload = JSON.parse(fs.readFileSync(qrFile, 'utf8')); }
  catch { return res.json({ status: 'waiting', listenerPhase }); }

  const age = (Date.now() - payload.ts) / 1000;
  if (age > 58) return res.json({ status: 'expired', listenerPhase });

  // Support both raw QR string (Baileys) and canvas dataUrl (Puppeteer capture)
  let dataUrl;
  if (payload.dataUrl) {
    dataUrl = payload.dataUrl;
  } else if (payload.qr) {
    dataUrl = await QRCode.toDataURL(payload.qr, { width: 420, margin: 2 });
  } else {
    return res.json({ status: 'waiting', listenerPhase });
  }

  res.json({ status: 'ok', dataUrl, expiresIn: Math.round(58 - age), listenerPhase });
});

// ─── QR endpoint ──────────────────────────────────────────────────────────────

app.get('/qr', async (req, res) => {
  const qrFile = path.join(__dirname, 'qr.tmp');
  const wait = msg => res.send(`<!DOCTYPE html><html><head><meta charset="utf-8">
    <meta http-equiv="refresh" content="3">
    <style>body{background:#111;color:#fff;font-family:sans-serif;display:flex;
    align-items:center;justify-content:center;height:100vh;margin:0}</style>
    </head><body><h2>${msg}</h2></body></html>`);
  if (!fs.existsSync(qrFile)) return wait('Waiting for QR…');
  let payload;
  try { payload = JSON.parse(fs.readFileSync(qrFile, 'utf8')); } catch { return wait('Waiting…'); }
  const age = (Date.now() - payload.ts) / 1000;
  if (age > 58) return wait('QR expired — new one coming…');
  const dataUrl = await QRCode.toDataURL(payload.qr, { width: 420, margin: 2 });
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8">
    <meta http-equiv="refresh" content="${Math.max(Math.round(58 - age), 3)}">
    <style>body{background:#111;color:#fff;font-family:sans-serif;display:flex;flex-direction:column;
    align-items:center;justify-content:center;height:100vh;margin:0}
    img{border-radius:16px;box-shadow:0 0 40px #25d36688}</style>
    </head><body><h2>Scan with WhatsApp</h2>
    <img src="${dataUrl}" width="340" height="340" alt="QR">
    <p style="opacity:.5;margin-top:1rem">Expires in ~${Math.round(58 - age)}s</p>
    </body></html>`);
});

// ─── Debug endpoints ───────────────────────────────────────────────────────────

app.get('/debug/selectors', requireSession, async (req, res) => {
  const page = getPage(req.session.username);
  if (!page) return res.status(503).json({ error: 'No browser open' });
  try {
    const data = await page.evaluate(() => {
      const all = Array.from(document.querySelectorAll('[contenteditable="true"]'));
      return {
        count: all.length,
        elements: all.map(el => ({
          tag:        el.tagName,
          dataTestId: el.getAttribute('data-testid') || '',
          ariaLabel:  el.getAttribute('aria-label')  || '',
          rectTop:    Math.round(el.getBoundingClientRect().top),
        })),
      };
    });
    res.json(data);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/debug/chat-rows', requireSession, async (req, res) => {
  const page = getPage(req.session.username);
  if (!page) return res.status(503).json({ error: 'No browser' });
  try {
    const rows = await page.evaluate(() => {
      const panel = document.querySelector('#pane-side') || document.body;
      return Array.from(panel.querySelectorAll('[tabindex="-1"]'))
        .filter(el => { const r = el.getBoundingClientRect(); return r.height > 40 && r.height < 130; })
        .slice(0, 12)
        .map(el => {
          const titleEl = el.querySelector('span[title]') || el.querySelector('[title]');
          if (!titleEl) return null;
          const subEl   = el.querySelector('[data-testid="cell-frame-secondary"]');
          const subtitle = (subEl?.innerText || subEl?.textContent || '').trim().slice(0, 80);
          const icons   = Array.from(el.querySelectorAll('[data-icon]'))
            .map(i => i.getAttribute('data-icon')).filter(Boolean);
          return { title: titleEl.getAttribute('title'), subtitle, icons };
        }).filter(Boolean);
    });
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/test/send', requireSession, async (req, res) => {
  const { username } = req.session;
  const { phone = '', chatName = 'mum', text = 'hi' } = req.body || {};
  try {
    await sendReplyToChat(phone || '', chatName, text, username);
    res.json({ ok: true, chatName, text });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/test/probe', requireSession, async (req, res) => {
  const page = getPage(req.session.username);
  if (!page) return res.status(503).json({ error: 'No browser' });
  try {
    const info = await page.evaluate(() => {
      const out = {};
      const chunk = window.webpackChunkwhatsapp_web_client;
      out.chunkLen = chunk ? chunk.length : 0;
      const vh = window.innerHeight, vw = window.innerWidth;
      const searchCands = Array.from(document.querySelectorAll(
        '[contenteditable="true"], [role="textbox"], input[type="text"]'
      )).filter(el => {
        const r = el.getBoundingClientRect();
        return r.top < vh * 0.22 && r.left < vw * 0.42 && r.width > 40 && r.height > 0;
      });
      if (searchCands.length) {
        const el = searchCands[0];
        const r  = el.getBoundingClientRect();
        out.searchBox = { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) };
      }
      return out;
    });
    res.json(info);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Boot ──────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server → http://localhost:${PORT}`);
  console.log(`Dashboard → http://localhost:${PORT}/dashboard/`);
});
