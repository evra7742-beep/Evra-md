
import 'dotenv/config';

import express from 'express';
import makeWASocket, {
  DisconnectReason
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

let sock;
let qrImage = null;
let connectionStatus = 'Starting';
let pairingInProgress = false;
let reconnectTimer = null;

// Protect pairing and QR endpoints.
function checkKey(req, res, next) {
  const key = req.headers['x-pair-key'];

  if (!PAIR_KEY || key !== PAIR_KEY) {
    return res.status(401).json({
      error: 'Invalid or missing pairing key.'
    });
  }

  next();
}

// EVRA-MD homepage.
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
        <input
          id="key"
          type="password"
          placeholder="Enter pairing key"
        >

        <h3>QR Code Connection</h3>

        <button onclick="loadQR()">
          Show QR Code
        </button>

        <div id="qr">QR code will appear here.</div>

        <hr>

        <h3>Pairing Code Connection</h3>

        <input
          id="phone"
          placeholder="Phone number with country code"
        >

        <button onclick="getPairCode()">
          Get Pairing Code
        </button>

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
            'x-pair-key':
              document.getElementById('key').value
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

            if (!response.ok) {
              throw new Error(data.error);
            }

            box.innerHTML = data.qr
              ? '<img src="' + data.qr + '" alt="WhatsApp QR">'
              : data.message;

          } catch (error) {
            box.innerText = error.message;
          }
        }

        async function getPairCode() {
          const phone =
            document.getElementById('phone').value;

          const output =
            document.getElementById('pairCode');

          output.innerText = 'Requesting code...';

          try {
            const response = await fetch('/api/pair', {
              method: 'POST',
              headers: headers(),
              body: JSON.stringify({ phone })
            });

            const data = await response.json();

            if (!response.ok) {
              throw new Error(data.error);
            }

            output.innerText =
              data.code || data.message;

          } catch (error) {
            output.innerText = error.message;
          }
        }

        async function checkStatus() {
          try {
            const response =
              await fetch('/api/status');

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

// Public connection status.
app.get('/api/status', (req, res) => {
  res.json({
    status: connectionStatus
  });
});

// Protected QR endpoint.
app.get('/api/qr', checkKey, (req, res) => {
  res.json({
    qr: qrImage,
    message: qrImage
      ? 'Scan the QR code with WhatsApp.'
      : 'Waiting for a new QR code. Try again shortly.'
  });
});

// Protected pairing-code endpoint.
app.post('/api/pair', checkKey, async (req, res) => {
  try {
    const phone = String(req.body.phone || '')
      .replace(/\D/g, '');

    if (!/^\d{8,15}$/.test(phone)) {
      return res.status(400).json({
        error: 'Enter a valid phone number with country code.'
      });
    }

    if (!sock || connectionStatus === 'Connected') {
      return res.status(400).json({
        error: 'Bot is already connected or still starting.'
      });
    }

    if (pairingInProgress) {
      return res.status(409).json({
        error: 'A pairing request is already in progress.'
      });
    }

    pairingInProgress = true;

    const code = await sock.requestPairingCode(phone);

    return res.json({ code });

  } catch (error) {
    console.error('Pairing error:', error.message);

    return res.status(500).json({
      error: 'Could not generate pairing code. Try again.'
    });

  } finally {
    pairingInProgress = false;
  }
});

// Start WhatsApp bot.
async function startBot() {
  try {
    connectionStatus = 'Starting';

    const { state, saveCreds } =
      await useSupabaseAuthState();

    sock = makeWASocket({
      auth: state,
      logger,
      browser: ['EVRA-MD', 'Chrome', '1.0.0']
    });

    sock.ev.on('creds.update', () => {
      saveCreds().catch(error => {
        console.error(
          'Could not save WhatsApp credentials:',
          error.message
        );
      });
    });

    sock.ev.on('connection.update', async (update) => {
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
      }

      if (connection === 'open') {
        connectionStatus = 'Connected';
        qrImage = null;

        console.log('EVRA-MD connected to WhatsApp!');
      }

      if (connection === 'close') {
        connectionStatus = 'Disconnected';
        qrImage = null;

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        if (statusCode === DisconnectReason.loggedOut) {
          console.log(
            'WhatsApp logged out. A new pairing is required.'
          );

          return;
        }

        if (!reconnectTimer) {
          console.log('Reconnecting in 5 seconds...');

          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;

            startBot().catch(error => {
              console.error(
                'Reconnection failed:',
                error.message
              );
            });
          }, 5000);
        }
      }
    });

    // Receive WhatsApp messages.
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const message of messages) {
        if (!message.message || message.key.fromMe) {
          continue;
        }

        const jid = message.key.remoteJid;

        if (!jid || jid === 'status@broadcast') {
          continue;
        }

        const text =
          message.message.conversation ||
          message.message.extendedTextMessage?.text ||
          '';

        if (text.trim().toLowerCase() === '!ping') {
          await sock.sendMessage(jid, {
            text: 'Pong! EVRA-MD is online.'
          });
        }
      }
    });

  } catch (error) {
    connectionStatus = 'Error';

    console.error('Bot startup failed:', error);

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;

        startBot().catch(console.error);
      }, 10000);
    }
  }
}

// Start HTTP server.
app.listen(PORT, () => {
  console.log(
    `EVRA-MD server running on port ${PORT}`
  );
});

// Start WhatsApp connection.
startBot().catch(console.error);
