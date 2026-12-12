/**
 * Track 2 Starter — Preflight Quota Guard & Pool Watermark SDK
 *
 * Problem this solves:
 *   On Pharos Atlantic, if `willPay` approves a 0x53 transaction and the target contract later
 *   reverts (e.g., invalid user input `0`), the user's quota AND the Payer's SponsorRegistry
 *   balance are STILL debited! Meanwhile, over-padding `gasLimit` silently burns extra quota
 *   inside `willPay` even when actual `gasUsed` is small.
 *
 * Extend this module into a reusable SDK, relayer middleware, or monitoring CLI!
 */

import { ethers } from 'ethers';
import { signSponsoredTransaction } from '../../lib/sponsored_tx.js';
import { sizeSponsoredGas } from '../../lib/gas_sizer.mjs';
import { isChallengeSponsor } from '../../lib/forensics.mjs';
import { readChallengeGasCap } from '../../lib/sponsored_step.mjs';

const registryIface = new ethers.Interface([
  'function lockedBalanceOf(address sponsor) view returns (uint256)',
]);

export class SponsoredPreflightGuard {
  constructor(rpc, config, options = {}) {
    this.rpc = rpc;
    this.config = config;
    this.minPoolWatermarkWei = options.minPoolWatermarkWei ?? ethers.parseEther('0.5');
    this.maxAllowedGasLimit = BigInt(options.maxAllowedGasLimit ?? 500_000n);
  }

  /**
   * Runs 3 pre-broadcast checks before signing a 0x53 transaction:
   *   1. Check sender account existence from its confirmed nonce or balance.
   *   2. SponsorRegistry pool watermark check (`lockedBalanceOf(payer)`).
   *   3. Target execution simulation (`eth_call`) + tight +20% `eth_estimateGas` sizing
   *      to block business-layer reverts BEFORE they burn on-chain quota!
   */
  async validateAndSign(senderWallet, txRequest) {
    const [latestNonceHex, pendingNonceHex] = await Promise.all([
      this.rpc.call('eth_getTransactionCount', [senderWallet.address, 'latest']),
      this.rpc.call('eth_getTransactionCount', [senderWallet.address, 'pending']),
    ]);

    if (BigInt(latestNonceHex) === 0n && BigInt(await this.rpc.call('eth_getBalance', [senderWallet.address, 'latest'])) === 0n) {
      return {
        approved: false,
        reason: 'SENDER_NOT_ACTIVATED',
        remediation: 'Fund the sender from the Atlantic faucet to create the account.',
      };
    }

    // Check SponsorRegistry pool health
    const poolRaw = await this.rpc.call('eth_call', [
      {
        to: this.config.contracts.sponsorRegistry,
        data: registryIface.encodeFunctionData('lockedBalanceOf', [txRequest.payer]),
      },
      'latest',
    ]);
    const poolBalanceWei = BigInt(poolRaw);
    if (poolBalanceWei < this.minPoolWatermarkWei) {
      return {
        approved: false,
        reason: 'SPONSOR_POOL_BELOW_WATERMARK',
        poolBalancePros: ethers.formatEther(poolBalanceWei),
      };
    }

    // Cap the sponsored estimate at the sponsor's per-tx gas limit. Without a ceiling the node
    // estimates at its default gas cap, willPay rejects it (GasLimitTooHigh) and every call fails.
    // Callers using another sponsor can pass txRequest.estimateGasCeiling explicitly.
    const estimateGasCeiling =
      txRequest.estimateGasCeiling ??
      (isChallengeSponsor(this.config, txRequest.payer)
        ? await readChallengeGasCap(this.rpc, txRequest.payer)
        : null);

    // Tight +20% gas sizing so willPay doesn't over-deduct user quota
    const gasPlan = await sizeSponsoredGas(
      this.rpc,
      {
        from: senderWallet.address,
        to: txRequest.to,
        data: txRequest.data,
        value: txRequest.value,
        payer: txRequest.payer,
        payerData: txRequest.payerData,
        estimateGasCeiling,
      },
      this.config
    );

    if (gasPlan.estimationError) {
      return { approved: false, reason: 'SPONSORED_ESTIMATE_FAILED' };
    }

    if (gasPlan.gasLimit > this.maxAllowedGasLimit) {
      return {
        approved: false,
        reason: 'GAS_LIMIT_EXCEEDS_POLICY_CAP',
        computedGasLimit: gasPlan.gasLimit.toString(),
      };
    }

    // Simulate the buffered gas limit and fee caps that the wallet will actually sign.
    try {
      await this.rpc.call(
        'eth_call',
        [
          {
            from: senderWallet.address,
            to: txRequest.to,
            data: txRequest.data || '0x',
            value: ethers.toQuantity(txRequest.value ?? 0n),
            gas: ethers.toQuantity(gasPlan.gasLimit),
            maxFeePerGas: ethers.toQuantity(gasPlan.maxFeePerGas),
            maxPriorityFeePerGas: ethers.toQuantity(gasPlan.maxPriorityFeePerGas),
            payer: txRequest.payer,
            payerData: txRequest.payerData || '0x',
          },
          'latest',
        ]
      );
    } catch (simErr) {
      return {
        approved: false,
        reason: 'SPONSORED_SIMULATION_FAILED',
        savedQuotaBurn: true,
        detail: String(simErr?.shortMessage || simErr?.message || simErr).slice(0, 240),
      };
    }

    const signed = signSponsoredTransaction(senderWallet, {
      chainId: BigInt(this.config.network.chainId),
      nonce: BigInt(pendingNonceHex),
      maxPriorityFeePerGas: gasPlan.maxPriorityFeePerGas,
      maxFeePerGas: gasPlan.maxFeePerGas,
      gasLimit: gasPlan.gasLimit,
      to: txRequest.to,
      value: txRequest.value ?? 0n,
      data: txRequest.data ?? '0x',
      payer: txRequest.payer,
      payerData: txRequest.payerData ?? '0x',
    });

    return {
      approved: true,
      gasPlan,
      signed,
    };
  }
}
