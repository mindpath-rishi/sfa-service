const MAX_ATTEMPTS = 5;

const isTransient = (error: any): boolean =>
  error?.hasErrorLabel?.('TransientTransactionError') === true ||
  error?.code === 112; // WriteConflict

/**
 * Runs a whole transaction again when MongoDB aborted it because another one
 * changed the same document first. `run` must open its own transaction and
 * have no effect outside it.
 */
export async function retryOnWriteConflict<R>(
  run: () => Promise<R>,
): Promise<R> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isTransient(error)) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, 20 * attempt + Math.random() * 30),
      );
    }
  }
}
