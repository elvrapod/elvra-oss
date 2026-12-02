import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeFunctionData, getAddress, keccak256, parseAbi, parseEther, parseUnits, toHex, zeroHash } from "viem";
import { handOffToTimelock } from "../scripts/handoff.ts";

const { viem, networkHelpers } = await network.create();
const U = (n: string) => parseUnits(n, 6);
const DELAY = 2n * 86_400n;
const VAULT_ABI = parseAbi(["function setPayoutLimit(address token, uint256 limit)", "function unpause()"]);

async function setup() {
  const [deployer, multisig, guardian, alice, stranger] = await viem.getWalletClients();
  const usdg = await viem.deployContract("MockUSDG");
  const vault = await viem.deployContract("ElvraVault", [deployer.account.address]);
  await vault.write.configureToken([usdg.address, true, U("5"), U("1000")]);
  const registry = await viem.deployContract("ReceiptRegistry", [deployer.account.address, deployer.account.address]);
  const token = await viem.deployContract("ElvraToken", [deployer.account.address, parseEther("1000000")]);
  const pool = await viem.deployContract("UsagePool", [deployer.account.address, token.address, 10_000_000n, parseEther("10"), 90n * 86_400n, deployer.account.address]);

  const timelock = await handOffToTimelock(viem as never, {
    owned: [
      { name: "ElvraVault", address: vault.address, guarded: true },
      { name: "ReceiptRegistry", address: registry.address },
      { name: "UsagePool", address: pool.address, guarded: true },
    ],
    guardian: guardian.account.address,
    delaySec: DELAY,
    owners: [multisig.account.address],
    cancellers: [guardian.account.address],
    deployer: deployer.account.address,
  });
  const tl = await viem.getContractAt("ElvraTimelock", timelock);
  const tlAsMultisig = await viem.getContractAt("ElvraTimelock", timelock, { client: { wallet: multisig } });
  const tlAsDeployer = await viem.getContractAt("ElvraTimelock", timelock, { client: { wallet: deployer } });
  const vaultAs = async (w: typeof deployer) => viem.getContractAt("ElvraVault", vault.address, { client: { wallet: w } });
  return { deployer, multisig, guardian, alice, stranger, usdg, vault, registry, pool, tl, tlAsMultisig, tlAsDeployer, vaultAs };
}

describe("Timelock handoff and guardian", () => {
  it("leaves every contract owned by the timelock and the deployer with no power", async () => {
    const { deployer, multisig, vault, registry, pool, tl, usdg } = await networkHelpers.loadFixture(setup);
    for (const c of [vault, registry, pool]) assert.equal(getAddress(await c.read.owner()), getAddress(tl.address));
    assert.equal(await tl.read.getMinDelay(), DELAY);
    const roles = await Promise.all([tl.read.PROPOSER_ROLE(), tl.read.EXECUTOR_ROLE(), tl.read.CANCELLER_ROLE(), tl.read.DEFAULT_ADMIN_ROLE()]);
    for (const r of roles) assert.equal(await tl.read.hasRole([r, deployer.account.address]), false);
    for (const r of roles.slice(0, 3)) assert.equal(await tl.read.hasRole([r, multisig.account.address]), true);
    // the deployer can't touch the vault any more
    await viem.assertions.revertWithCustomError(vault.write.setPayoutLimit([usdg.address, U("1")]), vault, "OwnableUnauthorizedAccount");
  });

  it("runs an owner change only after the delay, and only when the owners scheduled it", async () => {
    const { usdg, vault, tl, tlAsMultisig, tlAsDeployer } = await networkHelpers.loadFixture(setup);
    const data = encodeFunctionData({ abi: VAULT_ABI, functionName: "setPayoutLimit", args: [usdg.address, U("5000")] });
    const salt = keccak256(toHex("raise-limit"));
    // the old deployer key can't even propose
    await viem.assertions.revertWithCustomError(tlAsDeployer.write.schedule([vault.address, 0n, data, zeroHash, salt, DELAY]), tl, "AccessControlUnauthorizedAccount");
    // a shorter delay than the minimum is refused
    await viem.assertions.revertWithCustomError(tlAsMultisig.write.schedule([vault.address, 0n, data, zeroHash, salt, DELAY - 1n]), tl, "TimelockInsufficientDelay");
    await tlAsMultisig.write.schedule([vault.address, 0n, data, zeroHash, salt, DELAY]);
    // too early
    await viem.assertions.revertWithCustomError(tlAsMultisig.write.execute([vault.address, 0n, data, zeroHash, salt]), tl, "TimelockUnexpectedOperationState");
    await networkHelpers.time.increase(DELAY);
    await tlAsMultisig.write.execute([vault.address, 0n, data, zeroHash, salt]);
    assert.equal(await vault.read.payoutLimit([usdg.address]), U("5000"));
  });

  it("lets the guardian pause at once, but not resume, and nobody else pause", async () => {
    const { guardian, stranger, vault, pool, tlAsMultisig, vaultAs } = await networkHelpers.loadFixture(setup);
    const asStranger = await vaultAs(stranger);
    await viem.assertions.revertWithCustomError(asStranger.write.pause(), vault, "NotGuardian");
    const asGuardian = await vaultAs(guardian);
    await asGuardian.write.pause();
    assert.equal(await vault.read.paused(), true);
    await viem.assertions.revertWithCustomError(asGuardian.write.unpause(), vault, "OwnableUnauthorizedAccount");
    const poolAsGuardian = await viem.getContractAt("UsagePool", pool.address, { client: { wallet: guardian } });
    await poolAsGuardian.write.pause();
    assert.equal(await pool.read.paused(), true);
    // resuming goes through the timelock
    const data = encodeFunctionData({ abi: VAULT_ABI, functionName: "unpause" });
    const salt = keccak256(toHex("resume"));
    await tlAsMultisig.write.schedule([vault.address, 0n, data, zeroHash, salt, DELAY]);
    await networkHelpers.time.increase(DELAY);
    await tlAsMultisig.write.execute([vault.address, 0n, data, zeroHash, salt]);
    assert.equal(await vault.read.paused(), false);
  });

  it("lets the guardian cancel a scheduled change, and nothing else on the timelock", async () => {
    const { guardian, usdg, vault, tl, tlAsMultisig } = await networkHelpers.loadFixture(setup);
    const SWEEP = parseAbi(["function sweep(address token, address to, uint256 amount)"]);
    const data = encodeFunctionData({ abi: SWEEP, functionName: "sweep", args: [usdg.address, guardian.account.address, 1n] });
    const salt = keccak256(toHex("stolen-key-sweep"));
    await tlAsMultisig.write.schedule([vault.address, 0n, data, zeroHash, salt, DELAY]);
    const id = await tl.read.hashOperation([vault.address, 0n, data, zeroHash, salt]);
    const tlAsGuardian = await viem.getContractAt("ElvraTimelock", tl.address, { client: { wallet: guardian } });
    // the guardian can't propose or execute
    await viem.assertions.revertWithCustomError(tlAsGuardian.write.schedule([vault.address, 0n, data, zeroHash, keccak256(toHex("x")), DELAY]), tl, "AccessControlUnauthorizedAccount");
    await tlAsGuardian.write.cancel([id]);
    assert.equal(await tl.read.isOperation([id]), false);
    await networkHelpers.time.increase(DELAY);
    await viem.assertions.revertWithCustomError(tlAsMultisig.write.execute([vault.address, 0n, data, zeroHash, salt]), tl, "TimelockUnexpectedOperationState");
  });

  it("keeps deposits stopped while paused", async () => {
    const { guardian, alice, usdg, vault, vaultAs } = await networkHelpers.loadFixture(setup);
    await usdg.write.mint([alice.account.address, U("100")]);
    const usdgAlice = await viem.getContractAt("MockUSDG", usdg.address, { client: { wallet: alice } });
    await usdgAlice.write.approve([vault.address, U("50")]);
    await (await vaultAs(guardian)).write.pause();
    await viem.assertions.revertWithCustomError((await vaultAs(alice)).write.deposit([usdg.address, U("50")]), vault, "EnforcedPause");
  });

  it("one batch accepts a new token and sets its payout limit; a burn is then a capped payout to 0x…dEaD", async () => {
    const { deployer, vault, tlAsMultisig } = await setup();
    const tok = await viem.deployContract("MockUSDG"); // a plain ERC-20 with no burn(), like a launchpad token
    const abi = parseAbi(["function configureToken(address token, bool allowed, uint128 minAmount, uint128 maxAmount)", "function setPayoutLimit(address token, uint256 limit)", "function setOperator(address newOperator)"]);
    const payloads = [
      encodeFunctionData({ abi, functionName: "configureToken", args: [tok.address, true, U("100"), U("20000")] }),
      encodeFunctionData({ abi, functionName: "setPayoutLimit", args: [tok.address, U("1000")] }),
      // test only: name a local operator (on mainnet the relayer already is one)
      encodeFunctionData({ abi, functionName: "setOperator", args: [deployer.account.address] }),
    ];
    const targets = [vault.address, vault.address, vault.address], values = [0n, 0n, 0n], salt = keccak256(toHex("accept token"));
    await tlAsMultisig.write.scheduleBatch([targets, values, payloads, zeroHash, salt, DELAY]);
    await assert.rejects(tlAsMultisig.write.executeBatch([targets, values, payloads, zeroHash, salt])); // not before 48 hours
    await networkHelpers.time.increase(Number(DELAY));
    await tlAsMultisig.write.executeBatch([targets, values, payloads, zeroHash, salt]);
    const [allowed, min, max] = await vault.read.tokens([tok.address]);
    assert.deepEqual([allowed, min, max], [true, U("100"), U("20000")]);
    // a deposit, then a "burn": the operator sends it to the dead address under a burn id, once
    await tok.write.mint([deployer.account.address, U("500")]);
    await tok.write.approve([vault.address, U("500")]);
    await vault.write.deposit([tok.address, U("500")]);
    const dead = "0x000000000000000000000000000000000000dEaD";
    const id = keccak256(toHex("burn:2026-12-03T10:00"));
    await vault.write.payout([tok.address, dead, U("200"), id]);
    assert.equal(await tok.read.balanceOf([dead]), U("200"));
    await assert.rejects(vault.write.payout([tok.address, dead, U("200"), id])); // the same burn never twice
    await assert.rejects(vault.write.payout([tok.address, dead, U("900"), keccak256(toHex("x"))])); // over the day's limit
  });
});
