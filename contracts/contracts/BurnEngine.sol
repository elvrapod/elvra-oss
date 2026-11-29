// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface ISwapRouter {
    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts);
}

interface IPriceFeed {
    function decimals() external view returns (uint8);
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @title BurnEngine
/// @notice Holds the burn reserve: the share of Elvra's margin set aside in USDG. The operator
///         turns it into $ELVRA on the market and burns every token it buys. The reserve has no
///         withdraw function: USDG that enters can only leave as a buy that ends in a burn.
///
///         Guards: a daily cap on USDG spent, and every buy must ask for at least the price-feed
///         amount minus `maxSlippageBps`, so the operator cannot buy at a bad price on purpose.
contract BurnEngine is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_SLIPPAGE_CAP_BPS = 500; // the owner can never allow more than 5%

    IERC20 public immutable usdg;
    ERC20Burnable public immutable elvra;
    uint8 public immutable usdgDecimals;

    ISwapRouter public router;
    IPriceFeed public priceFeed; // USD per whole $ELVRA
    uint256 public maxPriceAgeSec;
    uint256 public maxSlippageBps;
    uint256 public dailyCap; // USDG units per UTC day
    address public operator;

    mapping(uint256 day => uint256 spent) public spentOn;
    uint256 public totalUsdgSpent;
    uint256 public totalBurned;

    event BoughtAndBurned(uint256 usdgIn, uint256 elvraBurned, uint256 priceUsd8);
    event RouterChanged(address router);
    event PriceFeedChanged(address feed, uint256 maxPriceAgeSec);
    event LimitsChanged(uint256 dailyCap, uint256 maxSlippageBps);
    event OperatorChanged(address operator);

    error NotOperator();
    error DailyCapExceeded(uint256 requested, uint256 remainingToday);
    error SlippageTooHigh(uint256 minOut, uint256 floor);
    error StalePrice();
    error BadPrice();
    error NothingBought();
    error BadLimits();

    constructor(
        address initialOwner,
        IERC20 usdg_,
        uint8 usdgDecimals_,
        ERC20Burnable elvra_,
        ISwapRouter router_,
        IPriceFeed priceFeed_,
        uint256 maxPriceAgeSec_,
        uint256 dailyCap_,
        uint256 maxSlippageBps_,
        address operator_
    ) Ownable(initialOwner) {
        if (maxSlippageBps_ > MAX_SLIPPAGE_CAP_BPS) revert BadLimits();
        usdg = usdg_;
        usdgDecimals = usdgDecimals_;
        elvra = elvra_;
        router = router_;
        priceFeed = priceFeed_;
        maxPriceAgeSec = maxPriceAgeSec_;
        dailyCap = dailyCap_;
        maxSlippageBps = maxSlippageBps_;
        operator = operator_;
    }

    /// @notice Price of one whole $ELVRA in USD, scaled to 8 decimals, from the feed.
    function priceUsd8() public view returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = priceFeed.latestRoundData();
        if (answer <= 0) revert BadPrice();
        if (block.timestamp - updatedAt > maxPriceAgeSec) revert StalePrice();
        uint8 d = priceFeed.decimals();
        return d >= 8 ? uint256(answer) / 10 ** (d - 8) : uint256(answer) * 10 ** (8 - d);
    }

    /// @notice Least $ELVRA (wei) a buy of `usdgIn` may accept: feed amount minus the slippage allowance.
    function minOutFor(uint256 usdgIn) public view returns (uint256) {
        uint256 expected = (usdgIn * 1e18 * 1e8) / (10 ** usdgDecimals * priceUsd8());
        return (expected * (10_000 - maxSlippageBps)) / 10_000;
    }

    function remainingToday() public view returns (uint256) {
        uint256 s = spentOn[block.timestamp / 1 days];
        return s >= dailyCap ? 0 : dailyCap - s;
    }

    /// @notice Buy $ELVRA with `usdgIn` from the reserve and burn all of it.
    function buyAndBurn(uint256 usdgIn, uint256 minOut, uint256 deadline) external whenNotPaused nonReentrant returns (uint256 burned) {
        if (msg.sender != operator) revert NotOperator();
        uint256 left = remainingToday();
        if (usdgIn > left) revert DailyCapExceeded(usdgIn, left);
        uint256 floor = minOutFor(usdgIn);
        if (minOut < floor) revert SlippageTooHigh(minOut, floor);

        spentOn[block.timestamp / 1 days] += usdgIn;
        totalUsdgSpent += usdgIn;

        address[] memory path = new address[](2);
        path[0] = address(usdg);
        path[1] = address(elvra);
        uint256 before = IERC20(address(elvra)).balanceOf(address(this));
        usdg.forceApprove(address(router), usdgIn);
        router.swapExactTokensForTokens(usdgIn, minOut, path, address(this), deadline);
        usdg.forceApprove(address(router), 0);
        burned = IERC20(address(elvra)).balanceOf(address(this)) - before;
        // checked here too, so a faulty or hostile router cannot under-deliver
        if (burned == 0 || burned < minOut) revert NothingBought();
        elvra.burn(burned);
        totalBurned += burned;
        emit BoughtAndBurned(usdgIn, burned, priceUsd8());
    }

    // ------------------------------------------------------------------ owner (a multisig)

    function setRouter(ISwapRouter r) external onlyOwner {
        router = r;
        emit RouterChanged(address(r));
    }

    function setPriceFeed(IPriceFeed f, uint256 maxAgeSec) external onlyOwner {
        priceFeed = f;
        maxPriceAgeSec = maxAgeSec;
        emit PriceFeedChanged(address(f), maxAgeSec);
    }

    function setLimits(uint256 dailyCap_, uint256 maxSlippageBps_) external onlyOwner {
        if (maxSlippageBps_ > MAX_SLIPPAGE_CAP_BPS) revert BadLimits();
        dailyCap = dailyCap_;
        maxSlippageBps = maxSlippageBps_;
        emit LimitsChanged(dailyCap_, maxSlippageBps_);
    }

    function setOperator(address o) external onlyOwner {
        operator = o;
        emit OperatorChanged(o);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }
}
