import { MAINNET, type QuoteSource } from "./market/index.js";

// Four independent synthetic prices in whole stablecoins per WETH.
const prices = [3000n, 3100n, 3020n, 2995n];
const wei = 10n ** 18n;

export const demoQuote: QuoteSource = async (leg, tokenIn, tokenOut, amountIn) => {
  const buying = tokenIn.toLowerCase() === MAINNET.WETH.toLowerCase();
  const stable = buying ? tokenOut : tokenIn;
  const scale = stable.toLowerCase() === MAINNET.USDC.toLowerCase() ? 10n ** 6n : wei;
  const price = prices[leg.venue] * scale;
  const fee = leg.venue === 2 ? BigInt(leg.fee) : 3000n;
  const gross = buying ? amountIn * price / wei : amountIn * wei / price;
  return gross * (1_000_000n - fee) / 1_000_000n;
};
