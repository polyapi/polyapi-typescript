/// <reference types="jest" />
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

type Qnats = {
  isShuttingDown: () => boolean;
  loadQnats: () => unknown;
};

const source = readFileSync(join(__dirname, '..', 'templates', 'qnats.js'), 'utf8');

const loadTemplate = () => {
  const close = jest.fn().mockResolvedValue(undefined);
  const process = Object.assign(new EventEmitter(), {
    env: { NATS_URL: 'nats://127.0.0.1:4222' },
  });
  const requireQnats = jest.fn(() => ({
    NatsConnection: class {
      close = close;
    },
    QueueConsumer: class {},
    QueueProducer: class {},
    LockManager: class {},
  }));
  const module = { exports: {} as Qnats };

  runInNewContext(source, { module, process, require: requireQnats }, 'qnats.js');
  return { qnats: module.exports, process, requireQnats, close };
};

describe.each(['SIGTERM', 'SIGINT'])('qnats shutdown via %s', (signal) => {
  test('shuts down before queues or locks are initialized', () => {
    const { qnats, process, requireQnats } = loadTemplate();

    expect(process.emit(signal)).toBe(true);
    expect(qnats.isShuttingDown()).toBe(true);
    expect(qnats.loadQnats).toThrow(/shutting down/);
    expect(requireQnats).not.toHaveBeenCalled();
  });

  test('drains an initialized connection', () => {
    const { qnats, process, close } = loadTemplate();
    qnats.loadQnats();

    expect(process.emit(signal)).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(true);
  });
});
