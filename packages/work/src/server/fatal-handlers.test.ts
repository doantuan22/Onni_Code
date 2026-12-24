import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { registerServeFatalHandlers } from './fatal-handlers.ts';

describe('registerServeFatalHandlers (Gap 6)', () => {
  it('logs, flushes once, awaits shutdown, and exits non-zero on uncaughtException', async () => {
    const emitter = new EventEmitter();
    const flushStore = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    const exit = vi.fn();

    const dispose = registerServeFatalHandlers({
      processEvents: emitter,
      flushStore,
      shutdown,
      log,
      exit,
      timeoutMs: 200,
    });
    try {
      const boom = new Error('boom');
      emitter.emit('uncaughtException', boom);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(log).toHaveBeenCalledWith('onni: fatal uncaughtException', boom);
      expect(flushStore).toHaveBeenCalledTimes(1);
      expect(shutdown).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it('logs, flushes once, awaits shutdown, and exits non-zero on unhandledRejection', async () => {
    const emitter = new EventEmitter();
    const flushStore = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const log = vi.fn();
    const exit = vi.fn();

    const dispose = registerServeFatalHandlers({
      processEvents: emitter,
      flushStore,
      shutdown,
      log,
      exit,
      timeoutMs: 200,
    });
    try {
      const reason = new Error('floating rejection');
      emitter.emit('unhandledRejection', reason);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(log).toHaveBeenCalledWith('onni: fatal unhandledRejection', reason);
      expect(flushStore).toHaveBeenCalledTimes(1);
      expect(shutdown).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it('bounds cleanup with a timeout and never double-flushes on re-entrant fatal events', async () => {
    const emitter = new EventEmitter();
    const flushStore = vi.fn();
    const shutdown = vi.fn(() => new Promise<void>(() => {}));
    const log = vi.fn();
    const exit = vi.fn();

    const dispose = registerServeFatalHandlers({
      processEvents: emitter,
      flushStore,
      shutdown,
      log,
      exit,
      timeoutMs: 30,
    });
    try {
      emitter.emit('uncaughtException', new Error('first'));
      emitter.emit('unhandledRejection', new Error('second'));
      expect(flushStore).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(2));
    } finally {
      dispose();
    }
  });
});
