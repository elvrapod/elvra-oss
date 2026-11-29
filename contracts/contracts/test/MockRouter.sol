// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice TEST ONLY. A two-token "DEX" that swaps tokenIn for tokenOut from its own inventory at a
///         fixed rate (tokenOut wei per tokenIn unit, scaled by 1e18). `shortBy` makes it deliver less
///         than it promised, to test that BurnEngine checks what actually arrived.
contract MockRouter {
    uint256 public rate; // out = in * rate / 1e18
    uint256 public shortBy;

    constructor(uint256 rate_) {
        rate = rate_;
    }

    function setRate(uint256 r) external {
        rate = r;
    }

    function setShortBy(uint256 s) external {
        shortBy = s;
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts)
    {
        require(block.timestamp <= deadline, "expired");
        uint256 out = (amountIn * rate) / 1e18;
        require(out >= amountOutMin, "slippage");
        IERC20(path[0]).transferFrom(msg.sender, address(this), amountIn);
        IERC20(path[1]).transfer(to, out - shortBy);
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = out;
    }
}
