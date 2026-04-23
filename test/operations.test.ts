import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Block } from "ethers";
import { parseArgs, readConfig } from "../src/config.js";
import { feeTerms } from "../src/execution.js";
import { MAINNET, type Opportunity } from "../src/market/index.js";
import { openPaperBook, settlePaper, withStateLock, writeJson } from "../src/state.js";

async function stateDirectory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "arbitrage-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("the CLI defaults to paper and only live trading and deployment accept --broadcast", () => {
  assert.deepEqual(parseArgs([]), { mode: "paper", once: false });
  assert.deepEqual(parseArgs(["simulate", "--once"]), { mode: "simulate", once: true });
  for (const mode of ["paper", "simulate", "demo"]) {
    assert.throws(() => parseArgs([mode, "--broadcast"]), /broadcast/);
  }
  for (const mode of ["live", "deploy"]) {
    assert.throws(() => parseArgs([mode, "--once"]), /requires --broadcast/);
    assert.deepEqual(parseArgs([mode, "--once", "--broadcast"]), { mode, once: true });
  }
  assert.throws(() => parseArgs(["live", "--broadcast", "--unknown"]), /Unknown flag/);
  assert.throws(() => parseArgs(["invalid"]), /Unknown mode/);
});

test("configuration checks live dependencies, numeric bounds, supported tokens and fees", () => {
  const rpc = { RPC_URL: "http://127.0.0.1:8545" };
  assert.equal(readConfig("demo", {}).rpc, undefined);
  assert.throws(() => readConfig("paper", {}), /RPC_URL/);
  for (const mode of ["simulate", "live"] as const) {
    assert.throws(() => readConfig(mode, rpc), /EXECUTOR_ADDRESS/);
  }
  const config = readConfig("paper", {
    ...rpc, TOKENS: "usdc, DAI, USDC", V3_FEES: "500,3000,500", TRADE_WETH: "0.000000000000000001",
  });
  assert.equal(config.amountIn, 1n);
  assert.deepEqual(config.tokens, ["USDC", "DAI"]);
  assert.deepEqual(config.v3Fees, [500, 3000]);
  for (const [field, value] of [
    ["POLL_MS", "499"], ["GAS_LIMIT", "3000001"], ["SLIPPAGE_BPS", "1001"], ["DEADLINE_SECONDS", "0"],
    ["TRADE_WETH", "-1"], ["TRADE_WETH", "0"], ["TRADE_WETH", "1e-2"], ["GAS_LIMIT", "25000.5"],
    ["V3_FEES", "1000"], ["TOKENS", "USDC,ETH"],
  ]) {
    assert.throws(() => readConfig("paper", { ...rpc, [field]: value }), field);
  }
});

test("EIP-1559 terms reserve room for a base fee increase and obey the configured ceiling", () => {
  const config = { ...readConfig("demo", {}), feeCeiling: 100n, priorityFee: 5n };
  const atFee = (baseFeePerGas: bigint | null) => feeTerms({ baseFeePerGas } as Block, config);
  assert.deepEqual(atFee(20n), { maxFeePerGas: 45n, maxPriorityFeePerGas: 5n });
  assert.deepEqual(atFee(60n), { maxFeePerGas: 100n, maxPriorityFeePerGas: 5n });
  assert.deepEqual(atFee(95n), { maxFeePerGas: 100n, maxPriorityFeePerGas: 5n });
  assert.equal(atFee(96n), undefined);
  assert.throws(() => atFee(null), /base fee/);
});

const route: Opportunity = {
  blockNumber: 50, token: "DAI", tokenAddress: MAINNET.DAI,
  buy: { venue: 3, fee: 0 }, sell: { venue: 2, fee: 500 },
  amountIn: 1000n, minIntermediate: 2200n, quotedFinal: 1110n, minFinal: 1100n,
  gasCost: 25n, netProfit: 75n,
};

test("paper state persists net gains and gas across restarts without repeating a fill", async (t) => {
  const path = join(await stateDirectory(t), "paper.json");
  const initial = openPaperBook(path, 1025n);
  const { book, filled } = settlePaper(initial, 50, route);
  assert.equal(filled, true);
  assert.deepEqual(book, { startWei: "1025", balanceWei: "1100", gasBudgetWei: "25", fills: 1, lastBlock: 50 });
  writeJson(path, book);

  const reopened = openPaperBook(path, 2000n);
  assert.deepEqual(reopened, book);
  assert.deepEqual(settlePaper(reopened, 50, route), { book, filled: false });
  const next = settlePaper(reopened, 51, route);
  assert.equal(next.filled, false);
  assert.deepEqual(next.book, { ...book, lastBlock: 51 });
  assert.equal(settlePaper({ ...initial, balanceWei: "1024" }, 50, route).filled, false);
});

test("a state lock rejects competing users and releases after successful and failed operations", async (t) => {
  const dir = await stateDirectory(t);
  await withStateLock(dir, "paper", async () => {
    await assert.rejects(async () => withStateLock(dir, "paper", async () => {}), /State is locked/);
    assert.equal(await withStateLock(dir, "another-wallet", async () => 1), 1);
  });
  await assert.rejects(
    withStateLock(dir, "paper", async () => { throw new Error("simulated failure"); }),
    /simulated failure/,
  );
  assert.equal(await withStateLock(dir, "paper", async () => 2), 2);
});
