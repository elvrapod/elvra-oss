import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseEther, toHex } from "viem";

const { viem, networkHelpers } = await network.create();
const id = (s: string) => keccak256(toHex(s));

async function setup() {
  const [owner, op, alice] = await viem.getWalletClients();
  const elvra = await viem.deployContract("ElvraToken", [owner.account.address, parseEther("1000000000")]);
  const vault = await viem.deployContract("ElvraVault", [owner.account.address]);
  await vault.write.configureToken([elvra.address, true, parseEther("100"), parseEther("100000")]);
  await vault.write.setOperator([op.account.address]);
  await vault.write.setBurnLimit([elvra.address, parseEther("5000")]);
  await elvra.write.transfer([alice.account.address, parseEther("20000")]);
  const asAlice = await viem.getContractAt("ElvraVault", vault.address, { client: { wallet: alice } });
  const elvraAlice = await viem.getContractAt("ElvraToken", elvra.address, { client: { wallet: alice } });
  await elvraAlice.write.approve([vault.address, parseEther("10000")]);
  await asAlice.write.deposit([elvra.address, parseEther("10000")]);
  const asOp = await viem.getContractAt("ElvraVault", vault.address, { client: { wallet: op } });
  return { owner, alice, elvra, vault, asOp, asAlice };
}

describe("ElvraToken", () => {
  it("has a fixed supply minted once and no admin", async () => {
    const { owner, elvra } = await networkHelpers.loadFixture(setup);
    assert.equal(await elvra.read.totalSupply(), parseEther("1000000000"));
    assert.equal(await elvra.read.symbol(), "ELVRA");
    const abi = (await import("../artifacts/contracts/ElvraToken.sol/ElvraToken.json", { with: { type: "json" } })).default.abi as Array<{ name?: string }>;
    for (const fn of ["mint", "pause", "owner", "blacklist"]) assert.equal(abi.some((x) => x.name === fn), false, `${fn} must not exist`);
    void owner;
  });
});

describe("ElvraVault burns", () => {
  it("burns deposited $ELVRA once per id and lowers total supply", async () => {
    const { elvra, vault, asOp } = await networkHelpers.loadFixture(setup);
    const before = await elvra.read.totalSupply();
    await viem.assertions.emitWithArgs(asOp.write.burnDeposited([elvra.address, parseEther("1200"), id("p1")]), vault, "Burned", [id("p1"), elvra.address, parseEther("1200")]);
    assert.equal(await elvra.read.totalSupply(), before - parseEther("1200"));
    assert.equal(await elvra.read.balanceOf([vault.address]), parseEther("8800"));
    await viem.assertions.revertWithCustomError(asOp.write.burnDeposited([elvra.address, 1n, id("p1")]), vault, "AlreadyBurned");
  });

  it("caps burns per day and only the operator can burn", async () => {
    const { elvra, vault, asOp, asAlice } = await networkHelpers.loadFixture(setup);
    await asOp.write.burnDeposited([elvra.address, parseEther("4000"), id("a")]);
    await viem.assertions.revertWithCustomError(asOp.write.burnDeposited([elvra.address, parseEther("1001"), id("b")]), vault, "BurnLimitExceeded");
    await viem.assertions.revertWithCustomError(asAlice.write.burnDeposited([elvra.address, 1n, id("c")]), vault, "NotOperator");
    await networkHelpers.time.increase(86400);
    await asOp.write.burnDeposited([elvra.address, parseEther("1001"), id("b")]);
  });
});

describe("MockPriceFeed", () => {
  it("reports a Chainlink-style answer", async () => {
    const feed = await viem.deployContract("MockPriceFeed", [8, 4_200_000n]); // $0.042
    const [, answer, , updatedAt] = await feed.read.latestRoundData();
    assert.equal(answer, 4_200_000n);
    assert.ok(updatedAt > 0n);
    assert.equal(await feed.read.decimals(), 8);
  });
});
