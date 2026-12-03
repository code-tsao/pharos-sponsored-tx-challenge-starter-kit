# Working on the Pharos Sponsored TX Challenge Starter Kit

This kit helps builders sign sponsored transactions and verify who paid for them on Pharos Atlantic testnet (chain ID `688689`). Start with [README.md](README.md) for the challenge workflow and account roles.

## Local setup and verification

Use a Node.js release supported by [package.json](package.json). From the repository root, install the locked dependencies and run the offline checks.

```sh
npm ci
./lab --help
./lab selfcheck
```

The selfcheck runs offline with a built-in test wallet. It verifies the sponsor selector, canonical RLP encoding, and sender and hash recovery across 256 signed transactions. A successful run prints `"passed": true`. You can run it before configuring an RPC endpoint or wallet.

## Where to make changes

| When changing | Start here |
| --- | --- |
| CLI commands, flags, prompts, or reports | [scripts/lab.mjs](scripts/lab.mjs). Both `./lab` and the `pharos-lab` executable use this entry point. |
| Transaction encoding, signing, or decoding | [lib/sponsored_tx.js](lib/sponsored_tx.js). Keep the eight-field `willPay` tuple consistent with the [contract ABI](abi/contracts.json) and [Solidity interface](tracks/01-policy-contract/contracts/ISponsor.sol). |
| Network settings or account loading | [config.atlantic.json](config.atlantic.json) holds defaults. [lib/env_and_rpc.mjs](lib/env_and_rpc.mjs) applies overrides and creates the RPC client. Shell variables take precedence over the local `.env`. |
| Gas estimates or fee attribution | [lib/gas_sizer.mjs](lib/gas_sizer.mjs) calculates the upfront budget. [lib/forensics.mjs](lib/forensics.mjs) interprets receipts, balance changes, and sponsor logs. |
| Challenge exercises or starter implementations | [challenges/](challenges/) contains the exercises. [tracks/](tracks/) contains the Solidity sponsor policy, preflight guard, and gasless agent examples. |

## Protocol behavior to preserve

- An activated sender has a confirmed nonce greater than zero. A sponsored transaction uses type `0x53` and preserves the sender as `msg.sender`.
- The sponsor evaluates `willPay` (selector `0x1e0cf379`) before the target call. An approved transaction can consume quota and charge the payer even when the target reverts.
- The upfront budget is `gasLimit * maxFeePerGas`. For the settled fee, use `gasUsed * effectiveGasPrice` from the receipt. Use the transaction type, sender balance change, and sponsor logs to attribute that fee.

## Live commands and generated files

`./lab preflight` reads the configured network and includes the RPC URL in its output. Redact credentials in that URL before sharing it. Transaction previews can also query RPC and load a configured wallet. Omit `--broadcast` for previews. The CLI treats its presence as authorization to submit, even in `--broadcast false`. Keep account B available for the challenge's successful control transaction.

Keep testnet wallet keys in the local environment or the ignored `.env` file. Use [.env.example](.env.example) for variable names. Detailed reports go in the ignored `reports/` directory. For a challenge submission, `./lab proof-pack` scans for leaked keys and writes `evidence/boundary-summary.json` and `SUBMISSION_PROOF.md`. Review those files before sharing them.
