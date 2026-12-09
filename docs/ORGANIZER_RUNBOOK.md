# Organizer runbook: ChallengeSponsor

This runbook covers deploying, piloting, and retiring the event's [ChallengeSponsor](../contracts/ChallengeSponsor.sol). Every step that spends funds or changes on-chain state is a separate go/no-go decision. Public addresses only belong in this repository; signing keys stay in the operator's environment.

## Fixed rules (set at deployment)

| Parameter | Value |
| :--- | :--- |
| Registry | `0x6971878d08a820dcd2ac83a879752788ade4f6c5` |
| Target | `ReferenceApp` `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` |
| Selector | `run(uint256)` = `0xa444f5e9` |
| Per-transaction gas cap | `300000`. It must stay above the kit's `fallbackGasLimit` (150000), which is used for `run(0)` because a reverting call can't be estimated |
| Operator | Address allowed to grant, top up, revoke, and pause. It can be the owner |

The contract deploys **paused**. Owner-only: unpause, vault settings, exit, ownership. Operator or owner: budgets and emergency pause.

## 1. Deploy and verify

```bash
export PATH=$HOME/.foundry/bin:$PATH
forge test                                        # 19 contract tests
forge create contracts/ChallengeSponsor.sol:ChallengeSponsor \
  --rpc-url "$PHAROS_RPC_URL" --private-key "$DEPLOYER_KEY" --broadcast \
  --constructor-args 0x6971878d08a820dcd2ac83a879752788ade4f6c5 \
    0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983 0xa444f5e9 300000 "$OPERATOR_ADDRESS"
```

Verify the source of `ChallengeSponsor` and `ReferenceApp` on pharosscan. Compiler settings are in [foundry.toml](../foundry.toml).

## 2. Set the cap, then lock

Order matters: set the cap first, lock second, unpause last.

```bash
cast send $SPONSOR "setVaultMaxGasPrice(uint256)" 20000000000 ...   # 20 gwei, same as the public sponsors
cast send $SPONSOR "fundAndLock()" --value <amount>ether ...
```

- The live gas price is 10 gwei. A 10 gwei cap leaves no headroom, so the kit could sign a `maxFeePerGas` above the cap and be rejected with `TX_SPONSOR_GASPRICE_TOO_HIGH`.
- The water level scales with the cap: about 200 PHRS at 10 gwei, about 400 PHRS at 20 gwei. Confirm the exact block parameters with the chain team before funding, and lock a buffer for fees above the floor.
- Funds are recoverable after the event (section 6).

## 3. Pilot with one reviewer trio

Grant the reviewer A and B, leave C ungranted, and unpause:

```bash
printf 'address\n<reviewer A>\n<reviewer B>\n' > pilot.csv
node scripts/organizer/grant_budgets.mjs grant --file pilot.csv --budget-phrs 0.01            # dry run
ORGANIZER_PRIVATE_KEY=... node scripts/organizer/grant_budgets.mjs grant --file pilot.csv --budget-phrs 0.01 --broadcast
cast send $SPONSOR "setPaused(bool)" false ...
```

The reviewer clones the tagged release, sets `PHAROS_CHALLENGE_SPONSOR` and their A/B/C keys, and runs:

```bash
./lab preflight
npm run challenge:01 -- --broadcast
npm run challenge:02 -- --broadcast
```

Record each item:

- [ ] B's `run(1)`: `INCLUDED`, status `0x1`, sender delta 0, budget reduced by `gasLimit * maxFeePerGas`.
- [ ] C's `run(1)`: declined. Note **whether it is included with a failed receipt or rejected before inclusion**, and **who paid**: the sender (negative delta) or the payer (zero delta).
- [ ] A's `run(0)`: approved, then reverts. Check that the `QuotaReserved` log is in the reverted receipt and A's budget fell by the logged reservation.
- [ ] B's budget is unchanged by everything A did.
- [ ] Measured gas used for `run(1)` and `run(0)`, including `willPay`.

A second reviewer repeats the run from a clean clone. If the decline evidence or fee attribution differs from the kit's assumptions, fix the kit before enrolling anyone.

## 4. Size budgets and enroll

Size budgets as reservation per call × planned calls × retry margin. At 10 gwei, one `run(0)` at 150000 gas reserves 0.0015 PHRS. A budget of 0.01 PHRS for A and B covers the published exercises with room for retries.

```bash
# Builder cohorts: A and B addresses (public). Re-running is safe: granted accounts are skipped.
ORGANIZER_PRIVATE_KEY=... node scripts/organizer/grant_budgets.mjs grant --file grant-ab.csv --budget-phrs 0.01 --broadcast
# Check every A/B is granted and every C is still zero.
node scripts/organizer/grant_budgets.mjs verify --file grant-ab.csv --zero-file c-addresses.csv
```

For bring-your-own-wallet teams, collect A and B addresses with a signed message from each, confirm both are activated, then grant them the same way.

## 5. During the event

- **Top-up:** `topUp(batchId, accounts, addWei)`. Use a descriptive, unique `batchId` such as `keccak256("2026-12-12-cohort-17")`. Replaying a batch ID changes nothing.
- **Abuse:** `revokeBudget(accounts)` sets budgets to zero. Revoked accounts can't be re-granted by accident.
- **Emergency:** the operator or owner calls `setPaused(true)`. Only the owner can resume.
- **Monitoring:** `./lab preflight` shows the locked balance, cap, and any pending exit. A declined transaction still costs the payer gas, so watch the balance for spam that names this sponsor as payer.

## 6. Retire and recover funds

```bash
cast send $SPONSOR "requestVaultExit()" ...      # full exit; sponsorship stops immediately
# wait getWithdrawDelayBlocks() = 256 blocks (about 6 minutes)
cast send $SPONSOR "claimVaultExit()" ...        # registry -> sponsor -> owner
```

This sequence was rehearsed on a local fork of Atlantic against the live registry code. A claim before the delay reverts with `Withdrawal not ready`; after the delay the full locked amount returned to the owner.
