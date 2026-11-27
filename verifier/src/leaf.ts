/**
 * Receipt leaf, as the Elvra backend computes it. It follows OpenZeppelin StandardMerkleTree:
 * keccak256(bytes.concat(keccak256(abi.encode(...)))), so ReceiptRegistry.verify() accepts it.
 */
import { concat, encodeAbiParameters, keccak256, type Hex } from "viem";

export const LEAF_TYPES = [
  { type: "string", name: "id" }, { type: "address", name: "account" }, { type: "string", name: "kind" },
  { type: "string", name: "refId" }, { type: "uint64", name: "startedAt" }, { type: "uint64", name: "endedAt" },
  { type: "string", name: "usage" }, { type: "uint256", name: "creditsUcr" },
] as const;

export interface Receipt { id: string; wallet: string; kind: string; refId: string; startedAt: Date; endedAt: Date; usage: string; creditsUcr: bigint }

export function receiptLeaf(r: Receipt): Hex {
  const enc = encodeAbiParameters(LEAF_TYPES, [
    r.id, r.wallet as Hex, r.kind, r.refId, BigInt(Math.floor(r.startedAt.getTime() / 1000)), BigInt(Math.floor(r.endedAt.getTime() / 1000)), r.usage, r.creditsUcr,
  ]);
  return keccak256(concat([keccak256(enc)]));
}
