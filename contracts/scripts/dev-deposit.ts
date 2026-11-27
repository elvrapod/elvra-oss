/**
 * Dev only: deposit test USDG into the local vault from one of the dev chain's unlocked accounts.
 *   AMOUNT=50 ACCOUNT_INDEX=1 npx hardhat run scripts/dev-deposit.ts --network localhost
 *   TOKEN=ELVRA AMOUNT=10000 ACCOUNT_INDEX=1 npx hardhat run scripts/dev-deposit.ts --network localhost
 */
import { readFileSync } from "node:fs";
import { network } from "hardhat";
import { parseEther, parseUnits } from "viem";

const { viem, networkName } = await network.create();
const dep = JSON.parse(readFileSync(new URL(`../deployments/${networkName}.json`, import.meta.url), "utf8"));
const wallets = await viem.getWalletClients();
const w = wallets[Number(process.env.ACCOUNT_INDEX ?? 1)]!;
const isElvra = process.env.TOKEN === "ELVRA";
const amount = isElvra ? parseEther(process.env.AMOUNT ?? "1000") : parseUnits(process.env.AMOUNT ?? "50", 6);
const tokenAddr = isElvra ? dep.elvra : dep.usdg;
const token = await viem.getContractAt(isElvra ? "ElvraToken" : "MockUSDG", tokenAddr, { client: { wallet: w } });
const vault = await viem.getContractAt("ElvraVault", dep.vault, { client: { wallet: w } });
const pub = await viem.getPublicClient();
await pub.waitForTransactionReceipt({ hash: await token.write.approve([dep.vault, amount]) });
const hash = await vault.write.deposit([tokenAddr, amount]);
await pub.waitForTransactionReceipt({ hash });
console.log(`deposited ${process.env.AMOUNT ?? (isElvra ? "1000" : "50")} ${isElvra ? "ELVRA" : "USDG"} from ${w.account.address} (tx ${hash})`);
