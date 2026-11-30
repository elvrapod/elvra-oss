// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @notice Ownership plus an emergency brake. The owner is meant to be a timelock, so every owner
///         action is announced onchain and waits out a delay. Stopping can't wait: the guardian (a
///         separate key or multisig) can pause at once, but it can't unpause or change anything else.
///         Resuming goes through the owner, and so through the delay.
abstract contract Guarded is Ownable2Step, Pausable {
    /// @notice May pause, nothing more.
    address public guardian;

    event GuardianChanged(address indexed previousGuardian, address indexed newGuardian);

    error NotGuardian();

    function setGuardian(address newGuardian) external onlyOwner {
        emit GuardianChanged(guardian, newGuardian);
        guardian = newGuardian;
    }

    /// @notice Stop the contract's guarded functions now. Owner or guardian.
    function pause() external {
        if (msg.sender != owner() && msg.sender != guardian) revert NotGuardian();
        _pause();
    }

    /// @notice Resume. Owner only, so behind the timelock's delay.
    function unpause() external onlyOwner {
        _unpause();
    }
}
