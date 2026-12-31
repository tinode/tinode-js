import {
  IDBFactory,
  IDBKeyRange
} from 'fake-indexeddb';
import {
  Tinode,
  IndexedDBAdapter
} from './tinode.js';

describe('IndexedDB account isolation', () => {
  let provider;

  beforeEach(() => {
    provider = {
      factory: new IDBFactory(),
      keyRange: IDBKeyRange
    };
    Tinode.setDatabaseProvider(provider);
  });

  afterEach(() => Tinode.setDatabaseProvider(null));

  function tab(options = {}) {
    return new Tinode({
      host: 'chat.example',
      transport: 'ws',
      persist: true,
      ...options
    });
  }

  function login(client, user, code = 200, register = false) {
    client._connection.sendText = raw => {
      const pkt = JSON.parse(raw);
      client._connection.onMessage(JSON.stringify({
        ctrl: {
          id: (pkt.login || pkt.acc).id,
          code,
          params: {
            user
          }
        }
      }));
    };
    return register ? client.createAccountBasic('new', 'password') : client.loginToken('token');
  }

  async function seed(client, label) {
    await client._db.updTopic({
      name: 'grpTest',
      private: {
        label
      }
    });
    await client._db.updUser('usrShared', {
      fn: label
    });
    await client._db.addMessage({
      topic: 'grpTest',
      seq: 1,
      content: label
    });
    await client._db.addDelLog('grpTest', label == 'A' ? 5 : 6, [{
      low: 2
    }]);
  }

  test('simultaneous users keep independent records, including after reload and logout', async () => {
    const a = tab();
    const b = tab({
      storage: new IndexedDBAdapter(provider)
    });
    await Promise.all([login(a, 'usrA'), login(b, 'usrB', 200, true)]);
    await Promise.all([seed(a, 'A'), seed(b, 'B')]);

    for (const label of ['A', 'B']) {
      const restored = tab();
      const topic = restored.getTopic('grpTest');
      restored.onLogin = jest.fn(() => {
        expect(topic.private.label).toBe(label);
      });
      await login(restored, 'usr' + label);
      expect(restored.onLogin).toHaveBeenCalled();
      expect(restored.getTopic('grpTest')).toBe(topic);
      expect((await restored._db.getUser('usrShared')).public.fn).toBe(label);
      expect((await restored._db.readMessages('grpTest'))[0].content).toBe(label);
      expect(await restored._db.maxDelId('grpTest')).toBe(label == 'A' ? 5 : 6);
      restored.dispose();
    }
    await a.clearStorage();
    expect(b._db.isReady()).toBe(true);
    expect((await b._db.readMessages('grpTest'))[0].content).toBe('B');
    const fresh = tab();
    await login(fresh, 'usrA');
    expect(fresh.isTopicCached('grpTest')).toBe(false);
  });

  test('does not open a cache on a challenge or failed login, or adopt unowned legacy data', async () => {
    const legacy = new IndexedDBAdapter(provider);
    await legacy.open();
    await legacy.putTopic({
      name: 'grpPrivate'
    });
    const client = tab();
    await client.initStorage();
    await login(client, 'usrA', 300);
    await expect(login(client, 'usrB', 401)).rejects.toThrow();
    expect(client._db.isReady()).toBe(false);
    await client.clearStorage();
    expect(await legacy.getTopic('grpPrivate')).toBeDefined();
    await client.initStorage();
    await login(client, 'usrA');
    expect(client.isTopicCached('grpPrivate')).toBe(false);
    expect(client._db.isReady()).toBe(true);
  });

  test('server, persistence and account changes do not reuse another cache', async () => {
    const a = tab();
    await login(a, 'usrA');
    await seed(a, 'A');
    const other = tab({
      host: 'other.example'
    });
    await login(other, 'usrA');
    expect(other.isTopicCached('grpTest')).toBe(false);
    const transient = tab({
      persist: false
    });
    await login(transient, 'usrB');
    expect(transient._db.isReady()).toBe(false);
    await transient.initStorage();
    expect(transient._db.isReady()).toBe(true);
    await transient.clearStorage();
    expect(a._db.isReady()).toBe(true);
    const old = a.getTopic('grpTest');
    await login(a, 'usrA');
    expect(a.getTopic('grpTest')).toBe(old);
    await login(a, 'usrB');
    expect(a.isTopicCached('grpTest')).toBe(false);
    expect(await a._db.readMessages('grpTest')).toEqual([]);
  });
});
