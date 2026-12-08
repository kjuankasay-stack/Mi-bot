const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const express = require('express');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const ffmpeg = require('fluent-ffmpeg');
const { Sticker, StickerTypes } = require('wa-sticker-formatter');

const execAsync = promisify(exec);
const PHONE_NUMBER = '51929792392';
const TEMP_DIR = path.join(__dirname, 'temp');

if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

const app = express();
const PORT = process.env.PORT || 3000;
app.get('/', (_req, res) => res.send('Bot activo'));
app.listen(PORT, () => console.log('Servidor HTTP en puerto ' + PORT));

let pairingInterval = null;
let isRequestingCode = false;

function isUrl(str = '') {
  return /^https?:\/\//i.test(str.trim());
}

function cleanFile(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch (_) {}
  }
}

function extractAudioFromVideo(inputPath, outputAudioPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .noVideo()
      .audioCodec('libopus')
      .format('ogg')
      .save(outputAudioPath)
      .on('end', () => resolve(outputAudioPath))
      .on('error', reject);
  });
}

async function downloadWithYtDlp(queryOrUrl, mode = 'video') {
  const id = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const target = isUrl(queryOrUrl) ? queryOrUrl.trim() : `ytsearch5:${queryOrUrl.trim()}`;
  const searchArg = isUrl(queryOrUrl) ? '' : '--playlist-items 1-5';

  if (mode === 'audio') {
    const outTemplate = path.join(TEMP_DIR, `${id}.%(ext)s`);
    const cmd = `yt-dlp -x --audio-format mp3 ${searchArg} -o "${outTemplate}" "${target}"`;
    await execAsync(cmd);
    const files = fs.readdirSync(TEMP_DIR).filter((f) => f.startsWith(id) && f.endsWith('.mp3'));
    if (!files.length) throw new Error('No se pudo generar el audio.');
    return path.join(TEMP_DIR, files[Math.floor(Math.random() * files.length)]);
  } else {
    const outTemplate = path.join(TEMP_DIR, `${id}.%(ext)s`);
    const cmd = `yt-dlp -f "mp4[height<=720]/best[ext=mp4]/best" ${searchArg} -o "${outTemplate}" "${target}"`;
    await execAsync(cmd);
    const files = fs
      .readdirSync(TEMP_DIR)
      .filter((f) => f.startsWith(id) && /\.(mp4|mkv|webm)$/i.test(f));
    if (!files.length) throw new Error('No se pudo descargar el video.');
    return path.join(TEMP_DIR, files[Math.floor(Math.random() * files.length)]);
  }
}

async function askPairingCode(sock) {
  if (isRequestingCode || sock.authState.creds.registered) return;
  isRequestingCode = true;
  try {
    const code = await sock.requestPairingCode(PHONE_NUMBER);
    console.log('====================================');
    console.log('CODIGO DE VINCULACION: ' + code);
    console.log('====================================');
  } catch (e) {
    console.log('Esperando conexion estable para codigo:', e.message);
  } finally {
    isRequestingCode = false;
  }
}

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  const sock = makeWASocket({
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: ['Bot', 'Chrome', '1.0'],
  });

  sock.ev.on('creds.update', saveCreds);

  if (!sock.authState.creds.registered && !pairingInterval) {
    setTimeout(() => askPairingCode(sock), 4000);
    // Reintenta cada 3 minutos (180000 ms) si aún no está registrado
    pairingInterval = setInterval(() => {
      if (!sock.authState.creds.registered) {
        askPairingCode(sock);
      } else {
        clearInterval(pairingInterval);
        pairingInterval = null;
      }
    }, 180000);
  }

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !sock.authState.creds.registered) {
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log('Conexion cerrada, reconectando:', shouldReconnect);
      if (shouldReconnect) {
        setTimeout(() => start(), 3000);
      }
    } else if (connection === 'open') {
      if (pairingInterval) {
        clearInterval(pairingInterval);
        pairingInterval = null;
      }
      console.log('CONECTADO');
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    const m = messages[0];
    if (!m.message || m.key.fromMe) return;

    const jid = m.key.remoteJid;
    const text = (
      m.message.conversation ||
      m.message.extendedTextMessage?.text ||
      m.message.videoMessage?.caption ||
      m.message.imageMessage?.caption ||
      ''
    ).trim();

    if (!text.startsWith('$')) return;

    const spaceIndex = text.indexOf(' ');
    const rawCmd = (spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex)).toLowerCase();
    const query = spaceIndex === -1 ? '' : text.slice(spaceIndex + 1).trim();

    try {
      switch (rawCmd) {
        case 'menu': {
          await sock.sendMessage(jid, {
            text: [
              'Activado pa complacerte de muchas formas ozi ozi🗣️🔥',
              '',
              '*Comandos:*',
              '• *$menu*',
              '• *$stickerzzz* / *$szzz* (responde o envía video)',
              '• *$ytV* <url o búsqueda>',
              '• *$ttV* <url o búsqueda>',
              '• *$play* <nombre de canción>',
            ].join('\n'),
          });
          break;
        }

        case 'stickerzzz':
        case 'szzz': {
          const quoted = m.message.extendedTextMessage?.contextInfo?.quotedMessage;
          const videoMsg = m.message.videoMessage || quoted?.videoMessage;

          if (!videoMsg) {
            await sock.sendMessage(jid, {
              text: 'Envía o responde a un video con *$stickerzzz* o *$szzz*.',
            });
            break;
          }

          const videoBuffer = await downloadMediaMessage(
            quoted ? { key: m.key, message: quoted } : m,
            'buffer',
            {},
            { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
          );

          const baseId = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
          const videoPath = path.join(TEMP_DIR, `${baseId}.mp4`);
          const audioPath = path.join(TEMP_DIR, `${baseId}.ogg`);

          fs.writeFileSync(videoPath, videoBuffer);

          const stickerBuffer = await new Sticker(videoPath, {
            type: StickerTypes.FULL,
            quality: 60,
          }).toBuffer();

          await extractAudioFromVideo(videoPath, audioPath);

          await sock.sendMessage(jid, { sticker: stickerBuffer });
          await sock.sendMessage(jid, {
            audio: fs.readFileSync(audioPath),
            mimetype: 'audio/ogg; codecs=opus',
            ptt: false,
          });

          cleanFile(videoPath);
          cleanFile(audioPath);
          break;
        }

        case 'ytv': {
          if (!query) {
            await sock.sendMessage(jid, { text: 'Usa *$ytV* <url o búsqueda>.' });
            break;
          }

          const filePath = await downloadWithYtDlp(query, 'video');
          await sock.sendMessage(jid, {
            video: fs.readFileSync(filePath),
            mimetype: 'video/mp4',
          });

          cleanFile(filePath);
          break;
        }

        case 'ttv': {
          if (!query) {
            await sock.sendMessage(jid, { text: 'Usa *$ttV* <url o búsqueda>.' });
            break;
          }

          const filePath = await downloadWithYtDlp(
            isUrl(query) ? query : `tiktok ${query}`,
            'video'
          );
          await sock.sendMessage(jid, {
            video: fs.readFileSync(filePath),
            mimetype: 'video/mp4',
          });

          cleanFile(filePath);
          break;
        }

        case 'play': {
          if (!query) {
            await sock.sendMessage(jid, { text: 'Usa *$play* <nombre de canción>.' });
            break;
          }

          const audioFilePath = await downloadWithYtDlp(query, 'audio');
          await sock.sendMessage(jid, {
            audio: fs.readFileSync(audioFilePath),
            mimetype: 'audio/mpeg',
            ptt: false,
          });

          cleanFile(audioFilePath);
          break;
        }

        default:
          break;
      }
    } catch (err) {
      console.error('Error en comando:', rawCmd, err);
      await sock.sendMessage(jid, {
        text: `Error en *$${rawCmd}*: ${err.message}`,
      });
    }
  });
}

start();
