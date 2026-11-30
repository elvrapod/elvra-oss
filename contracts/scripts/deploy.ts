/**
 * Deploy ElvraVault, ReceiptRegistry, UsagePool and BurnEngine.
 *
 *   Local:      npx hardhat run scripts/deploy.ts --network localhost
 *   Testnet:    TESTNET_MOCKS=1 npx hardhat run scripts/deploy.ts --network testnet
 *               (test USDG with an open mint, "Elvra Test" tELVRA, a mock price feed and router)
 *   Real:       USDG_ADDRESS=0x… TREASURY=0x… OWNER_MULTISIG=0x… GUARDIAN=0x… … npx hardhat run scripts/deploy.ts --network <net>
 *   Core only:  CORE_ONLY=1 USDG_ADDRESS=0x… RELAYER_ADDRESS=0x… OWNER_MULTISIG=0x… GUARDIAN=0x… npx hardhat run scripts/deploy.ts --network <net>
 *               (the vault and receipts, before $ELVRA exists; the pool and burn engine come later)
 *
 * On a real network (no test tokens) every contract is handed to a timelock (scripts/handoff.ts):
 * owner actions wait TIMELOCK_DELAY_SEC (default 48 h), the GUARDIAN can pause at once, and the
 * deployer key keeps no power. Set TIMELOCK_DELAY_SEC on a testnet to rehearse the same.
 *
 * Writes deployments/<network>.json and prints the env lines for apps/api/.env.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { network } from "hardhat";
import { getAddress, parseEther, parseUnits, type Address } from "viem";
import { handOffToTimelock } from "./handoff.ts";

const conn = await network.create();
const { viem, networkName } = conn;
const pub = await viem.getPublicClient();
const [deployer, ...others] = await viem.getWalletClients();
const chainId = await pub.getChainId();
const isDev = chainId === 31337;
const balanceBefore = await pub.getBalance({ address: deployer.account.address });
// test tokens and mocks: always on a dev chain, and on a public testnet when asked for
const testTokens = isDev || process.env.TESTNET_MOCKS === "1";
// the vault and receipt registry only: USDG deposits, sealed receipts and payouts, no $ELVRA yet
const coreOnly = process.env.CORE_ONLY === "1";

let usdg = process.env.USDG_ADDRESS ? getAddress(process.env.USDG_ADDRESS) : undefined;
if (!usdg) {
  if (!testTokens) throw new Error("Set USDG_ADDRESS for a non-dev network, or TESTNET_MOCKS=1 for test tokens.");
  const mock = await viem.deployContract("MockUSDG");
  usdg = mock.address;
  // fund the dev accounts and any wallets listed in FUND_WALLETS with test USDG
  const fund = [...others.slice(0, 3).map((w) => w.account.address), ...(process.env.FUND_WALLETS ?? "").split(",").filter(Boolean)];
  for (const a of fund) await mock.write.mint([getAddress(a), parseUnits("10000", 6)]);
  console.log(`MockUSDG ${usdg} · funded ${fund.length} wallets with 10,000 test USDG`);
}

const vault = await viem.deployContract("ElvraVault", [deployer.account.address]);
await vault.write.configureToken([usdg, true, parseUnits(process.env.DEPOSIT_MIN_USDG ?? "5", 6), parseUnits(process.env.DEPOSIT_MAX_USDG ?? "1000", 6)]);

// the backend's hot wallet seals receipts and pays withdrawals (capped per day onchain)
const operator = process.env.RELAYER_ADDRESS ? getAddress(process.env.RELAYER_ADDRESS) : deployer.account.address;
const payoutLimit = parseUnits(process.env.PAYOUT_LIMIT_USDG ?? "2000", 6);
await vault.write.setOperator([operator]);
await vault.write.setPayoutLimit([usdg, payoutLimit]);
const registry = await viem.deployContract("ReceiptRegistry", [deployer.account.address, operator]);

let elvra: Address | undefined, priceFeed: Address | undefined, router: Address | undefined;
let usagePool: { address: Address } | null = null, burnEngine: { address: Address } | null = null;
if (!coreOnly) {
  // $ELVRA: fixed supply to the treasury. On a dev chain also a mock price feed and test balances.
  elvra = process.env.ELVRA_ADDRESS ? getAddress(process.env.ELVRA_ADDRESS) : undefined;
  priceFeed = process.env.ELVRA_PRICE_FEED ? getAddress(process.env.ELVRA_PRICE_FEED) : undefined;
  if (!elvra) {
    // a public testnet gets "Elvra Test" (tELVRA), never a token named ELVRA
    const testnet = !isDev && testTokens;
    if (!isDev && !testnet && !process.env.DEPLOY_ELVRA_TOKEN) throw new Error("Refusing to deploy $ELVRA on a public network without DEPLOY_ELVRA_TOKEN=1 (a token launch is a decision, not a side effect).");
    const treasury = process.env.TREASURY ? getAddress(process.env.TREASURY) : deployer.account.address;
    const token = await viem.deployContract(testnet ? "TestElvraToken" : "ElvraToken", [treasury, parseEther(process.env.ELVRA_SUPPLY ?? "1000000000")]);
    elvra = token.address;
    if (testnet) console.log(`TestElvraToken (Elvra Test, tELVRA) ${elvra}`);
    if (isDev) {
      const fund = [...others.slice(0, 3).map((w) => w.account.address), ...(process.env.FUND_WALLETS ?? "").split(",").filter(Boolean)];
      for (const a of fund) await token.write.transfer([getAddress(a), parseEther("50000")]);
      console.log(`ElvraToken ${elvra} · funded ${fund.length} dev wallets with 50,000 $ELVRA`);
    }
  }
  if (!priceFeed) {
    if (!testTokens) throw new Error("Set ELVRA_PRICE_FEED to a real price oracle for a non-dev network.");
    const feed = await viem.deployContract("MockPriceFeed", [8, BigInt(Math.round(Number(process.env.ELVRA_PRICE_USD ?? "0.042") * 1e8))]);
    priceFeed = feed.address;
  }
  await vault.write.configureToken([elvra, true, parseEther("100"), parseEther("100000")]);
  await vault.write.setPayoutLimit([elvra, parseEther(process.env.ELVRA_PAYOUT_LIMIT ?? "1000000")]);
  await vault.write.setBurnLimit([elvra, parseEther(process.env.ELVRA_BURN_LIMIT ?? "1000000")]);

  // Flywheel phase 2: the Usage Pool (rebates) and the Burn Engine (burn reserve).
  // Pool: era 1 = LOOP_ERA1_CREDITS credits at LOOP_ERA1_RATE $ELVRA each; claims stay open 90 days.
  const era1Ucr = BigInt(process.env.LOOP_ERA1_CREDITS ?? "5000000") * 1_000_000n;
  const era1Rate = parseEther(process.env.LOOP_ERA1_RATE ?? "10");
  usagePool = await viem.deployContract("UsagePool", [deployer.account.address, elvra, era1Ucr, era1Rate, 90n * 86_400n, operator]);
  if (testTokens) {
    // with test tokens the deployer holds the supply: fund the pool with 10% of it
    const tokenC = await viem.getContractAt("ElvraToken", elvra);
    const supply = await tokenC.read.totalSupply();
    await tokenC.write.transfer([usagePool.address, supply / 10n]);
  }
  // Engine: buys on a DEX router. A dev chain gets a mock router that sells $ELVRA at the feed price.
  router = process.env.SWAP_ROUTER_ADDRESS ? getAddress(process.env.SWAP_ROUTER_ADDRESS) : undefined;
  if (!router) {
    if (!testTokens) throw new Error("Set SWAP_ROUTER_ADDRESS (the DEX router the burn engine buys through) for a non-dev network.");
    const price8 = BigInt(Math.round(Number(process.env.ELVRA_PRICE_USD ?? "0.042") * 1e8));
    const mockRouter = await viem.deployContract("MockRouter", [(10n ** 18n * 10n ** 8n * 10n ** 18n) / (price8 * 10n ** 6n)]);
    const tokenC = await viem.getContractAt("ElvraToken", elvra);
    await tokenC.write.transfer([mockRouter.address, parseEther("10000000")]);
    router = mockRouter.address;
  }
  burnEngine = await viem.deployContract("BurnEngine", [
    deployer.account.address, usdg, 6, elvra, router, priceFeed, BigInt(process.env.ELVRA_PRICE_MAX_AGE_SEC ?? "3600"),
    parseUnits(process.env.BURN_DAILY_CAP_USDG ?? "5000", 6), BigInt(process.env.BURN_MAX_SLIPPAGE_BPS ?? "100"), operator,
  ]);
}
// hand ownership to a timelock: always on a real network, on request on a testnet
let timelock: Address | null = null;
const guardian = process.env.GUARDIAN ? getAddress(process.env.GUARDIAN) : null;
if (!testTokens || process.env.TIMELOCK_DELAY_SEC) {
  const owners = (process.env.OWNER_MULTISIG ?? "").split(",").filter(Boolean).map((a) => getAddress(a));
  if (!testTokens && (!owners.length || !guardian)) throw new Error("A real network needs OWNER_MULTISIG (a Safe or one wallet that will own the timelock) and GUARDIAN (who may pause at once and cancel scheduled changes).");
  if (guardian && owners.includes(guardian)) throw new Error("GUARDIAN must be a different wallet from the owner: it is the check on a stolen owner key.");
  timelock = await handOffToTimelock(viem as never, {
    owned: [
      { name: "ElvraVault", address: vault.address, guarded: true },
      { name: "ReceiptRegistry", address: registry.address },
      ...(usagePool ? [{ name: "UsagePool", address: usagePool.address, guarded: true }] : []),
      ...(burnEngine ? [{ name: "BurnEngine", address: burnEngine.address, guarded: true }] : []),
    ],
    guardian: guardian ?? deployer.account.address,
    delaySec: BigInt(process.env.TIMELOCK_DELAY_SEC ?? 172_800),
    owners: owners.length ? owners : [deployer.account.address],
    cancellers: guardian ? [guardian] : [],
    deployer: deployer.account.address,
  });
  console.log(`Timelock ${timelock} now owns every contract (delay ${process.env.TIMELOCK_DELAY_SEC ?? 172_800}s, guardian ${guardian ?? deployer.account.address})`);
}
const startBlock = await pub.getBlockNumber();

const out = { network: networkName, chainId, vault: vault.address, usdg, usdgDecimals: 6, registry: registry.address, elvra: elvra ?? null, priceFeed: priceFeed ?? null, usagePool: usagePool?.address ?? null, burnEngine: burnEngine?.address ?? null, router: router ?? null, operator, timelock, guardian, payoutLimit: payoutLimit.toString(), startBlock: startBlock.toString(), deployer: deployer.account.address, at: new Date().toISOString() };
mkdirSync(new URL("../deployments/", import.meta.url), { recursive: true });
writeFileSync(new URL(`../deployments/${networkName}.json`, import.meta.url), JSON.stringify(out, null, 2));

console.log(`\nElvraVault ${vault.address} (chain ${chainId}, block ${startBlock})\n\nAdd to apps/api/.env:\n`);
console.log(`CHAIN_ID=${chainId}\nCHAIN_RPC_URL=${isDev ? "http://127.0.0.1:8545" : process.env.MAINNET_RPC_URL ?? process.env.TESTNET_RPC_URL ?? "<your RPC URL>"}\nVAULT_ADDRESS=${vault.address}\nVAULT_START_BLOCK=${startBlock}\nUSDG_ADDRESS=${usdg}\nUSDG_DECIMALS=6\nRECEIPT_REGISTRY_ADDRESS=${registry.address}${coreOnly ? "" : `\nELVRA_ADDRESS=${elvra}\nELVRA_PRICE_FEED=${priceFeed}\nUSAGE_POOL_ADDRESS=${usagePool?.address}\nBURN_ENGINE_ADDRESS=${burnEngine?.address}`}`);
const spent = balanceBefore - (await pub.getBalance({ address: deployer.account.address }));
console.log(`\nGas spent by the deployer: ${Number(spent) / 1e18} ETH`);
console.log(`\nOperator (sealer + payouts): ${operator}${process.env.RELAYER_ADDRESS ? "" : " (the deployer: set RELAYER_ADDRESS to your relayer)"} · payout limit ${process.env.PAYOUT_LIMIT_USDG ?? "2000"} USDG/day`);
