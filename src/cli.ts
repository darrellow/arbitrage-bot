import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FetchRequest, JsonRpcProvider, formatEther, isError, type Wallet } from "ethers";
import { demoBaseFee, parseArgs, readConfig, type Config, type Mode } from "./config.js";
import { demoQuote } from "./demo.js";
import {
  connectExecutor, deploy, executorInterface, existingDeployment, feeTerms, loadSigner, log, preflight,
  reconcile, recordPath, requireInventory, trade, type Executor,
} from "./execution.js";
import { createQuoteSource, scanMarket, VENUE_NAMES, type Opportunity } from "./market/index.js";
import { openPaperBook, settlePaper, withStateLock, writeJson } from "./state.js";

const help = `Ethereum DEX arbitrage
  npm run bot -- demo                      Offline example using synthetic quotes
  npm run bot -- paper [--once]            Paper ledger using mainnet quotes (default)
  npm run bot -- simulate [--once]         Call and estimate a funded executor, without signing
  npm run bot -- deploy --broadcast        Deploy the executor from the owner wallet
  npm run bot -- live --broadcast [--once] Sign and submit profitable routes
Copy .env.example to .env for RPC_URL and trading limits. Use npm run compile before deploy, simulate or live.`;

function routeInfo(best: Opportunity) {
  return {
    token: best.token, buy: VENUE_NAMES[best.buy.venue], buyFee: best.buy.fee,
    sell: VENUE_NAMES[best.sell.venue], sellFee: best.sell.fee, amountWeth: formatEther(best.amountIn),
    minIntermediateUnits: best.minIntermediate, minFinalWeth: formatEther(best.minFinal),
    gasBudgetEth: formatEther(best.gasCost), minNetWeth: formatEther(best.netProfit),
  };
}

function description(error: unknown) {
  const message = isError(error, "CALL_EXCEPTION") ? (error.reason ?? error.shortMessage)
    : error && typeof error === "object" && "shortMessage" in error ? String(error.shortMessage)
    : error instanceof Error ? error.message : "Unknown error";
  return message.replace(/https?:\/\/[^\s]+/gi, "[RPC]").replace(/(?:0x)?[0-9a-f]{65,}/gi, "[redacted]").slice(0, 400);
}

function isTransientReadError(error: unknown) {
  return ["NETWORK_ERROR", "SERVER_ERROR", "TIMEOUT", "UNKNOWN_ERROR", "BAD_DATA"].some(
    code => error && typeof error === "object" && "code" in error && error.code === code,
  ) || (error instanceof Error && /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up/.test(error.message));
}

function scanBlocks(provider: JsonRpcProvider, mode: Mode, config: Config, executor?: Executor, wallet?: Wallet) {
  const quote = createQuoteSource(provider);
  const paperPath = join(config.stateDir, "paper.json");
  let book = mode === "paper" ? openPaperBook(paperPath, config.paperCapital) : undefined;
  let lastHash: string | null = null;
  return async function scan(once: boolean) {
    const block = await provider.getBlock("latest");
    if (!block?.hash) throw new Error("RPC returned no latest block");
    if (block.hash === lastHash) return;
    const fees = feeTerms(block, config);
    if (!fees) {
      lastHash = block.hash;
      log("skip", { block: block.number, reason: "fee ceiling" });
      return;
    }
    const result = await scanMarket(quote, { ...config, blockNumber: block.number, gasCost: fees.maxFeePerGas * config.gasLimit });
    log("scan", { mode, block: block.number, hash: block.hash, routes: result.routesQuoted,
      quoteFailures: result.quoteFailures, routesSkipped: result.routesSkipped, candidates: result.opportunities.length });
    if (result.routesQuoted === 0) {
      if (once) throw new Error("No complete round-trip quotes returned. Check RPC availability and pool coverage");
      log("skip", { block: block.number, reason: "no complete quotes" });
      return;
    }
    if ((await provider.getBlock("latest"))?.hash !== block.hash) {
      log("skip", { block: block.number, reason: "head changed during quotes" });
      return;
    }
    const best = result.opportunities[0];
    if (book) {
      const next = settlePaper(book, block.number, best);
      if (next.book !== book) writeJson(paperPath, next.book);
      book = next.book;
      log(next.filled ? "paper-fill" : "paper-balance", { block: block.number, fills: book.fills,
        balanceWethEquivalent: formatEther(book.balanceWei), ...(next.filled && best && routeInfo(best)) });
    } else if (executor && best) {
      try {
        const plan = await preflight(executor, best, block, config, fees);
        log("simulated", { block: block.number, ...routeInfo(best), estimatedGas: plan.gas,
          simulatedGrossWeth: formatEther(plan.predictedProfit) });
        if (wallet) {
          lastHash = block.hash;
          return () => trade(provider, wallet, config, executor, block, fees, plan.data);
        }
      } catch (error) {
        if (!isError(error, "CALL_EXCEPTION")) throw error;
        log("skip", { block: block.number, reason: "execution simulation reverted", detail: description(error) });
      }
    }
    lastHash = block.hash;
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) { console.log(help); return; }
  const { mode, once } = parseArgs(args);
  const config = readConfig(mode);
  if (mode === "demo") {
    const fees = feeTerms({ baseFeePerGas: demoBaseFee }, config);
    if (!fees) { log("skip", { reason: "fee ceiling" }); return; }
    const gasCost = fees.maxFeePerGas * config.gasLimit;
    const result = await scanMarket(demoQuote, { ...config, blockNumber: 1, gasCost });
    const best = result.opportunities[0];
    const { filled, book } = settlePaper({
      startWei: String(config.paperCapital), balanceWei: String(config.paperCapital), fills: 0, gasBudgetWei: "0", lastBlock: -1,
    }, 1, best);
    log("demo", { routes: result.routesQuoted, filled, balanceWethEquivalent: formatEther(book.balanceWei), ...(best && routeInfo(best)) });
    return;
  }
  const request = new FetchRequest(config.rpc!);
  request.timeout = 15_000;
  const provider = new JsonRpcProvider(request, 1, { staticNetwork: true, cacheTimeout: -1, batchMaxCount: 8, pollingInterval: 1000 });
  let stopping = false;
  const stopSignal = new AbortController();
  const stop = () => { stopping = true; stopSignal.abort(); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    if (BigInt(await provider.send("eth_chainId", [])) !== 1n) throw new Error("RPC_URL must serve Ethereum mainnet (chain ID 1)");
    const wallet = mode === "deploy" || mode === "live" ? loadSigner(provider) : undefined;
    const run = async () => {
      if (wallet) await reconcile(provider, recordPath(config, wallet), executorInterface());
      if (mode === "deploy") {
        const previous = await existingDeployment(provider, config, wallet!);
        if (previous) { log("deployed", { ...previous, reused: true }); return; }
        const block = await provider.getBlock("latest");
        if (!block) throw new Error("RPC returned no latest block");
        const fees = feeTerms(block, config);
        if (!fees) throw new Error("Current fee exceeds MAX_FEE_GWEI");
        await deploy(provider, wallet!, config, block, fees);
        return;
      }
      const executor = config.executor ? await connectExecutor(provider, config.executor, wallet) : undefined;
      if (executor) await requireInventory(provider, executor, config.amountIn);
      const scan = scanBlocks(provider, mode, config, executor, wallet);
      let failures = 0;
      do {
        let submit: (() => Promise<void>) | undefined;
        try {
          submit = await scan(once);
          failures = 0;
        } catch (error) {
          if (once || !isTransientReadError(error)) throw error;
          failures++;
          log("rpc-retry", { detail: description(error) });
        }
        // Once signing begins, any error returns control to journal recovery.
        if (submit && !stopping) await submit();
        if (!once && !stopping) await sleep(Math.min(60_000, config.pollMs * 2 ** Math.min(failures, 5)), undefined, { signal: stopSignal.signal }).catch(error => {
          if (!stopSignal.signal.aborted) throw error;
        });
      } while (!once && !stopping);
    };
    if (wallet || mode === "paper") await withStateLock(config.stateDir, wallet ? "wallet-" + wallet.address : "paper", run);
    else await run();
  } finally {
    provider.destroy();
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

main().catch(error => { log("error", { message: description(error) }); process.exitCode = 1; });
