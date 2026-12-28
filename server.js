const express = require('express');
const cors = require('cors');
const qrcode = require('qrcode');
const path = require('path');
const fs = require('fs');
const pino = require('pino');
const https = require('https');
const http = require('http');
require('dotenv').config();

let _baileys;
async function getBaileys() {
  if (!_baileys) {
    _baileys = await import('@whiskeysockets/baileys');
  }
  return _baileys;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const app = express();
const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.GATEWAY_SECRET || 'my_whatsapp_gateway_secret_2026';
const HOSTINGER_API_URL = process.env.HOSTINGER_API_URL || 'https://whatsapp.myronyxcorp.com/php_api';
const DEFAULT_WEBHOOK_URL = process.env.INCOMING_WEBHOOK_URL || '';

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Base directory for local sessions
const SESSIONS_DIR = path.join(__dirname, 'sessions');
if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// In-memory registries and locks
const sessions = {};
const startingSessions = {};
const reconnectTimers = {};
const backupTimers = {};

// Auth Middleware (allows /health freely)
const checkAuth = (req, res, next) => {
  if (req.path === '/health') return next();
  if (!API_SECRET) return next();
  const providedSecret = req.headers['x-gateway-secret'] || req.query.secret;
  if (providedSecret !== API_SECRET) {
    return res.status(401).json({ success: false, error: 'Unauthorized gateway secret' });
  }
  next();
};

app.use(checkAuth);

function isSocketReady(session) {
  if (!session || !session.socket || session.status !== 'CONNECTED') {
    return false;
  }
  if (session.socket.ws) {
    if (typeof session.socket.ws.isOpen === 'boolean') {
      return session.socket.ws.isOpen;
    }
    if (session.socket.ws.socket && typeof session.socket.ws.socket.readyState === 'number') {
      return session.socket.ws.socket.readyState === 1;
    }
  }
  return true;
}

// ======================== CLOUD STORAGE SYNC ========================

async function restoreSessionFromCloud(sessionId) {
  try {
    const sessionPath = path.join(SESSIONS_DIR, sessionId);
    const credsPath = path.join(sessionPath, 'creds.json');

    if (fs.existsSync(credsPath)) {
      const stats = fs.statSync(credsPath);
      if (stats.size > 200) {
        return true;
      }
    }

    if (!HOSTINGER_API_URL) return false;

    console.log(`[Cloud Sync] Checking Hostinger MySQL for saved session: ${sessionId}...`);
    const syncUrl = `${HOSTINGER_API_URL.replace(/\/+$/, '')}/api/session/sync-auth.php?session_key=${encodeURIComponent(sessionId)}`;

    const res = await fetch(syncUrl, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'X-Gateway-Secret': API_SECRET
      }
    });

    if (!res.ok) {
      console.log(`[Cloud Sync] Cloud lookup returned HTTP ${res.status}`);
      return false;
    }

    const data = await res.json();
    if (data.success && data.found && data.files && typeof data.files === 'object') {
      if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
      }

      const fileEntries = Object.entries(data.files);
      for (const [filename, content] of fileEntries) {
        const filePath = path.join(sessionPath, filename);
        fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
      }

      console.log(`[Cloud Sync] ✅ Restored ${fileEntries.length} session files for ${sessionId}`);
      return true;
    }
  } catch (err) {
    console.warn(`[Cloud Sync] Note: Could not restore from cloud (${err.message})`);
  }
  return false;
}

function scheduleCloudBackup(sessionId) {
  if (backupTimers[sessionId]) {
    clearTimeout(backupTimers[sessionId]);
  }

  backupTimers[sessionId] = setTimeout(async () => {
    try {
      const sessionPath = path.join(SESSIONS_DIR, sessionId);
      if (!fs.existsSync(sessionPath)) return;

      const fileList = fs.readdirSync(sessionPath);
      if (!fileList.includes('creds.json')) return;

      const files = {};
      for (const file of fileList) {
        if (file.endsWith('.json')) {
          const filePath = path.join(sessionPath, file);
          try {
            files[file] = fs.readFileSync(filePath, 'utf8');
          } catch (_) {}
        }
      }

      if (Object.keys(files).length === 0) return;

      const syncUrl = `${HOSTINGER_API_URL.replace(/\/+$/, '')}/api/session/sync-auth.php`;
      await fetch(syncUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Gateway-Secret': API_SECRET
        },
        body: JSON.stringify({
          session_key: sessionId,
          files: files
        })
      });

      console.log(`[Cloud Sync] ☁️ Saved session ${sessionId} (${Object.keys(files).length} files)`);
    } catch (err) {
      console.warn(`[Cloud Sync] Backup warning: ${err.message}`);
    }
  }, 2500);
}

async function deleteSessionFromCloud(sessionId) {
  try {
    const syncUrl = `${HOSTINGER_API_URL.replace(/\/+$/, '')}/api/session/sync-auth.php?session_key=${encodeURIComponent(sessionId)}`;
    await fetch(syncUrl, {
      method: 'DELETE',
      headers: { 'X-Gateway-Secret': API_SECRET }
    });
    console.log(`[Cloud Sync] Removed session ${sessionId} from Hostinger MySQL`);
  } catch (_) {}
}

// ======================== BAILEYS SESSION CORE ========================

async function startSession(sessionId) {
  if (isSocketReady(sessions[sessionId])) {
    return sessions[sessionId];
  }

  if (startingSessions[sessionId]) {
    return startingSessions[sessionId];
  }

  if (reconnectTimers[sessionId]) {
    clearTimeout(reconnectTimers[sessionId]);
    delete reconnectTimers[sessionId];
  }

  startingSessions[sessionId] = (async () => {
    try {
      const {
        default: makeWASocket,
        useMultiFileAuthState,
        DisconnectReason,
        fetchLatestBaileysVersion,
        Browsers
      } = await getBaileys();

      const sessionPath = path.join(SESSIONS_DIR, sessionId);
      await restoreSessionFromCloud(sessionId);

      if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
      }

      if (sessions[sessionId]?.socket) {
        try {
          sessions[sessionId].socket.ev.removeAllListeners();
          sessions[sessionId].socket.end(undefined);
        } catch (_) {}
        sessions[sessionId].socket = null;
      }

      const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
      const { version } = await fetchLatestBaileysVersion();

      const isAuthenticated = !!(state.creds?.me?.id);
      const savedUser = isAuthenticated ? {
        id: state.creds.me.id,
        name: state.creds.me.name || 'WhatsApp User',
        phone: state.creds.me.id.split(':')[0]
      } : null;

      sessions[sessionId] = {
        status: isAuthenticated ? 'CONNECTING' : 'SCAN_QR',
        qr: null,
        qrDataUrl: null,
        user: savedUser || sessions[sessionId]?.user || null,
        socket: null,
        updatedAt: new Date().toISOString()
      };

      const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: state,
        browser: Browsers.windows('Desktop'),
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        markOnlineOnConnect: false,
        emitOwnEvents: false,
        generateHighQualityLinkPreview: false,
        syncFullHistory: false,
        retryRequestDelayMs: 500
      });

      sessions[sessionId].socket = sock;

      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
          scheduleCloudBackup(sessionId);
        } catch (err) {
          console.error('[Creds Update Error]:', err);
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' || !Array.isArray(messages)) return;
        for (const msg of messages) {
          try {
            if (!msg || msg.key?.fromMe) continue;
            const jid = msg.key?.remoteJidAlt || msg.key?.remoteJid || '';
            if (!jid || jid.endsWith('@g.us') || jid === 'status@broadcast') continue;

            const { downloadMediaMessage } = await getBaileys();
            const phone = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
            const rawM = msg.message || {};
            const m =
              rawM.ephemeralMessage?.message ||
              rawM.viewOnceMessage?.message ||
              rawM.viewOnceMessageV2?.message ||
              rawM.viewOnceMessageV2Extension?.message ||
              rawM;
            const docMsg = m.documentMessage || m.documentWithCaptionMessage?.message?.documentMessage;
            const mediaMsg = m.imageMessage || docMsg || m.videoMessage || m.audioMessage || m.stickerMessage || null;
            let text =
              m.conversation ||
              m.extendedTextMessage?.text ||
              m.imageMessage?.caption ||
              m.videoMessage?.caption ||
              docMsg?.caption ||
              m.buttonsResponseMessage?.selectedDisplayText ||
              m.listResponseMessage?.title ||
              '';

            if (!phone || (!text.trim() && !mediaMsg)) continue;

            let mediaBase64 = '';
            let mediaMime = '';
            let mediaName = '';
            if (mediaMsg && typeof downloadMediaMessage === 'function') {
              try {
                const buf = await downloadMediaMessage(
                  { ...msg, message: m },
                  'buffer',
                  {},
                  { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
                );
                if (buf && buf.length > 0 && buf.length <= 6 * 1024 * 1024) {
                  mediaBase64 = buf.toString('base64');
                  mediaMime = mediaMsg.mimetype || 'application/octet-stream';
                  mediaName = docMsg?.fileName || '';
                }
              } catch (dlErr) {
                console.error('[Incoming Media Download Error]:', dlErr.message);
              }
              if (!text.trim()) {
                if (m.imageMessage) text = '[Image]';
                else if (docMsg) text = `[Document${mediaName ? ': ' + mediaName : ''}]`;
                else if (m.videoMessage) text = '[Video]';
                else if (m.audioMessage) text = '[Audio]';
                else if (m.stickerMessage) text = '[Sticker]';
              }
            }

            let webhookUrl = sessions[sessionId]?.webhookUrl || DEFAULT_WEBHOOK_URL;
            let webhookKey = sessions[sessionId]?.webhookApiKey || '';
            if (!webhookUrl || !webhookKey) {
              const whFile = path.join(sessionPath, 'webhook_config.json');
              if (fs.existsSync(whFile)) {
                try {
                  const cfg = JSON.parse(fs.readFileSync(whFile, 'utf8'));
                  webhookUrl = webhookUrl || cfg.webhookUrl || '';
                  webhookKey = webhookKey || cfg.webhookApiKey || '';
                } catch (_) {}
              }
            }
            if (!webhookUrl) continue;

            const headers = { 'Content-Type': 'application/json' };
            if (webhookKey) headers['X-API-KEY'] = webhookKey;

            const whRes = await fetch(webhookUrl, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                from: phone,
                message: text.trim(),
                name: msg.pushName || '',
                message_id: msg.key?.id || '',
                media_base64: mediaBase64 || undefined,
                media_mime: mediaMime || undefined,
                media_name: mediaName || undefined,
              }),
            });
            console.log(`[Incoming Webhook] from=${phone} status=${whRes.status} hasMedia=${!!mediaMsg} b64=${mediaBase64.length} -> ${webhookUrl}`);
          } catch (err) {
            console.error('[Incoming Webhook Error]:', err.message);
          }
        }
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          sessions[sessionId].qr = qr;
          sessions[sessionId].status = 'SCAN_QR';
          sessions[sessionId].updatedAt = new Date().toISOString();
          try {
            sessions[sessionId].qrDataUrl = await qrcode.toDataURL(qr);
          } catch (e) {
            console.error('Error generating QR DataURL:', e);
          }
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const isExplicitLogout = statusCode === DisconnectReason.loggedOut;

          console.log(`[Session ${sessionId}] Connection closed. StatusCode: ${statusCode}. Explicit Logout: ${isExplicitLogout}`);

          sessions[sessionId].status = isExplicitLogout ? 'DISCONNECTED' : 'CONNECTING';
          sessions[sessionId].socket = null;
          sessions[sessionId].updatedAt = new Date().toISOString();

          if (statusCode === DisconnectReason.restartRequired) {
            console.log(`[Session ${sessionId}] Restart required (515). Reconnecting immediately...`);
            startSession(sessionId).catch(console.error);
          } else if (!isExplicitLogout) {
            const delayMs = (statusCode === DisconnectReason.connectionReplaced) ? 5000 : 3000;
            console.log(`[Session ${sessionId}] Scheduling reconnect in ${delayMs}ms...`);

            if (reconnectTimers[sessionId]) clearTimeout(reconnectTimers[sessionId]);
            reconnectTimers[sessionId] = setTimeout(() => {
              delete reconnectTimers[sessionId];
              startSession(sessionId).catch(console.error);
            }, delayMs);
          } else {
            console.log(`[Session ${sessionId}] WhatsApp reported logged out. Device unlinked.`);
            sessions[sessionId].user = null;
            sessions[sessionId].qr = null;
            sessions[sessionId].qrDataUrl = null;
            sessions[sessionId].status = 'DISCONNECTED';
            deleteSessionFromCloud(sessionId);
            try {
              fs.rmSync(sessionPath, { recursive: true, force: true });
            } catch (_) {}
          }
        } else if (connection === 'open') {
          console.log(`[Session ${sessionId}] ✅ Connected successfully to WhatsApp!`);
          const user = sock.user || state.creds.me;
          sessions[sessionId].status = 'CONNECTED';
          sessions[sessionId].qr = null;
          sessions[sessionId].qrDataUrl = null;
          sessions[sessionId].user = {
            id: user?.id,
            name: user?.name || user?.notify || 'WhatsApp User',
            phone: user?.id ? user.id.split(':')[0] : ''
          };
          sessions[sessionId].updatedAt = new Date().toISOString();
          scheduleCloudBackup(sessionId);
        }
      });

      return sessions[sessionId];
    } finally {
      delete startingSessions[sessionId];
    }
  })();

  return startingSessions[sessionId];
}

function formatJid(phone) {
  let cleaned = phone.toString().replace(/[^0-9]/g, '');
  if (!cleaned.endsWith('@s.whatsapp.net')) {
    cleaned = `${cleaned}@s.whatsapp.net`;
  }
  return cleaned;
}

async function resolveRecipientJid(sock, phone) {
  const cleaned = phone.toString().replace(/[^0-9]/g, '');
  try {
    const res = await sock.onWhatsApp(cleaned);
    if (Array.isArray(res) && res[0]?.exists && res[0]?.jid) {
      return res[0].jid;
    }
  } catch (_) {}
  return formatJid(cleaned);
}

// ======================== API ROUTES ========================
const router = express.Router();

router.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    activeSessions: Object.keys(sessions).length,
    sessions: Object.keys(sessions).map(k => ({
      sessionId: k,
      status: sessions[k]?.status,
      phone: sessions[k]?.user?.phone || null
    }))
  });
});

router.post('/session/start', async (req, res) => {
  try {
    const sessionId = req.body.sessionId || 'default';
    await startSession(sessionId);
    await delay(1200);

    const session = sessions[sessionId];
    if (session && (req.body.webhookUrl || req.body.webhookApiKey)) {
      session.webhookUrl = req.body.webhookUrl || session.webhookUrl || '';
      session.webhookApiKey = req.body.webhookApiKey || session.webhookApiKey || '';
      const whFile = path.join(SESSIONS_DIR, sessionId, 'webhook_config.json');
      try {
        fs.mkdirSync(path.dirname(whFile), { recursive: true });
        fs.writeFileSync(whFile, JSON.stringify({
          webhookUrl: session.webhookUrl,
          webhookApiKey: session.webhookApiKey,
        }));
      } catch (_) {}
    }
    res.json({
      success: true,
      sessionId,
      status: session?.status || 'UNKNOWN',
      qr: session?.qr || null,
      qrDataUrl: session?.qrDataUrl || null,
      user: session?.user || null
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/session/status/:sessionId', async (req, res) => {
  const { sessionId } = req.params;
  let session = sessions[sessionId];

  if (!session) {
    const sessionPath = path.join(SESSIONS_DIR, sessionId);
    if (fs.existsSync(sessionPath) || HOSTINGER_API_URL) {
      await startSession(sessionId);
      session = sessions[sessionId];
    } else {
      return res.json({
        success: true,
        sessionId,
        status: 'NOT_FOUND',
        user: null
      });
    }
  }

  if (session && (req.query.webhookUrl || req.query.webhookApiKey)) {
    session.webhookUrl = req.query.webhookUrl || session.webhookUrl || '';
    session.webhookApiKey = req.query.webhookApiKey || session.webhookApiKey || '';
    const whFile = path.join(SESSIONS_DIR, sessionId, 'webhook_config.json');
    try {
      fs.mkdirSync(path.dirname(whFile), { recursive: true });
      fs.writeFileSync(whFile, JSON.stringify({
        webhookUrl: session.webhookUrl,
        webhookApiKey: session.webhookApiKey,
      }));
    } catch (_) {}
  }

  res.json({
    success: true,
    sessionId,
    status: session?.status || 'UNKNOWN',
    qr: session?.qr || null,
    qrDataUrl: session?.qrDataUrl || null,
    user: session?.user || null,
    updatedAt: session?.updatedAt || new Date().toISOString()
  });
});

router.get('/session/qr/:sessionId', async (req, res) => {
  const { sessionId } = req.params;
  const session = sessions[sessionId];

  if (!session || !session.qr) {
    return res.status(404).send('QR code not available or session already connected');
  }

  try {
    const buffer = await qrcode.toBuffer(session.qr, { type: 'png', width: 300 });
    res.setHeader('Content-Type', 'image/png');
    res.send(buffer);
  } catch (err) {
    res.status(500).send('Error rendering QR image');
  }
});

router.post('/message/send-text', async (req, res) => {
  try {
    const { sessionId = 'default', to, text } = req.body;

    if (!to || !text) {
      return res.status(400).json({ success: false, error: 'Recipient phone ("to") and "text" are required.' });
    }

    let session = sessions[sessionId];
    if (!isSocketReady(session)) {
      await startSession(sessionId);
      session = sessions[sessionId];
    }

    let waitCount = 0;
    while (!isSocketReady(session) && waitCount < 20) {
      await delay(500);
      waitCount++;
      session = sessions[sessionId];
    }

    if (!isSocketReady(session)) {
      return res.status(400).json({
        success: false,
        error: session?.status === 'SCAN_QR'
          ? 'WhatsApp session expired or logged out. Please scan QR code in dashboard to re-link your device.'
          : `WhatsApp connection is currently ${session?.status || 'DISCONNECTED'}. Please ensure WhatsApp is linked and try again.`
      });
    }

    const recipientJid = await resolveRecipientJid(session.socket, to);
    const result = await session.socket.sendMessage(recipientJid, { text });

    res.json({
      success: true,
      messageId: result?.key?.id,
      timestamp: result?.messageTimestamp,
      recipient: to
    });
  } catch (error) {
    console.error('Send error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/message/send-media', async (req, res) => {
  try {
    const { sessionId = 'default', to, mediaUrl, caption = '', fileName = 'document.pdf', mediaType = 'image' } = req.body;

    if (!to || !mediaUrl) {
      return res.status(400).json({ success: false, error: '"to" and "mediaUrl" are required.' });
    }

    let session = sessions[sessionId];
    if (!isSocketReady(session)) {
      await startSession(sessionId);
      session = sessions[sessionId];
    }

    let waitCount = 0;
    while (!isSocketReady(session) && waitCount < 20) {
      await delay(500);
      waitCount++;
      session = sessions[sessionId];
    }

    if (!isSocketReady(session)) {
      return res.status(400).json({
        success: false,
        error: session?.status === 'SCAN_QR'
          ? 'WhatsApp session expired or logged out. Please scan QR code in dashboard to re-link your device.'
          : `WhatsApp connection is currently ${session?.status || 'DISCONNECTED'}. Please ensure WhatsApp is linked and try again.`
      });
    }

    const recipientJid = await resolveRecipientJid(session.socket, to);
    const isPdf = mediaUrl.toLowerCase().split('?')[0].endsWith('.pdf');
    let messagePayload = {};

    if (mediaType === 'document' || mediaType === 'pdf' || isPdf) {
      messagePayload = { document: { url: mediaUrl }, mimetype: 'application/pdf', fileName, caption };
    } else if (mediaType === 'image') {
      messagePayload = { image: { url: mediaUrl }, caption };
    } else if (mediaType === 'video') {
      messagePayload = { video: { url: mediaUrl }, caption };
    } else {
      messagePayload = { document: { url: mediaUrl }, fileName, caption };
    }

    const result = await session.socket.sendMessage(recipientJid, messagePayload);

    res.json({
      success: true,
      messageId: result?.key?.id,
      recipient: to
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/session/logout', async (req, res) => {
  try {
    const { sessionId = 'default' } = req.body;
    const session = sessions[sessionId];

    if (reconnectTimers[sessionId]) {
      clearTimeout(reconnectTimers[sessionId]);
      delete reconnectTimers[sessionId];
    }

    if (session && session.socket) {
      try {
        await session.socket.logout();
      } catch (_) {}
      try {
        session.socket.end(undefined);
      } catch (_) {}
    }

    delete sessions[sessionId];

    const sessionPath = path.join(SESSIONS_DIR, sessionId);
    if (fs.existsSync(sessionPath)) {
      try {
        fs.rmSync(sessionPath, { recursive: true, force: true });
      } catch (_) {}
    }

    await deleteSessionFromCloud(sessionId);

    res.json({ success: true, message: `Session ${sessionId} logged out and cleaned up.` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.use('/', router);
app.use('/gateway', router);

async function restoreSavedSessions() {
  try {
    const folders = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
    for (const item of folders) {
      if (item.isDirectory()) {
        console.log(`[Auto-restore] Resuming session: ${item.name}`);
        startSession(item.name).catch(console.error);
      }
    }
  } catch (err) {
    console.error('Failed to restore sessions:', err);
  }
}

function setupSelfPing() {
  const pingUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || null;
  if (!pingUrl) return;

  const target = `${pingUrl.replace(/\/+$/, '')}/health`;
  console.log(`[Keep-Alive] Self-ping active for ${target} every 8 minutes`);

  setInterval(() => {
    try {
      const client = target.startsWith('https') ? https : http;
      client.get(target, (res) => {
        res.resume();
      }).on('error', (e) => {
        console.warn(`[Keep-Alive] Ping error: ${e.message}`);
      });
    } catch (_) {}
  }, 8 * 60 * 1000);
}

app.listen(PORT, () => {
  console.log(`===============================================`);
  console.log(`🚀 WhatsApp Baileys Gateway running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`Cloud Persistence: ${HOSTINGER_API_URL}`);
  console.log(`===============================================`);
  restoreSavedSessions();
  setupSelfPing();
});
