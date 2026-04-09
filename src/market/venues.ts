import { Contract, type Provider } from "ethers";

export const MAINNET = {
  WETH: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  DAI: "0x6B175474E89094C44Da98b954EedeAC495271d0F",
  UNISWAP_V2: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
  SUSHISWAP_V2: "0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F",
  UNISWAP_V3: "0xE592427A0AEce92De3Edee1F18E0157C05861564",
  QUOTER_V2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  SHIBASWAP_V1: "0x03f7724180AA6b939894B5Ca4314783B0b36b329",
} as const;

export const VENUE_NAMES = ["Uniswap V2", "SushiSwap V2", "Uniswap V3", "ShibaSwap V1"] as const;
export const V3_FEE_TIERS = [100, 500, 3000, 10000] as const;
export type VenueId = 0 | 1 | 2 | 3;
export type Intermediate = "USDC" | "DAI";

export interface Leg {
  venue: VenueId;
  fee: number;
}

export type QuoteSource = (
  leg: Leg,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
  blockNumber: number,
) => Promise<bigint>;

const v2Abi = [
  "function getAmountsOut(uint256 amountIn,address[] path) view returns (uint256[] amounts)",
];
const v3QuoterAbi = [
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
];

export function createQuoteSource(provider: Provider): QuoteSource {
  const routers = {
    0: new Contract(MAINNET.UNISWAP_V2, v2Abi, provider),
    1: new Contract(MAINNET.SUSHISWAP_V2, v2Abi, provider),
    3: new Contract(MAINNET.SHIBASWAP_V1, v2Abi, provider),
  };
  const quoter = new Contract(MAINNET.QUOTER_V2, v3QuoterAbi, provider);
  return async (leg, tokenIn, tokenOut, amountIn, blockNumber) => {
    const overrides = { blockTag: blockNumber };
    if (leg.venue === 2) {
      const [amountOut] = await quoter.getFunction("quoteExactInputSingle").staticCall(
        [tokenIn, tokenOut, amountIn, leg.fee, 0],
        overrides,
      );
      return amountOut;
    }
    const amounts = await routers[leg.venue].getFunction("getAmountsOut").staticCall(
      amountIn,
      [tokenIn, tokenOut],
      overrides,
    );
    return amounts[1];
  };
}
