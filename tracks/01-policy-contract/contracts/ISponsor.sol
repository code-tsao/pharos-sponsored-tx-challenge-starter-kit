// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/// @notice Pharos Atlantic 8-field native sponsorship interface (selector: 0x1e0cf379).
/// @dev Legacy 7-field PaymentContext definitions are obsolete on Atlantic.
interface ISponsor {
    struct Call {
        address to;
        uint256 value;
        bytes data;
    }

    struct PaymentContext {
        uint256 chainId;
        address sender;
        uint64 nonce;
        uint64 gasLimit;
        uint256 maxFeePerGas;
        uint256 effectivePriorityFeePerGas;
        Call[] calls;
        bytes payerData;
    }

    /// @notice Invoked during 0x53 validation before target execution.
    /// @dev Stateful storage writes committed here persist even if target execution later reverts!
    function willPay(PaymentContext calldata ctx) external returns (bool);
}

interface ISponsorRegistry {
    function lockFor(address sponsor) external payable;
    function lockedBalanceOf(address sponsor) external view returns (uint256);
    function withdraw(uint256 amount) external;
    function setMaxGasPrice(uint256 maxGasPrice) external;
}
