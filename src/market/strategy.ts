import {
  MAINNET,
  V3_FEE_TIERS,
  type Intermediate,
  type Leg,
  type QuoteSource,
} from "./venues.js";

export interface ScanOptions {
  blockNumber: number;
  amountIn: bigint;
  tokens: readonly Intermediate[];
  v3Fees: readonly number[];
  slippageBps: number;
  /** Gas units times the transaction fee cap, in wei. WETH redeems 1:1 for ETH. */
  gasCost: bigint;
  minNetProfit: bigint;
}

export interface Opportunity {
  blockNumber: number;
  token: Intermediate;
  tokenAddress: string;
  buy: Leg;
  sell: Leg;
  amountIn: bigint;
  minIntermediate: bigint;
  /** Sell quote for the minimum intermediate amount in its native base units. */
  quotedFinal: bigint;
  /** Minimum WETH returned after the sell leg's slippage margin. */
  minFinal: bigint;
  gasCost: bigint;
  netProfit: bigint;
}

export interface ScanResult {
  opportunities: Opportunity[];
  /** Fully quoted round trips, including unprofitable ones. */
  routesQuoted: number;
  /** Failed quote requests. A failed buy can invalidate several round trips. */
  quoteFailures: number;
  routesSkipped: number;
}

function venuesForFees(fees: readonly number[]): Leg[] {
  const supported: readonly number[] = V3_FEE_TIERS;
  if (fees.some((fee) => !supported.includes(fee))) {
    throw new Error("Unsupported Uniswap V3 fee tier");
  }
  return [
    { venue: 0, fee: 0 },
    { venue: 1, fee: 0 },
    ...Array.from(new Set(fees), (fee): Leg => ({ venue: 2, fee })),
    { venue: 3, fee: 0 },
  ];
}

export async function scanMarket(source: QuoteSource, options: ScanOptions): Promise<ScanResult> {
  const { amountIn, blockNumber, slippageBps, gasCost, minNetProfit } = options;
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || amountIn <= 0n) {
    throw new Error("Provide a valid block number and positive WETH amount");
  }
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error("Slippage must be an integer from 0 to 9999 basis points");
  }
  if (gasCost < 0n || minNetProfit < 0n) {
    throw new Error("Gas cost and minimum profit must be nonnegative");
  }
  const legs = venuesForFees(options.v3Fees);
  const keepBps = BigInt(10_000 - slippageBps);
  const result: ScanResult = { opportunities: [], routesQuoted: 0, quoteFailures: 0, routesSkipped: 0 };
  const quote = async (leg: Leg, tokenIn: string, tokenOut: string, amount: bigint) => {
    try {
      const received = await source(leg, tokenIn, tokenOut, amount, blockNumber);
      if (received > 0n) return received;
    } catch {
      // Reverting or unavailable pools only invalidate routes that use them.
    }
    result.quoteFailures++;
    return 0n;
  };

  for (const token of new Set(options.tokens)) {
    const tokenAddress = MAINNET[token];
    await Promise.all(legs.map(async (buy) => {
      const sellers = legs.filter((sell) => sell.venue !== buy.venue);
      const intermediate = await quote(buy, MAINNET.WETH, tokenAddress, amountIn);
      const minIntermediate = intermediate * keepBps / 10_000n;
      if (minIntermediate === 0n) {
        result.routesSkipped += sellers.length;
        return;
      }
      await Promise.all(sellers.map(async (sell) => {
        const quotedFinal = await quote(sell, tokenAddress, MAINNET.WETH, minIntermediate);
        if (quotedFinal === 0n) {
          result.routesSkipped++;
          return;
        }
        result.routesQuoted++;
        const minFinal = quotedFinal * keepBps / 10_000n;
        const netProfit = minFinal - amountIn - gasCost;
        if (netProfit > 0n && netProfit >= minNetProfit) {
          result.opportunities.push({
            blockNumber, token, tokenAddress, buy, sell,
            amountIn, minIntermediate, quotedFinal, minFinal, gasCost, netProfit,
          });
        }
      }));
    }));
  }
  result.opportunities.sort((a, b) => {
    if (a.netProfit !== b.netProfit) return a.netProfit > b.netProfit ? -1 : 1;
    return a.token.localeCompare(b.token) || a.buy.venue - b.buy.venue || a.buy.fee - b.buy.fee
      || a.sell.venue - b.sell.venue || a.sell.fee - b.sell.fee;
  });
  return result;
}
