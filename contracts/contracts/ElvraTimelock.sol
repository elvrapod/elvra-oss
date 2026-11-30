// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/// @notice Owner of every Elvra contract on a public network: each owner action is scheduled onchain
///         and can only run after `minDelay`, so anyone can see a change (a new operator, a sweep, new
///         limits) coming and withdraw first. OpenZeppelin's TimelockController, unchanged.
contract ElvraTimelock is TimelockController {
    constructor(uint256 minDelay, address[] memory proposers, address[] memory executors, address admin)
        TimelockController(minDelay, proposers, executors, admin)
    {}
}
