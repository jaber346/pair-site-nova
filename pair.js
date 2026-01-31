import express from 'express';
import fs from 'fs-extra';
import path from 'path';
import pino from 'pino';
import pn from 'awesome-phonenumber';
import {
  makeWASocket,
  useMultiFileAuthState,
  delay,
  makeCacheableSignalKeyStore,
  Browsers,
  jidNormalizedUser,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import { upload as megaUpload } from './mega.js';

const router = express.Router();

const MESSAGE = `
╭───────❖ NOVA-XMD ❖────────⬣
│ ✅ SESSION_ID générée avec succès !
│
│ 🚀 Déployez votre bot gratuitement sur Katabump :
│ 🔗 https://dashboard.katabump.com/auth/login#efded4
│
│ 💬 Channel WhatsApp:
│ ⛓️‍💥 https://whatsapp.com/channel/0029VbBrAUYAojYjf3Ndw70d
╰──────────────────────────⬣
`;

async function removeDir(dirPath) {
  try {
    if (await fs.pathExists(dirPath)) await fs.remove(dirPath);
  } catch {}
}

function randomMegaId(len = 6, numLen = 4) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  const number = Math.floor(Math.random() * Math.pow(10, numLen));
  return `${out}${number}`;
}

function parseMegaLink(url) {
  if (!url) return null;
  let m = String(url).match(/mega\.nz\/file\/([^#/?]+)#([^\s]+)/i);
  if (m) return { id: m[1], key: m[2] };
  m = String(url).match(/mega\.nz\/#!([^!/?]+)!([^\s]+)/i);
  if (m) return { id: m[1], key: m[2] };
  return null;
}

router.get('/', async (req, res) => {
  let num = req.query.number;

  if (!num) {
    return res.status(400).send({
      error: 'Missing number query param. Example: /?number=226XXXXXXXX'
    });
  }

  // ✅ IMPORTANT: dossier auth UNIQUE par requête (évite suppression/conflit)
  const authDir = path.join(process.cwd(), 'auth_tmp', `${Date.now()}_${Math.random().toString(16).slice(2)}`);
  await fs.mkdirp(authDir);

  // Normalize number: keep only digits
  num = String(num).replace(/[^0-9]/g, '');
  const phone = pn('+' + num);

  if (!phone.isValid()) {
    await removeDir(authDir);
    return res.status(400).send({
      error: 'Invalid phone number. Use full international format, e.g. 226XXXXXXXX'
    });
  }

  // e164 digits without +
  num = phone.getNumber('e164').replace('+', '');

  let pairingCodeSent = false;
  let finished = false;

  const finish = async (sock) => {
    if (finished) return;
    finished = true;
    try { await delay(400); } catch {}
    try { sock?.end?.(); } catch {}
    await removeDir(authDir);
  };

  try {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' }))
      },
      printQRInTerminal: false,
      logger: pino({ level: 'fatal' }),
      browser: Browsers.windows('Chrome'),
      markOnlineOnConnect: false,

      // ✅ Render-friendly (évite “Connexion… puis erreur”)
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      keepAliveIntervalMs: 20_000
    });

    sock.ev.on('creds.update', saveCreds);

    // Sécurité: si ça reste bloqué trop longtemps, on nettoie
    const hardTimeout = setTimeout(() => finish(sock), 120_000);

    sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
      if (connection === 'open') {
        try {
          // ✅ attendre plus longtemps pour être sûr que creds sont écrits
          await delay(1500);

          const credsFile = path.join(authDir, 'creds.json');
          if (!(await fs.pathExists(credsFile))) {
            // si pas de creds, on n’éteint pas tout de suite
            await delay(1500);
          }

          if (!(await fs.pathExists(credsFile))) {
            clearTimeout(hardTimeout);
            return await finish(sock);
          }

          try {
            const id = randomMegaId();
            // ✅ passe le JSON en Buffer (plus fiable que stream sur certains hosts)
            const credsText = await fs.readFile(credsFile, 'utf-8');
            const megaLink = await megaUpload(Buffer.from(credsText), `${id}.json`);

            const parsed = parseMegaLink(megaLink);
            if (!parsed) throw new Error('MEGA link format not recognized');

            const sessionId = `nova~${parsed.id}#${parsed.key}`;

            const userJid = jidNormalizedUser(num + '@s.whatsapp.net');
            const m1 = await sock.sendMessage(userJid, { text: sessionId });
            await sock.sendMessage(userJid, { text: MESSAGE, quoted: m1 });
          } catch (err) {
            try {
              const userJid = jidNormalizedUser(num + '@s.whatsapp.net');
              await sock.sendMessage(userJid, {
                text:
                  '❌ Impossible d’uploader la session sur MEGA.\n' +
                  '➡️ Vérifie MEGA_EMAIL et MEGA_PASSWORD.\n' +
                  'Détails: ' + String(err?.message || err)
              });
            } catch {}
          } finally {
            clearTimeout(hardTimeout);
            await finish(sock);
          }
        } catch {
          clearTimeout(hardTimeout);
          await finish(sock);
        }
      }

      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        // 401 logged out
        if (code === 401) {
          clearTimeout(hardTimeout);
          return await finish(sock);
        }

        // Si le code n’a jamais été envoyé, on renvoie une erreur claire
        if (!pairingCodeSent && !res.headersSent) {
          res.status(503).send({
            error: 'Connection closed before pairing finished (try again).',
            statusCode: code || 'unknown'
          });
        }

        clearTimeout(hardTimeout);
        await finish(sock);
      }
    });

    // Pairing code
    if (!sock.authState.creds.registered) {
      await delay(1200);

      let code = await sock.requestPairingCode(num);
      code = code?.match(/.{1,4}/g)?.join('-') || code;

      pairingCodeSent = true;
      if (!res.headersSent) res.send({ code });
    } else {
      // déjà enregistré -> on renvoie un message
      if (!res.headersSent) res.send({ ok: true, message: 'Already registered' });
    }
  } catch (err) {
    await removeDir(authDir);
    if (!res.headersSent) {
      res.status(503).send({
        error: 'Service Unavailable',
        details: String(err?.message || err)
      });
    }
  }
});

// Ne pas faire crash le serveur
process.on('uncaughtException', (err) => {
  const e = String(err);
  const ignore = [
    'conflict',
    'not-authorized',
    'Socket connection timeout',
    'rate-overlimit',
    'Connection Closed',
    'Timed Out',
    'Value not found',
    'Stream Errored',
    'statusCode: 515',
    'statusCode: 503'
  ];
  if (!ignore.some((x) => e.includes(x))) {
    console.log('Caught exception:', err);
  }
});

export default router;