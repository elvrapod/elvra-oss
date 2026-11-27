/**
 * Merkle tree over receipt leaves. Pairs are hashed sorted (commutative), the convention of
 * OpenZeppelin MerkleProof, so ReceiptRegistry.verify() and the browser agree with this code.
 * Leaves are sorted first, so the root depends only on the set of receipts, not their order.
 */
import { concat, keccak256, type Hex } from "viem";

export const hashPair = (a: Hex, b: Hex): Hex => keccak256(concat(a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]));

export function buildTree(leaves: Hex[]) {
  if (!leaves.length) throw new Error("empty tree");
  const levels: Hex[][] = [[...leaves].map((l) => l.toLowerCase() as Hex).sort()];
  while (levels.at(-1)!.length > 1) {
    const l = levels.at(-1)!, next: Hex[] = [];
    for (let i = 0; i < l.length; i += 2) next.push(i + 1 < l.length ? hashPair(l[i]!, l[i + 1]!) : l[i]!);
    levels.push(next);
  }
  return {
    root: levels.at(-1)![0]!,
    proof(leaf: Hex): Hex[] {
      let idx = levels[0]!.indexOf(leaf.toLowerCase() as Hex);
      if (idx < 0) throw new Error("leaf not in tree");
      const out: Hex[] = [];
      for (let d = 0; d < levels.length - 1; d++) {
        const sib = idx ^ 1;
        if (sib < levels[d]!.length) out.push(levels[d]![sib]!);
        idx >>= 1;
      }
      return out;
    },
  };
}

export const verifyProof = (root: Hex, leaf: Hex, proof: Hex[]) => proof.reduce((h, p) => hashPair(h, p), leaf.toLowerCase() as Hex) === root.toLowerCase();
