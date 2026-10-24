const express = require('express');
const cors = require('cors');
const qrcode = require('qrcode');
const path = require('path');
const fs = require('fs');
const pino = require('pino');
require('dotenv').config();

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  delay
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.GATEWAY_SECRET || 'my_whatsapp_gateway_secret_2026';

app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// Base directory for sessions
const SESSIONS_DIR = path.join(__dirname, 'sessions');
if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// In-memory session registry
const sessions = {};

// Optional Auth Middleware (allows /health freely)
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
  return !!(session && session.socket && session.status === 'CONNECTED' && session.socket.ws && session.socket.ws.readyState === 1);
}

/**
 * Initialize or retrieve a WhatsApp session
 */
async function startSession(sessionId) {
  const sessionPath = path.join(SESSIONS_DIR, sessionId);
  if (!fs.existsSync(sessionPath)) {
    fs.mkdirSync(sessionPath, { recursive: true });
  }

  // If already connected with active OPEN socket, return existing session
  if (isSocketReady(sessions[sessionId])) {
    return sessions[sessionId];
  }

  // If there is an existing socket that is not open, end it cleanly
  if (sessions[sessionId]?.socket) {
    try {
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
    status: 'CONNECTING',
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
    browser: Browsers.ubuntu('Chrome'), // Standard browser header prevents 408 disconnects
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 90000,
    keepAliveIntervalMs: 15000, // Frequent ping keeps connection alive
    emitOwnEvents: false,
    generateHighQualityLinkPreview: false,
    syncFullHistory: false
  });

  sessions[sessionId].socket = sock;

  // Save auth credentials automatically
  sock.ev.on('creds.update', saveCreds);

  // Connection events
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // Set SCAN_QR whenever QR is provided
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
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      
      console.log(`[Session ${sessionId}] Connection closed. Code: ${statusCode}. Reconnecting: ${shouldReconnect}`);

      sessions[sessionId].status = shouldReconnect ? 'CONNECTING' : 'DISCONNECTED';
      sessions[sessionId].socket = null;
      sessions[sessionId].updatedAt = new Date().toISOString();

      if (shouldReconnect) {
        setTimeout(() => startSession(sessionId), 3000);
      } else {
        console.log(`[Session ${sessionId}] Logged out. Clearing session files.`);
        sessions[sessionId].user = null;
        sessions[sessionId].qr = null;
        sessions[sessionId].qrDataUrl = null;
        try {
          fs.rmSync(sessionPath, { recursive: true, force: true });
        } catch (err) {
          console.error('Failed to clean session folder:', err);
        }
      }
    } else if (connection === 'open') {
      console.log(`[Session ${sessionId}] Connected successfully!`);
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
    }
  });

  return sessions[sessionId];
}

// Format phone number to WhatsApp JID
function formatJid(phone) {
  let cleaned = phone.toString().replace(/[^0-9]/g, '');
  if (!cleaned.endsWith('@s.whatsapp.net')) {
    cleaned = `${cleaned}@s.whatsapp.net`;
  }
  return cleaned;
}

// ======================== API ROUTES ========================
const router = express.Router();

// Health check / Keep-Alive (Crucial for Hostinger cron jobs to prevent sleep)
router.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    activeSessions: Object.keys(sessions).length
  });
});

// Start a session or get QR
router.post('/session/start', async (req, res) => {
  try {
    const sessionId = req.body.sessionId || 'default';
    await startSession(sessionId);

    // Give a short delay to generate QR if new session
    await delay(1500);

    const session = sessions[sessionId];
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

// Get session status and live QR
router.get('/session/status/:sessionId', async (req, res) => {
  const { sessionId } = req.params;
  let session = sessions[sessionId];

  if (!session) {
    const sessionPath = path.join(SESSIONS_DIR, sessionId);
    if (fs.existsSync(sessionPath)) {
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

  res.json({
    success: true,
    sessionId,
    status: session.status,
    qr: session.qr,
    qrDataUrl: session.qrDataUrl,
    user: session.user,
    updatedAt: session.updatedAt
  });
});

// Get raw QR image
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

// Send Text Message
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

    // Wait up to 8 seconds if briefly reconnecting
    let waitCount = 0;
    while (!isSocketReady(session) && waitCount < 16) {
      await delay(500);
      waitCount++;
      session = sessions[sessionId];
    }

    if (!isSocketReady(session)) {
      return res.status(400).json({
        success: false,
        error: session?.status === 'SCAN_QR'
            ? 'WhatsApp session expired or logged out. Please scan QR code in the dashboard to re-link your device.'
            : `WhatsApp connection is currently ${session?.status || 'DISCONNECTED'}. Please ensure WhatsApp is linked and try again.`
      });
    }

    const recipientJid = formatJid(to);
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

// Send Media (Image, PDF, Document)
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
    while (!isSocketReady(session) && waitCount < 16) {
      await delay(500);
      waitCount++;
      session = sessions[sessionId];
    }

    if (!isSocketReady(session)) {
      return res.status(400).json({
        success: false,
        error: session?.status === 'SCAN_QR'
            ? 'WhatsApp session expired or logged out. Please scan QR code in the dashboard to re-link your device.'
            : `WhatsApp connection is currently ${session?.status || 'DISCONNECTED'}. Please ensure WhatsApp is linked and try again.`
      });
    }

    const recipientJid = formatJid(to);
    let messagePayload = {};

    if (mediaType === 'image') {
      messagePayload = { image: { url: mediaUrl }, caption };
    } else if (mediaType === 'document' || mediaType === 'pdf') {
      messagePayload = { document: { url: mediaUrl }, mimetype: 'application/pdf', fileName, caption };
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

// Logout and Disconnect
router.post('/session/logout', async (req, res) => {
  try {
    const { sessionId = 'default' } = req.body;
    const session = sessions[sessionId];

    if (session && session.socket) {
      await session.socket.logout().catch(() => {});
      session.socket.end();
    }

    delete sessions[sessionId];

    const sessionPath = path.join(SESSIONS_DIR, sessionId);
    if (fs.existsSync(sessionPath)) {
      fs.rmSync(sessionPath, { recursive: true, force: true });
    }

    res.json({ success: true, message: `Session ${sessionId} logged out and cleaned up.` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Mount router on both root and /gateway so it works in subfolder hosting seamlessly!
app.use('/', router);
app.use('/gateway', router);

// Automatically restore existing sessions on server boot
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

app.listen(PORT, () => {
  console.log(`===============================================`);
  console.log(`🚀 WhatsApp Baileys Gateway running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`===============================================`);
  restoreSavedSessions();
});
