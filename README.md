# Javascript bindings for Tinode

This SDK implements [Tinode](https://github.com/tinode/chat) client-side protocol for the browser based applications. See it in action
at https://web.tinode.co/ and https://sandbox.tinode.co/ ([full source](https://github.com/tinode/webapp)).

This is **not** a standalone project. It can only be used in conjunction with the [Tinode server](https://github.com/tinode/chat).

Regularly released NPM packages are at https://www.npmjs.com/package/tinode-sdk

You may include the latest standalone minified SDK into your html file as
```html
<script crossorigin="anonymous"
  src="https://cdn.jsdelivr.net/npm/tinode-sdk/umd/tinode.prod.js">
</script>
```
or while developing as
```html
<script crossorigin="anonymous"
  src="https://cdn.jsdelivr.net/npm/tinode-sdk/umd/tinode.dev.js">
</script>
```

## Getting support

* Read [client-side](http://tinode.github.io/js-api/) and [server-side](https://github.com/tinode/chat/blob/master/docs/API.md) API documentation.
* For support, general questions, discussions post to [https://groups.google.com/d/forum/tinode](https://groups.google.com/d/forum/tinode).
* For bugs and feature requests [open an issue](https://github.com/tinode/tinode-js/issues/new).
* Use https://tinode.co/contact for commercial inquiries.

## Helping out

* If you appreciate our work, please help spread the word! Sharing on Reddit, HN, and other communities helps more than you think.
* Consider buying paid support: https://tinode.co/support.html
* If you are a software developer, send us your pull requests with bug fixes and new features.
* If you use the SDK and discover bugs or missing features, let us know by filing bug reports and feature requests. Vote for existing [feature requests](https://github.com/tinode/chat/issues?q=is%3Aissue+is%3Aopen+sort%3Areactions-%2B1-desc+label%3A%22feature+request%22) you find most valuable.

## Node JS compatibility

This SDK is intended to be used in a browser. To use `tinode-sdk` in Node JS environment (such as on a server), pass the network providers, for example from [ws](https://www.npmjs.com/package/ws) and [xmlhttprequest](https://www.npmjs.com/package/xmlhttprequest), and, for the local cache, a storage adapter, for example IndexedDB from [fake-indexeddb](https://www.npmjs.com/package/fake-indexeddb):

```js
  const { Tinode, IndexedDBAdapter } = require('tinode-sdk');

  this.tinode = new Tinode({
    ...
    network: {
      WebSocket: require('ws'),
      XMLHttpRequest: require('xmlhttprequest').XMLHttpRequest
    },
    storage: new IndexedDBAdapter(require('fake-indexeddb'))
  });
```

`Tinode.setNetworkProviders()` and `Tinode.setDatabaseProvider()` still work but are deprecated. They only set defaults for instances created after the call.

`URL.createObjectURL()` and related methods were added in Node v16.7.0. The SDK is unlikely to work correctly with earlier versions of Node.

## React Native

React Native has no IndexedDB, so the app passes a storage adapter. `KeyValueAdapter` works with any store that has `getItem`, `setItem`, `removeItem` and `getAllKeys`, sync or async, such as [expo-sqlite/kv-store](https://docs.expo.dev/versions/latest/sdk/sqlite/#key-value-storage) or [AsyncStorage](https://www.npmjs.com/package/@react-native-async-storage/async-storage). For [MMKV](https://www.npmjs.com/package/react-native-mmkv) wrap it with `fromMMKV`. The app also passes its network status, so the client reconnects as soon as the device is back online instead of waiting for the next backoff step:

```js
  import { Platform } from 'react-native';
  import NetInfo from '@react-native-community/netinfo';
  import Storage from 'expo-sqlite/kv-store';
  import { Tinode, KeyValueAdapter } from 'tinode-sdk';

  const tinode = new Tinode({
    appName: 'MyApp/1.0',
    host: 'api.example.com',
    apiKey: '...',
    secure: true,
    platform: Platform.OS,
    persist: true,
    storage: new KeyValueAdapter(Storage),
    netInfo: NetInfo
  });
```

With MMKV: `storage: new KeyValueAdapter(fromMMKV(new MMKV()))`.

| Option | Description |
| --- | --- |
| `persist` | Keep topics, users and messages in a local cache. Without `storage` the cache uses `IndexedDBAdapter`. When off, the SDK leaves saved accounts untouched. |
| `storage` | Storage adapter for the cache: `IndexedDBAdapter`, `KeyValueAdapter`, `MemoryAdapter` or your own `Tinode.StorageAdapter`. Turns `persist` on. `null` turns the cache off. |
| `network` | `{ WebSocket, XMLHttpRequest }` constructors. Default: the browser globals. |
| `netInfo` | Network status source: anything with `addEventListener(listener)` that returns an unsubscribe function and calls the listener with `{ isConnected }`, such as `NetInfo` from `@react-native-community/netinfo`. |
| `platform` | `'ios'`, `'android'` or `'web'` (the default). |

Every provider follows the same rule: the constructor option first, then the default set with the deprecated static setter, then the browser global. The providers are picked in the constructor, so an instance keeps the providers it was created with.

Call `tinode.dispose()` before discarding a client to disconnect and remove its `netInfo` listener. If you plan to reconnect the same client, use `tinode.disconnect()` to keep the listener registered.

In a browser the `online` and `offline` events do the same job as `NetInfo`:

```js
  const netInfo = {
    addEventListener(listener) {
      const update = _ => listener({ isConnected: navigator.onLine });
      window.addEventListener('online', update);
      window.addEventListener('offline', update);
      update();
      return _ => {
        window.removeEventListener('online', update);
        window.removeEventListener('offline', update);
      };
    }
  };
```

### Using multiple accounts in a browser

Different accounts can stay active in separate tabs. When another tab successfully signs in to the same account on the same server, the previous client disconnects, disposes itself and calls `onSessionReplaced`. Handle this callback by hiding private content and clearing the tab's selection. Leave the saved credentials and database available to the new tab. Automatic reconnection does not reclaim a displaced session.

This rule applies within a shared browser storage partition. The SDK stores a session marker keyed by server and user ID in local storage, even if message persistence is disabled. The marker contains no credentials. It falls back to BroadcastChannel when local storage is unavailable. Separate browser profiles and devices are independent.

With `persist: true`, the SDK selects an IndexedDB database using the server address, secure transport flag and user ID confirmed by the server. A successful login or account registration with login restores the cache before `onLogin` and the login promise complete. The constructor callback no longer signals that IndexedDB data is available.

Switching accounts or servers on the same client clears in-memory topics and users, even when storage is disabled. Obtain fresh topic references with `getTopic()` after login. Operations that access the client through a previous account’s topic throw a `CommError` with code 409. Reconnecting to the same account preserves topic references.

To enable persistence after login, call `await tinode.initStorage()` before publishing more drafts. This restores saved topics and reserves their pending message IDs. Unsent drafts already in memory are preserved and may receive new local IDs.

Use `clearStorage()` to erase the current session's persistent cache on logout, then `dispose()` to release the client. If persistence is off, logging out leaves any previously saved IndexedDB cache for that account intact. Before authentication, `initStorage()` and `clearStorage()` only choose whether to enable persistence. The SDK never imports or deletes the old shared `tinode-web` database automatically because its owner cannot be verified.

Applications manage saved tokens separately. Keep the active account selection in tab-local storage and key any saved credentials by server and account. A custom storage adapter belongs to the first account. Switching accounts closes and detaches it without deleting its data. To persist another account, create a new client with its own store or prefix.
