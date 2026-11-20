// The server the extension asks for balances and sends payments through: tnexplore.com unless the user
// chose another in Settings (any server running the TrueNorth explorer, whose source is public).
import { EXPLORER } from '../config.js';

export const DEFAULT_SERVER = EXPLORER;

export async function serverUrl() {
  const { settings } = await chrome.storage.local.get('settings');
  return settings?.server || DEFAULT_SERVER;
}

// An explorer address the user typed, as an origin ('https://host[:port]'); throws with a plain message.
// Plain http only for this computer, where nothing crosses the network.
export function serverOrigin(text) {
  let u;
  try { u = new URL(String(text).trim()); } catch { throw new Error('Enter the server\'s address, like https://explorer.example.'); }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('The server must use https:// (plain http only on this computer).');
  return u.origin;
}
