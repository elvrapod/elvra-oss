/** The terminal checker, against a fake API and a fake chain. */
import { describe, expect, it } from "vitest";
import { concat, keccak256, pad, toHex, type Hex } from "viem";
// @ts-expect-error plain ESM script without types
import { checkBurns, checkSeals, rootOf } from "../check.mjs";

const hashPair = (a: Hex, b: Hex) => keccak256(concat(a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a]));
const L = (n: number) => keccak256(toHex(`leaf${n}`));

function fakeFetch(routes: Record<string, unknown>, rpc: (method: string, params: unknown[]) => unknown) {
  return (async (url: string, init?: { body?: string }) => {
    if (init?.body) { const { method, params } = JSON.parse(init.body); return new Response(JSON.stringify({ result: rpc(method, params) })); }
    const key = Object.keys(routes).find((k) => url.endsWith(k));
    return key ? new Response(JSON.stringify(routes[key])) : new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("seals", () => {
  it("rebuilds roots like the registry does, odd leaf carried up", () => {
    expect(rootOf([L(1)])).toBe(L(1).toLowerCase());
    const [a, b, c] = [L(1), L(2), L(3)].map((x) => x.toLowerCase()).sort() as Hex[];
    expect(rootOf([L(3), L(1), L(2)])).toBe(hashPair(hashPair(a, b), c));
  });

  it("passes when the rebuilt root equals the onchain root, fails otherwise", async () => {
    const leaves = [L(1), L(2)], root = rootOf(leaves);
    const hour = "2026-12-01T05:00:00.000Z";
    const api = { "/v1/seals": { seals: [{ periodStart: hour }] }, [`/v1/seals/${hour}`]: { periodStart: hour, registry: "0x" + "1".repeat(40), root, leaves, txHash: "0xabc" } };
    const ok = await checkSeals("https://x", "https://rpc", 6, fakeFetch(api, () => root + "0".repeat(64)));
    expect(ok[0]).toMatchObject({ ok: true, receipts: 2 });
    const bad = await checkSeals("https://x", "https://rpc", 6, fakeFetch(api, () => L(9) + "0".repeat(64)));
    expect(bad[0].ok).toBe(false);
  });
});

describe("burns", () => {
  it("finds each round's Transfer to the burn address and checks the burn address's balance", async () => {
    const token = "0x6854403c75ac007365d4c303e2b62f2132d03ee2", dead = "0x000000000000000000000000000000000000dEaD";
    const amount = 25_000_000n * 10n ** 18n;
    const api = { "/v1/loop": { model: "buyback-and-burn", token: { address: token, burnAddresses: [dead, "0x" + "0".repeat(40)] }, burns: { rounds: [{ tx: "0xt1", tokens: 25_000_000 }], burned: { atBurnAddresses: 25_000_000 } } } };
    const transfer = keccak256(toHex("Transfer(address,address,uint256)"));
    const chain = (m: string) => m === "eth_getTransactionReceipt"
      ? { status: "0x1", logs: [{ address: token, topics: [transfer, pad("0xc26d1892c0a86c552c035be76917309df35c9da0"), pad(dead)], data: toHex(amount, { size: 32 }) }] }
      : toHex(amount, { size: 32 });
    const r = await checkBurns("https://x", "https://rpc", fakeFetch(api, chain));
    expect(r.rounds[0]).toMatchObject({ ok: true, onchain: 25_000_000 });
    expect(r.totalOk).toBe(true);
  });
});
