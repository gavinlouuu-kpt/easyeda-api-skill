/**
 * EasyEDA AI Gateway — Chrome Extension Background Service Worker
 *
 * Responsibilities:
 * 1. Manage ChatGPT OAuth (device code flow) — credentials in chrome.storage.local
 * 2. Auto-start the bridge server via Native Messaging Host (NMH)
 * 3. Broadcast token to EasyEDA tabs via content script messages
 * 4. Refresh tokens proactively before expiry
 */

// ─── Constants ───────────────────────────────────────────────────────
const OPENAI_AUTH_BASE_URL = 'https://auth.openai.com';
const OPENAI_CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const OPENAI_DEVICE_CALLBACK_URL = `${OPENAI_AUTH_BASE_URL}/deviceauth/callback`;
const NATIVE_HOST_ID = 'com.easyeda.ai_gateway';

const KEY_ACCESS = 'chatgptAccessToken';
const KEY_REFRESH = 'chatgptRefreshToken';
const KEY_EXPIRES = 'chatgptExpiresAt';
const KEY_EMAIL = 'chatgptEmail';
const KEY_PLAN = 'chatgptPlanType';
const KEY_BRIDGE_STATUS = 'bridgeStatus';
const KEY_BRIDGE_PORT = 'bridgePort';
const KEY_BRIDGE_ERROR = 'bridgeError';

// ─── State ────────────────────────────────────────────────────────────
let nativePort = null;
let loginPollAbort = null; // AbortController-like cancel for device poll

// ─── Lifecycle ───────────────────────────────────────────────────────
chrome.runtime.onStartup.addListener(() => {
  attemptNativeConnect();
  scheduleTokenRefresh();
});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  attemptNativeConnect();
  if (reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('install.html') });
  }
});

// ─── Native Messaging (Bridge Server Auto-start) ─────────────────────
function attemptNativeConnect() {
  if (nativePort) return;
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST_ID);
    nativePort.onMessage.addListener(handleNativeMessage);
    nativePort.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError?.message || 'disconnected';
      console.log('[Gateway] Native host disconnected:', err);
      chrome.storage.local.set({ [KEY_BRIDGE_STATUS]: 'stopped', [KEY_BRIDGE_ERROR]: err });
      nativePort = null;
    });
    nativePort.postMessage({ type: 'start' });
    chrome.storage.local.set({ [KEY_BRIDGE_STATUS]: 'connecting', [KEY_BRIDGE_ERROR]: '' });
  } catch (e) {
    console.log('[Gateway] Native host not available:', e.message);
    chrome.storage.local.set({
      [KEY_BRIDGE_STATUS]: 'not_installed',
      [KEY_BRIDGE_ERROR]: 'Native host not installed. Run setup script.',
    });
  }
}

function handleNativeMessage(msg) {
  if (msg.type === 'started') {
    chrome.storage.local.set({ [KEY_BRIDGE_STATUS]: 'running', [KEY_BRIDGE_PORT]: msg.port });
    // Forward current credentials to the bridge server
    void pushTokenToNativeHost();
  } else if (msg.type === 'token_request') {
    void pushTokenToNativeHost();
  } else if (msg.type === 'error') {
    chrome.storage.local.set({ [KEY_BRIDGE_STATUS]: 'error', [KEY_BRIDGE_ERROR]: msg.error });
  }
}

async function pushTokenToNativeHost() {
  const creds = await getStoredCredentials();
  if (nativePort && creds && !isTokenExpired(creds)) {
    nativePort.postMessage({ type: 'token', token: creds.access });
  }
}

// ─── Message Handler ─────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.type) {
    case 'getStatus':
      getStatus().then(sendResponse);
      return true;

    case 'loginWithChatGPT':
      handleLogin()
        .then(result => sendResponse({ ok: true, ...result }))
        .catch(err => sendResponse({ ok: false, error: err.message }));
      return true;

    case 'pollLogin':
      // Popup asking for the poll to complete — handled in handleLogin background flow
      // This is a no-op; popup just waits for loginComplete/loginError broadcast
      return false;

    case 'cancelLogin':
      if (loginPollAbort) { loginPollAbort(); loginPollAbort = null; }
      sendResponse({ ok: true });
      return false;

    case 'logoutChatGPT':
      clearCredentials()
        .then(() => notifyEasyEDATabs({ type: 'tokenCleared' }))
        .then(() => sendResponse({ ok: true }));
      return true;

    case 'startBridge':
      attemptNativeConnect();
      sendResponse({ ok: true });
      return false;

    case 'getCredentials':
      getStoredCredentials().then(sendResponse);
      return true;
  }
});

// ─── Status ──────────────────────────────────────────────────────────
async function getStatus() {
  const creds = await getStoredCredentials();
  const bridge = await chrome.storage.local.get([KEY_BRIDGE_STATUS, KEY_BRIDGE_PORT, KEY_BRIDGE_ERROR]);
  return {
    loggedIn: !!creds,
    tokenExpired: creds ? isTokenExpired(creds) : null,
    email: creds?.email || null,
    planType: creds?.planType || null,
    expiresAt: creds?.expiresAt || null,
    bridgeStatus: bridge[KEY_BRIDGE_STATUS] || 'unknown',
    bridgePort: bridge[KEY_BRIDGE_PORT] || null,
    bridgeError: bridge[KEY_BRIDGE_ERROR] || '',
  };
}

// ─── Credential Storage ──────────────────────────────────────────────
async function getStoredCredentials() {
  const data = await chrome.storage.local.get([KEY_ACCESS, KEY_REFRESH, KEY_EXPIRES, KEY_EMAIL, KEY_PLAN]);
  if (!data[KEY_ACCESS] || !data[KEY_REFRESH]) return null;
  return {
    access: data[KEY_ACCESS],
    refresh: data[KEY_REFRESH],
    expiresAt: data[KEY_EXPIRES] || 0,
    email: data[KEY_EMAIL] || undefined,
    planType: data[KEY_PLAN] || undefined,
  };
}

async function saveCredentials(creds) {
  await chrome.storage.local.set({
    [KEY_ACCESS]: creds.access,
    [KEY_REFRESH]: creds.refresh,
    [KEY_EXPIRES]: creds.expiresAt,
    [KEY_EMAIL]: creds.email || '',
    [KEY_PLAN]: creds.planType || '',
  });
}

async function clearCredentials() {
  await chrome.storage.local.remove([KEY_ACCESS, KEY_REFRESH, KEY_EXPIRES, KEY_EMAIL, KEY_PLAN]);
}

function isTokenExpired(creds) {
  return creds.expiresAt < Date.now() + 60_000;
}

// ─── Token Broadcast ─────────────────────────────────────────────────
async function notifyEasyEDATabs(message) {
  const tabs = await chrome.tabs.query({ url: ['*://*.easyeda.com/*', '*://*.lceda.cn/*'] });
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, message).catch(() => {});
  }
}

// ─── Token Refresh ────────────────────────────────────────────────────
async function scheduleTokenRefresh() {
  const creds = await getStoredCredentials();
  if (!creds) return;
  if (isTokenExpired(creds)) {
    const refreshed = await doRefreshToken(creds.refresh);
    if (refreshed) {
      await saveCredentials(refreshed);
      await notifyEasyEDATabs({ type: 'tokenUpdated', token: refreshed.access });
      await pushTokenToNativeHost();
    }
  }
}

async function doRefreshToken(refreshToken) {
  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: OPENAI_CODEX_CLIENT_ID,
    });
    const res = await fetch(`${OPENAI_AUTH_BASE_URL}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) return null;
    const payload = await res.json();
    if (!payload.access_token) return null;
    return buildCreds(payload, refreshToken);
  } catch {
    return null;
  }
}

// ─── ChatGPT Device Code OAuth ────────────────────────────────────────
async function handleLogin() {
  const existing = await getStoredCredentials();
  if (existing && !isTokenExpired(existing)) {
    return { alreadyLoggedIn: true, email: existing.email, planType: existing.planType };
  }

  const deviceCode = await requestDeviceCode();

  // Start background poll — notify popup when done
  let cancelled = false;
  loginPollAbort = () => { cancelled = true; };

  pollDeviceCode(deviceCode, () => cancelled).then(async (authorization) => {
    const creds = await exchangeDeviceCode(authorization);
    await saveCredentials(creds);
    await notifyEasyEDATabs({ type: 'tokenUpdated', token: creds.access });
    await pushTokenToNativeHost();
    chrome.runtime.sendMessage({
      type: 'loginComplete',
      email: creds.email,
      planType: creds.planType,
    }).catch(() => {});
  }).catch(err => {
    if (!cancelled) {
      chrome.runtime.sendMessage({ type: 'loginError', error: err.message }).catch(() => {});
    }
  });

  return {
    alreadyLoggedIn: false,
    userCode: deviceCode.userCode,
    deviceAuthId: deviceCode.deviceAuthId,
  };
}

async function requestDeviceCode() {
  const res = await fetch(`${OPENAI_AUTH_BASE_URL}/api/accounts/deviceauth/usercode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: OPENAI_CODEX_CLIENT_ID }),
  });
  if (!res.ok) throw new Error(`Device code request failed (HTTP ${res.status})`);
  const body = await res.json();
  const deviceAuthId = body.device_auth_id?.trim();
  const userCode = (body.user_code || body.usercode)?.trim();
  if (!deviceAuthId || !userCode) throw new Error('Invalid device code response');
  return { deviceAuthId, userCode, intervalMs: (body.interval || 5) * 1000 };
}

function pollDeviceCode({ deviceAuthId, userCode, intervalMs }, isCancelled) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 15 * 60_000;
    const attempt = async () => {
      if (isCancelled?.()) { reject(new Error('Login cancelled')); return; }
      if (Date.now() >= deadline) { reject(new Error('Authorization timed out')); return; }
      try {
        const res = await fetch(`${OPENAI_AUTH_BASE_URL}/api/accounts/deviceauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
        });
        if (res.ok) {
          const body = await res.json();
          if (body.authorization_code && body.code_verifier) {
            resolve({ authorizationCode: body.authorization_code, codeVerifier: body.code_verifier });
            return;
          }
        }
        if (res.status === 403 || res.status === 404) {
          setTimeout(attempt, Math.max(intervalMs, 1000));
          return;
        }
        reject(new Error(`Authorization failed (HTTP ${res.status})`));
      } catch (err) { reject(err); }
    };
    void attempt();
  });
}

async function exchangeDeviceCode({ authorizationCode, codeVerifier }) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: authorizationCode,
    redirect_uri: OPENAI_DEVICE_CALLBACK_URL,
    client_id: OPENAI_CODEX_CLIENT_ID,
    code_verifier: codeVerifier,
  });
  const res = await fetch(`${OPENAI_AUTH_BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`Token exchange failed (HTTP ${res.status})`);
  const payload = await res.json();
  if (!payload.access_token || !payload.refresh_token) throw new Error('Missing tokens in response');
  return buildCreds(payload, payload.refresh_token);
}

function buildCreds(payload, fallbackRefresh) {
  const expiresAt = payload.expires_in
    ? Date.now() + payload.expires_in * 1000
    : Date.now() + 3_600_000;
  return {
    access: payload.access_token,
    refresh: payload.refresh_token || fallbackRefresh,
    expiresAt,
    ...resolveAuthIdentity(payload.access_token),
  };
}

function resolveAuthIdentity(accessToken) {
  try {
    const parts = accessToken.split('.');
    if (parts.length !== 3) return {};
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const rem = padded.length % 4;
    const json = JSON.parse(atob(rem ? padded + '='.repeat(4 - rem) : padded));
    return {
      email: json['https://api.openai.com/profile']?.email,
      planType: json['https://api.openai.com/auth']?.chatgpt_plan_type,
    };
  } catch { return {}; }
}
