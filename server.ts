import express from 'express';
import cors from 'cors';
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import { rmSync, existsSync } from 'fs';
import { join } from 'path';

const app = express();
app.use(cors());
app.use(express.json());

type SessionSocket = ReturnType<typeof makeWASocket>;

const sessions = new Map<string, SessionSocket>();
const qrCodes = new Map<string, string>();

function authPath(sessionId: string) {
  return join(process.cwd(), 'auth', sessionId);
}

function cleanupSession(sessionId: string, reason = 'manual') {
  sessions.delete(sessionId);
  const path = authPath(sessionId);
  if (existsSync(path)) {
    rmSync(path, { recursive: true, force: true });
    console.log(`[CLEANUP] Sessão "${sessionId}" apagada (${reason}).`);
  }
}

async function initSession(sessionId: string) {
  console.log(`[INIT] Iniciando sessão "${sessionId}"...`);
  const { state, saveCreds } = await useMultiFileAuthState(authPath(sessionId));

  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrCodes.set(sessionId, qr);
      console.log(`[QR] QR gerado para sessão "${sessionId}".`);
    }

    if (connection === 'open') {
      sessions.set(sessionId, sock);
      qrCodes.delete(sessionId);
      console.log(`[OPEN] Sessão "${sessionId}" conectada. User: ${sock.user?.id}`);
    }

    if (connection === 'close') {
      const code = (lastDisconnect?.error as Boom)?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log(`[CLOSE] Sessão "${sessionId}" fechou. Código: ${code}`);

      sessions.delete(sessionId);

      if (code === DisconnectReason.loggedOut) {
        cleanupSession(sessionId, 'loggedOut');
      }

      if (shouldReconnect) {
        setTimeout(() => initSession(sessionId), 3000);
      }
    }
  });

  return sock;
}

// Conectar sessão
app.post('/connect', async (req, res) => {
  const { sessionId = 'default' } = req.body;

  if (sessions.has(sessionId)) {
    const sock = sessions.get(sessionId)!;
    return res.json({
      connected: true,
      phoneNumber: sock.user?.id?.split(':')[0]
    });
  }

  try {
    await initSession(sessionId);

    setTimeout(() => {
      const qr = qrCodes.get(sessionId);
      const sock = sessions.get(sessionId);

      if (qr) return res.json({ qr });
      if (sock) {
        return res.json({
          connected: true,
          phoneNumber: sock.user?.id?.split(':')[0]
        });
      }
      return res.status(408).json({ error: 'Timeout aguardando QR/conexão' });
    }, 3000);
  } catch (error) {
    console.error('[CONNECT] Error:', error);
    res.status(500).json({ error: String(error) });
  }
});

// Status
app.post('/status', (req, res) => {
  const { sessionId = 'default' } = req.body;
  const sock = sessions.get(sessionId);
  res.json({
    connected: !!sock,
    phoneNumber: sock?.user?.id?.split(':')[0] || null
  });
});

// Enviar mensagem
app.post('/send', async (req, res) => {
  const { sessionId = 'default', to, message } = req.body;
  const sock = sessions.get(sessionId);

  if (!sock) return res.status(400).json({ error: 'Not connected' });

  try {
    await sock.sendMessage(`${to}@s.whatsapp.net`, { text: message });
    res.json({ success: true });
  } catch (error) {
    console.error('[SEND] Error:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// Desconectar
app.post('/disconnect', async (req, res) => {
  const { sessionId = 'default' } = req.body;
  const sock = sessions.get(sessionId);

  if (sock) {
    await sock.logout();
    sessions.delete(sessionId);
  }

  cleanupSession(sessionId, 'manualDisconnect');
  res.json({ success: true });
});

// Resetar sessão (força QR novo)
app.post('/reset', async (req, res) => {
  const { sessionId = 'default' } = req.body;
  cleanupSession(sessionId, 'manualReset');

  try {
    await initSession(sessionId);
    setTimeout(() => {
      const qr = qrCodes.get(sessionId);
      const sock = sessions.get(sessionId);

      if (qr) return res.json({ qr });
      if (sock) {
        return res.json({
          connected: true,
          phoneNumber: sock.user?.id?.split(':')[0]
        });
      }
      return res.status(408).json({ error: 'Timeout no reset' });
    }, 3000);
  } catch (err) {
    console.error('[RESET] Error:', err);
    res.status(500).json({ error: 'Failed to reset' });
  }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Baileys server running on port ${PORT}`);
});
