// Stop waiting for SDK or credential calls that do not accept an AbortSignal.
export async function waitForConnectionOperation(operation, signal) {
  if (!signal) return operation();
  signal.throwIfAborted();
  let onAbort;
  const abort = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }), abort]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
