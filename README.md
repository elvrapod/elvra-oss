# Elvra · open source

Elvra is an onchain GPU cloud: rent GPUs billed by the second, pay per output for hosted models, and let agents pay on their own. **Live, in early access.**

Website: [elvrapod.run](https://elvrapod.run) · X: [@elvrapod](https://x.com/elvrapod)

This repository holds the parts of Elvra that you should not have to take on trust:

| Folder | What it is |
|---|---|
| [`contracts/`](contracts) | The smart contracts that hold deposits, seal usage receipts, define the $ELVRA token and run the flywheel (usage rebates and burns), with their tests. |
| [`verifier/`](verifier) | A dependency-free browser script that checks any Elvra receipt against the root sealed onchain, and `check.mjs`, a terminal tool that checks every recent sealed hour and every buyback-and-burn round against the chain. |
| [`examples/`](examples) | Two agents: one pays per request with x402, one drives Elvra over MCP with an API key. |

The backend and the web app are not part of this repository.

## Deployed

| Contract | Address |
|---|---|
| `ElvraVault` (deposits, refunds, burns) | `0xAE668DC493501B9f3A3B9D4b1494EAA5c7ccb213` |
| `ReceiptRegistry` (hourly receipt roots) | `0x41f5f5c68F3898260d3043db96550b984eC822b3` |
| `ElvraTimelock` (owner of both, 48-hour delay) | `0xf2276ba6bb34470358be88c2bd5bfa52d5f52021` |
| $ELVRA token | `0x6854403c75ac007365D4C303e2B62f2132D03ee2` |

The vault and the registry are this repository's code, owned by the timelock. $ELVRA was launched through a public launchpad as a plain ERC-20 with its whole supply in the launch pool, so `ElvraToken`, `UsagePool` and `BurnEngine` below are not deployed: the flywheel runs as buyback and burn instead (see below). The website's `/v1/config` names the network and its RPC.

## Contracts

- **`ElvraVault`**: users deposit supported tokens (directly or with an EIP-2612 permit), and the vault credits the amount it actually received. An operator key can pay withdrawals and burn deposited $ELVRA, but only once per id and only up to a per-token daily limit, so a leaked operator key can drain at most one day's limit. The owner (a two-step-transfer owner, meant to be a multisig) can pause, configure tokens and limits, and sweep funds to the treasury. Deposits are credited to accounts offchain, so the vault is custodial: the owner key is the one that must be protected.
- **`ReceiptRegistry`**: every billed event (a rental or an output) becomes a receipt. Receipts are grouped per period into a Merkle tree, and the root is written once, after the period has ended, and can never be changed. `verify()` checks a receipt against it.
- **`ElvraToken`**: a plain ERC-20 with a fixed supply minted once at deployment. It has no owner, no minting and no admin functions.
- **`UsagePool`**: holds the fixed Usage Pool of $ELVRA and pays it out as rebates for paid compute. Every week one Merkle root of (account, amount) rebates is posted with the network's cumulative paid usage, and the contract refuses any root that would pay more than the era schedule allows: era 1 lasts a set amount of usage at a set rate, each next era is twice as long at a quarter of the rate, so each era pays half of what is left. Epochs are consecutive, usage never goes back, and the pool can't promise more than it holds. Anyone can submit a claim; the tokens always go to the account in the leaf. Unclaimed rebates expire after 90 days and return to the pool. There is no function to take the pool out.
- **`BurnEngine`**: holds the burn reserve (25% of margin, in USDG), buys $ELVRA on a DEX router with it and burns everything it buys. Each buy is capped per day and must ask for at least the price-feed amount minus the slippage allowance (at most 5%, whatever the owner sets); the engine also checks what actually arrived, so a faulty router can't under-deliver. There is no withdraw function: USDG that enters only leaves as a buy that ends in a burn.
- **`Guarded` + `ElvraTimelock`**: on a public network every contract above is owned by a timelock (OpenZeppelin `TimelockController`, 48 hours on mainnet, its roles held by a multisig), so any owner action, from a new operator to a sweep, is announced onchain and waits out the delay. A separate guardian can pause the vault, the pool and the engine at once, but can't resume or change anything; resuming goes through the timelock. `scripts/handoff.ts` hands ownership over at deploy time and leaves the deployer key with no power.
- `contracts/test/`: test-only mocks (a stablecoin with EIP-2612 and EIP-3009, a Chainlink-style price feed, and a fixed-rate swap router). They are never deployed to a public network.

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

For any EVM testnet, set `TESTNET_RPC_URL` and `DEPLOYER_PRIVATE_KEY` (Hardhat keystore or env), then run `npx hardhat run scripts/deploy.ts --network testnet` from `contracts/`. The deploy script refuses to create the token on a public network unless `DEPLOY_ELVRA_TOKEN=1` is set, and needs `SWAP_ROUTER_ADDRESS` and `ELVRA_PRICE_FEED` for the burn engine.

## Flywheel

Elvra's token loop runs on usage, not printing: no emission and no staking yield.

1. **Use:** GPU seconds and outputs are billed, and every billed event becomes a receipt sealed onchain each hour.
2. **Set aside:** 25% of the margin on paid usage goes to the buyback reserve, counted from those receipts.
3. **Burn:** the reserve, plus the creator fees from the token's launch pool, buys $ELVRA on the market and sends it to a burn address (`0x…dEaD`) in public rounds. Paying for credits with $ELVRA (next) burns the tokens behind used credits the same way, through the vault's capped, once-per-id payout.
4. **Hold:** holding $ELVRA unlocks free images and videos every day, paid from the Compute Fund.

Every round is a transfer to the burn address, so it can be checked without trusting Elvra: `verifier/check.mjs burns` opens each round's transaction and reads the burn address's balance from the chain.

Elvra keeps a small margin on every GPU second and every output, and splits it the same way every time:

| Share | Goes to |
|---|---|
| 60% | **Compute Fund**: the free outputs $ELVRA holders make every day, and running the rack (GPUs that fail to start, support, infrastructure) |
| 25% | **Buy & burn**: buys $ELVRA on the market and sends it to the burn address |
| 15% | **Partners**: rewards for the people and agents who bring paid usage |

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

From a terminal (Node 20+, no dependencies):

```bash
node verifier/check.mjs seals --last 6
```

```bash
node verifier/check.mjs burns
```

`seals` rebuilds each recent hour's Merkle root from its receipt leaves and compares it with the root the registry holds onchain. `burns` finds each buyback-and-burn round's transfer to the burn address in its transaction and compares the burn address's balance with the total the API reports. Both read the chain through the RPC the API publishes; pass `--rpc URL` to use your own node instead.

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

If you find a vulnerability, please open a private security advisory on this repository rather than a public issue.

## License

[MIT](LICENSE)
