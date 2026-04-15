import assert from "node:assert/strict";
import test from "node:test";
import { AbiCoder, BrowserProvider, getAddress, id } from "ethers";
import {
  createQuoteSource,
  MAINNET,
  scanMarket,
  type QuoteSource,
  type ScanOptions,
} from "../src/market/index.js";

const options: ScanOptions = {
  blockNumber: 24_000_000,
  amountIn: 10_000n,
  tokens: ["USDC"],
  v3Fees: [500],
  slippageBps: 100,
  gasCost: 25n,
  minNetProfit: 10n,
};

test("both legs use the same height and independently apply slippage in token base units", async () => {
  const calls: { amount: bigint; block: number }[] = [];
  const quote: QuoteSource = async (leg, tokenIn, tokenOut, amount, block) => {
    calls.push({ amount, block });
    if (leg.venue === 0 && tokenIn === MAINNET.WETH && tokenOut === MAINNET.USDC) {
      return 21_003n;
    }
    if (leg.venue === 2 && leg.fee === 500 && tokenIn === MAINNET.USDC && tokenOut === MAINNET.WETH) {
      return amount / 2n;
    }
    throw new Error("Missing pool");
  };
  const { opportunities, routesQuoted, routesSkipped, quoteFailures } = await scanMarket(quote, options);
  assert.equal(quoteFailures, 5);
  assert.equal(routesQuoted, 1);
  assert.equal(routesSkipped, 11);
  assert.equal(opportunities.length, 1);
  assert.deepEqual(opportunities[0], {
    blockNumber: options.blockNumber, token: "USDC", tokenAddress: MAINNET.USDC,
    buy: { venue: 0, fee: 0 }, sell: { venue: 2, fee: 500 },
    amountIn: 10_000n, minIntermediate: 20_792n, quotedFinal: 10_396n,
    minFinal: 10_292n, gasCost: 25n, netProfit: 267n,
  });
  assert.ok(calls.every((call) => call.block === options.blockNumber));
  assert.equal(calls.filter((call) => call.amount === 20_792n).length, 3);
  const withHighThreshold = await scanMarket(quote, { ...options, minNetProfit: 268n });
  assert.equal(withHighThreshold.opportunities.length, 0);
});

test("enumerates ordered cross-venue routes for each token, including each configured V3 tier", async () => {
  const quote: QuoteSource = async (leg, tokenIn, _tokenOut, amount) => {
    if (tokenIn === MAINNET.WETH) return amount * BigInt(leg.venue + 2);
    return amount * 2n;
  };
  const { opportunities, routesQuoted, quoteFailures } = await scanMarket(quote, {
    ...options, v3Fees: [500, 3000, 500], tokens: ["USDC", "DAI", "USDC"],
  });
  assert.equal(routesQuoted, 36);
  assert.equal(opportunities.length, 36);
  assert.equal(quoteFailures, 0);
  assert.ok(opportunities.every(({ buy, sell }) => buy.venue !== sell.venue));
  assert.ok(opportunities.some(({ buy, sell }) => buy.venue === 3 && sell.venue === 0));
  assert.ok(opportunities.some(({ buy, sell }) => buy.venue === 0 && sell.venue === 3));
  assert.deepEqual(opportunities.map((o) => o.netProfit),
    opportunities.map((o) => o.netProfit).sort((a, b) => a > b ? -1 : a < b ? 1 : 0));
});

test("rejects break-even and reports a complete quote outage separately", async () => {
  const flat = await scanMarket(async (_leg, _in, _out, amount) => amount, {
    ...options, gasCost: 0n, minNetProfit: 0n, slippageBps: 0,
  });
  assert.equal(flat.routesQuoted, 12);
  assert.equal(flat.opportunities.length, 0);
  const unavailable = await scanMarket(async () => { throw new Error("RPC offline"); }, options);
  assert.deepEqual(unavailable, { opportunities: [], routesQuoted: 0, quoteFailures: 4, routesSkipped: 12 });
});

test("on-chain adapters send block-tagged eth_call requests to each mainnet quote contract", async () => {
  const coder = AbiCoder.defaultAbiCoder();
  for (const address of Object.values(MAINNET)) assert.equal(getAddress(address), address);
  const targets: string[] = [];
  const provider = new BrowserProvider({
    async request({ method, params }) {
      if (method === "eth_chainId") return "0x1";
      assert.equal(method, "eth_call");
      const [tx, block] = params as [{ to: string; data: string }, string];
      assert.equal(block, "0x16e3600");
      targets.push(getAddress(tx.to));
      const args = "0x" + tx.data.slice(10);
      if (getAddress(tx.to) === MAINNET.QUOTER_V2) {
        assert.equal(tx.data.slice(0, 10), id("quoteExactInputSingle((address,address,uint256,uint24,uint160))").slice(0, 10));
        const [tuple] = coder.decode(["tuple(address,address,uint256,uint24,uint160)"], args);
        assert.deepEqual(Array.from(tuple), [MAINNET.WETH, MAINNET.USDC, 1000n, 500n, 0n]);
        return coder.encode(["uint256", "uint160", "uint32", "uint256"], [1700n, 123n, 8n, 200_000n]);
      }
      assert.equal(tx.data.slice(0, 10), "0xd06ca61f");
      const [amount, path] = coder.decode(["uint256", "address[]"], args);
      assert.equal(amount, 1000n);
      assert.deepEqual(Array.from(path), [MAINNET.WETH, MAINNET.USDC]);
      return coder.encode(["uint256[]"], [[1000n, 1700n]]);
    },
  });
  try {
    const quote = createQuoteSource(provider);
    for (const venue of [0, 1, 2, 3] as const) {
      const out = await quote({ venue, fee: venue === 2 ? 500 : 0 }, MAINNET.WETH, MAINNET.USDC, 1000n, options.blockNumber);
      assert.equal(out, 1700n);
    }
    assert.deepEqual(targets, [MAINNET.UNISWAP_V2, MAINNET.SUSHISWAP_V2, MAINNET.QUOTER_V2, MAINNET.SHIBASWAP_V1]);
  } finally {
    provider.destroy();
  }
});
