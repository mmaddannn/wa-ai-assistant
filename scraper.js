require('dotenv').config();
const puppeteer = require('puppeteer');
const fs   = require('fs');
const path = require('path');
const { getDb } = require('./db');
const { parseChatText, extractPairs } = require('./trainer');
const { draftReplyWithContext } = require('./ai');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─── Per-user session ──────────────────────────────────────────────────────────

const userSessions = new Map();

function createUserSession(username) {
  return {
    username,
    browser: null,
    page: null,
    sessionDir: path.join(__dirname, `wa_session_${username}`),
    chatsDir:   path.join(__dirname, 'chats', username),
    scraperState: {
      phase: 'idle', totalChats: 0, scrapedChats: 0,
      currentChat: '', trainedSamples: 0, error: null, startedAt: null,
    },
    listenerState: { phase: 'idle', processed: 0, error: null },
    scraperBroadcast:  () => {},
    listenerBroadcast: () => {},
    seenMessages: new Map(),
    elementCache: new Map(),
  };
}

function getSession(username) {
  if (!userSessions.has(username)) {
    userSessions.set(username, createUserSession(username));
  }
  return userSessions.get(username);
}

function setScraperState(session, patch) {
  Object.assign(session.scraperState, patch);
  session.scraperBroadcast('state', { ...session.scraperState });
}

function setListenerState(session, patch) {
  Object.assign(session.listenerState, patch);
  session.listenerBroadcast('listener_state', { ...session.listenerState });
}

// ─── Adaptive selector engine (login check + message reading only) ─────────────

function discover(page, session, key) {
  return page.evaluate((k) => {
    function buildSel(el) {
      const tag   = el.tagName.toLowerCase();
      const names = ['data-testid', 'data-tab', 'role', 'aria-label', 'title', 'type'];
      const parts = [];
      for (const a of names) {
        const v = el.getAttribute(a);
        if (v) parts.push('[' + a + '="' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]');
      }
      if (el.contentEditable === 'true') parts.push('[contenteditable="true"]');
      for (let n = parts.length; n > 0; n--) {
        const s = tag + parts.slice(0, n).join('');
        try { if (document.querySelectorAll(s).length === 1) return s; } catch (e) {}
      }
      for (let n = Math.min(parts.length, 3); n > 0; n--) {
        const base = tag + parts.slice(0, n).join('');
        let p = el.parentElement;
        for (let d = 0; d < 8 && p; d++, p = p.parentElement) {
          if (!p.id) continue;
          const s = '#' + p.id + ' ' + base;
          try {
            const found = document.querySelectorAll(s);
            if (found.length === 1) return s;
            if (found.length <= 3 && Array.from(found).indexOf(el) >= 0) return s;
          } catch (e) {}
        }
      }
      return null;
    }

    const vh = window.innerHeight, vw = window.innerWidth;

    if (k === 'chatList') {
      if (document.querySelector('[data-testid="chat-list"]')) return '[data-testid="chat-list"]';
      if (document.querySelector('#pane-side')) return '#pane-side';
      const cands = Array.from(document.querySelectorAll('div')).filter(el => {
        const r = el.getBoundingClientRect(), cs = window.getComputedStyle(el);
        return r.left < vw * 0.4 && r.top > vh * 0.1 && r.height > vh * 0.4 &&
               (cs.overflowY === 'auto' || cs.overflowY === 'scroll');
      });
      return cands.length ? buildSel(cands[0]) : null;
    }

    if (k === 'msgPanel') {
      if (document.querySelector('[data-testid="conversation-panel-messages"]'))
        return '[data-testid="conversation-panel-messages"]';
      if (document.querySelector('#main')) {
        const cands = Array.from(document.querySelectorAll('#main div')).filter(el => {
          const r = el.getBoundingClientRect(), cs = window.getComputedStyle(el);
          return r.top > vh * 0.08 && r.height > vh * 0.4 && r.width > vw * 0.4 &&
                 (cs.overflowY === 'auto' || cs.overflowY === 'scroll');
        });
        if (cands.length) return buildSel(cands[0]) || '#main';
      }
      const cands = Array.from(document.querySelectorAll('[role="application"], div')).filter(el => {
        const r = el.getBoundingClientRect();
        return r.left > vw * 0.3 && r.top > vh * 0.05 && r.height > vh * 0.4 && r.width > vw * 0.4;
      });
      return cands.length ? buildSel(cands[0]) : null;
    }

    return null;
  }, key).then(sel => {
    if (sel) {
      session.elementCache.set(key, sel);
      console.log(`[${session.username}][Selector] Discovered "${key}": ${sel}`);
    }
    return sel;
  });
}

async function getEl(page, session, key, timeout = 8000) {
  const deadline = Date.now() + timeout;
  const cached   = session.elementCache.get(key);
  if (cached) {
    const el = await page.$(cached).catch(() => null);
    if (el) return el;
    console.log(`[${session.username}][Selector] Cache stale for "${key}" — rediscovering…`);
    session.elementCache.delete(key);
  }
  while (Date.now() < deadline) {
    const sel = await discover(page, session, key).catch(() => null);
    if (sel) { const el = await page.$(sel).catch(() => null); if (el) return el; }
    await sleep(500);
  }
  throw new Error(`[Selector] "${key}" not found after ${timeout}ms`);
}

async function resolveStr(page, session, key) {
  const cached = session.elementCache.get(key);
  if (cached) { const el = await page.$(cached).catch(() => null); if (el) return cached; session.elementCache.delete(key); }
  return discover(page, session, key);
}

// ─── Stable selector constants (data-testid survives WA CSS class rotations) ──

const CHAT_LIST_SELECTORS = ['[data-testid="chat-list"]', '#pane-side'];
const MSG_PANEL_SELECTORS = ['[data-testid="conversation-panel-messages"]', '#main'];

// ─── Wait for element with MutationObserver fallback ──────────────────────────

async function waitForElWithObserver(page, selectors, timeout = 10_000) {
  for (const sel of selectors) {
    const el = await page.$(sel).catch(() => null);
    if (el) return sel;
  }
  const winner = await new Promise(resolve => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    setTimeout(() => done(null), timeout);
    for (const sel of selectors) {
      page.waitForSelector(sel, { timeout }).then(() => done(sel)).catch(() => {});
    }
  });
  if (winner) return winner;
  // MutationObserver fallback when waitForSelector exhausted
  return page.evaluate((sels, ms) => new Promise(resolve => {
    for (const s of sels) { if (document.querySelector(s)) { resolve(s); return; } }
    const timer = setTimeout(() => { obs.disconnect(); resolve(null); }, ms);
    const obs = new MutationObserver(() => {
      for (const s of sels) {
        if (document.querySelector(s)) { clearTimeout(timer); obs.disconnect(); resolve(s); return; }
      }
    });
    obs.observe(document.getElementById('app') || document.body, { childList: true, subtree: true });
  }), selectors, Math.round(timeout / 2)).catch(() => null);
}

// ─── Send via mouse + keyboard ─────────────────────────────────────────────────

async function findPosition(page, key) {
  return page.evaluate((k) => {
    const vh = window.innerHeight, vw = window.innerWidth;

    if (k === 'search') {
      const cands = Array.from(document.querySelectorAll(
        '[contenteditable="true"], [role="textbox"], input[type="text"]'
      )).filter(el => {
        const r = el.getBoundingClientRect();
        return r.top < vh * 0.22 && r.left < vw * 0.42 && r.width > 40 && r.height > 0;
      });
      if (!cands.length) return null;
      const el = cands.reduce((a, b) => a.getBoundingClientRect().top <= b.getBoundingClientRect().top ? a : b);
      const r = el.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    }

    if (k === 'compose') {
      const sel = '[contenteditable="true"], [role="textbox"]';
      const cands = Array.from(document.querySelectorAll(sel))
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.top > vh * 0.40 && r.left > vw * 0.30 && r.width > vw * 0.20 && r.height > 0;
        });
      if (!cands.length) {
        const fallback = Array.from(document.querySelectorAll('[contenteditable="true"]'))
          .filter(el => { const r = el.getBoundingClientRect(); return r.top > vh * 0.40 && r.height > 0; });
        if (!fallback.length) return null;
        const el = fallback.reduce((a, b) =>
          a.getBoundingClientRect().width >= b.getBoundingClientRect().width ? a : b);
        const r = el.getBoundingClientRect();
        return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, right: r.right, vcenter: r.top + r.height / 2 };
      }
      const el = cands.reduce((a, b) =>
        a.getBoundingClientRect().width >= b.getBoundingClientRect().width ? a : b);
      const r = el.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, right: r.right, vcenter: r.top + r.height / 2 };
    }

    if (k === 'sendBtn') {
      const cands = Array.from(document.querySelectorAll('[contenteditable="true"], [role="textbox"]'))
        .filter(el => { const r = el.getBoundingClientRect(); return r.top > vh * 0.40 && r.left > vw * 0.30 && r.width > vw * 0.20; });
      if (!cands.length) return null;
      const compose = cands.reduce((a, b) =>
        a.getBoundingClientRect().width >= b.getBoundingClientRect().width ? a : b);
      const cr = compose.getBoundingClientRect();
      const btns = Array.from(document.querySelectorAll('button, [role="button"], span[data-icon]'))
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.left >= cr.right - 90 && r.top >= cr.top - 45 && r.bottom <= cr.bottom + 45 &&
                 r.width >= 10 && r.width <= 130 && r.height >= 10;
        });
      if (!btns.length) return null;
      const btn = btns.reduce((a, b) =>
        a.getBoundingClientRect().left >= b.getBoundingClientRect().left ? a : b);
      const r = btn.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    }

    return null;
  }, key);
}

async function insertTextIntoCompose(page, text) {
  const ok = await page.evaluate((t) => {
    const vh = window.innerHeight, vw = window.innerWidth;
    const cands = Array.from(document.querySelectorAll('[contenteditable="true"], [role="textbox"]'))
      .filter(el => { const r = el.getBoundingClientRect(); return r.top > vh * 0.40 && r.left > vw * 0.30 && r.width > vw * 0.20; });
    if (!cands.length) return false;
    const el = cands.reduce((a, b) =>
      a.getBoundingClientRect().width >= b.getBoundingClientRect().width ? a : b);
    el.focus();
    return document.execCommand('insertText', false, t);
  }, text);
  if (!ok) {
    console.log('[Sender] execCommand blocked — using keyboard.type');
    await page.keyboard.type(text, { delay: 20 });
  }
}

async function verifyTextInCompose(page) {
  return page.evaluate(() => {
    const vh = window.innerHeight, vw = window.innerWidth;
    const cands = Array.from(document.querySelectorAll('[contenteditable="true"], [role="textbox"]'))
      .filter(el => { const r = el.getBoundingClientRect(); return r.top > vh * 0.40 && r.left > vw * 0.30 && r.width > vw * 0.20; });
    if (!cands.length) return false;
    const el = cands.reduce((a, b) =>
      a.getBoundingClientRect().width >= b.getBoundingClientRect().width ? a : b);
    return (el.innerText || el.textContent || '').trim().length > 0;
  });
}

async function sendViaMouseKeyboard(page, username, chatName, text) {
  // ── Step 1: find search box ──────────────────────────────────────────────────
  let searchPos = await findPosition(page, 'search');
  if (!searchPos) {
    searchPos = await page.evaluate(() => {
      const vh = window.innerHeight, vw = window.innerWidth;
      const cands = Array.from(document.querySelectorAll('[contenteditable], [role="textbox"], input'))
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.top < vh * 0.30 && r.left < vw * 0.50 && r.width > 20 && r.height > 0;
        });
      if (!cands.length) return null;
      const el = cands.reduce((a, b) => a.getBoundingClientRect().top <= b.getBoundingClientRect().top ? a : b);
      const r = el.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    });
  }
  if (!searchPos) {
    const debug = await page.evaluate(() => {
      const vh = window.innerHeight, vw = window.innerWidth;
      const all = Array.from(document.querySelectorAll('[contenteditable], [role="textbox"], input')).slice(0, 15).map(el => {
        const r = el.getBoundingClientRect();
        return { tag: el.tagName, role: el.getAttribute('role'), type: el.getAttribute('type'), top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height) };
      });
      return { vh: Math.round(vh), vw: Math.round(vw), elements: all };
    });
    console.error(`[${username}][Sender] Search box scan failed. DOM state:`, JSON.stringify(debug));
    throw new Error('Search box not found by position scan');
  }

  // ── Step 2: type chat name in search ─────────────────────────────────────────
  await page.mouse.click(searchPos.cx, searchPos.cy);
  await sleep(300);
  await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  await sleep(200);
  await page.keyboard.type(chatName, { delay: 60 });
  await sleep(1800);

  // ── Step 3: click the matching result row ────────────────────────────────────
  const lcName = chatName.toLowerCase();
  const resultPos = await page.evaluate((lc) => {
    const panel = document.querySelector('#pane-side') || document.querySelector('[role="grid"]') || document.body;
    for (const exact of [true, false]) {
      for (const el of panel.querySelectorAll('span[title]')) {
        const t = (el.getAttribute('title') || '').toLowerCase();
        if (exact ? t === lc : t.includes(lc)) {
          const row = el.closest('[tabindex="-1"]') || el.closest('[role="listitem"]') || el.parentElement;
          if (row) {
            const r = row.getBoundingClientRect();
            if (r.width > 0 && r.height > 0)
              return { title: el.getAttribute('title'), cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
          }
        }
      }
    }
    return null;
  }, lcName);

  if (!resultPos) {
    console.log(`[${username}][Sender] No title match — trying ArrowDown + Enter`);
    await page.keyboard.press('ArrowDown');
    await sleep(300);
    await page.keyboard.press('Enter');
  } else {
    console.log(`[${username}][Sender] Mouse-clicking result "${resultPos.title}" at (${resultPos.cx}, ${resultPos.cy})`);
    await page.mouse.click(resultPos.cx, resultPos.cy);
  }

  await sleep(2500);

  // ── Step 4: click compose box (retry up to 5s) ───────────────────────────────
  let composePos = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    composePos = await findPosition(page, 'compose');
    if (composePos) break;
    console.log(`[${username}][Sender] Compose not found yet (attempt ${attempt + 1}/5), waiting…`);
    await sleep(1000);
  }
  if (!composePos) throw new Error('Compose box not found after opening chat');

  await page.mouse.click(composePos.cx, composePos.cy);
  await sleep(300);

  // ── Step 5: insert text ──────────────────────────────────────────────────────
  await insertTextIntoCompose(page, text);
  await sleep(400);

  const hasText = await verifyTextInCompose(page);
  if (!hasText) throw new Error('Text not present in compose box after insertion');

  // ── Step 6: send ──────────────────────────────────────────────────────────────
  const sendPos = await findPosition(page, 'sendBtn');
  if (sendPos) {
    await page.mouse.click(sendPos.cx, sendPos.cy);
    console.log(`[${username}][Sender] Clicked send button at`, sendPos);
  } else {
    console.log(`[${username}][Sender] Send button not found — pressing Enter`);
    await page.keyboard.press('Enter');
  }

  await sleep(800);
  console.log(`[${username}][Sender] ✅ Sent "${text}" to "${chatName}"`);
}

// ─── Browser launch ────────────────────────────────────────────────────────────

async function launchBrowser(session) {
  if (session.browser) return { browser: session.browser, page: session.page };
  if (!fs.existsSync(session.sessionDir)) fs.mkdirSync(session.sessionDir, { recursive: true });

  // On cloud (Railway/Linux with Xvfb), use system Chromium and GPU-safe flags.
  // On Windows dev, use bundled puppeteer Chromium with a real window.
  const onCloud = process.platform === 'linux' && !!process.env.DISPLAY;

  const args = ['--no-sandbox', '--disable-setuid-sandbox'];
  if (onCloud) {
    args.push(
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--window-size=1920,1080',
    );
  } else {
    args.push('--start-maximized');
  }

  const launchOpts = {
    headless: false,
    defaultViewport: onCloud ? { width: 1920, height: 1080 } : null,
    args,
    userDataDir: session.sessionDir,
  };

  if (onCloud) {
    const { execSync } = require('child_process');
    const chromiumPath = process.env.CHROME_PATH || (() => {
      for (const bin of ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome']) {
        try { return execSync(`which ${bin} 2>/dev/null`).toString().trim(); } catch {}
      }
      return null;
    })();
    if (chromiumPath) {
      launchOpts.executablePath = chromiumPath;
      console.log(`[${session.username}][Browser] Using system Chromium: ${chromiumPath}`);
    }
  }

  const browser = await puppeteer.launch(launchOpts);

  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );

  session.browser = browser;
  session.page    = page;
  browser.on('disconnected', () => {
    session.browser = null;
    session.page    = null;
  });

  return { browser, page };
}

// ─── Login detection ───────────────────────────────────────────────────────────

async function waitForLogin(page, session, onWaiting) {
  await page.goto('https://web.whatsapp.com', { waitUntil: 'domcontentloaded', timeout: 30_000 });
  session.elementCache.clear();

  // Fast path: already logged in
  const alreadyIn = await waitForElWithObserver(page, CHAT_LIST_SELECTORS, 4000).catch(() => null);
  if (alreadyIn) {
    session.elementCache.set('chatList', alreadyIn);
    console.log(`[${session.username}][Browser] Already logged in ✅`);
    await sleep(2000);
    return;
  }

  if (onWaiting) onWaiting();
  console.log(`[${session.username}][Browser] Waiting for WhatsApp Web login…`);

  // Retry with 10s per attempt until chat list appears (no hard 300s global timeout)
  let attempt = 0;
  while (true) {
    attempt++;
    console.log(`[${session.username}][Browser] Selector attempt ${attempt} (10s window)…`);
    const found = await waitForElWithObserver(page, CHAT_LIST_SELECTORS, 10_000).catch(() => null);
    if (found) {
      session.elementCache.set('chatList', found);
      console.log(`[${session.username}][Browser] Logged in ✅ (found: ${found})`);
      await sleep(3000);
      return;
    }
    console.log(`[${session.username}][Browser] Chat list not yet visible — retrying in 3s…`);
    await sleep(3000);
  }
}

// ─── Message extraction ────────────────────────────────────────────────────────

const MSG_SEL = '[data-pre-plain-text]';

async function loadAllMessages(page, session) {
  let prevCount = -1, stable = 0;
  for (let i = 0; i < 60; i++) {
    const count = await page.evaluate(s => document.querySelectorAll(s).length, MSG_SEL);
    if (count === prevCount) { if (++stable >= 3) break; } else stable = 0;
    prevCount = count;
    const panelSel = await resolveStr(page, session, 'msgPanel').catch(() => null);
    if (panelSel) {
      await page.evaluate(s => {
        const p = document.querySelector(s); if (p) p.scrollTop = 0;
      }, panelSel).catch(() => {});
    }
    await sleep(1200);
  }
}

async function extractRawMessages(page) {
  return page.evaluate(s => {
    const out = [];
    document.querySelectorAll(s).forEach(el => {
      const meta = el.getAttribute('data-pre-plain-text') || '';
      const body = (el.innerText || el.textContent || '').trim();
      if (meta && body) out.push(meta + body);
    });
    return out;
  }, MSG_SEL);
}

async function getStructuredMessages(page) {
  return page.evaluate(s => {
    const msgs = [];
    document.querySelectorAll(s).forEach(el => {
      const meta = el.getAttribute('data-pre-plain-text') || '';
      const m    = meta.match(/\]\s*(.+?):\s*$/);
      const sender = m ? m[1].trim() : 'Unknown';
      const body   = (el.innerText || el.textContent || '').trim();
      if (body) msgs.push({ sender, body });
    });
    return msgs;
  }, MSG_SEL);
}

// ─── Group chat detection ──────────────────────────────────────────────────────
// Returns true if the chat row appears to be a group. Uses subtitle text pattern:
// groups always show "SenderName: last message" in the row subtitle, while DMs
// show just the message (or "You: message" for outgoing). If the subtitle has a
// non-"You" sender prefix it is definitively a group.

function isGroupRow(row) {
  // Subtitle text approach
  const subEl = row.querySelector('[data-testid="cell-frame-secondary"]') ||
                row.querySelector('[data-testid*="secondary"]');
  const subtitle = (subEl?.innerText || subEl?.textContent || '').trim();
  const m = subtitle.match(/^([^:\n]{1,40}):\s/);
  if (m && m[1].toLowerCase() !== 'you') return true;  // non-"You" sender prefix → group

  // Group icon fallback (works when group has no profile photo)
  const hasGroupIcon = Array.from(row.querySelectorAll('[data-icon]'))
    .some(ic => (ic.getAttribute('data-icon') || '').toLowerCase().includes('group'));
  if (hasGroupIcon) return true;

  return false;
}

// ─── Scraper ───────────────────────────────────────────────────────────────────

async function scrapeAllChats(page, session) {
  const done  = new Set();
  const files = [];
  if (!fs.existsSync(session.chatsDir)) fs.mkdirSync(session.chatsDir, { recursive: true });

  while (true) {
    const chatListSel = await resolveStr(page, session, 'chatList').catch(() => null);
    if (!chatListSel) { await sleep(1000); continue; }

    const titles = await page.evaluate(panelSel => {
      const panel = document.querySelector(panelSel);
      if (!panel) return [];
      const vw = window.innerWidth;
      const rowSel = '[data-testid="cell-frame-container"]';
      const els = panel.querySelectorAll(rowSel).length
        ? panel.querySelectorAll(rowSel)
        : panel.querySelectorAll('[tabindex="-1"]');
      return Array.from(els)
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.height > 40 && r.height < 130 && r.width > vw * 0.15;
        })
        .map(el => {
          const t = el.querySelector('[data-testid="cell-frame-title"] span[title]') ||
                    el.querySelector('[data-testid="cell-frame-title"]') ||
                    el.querySelector('span[title]') ||
                    el.querySelector('[title]');
          if (!t) return null;

          // Skip group chats: groups show "SenderName: message" in subtitle
          const subEl = el.querySelector('[data-testid="cell-frame-secondary"]') ||
                        el.querySelector('[data-testid*="secondary"]');
          const subtitle = (subEl?.innerText || subEl?.textContent || '').trim();
          const m = subtitle.match(/^([^:\n]{1,40}):\s/);
          if (m && m[1].toLowerCase() !== 'you') return null;

          const hasGroupIcon = Array.from(el.querySelectorAll('[data-icon]'))
            .some(ic => (ic.getAttribute('data-icon') || '').toLowerCase().includes('group'));
          if (hasGroupIcon) return null;

          return t.getAttribute('title');
        })
        .filter(Boolean);
    }, chatListSel);

    let newFound = false;
    for (const title of titles) {
      if (done.has(title)) continue;
      done.add(title); newFound = true;
      setScraperState(session, { currentChat: title });
      console.log(`[${session.username}][Scraper] Scraping: ${title}`);

      try {
        const rowPos = await page.evaluate((panelSel, t) => {
          const panel = document.querySelector(panelSel);
          if (!panel) return null;
          for (const el of panel.querySelectorAll('span[title], [title]')) {
            if (el.getAttribute('title') !== t) continue;
            const row = el.closest('[data-testid="cell-frame-container"]') ||
                        el.closest('[tabindex="-1"]') || el.parentElement;
            if (row) {
              const r = row.getBoundingClientRect();
              if (r.width > 0 && r.height > 0)
                return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
            }
          }
          return null;
        }, chatListSel, title);
        if (rowPos) await page.mouse.click(rowPos.cx, rowPos.cy);

        await sleep(1500);
        await getEl(page, session, 'msgPanel', 10_000).catch(() => {});
        await loadAllMessages(page, session);
        const messages = await extractRawMessages(page);
        if (messages.length > 0) {
          const safe     = title.replace(/[^\w\s-]/g, '_').replace(/\s+/g, '_').slice(0, 60);
          const filePath = path.join(session.chatsDir, `${safe}.txt`);
          fs.writeFileSync(filePath, messages.join('\n'), 'utf8');
          files.push({ filePath, chatName: title });
          console.log(`[${session.username}][Scraper]   → ${messages.length} messages saved`);
        }
      } catch (err) {
        console.error(`[${session.username}][Scraper] Failed on "${title}":`, err.message);
      }
      setScraperState(session, { scrapedChats: done.size });
    }

    const scrolled = await page.evaluate(sel => {
      const list = document.querySelector(sel);
      if (!list) return false;
      const before = list.scrollTop;
      list.scrollTop += 600;
      return list.scrollTop !== before;
    }, chatListSel);

    if (!scrolled && !newFound) break;
    await sleep(800);
  }

  setScraperState(session, { totalChats: done.size });
  return files;
}

function trainFromFiles(files, username) {
  const db = getDb(username);
  let total = 0;
  for (const { filePath } of files) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const pairs   = extractPairs(parseChatText(content), username);
      for (const { incoming, reply } of pairs) { db.learnFromReply(incoming, reply); total++; }
    } catch (err) { console.error(`[${username}][Trainer] Error on`, filePath, err.message); }
  }
  return total;
}

// ─── Listener ─────────────────────────────────────────────────────────────────

function phoneFromJid(jid) {
  if (!jid) return '';
  if (jid.includes('@g.us')) return '';
  const num = jid.split('@')[0];
  return /^\d{7,15}$/.test(num) ? num : '';
}

function phoneFromName(name) {
  const cleaned = (name || '').replace(/[\s+\-().]/g, '');
  return /^\d{10,15}$/.test(cleaned) ? cleaned : '';
}

async function getUnreadChatNames(page) {
  return page.evaluate(() => {
    const vh = window.innerHeight, vw = window.innerWidth;
    const panel = document.querySelector('[data-testid="chat-list"]') ||
                  document.querySelector('#pane-side') ||
                  Array.from(document.querySelectorAll('div')).find(el => {
                    const r = el.getBoundingClientRect(), cs = window.getComputedStyle(el);
                    return r.left < vw * 0.4 && r.top > vh * 0.1 && r.height > vh * 0.4 &&
                           (cs.overflowY === 'auto' || cs.overflowY === 'scroll');
                  });
    if (!panel) return [];

    const rows = Array.from(
      panel.querySelectorAll('[data-testid="cell-frame-container"]') ||
      panel.querySelectorAll('[tabindex="-1"]')
    ).filter(el => {
      const r = el.getBoundingClientRect();
      return r.height > 40 && r.height < 130 && r.width > vw * 0.15 && r.width < vw * 0.45;
    });

    const results = [];
    for (const row of rows) {
      const rowRect = row.getBoundingClientRect();

      // Unread badge: prefer data-testid, fall back to position heuristic
      const unreadBadge = row.querySelector('[data-testid="icon-unread-count"]');
      const hasUnread = unreadBadge
        ? true
        : Array.from(row.querySelectorAll('span, div')).some(el => {
            const r = el.getBoundingClientRect(), text = (el.textContent || '').trim();
            return /^\d+$/.test(text) &&
                   r.width > 0 && r.width < 40 && r.height > 0 && r.height < 40 &&
                   r.left > rowRect.left + rowRect.width * 0.55;
          });
      if (!hasUnread) continue;

      // Title: prefer data-testid
      const titleEl = row.querySelector('[data-testid="cell-frame-title"] span[title]') ||
                      row.querySelector('[data-testid="cell-frame-title"]') ||
                      row.querySelector('span[title]') ||
                      row.querySelector('[title]');
      if (!titleEl?.getAttribute('title')) continue;

      // Skip group chats — subtitle shows "SenderName: message" for groups
      const subEl = row.querySelector('[data-testid="cell-frame-secondary"]') ||
                    row.querySelector('[data-testid*="secondary"]');
      const subtitle = (subEl?.innerText || subEl?.textContent || '').trim();
      const senderMatch = subtitle.match(/^([^:\n]{1,40}):\s/);
      if (senderMatch && senderMatch[1].toLowerCase() !== 'you') continue;

      const hasGroupIcon = Array.from(row.querySelectorAll('[data-icon]'))
        .some(ic => (ic.getAttribute('data-icon') || '').toLowerCase().includes('group'));
      if (hasGroupIcon) continue;

      let jid = null;
      const jidCands = [row, row.parentElement, row.closest('[data-id]'),
                        ...Array.from(row.querySelectorAll('[data-id]'))].filter(Boolean);
      for (const c of jidCands) {
        const id = c.getAttribute?.('data-id');
        if (id && (id.includes('@s.whatsapp.net') || id.includes('@g.us'))) { jid = id; break; }
      }
      if (jid && jid.includes('@g.us')) continue;

      results.push({ name: titleEl.getAttribute('title'), jid: jid || '' });
    }
    return results;
  });
}

async function processUnreadChat(page, chatInfo, session) {
  const db       = getDb(session.username);
  const chatName = chatInfo.name;
  const phone    = phoneFromJid(chatInfo.jid) || phoneFromName(chatName);

  const chatListSel = await resolveStr(page, session, 'chatList').catch(() => null);
  if (!chatListSel) return;

  const rowPos = await page.evaluate((panelSel, name) => {
    const panel = document.querySelector(panelSel);
    if (!panel) return null;
    for (const el of panel.querySelectorAll('span[title], [title]')) {
      if (el.getAttribute('title') !== name) continue;
      const row = el.closest('[data-testid="cell-frame-container"]') ||
                  el.closest('[tabindex="-1"]') || el.parentElement;
      if (row) {
        const r = row.getBoundingClientRect();
        if (r.width > 0 && r.height > 0)
          return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      }
    }
    return null;
  }, chatListSel, chatName);
  if (!rowPos) return;
  await page.mouse.click(rowPos.cx, rowPos.cy);

  await sleep(900);
  await getEl(page, session, 'msgPanel', 8_000).catch(() => {});
  await sleep(400);

  const msgs = await getStructuredMessages(page);
  if (!msgs.length) return;

  const lastMsg = msgs[msgs.length - 1];
  if (lastMsg.sender.toLowerCase() === session.username.toLowerCase()) return;

  const msgKey = `${lastMsg.sender}:${lastMsg.body.slice(0, 80)}`;
  if (session.seenMessages.get(chatName) === msgKey) return;
  session.seenMessages.set(chatName, msgKey);

  const context  = msgs.slice(-6, -1);
  const incoming = lastMsg.body;

  console.log(`[${session.username}][Listener] New message from ${lastMsg.sender} in "${chatName}" ` +
              `(phone: ${phone || 'unknown'}): ${incoming.slice(0, 60)}`);

  let draft = '';
  try   { draft = await draftReplyWithContext(incoming, context); }
  catch (err) { console.error(`[${session.username}][Listener] AI draft error:`, err.message); }

  const id = db.savePendingReply(
    lastMsg.sender, chatName, phone, incoming, JSON.stringify(context), draft
  );

  session.listenerBroadcast('new_reply', {
    id, senderName: lastMsg.sender, chatName, phone,
    incoming, context, draft,
    created_at: Math.floor(Date.now() / 1000),
  });

  session.listenerState.processed++;
  setListenerState(session, {});
}

async function pollLoop(page, session) {
  while (session.listenerState.phase === 'listening') {
    try {
      const unread = await getUnreadChatNames(page);
      for (const chatInfo of unread) {
        if (session.listenerState.phase !== 'listening') break;
        await processUnreadChat(page, chatInfo, session);
      }
    } catch (err) {
      console.error(`[${session.username}][Listener] Poll error:`, err.message);
    }
    await sleep(4000);
  }
}

// ─── Public API ────────────────────────────────────────────────────────────────

async function startScraper(username, broadcast) {
  const session = getSession(username);
  const db      = getDb(username);
  if (broadcast) session.scraperBroadcast = broadcast;

  const active = ['starting', 'waiting_qr', 'logged_in', 'scraping', 'training'];
  if (active.includes(session.scraperState.phase))
    throw new Error(`Scraper already running (phase: ${session.scraperState.phase})`);

  await db.init();
  setScraperState(session, {
    phase: 'starting', startedAt: Date.now(),
    scrapedChats: 0, totalChats: 0, trainedSamples: 0, error: null,
  });

  const { page } = await launchBrowser(session);
  try {
    setScraperState(session, { phase: 'waiting_qr' });
    await waitForLogin(page, session, () => setScraperState(session, { phase: 'waiting_qr' }));
    setScraperState(session, { phase: 'scraping' });
    const files = await scrapeAllChats(page, session);
    setScraperState(session, { phase: 'training' });
    const samples = trainFromFiles(files, username);
    setScraperState(session, { phase: 'done', trainedSamples: samples });
    console.log(`[${username}][Scraper] Done. ${session.scraperState.scrapedChats} chats, ${samples} style samples.`);
  } catch (err) {
    setScraperState(session, { phase: 'error', error: err.message });
    console.error(`[${username}][Scraper] Fatal:`, err.message);
    if (session.browser) await session.browser.close().catch(() => {});
  }
}

async function startListener(username, broadcast) {
  const session = getSession(username);
  const db      = getDb(username);
  if (broadcast) session.listenerBroadcast = broadcast;

  const active = ['listening', 'starting', 'waiting_qr', 'waiting_wa'];
  if (active.includes(session.listenerState.phase))
    throw new Error(`Listener already running (phase: ${session.listenerState.phase})`);

  await db.init();
  setListenerState(session, { phase: 'starting', processed: 0, error: null });

  let page;
  try {
    ({ page } = await launchBrowser(session));
  } catch (err) {
    setListenerState(session, { phase: 'error', error: err.message });
    console.error(`[${username}][Listener] Browser launch failed:`, err.message);
    return;
  }

  // Check if already logged in (fast path)
  const alreadyIn = await waitForElWithObserver(page, CHAT_LIST_SELECTORS, 4000).catch(() => null);
  if (!alreadyIn) {
    await page.goto('https://web.whatsapp.com', { waitUntil: 'domcontentloaded', timeout: 30_000 })
      .catch(() => {});
    session.elementCache.clear();
    setListenerState(session, { phase: 'waiting_qr' });
    console.log(`[${username}][Listener] Waiting for WhatsApp QR scan…`);

    // Capture QR from Puppeteer canvas every 3s while waiting for scan
    const qrFile = path.join(__dirname, 'qr.tmp');
    const qrCapture = setInterval(async () => {
      if (session.listenerState.phase !== 'waiting_qr') { clearInterval(qrCapture); return; }
      try {
        const result = await page.evaluate(() => {
          const ref = document.querySelector('[data-ref]')?.getAttribute('data-ref');
          if (ref && ref.length > 20) return { qr: ref };
          const canvas = document.querySelector('[data-testid="qrcode"] canvas') ||
                         document.querySelector('canvas[aria-label]') ||
                         document.querySelector('canvas');
          if (canvas && canvas.width > 50) {
            try { return { dataUrl: canvas.toDataURL('image/png') }; } catch {}
          }
          return null;
        }).catch(() => null);
        if (result) fs.writeFileSync(qrFile, JSON.stringify({ ...result, ts: Date.now() }), 'utf8');
      } catch {}
    }, 3000);

    // Wait for QR scan: chat list appears once WhatsApp is authenticated
    while (session.listenerState.phase === 'waiting_qr') {
      const found = await waitForElWithObserver(page, CHAT_LIST_SELECTORS, 8_000).catch(() => null);
      if (found) {
        clearInterval(qrCapture);
        session.elementCache.set('chatList', found);
        console.log(`[${username}][Listener] QR scanned — chat list ready ✅`);
        break;
      }
      await sleep(2000);
    }
    if (session.listenerState.phase === 'idle') return;
    try { fs.unlinkSync(qrFile); } catch {}
  } else {
    session.elementCache.set('chatList', alreadyIn);
  }

  // Already past QR — wait for chat list to fully load (handles post-QR WA loading)
  let attempt = 0;
  while (true) {
    const phase = session.listenerState.phase;
    if (phase === 'idle') return;

    attempt++;
    const cached = session.elementCache.get('chatList');
    const stillThere = cached ? !!(await page.$(cached).catch(() => null)) : false;
    if (stillThere) break;

    setListenerState(session, { phase: attempt === 1 ? 'waiting_wa' : 'selector_retry',
                                 error: attempt > 1 ? `Attempt ${attempt}: reconnecting…` : null });
    console.log(`[${username}][Listener] Chat-list check attempt ${attempt}…`);

    const found = await waitForElWithObserver(page, CHAT_LIST_SELECTORS, 10_000).catch(() => null);
    if (found) {
      session.elementCache.set('chatList', found);
      console.log(`[${username}][Listener] Chat list confirmed (${found}) ✅`);
      break;
    }

    console.log(`[${username}][Listener] Chat list not confirmed (attempt ${attempt}) — retrying in 3s…`);
    await sleep(3000);
  }

  if (session.listenerState.phase === 'idle') return;

  setListenerState(session, { phase: 'listening', error: null });
  console.log(`[${username}][Listener] Now watching for new messages…`);
  pollLoop(page, session).catch(err => {
    console.error(`[${username}][Listener] Poll loop crashed:`, err.message);
    setListenerState(session, { phase: 'error', error: err.message });
  });
}

function stopListener(username) {
  const session = getSession(username);
  setListenerState(session, { phase: 'idle' });
}

async function stopAndDisconnect(username) {
  const session = userSessions.get(username);
  if (!session) return;
  setListenerState(session, { phase: 'idle' });
  setScraperState(session, { phase: 'idle', error: null });
  if (session.browser) {
    await session.browser.close().catch(() => {});
    session.browser = null;
    session.page    = null;
  }
  userSessions.delete(username);
}

async function sendReplyToChat(phone, chatName, text, username) {
  const session = getSession(username);
  if (!session.page) throw new Error('No active browser session — start the listener first');
  await sendViaMouseKeyboard(session.page, username, chatName, text);
}

module.exports = {
  startScraper,
  getState(username)         { return { ...getSession(username).scraperState };  },
  startListener,
  stopListener,
  stopAndDisconnect,
  getListenerState(username) { return { ...getSession(username).listenerState }; },
  sendReplyToChat,
  getPage(username)          { return getSession(username).page; },
  listActiveUsers()          { return [...userSessions.keys()]; },
};
