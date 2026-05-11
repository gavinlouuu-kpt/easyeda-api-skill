/**
 * EasyEDA AI Gateway — Content Script
 *
 * Runs in EasyEDA/LCEDA pages (isolated world).
 * Bridges ChatGPT credentials from the Chrome extension background to the
 * EasyEDA page's JavaScript context, where the Run API Gateway EDA extension runs.
 *
 * Flow:
 *   background.js ──chrome.runtime.sendMessage──► content.js
 *   content.js ──injectScript──► window.__easyedaGatewayToken (page context)
 *   EDA extension ──window.__easyedaGatewayToken──► uses as ChatGPT token
 */

'use strict';

// Inject a value into the main page's JavaScript context via an inline script tag.
// Content scripts run in an isolated world so we can't set window vars directly.
function injectToPageContext(token) {
  const script = document.createElement('script');
  script.dataset.eid = 'easyeda-gateway-inject';
  script.textContent = [
    `window.__easyedaGatewayToken = ${JSON.stringify(token)};`,
    `window.dispatchEvent(new CustomEvent('__easyedaGatewayTokenUpdated', {`,
    `  detail: { token: ${JSON.stringify(token)} }`,
    `}));`,
  ].join('\n');
  (document.head || document.documentElement).appendChild(script);
  script.remove();
}

function clearPageToken() {
  const script = document.createElement('script');
  script.textContent = [
    `window.__easyedaGatewayToken = null;`,
    `window.dispatchEvent(new CustomEvent('__easyedaGatewayTokenUpdated', { detail: { token: null } }));`,
  ].join('\n');
  (document.head || document.documentElement).appendChild(script);
  script.remove();
}

// On page load, fetch current credentials from background and inject.
chrome.runtime.sendMessage({ type: 'getCredentials' }, (creds) => {
  if (chrome.runtime.lastError) return; // extension context invalidated
  if (creds && creds.chatgptAccessToken) {
    const expired = (creds.chatgptExpiresAt || 0) < Date.now() + 60_000;
    if (!expired) {
      injectToPageContext(creds.chatgptAccessToken);
    }
  }
});

// Listen for token updates pushed from the background.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'tokenUpdated' && msg.token) {
    injectToPageContext(msg.token);
  } else if (msg.type === 'tokenCleared') {
    clearPageToken();
  }
});
