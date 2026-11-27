/**
 * An agent with no Elvra account pays for one output with x402 (one EIP-3009 signature, no gas).
 *
 *   AGENT_PRIVATE_KEY=0x… npx tsx examples/x402-agent.ts p-video "a slow dolly over a server rack"
 *
 * Local dev chain without a key: uses the Hardhat node's unlocked dev account #DEV_ACCOUNT_INDEX (default 2).
 */
import { createWalletClient, getAddress, http, keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const API = process.env.ELVRA_API ?? "http://localhost:8787";
const [modelId = "p-video", prompt = "a slow dolly over a glowing server rack"] = process.argv.slice(2);
const body = JSON.stringify({ modelId, prompt, aspect: "16:9" });

// 1. ask: the API answers 402 with what it costs
const first = await fetch(`${API}/v1/outputs`, { method: "POST", headers: { "content-type": "application/json" }, body });
if (first.status !== 402) throw new Error(`expected 402, got ${first.status}: ${await first.text()}`);
const { accepts } = (await first.json()) as { accepts: Array<Record<string, any>> };
const req = accepts[0]!;
console.log(`402 → pay ${Number(req.maxAmountRequired) / 1e6} USDG to ${req.payTo} on ${req.network}`);

// 2. sign one EIP-3009 authorization
const chainId = Number(String(req.network).replace(/^eip155:/, "")) || Number(process.env.CHAIN_ID);
const signer = process.env.AGENT_PRIVATE_KEY
  ? { kind: "key" as const, account: privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex) }
  : { kind: "dev" as const, client: createWalletClient({ transport: http(process.env.DEV_RPC ?? "http://127.0.0.1:8545") }) };
const from: Address = signer.kind === "key" ? signer.account.address : (await signer.client.getAddresses())[Number(process.env.DEV_ACCOUNT_INDEX ?? 2)]!;
const now = BigInt(Math.floor(Date.now() / 1000));
const authorization = {
  from, to: getAddress(req.payTo), value: BigInt(req.maxAmountRequired),
  validAfter: now - 60n, validBefore: now + BigInt(req.maxTimeoutSeconds), nonce: keccak256(toHex(crypto.getRandomValues(new Uint8Array(32)))),
};
const typed = {
  domain: { name: req.extra.name, version: req.extra.version, chainId, verifyingContract: getAddress(req.asset) },
  types: { TransferWithAuthorization: [
    { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
  ] },
  primaryType: "TransferWithAuthorization" as const,
  message: authorization,
};
const signature = signer.kind === "key" ? await signer.account.signTypedData(typed) : await signer.client.signTypedData({ account: from, ...typed });
const payment = Buffer.from(JSON.stringify({
  x402Version: 1, scheme: "exact", network: req.network,
  payload: { signature, authorization: { ...authorization, value: authorization.value.toString(), validAfter: authorization.validAfter.toString(), validBefore: authorization.validBefore.toString() } },
})).toString("base64");

// 3. send it again with X-PAYMENT: the API settles onchain, runs the model, returns the output
const paid = await fetch(`${API}/v1/outputs`, { method: "POST", headers: { "content-type": "application/json", "x-payment": payment }, body });
const receipt = paid.headers.get("x-payment-response");
console.log(`${paid.status} · payment ${receipt ? JSON.stringify(JSON.parse(Buffer.from(receipt, "base64").toString())) : "none"}`);
let out = ((await paid.json()) as { output: Record<string, any> }).output;
while (out && (out.status === "running" || out.status === "queued")) {
  await new Promise((r) => setTimeout(r, 1500));
  out = ((await (await fetch(API + out.statusUrl)).json()) as { output: Record<string, any> }).output;
}
console.log(`output ${out.status} · ${out.model} · ${out.price} credits${out.file ? ` · ${API}${out.file.url}` : ""}`);
