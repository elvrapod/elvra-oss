import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseSignature, parseUnits, toHex } from "viem";

const { viem, networkHelpers } = await network.create();

async function setup() {
  const [relayer, alice, shop] = await viem.getWalletClients();
  const usdg = await viem.deployContract("MockUSDG");
  await usdg.write.mint([alice.account.address, parseUnits("10", 6)]);
  const pub = await viem.getPublicClient();
  const now = (await pub.getBlock()).timestamp;
  const sign = async (o: { value: bigint; validAfter?: bigint; validBefore?: bigint; nonce?: `0x${string}`; to?: `0x${string}` }) => {
    const message = {
      from: alice.account.address, to: o.to ?? shop.account.address, value: o.value,
      validAfter: o.validAfter ?? now - 60n, validBefore: o.validBefore ?? now + 600n, nonce: o.nonce ?? keccak256(toHex(Math.random().toString())),
    };
    const sig = await alice.signTypedData({
      domain: { name: "Mock Global Dollar", version: "1", chainId: await pub.getChainId(), verifyingContract: usdg.address },
      types: { TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ] },
      primaryType: "TransferWithAuthorization",
      message,
    });
    const { v, r, s } = parseSignature(sig);
    return [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, Number(v), r, s] as const;
  };
  return { relayer, alice, shop, usdg, sign, now };
}

describe("MockUSDG EIP-3009", () => {
  it("a relayer submits a transfer the holder signed (holder pays no gas)", async () => {
    const { shop, usdg, sign } = await networkHelpers.loadFixture(setup);
    const args = await sign({ value: parseUnits("0.12", 6) });
    await usdg.write.transferWithAuthorization(args); // sent by the relayer (account #0)
    assert.equal(await usdg.read.balanceOf([shop.account.address]), parseUnits("0.12", 6));
    assert.equal(await usdg.read.authorizationState([args[0], args[5]]), true);
  });

  it("rejects replays, expired, early and tampered authorizations", async () => {
    const { relayer, usdg, sign, now } = await networkHelpers.loadFixture(setup);
    const ok = await sign({ value: 1000n });
    await usdg.write.transferWithAuthorization(ok);
    await viem.assertions.revertWithCustomError(usdg.write.transferWithAuthorization(ok), usdg, "AuthorizationAlreadyUsed");
    await viem.assertions.revertWithCustomError(usdg.write.transferWithAuthorization(await sign({ value: 1n, validBefore: now - 1n })), usdg, "AuthorizationExpired");
    await viem.assertions.revertWithCustomError(usdg.write.transferWithAuthorization(await sign({ value: 1n, validAfter: now + 3600n })), usdg, "AuthorizationNotYetValid");
    const t = await sign({ value: 1000n });
    const tampered = [t[0], relayer.account.address, ...t.slice(2)] as unknown as typeof t; // redirect the money
    await viem.assertions.revertWithCustomError(usdg.write.transferWithAuthorization(tampered), usdg, "InvalidSignature");
  });
});
