// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {ISponsor, ISponsorRegistry} from "./ISponsor.sol";

/**
 * @title QuotaGuardSponsorTemplate (Track 1 Starter)
 * @notice Minimal stateful sponsor policy template addressing 3 real Pharos 0x53 failure modes:
 *   1. Upfront gasLimit griefing: caps `ctx.gasLimit` so a tiny call cannot lock/burn 10x quota.
 *   2. Call tampering: restricts `to`, `value == 0`, and 4-byte function selector.
 *   3. Quota draining: enforces per-sender fixed budget + cooldown window.
 *
 * Builder Extension Ideas (do NOT submit unmodified!):
 *   - Verify an off-chain EIP-712 signed voucher or Merkle proof inside `ctx.payerData`.
 *   - Add circuit-breaker / dynamic per-epoch global budget caps tied to `lockedBalance()`.
 */
contract QuotaGuardSponsorTemplate is ISponsor {
    ISponsorRegistry public immutable registry;
    address public owner;
    bool public paused;

    address public allowedTarget;
    bytes4 public allowedSelector;
    uint256 public maxGasLimitPerTx;
    uint256 public cooldownSeconds;

    mapping(address => uint256) public remainingBudgetWei;
    mapping(address => uint256) public lastSponsoredAt;

    event PolicySponsored(
        address indexed sender,
        address indexed target,
        uint256 upfrontReservedWei,
        uint256 remainingWei
    );

    error OnlyOwner();
    error SponsorPaused();

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    constructor(
        address _registry,
        address _allowedTarget,
        bytes4 _allowedSelector,
        uint256 _maxGasLimitPerTx,
        uint256 _cooldownSeconds
    ) {
        registry = ISponsorRegistry(_registry);
        owner = msg.sender;
        allowedTarget = _allowedTarget;
        allowedSelector = _allowedSelector;
        maxGasLimitPerTx = _maxGasLimitPerTx;
        cooldownSeconds = _cooldownSeconds;
    }

    function grantBudget(address user, uint256 budgetWei) external onlyOwner {
        remainingBudgetWei[user] = budgetWei;
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
    }

    function fundAndLock() external payable onlyOwner {
        registry.lockFor{value: msg.value}(address(this));
    }

    function setVaultMaxGasPrice(uint256 priceWei) external onlyOwner {
        registry.setMaxGasPrice(priceWei);
    }

    function lockedBalance() external view returns (uint256) {
        return registry.lockedBalanceOf(address(this));
    }

    /// @inheritdoc ISponsor
    function willPay(PaymentContext calldata ctx) external override returns (bool) {
        if (paused) revert SponsorPaused();

        // The native frame calls as the recovered sender. Direct callers can only debit themselves.
        if (ctx.sender != msg.sender) return false;

        // 1. Enforce single-call, zero-value, target + selector allowlist
        if (ctx.calls.length != 1) return false;
        Call calldata c = ctx.calls[0];
        if (c.to != allowedTarget || c.value != 0 || c.data.length < 4) return false;
        bytes4 sel = bytes4(c.data[:4]);
        if (allowedSelector != bytes4(0) && sel != allowedSelector) return false;

        // 2. Prevent gasLimit over-allocation from burning excessive upfront budget
        if (ctx.gasLimit > maxGasLimitPerTx) return false;

        // 3. Enforce cooldown & upfront worst-case fee budget (`gasLimit * maxFeePerGas`)
        if (block.timestamp < lastSponsoredAt[ctx.sender] + cooldownSeconds) return false;

        uint256 upfrontCost = ctx.gasLimit * ctx.maxFeePerGas;
        uint256 avail = remainingBudgetWei[ctx.sender];
        if (avail < upfrontCost) return false;

        unchecked {
            remainingBudgetWei[ctx.sender] = avail - upfrontCost;
        }
        lastSponsoredAt[ctx.sender] = block.timestamp;

        emit PolicySponsored(ctx.sender, c.to, upfrontCost, remainingBudgetWei[ctx.sender]);
        return true;
    }
}
