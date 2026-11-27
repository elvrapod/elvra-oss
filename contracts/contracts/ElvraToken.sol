// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title ElvraToken ($ELVRA)
/// @notice Fixed supply: the whole supply is minted once to `recipient` at deployment and there is
///         no mint function afterwards. Anyone can burn their own tokens; the Elvra vault burns the
///         tokens behind used credits every period.
/// @dev No owner, no pause, no blacklist, no fees: the contract has no admin powers at all.
contract ElvraToken is ERC20, ERC20Burnable, ERC20Permit {
    constructor(address recipient, uint256 supply) ERC20("Elvra", "ELVRA") ERC20Permit("Elvra") {
        _mint(recipient, supply);
    }
}
