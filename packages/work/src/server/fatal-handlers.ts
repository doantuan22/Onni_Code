import type { EventEmitter } from 'node:events';

export interface ServeFatalDeps {
  flushStore: () => void;
  shutdown: () => Promise<unknown>;
  log?: (message: string, error: unknown) => void;
  exit?: (code: number) => void;
  timeoutMs?: number;
  processEvents?: EventEmitter;
}

const DEFAULT_FATAL_CLEANUP_MS = 2_000;

/**
 * Register fail-closed `uncaughtException` and `unhandledRejection` handlers
 * for `serveCommand`: log the error, flush the run store once, attempt a
 * short bounded cleanup, and exit non-zero without ever continuing.
 */
export function registerServeFatalHandlers(deps: ServeFatalDeps): () => void {
  const target = deps.processEvents ?? process;
  const log = deps.log ?? ((message: string, error: unknown) => console.error(message, error));
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const timeoutMs = deps.timeoutMs ?? DEFAULT_FATAL_CLEANUP_MS;
  let handling = false;

  const handleFatal = (kind: 'uncaughtException' | 'unhandledRejection', error: unknown) => {
    if (handling) {
      exit(1);
      return;
    }
    handling = true;
    try {
      log(`onni: fatal ${kind}`, error);
    } catch {
      // A broken stderr must not block flushing or exiting.
    }
    try {
      deps.flushStore();
    } catch {
      // Best-effort flush before exit.
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    });
    void Promise.race([
      Promise.resolve().then(() => deps.shutdown()).catch(() => {}),
      timeout,
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      exit(1);
    });
  };

  const onUncaughtException = (error: unknown) => handleFatal('uncaughtException', error);
  const onUnhandledRejection = (reason: unknown) => handleFatal('unhandledRejection', reason);

  target.on('uncaughtException', onUncaughtException);
  target.on('unhandledRejection', onUnhandledRejection);

  return () => {
    target.off('uncaughtException', onUncaughtException);
    target.off('unhandledRejection', onUnhandledRejection);
  };
}
