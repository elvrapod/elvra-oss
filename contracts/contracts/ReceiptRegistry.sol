// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/// @title ReceiptRegistry
/// @notice Every period (an hour in production), Elvra hashes that period's receipts into one
///         Merkle root and writes it here. Roots are write-once: nobody, including Elvra, can
///         change a sealed period afterwards. Anyone can check a receipt against its root.
/// @dev Leaves are keccak256(keccak256(abi.encode(fields))) and pairs are hashed sorted
///      (commutative), the same convention as OpenZeppelin MerkleProof.
contract ReceiptRegistry is Ownable2Step {
    struct Seal {
        bytes32 root;
        uint32 count;
        uint64 sealedAt;
    }

    mapping(uint64 periodStart => Seal) public seals;
    address public sealer;

    event Sealed(uint64 indexed periodStart, bytes32 root, uint32 count);
    event SealerChanged(address sealer);

    error NotSealer();
    error AlreadySealed(uint64 periodStart);
    error EmptySeal();
    error PeriodNotOver(uint64 periodStart);

    constructor(address initialOwner, address initialSealer) Ownable(initialOwner) {
        sealer = initialSealer;
        emit SealerChanged(initialSealer);
    }

    function setSealer(address newSealer) external onlyOwner {
        sealer = newSealer;
        emit SealerChanged(newSealer);
    }

    /// @notice Write the root for a finished period. Write-once.
    function seal(uint64 periodStart, uint64 periodLength, bytes32 root, uint32 count) external {
        if (msg.sender != sealer) revert NotSealer();
        if (root == bytes32(0) || count == 0) revert EmptySeal();
        if (block.timestamp < uint256(periodStart) + periodLength) revert PeriodNotOver(periodStart);
        if (seals[periodStart].root != bytes32(0)) revert AlreadySealed(periodStart);
        seals[periodStart] = Seal(root, count, uint64(block.timestamp));
        emit Sealed(periodStart, root, count);
    }

    function rootOf(uint64 periodStart) external view returns (bytes32) {
        return seals[periodStart].root;
    }

    /// @notice True when `leaf` is part of the sealed root of `periodStart`.
    function verify(uint64 periodStart, bytes32 leaf, bytes32[] calldata proof) external view returns (bool) {
        bytes32 root = seals[periodStart].root;
        return root != bytes32(0) && MerkleProof.verifyCalldata(proof, root, leaf);
    }
}
