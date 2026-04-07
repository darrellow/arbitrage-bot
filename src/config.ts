import { getAddress, parseEther, parseUnits } from "ethers";
import type { Intermediate } from "./market/index.js";

type Env = Record<string, string | undefined>;
export const modes = ["demo", "paper", "simulate", "live", "deploy"] as const;
export type Mode = (typeof modes)[number];

export function parseArgs(args: string[]) {
  const [command = "paper", ...flags] = args;
  if (!modes.includes(command as Mode)) throw new Error("Unknown mode. Run npm run bot -- --help");
  const mode = command as Mode;
  if (flags.some(flag => !["--once", "--broadcast"].includes(flag))) throw new Error("Unknown flag. Use --help");
  const writes = mode === "live" || mode === "deploy";
  if (writes !== flags.includes("--broadcast")) {
    throw new Error(writes ? mode + " requires --broadcast" : "--broadcast is only valid for live and deploy");
  }
  return { mode, once: mode === "demo" || mode === "deploy" || flags.includes("--once") };
}

function integer(value: string, label: string, min: number, max: number) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function amount(value: string, label: string, decimals: number, positive = true) {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new Error(`Invalid ${label}`);
  const n = parseUnits(value, decimals);
  if (positive && n === 0n) throw new Error(`${label} must be positive`);
  return n;
}

export function readConfig(mode: Mode, env: Env = process.env) {
  const rpc = env.RPC_URL?.trim();
  if (mode !== "demo" && (!rpc || !/^https?:\/\//i.test(rpc))) throw new Error("Set RPC_URL to an Ethereum mainnet HTTP(S) endpoint");
  const tokens = [...new Set((env.TOKENS ?? "USDC,DAI").split(",").map(token => token.trim().toUpperCase()))];
  if (!tokens.every(t => t === "USDC" || t === "DAI")) throw new Error("TOKENS supports USDC and DAI");
  const v3Fees = [...new Set((env.V3_FEES ?? "500,3000").split(",").map(s => integer(s.trim(), "V3_FEES", 1, 10000)))];
  if (!v3Fees.every(fee => [100, 500, 3000, 10000].includes(fee))) throw new Error("Invalid V3 fee tier");
  let executor: string | undefined;
  if (mode === "live" || mode === "simulate") {
    if (!env.EXECUTOR_ADDRESS) throw new Error("Set EXECUTOR_ADDRESS to the deployed ArbitrageExecutor");
    executor = getAddress(env.EXECUTOR_ADDRESS);
  }
  return {
    rpc, executor, tokens: tokens as Intermediate[], v3Fees,
    amountIn: amount(env.TRADE_WETH ?? "0.1", "TRADE_WETH", 18),
    paperCapital: amount(env.PAPER_START_WETH ?? "1", "PAPER_START_WETH", 18),
    minNetProfit: amount(env.MIN_NET_WETH ?? "0.0002", "MIN_NET_WETH", 18),
    slippageBps: integer(env.SLIPPAGE_BPS ?? "10", "SLIPPAGE_BPS", 0, 1000),
    gasLimit: BigInt(integer(env.GAS_LIMIT ?? "600000", "GAS_LIMIT", 21000, 3000000)),
    feeCeiling: amount(env.MAX_FEE_GWEI ?? "40", "MAX_FEE_GWEI", 9),
    priorityFee: amount(env.PRIORITY_FEE_GWEI ?? "1", "PRIORITY_FEE_GWEI", 9),
    ttl: integer(env.DEADLINE_SECONDS ?? "48", "DEADLINE_SECONDS", 1, 300),
    pollMs: integer(env.POLL_MS ?? "4000", "POLL_MS", 500, 300000),
    stateDir: env.STATE_DIR?.trim() || "state",
  };
}

export type Config = ReturnType<typeof readConfig>;
export const demoBaseFee = parseEther("0.000000001");
