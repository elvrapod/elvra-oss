import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseSignature, parseUnits } from "viem";

const { viem, networkHelpers } = await network.create();
const U = (n: string) => parseUnits(n, 6);

async function setup() {
  const [owner, alice, bob, treasury] = await viem.getWalletClients();
  const usdg = await viem.deployContract("MockUSDG");
  const vault = await viem.deployContract("ElvraVault", [owner.account.address]);
  await vault.write.configureToken([usdg.address, true, U("5"), U("1000")]);
  await usdg.write.mint([alice.account.address, U("5000")]);
  const asAlice = await viem.getContractAt("ElvraVault", vault.address, { client: { wallet: alice } });
  const usdgAlice = await viem.getContractAt("MockUSDG", usdg.address, { client: { wallet: alice } });
  return { owner, alice, bob, treasury, usdg, vault, asAlice, usdgAlice };
}

describe("ElvraVault", () => {
  it("accepts a deposit and emits Deposited with the received amount", async () => {
    const { alice, usdg, vault, asAlice, usdgAlice } = await networkHelpers.loadFixture(setup);
    await usdgAlice.write.approve([vault.address, U("50")]);
    await viem.assertions.emitWithArgs(
      asAlice.write.deposit([usdg.address, U("50")]),
      vault, "Deposited", [alice.account.address, usdg.address, U("50"), 1n],
    );
    assert.equal(await usdg.read.balanceOf([vault.address]), U("50"));
    assert.equal(await vault.read.depositCount(), 1n);
  });

  it("enforces the per-deposit range", async () => {
    const { usdg, vault, asAlice, usdgAlice } = await networkHelpers.loadFixture(setup);
    await usdgAlice.write.approve([vault.address, U("2000")]);
    await viem.assertions.revertWithCustomError(asAlice.write.deposit([usdg.address, U("4.99")]), vault, "AmountOutOfRange");
    await viem.assertions.revertWithCustomError(asAlice.write.deposit([usdg.address, U("1000.01")]), vault, "AmountOutOfRange");
    await asAlice.write.deposit([usdg.address, U("1000")]);
  });

  it("rejects tokens that are not allow-listed", async () => {
    const { vault, asAlice } = await networkHelpers.loadFixture(setup);
    const other = await viem.deployContract("MockUSDG");
    await viem.assertions.revertWithCustomError(asAlice.write.deposit([other.address, U("10")]), vault, "TokenNotAllowed");
  });

  it("deposits with an EIP-2612 permit in one transaction", async () => {
    const { alice, usdg, vault, asAlice } = await networkHelpers.loadFixture(setup);
    const pub = await viem.getPublicClient();
    const deadline = BigInt((await pub.getBlock()).timestamp) + 3600n;
    const sig = await alice.signTypedData({
      domain: { name: "Mock Global Dollar", version: "1", chainId: await pub.getChainId(), verifyingContract: usdg.address },
      types: { Permit: [
        { name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
      ] },
      primaryType: "Permit",
      message: { owner: alice.account.address, spender: vault.address, value: U("25"), nonce: 0n, deadline },
    });
    const { v, r, s } = parseSignature(sig);
    await viem.assertions.emitWithArgs(
      asAlice.write.depositWithPermit([usdg.address, U("25"), deadline, Number(v), r, s]),
      vault, "Deposited", [alice.account.address, usdg.address, U("25"), 1n],
    );
  });

  it("credits what was received for fee-on-transfer tokens", async () => {
    const { alice, vault, owner } = await networkHelpers.loadFixture(setup);
    const fee = await viem.deployContract("FeeToken");
    await vault.write.configureToken([fee.address, true, 1n, 10n ** 30n], { account: owner.account });
    await fee.write.mint([alice.account.address, 1000n]);
    const feeAlice = await viem.getContractAt("FeeToken", fee.address, { client: { wallet: alice } });
    const asAlice = await viem.getContractAt("ElvraVault", vault.address, { client: { wallet: alice } });
    await feeAlice.write.approve([vault.address, 1000n]);
    await viem.assertions.emitWithArgs(asAlice.write.deposit([fee.address, 1000n]), vault, "Deposited", [alice.account.address, fee.address, 990n, 1n]);
  });

  it("only the owner can configure, sweep and pause; pause blocks deposits", async () => {
    const { treasury, usdg, vault, asAlice, usdgAlice } = await networkHelpers.loadFixture(setup);
    await viem.assertions.revertWithCustomError(asAlice.write.configureToken([usdg.address, false, 0n, 0n]), vault, "OwnableUnauthorizedAccount");
    await viem.assertions.revertWithCustomError(asAlice.write.sweep([usdg.address, treasury.account.address, 1n]), vault, "OwnableUnauthorizedAccount");

    await usdgAlice.write.approve([vault.address, U("100")]);
    await asAlice.write.deposit([usdg.address, U("100")]);
    await vault.write.sweep([usdg.address, treasury.account.address, U("100")]);
    assert.equal(await usdg.read.balanceOf([treasury.account.address]), U("100"));

    await vault.write.pause();
    await usdgAlice.write.approve([vault.address, U("10")]);
    await viem.assertions.revertWithCustomError(asAlice.write.deposit([usdg.address, U("10")]), vault, "EnforcedPause");
    await vault.write.unpause();
    await asAlice.write.deposit([usdg.address, U("10")]);
  });
});
