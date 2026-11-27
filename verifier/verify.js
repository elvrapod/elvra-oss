/* ==========================================================
   ELVRA · independent receipt verification, in the browser.
   No libraries and no trust in the Elvra API: this file recomputes keccak-256, the ABI encoding of
   a receipt, walks its Merkle proof, and reads the sealed root straight from the chain's RPC.
   Tested against viem in verifier/test/verifier.test.ts.
   ========================================================== */
(function (global) {
  "use strict";

  /* ---------------- keccak-256 (Ethereum's, i.e. original Keccak padding 0x01) ---------------- */
  const M = (1n << 64n) - 1n;
  const RC = [
    0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
    0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
    0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
    0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
  ];
  // rotation offsets r[x][y]
  const R = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];
  const rotl = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M);

  function keccakF(A) {
    const C = new Array(5), B = new Array(25);
    for (let round = 0; round < 24; round++) {
      for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
      for (let x = 0; x < 5; x++) {
        const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
        for (let y = 0; y < 25; y += 5) A[x + y] ^= D;
      }
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], R[x][y]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) {
        A[x + 5 * y] = B[x + 5 * y] ^ (~B[(x + 1) % 5 + 5 * y] & M & B[(x + 2) % 5 + 5 * y]);
      }
      A[0] ^= RC[round];
    }
  }

  function keccak256(bytes) {
    const rate = 136;
    const padded = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate);
    padded.set(bytes);
    padded[bytes.length] ^= 0x01;
    padded[padded.length - 1] ^= 0x80;
    const A = new Array(25).fill(0n);
    for (let off = 0; off < padded.length; off += rate) {
      for (let i = 0; i < rate / 8; i++) {
        let lane = 0n;
        for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b]);
        A[i] ^= lane;
      }
      keccakF(A);
    }
    const out = new Uint8Array(32);
    for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out[i * 8 + b] = Number((A[i] >> BigInt(8 * b)) & 0xffn);
    return out;
  }

  /* ---------------- bytes / hex ---------------- */
  const toHex = (u8) => "0x" + Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
  const fromHex = (h) => {
    const s = h.replace(/^0x/, "");
    const out = new Uint8Array(s.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  };
  const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const word = (v) => { // uint → 32-byte big-endian
    let n = BigInt(v);
    const out = new Uint8Array(32);
    for (let i = 31; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
    return out;
  };
  const utf8 = (s) => new TextEncoder().encode(s);
  const keccakHex = (u8) => toHex(keccak256(u8));

  /* ---------------- ABI encoding of a receipt (string,address,string,string,uint64,uint64,string,uint256) ---------------- */
  function encodeReceipt(f) {
    const params = [
      ["string", f.id], ["address", f.account], ["string", f.kind], ["string", f.refId],
      ["uint", f.startedAt], ["uint", f.endedAt], ["string", f.usage], ["uint", f.creditsUcr],
    ];
    const heads = [], tails = [];
    let tailOffset = 32 * params.length;
    for (const [type, value] of params) {
      if (type === "string") {
        const data = utf8(value);
        const padded = new Uint8Array(Math.ceil(data.length / 32) * 32);
        padded.set(data);
        heads.push(word(tailOffset));
        const tail = concat(word(data.length), padded);
        tails.push(tail);
        tailOffset += tail.length;
      } else if (type === "address") {
        heads.push(concat(new Uint8Array(12), fromHex(value)));
      } else {
        heads.push(word(value));
      }
    }
    return concat(...heads, ...tails);
  }

  /** OpenZeppelin StandardMerkleTree leaf: keccak256(bytes.concat(keccak256(abi.encode(...)))) */
  const receiptLeaf = (fields) => keccakHex(keccak256(encodeReceipt(fields)));

  const hashPair = (a, b) => {
    const [x, y] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
    return keccakHex(concat(fromHex(x), fromHex(y)));
  };
  const walkProof = (leaf, proof) => proof.reduce((h, p) => hashPair(h, p), leaf.toLowerCase());

  /* ---------------- read the sealed root straight from the chain ---------------- */
  const SEALS_SELECTOR = () => keccakHex(utf8("seals(uint64)")).slice(0, 10);
  async function onchainRoot(rpcUrl, registry, periodStart) {
    const data = SEALS_SELECTOR() + toHex(word(periodStart)).slice(2);
    const res = await fetch(rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: registry, data }, "latest"] }),
    });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || "eth_call failed");
    return "0x" + j.result.slice(2, 66);
  }

  global.ElvraVerify = { keccak256, keccakHex, encodeReceipt, receiptLeaf, hashPair, walkProof, onchainRoot, toHex, fromHex, utf8 };
})(typeof window !== "undefined" ? window : globalThis);
