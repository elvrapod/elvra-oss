// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title UsagePool
/// @notice Holds the fixed Usage Pool of $ELVRA and pays it out as rebates for paid compute.
///         Every week the poster publishes one Merkle root of (account, amount) rebates together
///         with the network's cumulative paid usage. The contract refuses any root that would
///         pay more than the era schedule allows for that much usage, so the poster can never
///         hand out more than the published rules say.
///
///         Era schedule: era 1 lasts `era1Ucr` of paid usage and pays `era1Rate` tokens (wei) per
///         credit; each next era is twice as long and pays a quarter of the rate, so each era
///         pays half of what is left. Unclaimed rebates expire after `claimWindow` and go back
///         to the pool. Nobody can withdraw the pool: tokens leave only through claims.
/// @dev Usage is in µcr (1 credit = 1e6 µcr). Leaves are keccak256(bytes.concat(keccak256(
///      abi.encode(epoch, account, amount)))), the OpenZeppelin StandardMerkleTree convention.
contract UsagePool is Ownable2Step, Pausable {
    using SafeERC20 for IERC20;

    uint256 public constant UCR_PER_CREDIT = 1e6;
    uint256 private constant MAX_ERAS = 64;

    IERC20 public immutable token;
    uint256 public immutable era1Ucr;
    uint256 public immutable era1Rate; // token wei per whole credit in era 1
    uint64 public immutable claimWindow;

    struct Epoch {
        bytes32 root;
        uint256 total;
        uint256 claimed;
        uint256 cumulativeUcr;
        uint64 deadline;
        bool expired;
    }

    address public poster;
    uint64 public lastEpoch;
    uint256 public lastCumulativeUcr;
    /// @notice Tokens promised by posted roots and not expired (claimed or still claimable).
    uint256 public allocated;
    uint256 public totalClaimed;

    mapping(uint64 epoch => Epoch) public epochs;
    mapping(uint64 epoch => mapping(address account => bool)) public claimed;

    event Posted(uint64 indexed epoch, bytes32 root, uint256 total, uint256 cumulativeUcr, uint64 deadline);
    event Claimed(uint64 indexed epoch, address indexed account, uint256 amount);
    event Expired(uint64 indexed epoch, uint256 returned);
    event PosterChanged(address poster);

    error NotPoster();
    error BadEpoch(uint64 expected);
    error UsageWentBack();
    error OverSchedule(uint256 wouldAllocate, uint256 scheduleAllows);
    error PoolTooSmall(uint256 needed, uint256 balance);
    error EmptyRoot();
    error AlreadyClaimed();
    error InvalidProof();
    error ClaimWindowClosed();
    error ClaimWindowOpen();
    error AlreadyExpired();

    constructor(address initialOwner, IERC20 token_, uint256 era1Ucr_, uint256 era1Rate_, uint64 claimWindow_, address poster_)
        Ownable(initialOwner)
    {
        require(era1Ucr_ > 0 && era1Rate_ > 0 && claimWindow_ > 0, "bad params");
        token = token_;
        era1Ucr = era1Ucr_;
        era1Rate = era1Rate_;
        claimWindow = claimWindow_;
        poster = poster_;
        emit PosterChanged(poster_);
    }

    // ------------------------------------------------------------------ schedule

    /// @notice Most tokens the schedule allows for `cumulativeUcr` of network paid usage.
    function scheduleFor(uint256 cumulativeUcr) public view returns (uint256 tokens) {
        uint256 start;
        uint256 len = era1Ucr;
        uint256 rate = era1Rate;
        for (uint256 i; i < MAX_ERAS && rate > 0; i++) {
            if (cumulativeUcr <= start) break;
            uint256 end = start + len;
            uint256 upto = cumulativeUcr < end ? cumulativeUcr : end;
            tokens += ((upto - start) * rate) / UCR_PER_CREDIT;
            start = end;
            len *= 2;
            rate /= 4;
        }
    }

    /// @notice Era number (1-based) and rate for `cumulativeUcr` of usage.
    function eraAt(uint256 cumulativeUcr) external view returns (uint256 era, uint256 rate) {
        uint256 start;
        uint256 len = era1Ucr;
        rate = era1Rate;
        era = 1;
        while (era < MAX_ERAS && cumulativeUcr >= start + len) {
            start += len;
            len *= 2;
            rate /= 4;
            era++;
        }
    }

    // ------------------------------------------------------------------ posting

    function setPoster(address newPoster) external onlyOwner {
        poster = newPoster;
        emit PosterChanged(newPoster);
    }

    /// @notice Publish one week of rebates. Epochs are consecutive and usage never goes back.
    function post(uint64 epoch, bytes32 root, uint256 total, uint256 cumulativeUcr) external whenNotPaused {
        if (msg.sender != poster) revert NotPoster();
        if (epoch != lastEpoch + 1) revert BadEpoch(lastEpoch + 1);
        if (cumulativeUcr < lastCumulativeUcr) revert UsageWentBack();
        if (root == bytes32(0) || total == 0) revert EmptyRoot();
        uint256 allows = scheduleFor(cumulativeUcr);
        // expired rebates went back to the pool, so `allocated` already excludes them
        if (allocated + total > allows) revert OverSchedule(allocated + total, allows);
        uint256 owed = allocated - totalClaimed + total;
        uint256 balance = token.balanceOf(address(this));
        if (owed > balance) revert PoolTooSmall(owed, balance);

        uint64 deadline = uint64(block.timestamp) + claimWindow;
        epochs[epoch] = Epoch(root, total, 0, cumulativeUcr, deadline, false);
        lastEpoch = epoch;
        lastCumulativeUcr = cumulativeUcr;
        allocated += total;
        emit Posted(epoch, root, total, cumulativeUcr, deadline);
    }

    // ------------------------------------------------------------------ claims

    /// @notice Claim a rebate. Anyone may submit it; the tokens always go to `account`.
    function claim(uint64 epoch, address account, uint256 amount, bytes32[] calldata proof) external whenNotPaused {
        Epoch storage e = epochs[epoch];
        if (e.root == bytes32(0)) revert BadEpoch(epoch);
        if (e.expired || block.timestamp > e.deadline) revert ClaimWindowClosed();
        if (claimed[epoch][account]) revert AlreadyClaimed();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(epoch, account, amount))));
        if (!MerkleProof.verifyCalldata(proof, e.root, leaf)) revert InvalidProof();
        claimed[epoch][account] = true;
        e.claimed += amount;
        totalClaimed += amount;
        token.safeTransfer(account, amount);
        emit Claimed(epoch, account, amount);
    }

    /// @notice After the claim window, return what nobody claimed to the pool. Anyone can call it.
    function expire(uint64 epoch) external {
        Epoch storage e = epochs[epoch];
        if (e.root == bytes32(0)) revert BadEpoch(epoch);
        if (e.expired) revert AlreadyExpired();
        if (block.timestamp <= e.deadline) revert ClaimWindowOpen();
        e.expired = true;
        uint256 back = e.total - e.claimed;
        allocated -= back;
        emit Expired(epoch, back);
    }

    // ------------------------------------------------------------------ safety

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }
}
