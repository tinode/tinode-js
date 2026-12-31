import {
  Tinode
} from './tinode.js';

describe('browser tab ownership', () => {
  const original = global.window;
  let storage;

  beforeEach(() => {
    const data = new Map();
    storage = {
      setItem: (key, value) => data.set(key, value),
      getItem: key => data.get(key)
    };
  });

  afterEach(() => {
    global.window = original;
  });

  function tab(host = 'chat.example', options = {}) {
    const page = Object.assign(new EventTarget(), {
      document: {},
      localStorage: storage,
      ...options
    });
    const client = new Tinode({
      host,
      transport: 'ws',
      storage: null
    });
    client.onSessionReplaced = jest.fn();
    const login = async (user, code = 200) => {
      global.window = page;
      client._connection.sendText = raw => {
        client._connection.onMessage(JSON.stringify({
          ctrl: {
            id: JSON.parse(raw).login.id,
            code,
            params: {
              user,
              token: 'test',
              expires: '2099-01-01T00:00:00.000Z'
            }
          }
        }));
      };
      return client.loginToken('stub');
    };
    const notify = (user, type = 'storage') => {
      page.dispatchEvent(Object.assign(new Event(type), {
        key: 'tinode:session:' + JSON.stringify(['http://' + host, user])
      }));
    };
    return {
      client,
      login,
      notify
    };
  }

  test('only an authenticated login to the same account and server replaces a tab', async () => {
    const a = tab();
    await a.login('usrA');
    a.client.getTopic('grpPrivate');
    await tab().login('usrB');
    await tab('other.example').login('usrA');
    await tab().login('usrA', 300);
    await expect(tab().login('usrA', 401)).rejects.toThrow();
    a.notify('usrB');
    a.notify('usrA', 'pageshow');
    expect(a.client.isAuthenticated()).toBe(true);
    const b = tab();
    await b.login('usrA');
    a.notify('usrA');
    a.notify('usrA');
    expect(a.client.onSessionReplaced).toHaveBeenCalledTimes(1);
    expect(a.client.isAuthenticated()).toBe(false);
    expect(a.client.getCurrentUserID()).toBeNull();
    expect(a.client.getAuthToken()).toBeNull();
    expect(a.client.isTopicCached('grpPrivate')).toBe(false);
    await expect(a.client.connect()).rejects.toThrow('disposed');
    const retry = jest.spyOn(a.client._connection, 'reconnect');
    a.client.reconnect();
    expect(retry).not.toHaveBeenCalled();
    expect(b.client.isAuthenticated()).toBe(true);
  });

  test('delayed notifications and automatic reauthentication cannot take back ownership', async () => {
    const a = tab();
    const b = tab();
    await a.login('usrA');
    a.client.disconnect();
    await b.login('usrA');
    await expect(a.login('usrA')).rejects.toThrow('Login interrupted');
    b.notify('usrA');
    expect(b.client.isAuthenticated()).toBe(true);
    expect(a.client.onSessionReplaced).toHaveBeenCalledTimes(1);
    await tab().login('usrA');
    b.notify('usrA', 'pageshow');
    expect(b.client.isAuthenticated()).toBe(false);
  });

  test('disposal stops watching ownership', async () => {
    const a = tab();
    await a.login('usrA');
    a.client.dispose();
    await tab().login('usrA');
    a.notify('usrA');
    expect(a.client.onSessionReplaced).not.toHaveBeenCalled();
  });

  test('uses BroadcastChannel when local storage is unavailable', async () => {
    const channels = new Set();
    class Channel {
      constructor(name) {
        this.name = name;
        channels.add(this);
      }
      postMessage(data) {
        channels.forEach(c => {
          if (c !== this && c.name === this.name) {
            c.onmessage({
              data
            });
          }
        });
      }
      close() {
        channels.delete(this);
      }
    }
    const options = {
      localStorage: null,
      BroadcastChannel: Channel
    };
    const a = tab('host', options);
    const b = tab('host', options);
    await a.login('usrA');
    await b.login('usrA');
    expect(a.client.onSessionReplaced).toHaveBeenCalledTimes(1);
    expect(b.client.isAuthenticated()).toBe(true);
    b.client.dispose();
    expect(channels.size).toBe(0);
  });

  test('disposal during handshake never starts another connection', async () => {
    let socket;
    class WS {
      constructor() {
        socket = this;
      }
      OPEN = 1;
      readyState = 1;
      send() {}
      close() {
        this.onclose();
      }
    }
    const client = new Tinode({
      host: 'host',
      network: {
        WebSocket: WS
      }
    });
    const reconnect = jest.spyOn(client._connection, 'reconnect');
    const connected = client.connect();
    socket.onopen();
    await connected;
    client.dispose();
    await new Promise(resolve => setImmediate(resolve));
    expect(reconnect).not.toHaveBeenCalled();
  });
});
