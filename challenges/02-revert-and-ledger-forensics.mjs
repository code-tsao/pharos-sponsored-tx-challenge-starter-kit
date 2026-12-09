#!/usr/bin/env node
/**
 * Challenge Kata 02 — Non-Obvious Ledger & Revert Accounting (Boundary #2)
 *
 * Goal:
 *   Demonstrate on Pharos Atlantic (Chain ID 688689) why shared Vault balance diffs are
 *   NOT sufficient for fee attribution, and prove two counter-intuitive 0x53 rules:
 *   1. A sponsored 0x53 call whose target reverts (`input = 0` -> receipt status `0x0`)
 *      STILL consumes quota and charges actual gas (`gasUsed * effectiveGasPrice`) to the Payer,
 *      while Sender A's PHRS balance delta is `0`.
 *   2. A direct self-paid `0x02` call to `ISponsor.willPay` charges Sender A directly for gas,
 *      not the SponsorRegistry pool.
 *   3. Account B's reserved quota remains unaffected and executes a clean control 0x53 tx.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ethers } from 'ethers';
import { WILLPAY_SIGNATURE, signSponsoredTransaction } from '../lib/sponsored_tx.js';
import { KIT_ROOT, createAtlanticRpc, loadAccountWallet, loadKitConfig, redactError } from '../lib/env_and_rpc.mjs';
import { sizeSponsoredGas } from '../lib/gas_sizer.mjs';
import { captureStateSnapshot, inspectTransactionForensics } from '../lib/forensics.mjs';

const broadcast = process.argv.includes('--broadcast');

// ============================================================================
// TODO_BUILDER: Reconcile exact fee bearer & ledger invariants from receipts
// ============================================================================
export function reconcileLedgerAccounting({ aRevertStep, aDirectWillPayStep, bControlStep }) {
  const revertf = aRevertStep.forensics;
  const directf = aDirectWillPayStep.forensics;
  const controlf = bControlStep.forensics;

  // 1. Business revert under 0x53: status is 0, Sender A paid 0 PHRS, Payer bore actualGasFeeWei
  const revertChargedToPayer =
    revertf?.type === '0x53' &&
    revertf?.statusRaw === 0 &&
    revertf.sponsorApproved === true &&
    revertf?.senderDeltaWei === 0n &&
    BigInt(revertf?.actualGasFeeWei ?? 0n) > 0n;

  // 2. Direct 0x02 call to willPay: Sender A bore its own gas (senderDeltaWei == -actualGasFeeWei)
  const directChargedToSender =
    directf &&
    directf.type !== '0x53' &&
    directf.senderDeltaWei === -BigInt(directf.actualGasFeeWei);

  // 3. Account B control 0x53: status is 1, Sender B paid 0 PHRS
  const bControlIntact =
    controlf?.type === '0x53' &&
    controlf?.statusRaw === 1 &&
    controlf?.senderDeltaWei === 0n;

  return {
    revertChargedToPayer,
    directChargedToSender,
    bControlIntact,
    allPassed: Boolean(revertChargedToPayer && directChargedToSender && bControlIntact),
  };
}

async function runSponsored(rpc, config, wallet, payer, to, data, explicitGasLimit = null) {
  const before = await captureStateSnapshot(rpc, config, wallet.address, payer);
  const gas = await sizeSponsoredGas(
    rpc,
    { from: wallet.address, to, data, value: 0n, payer, payerData: '0x' },
    config,
    explicitGasLimit
  );
  const signed = signSponsoredTransaction(wallet, {
    chainId: BigInt(config.network.chainId),
    nonce: before.pendingNonce,
    maxPriorityFeePerGas: gas.maxPriorityFeePerGas,
    maxFeePerGas: gas.maxFeePerGas,
    gasLimit: gas.gasLimit,
    to,
    value: 0n,
    data,
    payer,
    payerData: '0x',
  });

  if (!broadcast) {
    return { previewOnly: true, sender: wallet.address, hash: signed.hash, gasLimit: gas.gasLimit };
  }

  await rpc.call('eth_sendRawTransaction', [signed.raw]);
  let receipt = null;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !receipt) {
    receipt = await rpc.call('eth_getTransactionReceipt', [signed.hash]);
    if (!receipt) await new Promise((r) => setTimeout(r, 2000));
  }
  const after = await captureStateSnapshot(rpc, config, wallet.address, payer);
  const forensics = await inspectTransactionForensics(rpc, config, signed.hash, { before, after });
  return { before, after, forensics };
}

async function runDirectSelfPaidWillPay(rpc, config, wallet, payer) {
  const iface = new ethers.Interface([`function ${WILLPAY_SIGNATURE} returns (bool)`]);
  const calldata = iface.encodeFunctionData('willPay', [
    [BigInt(config.network.chainId), wallet.address, 0n, 100_000n, 1_000_000_000n, 0n, [[payer, 0n, '0x']], '0x'],
  ]);
  if (!broadcast) {
    return { previewOnly: true, sender: wallet.address, to: payer, selector: calldata.slice(0, 10) };
  }
  const before = await captureStateSnapshot(rpc, config, wallet.address, payer);
  const gasPrice = BigInt(await rpc.call('eth_gasPrice', []));
  const connected = wallet.connect(rpc.provider);
  const txResp = await connected.sendTransaction({
    to: payer,
    data: calldata,
    gasLimit: 120_000n,
    maxFeePerGas: gasPrice,
    maxPriorityFeePerGas: 0n,
  });
  let receipt = null;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !receipt) {
    receipt = await rpc.call('eth_getTransactionReceipt', [txResp.hash]);
    if (!receipt) await new Promise((r) => setTimeout(r, 2000));
  }
  const after = await captureStateSnapshot(rpc, config, wallet.address, payer);
  const forensics = await inspectTransactionForensics(rpc, config, txResp.hash, { before, after });
  return { before, after, forensics };
}

async function main() {
  const config = await loadKitConfig();
  const payer = config.contracts.targetedSponsor;
  const target = config.contracts.referenceApp;
  if (!target) {
    throw new Error('Set PHAROS_REFERENCE_APP in .env before running Challenge 02.');
  }

  const appIface = new ethers.Interface(['function run(uint256 input)']);
  const revertData = process.env.PHAROS_REFERENCE_REVERT_DATA || appIface.encodeFunctionData('run', [0n]);
  const successData = process.env.PHAROS_REFERENCE_SUCCESS_DATA || appIface.encodeFunctionData('run', [1n]);

  const { wallet: walletA } = loadAccountWallet('A');
  const { wallet: walletB } = loadAccountWallet('B');

  const rpc = createAtlanticRpc(config);
  try {
    // Pass explicit fallback gasLimit on the reverting call because eth_estimateGas reverts on input=0!
    const aRevertStep = await runSponsored(
      rpc,
      config,
      walletA,
      payer,
      target,
      revertData,
      BigInt(config.gas.fallbackGasLimit)
    );
    const aDirectWillPayStep = await runDirectSelfPaidWillPay(rpc, config, walletA, payer);
    const bControlStep = await runSponsored(rpc, config, walletB, payer, target, successData);

    const verdict = broadcast
      ? reconcileLedgerAccounting({ aRevertStep, aDirectWillPayStep, bControlStep })
      : { note: 'Dry-run preview complete. Pass --broadcast to execute on Pharos Atlantic.' };

    const out = {
      challenge: '02-revert-and-ledger-forensics',
      broadcast,
      payer,
      target,
      aRevertStep,
      aDirectWillPayStep,
      bControlStep,
      verdict,
    };
    const outStr = JSON.stringify(out, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
    console.log(outStr);

    if (broadcast) {
      const evDir = path.join(KIT_ROOT, 'evidence');
      await mkdir(evDir, { recursive: true });
      await writeFile(path.join(evDir, 'challenge-02-ledger-forensics.json'), `${outStr}\n`);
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
