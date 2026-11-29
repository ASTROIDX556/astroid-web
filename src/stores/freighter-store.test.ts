import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyFreighterError,
  FREIGHTER_MAX_RETRIES,
  FREIGHTER_PERSIST_KEY,
  type FreighterApi,
  FreighterError,
  mergePersistedFreighterState,
  partializeFreighterState,
  selectFreighterIsConnected,
  __setFreighterLoaderForTests,
  __setFreighterMockModeForTests,
  __setFreighterTimeoutForTests,
  STELLAR_NETWORKS,
  useFreighterStore,
} from './freighter-store';
import { getFreighterRecovery } from '../features/wallet/freighterErrorRecovery';
import {
  fetchStellarWithFailover,
  normalizeEndpointUrl,
  resolveStellarEndpoints,
  StellarAccountNotFoundError,
  StellarEndpointFailoverError,
  StellarRequestAbortedError,
  useStellarEndpointStore,
  type StellarEndpoint,
} from './stellar-endpoint-store';

const validPublicKey = `G${'A'.repeat(55)}`;
const testnetPassphrase = STELLAR_NETWORKS.testnet.passphrase;
const userRejected = { code: -4, message: 'The user rejected this request.' };

/** Puts the store back to a pristine disconnected state with a fake extension. */
function resetStore(api: FreighterApi | null = null): void {
  __setFreighterLoaderForTests(
    api ? async () => api : async () => Promise.reject(new Error('Cannot find module @stellar/freighter-api')),
  );
  useFreighterStore.setState({
    status: 'disconnected',
    isInstalled: false,
    publicKey: null,
    network: null,
    networkPassphrase: null,
    targetNetwork: 'testnet',
    isSwitching: false,
    isSigning: false,
    error: null,
    errorCode: null,
    retryCount: 0,
  });
}

/** A healthy, unlocked Freighter on testnet that approves everything. */
function healthyApi(overrides: Partial<FreighterApi> = {}): FreighterApi {
  return {
    isConnected: async () => ({ isConnected: true }),
    setAllowed: async () => ({ isAllowed: true }),
    getAddress: async () => ({ address: validPublicKey }),
    getNetwork: async () => ({ network: 'TESTNET', networkPassphrase: testnetPassphrase }),
    signTransaction: async () => ({ signedTxXdr: 'SIGNED_XDR' }),
    ...overrides,
  };
}

function markConnected(): void {
  useFreighterStore.setState({
    status: 'connected',
    isInstalled: true,
    publicKey: validPublicKey,
    network: 'TESTNET',
    networkPassphrase: testnetPassphrase,
  });
}

// The env check enables mock mode whenever no API URL is configured; tests that
// exercise mock behaviour opt in explicitly.
test.beforeEach(() => {
  __setFreighterMockModeForTests(false);
});

test.afterEach(() => {
  useFreighterStore.getState().stopWalletWatch();
  __setFreighterTimeoutForTests(null);
  __setFreighterLoaderForTests(null);
  __setFreighterMockModeForTests(null);
});

// ---------------------------------------------------------------------------
// Existing behaviour
// ---------------------------------------------------------------------------

test('updating the public key marks the wallet connected', () => {
  useFreighterStore.getState().disconnect();

  useFreighterStore.getState().updatePublicKey(validPublicKey);

  assert.equal(useFreighterStore.getState().status, 'connected');
  assert.equal(useFreighterStore.getState().publicKey, validPublicKey);
});

test('updating with an invalid public key is rejected without changing state', () => {
  useFreighterStore.getState().disconnect();

  assert.throws(() =>
    useFreighterStore.getState().updatePublicKey('not-a-stellar-key'),
  );
  assert.equal(useFreighterStore.getState().status, 'disconnected');
  assert.equal(useFreighterStore.getState().publicKey, null);
});

test('disconnect clears the key and active network', () => {
  useFreighterStore.getState().updatePublicKey(validPublicKey);
  useFreighterStore.setState({ network: 'testnet' });

  useFreighterStore.getState().disconnect();

  assert.equal(useFreighterStore.getState().status, 'disconnected');
  assert.equal(useFreighterStore.getState().publicKey, null);
  assert.equal(useFreighterStore.getState().network, null);
});

test('network switching while disconnected fails with a useful error', async () => {
  useFreighterStore.getState().disconnect();

  const switched = await useFreighterStore.getState().switchNetwork('mainnet');

  assert.equal(switched, false);
  assert.match(useFreighterStore.getState().error ?? '', /connect a freighter wallet/i);
});

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

test('classifyFreighterError maps Freighter API codes and messages to categories', () => {
  assert.equal(classifyFreighterError(userRejected).code, 'USER_DECLINED');
  assert.equal(classifyFreighterError(new Error('User declined access')).code, 'USER_DECLINED');
  assert.equal(classifyFreighterError('Request was cancelled by the user').code, 'USER_DECLINED');
  assert.equal(classifyFreighterError(new Error('Freighter is not installed')).code, 'NOT_INSTALLED');
  assert.equal(classifyFreighterError(new Error('Request timed out')).code, 'TIMEOUT');
  assert.equal(classifyFreighterError(new Error('Wallet is locked')).code, 'LOCKED');
  assert.equal(classifyFreighterError({ weird: true }).code, 'UNKNOWN');
});

test('classifyFreighterError keeps the original message and passes typed errors through', () => {
  const typed = new FreighterError('LOCKED', 'Unlock first');
  assert.equal(classifyFreighterError(typed), typed);

  const classified = classifyFreighterError(userRejected);
  assert.ok(classified instanceof FreighterError);
  assert.equal(classified.message, userRejected.message);
});

test('classifyFreighterError falls back to a friendly message when none is provided', () => {
  const classified = classifyFreighterError({ code: -4 });
  assert.equal(classified.code, 'USER_DECLINED');
  assert.match(classified.message, /declined/i);
});

// ---------------------------------------------------------------------------
// connect()
// ---------------------------------------------------------------------------

test('connect reports NOT_INSTALLED and clears the spinner when the extension is missing', async () => {
  resetStore(null);

  const result = await useFreighterStore.getState().connect();
  const state = useFreighterStore.getState();

  assert.equal(result, null);
  assert.equal(state.status, 'disconnected');
  assert.equal(state.isInstalled, false);
  assert.equal(state.errorCode, 'NOT_INSTALLED');
  assert.match(state.error ?? '', /not installed/i);
});

test('connect resets the loading state when the approval prompt is dismissed', async () => {
  resetStore(healthyApi({ setAllowed: async () => ({ isAllowed: false, error: userRejected }) }));

  const pending = useFreighterStore.getState().connect();
  assert.equal(useFreighterStore.getState().status, 'connecting');
  const result = await pending;
  const state = useFreighterStore.getState();

  assert.equal(result, null);
  assert.equal(state.status, 'disconnected', 'spinner must not stay in `connecting`');
  assert.equal(state.errorCode, 'USER_DECLINED');
  assert.equal(state.isInstalled, true, 'a decline proves the extension is installed');
  assert.equal(state.publicKey, null);
});

test('connect treats a falsy setAllowed answer as a user decline', async () => {
  resetStore(healthyApi({ setAllowed: async () => false }));

  await useFreighterStore.getState().connect();

  assert.equal(useFreighterStore.getState().errorCode, 'USER_DECLINED');
  assert.equal(useFreighterStore.getState().status, 'disconnected');
});

test('declining a re-connect prompt keeps an existing healthy session', async () => {
  resetStore(healthyApi({ setAllowed: async () => ({ isAllowed: false, error: userRejected }) }));
  markConnected();

  await useFreighterStore.getState().connect();
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.networkPassphrase, testnetPassphrase);
  assert.equal(state.errorCode, 'USER_DECLINED');
});

test('a re-connect that times out keeps an existing healthy session', async () => {
  resetStore(healthyApi({ setAllowed: async () => Promise.reject(new Error('Freighter request timed out')) }));
  markConnected();

  const result = await useFreighterStore.getState().connect();
  const state = useFreighterStore.getState();

  assert.equal(result, null);
  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.networkPassphrase, testnetPassphrase);
  assert.equal(state.isInstalled, true);
  assert.equal(state.errorCode, 'TIMEOUT');
});

test('a first connect that times out still ends disconnected, not stuck connecting', async () => {
  resetStore(healthyApi({ setAllowed: async () => Promise.reject(new Error('Freighter request timed out')) }));

  await useFreighterStore.getState().connect();
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'disconnected');
  assert.equal(state.publicKey, null);
  assert.equal(state.errorCode, 'TIMEOUT');
});

test('a hydrate poll that times out keeps a connected wallet and its installed flag', async () => {
  resetStore(healthyApi({ isConnected: async () => Promise.reject(new Error('Freighter request timed out')) }));
  markConnected();

  await useFreighterStore.getState().hydrate();
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.isInstalled, true);
  assert.equal(state.errorCode, 'TIMEOUT');
});

test('a hydrate poll that times out with no session stays disconnected', async () => {
  resetStore(healthyApi({ isConnected: async () => Promise.reject(new Error('Freighter request timed out')) }));

  await useFreighterStore.getState().hydrate();
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'disconnected');
  assert.equal(state.errorCode, 'TIMEOUT');
});

test('connect flags a malformed address payload as INVALID_RESPONSE', async () => {
  resetStore(healthyApi({ getAddress: async () => ({ address: 'not-a-key' }) }));

  await useFreighterStore.getState().connect();

  assert.equal(useFreighterStore.getState().errorCode, 'INVALID_RESPONSE');
  assert.equal(useFreighterStore.getState().status, 'disconnected');
});

test('connect moves to `locked` when Freighter reports a locked wallet', async () => {
  resetStore(healthyApi({ getAddress: async () => ({ address: '', error: { message: 'Wallet is locked' } }) }));

  await useFreighterStore.getState().connect();

  assert.equal(useFreighterStore.getState().status, 'locked');
  assert.equal(useFreighterStore.getState().errorCode, 'LOCKED');
});

test('successful connect clears a previous error and stores the network', async () => {
  resetStore(healthyApi());
  useFreighterStore.setState({ error: 'old failure', errorCode: 'TIMEOUT' });

  const key = await useFreighterStore.getState().connect();
  const state = useFreighterStore.getState();

  assert.equal(key, validPublicKey);
  assert.equal(state.status, 'connected');
  assert.equal(state.error, null);
  assert.equal(state.errorCode, null);
  assert.equal(state.networkPassphrase, testnetPassphrase);
});

test('a failing network lookup does not abort an approved connection', async () => {
  resetStore(healthyApi({ getNetwork: async () => Promise.reject(new Error('port closed')) }));

  const key = await useFreighterStore.getState().connect();

  assert.equal(key, validPublicKey);
  assert.equal(useFreighterStore.getState().status, 'connected');
  assert.equal(useFreighterStore.getState().networkPassphrase, null, 'unknown network stays null (fail closed)');
});

test('concurrent connect calls share one Freighter prompt', async () => {
  let prompts = 0;
  resetStore(
    healthyApi({
      setAllowed: async () => {
        prompts += 1;
        return { isAllowed: true };
      },
    }),
  );

  const [first, second] = await Promise.all([
    useFreighterStore.getState().connect(),
    useFreighterStore.getState().connect(),
  ]);

  assert.equal(prompts, 1);
  assert.equal(first, validPublicKey);
  assert.equal(second, validPublicKey);
});

// ---------------------------------------------------------------------------
// requestSignature()
// ---------------------------------------------------------------------------

test('declining a signature keeps the wallet connected and throws a typed error', async () => {
  resetStore(healthyApi({ signTransaction: async () => ({ signedTxXdr: '', error: userRejected }) }));
  markConnected();

  await assert.rejects(
    () => useFreighterStore.getState().requestSignature('AAAA'),
    (error: unknown) => error instanceof FreighterError && error.code === 'USER_DECLINED',
  );
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'connected', 'declining one signature must not disconnect the session');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.isSigning, false);
  assert.equal(state.errorCode, 'USER_DECLINED');
});

test('a signature request against a vanished extension disconnects with NOT_INSTALLED', async () => {
  resetStore(healthyApi({ signTransaction: undefined }));
  markConnected();

  await assert.rejects(
    () => useFreighterStore.getState().requestSignature('AAAA'),
    (error: unknown) => error instanceof FreighterError && error.code === 'NOT_INSTALLED',
  );

  assert.equal(useFreighterStore.getState().status, 'disconnected');
  assert.equal(useFreighterStore.getState().isInstalled, false);
  assert.equal(useFreighterStore.getState().isSigning, false);
});

test('a network mismatch is reported as NETWORK_MISMATCH before prompting', async () => {
  let prompted = false;
  resetStore(
    healthyApi({
      signTransaction: async () => {
        prompted = true;
        return 'SIGNED';
      },
    }),
  );
  markConnected();
  useFreighterStore.setState({ targetNetwork: 'public' });

  await assert.rejects(
    () => useFreighterStore.getState().requestSignature('AAAA'),
    (error: unknown) => error instanceof FreighterError && error.code === 'NETWORK_MISMATCH',
  );

  assert.equal(prompted, false);
  assert.equal(useFreighterStore.getState().errorCode, 'NETWORK_MISMATCH');
});

test('a successful signature returns the signed XDR and clears errors', async () => {
  resetStore(healthyApi());
  markConnected();
  useFreighterStore.setState({ error: 'stale', errorCode: 'TIMEOUT' });

  const signed = await useFreighterStore.getState().requestSignature('AAAA');

  assert.equal(signed, 'SIGNED_XDR');
  assert.equal(useFreighterStore.getState().error, null);
  assert.equal(useFreighterStore.getState().errorCode, null);
  assert.equal(useFreighterStore.getState().isSigning, false);
});

// ---------------------------------------------------------------------------
// hydrate(), switchNetwork(), clearError()
// ---------------------------------------------------------------------------

test('hydrate does not clobber an in-flight connect prompt', async () => {
  let release: (value: { isAllowed: boolean }) => void = () => {};
  resetStore(
    healthyApi({
      setAllowed: () => new Promise((resolve) => { release = resolve; }),
      getAddress: async () => ({ address: '' }),
    }),
  );

  const pending = useFreighterStore.getState().connect();
  await useFreighterStore.getState().hydrate();
  assert.equal(useFreighterStore.getState().status, 'connecting');

  release({ isAllowed: true });
  await pending;
});

test('hydrate classifies a missing extension and records the error code', async () => {
  // Outside mock mode a vanished extension invalidates the session.
  __setFreighterMockModeForTests(false);
  resetStore(null);
  markConnected();

  await useFreighterStore.getState().hydrate();

  assert.equal(useFreighterStore.getState().status, 'disconnected');
  assert.equal(useFreighterStore.getState().errorCode, 'NOT_INSTALLED');
});

test('hydrate silently reconnects a previously authorized wallet without a prompt', async () => {
  let approvalPrompts = 0;
  resetStore(
    healthyApi({
      isConnected: async () => ({ isConnected: false }),
      isAllowed: async () => true,
      setAllowed: async () => {
        approvalPrompts += 1;
        return { isAllowed: true };
      },
    }),
  );

  await useFreighterStore.getState().hydrate();

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.isInstalled, true);
  // The whole point of the silent path: no approval popup was triggered.
  assert.equal(approvalPrompts, 0);
});

test('hydrate stays disconnected when the wallet is not authorized', async () => {
  resetStore(
    healthyApi({
      isConnected: async () => ({ isConnected: false }),
      isAllowed: async () => false,
    }),
  );

  await useFreighterStore.getState().hydrate();

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'disconnected');
  assert.equal(state.publicKey, null);
  assert.equal(state.isInstalled, false);
});

test('hydrate preserves the persisted session in mock mode when Freighter is missing', async () => {
  __setFreighterMockModeForTests(true);
  resetStore(null);
  // Simulates the snapshot `persist.rehydrate()` merges on a reload.
  markConnected();

  await useFreighterStore.getState().hydrate();

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.errorCode, 'NOT_INSTALLED');
  assert.equal(state.isInstalled, false);
});

test('hydrate preserves a mock session when the extension reports not-connected', async () => {
  __setFreighterMockModeForTests(true);
  resetStore(
    healthyApi({
      isConnected: async () => ({ isConnected: false }),
      isAllowed: async () => false,
    }),
  );
  markConnected();

  await useFreighterStore.getState().hydrate();

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.isInstalled, true);
});

test('hydrate keeps a disconnected state in mock mode when no session exists', async () => {
  __setFreighterMockModeForTests(true);
  resetStore(null);

  await useFreighterStore.getState().hydrate();

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'disconnected');
  assert.equal(state.publicKey, null);
});

test('switchNetwork always releases the switching flag', async () => {
  resetStore(healthyApi({ getNetwork: async () => Promise.reject(new Error('boom')) }));
  markConnected();

  const result = await useFreighterStore.getState().switchNetwork('public');

  assert.deepEqual(result, { matched: false });
  assert.equal(useFreighterStore.getState().isSwitching, false);
});

test('clearError resets the message and the category together', () => {
  resetStore();
  useFreighterStore.setState({ error: 'Declined', errorCode: 'USER_DECLINED' });

  useFreighterStore.getState().clearError();

  assert.equal(useFreighterStore.getState().error, null);
  assert.equal(useFreighterStore.getState().errorCode, null);
  assert.equal(useFreighterStore.getState().status, 'disconnected');
  resetStore();
});

test('hydrate classifies a locked wallet', async () => {
  resetStore(healthyApi({ getAddress: async () => ({ address: '' }) }));
  markConnected();

  await useFreighterStore.getState().hydrate();

  assert.equal(useFreighterStore.getState().status, 'locked');
  assert.equal(useFreighterStore.getState().errorCode, 'LOCKED');
  resetStore();
});

test('recovery copy offers a distinct action per error code', () => {
  assert.equal(getFreighterRecovery('NOT_INSTALLED').action, 'install');
  assert.equal(getFreighterRecovery('USER_DECLINED').action, 'retry');
  assert.equal(getFreighterRecovery('TIMEOUT').action, 'retry');
  assert.equal(getFreighterRecovery('LOCKED').action, 'unlock_and_retry');
  assert.equal(getFreighterRecovery(null).action, 'retry');
  assert.equal(getFreighterRecovery('TIMEOUT', FREIGHTER_MAX_RETRIES).action, 'reload');
  // Installing is never replaced by a reload suggestion.
  assert.equal(getFreighterRecovery('NOT_INSTALLED', FREIGHTER_MAX_RETRIES).action, 'install');
});

/* -------------------------------------------------------------------------- */
/* Error recovery hardening (issue #555)                                      */
/* -------------------------------------------------------------------------- */

/** Flushes the microtask/`setTimeout(0)` work inside `startWalletWatch`. */
const flushWalletWatch = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * `startWalletWatch` is client-only and bails out when `window` is undefined,
 * which is exactly the case in Node. The watcher tests therefore present a
 * minimal browser window for the duration of the (synchronous) guard.
 */
const startWalletWatchInBrowser = (): void => {
  const scope = globalThis as { window?: unknown };
  scope.window = {};
  try {
    useFreighterStore.getState().startWalletWatch();
  } finally {
    delete scope.window;
  }
};

/** Minimal stand-in for Freighter's `WatchWalletChanges` polling class. */
class FakeWalletWatcher {
  static instances: FakeWalletWatcher[] = [];

  callback: ((params: WatchPayload) => void) | null = null;
  stopped = false;

  constructor(public readonly timeout?: number) {
    FakeWalletWatcher.instances.push(this);
  }

  watch(callback: (params: WatchPayload) => void): { error?: unknown } {
    this.callback = callback;
    return {};
  }

  stop(): void {
    this.stopped = true;
  }

  emit(params: WatchPayload): void {
    this.callback?.(params);
  }
}

interface WatchPayload {
  address: string;
  network: string;
  networkPassphrase: string;
  error?: unknown;
}

const watcherApi = (): FreighterApi => ({
  ...healthyApi(),
  WatchWalletChanges: FakeWalletWatcher as unknown as NonNullable<
    FreighterApi['WatchWalletChanges']
  >,
});

const otherPublicKey = `G${'B'.repeat(55)}`;

test('classifyFreighterError separates transport failures from other categories', () => {
  assert.equal(classifyFreighterError(new Error('Network Error')).code, 'NETWORK_ERROR');
  assert.equal(classifyFreighterError(new Error('Failed to fetch')).code, 'NETWORK_ERROR');
  assert.equal(classifyFreighterError('Load failed').code, 'NETWORK_ERROR');
  assert.equal(classifyFreighterError(new TypeError('Connection refused')).code, 'NETWORK_ERROR');
  // A missing module is still an installation problem, not a transport one.
  assert.equal(
    classifyFreighterError(new Error('Failed to fetch dynamically imported module')).code,
    'NOT_INSTALLED',
  );
  // The network *mismatch* gate keeps its own category.
  assert.equal(classifyFreighterError(new Error('Network mismatch')).code, 'NETWORK_MISMATCH');
});

test('selectFreighterIsConnected only reports a healthy session', () => {
  assert.equal(
    selectFreighterIsConnected({ status: 'connected', publicKey: validPublicKey }),
    true,
  );
  for (const status of ['disconnected', 'connecting', 'locked'] as const) {
    assert.equal(
      selectFreighterIsConnected({ status, publicKey: validPublicKey }),
      false,
      `${status} must not report a usable wallet`,
    );
  }
  assert.equal(selectFreighterIsConnected({ status: 'connected', publicKey: null }), false);
  assert.equal(selectFreighterIsConnected({ status: 'connected', publicKey: 'bogus' }), false);
});

test('connect releases the spinner and reports TIMEOUT when the extension never answers', async () => {
  __setFreighterTimeoutForTests(10);
  resetStore(
    healthyApi({
      setAllowed: () => new Promise<{ isAllowed: boolean }>(() => {}),
    }),
  );

  const result = await useFreighterStore.getState().connect();
  const state = useFreighterStore.getState();

  assert.equal(result, null);
  assert.equal(state.status, 'disconnected', 'a timeout must not leave the spinner in `connecting`');
  assert.equal(state.errorCode, 'TIMEOUT');
  assert.equal(state.publicKey, null);
  assert.match(state.error ?? '', /timed out/i);
});

test('connect classifies a transport failure as NETWORK_ERROR and keeps the install state', async () => {
  resetStore(healthyApi({ setAllowed: async () => Promise.reject(new Error('Network Error')) }));
  markConnected();

  await useFreighterStore.getState().connect();
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'disconnected');
  assert.equal(state.errorCode, 'NETWORK_ERROR');
  assert.equal(state.publicKey, null);
  assert.equal(state.isInstalled, true, 'a transport failure must not imply the extension is missing');
});

test('hydrate re-reads the address so a rejected prompt is not mistaken for a locked wallet', async () => {
  resetStore(healthyApi({ getAddress: async () => ({ address: '', error: userRejected }) }));
  markConnected();

  await useFreighterStore.getState().hydrate();
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'disconnected');
  assert.equal(state.errorCode, 'USER_DECLINED');
  assert.equal(state.isInstalled, true);
});

test('hydrate keeps the last known install state on an ambiguous transport failure', async () => {
  resetStore(healthyApi({ isConnected: async () => Promise.reject(new Error('Network Error')) }));
  markConnected();

  await useFreighterStore.getState().hydrate();
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'disconnected');
  assert.equal(state.errorCode, 'NETWORK_ERROR');
  assert.equal(state.isInstalled, true);
});

test('disconnect clears signing, switching, and error state together', () => {
  markConnected();
  useFreighterStore.setState({
    isSigning: true,
    isSwitching: true,
    error: 'stale failure',
    errorCode: 'TIMEOUT',
  });

  useFreighterStore.getState().disconnect();
  const state = useFreighterStore.getState();

  assert.equal(state.status, 'disconnected');
  assert.equal(state.isSigning, false);
  assert.equal(state.isSwitching, false);
  assert.equal(state.error, null);
  assert.equal(state.errorCode, null);
});

test('wallet watch adopts an account switch from the extension', async () => {
  FakeWalletWatcher.instances = [];
  resetStore(watcherApi());

  startWalletWatchInBrowser();
  await flushWalletWatch();
  const watcher = FakeWalletWatcher.instances.at(-1);
  assert.ok(watcher, 'watch() should have been constructed');

  watcher!.emit({
    address: otherPublicKey,
    network: 'TESTNET',
    networkPassphrase: testnetPassphrase,
  });

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, otherPublicKey);
  assert.equal(state.isInstalled, true);
  assert.equal(state.networkPassphrase, testnetPassphrase);
});

test('a wallet watch disconnection resets the session, signing flag, and error', async () => {
  FakeWalletWatcher.instances = [];
  resetStore(watcherApi());
  markConnected();
  useFreighterStore.setState({ isSigning: true, error: 'stale failure', errorCode: 'TIMEOUT' });

  startWalletWatchInBrowser();
  await flushWalletWatch();
  const watcher = FakeWalletWatcher.instances.at(-1);
  assert.ok(watcher);

  watcher!.emit({
    address: '',
    network: '',
    networkPassphrase: '',
    error: new Error('Wallet is locked'),
  });

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'disconnected');
  assert.equal(state.publicKey, null);
  assert.equal(state.network, null);
  assert.equal(state.networkPassphrase, null);
  assert.equal(state.isSigning, false);
  assert.equal(state.error, null);
  assert.equal(state.errorCode, null);
});

test('an invalid address event is treated as a disconnection', async () => {
  FakeWalletWatcher.instances = [];
  resetStore(watcherApi());
  markConnected();

  startWalletWatchInBrowser();
  await flushWalletWatch();
  const watcher = FakeWalletWatcher.instances.at(-1);
  assert.ok(watcher);

  watcher!.emit({ address: 'not-a-key', network: 'TESTNET', networkPassphrase: testnetPassphrase });

  assert.equal(useFreighterStore.getState().status, 'disconnected');
  assert.equal(useFreighterStore.getState().publicKey, null);
});

/* -------------------------------------------------------------------------- */
/* Stellar endpoint failover (issue #522)                                     */
/* -------------------------------------------------------------------------- */

const endpointPool: StellarEndpoint[] = [
  { id: 'primary', label: 'Primary Horizon', url: 'https://primary.example.com' },
  { id: 'fallback-1', label: 'Fallback 1', url: 'https://fallback.example.com' },
];

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const resetEndpointStore = () => useStellarEndpointStore.getState().reset();

test('endpoint pool keeps the primary first and drops duplicates and junk', () => {
  const pool = resolveStellarEndpoints('https://horizon.example.com/', [
    ' https://horizon.example.com ',
    'https://backup.example.com',
    'not-a-url',
  ]);

  assert.deepEqual(
    pool.map((endpoint) => endpoint.url),
    ['https://horizon.example.com', 'https://backup.example.com'],
  );
  assert.equal(pool[0]?.id, 'primary');
  assert.equal(pool[1]?.id, 'fallback-1');
  assert.equal(normalizeEndpointUrl('ftp://horizon.example.com'), null);
  assert.equal(normalizeEndpointUrl(''), null);
});

test('a connection-refused primary fails over to the secondary endpoint', async () => {
  resetEndpointStore();
  const calls: string[] = [];

  const result = await fetchStellarWithFailover<{ balance: string }>({
    endpoints: endpointPool,
    path: '/accounts/GABCDEF',
    timeoutMs: 500,
    fetchImpl: async (input) => {
      calls.push(input);
      if (input.startsWith('https://primary.example.com')) {
        throw new TypeError('fetch failed');
      }
      return jsonResponse({ balance: '42.5', balances: [] });
    },
  });

  assert.equal(result.endpoint.id, 'fallback-1');
  assert.equal(result.attempts, 2);
  assert.equal(result.data.balance, '42.5');
  assert.equal(calls.length, 2);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.kind, 'network');

  const state = useStellarEndpointStore.getState();
  assert.equal(state.activeEndpointId, 'fallback-1');
  assert.equal(state.lastFailoverFrom, 'primary');
  assert.equal(state.transport, 'live');
  assert.equal(state.health.primary, 'degraded');
  assert.equal(state.consecutiveFailures.primary, 1);
});

test('a primary timeout fails over to the secondary endpoint', async () => {
  resetEndpointStore();

  const result = await fetchStellarWithFailover<{ balance: string }>({
    endpoints: endpointPool,
    path: '/accounts/GABCDEF',
    timeoutMs: 10,
    fetchImpl: (input, init) => {
      if (input.startsWith('https://primary.example.com')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('The operation was aborted.');
            error.name = 'AbortError';
            reject(error);
          });
        });
      }
      return Promise.resolve(jsonResponse({ balance: '7' }));
    },
  });

  assert.equal(result.endpoint.id, 'fallback-1');
  assert.equal(result.failures[0]?.kind, 'timeout');
  assert.match(result.failures[0]?.message ?? '', /timed out/i);
});

test('a 5xx from the primary retries the secondary endpoint', async () => {
  resetEndpointStore();

  const result = await fetchStellarWithFailover<{ balance: string }>({
    endpoints: endpointPool,
    path: '/accounts/GABCDEF',
    timeoutMs: 500,
    fetchImpl: async (input) =>
      input.startsWith('https://primary.example.com')
        ? jsonResponse({ error: 'unavailable' }, 503)
        : jsonResponse({ balance: '9.25' }, 200),
  });

  assert.equal(result.endpoint.id, 'fallback-1');
  assert.equal(result.data.balance, '9.25');
  assert.equal(result.failures[0]?.status, 503);
  assert.equal(useStellarEndpointStore.getState().health.primary, 'degraded');
});

test('a request that recovers marks the endpoint healthy again', async () => {
  resetEndpointStore();
  let primaryDown = true;

  const fetchImpl = async (input: string): Promise<Response> => {
    if (input.startsWith('https://primary.example.com')) {
      if (primaryDown) throw new TypeError('fetch failed');
      return jsonResponse({ balance: '1' });
    }
    return jsonResponse({ balance: '2' });
  };

  const failed = await fetchStellarWithFailover<{ balance: string }>({
    endpoints: endpointPool,
    path: '/accounts/GABCDEF',
    fetchImpl,
  });
  assert.equal(failed.endpoint.id, 'fallback-1');
  assert.equal(useStellarEndpointStore.getState().health.primary, 'degraded');

  primaryDown = false;
  const recovered = await fetchStellarWithFailover<{ balance: string }>({
    endpoints: endpointPool,
    path: '/accounts/GABCDEF',
    fetchImpl,
  });

  const state = useStellarEndpointStore.getState();
  assert.equal(recovered.endpoint.id, 'primary');
  assert.equal(recovered.failures.length, 0);
  assert.equal(state.health.primary, 'healthy');
  assert.equal(state.consecutiveFailures.primary, 0);
  assert.equal(state.transport, 'live');
});

test('an exhausted pool degrades the wallet layer to read-only', async () => {
  resetEndpointStore();

  await assert.rejects(
    () =>
      fetchStellarWithFailover({
        endpoints: endpointPool,
        path: '/accounts/GABCDEF',
        timeoutMs: 500,
        fetchImpl: async () => {
          throw new TypeError('connection refused');
        },
      }),
    (error: unknown) => {
      assert.ok(error instanceof StellarEndpointFailoverError);
      assert.equal(error.failures.length, endpointPool.length);
      assert.match(error.message, /unreachable/i);
      return true;
    },
  );

  const state = useStellarEndpointStore.getState();
  assert.equal(state.transport, 'read-only');
  assert.equal(state.health.primary, 'degraded');
  assert.equal(state.health['fallback-1'], 'degraded');
});

test('a 404 stops the failover chain because the account is simply unfunded', async () => {
  resetEndpointStore();
  let calls = 0;

  await assert.rejects(
    () =>
      fetchStellarWithFailover({
        endpoints: endpointPool,
        path: '/accounts/GABCDEF',
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse({}, 404);
        },
      }),
    StellarAccountNotFoundError,
  );

  assert.equal(calls, 1);
});

test('a deterministic 4xx fails fast instead of fanning out', async () => {
  resetEndpointStore();
  let calls = 0;

  await assert.rejects(
    () =>
      fetchStellarWithFailover({
        endpoints: endpointPool,
        path: '/accounts/GABCDEF',
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse({ error: 'bad request' }, 400);
        },
      }),
    (error: unknown) => {
      assert.ok(error instanceof StellarEndpointFailoverError);
      assert.equal(error.fatal, true);
      return true;
    },
  );

  assert.equal(calls, 1);
});

test('an already-aborted caller signal cancels before any request', async () => {
  resetEndpointStore();
  const controller = new AbortController();
  controller.abort();
  let calls = 0;

  await assert.rejects(
    () =>
      fetchStellarWithFailover({
        endpoints: endpointPool,
        path: '/accounts/GABCDEF',
        signal: controller.signal,
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse({ balance: '1' });
        },
      }),
    StellarRequestAbortedError,
  );

  assert.equal(calls, 0);
});

// -- persistence (issue #516) ------------------------------------------------

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

/** Runs `run` with a fake `window.localStorage`, restoring the SSR-like global after. */
async function withWindowStorage<T>(storage: StorageLike, run: () => Promise<T> | T): Promise<T> {
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  globals.window = { localStorage: storage };
  try {
    return await run();
  } finally {
    if (previous === undefined) delete globals.window;
    else globals.window = previous;
  }
}

const readPersisted = (storage: ReturnType<typeof createMemoryStorage>) => {
  const raw = storage.data.get(FREIGHTER_PERSIST_KEY);
  return raw ? (JSON.parse(raw) as { state: Record<string, unknown>; version: number }) : null;
};

test('partialize keeps recoverable sessions and never the network passphrase', () => {
  assert.deepEqual(partializeFreighterState({ status: 'connected', publicKey: validPublicKey }), {
    status: 'connected',
    publicKey: validPublicKey,
  });
  assert.deepEqual(partializeFreighterState({ status: 'locked', publicKey: validPublicKey }), {
    status: 'locked',
    publicKey: validPublicKey,
  });
  for (const status of ['disconnected', 'connecting'] as const) {
    assert.deepEqual(partializeFreighterState({ status, publicKey: validPublicKey }), {
      status: 'disconnected',
      publicKey: null,
    });
  }
  for (const status of ['connected', 'locked'] as const) {
    assert.deepEqual(partializeFreighterState({ status, publicKey: 'bogus' }), {
      status: 'disconnected',
      publicKey: null,
    });
  }
});

test('merge ignores malformed persisted snapshots', () => {
  const current = useFreighterStore.getState();

  for (const bad of [null, undefined, 'x', 42, {}, { status: 'connected' }, { status: 'connected', publicKey: 'bogus' }]) {
    assert.equal(mergePersistedFreighterState(bad, current), current);
  }
  assert.equal(
    mergePersistedFreighterState({ status: 'disconnected', publicKey: validPublicKey }, current),
    current,
  );
});

test('merge restores a locked session with its key and recovery message', () => {
  const current = useFreighterStore.getState();

  const merged = mergePersistedFreighterState(
    { status: 'locked', publicKey: validPublicKey },
    current,
  );

  assert.equal(merged.status, 'locked');
  assert.equal(merged.publicKey, validPublicKey);
  assert.equal(merged.errorCode, 'LOCKED');
  assert.match(merged.error ?? '', /locked/i);
});

test('connection status and public key are written to storage', async () => {
  const storage = createMemoryStorage();
  await withWindowStorage(storage, () => {
    useFreighterStore.getState().disconnect();
    useFreighterStore.getState().updatePublicKey(validPublicKey);
    useFreighterStore.setState({ networkPassphrase: 'Test SDF Network ; September 2015' });
  });

  const persisted = readPersisted(storage);
  assert.deepEqual(persisted?.state, { status: 'connected', publicKey: validPublicKey });
  assert.ok(!('networkPassphrase' in (persisted?.state ?? {})));
});

test('disconnecting clears the persisted connection', async () => {
  const storage = createMemoryStorage();
  await withWindowStorage(storage, () => {
    useFreighterStore.getState().updatePublicKey(validPublicKey);
    useFreighterStore.getState().disconnect();
  });

  assert.deepEqual(readPersisted(storage)?.state, { status: 'disconnected', publicKey: null });
});

test('rehydrate restores the connection after a simulated reload', async () => {
  const storage = createMemoryStorage();

  await withWindowStorage(storage, async () => {
    useFreighterStore.setState({ status: 'disconnected', publicKey: null, networkPassphrase: null });
    // A reload starts from defaults and finds the previous session's snapshot.
    storage.setItem(
      FREIGHTER_PERSIST_KEY,
      JSON.stringify({ state: { status: 'connected', publicKey: validPublicKey }, version: 1 }),
    );
    await useFreighterStore.persist.rehydrate();
  });

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.networkPassphrase, null);
});

test('rehydrate rejects a tampered public key', async () => {
  const storage = createMemoryStorage();

  await withWindowStorage(storage, async () => {
    useFreighterStore.setState({ status: 'disconnected', publicKey: null });
    storage.setItem(
      FREIGHTER_PERSIST_KEY,
      JSON.stringify({ state: { status: 'connected', publicKey: 'not-a-stellar-key' }, version: 1 }),
    );
    await useFreighterStore.persist.rehydrate();
  });

  assert.equal(useFreighterStore.getState().status, 'disconnected');
  assert.equal(useFreighterStore.getState().publicKey, null);
});

test('a locked extension keeps the persisted session instead of erasing it', async () => {
  const storage = createMemoryStorage();
  await withWindowStorage(storage, () => {
    useFreighterStore.getState().updatePublicKey(validPublicKey);
    useFreighterStore.setState({ status: 'locked' });
  });

  assert.deepEqual(readPersisted(storage)?.state, {
    status: 'locked',
    publicKey: validPublicKey,
  });
});

test('rehydrate restores a locked session so unlocking can resume it', async () => {
  const storage = createMemoryStorage();

  await withWindowStorage(storage, async () => {
    useFreighterStore.setState({ status: 'disconnected', publicKey: null });
    storage.setItem(
      FREIGHTER_PERSIST_KEY,
      JSON.stringify({ state: { status: 'locked', publicKey: validPublicKey }, version: 1 }),
    );
    await useFreighterStore.persist.rehydrate();
  });

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'locked');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.errorCode, 'LOCKED');
  resetStore();
});

test('hydrate keeps the stored key while locked and reconnects after unlock', async () => {
  resetStore(healthyApi({ getAddress: async () => ({ address: '' }) }));
  markConnected();

  await useFreighterStore.getState().hydrate();
  assert.equal(useFreighterStore.getState().status, 'locked');
  assert.equal(useFreighterStore.getState().errorCode, 'LOCKED');
  assert.equal(useFreighterStore.getState().publicKey, validPublicKey, 'key must survive the lock');

  // The user unlocks Freighter; the next background hydrate resumes the session.
  __setFreighterLoaderForTests(async () => healthyApi());
  await useFreighterStore.getState().hydrate();

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.networkPassphrase, testnetPassphrase);
  assert.equal(state.error, null);
  assert.equal(state.errorCode, null);
  resetStore();
});

test('hydrate preserves the session when the extension throws a locked error', async () => {
  resetStore(
    healthyApi({
      getAddress: async () => Promise.reject({ message: 'Wallet is locked' }),
    }),
  );
  markConnected();

  await useFreighterStore.getState().hydrate();

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'locked');
  assert.equal(state.isInstalled, true);
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.errorCode, 'LOCKED');
  resetStore();
});

test('a locked signature prompt keeps the public key for recovery', async () => {
  resetStore(healthyApi({ signTransaction: async () => ({ error: { message: 'Wallet is locked' } }) }));
  markConnected();

  await assert.rejects(
    () => useFreighterStore.getState().requestSignature('AAAA'),
    (error: unknown) => error instanceof FreighterError && error.code === 'LOCKED',
  );

  const state = useFreighterStore.getState();
  assert.equal(state.status, 'locked');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.networkPassphrase, null, 'network must be re-verified before signing again');
  assert.equal(state.isSigning, false);
  resetStore();
});

test('rehydrate survives corrupt JSON in storage', async () => {
  const storage = createMemoryStorage();

  await withWindowStorage(storage, async () => {
    useFreighterStore.setState({ status: 'disconnected', publicKey: null });
    storage.setItem(FREIGHTER_PERSIST_KEY, '{not json');
    await useFreighterStore.persist.rehydrate();
  });

  assert.equal(useFreighterStore.getState().status, 'disconnected');
});

test('store works without window (SSR) and with a throwing localStorage', async () => {
  assert.equal(typeof window, 'undefined');
  useFreighterStore.getState().updatePublicKey(validPublicKey);
  await useFreighterStore.persist.rehydrate();
  useFreighterStore.getState().disconnect();

  const throwing: StorageLike = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('quota');
    },
    removeItem: () => {
      throw new Error('blocked');
    },
  };
  await withWindowStorage(throwing, async () => {
    useFreighterStore.getState().updatePublicKey(validPublicKey);
    await useFreighterStore.persist.rehydrate();
    useFreighterStore.getState().disconnect();
  });

  assert.equal(useFreighterStore.getState().status, 'disconnected');
});

// ---------------------------------------------------------------------------
// Error state recovery & reconnection transitions (#499, #492)
// ---------------------------------------------------------------------------

test('reconnection recovers from an earlier TIMEOUT state to connected', async () => {
  resetStore(healthyApi({ setAllowed: async () => Promise.reject(new Error('Request timed out')) }));

  const failed = await useFreighterStore.getState().connect();
  assert.equal(failed, null);
  assert.equal(useFreighterStore.getState().status, 'disconnected');
  assert.equal(useFreighterStore.getState().errorCode, 'TIMEOUT');

  // Retry with healthy responsive extension
  resetStore(healthyApi());
  const recovered = await useFreighterStore.getState().connect();

  assert.equal(recovered, validPublicKey);
  const state = useFreighterStore.getState();
  assert.equal(state.status, 'connected');
  assert.equal(state.publicKey, validPublicKey);
  assert.equal(state.error, null);
  assert.equal(state.errorCode, null);
});

test('reconnection recovers from locked state to connected when unlocked', async () => {
  resetStore(healthyApi({ getAddress: async () => ({ address: '', error: { message: 'Wallet is locked' } }) }));

  await useFreighterStore.getState().connect();
  assert.equal(useFreighterStore.getState().status, 'locked');
  assert.equal(useFreighterStore.getState().errorCode, 'LOCKED');

  // User unlocks wallet and reconnects
  resetStore(healthyApi());
  const recovered = await useFreighterStore.getState().connect();

  assert.equal(recovered, validPublicKey);
  assert.equal(useFreighterStore.getState().status, 'connected');
  assert.equal(useFreighterStore.getState().errorCode, null);
});

test('state transitions cleanly through connecting and does not get stuck on failure', async () => {
  resetStore(healthyApi({ setAllowed: async () => Promise.reject(new Error('Unexpected crash')) }));

  const pending = useFreighterStore.getState().connect();
  assert.equal(useFreighterStore.getState().status, 'connecting');

  await pending;
  assert.equal(useFreighterStore.getState().status, 'disconnected');
  assert.equal(useFreighterStore.getState().errorCode, 'INVALID_RESPONSE');
});
