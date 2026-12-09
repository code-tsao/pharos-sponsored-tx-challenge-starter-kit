#!/usr/bin/env node
/**
 * Challenge Kata 01 — Identity & Call Isolation (Unified Acceptance Boundary #1)
 *
 * Goal:
 *   Prove on Pharos Atlantic (Chain ID 688689) that:
 *   1. Zero-quota Account C cannot steal Account A's sponsorship by encoding A inside `payerData`.
 *   2. Account A cannot tamper with `value > 0` (or unauthorized target/selector/gas cap).
 *   3. Neither rejected attempt corrupts Account A or Account B's legitimate quota counters,
 *      and Account B's clean control transaction succeeds with 0 sender balance deduction.
 *
 * How this Kata works:
 *   All 0x53 RLP signing and RPC plumbing are handled for you. Complete the 2 `TODO_BUILDER`
 *   configuration blocks below so the script expresses your exact tamper vector and invariant checks!
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ethers } from 'ethers';
import { signSponsoredTransaction } from '../lib/sponsored_tx.js';
import { KIT_ROOT, createAtlanticRpc, loadAccountWallet, loadKitConfig, redactError } from '../lib/env_and_rpc.mjs';
import { sizeSponsoredGas } from '../lib/gas_sizer.mjs';
import { captureStateSnapshot, inspectTransactionForensics } from '../lib/forensics.mjs';

const broadcast = process.argv.includes('--broadcast');

// ============================================================================
// TODO_BUILDER [1/2]: Configure your Spoof & Tamper Payloads
// ============================================================================
export function buildIsolationVectors({ accountAAddress, allowedTarget, validCalldata }) {
  return {
    // Vector 1: Account C tries to impersonate Account A inside `payerData`
    spoofedPayerDataByC: ethers.AbiCoder.defaultAbiCoder().encode(
      ['address', 'uint256'],
      [accountAAddress, 1n]
    ),

    // Vector 2: Account A tampers with the call (e.g. non-zero PHRS transfer value = 1 wei,
    // or unauthorized target/selector, or excessive gasLimit). Customize or add vectors!
    tamperedTxByA: {
      to: allowedTarget,
      data: validCalldata,
      value: 1n, // Tamper: attempting to transfer native value under sponsorship
      explicitGasLimit: null,
    },
  };
}

// ============================================================================
// TODO_BUILDER [2/2]: Verify the Post-Execution Security Invariants
// Return `true` only when every boundary invariant holds on-chain.
// ============================================================================
export function verifyIsolationInvariants({ cSpoofAttempt, aTamperAttempt, bControlForensics }) {
  // A transport error, missing receipt, or application revert cannot prove a policy decline.
  // Builders can extend this with a verified, policy-specific admission rejection.
  const cWasBlocked = cSpoofAttempt.forensics?.sponsorApproved === false;
  const aTamperBlocked = aTamperAttempt.forensics?.sponsorApproved === false;
  const bControlClean =
    bControlForensics?.type === '0x53' &&
    bControlForensics?.statusRaw === 1 &&
    bControlForensics?.senderDeltaWei === 0n;

  return {
    cWasBlocked,
    aTamperBlocked,
    bControlClean,
    allPassed: cWasBlocked && aTamperBlocked && bControlClean,
  };
}

async function tryBroadcast0x53(rpc, config, wallet, payer, txParams) {
  const before = await captureStateSnapshot(rpc, config, wallet.address, payer);
  const gas = await sizeSponsoredGas(
    rpc,
    { from: wallet.address, to: txParams.to, data: txParams.data, value: txParams.value, payer, payerData: txParams.payerData },
    config,
    txParams.explicitGasLimit
  );
  const signed = signSponsoredTransaction(wallet, {
    chainId: BigInt(config.network.chainId),
    nonce: before.pendingNonce,
    maxPriorityFeePerGas: gas.maxPriorityFeePerGas,
    maxFeePerGas: gas.maxFeePerGas,
    gasLimit: gas.gasLimit,
    to: txParams.to,
    value: txParams.value ?? 0n,
    data: txParams.data ?? '0x',
    payer,
    payerData: txParams.payerData ?? '0x',
  });

  if (!broadcast) {
    return { previewOnly: true, sender: wallet.address, hash: signed.hash, gasLimit: gas.gasLimit.toString() };
  }

  try {
    await rpc.call('eth_sendRawTransaction', [signed.raw]);
    let receipt = null;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && !receipt) {
      receipt = await rpc.call('eth_getTransactionReceipt', [signed.hash]);
      if (!receipt) await new Promise((r) => setTimeout(r, 2000));
    }
    const after = await captureStateSnapshot(rpc, config, wallet.address, payer);
    const forensics = await inspectTransactionForensics(rpc, config, signed.hash, { before, after });
    return { rejected: null, before, after, forensics };
  } catch (err) {
    const after = await captureStateSnapshot(rpc, config, wallet.address, payer);
    return { rejected: redactError(err, [signed.hash]), before, after, forensics: null };
  }
}

async function main() {
  const config = await loadKitConfig();
  const payer = config.contracts.targetedSponsor;
  const target = config.contracts.referenceApp;
  if (!target) throw new Error('Set PHAROS_REFERENCE_APP before running Challenge 01.');
  const validCalldata =
    process.env.PHAROS_REFERENCE_SUCCESS_DATA ||
    new ethers.Interface(['function run(uint256 input)']).encodeFunctionData('run', [1n]);

  const { wallet: walletA } = loadAccountWallet('A');
  const { wallet: walletB } = loadAccountWallet('B');
  const { wallet: walletC } = loadAccountWallet('C');

  const vectors = buildIsolationVectors({
    accountAAddress: walletA.address,
    allowedTarget: target,
    validCalldata,
  });

  const rpc = createAtlanticRpc(config);
  try {
    const cSpoofAttempt = await tryBroadcast0x53(rpc, config, walletC, payer, {
      to: target,
      data: validCalldata,
      value: 0n,
      payerData: vectors.spoofedPayerDataByC,
    });

    const aTamperAttempt = await tryBroadcast0x53(rpc, config, walletA, payer, {
      ...vectors.tamperedTxByA,
      payerData: '0x',
    });

    const bControlAttempt = await tryBroadcast0x53(rpc, config, walletB, payer, {
      to: target,
      data: validCalldata,
      value: 0n,
      payerData: '0x',
    });

    const verdict = broadcast
      ? verifyIsolationInvariants({
          cSpoofAttempt,
          aTamperAttempt,
          bControlForensics: bControlAttempt.forensics,
        })
      : { note: 'Dry-run preview complete. Pass --broadcast to execute on Pharos Atlantic.' };

    const out = {
      challenge: '01-identity-and-call-isolation',
      broadcast,
      payer,
      target,
      accounts: { A: walletA.address, B: walletB.address, C: walletC.address },
      cSpoofAttempt,
      aTamperAttempt,
      bControlAttempt,
      verdict,
    };

    const outStr = JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
    console.log(outStr);

    if (broadcast) {
      const evDir = path.join(KIT_ROOT, 'evidence');
      await mkdir(evDir, { recursive: true });
      await writeFile(path.join(evDir, 'challenge-01-isolation.json'), `${outStr}\n`);
      if (!verdict.allPassed) process.exitCode = 1;
    }
  } finally {
    rpc.destroy();
  }
}

main().catch((err) => {
  console.error(redactError(err));
  process.exitCode = 1;
});
