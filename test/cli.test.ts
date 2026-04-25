import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, cp, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Contract, Wallet, formatEther, getCreateAddress, parseEther, parseUnits, toQuantity } from "ethers";
import { MAINNET } from "../src/market/index.js";
import { startAnvil } from "./integration/anvil.js";
import { compileFixtures } from "./integration/compile.js";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

test("CLI deploys, paper trades, simulates and settles the same route on a local chain", async (t) => {
  const { provider, close } = await startAnvil(undefined, 1);
  t.after(close);
  const dir = await mkdtemp(join(tmpdir(), "arbitrage-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Exercise the real npm commands in a project with no user .env, private keys or state.
  await copyFile(join(root, "package.json"), join(dir, "package.json"));
  await cp(join(root, "src"), join(dir, "src"), { recursive: true });
  for (const name of ["node_modules", "contracts", "scripts"]) {
    await symlink(join(root, name), join(dir, name), "dir");
  }
  const trader = Wallet.createRandom();
  const capital = parseEther("2");
  const rpc = provider._getConnection().url;
  assert.equal(new URL(rpc).hostname, "127.0.0.1");
  const env = {
    PATH: process.env.PATH,
    RPC_URL: rpc,
    TOKENS: "USDC",
    V3_FEES: "500",
    TRADE_WETH: "1",
    PAPER_START_WETH: "2",
    STATE_DIR: join(dir, "state"),
  };
  async function npm(args: string[], extra: Record<string, string> = {}) {
    const result = await run("npm", ["run", "--silent", ...args], {
      cwd: dir, env: { ...env, ...extra }, timeout: 45_000,
    });
    return result.stdout.trim();
  }
  async function bot(args: string[], extra: Record<string, string> = {}) {
    const output = await npm(["bot", "--", ...args], extra);
    return output.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  }

  await npm(["compile"]);
  const { token, router } = compileFixtures();
  const seed = await provider.getSigner(0);
  const weth = new Contract(MAINNET.WETH, token.abi, seed);
  const usdc = new Contract(MAINNET.USDC, token.abi, seed);
  for (const address of [MAINNET.WETH, MAINNET.USDC]) {
    await provider.send("anvil_setCode", [address, "0x" + token.evm.deployedBytecode.object]);
  }

  // Uni V2 buys 2,100 USDC per WETH. Uni V3 sells 2,000 USDC for 1.1 WETH.
  // The other books clear at 2,000 USDC per WETH in both directions.
  const one = parseEther("1");
  const high = parseUnits("2100", 6);
  const normal = parseUnits("2000", 6);
  const v3Weth = parseEther("1.1");
  for (const address of [
    MAINNET.UNISWAP_V2, MAINNET.SUSHISWAP_V2, MAINNET.UNISWAP_V3,
    MAINNET.SHIBASWAP_V1, MAINNET.QUOTER_V2,
  ]) {
    await provider.send("anvil_setCode", [address, "0x" + router.evm.deployedBytecode.object]);
    const venue = new Contract(address, router.abi, seed);
    const isV3 = address === MAINNET.UNISWAP_V3 || address === MAINNET.QUOTER_V2;
    const usd = address === MAINNET.UNISWAP_V2 ? high : normal;
    const eth = isV3 ? v3Weth : one;
    await (await venue.setRate(MAINNET.WETH, usd, eth)).wait();
    await (await venue.setRate(MAINNET.USDC, eth, usd)).wait();
  }
  await (await usdc.mint(MAINNET.UNISWAP_V2, high * 10n)).wait();
  await (await weth.mint(MAINNET.UNISWAP_V3, one * 10n)).wait();
  await provider.send("anvil_setBalance", [trader.address, toQuantity(parseEther("5"))]);
  const signing = { PRIVATE_KEY: trader.privateKey };
  const deployment = await bot(["deploy", "--broadcast"], signing);
  const address = getCreateAddress({ from: trader.address, nonce: 0 });
  const created = deployment.find(e => e.event === "deployed");
  assert.equal(created?.address, address);
  assert.notEqual(await provider.getCode(address), "0x");
  await (await weth.mint(address, capital)).wait();

  const fundedBlock = await provider.getBlockNumber();
  const executor = { EXECUTOR_ADDRESS: address };
  const paper = await bot(["paper", "--once"]);
  const fill = paper.find(e => e.event === "paper-fill");
  assert.ok(fill, JSON.stringify(paper));
  assert.equal(fill.buy, "Uniswap V2");
  assert.equal(fill.sell, "Uniswap V3");
  const replay = await bot(["paper", "--once"]);
  const balance = replay.find(e => e.event === "paper-balance");
  assert.ok(balance, JSON.stringify(replay));
  assert.equal(balance.fills, 1);
  assert.equal(balance.balanceWethEquivalent, fill.balanceWethEquivalent);
  const simulated = await bot(["simulate", "--once"], executor);
  assert.ok(simulated.some(e => e.event === "simulated"), JSON.stringify(simulated));
  assert.equal(await provider.getBlockNumber(), fundedBlock);
  assert.equal(await weth.balanceOf(address), capital);

  const live = await bot(["live", "--broadcast", "--once"], { ...executor, ...signing });
  const settled = live.find(e => e.event === "settled" && e.status === "success");
  assert.ok(settled, JSON.stringify(live));
  const expectedProfit = high * v3Weth / normal - one;
  assert.equal(await weth.balanceOf(address), capital + expectedProfit);
  assert.equal(settled.grossWeth, formatEther(expectedProfit));
  assert.equal(settled.netEthEquivalent, formatEther(expectedProfit - BigInt(settled.gasWei)));
  assert.equal(await usdc.balanceOf(address), 0n);
  const journal = JSON.parse(await readFile(join(env.STATE_DIR, `wallet-${trader.address}.json`), "utf8"));
  assert.equal(journal.deployment.hash, created.hash);
  assert.equal(journal.lastReceipt.kind, "trade");
  assert.equal(journal.lastReceipt.hash, settled.hash);
  assert.equal(journal.lastReceipt.netWei, String(expectedProfit - BigInt(settled.gasWei)));
  assert.equal(journal.pending, undefined);
  const repeated = await bot(["deploy", "--broadcast"], signing);
  const reused = repeated.find(e => e.event === "deployed" && e.reused);
  assert.equal(reused?.address, address);
  assert.equal(reused?.hash, created.hash);
  assert.equal(await provider.getTransactionCount(trader.address), 2);
});
