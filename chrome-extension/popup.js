'use strict';

// ─── DOM refs ────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);

const statusLoggedOut = $('status-loggedout');
const statusLoggedIn  = $('status-loggedin');
const statusExpired   = $('status-expired');
const userLabel       = $('user-label');
const loginPanel      = $('login-panel');
const userCodeEl      = $('user-code');
const authButtons     = $('auth-buttons');
const logoutButtons   = $('logout-buttons');
const loginBtn        = $('login-btn');
const logoutBtn       = $('logout-btn');
const cancelBtn       = $('cancel-btn');
const copyBtn         = $('copy-btn');
const bridgeDot       = $('bridge-dot');
const bridgeLabel     = $('bridge-label');
const bridgePortRow   = $('bridge-port-row');
const bridgePortEl    = $('bridge-port');
const bridgeErrorRow  = $('bridge-error-row');
const bridgeErrorEl   = $('bridge-error');
const bridgeSetupRow  = $('bridge-setup-row');
const retryBridgeBtn  = $('retry-bridge-btn');

// ─── Helpers ─────────────────────────────────────────────────────────
function show(el)  { el.classList.remove('hidden'); }
function hide(el)  { el.classList.add('hidden'); }

function setBridgeUI(status, port, error) {
  bridgeDot.className = 'dot';
  bridgePortRow.classList.add('hidden');
  bridgeErrorRow.classList.add('hidden');
  bridgeSetupRow.classList.add('hidden');

  switch (status) {
    case 'running':
      bridgeDot.classList.add('dot-green');
      bridgeLabel.textContent = 'Running';
      if (port) {
        bridgePortEl.textContent = port;
        show(bridgePortRow);
      }
      break;
    case 'connecting':
      bridgeDot.classList.add('dot-yellow');
      bridgeLabel.textContent = 'Connecting…';
      break;
    case 'not_installed':
      bridgeDot.classList.add('dot-red');
      bridgeLabel.textContent = 'Native host not installed';
      show(bridgeSetupRow);
      break;
    case 'stopped':
    case 'error':
      bridgeDot.classList.add('dot-red');
      bridgeLabel.textContent = status === 'error' ? 'Error' : 'Stopped';
      if (error) {
        bridgeErrorEl.textContent = error;
        show(bridgeErrorRow);
      }
      break;
    default:
      bridgeDot.classList.add('dot-grey');
      bridgeLabel.textContent = 'Unknown';
  }
}

// ─── Render from status ───────────────────────────────────────────────
function renderStatus(status) {
  // Hide all states first
  hide(statusLoggedOut); hide(statusLoggedIn); hide(statusExpired);
  hide(loginPanel); hide(authButtons); hide(logoutButtons);

  if (!status.loggedIn) {
    show(statusLoggedOut);
    show(authButtons);
  } else if (status.tokenExpired) {
    show(statusExpired);
    show(authButtons);
    show(logoutButtons);
  } else {
    const label = [status.email, status.planType ? `(${status.planType})` : '']
      .filter(Boolean).join(' ');
    userLabel.textContent = label || 'Logged in';
    show(statusLoggedIn);
    show(logoutButtons);
  }

  setBridgeUI(status.bridgeStatus, status.bridgePort, status.bridgeError);
}

// ─── Initial load ─────────────────────────────────────────────────────
chrome.runtime.sendMessage({ type: 'getStatus' }, renderStatus);

// ─── Login flow ───────────────────────────────────────────────────────
loginBtn.addEventListener('click', () => {
  loginBtn.disabled = true;
  loginBtn.textContent = 'Requesting code…';

  chrome.runtime.sendMessage({ type: 'loginWithChatGPT' }, (result) => {
    loginBtn.disabled = false;
    loginBtn.textContent = 'Login with ChatGPT';

    if (!result || !result.ok) {
      alert('Login failed: ' + (result?.error || 'unknown error'));
      return;
    }
    if (result.alreadyLoggedIn) {
      chrome.runtime.sendMessage({ type: 'getStatus' }, renderStatus);
      return;
    }
    // Show the device code panel
    userCodeEl.textContent = result.userCode;
    hide(authButtons);
    show(loginPanel);
  });
});

copyBtn.addEventListener('click', () => {
  navigator.clipboard.writeText(userCodeEl.textContent).catch(() => {});
  copyBtn.textContent = '✓';
  setTimeout(() => { copyBtn.textContent = '⎘'; }, 1500);
});

cancelBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'cancelLogin' });
  hide(loginPanel);
  show(authButtons);
});

logoutBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'logoutChatGPT' }, () => {
    chrome.runtime.sendMessage({ type: 'getStatus' }, renderStatus);
  });
});

retryBridgeBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'startBridge' }, () => {
    setTimeout(() => {
      chrome.runtime.sendMessage({ type: 'getStatus' }, renderStatus);
    }, 1200);
  });
});

// ─── Background events ────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'loginComplete') {
    hide(loginPanel);
    chrome.runtime.sendMessage({ type: 'getStatus' }, renderStatus);
  } else if (msg.type === 'loginError') {
    hide(loginPanel);
    show(authButtons);
    alert('Login failed: ' + msg.error);
  }
});
