/**
 * EasyEDA WebSocket Bridge Server
 *
 * Acts as a bridge between AI coding tools and the EasyEDA Pro client.
 * Supports two launch modes:
 *
 *   1. Standalone:  `node scripts/bridge-server.mjs`
 *      Starts HTTP + WebSocket server on 127.0.0.1:49620-49629.
 *
 *   2. Native Messaging Host (NMH): started by the EasyEDA AI Gateway Chrome extension.
 *      Detected when process.stdin.isTTY is undefined (stdin is a pipe).
 *      Communicates with the Chrome extension via the Native Messaging protocol
 *      (4-byte LE length prefix + JSON over stdin/stdout) and ALSO starts the
 *      normal HTTP + WebSocket server so AI tools can still reach it.
 *
 * Architecture:
 *   AI Agent  <─HTTP/WS─>  Bridge Server  <─WebSocket─>  EasyEDA Extension
 *   (or Chrome extension via NMH)
 */

import { WebSocketServer } from 'ws';
import { randomUUID } from 'node:crypto';
import { createServer, get as httpGet } from 'node:http';
import { createConnection } from 'node:net';

// ─── Port Configuration ─────────────────────────────────────────────────────────
const PORT_START = 49620;
const PORT_END = 49629;
const SERVICE_ID = 'easyeda-bridge';
const LISTEN_HOST = '127.0.0.1';

function formatBannerLine(label, value) {
  return `║  ${`${label}:`.padEnd(12)} ${String(value).padEnd(44)}║`;
}

// ─── State ────────────────────────────────────────────────────────────────
/** @type {Map<string, import('ws').WebSocket>} EDA window ID -> WebSocket */
const edaClients = new Map();
/** @type {Map<string, {resolve: Function, reject: Function, timer: NodeJS.Timeout, windowId: string}>} */
const pendingRequests = new Map();
/** @type {string | null} */
let activeEdaWindowId = null;
/** @type {string | null} ChatGPT access token pushed from Chrome extension */
let currentChatGPTToken = null;

const REQUEST_TIMEOUT_MS = 30_000;

// ─── Native Messaging Host Protocol ──────────────────────────────────────

/**
 * Returns true when this process was started as a Native Messaging Host
 * (stdin is a pipe, not a terminal).
 */
function isNativeMessagingHost() {
  return process.stdin.isTTY === undefined;
}

/** Write a message to Chrome via stdout using the NMH protocol. */
function nmWrite(msg) {
  const json = JSON.stringify(msg);
  const len = Buffer.byteLength(json, 'utf8');
  const buf = Buffer.allocUnsafe(4 + len);
  buf.writeUInt32LE(len, 0);
  buf.write(json, 4, 'utf8');
  process.stdout.write(buf);
}

/** Parse incoming NMH messages from Chrome via stdin. */
function setupNativeMessaging() {
  let inputBuf = Buffer.alloc(0);

  process.stdin.on('data', (chunk) => {
    inputBuf = Buffer.concat([inputBuf, chunk]);
    while (inputBuf.length >= 4) {
      const msgLen = inputBuf.readUInt32LE(0);
      if (inputBuf.length < 4 + msgLen) break;
      const msgStr = inputBuf.slice(4, 4 + msgLen).toString('utf8');
      inputBuf = inputBuf.slice(4 + msgLen);
      try {
        handleNMMessage(JSON.parse(msgStr));
      } catch (e) {
        console.error('[NM] Failed to parse message:', e.message);
      }
    }
  });

  process.stdin.on('end', () => {
    // Chrome disconnected — exit cleanly
    process.exit(0);
  });

  process.stdin.resume();
}

function handleNMMessage(msg) {
  if (msg.type === 'start') {
    // Chrome extension requesting bridge server startup.
    // start() will call nmWrite({ type: 'started', port }) once the server is listening.
    start().catch(err => nmWrite({ type: 'error', error: err.message }));
  } else if (msg.type === 'token') {
    // Chrome extension pushing the ChatGPT OAuth token.
    currentChatGPTToken = msg.token || null;
    console.log('[NM] ChatGPT token received from Chrome extension');
  } else if (msg.type === 'stop') {
    process.exit(0);
  }
}

// ─── Port Detection ─────────────────────────────────────────────────────────
function isPortInUse(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.setTimeout(300);
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
    socket.on('error', () => { socket.destroy(); resolve(false); });
  });
}

function isBridgeRunning(port) {
  return new Promise((resolve) => {
    const req = httpGet(`http://127.0.0.1:${port}/health`, { timeout: 800 }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try { resolve(JSON.parse(data).service === SERVICE_ID); }
        catch { resolve(false); }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function findExistingInstance() {
  for (let port = PORT_START; port <= PORT_END; port++) {
    if (await isBridgeRunning(port)) return port;
  }
  return null;
}

async function findAvailablePort() {
  for (let port = PORT_START; port <= PORT_END; port++) {
    if (!(await isPortInUse(port))) return port;
  }
  throw new Error(`All ports in range ${PORT_START}-${PORT_END} are in use`);
}

// ─── HTTP Server ────────────────────────────────────────────────────────────
const httpServer = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      service: SERVICE_ID,
      status: 'ok',
      edaConnected: edaClients.size > 0,
      edaWindowCount: edaClients.size,
      activeWindowId: activeEdaWindowId,
      pendingRequests: pendingRequests.size,
      chatgptTokenPresent: !!currentChatGPTToken,
      timestamp: Date.now(),
    }));
    return;
  }

  if (req.method === 'GET' && req.url === '/eda-windows') {
    const windows = [];
    for (const [windowId, ws] of edaClients) {
      windows.push({ windowId, connected: ws.readyState === 1, active: windowId === activeEdaWindowId });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ windows, activeWindowId: activeEdaWindowId, count: edaClients.size }));
    return;
  }

  if (req.method === 'POST' && req.url === '/eda-windows/select') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const { windowId } = JSON.parse(body);
      if (!edaClients.has(windowId)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `EDA window "${windowId}" not found` }));
        return;
      }
      activeEdaWindowId = windowId;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, activeWindowId }));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request body' }));
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/execute') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const payload = JSON.parse(body);
      const { code, windowId } = payload;
      if (!code || typeof code !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing "code" field (string)' }));
        return;
      }
      const result = await executeOnEda(code, windowId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, result, windowId: windowId || activeEdaWindowId }));
    } catch (err) {
      const status = err.message?.includes('not connected') ? 503 : 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Expose the ChatGPT token to the AI skill (read-only)
  if (req.method === 'GET' && req.url === '/chatgpt-token') {
    if (!currentChatGPTToken) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No ChatGPT token available. Login via the Chrome extension.' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: currentChatGPTToken, timestamp: Date.now() }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

// ─── WebSocket Server ──────────────────────────────────────────────────────────
const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws, req) => {
  const clientType = req.url === '/eda' ? 'eda' : 'agent';
  console.log(`[WS] New ${clientType} connection from ${req.socket.remoteAddress}`);

  ws.send(JSON.stringify({ type: 'handshake', service: SERVICE_ID, clientType, timestamp: Date.now() }));

  if (clientType === 'eda') {
    let registeredWindowId = null;

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'register' && msg.windowId) {
          registeredWindowId = msg.windowId;
          edaClients.set(registeredWindowId, ws);
          if (edaClients.size === 1 || !activeEdaWindowId) activeEdaWindowId = registeredWindowId;

          // If EDA sends its own ChatGPT token and we don’t have one from Chrome extension, use it
          if (!currentChatGPTToken && msg.chatgptToken) {
            currentChatGPTToken = msg.chatgptToken;
          }

          console.log(`[WS] EDA window registered: ${registeredWindowId}, total: ${edaClients.size}`);
          return;
        }
        handleEdaMessage(msg, registeredWindowId || 'unregistered');
      } catch (err) {
        console.error('[WS] Failed to parse EDA message:', err.message);
      }
    });

    ws.on('close', (code, reason) => {
      console.log(`[WS] EDA window disconnected: ${registeredWindowId} (${code} ${reason})`);
      if (registeredWindowId) {
        edaClients.delete(registeredWindowId);
        if (activeEdaWindowId === registeredWindowId) {
          activeEdaWindowId = edaClients.keys().next().value || null;
        }
        for (const [id, req] of pendingRequests) {
          if (req.windowId === registeredWindowId) {
            clearTimeout(req.timer);
            req.reject(new Error(`EDA window "${registeredWindowId}" disconnected`));
            pendingRequests.delete(id);
          }
        }
      }
    });

    ws.on('error', (err) => console.error('[WS] EDA client error:', err.message));
  } else {
    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'execute') {
          try {
            const result = await executeOnEda(msg.code, msg.windowId);
            ws.send(JSON.stringify({ type: 'result', id: msg.id, result, timestamp: Date.now() }));
          } catch (err) {
            ws.send(JSON.stringify({ type: 'error', id: msg.id, error: err.message, timestamp: Date.now() }));
          }
        } else if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', id: msg.id, timestamp: Date.now() }));
        }
      } catch (err) {
        console.error('[WS] Failed to parse agent message:', err.message);
      }
    });
    ws.on('close', () => console.log('[WS] Agent client disconnected'));
  }
});

// ─── Core Logic ───────────────────────────────────────────────────────────────
function sendToEda(windowId, msg) {
  const edaClient = edaClients.get(windowId);
  if (!edaClient) throw new Error(`EDA window "${windowId}" not found in connected clients`);
  if (edaClient.readyState !== 1) throw new Error(`EDA window "${windowId}" is not connected (readyState: ${edaClient.readyState})`);
  edaClient.send(JSON.stringify(msg));
}

function executeOnEda(code, windowId) {
  return new Promise((resolve, reject) => {
    const targetWindowId = windowId || activeEdaWindowId;
    if (!targetWindowId) { reject(new Error('No EDA window connected.')); return; }
    if (!edaClients.has(targetWindowId) || edaClients.get(targetWindowId).readyState !== 1) {
      reject(new Error(`EDA window "${targetWindowId}" is no longer connected.`)); return;
    }
    const id = randomUUID();
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Request ${id} timed out after ${REQUEST_TIMEOUT_MS}ms`));
    }, REQUEST_TIMEOUT_MS);
    pendingRequests.set(id, { resolve, reject, timer, windowId: targetWindowId });
    try {
      sendToEda(targetWindowId, { type: 'execute', id, code, windowId: targetWindowId, timestamp: Date.now() });
    } catch (err) {
      clearTimeout(timer);
      pendingRequests.delete(id);
      reject(err);
    }
  });
}

function handleEdaMessage(msg, windowId) {
  if (msg.type === 'ping') {
    const client = edaClients.get(windowId);
    if (client?.readyState === 1) {
      try { client.send(JSON.stringify({ type: 'pong', id: msg.id, timestamp: Date.now() })); }
      catch (e) { console.error(`[WS] Failed to send pong to ${windowId}:`, e.message); }
    }
    return;
  }
  if (msg.type === 'pong') return;
  if (msg.type === 'result' || msg.type === 'error') {
    const pending = pendingRequests.get(msg.id);
    if (pending) {
      clearTimeout(pending.timer);
      pendingRequests.delete(msg.id);
      msg.type === 'result' ? pending.resolve(msg.result) : pending.reject(new Error(msg.error || 'Unknown EDA error'));
    }
    return;
  }
  console.log('[EDA] Unknown message type:', msg.type, 'from window:', windowId);
}

// ─── Start ───────────────────────────────────────────────────────────────────
async function start() {
  const existingPort = await findExistingInstance();
  if (existingPort) {
    console.log(`✅ Bridge server already running on port ${existingPort}.`);
    if (isNativeMessagingHost()) {
      nmWrite({ type: 'started', port: existingPort });
    }
    return;
  }

  const port = await findAvailablePort();

  await new Promise((resolve, reject) => {
    httpServer.listen(port, LISTEN_HOST, () => resolve());
    httpServer.once('error', reject);
  });

  const nmMode = isNativeMessagingHost();

  if (nmMode) {
    // Notify Chrome extension that we're running
    nmWrite({ type: 'started', port });
    // Request current ChatGPT token from extension
    nmWrite({ type: 'token_request' });
  }

  console.log(`
╔══════════════════════════════════════════════════════════════╗
║         EasyEDA WebSocket Bridge Server                      ║
╠══════════════════════════════════════════════════════════════╣
║                                                              ║
${formatBannerLine('Port', port)}
${formatBannerLine('Mode', nmMode ? 'Native Messaging Host (Chrome ext.)' : 'Standalone')}
${formatBannerLine('Listen Host', `${LISTEN_HOST} (localhost only)`)}
${formatBannerLine('Port Range', `${PORT_START}-${PORT_END}`)}
${formatBannerLine('Service ID', SERVICE_ID)}
║                                                              ║
║  Endpoints:                                                  ║
║    GET  /health          ─ health + EDA connection status    ║
║    GET  /chatgpt-token   ─ ChatGPT token (from Chrome ext.)  ║
║    POST /execute         ─ execute code {"code": "..."}      ║
║    WS   /eda             ─ EasyEDA extension connects here   ║
║                                                              ║
╚══════════════════════════════════════════════════════════════╝
  `);

  httpServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`❌ Port ${port} became occupied.`);
      httpServer.close();
      start();
    } else {
      throw err;
    }
  });
}

// ─── Entry Point ─────────────────────────────────────────────────────────────
if (isNativeMessagingHost()) {
  // Wait for 'start' message from Chrome extension before launching the server
  setupNativeMessaging();
} else {
  // Standalone mode: start immediately
  start().catch(err => {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  });
}
