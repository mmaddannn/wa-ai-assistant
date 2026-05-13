require('dotenv').config();
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { draftReply } = require('./ai');

const AUTH_DIR = path.join(__dirname, 'auth_info');
const QR_FILE  = path.join(__dirname, 'qr.tmp');

let sock = null;
let reconnectTimer = null;
let reconnectDelay = 2000; // starts at 2 s, doubles on each failure

const logger = pino({ level: 'silent' });

async function sendMessage(jid, text) {
  if (!sock) throw new Error('WhatsApp socket not connected');
  await sock.sendMessage(jid, { text });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  console.log(`Reconnecting in ${reconnectDelay / 1000}s…`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000); // cap at 30 s
}

async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  console.log(`Baileys version: ${version.join('.')}`);

  sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser:              Browsers.macOS('Chrome'),
    logger,
    printQRInTerminal:    false,
    syncFullHistory:      false,
    markOnlineOnConnect:  false,
    connectTimeoutMs:     60_000,
    keepAliveIntervalMs:  10_000,
    retryRequestDelayMs:  250,
    generateHighQualityLinkPreview: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      // Stamp the QR so the server can tell if it's fresh
      fs.writeFileSync(QR_FILE, JSON.stringify({ qr, ts: Date.now() }), 'utf8');
      console.log('\nQR ready → open http://localhost:3000/qr in your browser\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      reconnectDelay = 2000; // reset backoff on success
      console.log('✅ WhatsApp connected.');
      if (fs.existsSync(QR_FILE)) fs.unlinkSync(QR_FILE); // QR no longer needed
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut  = statusCode === DisconnectReason.loggedOut;
      const badSession = statusCode === DisconnectReason.badSession;

      console.log(`Connection closed (code ${statusCode}).`);

      if (loggedOut || badSession) {
        console.log('Auth invalid — wiping auth_info and restarting fresh…');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        reconnectDelay = 2000;
      }

      scheduleReconnect();
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const jid    = msg.key.remoteJid;
      const sender = msg.pushName || jid;
      const body   =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        '';

      if (!body) continue;

      const timestamp = Number(msg.messageTimestamp);
      const messageId = db.logMessage(jid, sender, body, timestamp);
      console.log(`[MSG] ${sender}: ${body}`);

      try {
        const draft   = await draftReply(body);
        const draftId = db.logDraft(messageId, jid, draft);
        console.log(`[DRAFT #${draftId}] ${draft}`);
      } catch (err) {
        console.error('[AI ERROR]', err.message);
      }
    }
  });
}

async function start() {
  await db.init();
  await connectToWhatsApp();
}

start().catch(err => { console.error(err); process.exit(1); });

module.exports = { sendMessage };
