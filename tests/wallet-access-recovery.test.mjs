import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Keypair, Networks} from '@stellar/stellar-sdk';
import {
  WALLET_ACCESS_DENIED,
  WALLET_ACCESS_ERROR,
  WALLET_NOT_CONNECTED,
  assertWalletSubmissionAllowed,
  describeWalletAccessError,
  isWalletAccessDenied,
} from '../frontend/src/lib/wallet-access-recovery.mjs';
import {
  checkWallet,
  connectWithNetwork,
  getExistingWalletState,
  hasWalletOptIn,
  setWalletOptIn,
  signer,
} from '../frontend/src/lib/wallet.mjs';

const walletA = Keypair.random().publicKey();

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}

function makeDeps(handlers = {}) {
  const calls = {
    requestAccess: 0,
    getNetworkDetails: 0,
    getAddress: 0,
    signTransaction: 0,
    isConnected: 0,
    isAllowed: 0,
  };
  const wrap = (name, fallback) => async (...args) => {
    calls[name]++;
    const fn = handlers[name] || fallback;
    return fn(...args);
  };
  return {
    calls,
    deps: {
      requestAccess: wrap('requestAccess', async () => ({address: walletA})),
      getNetworkDetails: wrap('getNetworkDetails', async () => ({networkPassphrase: Networks.TESTNET})),
      getAddress: wrap('getAddress', async () => ({address: walletA})),
      isConnected: wrap('isConnected', async () => ({isConnected: true})),
      isAllowed: wrap('isAllowed', async () => ({isAllowed: true})),
      signTransaction: wrap('signTransaction', async xdr => ({signedTxXdr: xdr, signerAddress: walletA})),
    },
  };
}

test('successful wallet access returns the address and observed Testnet without submitting transactions', async () => {
  const {deps, calls} = makeDeps();
  const result = await connectWithNetwork(deps);
  assert.equal(result.address, walletA);
  assert.equal(result.observed.status, 'supported');
  assert.equal(result.observed.writable, true);
  assert.equal(calls.requestAccess, 1);
  assert.equal(calls.signTransaction, 0);
});

test('denied access produces an explicit error with recovery guidance and leaves read-only browsing available', async () => {
  const {deps, calls} = makeDeps({
    requestAccess: async () => ({error: 'User declined the Freighter connection request'}),
  });
  let error;
  await assert.rejects(() => connectWithNetwork(deps), err => {
    error = err;
    assert.equal(err.code, WALLET_ACCESS_DENIED);
    assert.equal(err.retryable, true);
    assert.match(err.message, /Freighter connection was declined or the extension is unavailable/);
    assert.match(err.message, /User declined the Freighter connection request/);
    assert.match(err.message, /read-only mode/);
    assert.match(err.message, /Retry Connect Freighter/);
    return true;
  });
  assert.ok(error);
  assert.equal(calls.requestAccess, 1);
  assert.equal(calls.getNetworkDetails, 0);
  assert.equal(calls.getAddress, 0);
  assert.equal(calls.signTransaction, 0);

  const recovery = describeWalletAccessError(error);
  assert.equal(recovery.status, 'denied');
  assert.equal(recovery.code, WALLET_ACCESS_DENIED);
  assert.match(recovery.title, /denied/i);
  assert.equal(recovery.canRetry, true);
  assert.equal(recovery.readOnlyBrowsing, true);
  assert.equal(recovery.retryLabel, 'Retry Connect Freighter');
  assert.equal(recovery.steps.length, 3);
  assert.match(recovery.steps.join(' '), /permissions/i);
  assert.match(recovery.steps.join(' '), /never submits a transaction/i);
});

test('denial variants and missing account addresses are classified explicitly without signing', async () => {
  const variants = [
    {error: 'User cancelled the request'},
    {error: {message: 'User rejected the request'}},
    {error: 'User denied site permission'},
    {error: 'NOT_ALLOWED'},
    {error: Object.assign(new Error('User declined'), {code: 'USER_DECLINED'})},
  ];
  for (const response of variants) {
    const {deps, calls} = makeDeps({requestAccess: async () => response});
    await assert.rejects(() => connectWithNetwork(deps), err => {
      assert.equal(err.code, WALLET_ACCESS_DENIED, `Expected denial for ${JSON.stringify(response)}`);
      assert.equal(isWalletAccessDenied(err), true);
      assert.match(err.message, /Retry Connect Freighter/);
      return true;
    });
    assert.equal(calls.requestAccess, 1);
    assert.equal(calls.signTransaction, 0);
  }

  for (const response of [{address: ''}, {address: null}]) {
    const {deps, calls} = makeDeps({requestAccess: async () => response});
    await assert.rejects(() => connectWithNetwork(deps), err => {
      assert.equal(err.code, WALLET_ACCESS_ERROR);
      assert.match(err.message, /did not return an account address/);
      assert.match(err.message, /Retry Connect Freighter/);
      return true;
    });
    assert.equal(calls.requestAccess, 1);
    assert.equal(calls.signTransaction, 0);
  }
});

test('missing extension and other connect failures remain explicit and retryable without denial classification', async () => {
  const {deps, calls} = makeDeps({
    requestAccess: async () => ({error: 'Freighter extension is not available'}),
  });
  let error;
  await assert.rejects(() => connectWithNetwork(deps), err => {
    error = err;
    assert.equal(err.code, WALLET_ACCESS_ERROR);
    assert.equal(err.retryable, true);
    assert.match(err.message, /Freighter extension is not available/);
    assert.match(err.message, /read-only mode/);
    return true;
  });
  assert.ok(error);
  assert.equal(isWalletAccessDenied(error), false);
  const recovery = describeWalletAccessError(error);
  assert.equal(recovery.status, 'error');
  assert.equal(recovery.canRetry, true);
  assert.equal(calls.signTransaction, 0);
});

test('explicit retry after denial requests access again and succeeds without submitting a transaction', async () => {
  let attempts = 0;
  const {deps, calls} = makeDeps({
    requestAccess: async () => {
      attempts++;
      if (attempts === 1) return {error: 'User declined the Freighter connection request'};
      return {address: walletA};
    },
  });
  await assert.rejects(() => connectWithNetwork(deps), err => err.code === WALLET_ACCESS_DENIED);
  assert.equal(attempts, 1);

  const connected = await connectWithNetwork(deps);
  assert.equal(connected.address, walletA);
  assert.equal(connected.observed.writable, true);
  assert.equal(calls.requestAccess, 2);
  assert.equal(calls.signTransaction, 0);
});

test('explicit retry that is denied or cancelled again never loops or signs', async () => {
  let attempts = 0;
  const {deps, calls} = makeDeps({
    requestAccess: async () => {
      attempts++;
      if (attempts === 1) return {error: 'User declined the Freighter connection request'};
      const err = new Error('User cancelled the Freighter connection request');
      err.code = 'USER_CANCELLED';
      throw err;
    },
  });
  await assert.rejects(() => connectWithNetwork(deps), err => err.code === WALLET_ACCESS_DENIED);
  await assert.rejects(() => connectWithNetwork(deps), err => err.code === WALLET_ACCESS_DENIED);
  assert.equal(calls.requestAccess, 2);
  assert.equal(calls.signTransaction, 0);
});

test('disconnected account cannot silently reconnect after denial and opt-in stays off', async () => {
  const storage = createStorage();
  setWalletOptIn(false, storage);
  assert.equal(hasWalletOptIn(storage), false);

  const {deps, calls} = makeDeps({
    requestAccess: async () => ({error: 'User declined the Freighter connection request'}),
    isConnected: async () => ({isConnected: false}),
  });
  await assert.rejects(() => connectWithNetwork(deps), err => err.code === WALLET_ACCESS_DENIED);
  assert.equal(hasWalletOptIn(storage), false);

  const notConnected = await getExistingWalletState(deps);
  assert.equal(notConnected.address, null);
  assert.equal(calls.requestAccess, 1);

  const notAllowed = await getExistingWalletState({...deps, isConnected: async () => ({isConnected: true}), isAllowed: async () => ({isAllowed: false})});
  assert.equal(notAllowed.address, null);
  assert.equal(calls.requestAccess, 1);

  const optedIn = createStorage();
  setWalletOptIn(true, optedIn);
  assert.equal(hasWalletOptIn(optedIn), true);
  setWalletOptIn(false, optedIn);
  assert.equal(hasWalletOptIn(optedIn), false);
});

test('wallet-dependent submission is blocked when disconnected or denied', async () => {
  assert.throws(
    () => assertWalletSubmissionAllowed({address: '', walletAccessError: null}),
    err => err.code === WALLET_NOT_CONNECTED && /Connect Freighter first/.test(err.message),
  );
  const denied = describeWalletAccessError(new Error('User declined the Freighter connection request'));
  assert.throws(
    () => assertWalletSubmissionAllowed({address: '', walletAccessError: denied}),
    err => err.code === WALLET_ACCESS_DENIED && /denied/i.test(err.message),
  );
  assert.equal(assertWalletSubmissionAllowed({address: walletA, walletAccessError: null}), true);

  const {deps, calls} = makeDeps();
  await assert.rejects(() => checkWallet('', deps), err => err.code === 'WALLET_NOT_CONNECTED');

  const deniedSigner = signer(walletA, {
    getAddress: async () => ({error: 'User declined the Freighter connection request'}),
    getNetworkDetails: deps.getNetworkDetails,
    signTransaction: deps.signTransaction,
  });
  await assert.rejects(() => deniedSigner('TEST_XDR', Networks.TESTNET), err => err.code === 'WALLET_ACCOUNT_CHANGED');
  assert.equal(calls.signTransaction, 0);

  const emptyAddressSigner = signer(walletA, {
    getAddress: async () => ({address: ''}),
    getNetworkDetails: deps.getNetworkDetails,
    signTransaction: deps.signTransaction,
  });
  await assert.rejects(() => emptyAddressSigner('TEST_XDR', Networks.TESTNET), err => err.code === 'WALLET_ACCOUNT_CHANGED');
  assert.equal(calls.signTransaction, 0);
});

test('App renders explicit denial recovery with user-driven retry and guards every submission path', () => {
  const app = readFileSync(new URL('../frontend/src/App.jsx', import.meta.url), 'utf8');
  assert.match(app, /walletAccessError && \(/);
  assert.match(app, /role="alert"/);
  assert.match(app, /aria-labelledby="wallet-recovery-title"/);
  assert.match(app, /\{walletAccessError\.title\}/);
  assert.match(app, /\{walletAccessError\.message\}/);
  assert.match(app, /\{walletAccessError\.steps\.map/);
  assert.match(app, /\{walletAccessError\.retryLabel\}/);
  assert.match(app, /Continue browsing/);
  assert.match(app, /onClick=\{\(\) => runAction\(connectWallet\)\}/);
  assert.match(app, /describeWalletAccessError\(error\)/);
  assert.match(app, /if \(error\?\.retryable \|\| error\?\.code === 'WALLET_ACCESS_DENIED'\)/);
  assert.match(app, /setWalletOptIn\(true\)/);
  assert.match(app, /if \(address \|\| !hasWalletOptIn\(\)\) return;/);
  assert.match(app, /const request = \+\+walletRequest\.current;/);
  assert.match(app, /walletRequest\.current === request && existing\.address/);
  assert.match(app, /if \(request !== walletRequest\.current\) return;/);
  assert.equal((app.match(/assertWalletSubmissionAllowed\(\{address, walletAccessError\}\)/g) || []).length, 4);
  assert.doesNotMatch(app, /setInterval\([^)]*connectWallet/);
  assert.doesNotMatch(app, /useEffect\(\(\) => \{\s*connectWallet/);
});
