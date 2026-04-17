import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Contract, ContractFactory, Interface, Wallet, formatEther, getAddress, getCreateAddress, keccak256,
  toBeHex, type Block, type InterfaceAbi, type JsonRpcProvider, type TransactionRequest,
} from "ethers";
import type { Config } from "./config.js";
import { MAINNET, type Opportunity } from "./market/index.js";
import { readJson, writeJson } from "./state.js";

export function log(event: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event, ...fields }, (_, v) => typeof v === "bigint" ? v.toString() : v));
}

function artifact() {
  let input: string;
  try {
    input = readFileSync(new URL("../artifacts/ArbitrageExecutor.json", import.meta.url), "utf8");
  } catch {
    throw new Error("Missing executor artifact. Run npm run compile");
  }
  return JSON.parse(input) as {
    abi: InterfaceAbi; bytecode: string; runtime: string; immutables: { start: number; length: number }[];
  };
}

export function feeTerms(block: Pick<Block, "baseFeePerGas">, config: Config) {
  if (block.baseFeePerGas == null) throw new Error("Block has no EIP-1559 base fee");
  if (block.baseFeePerGas + config.priorityFee > config.feeCeiling) return undefined;
  const target = 2n * block.baseFeePerGas + config.priorityFee;
  return { maxFeePerGas: target < config.feeCeiling ? target : config.feeCeiling, maxPriorityFeePerGas: config.priorityFee };
}
type Fees = NonNullable<ReturnType<typeof feeTerms>>;

export function loadSigner(provider: JsonRpcProvider) {
  const key = process.env.PRIVATE_KEY;
  if (!key || !/^(?:0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error("Set PRIVATE_KEY to the executor owner's signing key");
  try { return new Wallet(key, provider); } catch { throw new Error("Invalid signing key"); }
}

export async function connectExecutor(provider: JsonRpcProvider, address: string, wallet?: Wallet) {
  const build = artifact();
  const contract = new Contract(address, build.abi, provider);
  const code = await provider.getCode(address);
  if (code === "0x") throw new Error("No executor bytecode at EXECUTOR_ADDRESS");
  const owner = getAddress(await contract.owner());
  let expected = build.runtime;
  // The only immutable in this build is owner. Reconstruct the deployed runtime.
  for (const { start, length } of build.immutables) {
    const offset = 2 + start * 2;
    expected = expected.slice(0, offset) + toBeHex(BigInt(owner), length).slice(2) + expected.slice(offset + length * 2);
  }
  if (code.toLowerCase() !== expected.toLowerCase()) throw new Error("Executor bytecode differs from the local build");
  if (wallet && wallet.address !== owner) throw new Error("Signing wallet must own EXECUTOR_ADDRESS");
  return { address, contract, owner };
}
export type Executor = Awaited<ReturnType<typeof connectExecutor>>;

export async function requireInventory(provider: JsonRpcProvider, executor: Executor, amount: bigint) {
  const weth = new Contract(MAINNET.WETH, ["function balanceOf(address) view returns(uint256)"], provider);
  if (await weth.balanceOf(executor.address) < amount) throw new Error("Executor WETH balance is below TRADE_WETH");
}

export async function preflight(
  executor: Executor, route: Opportunity, block: Block, config: Config, fees: Fees,
) {
  const args = [
    route.tokenAddress, route.buy.venue, route.buy.fee, route.sell.venue, route.sell.fee,
    route.amountIn, route.minIntermediate, route.minFinal - route.amountIn, block.timestamp + config.ttl,
  ];
  const execute = executor.contract.getFunction("execute");
  const overrides = { from: executor.owner, gasLimit: config.gasLimit, ...fees };
  const predictedProfit: bigint = await execute.staticCall(...args, overrides);
  const gas: bigint = await execute.estimateGas(...args, overrides);
  if (gas > config.gasLimit) throw new Error("Execution exceeds GAS_LIMIT");
  return { data: executor.contract.interface.encodeFunctionData("execute", args), predictedProfit, gas };
}

interface Intent { hash: string; block: number; nonce: number; to: string | null; kind: "deploy" | "trade" }
interface Deployment { hash: string; address: string; block: number }
interface SavedReceipt {
  hash: string; status: "success" | "reverted"; gasWei: string;
  kind: Intent["kind"]; block: number; address: string | null;
  grossWei?: string; netWei?: string;
}
interface TxRecord {
  lastBlock: number; pending?: Intent; lastReceipt?: SavedReceipt; deployment?: Deployment;
}
export function recordPath(config: Config, signer: Wallet) { return join(config.stateDir, "wallet-" + signer.address + ".json"); }

function unresolved(intent: Intent) {
  return new Error(`Submission unresolved for ${intent.hash} (nonce ${intent.nonce}). Inspect the receipt and wallet nonce before resuming. The intent remains in the wallet journal.`);
}

export async function existingDeployment(provider: JsonRpcProvider, config: Config, wallet: Wallet): Promise<Deployment | undefined> {
  const path = recordPath(config, wallet);
  const record = readJson<TxRecord>(path);
  if (!record) return undefined;
  if (record.pending) throw unresolved(record.pending);

  const hash = record.deployment?.hash;
  if (!hash) return undefined;
  const receipt = await provider.getTransactionReceipt(hash);
  if (!receipt || receipt.status !== 1) throw new Error(`Unable to verify recorded receipt ${hash} on the connected chain`);
  if (!receipt.contractAddress || getAddress(receipt.from) !== wallet.address) {
    throw new Error(`Receipt ${hash} does not match the recorded wallet deployment`);
  }
  const address = getAddress(receipt.contractAddress);
  if (record.deployment && getAddress(record.deployment.address) !== address) throw new Error("Recorded executor address differs from deployment receipt");
  await connectExecutor(provider, address, wallet);
  const deployment = { hash, address, block: receipt.blockNumber };
  if (record.deployment?.block !== deployment.block) writeJson(path, { ...record, deployment });
  return deployment;
}

export async function reconcile(provider: JsonRpcProvider, path: string, abi: Interface) {
  const record = readJson<TxRecord>(path) ?? { lastBlock: -1 };
  const intent = record.pending;
  if (!intent) return record;
  const receipt = await provider.getTransactionReceipt(intent.hash).catch(() => { throw unresolved(intent); });
  if (!receipt || receipt.status == null) throw unresolved(intent);
  const gasWei = receipt.gasUsed * receipt.gasPrice;
  const status = receipt.status === 1 ? "success" : "reverted";
  let gross = 0n;
  if (intent.kind === "trade" && status === "success") {
    const events = receipt.logs.filter(e => e.address.toLowerCase() === intent.to?.toLowerCase()).map(e => abi.parseLog(e));
    const executed = events.find(e => e?.name === "Executed");
    if (!executed) throw new Error(`Missing Executed event in ${receipt.hash}`);
    gross = executed.args.profit;
  }
  const address = intent.kind === "trade" ? intent.to : receipt.contractAddress;
  const lastReceipt: SavedReceipt = {
    hash: receipt.hash, kind: intent.kind, status, address, block: receipt.blockNumber, gasWei: String(gasWei),
    ...(intent.kind === "trade" && { grossWei: String(gross), netWei: String(gross - gasWei) }),
  };
  const next: TxRecord = { ...record, lastReceipt };
  delete next.pending;
  if (intent.kind === "deploy" && status === "success") {
    if (!address) throw new Error(`Missing deployed contract address in receipt ${receipt.hash}`);
    next.deployment = { hash: receipt.hash, address: getAddress(address), block: receipt.blockNumber };
  }
  writeJson(path, next);
  if (intent.kind === "trade") {
    log("settled", { ...lastReceipt, grossWeth: formatEther(gross), netEthEquivalent: formatEther(gross - gasWei) });
  } else if (status === "success") {
    log("deployed", { ...next.deployment, gasWei });
  }
  if (status === "reverted") throw new Error(`Transaction reverted: ${receipt.hash}. Gas spent: ${formatEther(gasWei)} ETH`);
  return next;
}

async function submit(
  provider: JsonRpcProvider, wallet: Wallet, config: Config, block: Block, fees: Fees,
  request: TransactionRequest, kind: Intent["kind"], abi: Interface,
) {
  const path = recordPath(config, wallet);
  const previous = readJson<TxRecord>(path);
  if (previous?.pending) throw unresolved(previous.pending);
  if (kind === "trade" && previous && previous.lastBlock >= block.number) return log("skip", { reason: "already submitted on this block" });
  const [mined, nonce, balance, head] = await Promise.all([
    provider.getTransactionCount(wallet.address, "latest"), provider.getTransactionCount(wallet.address, "pending"),
    provider.getBalance(wallet.address, "pending"), provider.getBlock("latest"),
  ]);
  if (mined !== nonce) throw new Error("Wallet has a pending transaction. Wait for its receipt");
  if (balance < BigInt(request.gasLimit!.toString()) * fees.maxFeePerGas) throw new Error("Signing wallet ETH balance is below the gas budget");
  if (kind === "trade" && head?.hash !== block.hash) return log("skip", { reason: "head changed before signing", block: block.number });
  const raw = await wallet.signTransaction({ ...request, ...fees, chainId: 1, type: 2, nonce });
  const hash = keccak256(raw);
  const intent = { hash, block: block.number, nonce, to: request.to?.toString() ?? null, kind };
  // Persist the signed hash before the network call. An ambiguous send must survive a restart.
  writeJson(path, { ...previous, lastBlock: block.number, pending: intent });
  log("submitting", { kind, hash, nonce, ...(kind === "deploy" && { expectedAddress: getCreateAddress({ from: wallet.address, nonce }) }) });
  try {
    await provider.broadcastTransaction(raw);
    await provider.waitForTransaction(hash, 1, 120_000);
  } catch {
    // A timeout or rejected request can follow node acceptance. Always
    // reconcile the original hash before allowing another transaction.
    log("submission-unconfirmed", { kind, hash, nonce });
  }
  await reconcile(provider, path, abi);
}

export async function trade(
  provider: JsonRpcProvider, wallet: Wallet, config: Config, executor: Executor, block: Block, fees: Fees, data: string,
) {
  await submit(provider, wallet, config, block, fees, { to: executor.address, data, gasLimit: config.gasLimit }, "trade", executor.contract.interface);
}

export function executorInterface() { return new Interface(artifact().abi); }

export async function deploy(provider: JsonRpcProvider, wallet: Wallet, config: Config, block: Block, fees: Fees) {
  const build = artifact();
  const factory = new ContractFactory(build.abi, build.bytecode, wallet);
  const request = await factory.getDeployTransaction();
  const estimate = await provider.estimateGas({ ...request, from: wallet.address, ...fees });
  const gasLimit = estimate * 12n / 10n;
  await submit(provider, wallet, config, block, fees, { ...request, gasLimit }, "deploy", factory.interface);
}
