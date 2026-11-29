import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { concat, encodeAbiParameters, getAddress, keccak256, parseEther, parseUnits, type Address, type Hex } from "viem";

const { viem, networkHelpers } = await network.create();
const E = (n: string) => parseEther(n);
const U = (n: string) => parseUnits(n, 6);
const DAY = 86_400n;

/* the commutative Merkle tree the API builds (sorted leaves, sorted pairs) */
const hashPair = (a: Hex, b: Hex) => keccak256(concat(a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]));
function tree(leaves: Hex[]) {
  const levels: Hex[][] = [[...leaves].map((l) => l.toLowerCase() as Hex).sort()];
  while (levels.at(-1)!.length > 1) {
    const l = levels.at(-1)!, next: Hex[] = [];
    for (let i = 0; i < l.length; i += 2) next.push(i + 1 < l.length ? hashPair(l[i]!, l[i + 1]!) : l[i]!);
    levels.push(next);
  }
  const proof = (leaf: Hex) => {
    const out: Hex[] = [];
    let idx = levels[0]!.indexOf(leaf.toLowerCase() as Hex);
    for (let d = 0; d < levels.length - 1; d++) {
      const sib = idx ^ 1;
      if (sib < levels[d]!.length) out.push(levels[d]![sib]!);
      idx >>= 1;
    }
    return out;
  };
  return { root: levels.at(-1)![0]!, proof };
}
const rebateLeaf = (epoch: bigint, account: Address, amount: bigint) =>
  keccak256(concat([keccak256(encodeAbiParameters([{ type: "uint64" }, { type: "address" }, { type: "uint256" }], [epoch, account, amount]))]));

describe("UsagePool", () => {
  // era 1: 10 credits at 10 $ELVRA each (100), era 2: 20 credits at 2.5 (50), era 3: 40 at 0.625 (25) …
  async function setup() {
    const [owner, poster, alice, bob, other] = await viem.getWalletClients();
    const token = await viem.deployContract("ElvraToken", [owner.account.address, E("1000000")]);
    const pool = await viem.deployContract("UsagePool", [owner.account.address, token.address, 10_000_000n, E("10"), 90n * DAY, poster.account.address]);
    await token.write.transfer([pool.address, E("1000")]);
    const asPoster = await viem.getContractAt("UsagePool", pool.address, { client: { wallet: poster } });
    const asOther = await viem.getContractAt("UsagePool", pool.address, { client: { wallet: other } });
    return { owner, poster, alice, bob, token, pool, asPoster, asOther };
  }

  it("follows the era schedule: each era pays a quarter of the rate for twice the usage", async () => {
    const { pool } = await networkHelpers.loadFixture(setup);
    assert.equal(await pool.read.scheduleFor([10_000_000n]), E("100"));
    assert.equal(await pool.read.scheduleFor([30_000_000n]), E("150"));
    assert.equal(await pool.read.scheduleFor([70_000_000n]), E("175"));
    assert.deepEqual(await pool.read.eraAt([10_000_000n]), [2n, E("2.5")]);
    assert.ok((await pool.read.scheduleFor([10n ** 15n])) <= E("200"));
  });

  it("pays claims against a posted root, once each, to the right account", async () => {
    const { pool, asPoster, asOther, token, alice, bob } = await networkHelpers.loadFixture(setup);
    const a = getAddress(alice.account.address), b = getAddress(bob.account.address);
    const la = rebateLeaf(1n, a, E("60")), lb = rebateLeaf(1n, b, E("40"));
    const t = tree([la, lb]);
    await viem.assertions.emit(asPoster.write.post([1n, t.root, E("100"), 10_000_000n]), pool, "Posted");
    // anyone may submit; tokens go to the account in the leaf
    await viem.assertions.emitWithArgs(asOther.write.claim([1n, a, E("60"), t.proof(la)]), pool, "Claimed", [1n, a, E("60")]);
    assert.equal(await token.read.balanceOf([a]), E("60"));
    await viem.assertions.revertWithCustomError(asOther.write.claim([1n, a, E("60"), t.proof(la)]), pool, "AlreadyClaimed");
    await viem.assertions.revertWithCustomError(asOther.write.claim([1n, b, E("41"), t.proof(lb)]), pool, "InvalidProof");
    await asOther.write.claim([1n, b, E("40"), t.proof(lb)]);
    assert.equal(await pool.read.totalClaimed(), E("100"));
  });

  it("refuses roots beyond the schedule, out of order, backwards, or from anyone but the poster", async () => {
    const { pool, asPoster, asOther, alice } = await networkHelpers.loadFixture(setup);
    const a = getAddress(alice.account.address);
    const one = tree([rebateLeaf(1n, a, E("100"))]);
    await viem.assertions.revertWithCustomError(asOther.write.post([1n, one.root, E("100"), 10_000_000n]), pool, "NotPoster");
    await viem.assertions.revertWithCustomError(asPoster.write.post([2n, one.root, E("100"), 10_000_000n]), pool, "BadEpoch");
    await viem.assertions.revertWithCustomError(asPoster.write.post([1n, one.root, E("100.000001"), 10_000_000n]), pool, "OverSchedule");
    await asPoster.write.post([1n, one.root, E("100"), 10_000_000n]);
    // 10 more credits are era 2: at most 25 more tokens
    const two = tree([rebateLeaf(2n, a, E("26"))]);
    await viem.assertions.revertWithCustomError(asPoster.write.post([2n, two.root, E("26"), 20_000_000n]), pool, "OverSchedule");
    await viem.assertions.revertWithCustomError(asPoster.write.post([2n, two.root, E("1"), 9_000_000n]), pool, "UsageWentBack");
    const ok = tree([rebateLeaf(2n, a, E("25"))]);
    await asPoster.write.post([2n, ok.root, E("25"), 20_000_000n]);
    assert.equal(await pool.read.allocated(), E("125"));
  });

  it("never promises more than it holds", async () => {
    const [owner, poster, alice] = await viem.getWalletClients();
    const token = await viem.deployContract("ElvraToken", [owner.account.address, E("1000")]);
    const pool = await viem.deployContract("UsagePool", [owner.account.address, token.address, 10_000_000n, E("10"), 90n * DAY, poster.account.address]);
    await token.write.transfer([pool.address, E("50")]);
    const asPoster = await viem.getContractAt("UsagePool", pool.address, { client: { wallet: poster } });
    const t = tree([rebateLeaf(1n, getAddress(alice.account.address), E("60"))]);
    await viem.assertions.revertWithCustomError(asPoster.write.post([1n, t.root, E("60"), 10_000_000n]), pool, "PoolTooSmall");
  });

  it("closes claims after the window and returns what was left to the pool", async () => {
    const { pool, asPoster, asOther, alice, bob } = await networkHelpers.loadFixture(setup);
    const a = getAddress(alice.account.address), b = getAddress(bob.account.address);
    const la = rebateLeaf(1n, a, E("70")), lb = rebateLeaf(1n, b, E("30"));
    const t = tree([la, lb]);
    await asPoster.write.post([1n, t.root, E("100"), 10_000_000n]);
    await asOther.write.claim([1n, a, E("70"), t.proof(la)]);
    await viem.assertions.revertWithCustomError(asOther.write.expire([1n]), pool, "ClaimWindowOpen");
    await networkHelpers.time.increase(91n * DAY);
    await viem.assertions.revertWithCustomError(asOther.write.claim([1n, b, E("30"), t.proof(lb)]), pool, "ClaimWindowClosed");
    await viem.assertions.emitWithArgs(asOther.write.expire([1n]), pool, "Expired", [1n, E("30")]);
    assert.equal(await pool.read.allocated(), E("70"));
    await viem.assertions.revertWithCustomError(asOther.write.expire([1n]), pool, "AlreadyExpired");
  });

  it("has no way to take the pool out", async () => {
    const { pool } = await networkHelpers.loadFixture(setup);
    const names = (pool.abi as Array<{ type: string; name?: string }>).filter((x) => x.type === "function").map((x) => x.name);
    for (const n of ["withdraw", "sweep", "rescue", "transfer"]) assert.ok(!names.includes(n), `unexpected ${n}`);
  });
});

describe("BurnEngine", () => {
  const PRICE8 = 4_200_000n; // $0.042 per $ELVRA, 8 decimals
  // $ELVRA wei per USDG unit, ×1e18, at exactly the feed price
  const RATE = (10n ** 18n * 10n ** 8n * 10n ** 18n) / (PRICE8 * 10n ** 6n);

  async function setup() {
    const [owner, operator, other] = await viem.getWalletClients();
    const usdg = await viem.deployContract("MockUSDG");
    const elvra = await viem.deployContract("ElvraToken", [owner.account.address, E("1000000000")]);
    const feed = await viem.deployContract("MockPriceFeed", [8, PRICE8]);
    const router = await viem.deployContract("MockRouter", [RATE]);
    await elvra.write.transfer([router.address, E("10000000")]);
    const engine = await viem.deployContract("BurnEngine", [
      owner.account.address, usdg.address, 6, elvra.address, router.address, feed.address, 3600n, U("150"), 100n, operator.account.address,
    ]);
    await usdg.write.mint([engine.address, U("500")]);
    const asOp = await viem.getContractAt("BurnEngine", engine.address, { client: { wallet: operator } });
    const asOther = await viem.getContractAt("BurnEngine", engine.address, { client: { wallet: other } });
    const deadline = async () => (await (await viem.getPublicClient()).getBlock()).timestamp + 600n;
    return { usdg, elvra, feed, router, engine, asOp, asOther, deadline };
  }

  it("buys $ELVRA with the reserve and burns every token it bought", async () => {
    const { usdg, elvra, engine, asOp, deadline } = await networkHelpers.loadFixture(setup);
    const supply = await elvra.read.totalSupply();
    const minOut = await engine.read.minOutFor([U("100")]);
    await viem.assertions.emit(asOp.write.buyAndBurn([U("100"), minOut, await deadline()]), engine, "BoughtAndBurned");
    const burned = supply - (await elvra.read.totalSupply());
    // $100 at $0.042 ≈ 2,380.95 $ELVRA
    assert.ok(burned > E("2380") && burned < E("2381"), `burned ${burned}`);
    assert.equal(await engine.read.totalBurned(), burned);
    assert.equal(await usdg.read.balanceOf([engine.address]), U("400"));
    assert.equal(await elvra.read.balanceOf([engine.address]), 0n);
  });

  it("refuses a minimum below the feed price minus 1%, and a router that under-delivers", async () => {
    const { engine, router, asOp, deadline } = await networkHelpers.loadFixture(setup);
    const floor = await engine.read.minOutFor([U("10")]);
    await viem.assertions.revertWithCustomError(asOp.write.buyAndBurn([U("10"), floor - 1n, await deadline()]), engine, "SlippageTooHigh");
    // the router promises the full amount (it passes its own minimum check) but delivers 1 wei less
    const exact = (U("10") * RATE) / 10n ** 18n;
    await router.write.setShortBy([1n]);
    await viem.assertions.revertWithCustomError(asOp.write.buyAndBurn([U("10"), exact, await deadline()]), engine, "NothingBought");
  });

  it("caps USDG spent per day and needs a fresh price", async () => {
    const { engine, asOp, deadline } = await networkHelpers.loadFixture(setup);
    await asOp.write.buyAndBurn([U("100"), await engine.read.minOutFor([U("100")]), await deadline()]);
    await viem.assertions.revertWithCustomError(asOp.write.buyAndBurn([U("60"), await engine.read.minOutFor([U("60")]), await deadline()]), engine, "DailyCapExceeded");
    await networkHelpers.time.increase(DAY);
    await viem.assertions.revertWithCustomError(engine.read.minOutFor([U("60")]), engine, "StalePrice");
  });

  it("only the operator buys; the owner can't allow more than 5% slippage or take the reserve", async () => {
    const { engine, asOther, deadline } = await networkHelpers.loadFixture(setup);
    await viem.assertions.revertWithCustomError(asOther.write.buyAndBurn([U("1"), 0n, await deadline()]), engine, "NotOperator");
    await viem.assertions.revertWithCustomError(engine.write.setLimits([U("1000"), 501n]), engine, "BadLimits");
    const names = (engine.abi as Array<{ type: string; name?: string }>).filter((x) => x.type === "function").map((x) => x.name);
    for (const n of ["withdraw", "sweep", "rescue"]) assert.ok(!names.includes(n), `unexpected ${n}`);
  });
});
