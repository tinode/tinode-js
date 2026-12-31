import {
  IDBFactory,
  IDBKeyRange
} from 'fake-indexeddb';
import {
  Tinode,
  MemoryAdapter,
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

  test.each(['disabled', 'unavailable', 'custom'])('isolates accounts with %s storage', async mode => {
    Tinode.setDatabaseProvider(null);
    const storage = mode === 'custom' ? new MemoryAdapter() : mode === 'disabled' ? null : undefined;
    const client = tab({
      storage,
      persist: false
    });
    const name = 'grpPrivate';
    const topic = client.getTopic(name);
    await login(client, 'usrA');
    topic._cachePutUser('usrFriend', {
      public: {
        fn: 'Private'
      }
    });
    topic.publishDraft(topic.createMessage('private A'), new Promise(() => {}));
    if (storage) {
      expect(await client._db.readMessages(name)).toHaveLength(1);
    }
    client._connection.onDisconnect(new Error('offline'));
    await login(client, 'usrA');
    expect(client.getTopic(name)).toBe(topic);
    client._connection.onDisconnect(new Error('offline'));
    await login(client, 'usrB');
    expect(client.isTopicCached(name)).toBe(false);
    const fresh = client.getTopic(name);
    expect(fresh.messageCount()).toBe(0);
    expect(fresh._cacheGetUser('usrFriend')).toBeUndefined();
    expect(() => topic.getMeta({})).toThrow(/account changed/i);
    await client.initStorage();
    expect(await client._db.readMessages(name)).toEqual([]);
    await client.clearStorage();
    if (storage) {
      await storage.open();
      expect(await storage.readMessages(name, {
        since: 0,
        before: Number.MAX_SAFE_INTEGER
      })).toHaveLength(1);
    }
    client.dispose();
  });

  test('the same user ID on a different server gets a fresh in-memory cache', async () => {
    const client = tab({
      storage: null
    });
    await login(client, 'usrA');
    const topic = client.getTopic('grpPrivate');
    client._connection.onDisconnect(new Error('offline'));
    client._connection.host = 'other.example';
    await login(client, 'usrA');
    expect(client.isTopicCached(topic.name)).toBe(false);
    expect(() => topic.getMeta({})).toThrow(/account changed/i);
    client.dispose();
  });

  test('a topic retained across account changes cannot access the new account', async () => {
    const client = tab();
    const name = 'grpTest';
    const pending = new Promise(() => {});
    await login(client, 'usrA');
    const old = client.getTopic(name);
    const first = old.createMessage('A');
    old.publishDraft(first, pending);
    await client._db.readMessages(name);
    client._connection.onDisconnect(new Error('offline'));
    await login(client, 'usrB');
    const current = client.getTopic(name);
    const second = current.createMessage('B');
    current.publishDraft(second, pending);
    expect(second.seq).toBe(first.seq);
    expect(() => old.flushMessage(first.seq)).toThrow(/account changed/i);
    expect(() => old._cacheDelSelf()).toThrow(/account changed/i);
    expect(() => old.getMeta({})).toThrow(/account changed/i);
    expect(client.getTopic(name)).toBe(current);
    expect(await client._db.readMessages(name)).toMatchObject([{
      content: 'B'
    }]);
    client.dispose();
  });

  test.each([false, true])('a reused draft ID survives reload (legacy deletion log: %s)', async legacy => {
    const name = 'grpTest';
    const pending = new Promise(() => {});
    const first = tab();
    await login(first, 'usrA');
    const topic = first.getTopic(name);
    topic._attached = true;
    const old = topic.createMessage('discarded');
    topic.publishDraft(old, pending);
    await topic.delMessagesList([old.seq], true);
    expect(await first._db.readMessages(name)).toEqual([]);
    if (legacy) {
      // Older SDKs persisted a deletion marker even for a purely local draft.
      await first._db.addDelLog(name, 0, [{
        low: old.seq
      }]);
    }
    first.dispose();

    const second = tab();
    await login(second, 'usrA');
    const replacement = second.getTopic(name).createMessage('replacement');
    second.getTopic(name).publishDraft(replacement, pending);
    expect(replacement.seq).toBe(old.seq);
    await second._db.readMessages(name);
    second.dispose();

    const third = tab();
    await login(third, 'usrA');
    const queued = [];
    third.getTopic(name).queuedMessages(msg => queued.push(msg.content));
    expect(queued).toEqual(['replacement']);
    if (!legacy) {
      expect(await third._db.readDelLog(name)).toEqual([]);
    }
    third.dispose();
  });

  test('mixed deletion records only server messages and removes drafts locally', async () => {
    const client = tab();
    await login(client, 'usrA');
    const topic = client.getTopic('grpTest');
    topic._attached = true;
    const draft = topic.createMessage('local');
    topic.publishDraft(draft, new Promise(() => {}));
    client.delMessages = jest.fn().mockResolvedValue({
      params: {
        del: 7
      }
    });
    await topic.delMessagesList([42, draft.seq], true);
    expect(client.delMessages).toHaveBeenCalledWith(topic.name, [{
      low: 42
    }], true);
    expect(topic.findMessage(draft.seq)).toBeUndefined();
    expect(topic.findMessage(42)._deleted).toBe(true);
    expect(await client._db.readDelLog(topic.name)).toEqual([{
      low: 42,
      hi: 43
    }]);
    expect(await client._db.maxDelId(topic.name)).toBe(7);
    client.dispose();
  });

  test('restoring pending drafts advances the next local ID without overwriting them', async () => {
    const name = 'grpTest';
    const pending = new Promise(() => {});
    const first = tab();
    await login(first, 'usrA');
    const original = first.getTopic(name);
    await first._db.updTopic(original);
    const drafts = ['one', 'two'].map(text => original.createMessage(text));
    drafts.forEach(draft => original.publishDraft(draft, pending));
    // Wait for the queued writes before reopening the same account.
    await first._db.readMessages(name);
    first.dispose();

    const next = tab();
    await login(next, 'usrA');
    const restored = next.getTopic(name);
    expect(restored.findMessage(drafts[0].seq).content).toBe('one');
    expect(restored.maxMsgSeq()).toBe(0);
    expect(restored.minMsgSeq()).toBe(0);
    expect(restored.startMetaQuery().withLaterData().build().data?.since).toBeUndefined();
    expect(restored.startMetaQuery().withEarlierData().build().data?.before).toBeUndefined();
    const newest = restored.createMessage('three');
    restored.publishDraft(newest, pending);
    expect(newest.seq).toBe(drafts[1].seq + 1);
    expect((await next._db.readMessages(name)).map(msg => msg.content)).toEqual(['three', 'two', 'one']);
    restored.swapMessageId(newest, 42);
    expect((await next._db.readMessages(name)).map(msg => msg.content)).toEqual(['two', 'one', 'three']);
    next.dispose();
  });

  test('enabling persistence after login restores drafts before allocating new IDs', async () => {
    const name = 'grpTest';
    const pending = new Promise(() => {});
    const saved = tab();
    await login(saved, 'usrA');
    const original = saved.getTopic(name);
    await saved._db.updTopic(original);
    await saved._db.addMessage({
      topic: name,
      seq: 42,
      content: 'server'
    });
    const first = original.createMessage('saved');
    original.publishDraft(first, pending);
    await saved._db.readMessages(name);
    saved.dispose();

    const client = tab({
      persist: false
    });
    await login(client, 'usrA');
    const topic = client.getTopic(name);
    await Promise.all([client.initStorage(), client.initStorage()]);
    expect(topic.startMetaQuery().withLaterData(24).build().data.since).toBe(43);
    expect(topic.startMetaQuery().withEarlierData(24).build().data.before).toBe(42);
    expect(topic.findMessage(first.seq)).toMatchObject({
      content: 'saved'
    });
    const next = topic.createMessage('new');
    topic.publishDraft(next, pending);
    expect(next.seq).toBe(first.seq + 1);
    expect((await client._db.readMessages(name)).map(msg => msg.content)).toEqual(['new', 'saved', 'server']);
    client.dispose();
  });

  test('enabling storage preserves live drafts and metadata when a saved draft has the same ID', async () => {
    const name = 'grpTest';
    const pending = new Promise(() => {});
    const saved = tab();
    await login(saved, 'usrA');
    const original = saved.getTopic(name);
    const first = original.createMessage('saved');
    original.publishDraft(first, pending);
    await saved._db.readMessages(name);
    saved.dispose();

    const client = tab({
      persist: false
    });
    await login(client, 'usrA');
    const topic = client.getTopic(name);
    topic._processMetaDesc({
      public: {
        fn: 'Live'
      }
    });
    const live = topic.createMessage('live');
    topic.publishDraft(live, pending);
    const other = client.getTopic('grpOther');
    other.publishDraft(other.createMessage('other'), pending);
    expect(live.seq).toBe(first.seq);
    await client.initStorage();
    expect(topic.public.fn).toBe('Live');
    expect(topic.findMessage(first.seq)).toMatchObject({
      content: 'saved'
    });
    expect(topic.findMessage(live.seq)).toBe(live);
    expect(await client._db.readMessages('grpOther')).toMatchObject([{
      content: 'other'
    }]);
    const next = topic.createMessage('new');
    topic.publishDraft(next, pending);
    expect((await client._db.readMessages(name)).map(msg => msg.content)).toEqual(['new', 'live', 'saved']);
    client.dispose();
  });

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

  test('same-account tabs preserve a concurrent read update and deletion marker', async () => {
    const a = tab();
    const b = tab();
    await Promise.all([login(a, 'usrA'), login(b, 'usrA')]);
    const name = 'grpTest';
    await a._db.updTopic({
      name,
      read: 1
    });
    await Promise.all([
      a._db.updTopic({
        name,
        read: 7
      }),
      b._db.markTopicAsDeleted(name, true)
    ]);
    expect(await a._db.mapTopics()).toEqual([{
      name,
      read: 7,
      _deleted: true
    }]);
    await a._db.markTopicAsDeleted('missing', true);
    expect(await b._db.mapTopics()).toHaveLength(1);
  });

  test('a stale topic snapshot cannot undo deletion but resubscribing can', async () => {
    const a = tab();
    const b = tab();
    const name = 'grpTest';
    await login(a, 'usrA');
    await a._db.updTopic(a.getTopic(name));
    await login(b, 'usrA');
    const stale = b.getTopic(name);
    await a._db.markTopicAsDeleted(name, true);
    stale.read = 7;
    await b._db.updTopic(stale);
    expect(await a._db.mapTopics()).toMatchObject([{
      _deleted: true,
      read: 7
    }]);
    b.subscribe = jest.fn().mockResolvedValue({
      code: 200,
      topic: name
    });
    await stale.subscribe();
    expect(await b._db.mapTopics()).toMatchObject([{
      _deleted: false
    }]);
    a.dispose();
    b.dispose();
  });

  test('a server subscription update restores a deleted contact across reloads', async () => {
    const client = tab();
    const name = 'grpTest';
    await login(client, 'usrA');
    await client._db.updTopic(client.getTopic(name));
    const me = client.getMeTopic();
    me._routePres({
      what: 'gone',
      src: name
    });
    expect(await client._db.mapTopics()).toMatchObject([{
      _deleted: true
    }]);
    me._processMetaSubs([{
      topic: name,
      seq: 5
    }]);
    expect(await client._db.mapTopics()).toMatchObject([{
      _deleted: false,
      seq: 5
    }]);
    client.dispose();
    const restored = tab();
    await login(restored, 'usrA');
    expect(restored.getTopic(name)).toMatchObject({
      _deleted: false,
      seq: 5
    });
    restored.dispose();
  });

  test('same-account tabs merge independent topic and subscription changes', async () => {
    const a = tab();
    const b = tab();
    await Promise.all([login(a, 'usrA'), login(b, 'usrA')]);
    const name = 'grpTest';
    await Promise.all([
      a._db.updTopic({
        name,
        public: {
          fn: 'Group'
        }
      }),
      b._db.updTopic({
        name,
        private: {
          comment: 'Personal'
        }
      })
    ]);
    await Promise.all([
      a._db.updSubscription(name, 'usrB', {
        read: 7
      }),
      b._db.updSubscription(name, 'usrB', {
        mode: 'JRWP'
      })
    ]);
    expect(await a._db.mapSubscriptions(name)).toMatchObject([{
      read: 7,
      mode: 'JRWP'
    }]);
    expect(await b._db.mapTopics()).toEqual([{
      name,
      public: {
        fn: 'Group'
      },
      private: {
        comment: 'Personal'
      }
    }]);
  });

  test('a stale tab cannot roll back newer counters when saving metadata', async () => {
    const a = tab();
    const b = tab();
    await Promise.all([login(a, 'usrA'), login(b, 'usrA')]);
    const name = 'grpTest';
    const recent = {
      read: 7,
      recv: 8,
      seq: 9,
      clear: 4
    };
    const stale = {
      read: 1,
      recv: 2,
      seq: 3,
      clear: 0
    };
    await a._db.updTopic({
      name,
      ...recent
    });
    await b._db.updTopic({
      name,
      ...stale,
      public: {
        fn: 'Renamed'
      }
    });
    await a._db.updSubscription(name, 'usrB', recent);
    await b._db.updSubscription(name, 'usrB', {
      ...stale,
      mode: 'JR'
    });
    expect(await a._db.mapTopics()).toEqual([{
      name,
      ...recent,
      public: {
        fn: 'Renamed'
      }
    }]);
    expect(await a._db.mapSubscriptions(name)).toMatchObject([{
      read: 7,
      recv: 8,
      clear: 4,
      mode: 'JR'
    }]);
  });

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

  test('logging out of a temporary session leaves the saved account intact', async () => {
    const saved = tab();
    await login(saved, 'usrA');
    await seed(saved, 'A');
    saved.dispose();
    const temporary = tab({
      persist: false
    });
    await login(temporary, 'usrA');
    expect(temporary.isTopicCached('grpTest')).toBe(false);
    await temporary.clearStorage();
    temporary.dispose();
    const restored = tab();
    await login(restored, 'usrA');
    expect(restored.getTopic('grpTest').private).toEqual({
      label: 'A'
    });
    restored.dispose();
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
