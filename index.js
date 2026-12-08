
import 'dotenv/config';

import express from 'express';

import makeWASocket, {
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';

import pino from 'pino';
import QRCode from 'qrcode';

import {
  useSupabaseAuthState
} from './lib/supabaseAuth.js';

const app = express();

app.use(express.json());

const PORT = process.env.PORT || 3000;
const PAIR_KEY = process.env.PAIR_KEY;

const logger = pino({ level: 'silent' });

let sock = null;
let qrImage = null;
let connectionStatus = 'Starting';
let pairingInProgress = false;
let startInProgress = false;
let reconnectTimer = null;
let reconnectDelay = 5000;

const delay = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function checkKey(req, res, next) {
  const key = req.headers['x-pair-key'];

  if (!PAIR_KEY || key !== PAIR_KEY) {
    return res.status(401).json({
      error: 'Invalid or missing pairing key.'
    });
  }

  next();
}

function scheduleReconnect(ms = reconnectDelay) {
  if (reconnectTimer) return;

  console.log(`Reconnecting in ${ms / 1000} seconds...`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;

    startBot().catch(error => {
      console.error('Reconnection failed:', error.message);
    });
  }, ms);

  reconnectDelay = Math.min(reconnectDelay * 2, 60000);
}

async function getWhatsAppVersion() {
  try {
    const live = await fetchLatestWaWebVersion({
      signal: AbortSignal.timeout(8000)
    });

    if (live.isLatest && Array.isArray(live.version)) {
      console.log(
        `Using live WhatsApp Web version: ${live.version.join('.')}`
      );

      return live.version;
    }

    console.warn(
      'Live WhatsApp Web version lookup was unsuccessful.'
    );
  } catch (error) {
    console.warn(
      'Could not fetch live WhatsApp Web version:',
      error.message
    );
  }

  try {
    const fallback = await fetchLatestBaileysVersion({
      signal: AbortSignal.timeout(8000)
    });

    console.log(
      `Using Baileys fallback version: ${fallback.version.join('.')}`
    );

    return fallback.version;
  } catch (error) {
    console.warn(
      'Could not fetch fallback version:',
      error.message
    );

    return undefined;
  }
}

app.get('/', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>EVRA-MD</title>
      <style>
        body {
          font-family: Arial, sans-serif;
          background: #101820;
          color: white;
          text-align: center;
          padding: 25px;
        }
        input, button {
          box-sizing: border-box;
          padding: 12px;
          margin: 8px;
          border-radius: 7px;
          border: none;
          width: 90%;
          max-width: 320px;
        }
        button {
          background: #16a085;
          color: white;
          font-weight: bold;
          cursor: pointer;
        }
        img {
          width: 250px;
          max-width: 90%;
          background: white;
          padding: 10px;
          border-radius: 10px;
        }
        .panel {
          background: #1d2b36;
          padding: 20px;
          margin: 15px auto;
          max-width: 400px;
          border-radius: 12px;
        }
      </style>
    </head>
    <body>
      <h1>EVRA-MD</h1>
      <p>WhatsApp Connection Panel</p>

      <div class="panel">
        <input id="key" type="password" placeholder="Enter pairing key">

        <h3>QR Code Connection</h3>
        <button onclick="loadQR()">Show QR Code</button>
        <div id="qr">QR code will appear here.</div>

        <hr>

        <h3>Pairing Code Connection</h3>
        <input id="phone" placeholder="Phone number with country code">
        <button onclick="getPairCode()">Get Pairing Code</button>
        <h2 id="pairCode"></h2>
      </div>

      <div class="panel">
        <h3>Bot Status</h3>
        <p id="status">Checking...</p>
      </div>

      <script>
        function headers() {
          return {
            'Content-Type': 'application/json',
            'x-pair-key': document.getElementById('key').value
          };
        }

        async function loadQR() {
          const box = document.getElementById('qr');
          box.innerText = 'Loading QR code...';

          try {
            const response = await fetch('/api/qr', {
              headers: headers()
            });

            const data = await response.json();

            if (!response.ok) throw new Error(data.error);

            box.innerHTML = data.qr
              ? '<img src="' + data.qr + '" alt="WhatsApp QR">'
              : data.message;
          } catch (error) {
            box.innerText = error.message;
          }
        }

        async function getPairCode() {
          const phone = document.getElementById('phone').value;
          const output = document.getElementById('pairCode');

          output.innerText = 'Requesting code...';

          try {
            const response = await fetch('/api/pair', {
              method: 'POST',
              headers: headers(),
              body: JSON.stringify({ phone })
            });

            const data = await response.json();

            if (!response.ok) throw new Error(data.error);

            output.innerText = data.code || data.message;
          } catch (error) {
            output.innerText = error.message;
          }
        }

        async function checkStatus() {
          try {
            const response = await fetch('/api/status');
            const data = await response.json();

            document.getElementById('status').innerText =
              data.status;
          } catch {
            document.getElementById('status').innerText =
              'Unable to reach server';
          }
        }

        setInterval(checkStatus, 4000);
        checkStatus();
      </script>
    </body>
    </html>
  `);
});

app.get('/api/status', (req, res) => {
  res.json({ status: connectionStatus });
});

app.get('/api/qr', checkKey, (req, res) => {
  res.json({
    qr: qrImage,
    message: qrImage
      ? 'Scan the QR code with WhatsApp.'
      : 'Waiting for a new QR code. Try again shortly.'
  });
});

app.post('/api/pair', checkKey, async (req, res) => {
  try {
    const phone = String(req.body.phone || '')
      .replace(/\D/g, '');

    if (!/^\d{8,15}$/.test(phone)) {
      return res.status(400).json({
        error: 'Enter a valid phone number with country code.'
      });
    }

    if (connectionStatus === 'Connected') {
      return res.status(400).json({
        error: 'EVRA-MD is already connected to WhatsApp.'
      });
    }

    if (
      !sock ||
      !['Connecting', 'Scan the QR code'].includes(connectionStatus)
    ) {
      return res.status(503).json({
        error: 'WhatsApp is not ready. Wait for it to connect and try again.'
      });
    }

    if (pairingInProgress) {
      return res.status(409).json({
        error: 'A pairing request is already in progress.'
      });
    }

    pairingInProgress = true;

    const activeSocket = sock;

    await delay(2000);

    if (
      activeSocket !== sock ||
      !['Connecting', 'Scan the QR code'].includes(connectionStatus)
    ) {
      return res.status(503).json({
        error: 'WhatsApp connection closed. Wait and try again.'
      });
    }

    const code = await activeSocket.requestPairingCode(phone);

    console.log('WhatsApp pairing code generated.');

    return res.json({ code });
  } catch (error) {
    console.error('Pairing error:', error.message);

    return res.status(500).json({
      error: 'Could not generate pairing code. Check Render logs.'
    });
  } finally {
    pairingInProgress = false;
  }
});

async function startBot() {
  if (startInProgress) return;

  startInProgress = true;

  try {
    connectionStatus = 'Starting';

    console.log('Starting EVRA-MD WhatsApp connection...');

    const { state, saveCreds } =
      await useSupabaseAuthState();

    const version = await getWhatsAppVersion();

    const socketOptions = {
      auth: state,
      logger,
      browser: ['EVRA-MD', 'Chrome', '1.0.0'],
      autoConnect: false,
      reconnect: false
    };

    if (version) {
      socketOptions.version = version;
    }

    const newSocket = makeWASocket(socketOptions);

    sock = newSocket;

    newSocket.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (error) {
        console.error(
          'Could not save WhatsApp credentials:',
          error.message
        );
      }
    });

    newSocket.ev.on('connection.update', async update => {
      if (newSocket !== sock) return;

      const {
        connection,
        lastDisconnect,
        qr
      } = update;

      if (qr) {
        try {
          qrImage = await QRCode.toDataURL(qr);
          connectionStatus = 'Scan the QR code';

          console.log('New WhatsApp QR code generated.');
        } catch (error) {
          console.error('QR error:', error.message);
        }
      }

      if (connection === 'connecting') {
        connectionStatus = 'Connecting';
        console.log('Connecting to WhatsApp...');
      }

      if (connection === 'open') {
        connectionStatus = 'Connected';
        qrImage = null;
        reconnectDelay = 5000;

        console.log('EVRA-MD connected to WhatsApp!');
      }

      if (connection === 'close') {
        const disconnectError = lastDisconnect?.error;

        const statusCode =
          disconnectError?.output?.statusCode ??
          disconnectError?.statusCode;

        const errorMessage =
          disconnectError?.message ||
          'Unknown disconnection reason';

        connectionStatus = 'Disconnected';
        qrImage = null;
        sock = null;

        console.error('WhatsApp connection closed.');
        console.error('Disconnect status code:', statusCode);
        console.error('Disconnect reason:', errorMessage);

        if (statusCode === DisconnectReason.loggedOut) {
          connectionStatus = 'Logged out';

          console.log(
            'WhatsApp logged out. A new pairing will be required.'
          );

          return;
        }

        scheduleReconnect();
      }
    });

    newSocket.ev.on(
      'messages.upsert',
      async ({ messages, type }) => {
        if (newSocket !== sock) return;
        if (type !== 'notify') return;

        for (const message of messages) {
          if (!message.message || message.key.fromMe) {
            continue;
          }

          const jid = message.key.remoteJid;

          if (!jid || jid === 'status@broadcast') {
            continue;
          }

          const messageText =
            message.message.conversation ||
            message.message.extendedTextMessage?.text ||
            '';

          if (messageText.trim().toLowerCase() === '!ping') {
            try {
              await newSocket.sendMessage(jid, {
                text: 'Pong! EVRA-MD is online.'
              });
            } catch (error) {
              console.error(
                'Message reply error:',
                error.message
              );
            }
          }
        }
      }
    );

    // Start the connection after all event listeners are ready.
    await newSocket.connect();

  } catch (error) {
    connectionStatus = 'Error';
    sock = null;

    console.error('Bot startup failed:', error);

    scheduleReconnect(10000);
  } finally {
    startInProgress = false;
  }
}

app.listen(PORT, () => {
  console.log(`EVRA-MD server running on port ${PORT}`);
});

startBot().catch(error => {
  console.error('Initial startup error:', error);
});
