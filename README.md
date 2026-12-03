# Pharos Atlantic `v18.0` Sponsored TX Starter Kit

Turnkey CLI, `0x53` RLP encoder, receipt forensics engine, and challenge katas for the **Pharos Atlantic Sponsored Transaction Quota Protection Challenge** (Chain ID `688689`).

> **Core Rule on `v18.0`**: **Activate once, run gasless after.** An address must complete one standard on-chain transaction (`nonce > 0`) before sending `0x53` sponsored transactions. Once activated, `0x53` preserves your original `msg.sender` with zero sender gas deduction when approved by a Sponsor contract.

## Pinned Protocol Rules (Read Before Broadcasting)

1. **Application reverts still burn quota & Payer gas**: `ISponsor.willPay(PaymentContext)` (`0x1e0cf379`) commits during validation *before* the target call runs. If `willPay` returns `true` and your target call later reverts (`status: 0x0`), **your quota still decrements and the Payer still pays `gasUsed`**.
2. **Upfront `gasLimit` reservation vs. `gasUsed` settlement**: Inside `willPay`, `gasUsed` is unknown, so quota policies reserve/deduct `gasLimit * maxFeePerGas` upfront (and unused gas refunds do not offset that initial check), while `SponsorRegistry` settles actual `gasUsed * effectiveGasPrice` at block end. This kit defaults to `ceil(eth_estimateGas * 1.20)`.
3. **Fee attribution rule for submissions**: Shared `SponsorRegistry` / Vault balance deltas alone are **not** valid proof on a shared testnet pool. Use `./lab inspect <txHash>` to attribute fees from `receipt.type` (`0x53`), `gasUsed * effectiveGasPrice`, sender balance deltas, and decoded Payer logs.
4. **Zero private keys in Git**: Never commit `.env`. Run `./lab proof-pack` before opening a PR—it scans your workspace and hard-fails if any secret key is detected.

## Network & Contract Proxies (`v18.0`)

| Item | Value |
| :--- | :--- |
| **Chain ID / Token** | `688689` / `PHRS` |
| **Explorer** | [https://atlantic.pharosscan.xyz/](https://atlantic.pharosscan.xyz/) |
| **Public RPC** | `https://atlantic.dplabs-internal.com` (`500 req / 5 min`, max `64` pending/sender — **configure a free ZAN or Alchemy URL in `.env` first!**) |
| **`FaucetSponsor` (Step 1 Warmup)** | `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356` (Proxy) |
| **`TargetedSponsor` (Step 2 Arena)** | `0x78e4F60a08118F57b63f063bAC296cC38a4adA66` (Proxy) |
| **`SponsorRegistry`** | `0x6971878d08a820dcd2ac83a879752788ade4f6c5` |

## 5-Minute Quickstart (Step 1 Warmup)

```bash
npm ci
cp .env.example .env
# Edit .env: set PHAROS_RPC_URL (ZAN/Alchemy recommended) and PRIVATE_KEY_WARMUP

./lab selfcheck                                  # Offline 0x53 RLP + 0x1e0cf379 selector check
./lab preflight                                  # Live Atlantic RPC, pool balances & account check
./lab activate --account warmup --broadcast      # Skips automatically if nonce > 0
./lab warmup --account warmup --broadcast        # 1 valid 0x53 tx + 1 rejected tx w/ predictions
```

Every command defaults to **safe dry-run preview** until `--broadcast` is passed. Add `--ci` to skip interactive hypothesis prompts.

## Core Challenge Workflow (Step 2)

After registering and receiving your pre-activated **A / B / C** account trio, add `PRIVATE_KEY_A`, `PRIVATE_KEY_B`, and `PRIVATE_KEY_C` to `.env`:
- **Account A**: Fixed quota — use for tampering & revert probes (`./lab probe revert --account A`).
- **Account B**: Fixed quota — **keep clean for your mandatory control transaction!** (`./lab` blocks accidental negative probes on `B`).
- **Account C**: Zero quota — use for `payerData` spoofing & unauthorized rejection checks (`./lab probe spoof --account C`).

### 1. Build 1 of 3 Reusable Engineering Deliverables (`tracks/`)

- **`tracks/01-policy-contract/`**: 8-field `ISponsor.sol` (`0x1e0cf379`) + `QuotaGuardSponsorTemplate.sol` starter.
- **`tracks/02-preflight-guard/`**: `SponsoredPreflightGuard` SDK catching target reverts and `gasLimit` bloat before signing.
- **`tracks/03-gasless-agent/`**: State-machine starter for the *"Activate once, run gasless after"* UX loop.

### 2. Run & Complete Your Boundary Verification Katas (`challenges/`)

Complete at least **2 boundaries** (plus Account B's clean control tx):

```bash
npm run challenge:01                  # Preview Identity & Call Isolation
npm run challenge:01 -- --broadcast   # Execute on Atlantic & write evidence/challenge-01-isolation.json

npm run challenge:02 -- --broadcast   # Execute Revert Burn & Mixed Call Attribution
npm run challenge:03 -- --broadcast   # Optional Bonus: Concurrent Last-1-Slot Race

./lab inspect <0x_tx_hash>            # Inspect any receipt's 3-layer fee attribution
./lab proof-pack                      # Run secret scan & generate SUBMISSION_PROOF.md
```

## Responsible Testing & Security Scope

Do **not** test against official production payers, other participants' credentials, DoS/flood traffic, or chain admin permissions. If you suspect a genuine protocol or contract vulnerability (distinct from documented revert/quota charges), stop testing immediately and report it privately via the official security channel listed in the Challenge Guide.
