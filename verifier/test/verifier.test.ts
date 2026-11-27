/**
 * The browser verifier (verify.js) must compute exactly what the backend and the contract do.
 * It is plain browser JS, so it is loaded into a sandbox and compared with viem.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { keccak256, toBytes, toHex, type Hex } from "viem";
import { buildTree } from "../src/merkle.ts";
import { receiptLeaf } from "../src/leaf.ts";

const sandbox: Record<string, any> = { TextEncoder, Uint8Array, BigInt, Array, Number, Math };
vm.runInNewContext(readFileSync(resolve(import.meta.dirname, "../verify.js"), "utf8"), sandbox);
const V = sandbox.ElvraVerify;

describe("browser verifier", () => {
  it("keccak-256 matches viem across block boundaries", () => {
    expect(V.keccakHex(new Uint8Array())).toBe("0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    for (const len of [1, 31, 32, 55, 135, 136, 137, 271, 272, 500]) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 37 + len) & 0xff);
      expect(V.keccakHex(bytes)).toBe(keccak256(bytes));
    }
    expect(V.keccakHex(toBytes("seals(uint64)")).slice(0, 10)).toBe(keccak256(toBytes("seals(uint64)")).slice(0, 10));
  });

  it("recomputes receipt leaves exactly like the API", () => {
    const cases = [
      { id: "6df91140-bb2a-4720-9f28-872f678a8d84", account: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", kind: "rental", refId: "e72a49ef-0000", startedAt: 1795797000, endedAt: 1795797036, usage: "0h 00m 36s", creditsUcr: "2700" },
      { id: "x", account: "0x00000000000000000000000000000000000e1a1a", kind: "output", refId: "r", startedAt: 0, endedAt: 1, usage: "per 5 seconds · 720p · made in 04s", creditsUcr: "164300" },
      { id: "long", account: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", kind: "start_failed", refId: "y".repeat(80), startedAt: 1, endedAt: 2, usage: "did not start (timed out) · not charged ✓ ünïcode", creditsUcr: "0" },
    ];
    for (const f of cases) {
      const api = receiptLeaf({ id: f.id, wallet: f.account, kind: f.kind, refId: f.refId, startedAt: new Date(f.startedAt * 1000), endedAt: new Date(f.endedAt * 1000), usage: f.usage, creditsUcr: BigInt(f.creditsUcr) });
      expect(V.receiptLeaf(f)).toBe(api);
    }
  });

  it("walks Merkle proofs to the same root", () => {
    const leaves = Array.from({ length: 9 }, (_, i) => keccak256(toHex(`l${i}`)));
    const t = buildTree(leaves);
    for (const l of leaves) expect(V.walkProof(l, t.proof(l))).toBe(t.root);
    expect(V.walkProof(leaves[0]!, [] as Hex[])).toBe(leaves[0]!.toLowerCase());
  });
});
