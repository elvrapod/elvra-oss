# Elvra · open source

Elvra is an onchain GPU cloud: rent GPUs billed by the second, pay per output for hosted models, and let agents pay on their own. **Coming soon.**

This repository holds the parts of Elvra that you should not have to take on trust:

| Folder | What it is |
|---|---|
| [`contracts/`](contracts) | The smart contracts that hold deposits, seal usage receipts and define the $ELVRA token, with their tests. |
| [`verifier/`](verifier) | A dependency-free browser script that checks any Elvra receipt against the root sealed onchain, plus tests that pin it to the reference implementation. |
| [`examples/`](examples) | Two agents: one pays per request with x402, one drives Elvra over MCP with an API key. |

The backend and the web app are not part of this repository.

## Contracts

- **`ElvraVault`**: users deposit supported tokens (directly or with an EIP-2612 permit), and the vault credits the amount it actually received. An operator key can pay withdrawals and burn deposited $ELVRA, but only once per id and only up to a per-token daily limit, so a leaked operator key can drain at most one day's limit. The owner (a two-step-transfer owner, meant to be a multisig) can pause, configure tokens and limits, and sweep funds to the treasury. Deposits are credited to accounts offchain, so the vault is custodial: the owner key is the one that must be protected.
- **`ReceiptRegistry`**: every billed event (a rental or an output) becomes a receipt. Receipts are grouped per period into a Merkle tree, and the root is written once, after the period has ended, and can never be changed. `verify()` checks a receipt against it.
- **`ElvraToken`**: a plain ERC-20 with a fixed supply minted once at deployment. It has no owner, no minting and no admin functions.
- `contracts/test/`: test-only mocks (a stablecoin with EIP-2612 and EIP-3009, and a Chainlink-style price feed). They are never deployed to a public network.

```bash
npm install
npm test -w contracts
```

Local chain and deployment:

```bash
npm run node -w contracts
```

```bash
npm run deploy:local -w contracts
```

For any EVM testnet, set `TESTNET_RPC_URL` and `DEPLOYER_PRIVATE_KEY` (Hardhat keystore or env), then run `npx hardhat run scripts/deploy.ts --network testnet` from `contracts/`. The deploy script refuses to create the token on a public network unless `DEPLOY_ELVRA_TOKEN=1` is set.

## Receipt verifier

`verifier/verify.js` is plain browser JavaScript with no libraries. It:

1. recomputes keccak-256 and the ABI encoding of a receipt,
2. hashes it into an OpenZeppelin StandardMerkleTree leaf,
3. walks the Merkle proof to a root,
4. reads the sealed root for that period straight from the chain with `eth_call` and compares the two.

It never trusts the Elvra API: the receipt fields and proof come from the API, but the root comes from the chain RPC you choose.

```html
<script src="verify.js"></script>
<script>
  const leaf = ElvraVerify.receiptLeaf(receipt);          // { id, account, kind, refId, startedAt, endedAt, usage, creditsUcr }
  const root = ElvraVerify.walkProof(leaf, proof);
  const sealed = await ElvraVerify.onchainRoot(rpcUrl, registryAddress, periodStart);
  console.log(root === sealed.toLowerCase() ? "verified" : "mismatch");
</script>
```

`verifier/src/` is the reference implementation (viem), and `npm test -w verifier` checks that the browser script matches it byte for byte.

## Agent examples

Both examples run against a running Elvra API (`ELVRA_API`, default `http://localhost:8787`).

- `examples/x402-agent.ts`: an agent with no account asks for an output, gets `402 Payment Required`, signs one EIP-3009 authorization (no gas) and retries with the `X-PAYMENT` header.
- `examples/mcp-agent.ts`: an agent connects to the MCP endpoint with an API key, checks its balance, rents and stops a GPU, and makes an output.

```bash
AGENT_PRIVATE_KEY=0x... npm run x402 -w examples -- p-video "a slow dolly over a server rack"
```

```bash
ELVRA_KEY=elv_sk_... npm run mcp -w examples
```

## Security

The contracts have not been audited yet. Do not use them with real funds until they are. If you find a vulnerability, please open a private security advisory on this repository rather than a public issue.

## License

[MIT](LICENSE)
