#!/usr/bin/env node
/* ==========================================================
   ELVRA · check it yourself, from a terminal. Node 20+, no dependencies.

     node check.mjs seals [api] [--rpc URL] [--last N]
       For each recent sealed hour: rebuild the Merkle root from the hour's receipt leaves, then read the
       root the registry holds onchain, and compare the two.

     node check.mjs burns [api] [--rpc URL]
       For each buyback-and-burn round: open its transaction and find the token's Transfer to the burn
       address with that amount; then read the burn address's balance onchain and compare it with the
       burned total the API reports.

   [api] defaults to https://elvrapod.run. The RPC defaults to the one the API publishes for deposits;
   pass --rpc to use your own node, so nothing onchain is taken from Elvra.
   ========================================================== */
import "./verify.js";

const V = globalThis.ElvraVerify;
const DEAD = "0x000000000000000000000000000000000000dead";
const TRANSFER = V.keccakHex(V.utf8("Transfer(address,address,uint256)"));

const getJson = async (url, fetcher = fetch) => {
  const r = await fetcher(url);
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return r.json();
};

export async function rpc(url, method, params, fetcher = fetch) {
  const r = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message ?? "failed"}`);
  return j.result;
}

/** The registry's rule: leaves sorted, hashed in sorted pairs up to the root, an odd one carried up. */
export function rootOf(leaves) {
  let level = [...leaves].map((l) => l.toLowerCase()).sort();
  if (!level.length) throw new Error("no leaves");
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? V.hashPair(level[i], level[i + 1]) : level[i]);
    level = next;
  }
  return level[0];
}

export async function checkSeals(api, rpcUrl, last = 6, fetcher = fetch) {
  const list = await getJson(`${api}/v1/seals`, fetcher);
  const out = [];
  for (const s of list.seals.slice(0, last)) {
    const d = await getJson(`${api}/v1/seals/${s.periodStart}`, fetcher);
    const rebuilt = rootOf(d.leaves);
    // ReceiptRegistry.seals(periodStart): the root is the first word of the answer
    const data = V.keccakHex(V.utf8("seals(uint64)")).slice(0, 10) + Math.floor(Date.parse(d.periodStart) / 1000).toString(16).padStart(64, "0");
    const onchain = ("0x" + (await rpc(rpcUrl, "eth_call", [{ to: d.registry, data }, "latest"], fetcher)).slice(2, 66)).toLowerCase();
    out.push({ hour: d.periodStart, receipts: d.leaves.length, rebuilt, onchain, ok: rebuilt === onchain && rebuilt === d.root.toLowerCase(), tx: d.txHash });
  }
  return out;
}

const word = (hex) => BigInt(hex === "0x" ? 0 : hex);
const topicAddr = (t) => "0x" + t.slice(26).toLowerCase();

export async function checkBurns(api, rpcUrl, fetcher = fetch) {
  const loop = await getJson(`${api}/v1/loop`, fetcher);
  if (loop.model !== "buyback-and-burn") throw new Error("this API does not report buyback-and-burn rounds");
  const token = loop.token.address.toLowerCase();
  const rounds = [];
  for (const r of loop.burns.rounds) {
    const rc = await rpc(rpcUrl, "eth_getTransactionReceipt", [r.tx], fetcher);
    const log = rc?.logs?.find((l) => l.address.toLowerCase() === token && l.topics[0] === TRANSFER && loop.token.burnAddresses.map((a) => a.toLowerCase()).includes(topicAddr(l.topics[2])));
    const tokens = log ? Number(word(log.data) / 10n ** 12n) / 1e6 : null;
    rounds.push({ tx: r.tx, reported: r.tokens, onchain: tokens, ok: !!log && rc.status === "0x1" && Math.abs(tokens - r.tokens) < 1e-6 });
  }
  // balanceOf(0x…dEaD) on the token, read from the chain
  const data = "0x70a08231" + DEAD.slice(2).padStart(64, "0");
  const dead = Number(word(await rpc(rpcUrl, "eth_call", [{ to: token, data }, "latest"], fetcher)) / 10n ** 12n) / 1e6;
  const reported = loop.burns.burned?.atBurnAddresses ?? null;
  return { token, rounds, deadBalance: dead, reported, totalOk: reported !== null && Math.abs(dead - reported) < 1 };
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const api = (args[1] && !args[1].startsWith("--") ? args[1] : "https://elvrapod.run").replace(/\/$/, "");
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const rpcUrl = opt("--rpc") ?? (await getJson(`${api}/v1/deposits/config`)).rpcUrl;
  if (!rpcUrl) throw new Error("no RPC: pass --rpc URL");
  if (cmd === "seals") {
    const rows = await checkSeals(api, rpcUrl, Number(opt("--last") ?? 6));
    for (const r of rows) console.log(`${r.ok ? "OK  " : "FAIL"} ${r.hour}  ${r.receipts} receipt(s)  rebuilt ${r.rebuilt.slice(0, 12)}…  onchain ${r.onchain.slice(0, 12)}…  tx ${r.tx}`);
    process.exitCode = rows.every((r) => r.ok) ? 0 : 1;
  } else if (cmd === "burns") {
    const b = await checkBurns(api, rpcUrl);
    for (const r of b.rounds) console.log(`${r.ok ? "OK  " : "FAIL"} ${r.tx}  reported ${r.reported}  onchain ${r.onchain}`);
    console.log(`${b.totalOk ? "OK  " : "FAIL"} burn address holds ${b.deadBalance} $ELVRA; the API reports ${b.reported}`);
    process.exitCode = b.rounds.every((r) => r.ok) && b.totalOk ? 0 : 1;
  } else {
    console.log("usage: node check.mjs seals|burns [api] [--rpc URL] [--last N]");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.message); process.exitCode = 2; });
