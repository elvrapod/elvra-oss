/**
 * Hand every Elvra contract to a timelock, in one run of the deploy script:
 *
 *   1. deploy ElvraTimelock with no delay and the deployer as its only proposer, executor and admin;
 *   2. set the guardian (pause only) on the contracts that can be paused;
 *   3. transferOwnership(timelock) on every contract, then accept all of them through the timelock;
 *   4. raise the timelock's delay to the real one (an operation the timelock runs on itself);
 *   5. give the proposer, executor and canceller roles to the owners (a multisig on mainnet) and take
 *      every role away from the deployer, including the timelock's admin role.
 *
 * Afterwards nobody can change a contract without scheduling it onchain and waiting out the delay,
 * and the deployer key has no power left. The guardian can still pause at once, and can cancel a
 * scheduled change during the delay: if an owner key is ever stolen, a sweep it schedules never runs.
 */
import { encodeFunctionData, getAddress, keccak256, parseAbi, toHex, zeroHash, type Address } from "viem";

const OWNABLE = parseAbi(["function transferOwnership(address)", "function acceptOwnership()", "function owner() view returns (address)"]);
const TL = parseAbi(["function updateDelay(uint256)"]);

// the hardhat-viem helpers this needs, kept loose so scripts and tests can both pass theirs
type Viem = {
  deployContract: (name: string, args: unknown[]) => Promise<{ address: Address; read: any; write: any }>;
  getContractAt: (name: string, address: Address) => Promise<{ read: any; write: any }>;
  getPublicClient: () => Promise<{ waitForTransactionReceipt: (a: { hash: `0x${string}` }) => Promise<unknown> }>;
};

export interface HandoffOptions {
  /** Contracts to hand over: name (artifact) and address. */
  owned: Array<{ name: string; address: Address; guarded?: boolean }>;
  /** Who may pause at once. */
  guardian: Address;
  /** The timelock's delay, in seconds. */
  delaySec: bigint;
  /** Who may propose, execute and cancel (a multisig, or one wallet). */
  owners: Address[];
  /** Who may only cancel scheduled changes (the guardian), as a check on a stolen owner key. */
  cancellers?: Address[];
  deployer: Address;
}

export async function handOffToTimelock(viem: Viem, o: HandoffOptions) {
  const pub = await viem.getPublicClient();
  const wait = async (hash: `0x${string}`) => { await pub.waitForTransactionReceipt({ hash }); };
  const me = getAddress(o.deployer);

  // 1
  const tl = await viem.deployContract("ElvraTimelock", [0n, [me], [me], me]);

  // 2 + 3a
  for (const c of o.owned) {
    const k = await viem.getContractAt(c.name, c.address);
    if (c.guarded) await wait(await k.write.setGuardian([getAddress(o.guardian)]));
    await wait(await k.write.transferOwnership([tl.address]));
  }

  // 3b: accept every ownership through the timelock (delay still 0)
  const targets = o.owned.map((c) => c.address);
  const values = o.owned.map(() => 0n);
  const payloads = o.owned.map(() => encodeFunctionData({ abi: OWNABLE, functionName: "acceptOwnership" }));
  const salt = keccak256(toHex("elvra:handoff:accept"));
  await wait(await tl.write.scheduleBatch([targets, values, payloads, zeroHash, salt, 0n]));
  await wait(await tl.write.executeBatch([targets, values, payloads, zeroHash, salt]));

  // 4: the real delay
  const upd = encodeFunctionData({ abi: TL, functionName: "updateDelay", args: [o.delaySec] });
  const salt2 = keccak256(toHex("elvra:handoff:delay"));
  await wait(await tl.write.schedule([tl.address, 0n, upd, zeroHash, salt2, 0n]));
  await wait(await tl.write.execute([tl.address, 0n, upd, zeroHash, salt2]));

  // 5: roles to the owners, none left for the deployer
  const [PROPOSER, EXECUTOR, CANCELLER, ADMIN] = await Promise.all([
    tl.read.PROPOSER_ROLE(), tl.read.EXECUTOR_ROLE(), tl.read.CANCELLER_ROLE(), tl.read.DEFAULT_ADMIN_ROLE(),
  ]);
  const owners = o.owners.map((a) => getAddress(a));
  for (const a of owners) for (const r of [PROPOSER, EXECUTOR, CANCELLER]) await wait(await tl.write.grantRole([r, a]));
  for (const a of (o.cancellers ?? []).map((x) => getAddress(x))) if (!owners.includes(a)) await wait(await tl.write.grantRole([CANCELLER, a]));
  if (!owners.includes(me)) for (const r of [PROPOSER, EXECUTOR, CANCELLER]) await wait(await tl.write.revokeRole([r, me]));
  await wait(await tl.write.renounceRole([ADMIN, me]));

  // check: every contract is owned by the timelock
  for (const c of o.owned) {
    const k = await viem.getContractAt(c.name, c.address);
    const owner = getAddress(await k.read.owner());
    if (owner !== getAddress(tl.address)) throw new Error(`${c.name} is owned by ${owner}, not the timelock`);
  }
  return tl.address as Address;
}
