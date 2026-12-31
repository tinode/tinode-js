/**
 * @file Coordinate browser tabs signed in to the same Tinode account.
 *
 * @copyright 2015-2026 Tinode LLC.
 */
'use strict';

// Called once per successful account change, never on a transport reconnect.
export function claimSession(account, onReplaced) {
  if (typeof window == 'undefined' || !window.document) {
    return null;
  }

  const page = window;
  const key = 'tinode:session:' + account;
  const owner = Date.now() + ':' + Math.random();
  let storage;
  try {
    storage = page.localStorage;
    storage.setItem(key, owner);
  } catch (_) {
    // Some browsers allow messaging but disable local storage.
    if (typeof page.BroadcastChannel != 'function') {
      return null;
    }
    try {
      const channel = new page.BroadcastChannel(key);
      channel.onmessage = onReplaced;
      channel.postMessage(owner);
      return {
        account,
        close: () => channel.close()
      };
    } catch (_) {
      return null;
    }
  }

  // Events may arrive late or out of order. Always consult the latest claim,
  // including when a suspended tab returns from the back-forward cache.
  const check = () => {
    const current = storage.getItem(key);
    if (current && current !== owner) {
      onReplaced();
    }
  };
  const changed = event => {
    if (event.key === key) {
      check();
    }
  };
  page.addEventListener('storage', changed);
  page.addEventListener('pageshow', check);
  return {
    account,
    check,
    close() {
      page.removeEventListener('storage', changed);
      page.removeEventListener('pageshow', check);
    }
  };
}
