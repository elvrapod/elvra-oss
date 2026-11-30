// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @notice Testnet stand-in for $ELVRA: the same interface, a name nobody can mistake for the real
///         token. Never deployed to a mainnet.
contract TestElvraToken is ERC20, ERC20Burnable, ERC20Permit {
    constructor(address recipient, uint256 supply) ERC20("Elvra Test", "tELVRA") ERC20Permit("Elvra Test") {
        _mint(recipient, supply);
    }
}
