// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title ElvraVault
/// @notice Users deposit allow-listed tokens (USDG first). The Elvra backend watches `Deposited`
///         and credits the depositing wallet's account. Funds are swept to the treasury (a Safe).
/// @dev Credits are computed off-chain from the `received` amount, which is measured as a balance
///      difference so fee-on-transfer tokens can never over-credit.
contract ElvraVault is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct TokenConfig {
        bool allowed;
        uint128 minAmount; // per deposit, in token units
        uint128 maxAmount; // per deposit, in token units
    }

    mapping(address token => TokenConfig) public tokens;
    uint256 public depositCount;

    /// @notice The hot wallet that pays withdrawals. Its damage is capped by `payoutLimit` per UTC day.
    address public operator;
    mapping(address token => uint256) public payoutLimit;
    mapping(address token => mapping(uint256 day => uint256)) public paidOut;
    /// @notice Withdrawal ids already paid: the backend can retry safely, a withdrawal never pays twice.
    mapping(bytes32 withdrawalId => bool) public paid;

    /// @notice Tokens the operator may burn (the $ELVRA behind used credits), capped per UTC day.
    mapping(address token => uint256) public burnLimit;
    mapping(address token => mapping(uint256 day => uint256)) public burnedOn;
    mapping(bytes32 burnId => bool) public burned;

    event Deposited(address indexed account, address indexed token, uint256 received, uint256 indexed depositId);
    event TokenConfigured(address indexed token, bool allowed, uint128 minAmount, uint128 maxAmount);
    event Swept(address indexed token, address indexed to, uint256 amount);
    event PaidOut(bytes32 indexed withdrawalId, address indexed token, address indexed to, uint256 amount);
    event OperatorChanged(address operator);
    event PayoutLimitChanged(address indexed token, uint256 limit);
    event Burned(bytes32 indexed burnId, address indexed token, uint256 amount);
    event BurnLimitChanged(address indexed token, uint256 limit);

    error TokenNotAllowed(address token);
    error AmountOutOfRange(uint256 amount, uint256 minAmount, uint256 maxAmount);
    error NothingReceived();
    error ZeroAddress();
    error NotOperator();
    error AlreadyPaid(bytes32 withdrawalId);
    error PayoutLimitExceeded(uint256 requested, uint256 remainingToday);
    error AlreadyBurned(bytes32 burnId);
    error BurnLimitExceeded(uint256 requested, uint256 remainingToday);

    constructor(address initialOwner) Ownable(initialOwner) {}

    // ------------------------------------------------------------------ deposits

    /// @notice Deposit `amount` of `token`. Approve the vault first.
    function deposit(address token, uint256 amount) external whenNotPaused nonReentrant returns (uint256) {
        return _deposit(token, amount);
    }

    /// @notice Deposit with an EIP-2612 permit instead of a separate approve transaction.
    /// @dev The permit call is wrapped in try/catch so a front-run permit (already used) does not
    ///      block the deposit; transferFrom still enforces the allowance.
    function depositWithPermit(address token, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
        whenNotPaused
        nonReentrant
        returns (uint256)
    {
        try IERC20Permit(token).permit(msg.sender, address(this), amount, deadline, v, r, s) {} catch {}
        return _deposit(token, amount);
    }

    function _deposit(address token, uint256 amount) private returns (uint256 id) {
        TokenConfig memory c = tokens[token];
        if (!c.allowed) revert TokenNotAllowed(token);
        if (amount < c.minAmount || amount > c.maxAmount) revert AmountOutOfRange(amount, c.minAmount, c.maxAmount);

        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        if (received == 0) revert NothingReceived();

        id = ++depositCount;
        emit Deposited(msg.sender, token, received, id);
    }

    // ------------------------------------------------------------------ admin

    function configureToken(address token, bool allowed, uint128 minAmount, uint128 maxAmount) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        if (allowed && (minAmount == 0 || minAmount > maxAmount)) revert AmountOutOfRange(0, minAmount, maxAmount);
        tokens[token] = TokenConfig(allowed, minAmount, maxAmount);
        emit TokenConfigured(token, allowed, minAmount, maxAmount);
    }

    /// @notice Move funds to the treasury. Deposits already emitted stay credited.
    function sweep(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        IERC20(token).safeTransfer(to, amount);
        emit Swept(token, to, amount);
    }

    // ------------------------------------------------------------------ withdrawals

    /// @notice Pay a user's withdrawal from the vault. Only the operator; capped per token per UTC day.
    function payout(address token, address to, uint256 amount, bytes32 withdrawalId) external whenNotPaused nonReentrant {
        if (msg.sender != operator) revert NotOperator();
        if (to == address(0)) revert ZeroAddress();
        if (paid[withdrawalId]) revert AlreadyPaid(withdrawalId);
        uint256 day = block.timestamp / 1 days;
        uint256 used = paidOut[token][day];
        uint256 limit = payoutLimit[token];
        if (used + amount > limit) revert PayoutLimitExceeded(amount, limit > used ? limit - used : 0);
        paid[withdrawalId] = true;
        paidOut[token][day] = used + amount;
        IERC20(token).safeTransfer(to, amount);
        emit PaidOut(withdrawalId, token, to, amount);
    }

    /// @notice Burn deposited tokens that paid for used credits. Each burn id once; capped per day,
    ///         so a stolen operator key cannot destroy the tokens behind users' unused credits.
    function burnDeposited(address token, uint256 amount, bytes32 burnId) external whenNotPaused nonReentrant {
        if (msg.sender != operator) revert NotOperator();
        if (burned[burnId]) revert AlreadyBurned(burnId);
        uint256 day = block.timestamp / 1 days;
        uint256 used = burnedOn[token][day];
        uint256 limit = burnLimit[token];
        if (used + amount > limit) revert BurnLimitExceeded(amount, limit > used ? limit - used : 0);
        burned[burnId] = true;
        burnedOn[token][day] = used + amount;
        ERC20Burnable(token).burn(amount);
        emit Burned(burnId, token, amount);
    }

    function setBurnLimit(address token, uint256 limit) external onlyOwner {
        burnLimit[token] = limit;
        emit BurnLimitChanged(token, limit);
    }

    function setOperator(address newOperator) external onlyOwner {
        operator = newOperator;
        emit OperatorChanged(newOperator);
    }

    function setPayoutLimit(address token, uint256 limit) external onlyOwner {
        payoutLimit[token] = limit;
        emit PayoutLimitChanged(token, limit);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }
}
