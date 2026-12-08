/// <reference types="jest" />

jest.mock('../templates/qnats', () => {
  const state = {
    lockManager: {
      acquire: jest.fn(),
      isLocked: jest.fn(),
      renew: jest.fn(),
    },
    events: {
      publish: jest.fn(),
      list: jest.fn(),
      get: jest.fn(),
      retry: jest.fn(),
    },
  };
  return {
    isShuttingDown: () => false,
    loadQnats: () => ({
      lockManager: state.lockManager,
      queueProducer: { events: state.events },
    }),
    state,
  };
});

jest.mock('../templates/http', () => {
  const state = { post: jest.fn() };
  return {
    http: { post: (...args: unknown[]) => state.post(...args) },
    scrubKeys: (err: unknown) => {
      throw err;
    },
    state,
  };
}, { virtual: true });

// Generated next to the templates by `poly generate`. The client requires them
// at load time, and this suite only constructs the classes directly.
jest.mock('../templates/loxi/locks', () => ({ locks: [] }), { virtual: true });
jest.mock('../templates/que/queues', () => ({ queues: [] }), { virtual: true });

const qnatsMock = jest.requireMock('../templates/qnats') as {
  state: {
    lockManager: { acquire: jest.Mock; isLocked: jest.Mock; renew: jest.Mock };
    events: { publish: jest.Mock; list: jest.Mock; get: jest.Mock; retry: jest.Mock };
  };
};
const httpMock = jest.requireMock('../templates/http') as { state: { post: jest.Mock } };

const { LockManagerQnats } = require('../templates/loxi') as {
  LockManagerQnats: new (...args: unknown[]) => {
    acquire: () => Promise<unknown>;
    renew: (sessionId: string) => Promise<unknown>;
  };
};
const { QueueQnats } = require('../templates/que') as {
  QueueQnats: new (...args: unknown[]) => {
    publish: (payload: unknown, headers?: Record<string, string>) => Promise<unknown>;
    list: (pagination?: { page?: number; pageSize?: number }, fromDLQ?: boolean) => Promise<unknown>;
    retry: (eventId: string, fromDLQ?: boolean) => Promise<unknown>;
  };
};

const lock = () =>
  new LockManagerQnats('id', 'rooms.door', 'stream', 'lock', 45, true, 4, 'client', {});

const queue = (durability: string, serverFunctionId: string | null = null) =>
  new QueueQnats(
    'id',
    'events.orders',
    'stream',
    'queue',
    false,
    true,
    true,
    durability,
    serverFunctionId,
    'client',
    { executionId: 'exec-1' },
  );

describe('lock client', () => {
  test('acquire takes the lock with the lock settings and returns false when it is held', async () => {
    const session = { getSessionId: () => 'sess' };
    qnatsMock.state.lockManager.acquire.mockResolvedValueOnce(session);
    const held = lock();

    await expect(held.acquire()).resolves.toBe(session);
    expect(qnatsMock.state.lockManager.acquire).toHaveBeenCalledWith('stream', 'lock', {
      holdTimeout: 45,
      renewable: true,
      capacity: 4,
    });
    expect(qnatsMock.state.lockManager.isLocked).not.toHaveBeenCalled();

    qnatsMock.state.lockManager.acquire.mockRejectedValueOnce(new Error("Cannot acquire lock 'lock'."));
    await expect(held.acquire()).resolves.toBe(false);

    qnatsMock.state.lockManager.acquire.mockRejectedValueOnce(new Error('nats down'));
    await expect(held.acquire()).rejects.toThrow('nats down');
  });

  test('renew(sessionId) delegates to the library', async () => {
    const session = { getSessionId: () => 'sess-1' };
    qnatsMock.state.lockManager.renew.mockResolvedValueOnce(session);
    await expect(lock().renew('sess-1')).resolves.toBe(session);
    expect(qnatsMock.state.lockManager.renew).toHaveBeenCalledWith('stream', 'lock', 'sess-1');
  });

  test('renew rejects a lock that is not renewable', async () => {
    const fixed = new LockManagerQnats('id', 'rooms.door', 'stream', 'lock', 45, false, 1, 'client', {});
    expect(() => fixed.renew('sess-1')).toThrow('not renewable');
    expect(qnatsMock.state.lockManager.renew).not.toHaveBeenCalled();
  });
});

describe('queue client', () => {
  test('publish without a server function goes to NATS and passes durability through', async () => {
    const published = { eventId: 'evt' };
    qnatsMock.state.events.publish.mockResolvedValue(published);

    await expect(queue('HIGH').publish({ n: 1 }, { a: 'b' })).resolves.toBe(published);
    expect(qnatsMock.state.events.publish).toHaveBeenCalledWith('stream', 'queue', { n: 1 }, {
      headers: { a: 'b' },
      compress: true,
      checksum: true,
      durability: 'HIGH',
    });
    expect(httpMock.state.post).not.toHaveBeenCalled();
  });

  test('list passes fromDLQ through to qnats', async () => {
    qnatsMock.state.events.list.mockResolvedValue({ results: [] });
    await queue('STANDARD').list({ page: 2 }, true);
    expect(qnatsMock.state.events.list).toHaveBeenCalledWith('stream', 'queue', { page: 2 }, true);
  });

  test('publish and retry use the queue API when a server function is attached', async () => {
    httpMock.state.post.mockResolvedValueOnce({ data: { id: 'evt-9', status: 'ready' } });
    const attached = queue('HIGH', 'fn-1');

    await expect(attached.publish({ n: 1 }, { 'x-trace': '1' })).resolves.toEqual({ eventId: 'evt-9' });
    expect(qnatsMock.state.events.publish).not.toHaveBeenCalled();
    expect(httpMock.state.post).toHaveBeenCalledWith(
      '/queues/id/events?clientId=client',
      { n: 1 },
      {
        headers: {
          'x-trace': '1',
          'x-poly-execution-id': 'exec-1',
          'content-type': 'application/json',
        },
      },
    );

    httpMock.state.post.mockResolvedValueOnce({ data: '' });
    await attached.retry('evt-1', false);
    expect(httpMock.state.post).toHaveBeenLastCalledWith(
      '/queues/id/events/evt-1/retry?clientId=client',
      undefined,
      { headers: { 'x-poly-execution-id': 'exec-1' } },
    );

    httpMock.state.post.mockResolvedValueOnce({ data: '' });
    await attached.retry('evt-2', true);
    expect(httpMock.state.post).toHaveBeenLastCalledWith(
      '/queues/id/dlq/evt-2/retry?clientId=client',
      undefined,
      { headers: { 'x-poly-execution-id': 'exec-1' } },
    );
    expect(qnatsMock.state.events.retry).not.toHaveBeenCalled();
  });
});
