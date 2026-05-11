#!/usr/bin/env node
/**
 * Native Messaging Host wrapper.
 * Chrome starts this process via stdin/stdout when the extension connects.
 * This file bootstraps bridge-server.mjs in NMH mode.
 *
 * The bridge-server.mjs detects NMH mode by checking process.stdin.isTTY
 * (undefined when piped from Chrome) and activates the Native Messaging
 * protocol alongside its normal HTTP+WebSocket server.
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const bridgePath = join(__dirname, '..', 'scripts', 'bridge-server.mjs');

await import(bridgePath);
