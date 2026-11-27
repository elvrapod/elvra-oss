import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, keccak256, concat, parseUnits, toHex, type Hex } from "viem";

const { viem, networkHelpers } = await network.create();
const U = (n: string) => parseUnits(n, 6);

/* the same commutative Merkle tree the API builds */
const hashPair = (a: Hex, b: Hex) => keccak256(concat(a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]));
function tree(leaves: Hex[]) {
  const levels: Hex[][] = [[...leaves].sort()];
  while (levels.at(-1)!.length > 1) {
    const l = levels.at(-1)!, next: Hex[] = [];
    for (let i = 0; i < l.length; i += 2) next.push(i + 1 < l.length ? hashPair(l[i]!, l[i + 1]!) : l[i]!);
    levels.push(next);
  }
  const proof = (leaf: Hex) => {
    const out: Hex[] = [];
    let idx = levels[0]!.indexOf(leaf);
    for (let d = 0; d < levels.length - 1; d++) {
      const sib = idx ^ 1;
      if (sib < levels[d]!.length) out.push(levels[d]![sib]!);
      idx = idx >> 1;
    }
    return out;
  };
  return { root: levels.at(-1)![0]!, proof };
}
const leaf = (i: number) => keccak256(concat([keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }], [`receipt-${i}`, BigInt(i)]))]));

describe("ReceiptRegistry", () => {
  async function setup() {
    const [owner, sealer, other] = await viem.getWalletClients();
    const reg = await viem.deployContract("ReceiptRegistry", [owner.account.address, sealer.account.address]);
    const asSealer = await viem.getContractAt("ReceiptRegistry", reg.address, { client: { wallet: sealer } });
    const asOther = await viem.getContractAt("ReceiptRegistry", reg.address, { client: { wallet: other } });
    const now = (await (await viem.getPublicClient()).getBlock()).timestamp;
    return { reg, asSealer, asOther, now };
  }

  it("seals a finished period once and verifies every receipt in it", async () => {
    const { reg, asSealer, now } = await networkHelpers.loadFixture(setup);
    const leaves = Array.from({ length: 7 }, (_, i) => leaf(i));
    const t = tree(leaves);
    const period = now - 7200n;
    await viem.assertions.emitWithArgs(asSealer.write.seal([period, 3600n, t.root, 7]), reg, "Sealed", [period, t.root, 7]);
    for (const l of leaves) assert.equal(await reg.read.verify([period, l, t.proof(l)]), true);
    assert.equal(await reg.read.verify([period, leaf(99), t.proof(leaves[0]!)]), false);
    await viem.assertions.revertWithCustomError(asSealer.write.seal([period, 3600n, t.root, 7]), reg, "AlreadySealed");
  });

  it("only the sealer, only finished periods, never empty", async () => {
    const { reg, asSealer, asOther, now } = await networkHelpers.loadFixture(setup);
    const root = leaf(1);
    await viem.assertions.revertWithCustomError(asOther.write.seal([now - 7200n, 3600n, root, 1]), reg, "NotSealer");
    await viem.assertions.revertWithCustomError(asSealer.write.seal([now - 600n, 3600n, root, 1]), reg, "PeriodNotOver");
    await viem.assertions.revertWithCustomError(asSealer.write.seal([now - 7200n, 3600n, toHex(0, { size: 32 }), 1]), reg, "EmptySeal");
    // a single-receipt period: the root is the leaf and the proof is empty
    await asSealer.write.seal([now - 7200n, 3600n, root, 1]);
    assert.equal(await reg.read.verify([now - 7200n, root, []]), true);
  });
});

describe("ElvraVault payouts", () => {
  async function setup() {
    const [owner, op, alice, mallory] = await viem.getWalletClients();
    const usdg = await viem.deployContract("MockUSDG");
    const vault = await viem.deployContract("ElvraVault", [owner.account.address]);
    await vault.write.configureToken([usdg.address, true, U("5"), U("1000")]);
    await usdg.write.mint([vault.address, U("500")]);
    await vault.write.setOperator([op.account.address]);
    await vault.write.setPayoutLimit([usdg.address, U("100")]);
    const asOp = await viem.getContractAt("ElvraVault", vault.address, { client: { wallet: op } });
    const asMallory = await viem.getContractAt("ElvraVault", vault.address, { client: { wallet: mallory } });
    return { owner, alice, usdg, vault, asOp, asMallory };
  }
  const id = (s: string) => keccak256(toHex(s));

  it("the operator pays a withdrawal exactly once", async () => {
    const { alice, usdg, vault, asOp } = await networkHelpers.loadFixture(setup);
    await viem.assertions.emitWithArgs(asOp.write.payout([usdg.address, alice.account.address, U("40"), id("w1")]), vault, "PaidOut", [id("w1"), usdg.address, alice.account.address, U("40")]);
    assert.equal(await usdg.read.balanceOf([alice.account.address]), U("40"));
    await viem.assertions.revertWithCustomError(asOp.write.payout([usdg.address, alice.account.address, U("40"), id("w1")]), vault, "AlreadyPaid");
  });

  it("caps payouts per day, so a stolen operator key can only drain the limit", async () => {
    const { alice, usdg, vault, asOp } = await networkHelpers.loadFixture(setup);
    await asOp.write.payout([usdg.address, alice.account.address, U("70"), id("a")]);
    await viem.assertions.revertWithCustomError(asOp.write.payout([usdg.address, alice.account.address, U("31"), id("b")]), vault, "PayoutLimitExceeded");
    await networkHelpers.time.increase(86400);
    await asOp.write.payout([usdg.address, alice.account.address, U("100"), id("c")]);
  });

  it("only the operator can pay, and pause stops payouts", async () => {
    const { alice, usdg, vault, asOp, asMallory } = await networkHelpers.loadFixture(setup);
    await viem.assertions.revertWithCustomError(asMallory.write.payout([usdg.address, alice.account.address, U("1"), id("x")]), vault, "NotOperator");
    await vault.write.pause();
    await viem.assertions.revertWithCustomError(asOp.write.payout([usdg.address, alice.account.address, U("1"), id("y")]), vault, "EnforcedPause");
  });
});
