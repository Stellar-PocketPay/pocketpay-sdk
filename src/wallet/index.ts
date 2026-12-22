/**
 * Stellar PocketPay SDK — Wallet Module
 *
 * Create, import, and manage Stellar keypairs. Query balances. Fund testnet accounts.
 * 
 * @security 
 * **Threat Model & Consumer Responsibilities**:
 * - **Secret Handling**: Wallet secrets (`secretKey`) are held in memory only as long as necessary. The SDK NEVER persists these to disk or remote storage.
 * - **Consumer Responsibility**: The host application MUST securely encrypt and store `secretKey` (e.g., in iOS Keychain or Android Keystore) immediately after creation.
 * - **Mitigation**: `createWallet` does not expose internals. The `LocalSigner` implementation protects against accidental serialization leaks.
 * - **Limitations**: If the host application memory is scraped or the device is compromised (rooted/jailbroken), secrets are vulnerable.
 * See [Security Threat Model](../../docs/security_threat_model.md) and [Wallet Backup Responsibility](../../docs/security.md#wallet-backup-responsibility).
 */

import * as StellarSDK from '@stellar/stellar-sdk';
import { getHorizonServer, getFriendbotUrl, resolveConfig } from '../config';
import {
  WalletKeypair, AccountBalance, AssetBalance,
  BalanceResult, AccountStatusResult, FundResult, PocketPayError, SDKConfig, PocketPayResult, EnhancedPocketPayResult,
} from '../types';
import {
  validatePublicKey,
  validateSecretKey,
  wrapError,
  toSuccessResult,
  toFailureResult,
  toResult,
  toEnhancedSuccessResult,
  toEnhancedFailureResult,
  toEnhancedResult,
} from '../utils';
import type { ResultWarning, RecoveryHint } from '../errors';
import { ErrorCode } from '../errors/codes';
import { CapabilityMismatchError } from '../errors/unsupported';
import { NetworkClient, withTimeout } from '../network';
import { emitDiagnosticsEvent } from '../diagnostics/hooks';

/**
 * Creates a new random Stellar keypair.
 *
 * @remarks **This does not activate the account on-chain** (see
 * {@link fundTestnetAccount} for testnet) and **the SDK does not persist or
 * back up the returned keys in any way** — `secretKey` exists only in the
 * value returned here. If it's lost, access to the account is lost
 * permanently; there is no recovery mechanism. The consuming app or user is
 * responsible for backing it up (e.g. encrypted storage, a secure vault, or
 * a user-facing recovery phrase flow) immediately after calling this
 * function. See the [Security Best Practices guide](../../docs/security.md)
 * for guidance, and avoid logging `secretKey` — see the
 * [Logging Guidance](../../docs/logging.md).
 *
 * @returns A {@link WalletKeypair} with a freshly generated `publicKey` and
 *   `secretKey`.
 *
 * @example
 * ```ts
 * const wallet = createWallet();
 * console.log('Public Key:', wallet.publicKey); // safe to log
 * // Persist wallet.secretKey to secure storage now — it cannot be recovered later.
 * ```
 */
export function createWallet(): WalletKeypair {
  const kp = StellarSDK.Keypair.random();
  const wallet = { publicKey: kp.publicKey(), secretKey: kp.secret() };
  emitDiagnosticsEvent('wallet', 'wallet.created', {
    publicKey: wallet.publicKey,
    hasSecretKey: true,
  });
  return wallet;
}

/**
 * Imports an existing wallet from a secret key.
 *
 * @remarks Use this to restore a wallet from a secret key the consuming app
 * or user backed up after a prior {@link createWallet} call — the SDK itself
 * does not store or retrieve keys on your behalf.
 *
 * @param secretKey - Stellar secret key (S...) to import
 * @returns A {@link WalletKeypair} derived from the given secret key
 * @throws {PocketPayError} `INVALID_SECRET_KEY` if the secret key is malformed
 */
export function importWallet(secretKey: string): WalletKeypair {
  validateSecretKey(secretKey);
  const trimmed = secretKey.trim();
  try {
    const kp = StellarSDK.Keypair.fromSecret(trimmed);
    const wallet = { publicKey: kp.publicKey(), secretKey: kp.secret() };
    emitDiagnosticsEvent('wallet', 'wallet.imported', {
      publicKey: wallet.publicKey,
      hasSecretKey: true,
    });
    return wallet;
  } catch (error) {
    if (error instanceof PocketPayError) {
      throw error;
    }
    throw new PocketPayError(
      'Invalid Stellar secret key',
      'INVALID_SECRET_KEY',
      {
        validation: {
          field: 'secretKey',
          reason: 'invalid_format',
        },
        cause: error instanceof Error ? error : undefined,
      },
    );
  }
}

/** Derives the public key from a secret key. */
export function getPublicKey(secretKey: string): string {
  validateSecretKey(secretKey);
  const trimmed = secretKey.trim();
  return StellarSDK.Keypair.fromSecret(trimmed).publicKey();
}

/**
 * Safely imports a wallet from a secret key without throwing.
 *
 * @param secretKey - Stellar secret key (S...) to import
 * @returns A {@link PocketPayResult} with either the {@link WalletKeypair} or a {@link PocketPayError}
 */
export function safeImportWallet(secretKey: string): PocketPayResult<WalletKeypair> {
  try {
    const wallet = importWallet(secretKey);
    return toSuccessResult(wallet);
  } catch (error) {
    const pocketErr =
      error instanceof PocketPayError
        ? error
        : wrapError(error, 'Failed to import wallet', 'INVALID_SECRET_KEY');
    return toFailureResult(pocketErr);
  }
}

/**
 * Imports an existing wallet with an enriched result containing warnings and recovery hints.
 *
 * @param secretKey - Stellar secret key (S...) to import
 * @returns An {@link EnhancedPocketPayResult} with the imported wallet or failure details & recovery hints
 */
export function enhancedImportWallet(
  secretKey: string,
): EnhancedPocketPayResult<WalletKeypair> {
  const warnings: ResultWarning[] = [];
  const recoveryHints: RecoveryHint[] = [];

  try {
    const wallet = importWallet(secretKey);
    return toEnhancedSuccessResult(wallet, warnings, recoveryHints);
  } catch (error) {
    const pocketErr =
      error instanceof PocketPayError
        ? error
        : wrapError(error, 'Failed to import wallet', 'INVALID_SECRET_KEY');

    if (pocketErr.code === 'INVALID_SECRET_KEY') {
      recoveryHints.push({
        action: 'check_input',
        message: 'Ensure the secret key is a valid 56-character Stellar secret key starting with S.',
        retryable: false,
      });
    }

    return toEnhancedFailureResult(pocketErr, warnings, recoveryHints);
  }
}

/**
 * Non-throwing wrapper for {@link enhancedImportWallet}.
 *
 * @param secretKey - Stellar secret key (S...) to import
 * @returns An enriched result that never throws
 */
export function safeEnhancedImportWallet(
  secretKey: string,
): EnhancedPocketPayResult<WalletKeypair> {
  return enhancedImportWallet(secretKey);
}

/**
 * Fetches the full account balance for a Stellar public key.
 *
 * @param publicKey - Stellar public key (G...)
 * @param config - Optional SDK config overrides
 * @returns The account balance with all asset entries
 * @throws {PocketPayError} with code `INVALID_PUBLIC_KEY` for invalid keys,
 *   `ACCOUNT_NOT_FOUND` (status 404) for unfunded accounts, or `BALANCE_ERROR`
 *   for network/Horizon failures.
 */
export async function getBalance(
  publicKey: string,
  config?: Partial<SDKConfig>,
): Promise<AccountBalance> {
  validatePublicKey(publicKey);
  return _loadAccountBalance(publicKey, config);
}

/**
 * Fetches balance but returns a discriminated union instead of throwing for
 * unfunded accounts.
 *
 * - `{ status: "funded", publicKey, balance }` — the account exists on-chain.
 * - `{ status: "unfunded", publicKey }` — Horizon returned 404.
 *
 * Non-404 errors (5xx, network failures, etc.) are still thrown so genuine
 * failures are never silently swallowed.
 *
 * @param publicKey - Stellar public key (G...)
 * @param config - Optional SDK config overrides
 * @returns A {@link BalanceResult} discriminated union
 */
export async function getBalanceOrUnfunded(
  publicKey: string,
  config?: Partial<SDKConfig>,
): Promise<BalanceResult> {
  validatePublicKey(publicKey);
  try {
    const balance = await _loadAccountBalance(publicKey, config);
    return { status: 'funded' as const, publicKey, balance };
  } catch (error) {
    if (error instanceof PocketPayError && error.code === 'ACCOUNT_NOT_FOUND') {
      return { status: 'unfunded' as const, publicKey };
    }
    throw error;
  }
}

/**
 * Checks whether a Stellar account exists (is active and funded) on the ledger
 * without making consumers interpret balance errors.
 *
 * The public key is validated first; an invalid key throws a `PocketPayError`
 * with code `INVALID_PUBLIC_KEY`. For valid keys the helper queries Horizon and
 * resolves to a typed {@link AccountStatusResult}:
 *
 * - `{ status: "active", publicKey }` — the account exists on-chain.
 * - `{ status: "not_found", publicKey }` — Horizon returned 404 (unfunded).
 * - `{ status: "error", publicKey, error }` — lookup failed for another reason
 *   (network failure, 5xx, timeout, etc.); `error` is the underlying
 *   `PocketPayError`.
 *
 * Unlike {@link getBalanceOrUnfunded}, non-404 failures are returned as an
 * `"error"` status rather than thrown, making this safe for onboarding flows
 * that need a single exhaustive branch.
 *
 * @param publicKey - Stellar public key (G...)
 * @param config - Optional SDK config overrides
 * @returns A typed {@link AccountStatusResult}
 * @throws {PocketPayError} with code `INVALID_PUBLIC_KEY` for malformed keys
 *
 * @example
 * ```ts
 * const result = await getAccountStatus(wallet.publicKey);
 * if (result.status === 'active') {
 *   // account is funded and ready
 * } else if (result.status === 'not_found') {
 *   await fundTestnetAccount(wallet.publicKey);
 * } else {
 *   console.error('Lookup failed:', result.error?.code);
 * }
 * ```
 */
export async function getAccountStatus(
  publicKey: string,
  config?: Partial<SDKConfig>,
): Promise<AccountStatusResult> {
  validatePublicKey(publicKey);
  try {
    await _loadAccountBalance(publicKey, config);
    return { status: 'active', publicKey };
  } catch (error) {
    if (error instanceof PocketPayError && error.code === 'ACCOUNT_NOT_FOUND') {
      return { status: 'not_found', publicKey };
    }
    const pocketErr =
      error instanceof PocketPayError
        ? error
        : wrapError(error, 'Failed to fetch account status', 'ACCOUNT_STATUS_ERROR');
    return { status: 'error', publicKey, error: pocketErr };
  }
}

// ─── Private helpers ────────────────────────────────────────────────────────

/**
 * Internal: loads and maps Horizon balances for a public key.
 * Throws PocketPayError with ACCOUNT_NOT_FOUND (status 404) if unfunded,
 * or BALANCE_ERROR for any other failure.
 */
async function _loadAccountBalance(
  publicKey: string,
  config?: Partial<SDKConfig>,
): Promise<AccountBalance> {
  const server = getHorizonServer(config);
  const cfg = resolveConfig(config);
  try {
    const account = await withTimeout(
      'Horizon account lookup',
      cfg.timeout,
      server.loadAccount(publicKey),
    );
    const balances: AssetBalance[] = account.balances.map((bal: any) => {
      if (bal.asset_type === 'native') {
        return { asset: 'XLM', balance: bal.balance, issuer: '' };
      }
      return {
        asset: bal.asset_code || 'unknown',
        balance: bal.balance,
        issuer: bal.asset_issuer || '',
      };
    });
    const native = balances.find((b) => b.asset === 'XLM');
    return { publicKey, balances, nativeBalance: native?.balance ?? '0' };
  } catch (error) {
    if (error instanceof Error && (error as any).response?.status === 404) {
      throw new PocketPayError(
        `Account not found: ${publicKey}. It may not be funded yet.`,
        'ACCOUNT_NOT_FOUND', 404,
      );
    }
    throw wrapError(error, 'Failed to fetch balance', 'BALANCE_ERROR');
  }
}

// ─── Public functions ───────────────────────────────────────────────────────

/**
 * Fetches all asset balances for a Stellar account.
 *
 * @param publicKey - Stellar public key (G...) to query
 * @param config - Optional SDK config overrides
 * @returns {@link AccountBalance} with all asset balances and native XLM shortcut
 * @throws {PocketPayError} with code `ACCOUNT_NOT_FOUND` (HTTP 404) if the
 *   account has never been funded, or `BALANCE_ERROR` for other Horizon failures
 *
 * @see {@link getBalanceOrUnfunded} for a non-throwing alternative that returns
 *   a discriminated union instead of throwing on unfunded accounts.
 */


/**
 * Funds a testnet account via Friendbot (≈10,000 XLM).
 *
 * @remarks **Testnet only.** Calling this on mainnet throws immediately without
 * making any network request. Use the `network` config or the
 * `STELLAR_NETWORK` environment variable to set the active network.
 *
 * @param publicKey - Stellar public key (G...) of the account to fund
 * @returns A {@link FundResult} with the funded public key, transaction hash,
 *   ledger number, timestamp, fee, and Friendbot source account on success;
 *   or a descriptive `error` message on failure.
 * @throws {PocketPayError} with code `TESTNET_ONLY` if not on testnet,
 *   `INVALID_PUBLIC_KEY` for an invalid public key, `FRIENDBOT_ERROR` for
 *   non-2xx HTTP responses, or `FUND_ERROR` for network/fetch failures.
 *
 * @example
 * ```ts
 * const result = await fundTestnetAccount(wallet.publicKey);
 * if (result.success) {
 *   console.log('Funded! tx hash:', result.hash, 'ledger:', result.ledger);
 * }
 * ```
 */
export async function fundTestnetAccount(
  publicKey: string,
  config?: Partial<SDKConfig>
): Promise<FundResult> {
  validatePublicKey(publicKey);
  const cfg = resolveConfig(config);
  if (cfg.network !== 'testnet') {
    // Friendbot is a testnet-only service, so this is a capability that the
    // caller's configuration gates, not a malformed request.
    throw new CapabilityMismatchError({
      code: ErrorCode.WALLET_TESTNET_ONLY,
      module: 'wallet',
      operation: 'fundTestnetAccount',
      capability: 'wallet.testnet-funding',
      message:
        'fundTestnetAccount is only available on testnet. ' +
        'Set STELLAR_NETWORK=testnet or pass { network: "testnet" } to resolveConfig.',
    });
  }
  try {
    const client = new NetworkClient({
      baseUrl: getFriendbotUrl(),
      defaultTimeoutMs: cfg.timeout,
    });
    const data = await client.get<Record<string, unknown>>(
      `?addr=${encodeURIComponent(publicKey)}`,
      {
        operation: 'Friendbot funding request',
      },
    );
    return {
      success: true,
      publicKey,
      hash: typeof data['hash'] === 'string' ? data['hash'] : undefined,
      friendbotId: typeof data['id'] === 'string' ? data['id'] : undefined,
      ledger: typeof data['ledger'] === 'number' ? data['ledger'] : undefined,
      createdAt: typeof data['created_at'] === 'string' ? data['created_at'] : undefined,
      feeCharged: typeof data['fee_charged'] === 'string' ? data['fee_charged'] : undefined,
      friendbotAccount: typeof data['source_account'] === 'string' ? data['source_account'] : undefined,
    };
  } catch (error) {
    if (error instanceof PocketPayError) {
      // Map HTTP-level failures (including the typed NET_RATE_LIMITED and
      // NET_UNREACHABLE codes) to the Friendbot-specific error code, keeping
      // retryability so callers can still branch on error.retryable.
      if (error.code.startsWith('HTTP_ERROR_') || error.code === ErrorCode.NET_RATE_LIMITED || error.code === ErrorCode.NET_UNREACHABLE) {
        throw new PocketPayError(
          error.message,
          'FRIENDBOT_ERROR',
          { statusCode: error.statusCode, cause: error.cause },
          undefined,
          error.retryable,
        );
      }
      if (error.code === 'NETWORK_ERROR') {
        throw new PocketPayError(
          error.message,
          'FUND_ERROR',
          error.statusCode,
          error.cause,
        );
      }
      throw error;
    }
    throw wrapError(error, 'Failed to fund testnet account', 'FUND_ERROR');
  }
}

// ─── Safe Wrappers ──────────────────────────────────────────────────────────

export async function safeGetBalance(
  publicKey: string,
  config?: Partial<SDKConfig>
): Promise<PocketPayResult<AccountBalance>> {
  return toResult(() => getBalance(publicKey, config), 'Failed to fetch balance', 'BALANCE_ERROR');
}

export async function safeFundTestnetAccount(
  publicKey: string,
  config?: Partial<SDKConfig>
): Promise<PocketPayResult<FundResult>> {
  return toResult(() => fundTestnetAccount(publicKey, config), 'Failed to fund testnet account', 'FUND_ERROR');
}

/**
 * Fetches balance with an enriched result containing warnings and recovery hints.
 *
 * This is a pilot of the enhanced result pattern for balance queries. It wraps
 * {@link getBalance} and returns an {@link EnhancedPocketPayResult} that may
 * include:
 * - **Warnings** when the account has zero native XLM or has many assets
 *   (potential spam).
 * - **Recovery hints** on failure to guide the consumer toward a fix (e.g.
 *   "fund_account" for unfunded accounts, "check_network" for network errors).
 *
 * @param publicKey - Stellar public key (G...) to query
 * @param config - Optional SDK config overrides
 * @returns An enriched result with optional warnings and recovery hints
 */
export async function enhancedGetBalance(
  publicKey: string,
  config?: Partial<SDKConfig>,
): Promise<EnhancedPocketPayResult<AccountBalance>> {
  const warnings: ResultWarning[] = [];
  const recoveryHints: RecoveryHint[] = [];

  try {
    const balance = await getBalance(publicKey, config);

    if (balance.nativeBalance === '0.0000000' || balance.nativeBalance === '0') {
      warnings.push({
        code: 'ZERO_NATIVE_BALANCE',
        message: 'The account has no native XLM balance. Operations requiring XLM fees will fail.',
      });
    }

    if (balance.balances.length > 20) {
      warnings.push({
        code: 'MANY_ASSETS',
        message: `The account holds ${balance.balances.length} assets. Some wallets may have trouble displaying them all.`,
        metadata: { assetCount: balance.balances.length },
      });
    }

    return toEnhancedSuccessResult(balance, warnings, recoveryHints);
  } catch (error) {
    const pocketErr =
      error instanceof PocketPayError
        ? error
        : wrapError(error, 'Failed to fetch balance', 'BALANCE_ERROR');

    if (pocketErr.code === 'ACCOUNT_NOT_FOUND') {
      recoveryHints.push({
        action: 'fund_account',
        message: 'This account has not been funded yet. Use fundTestnetAccount() on testnet to activate it.',
        retryable: false,
      });
    }

    if (pocketErr.code === 'BALANCE_ERROR') {
      recoveryHints.push({
        action: 'check_network',
        message: 'Could not reach the Stellar Horizon server. Check your network connection and try again.',
        retryable: true,
        suggestedDelayMs: 2000,
      });
    }

    if (pocketErr.validation) {
      recoveryHints.push({
        action: 'check_input',
        message: `Fix the ${pocketErr.validation.field} field: ${pocketErr.validation.reason}.`,
        retryable: false,
      });
    }

    return toEnhancedFailureResult(pocketErr, warnings, recoveryHints);
  }
}

/**
 * Non-throwing wrapper for {@link enhancedGetBalance}.
 *
 * @param publicKey - Stellar public key (G...) to query
 * @param config - Optional SDK config overrides
 * @returns An enriched result that never throws
 */
export async function safeEnhancedGetBalance(
  publicKey: string,
  config?: Partial<SDKConfig>,
): Promise<EnhancedPocketPayResult<AccountBalance>> {
  return toEnhancedResult(() => getBalance(publicKey, config), {
    errorContext: 'Failed to fetch balance',
    errorCode: 'BALANCE_ERROR',
  });
}

// ─── Multi-Asset Balance Model ──────────────────────────────────────────────
export {
  calculateNativeReserves,
  parseMultiAssetBalance,
  getMultiAssetBalance,
  safeGetMultiAssetBalance,
  formatAssetBalanceDisplay,
  findAssetInMultiBalance,
} from './multi-asset';


