export const WALLET_ACCESS_DENIED = 'WALLET_ACCESS_DENIED';
export const WALLET_ACCESS_ERROR = 'WALLET_ACCESS_ERROR';
export const WALLET_NOT_CONNECTED = 'WALLET_NOT_CONNECTED';

export const WALLET_ACCESS_RECOVERY_STEPS = Object.freeze([
  'Open Freighter, unlock it, and check site permissions allow RevMarket to share your public Stellar address.',
  'Keep Freighter on Test Net (Stellar Testnet) for transactions; other networks remain read-only.',
  'Select "Retry Connect Freighter" when you are ready. Retry only requests wallet access and never submits a transaction.',
]);

const DENIED_CODES = new Set([
  WALLET_ACCESS_DENIED,
  'USER_DECLINED',
  'USER_REJECTED',
  'USER_CANCELLED',
  'USER_CANCELED',
  'NOT_ALLOWED',
  'ACCESS_DENIED',
  'PERMISSION_DENIED',
]);

const DENIED_DETAIL = /declin|deni|reject|cancel|not[\s_]+allowed|permission/i;

function errorDetail(error) {
  if (typeof error === 'string') return error.trim();
  if (typeof error?.message === 'string' && error.message.trim()) return error.message.trim();
  if (typeof error?.error === 'string' && error.error.trim()) return error.error.trim();
  if (typeof error?.code === 'string' && error.code.trim()) return error.code.trim();
  return '';
}

export function isWalletAccessDenied(error) {
  if (!error) return false;
  if (typeof error === 'object') {
    if (error.code === WALLET_ACCESS_ERROR) return false;
    if (DENIED_CODES.has(String(error.code || '').toUpperCase())) return true;
  }
  const detail = errorDetail(error);
  if (DENIED_CODES.has(detail.toUpperCase())) return true;
  return DENIED_DETAIL.test(detail);
}

export function buildWalletAccessError(error) {
  const detail = errorDetail(error) || 'Freighter did not return an account';
  const denied = isWalletAccessDenied(error);
  const err = new Error(
    denied
      ? `Freighter connection was declined or the extension is unavailable: ${detail}. Wallet access was denied. You can keep browsing in read-only mode; no transaction was submitted. Check Freighter permissions, then select "Retry Connect Freighter" to try again.`
      : `Freighter connection was declined or the extension is unavailable: ${detail}. You can keep browsing in read-only mode and select "Retry Connect Freighter" to try again.`,
  );
  err.code = denied ? WALLET_ACCESS_DENIED : WALLET_ACCESS_ERROR;
  err.retryable = true;
  return err;
}

export function describeWalletAccessError(error) {
  const denied = isWalletAccessDenied(error);
  return Object.freeze({
    status: denied ? 'denied' : 'error',
    code: denied ? WALLET_ACCESS_DENIED : WALLET_ACCESS_ERROR,
    title: denied ? 'Freighter access was denied' : 'Could not connect to Freighter',
    message: error?.message || buildWalletAccessError(error).message,
    steps: WALLET_ACCESS_RECOVERY_STEPS,
    retryLabel: 'Retry Connect Freighter',
    canRetry: true,
    readOnlyBrowsing: true,
  });
}

export function assertWalletSubmissionAllowed({address, walletAccessError = null} = {}) {
  if (walletAccessError?.code === WALLET_ACCESS_DENIED) {
    const err = new Error('Wallet access was denied. Public browsing remains available; reconnect Freighter explicitly before submitting transactions.');
    err.code = WALLET_ACCESS_DENIED;
    throw err;
  }
  if (!address) {
    const err = new Error('Connect Freighter first');
    err.code = WALLET_NOT_CONNECTED;
    throw err;
  }
  return true;
}
