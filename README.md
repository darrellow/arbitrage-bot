# Ethereum DEX arbitrage bot

The bot watches Ethereum mainnet for two-swap round trips from WETH through USDC or DAI and back to WETH. It quotes each direction across Uniswap V2, SushiSwap V2, Uniswap V3 and ShibaSwap V1. A funded Solidity executor submits both swaps in one transaction. Paper trading uses the same route selection and profit floor.

## Try it locally

Use Node.js 22.12 or later and npm. The demo uses four synthetic price books and requires no RPC account or wallet.

```sh
npm ci
npm run bot -- demo
npm run check
npm test
```

The test suite starts an isolated Anvil node, deploys the executor, runs the paper and simulation commands, and settles a signed trade using local funds. It also checks that a failed second swap rolls back the first swap and that only the owner can trade or withdraw.

## Paper trade on mainnet

```sh
cp .env.example .env
# Set RPC_URL in .env to an Ethereum mainnet HTTP(S) endpoint.
npm run bot -- paper --once
npm run bot -- paper
```

The bot reads a block, quotes direct pools at that height and skips the snapshot if the head changes during quoting. With both tokens and the default V3 fee tiers, it checks 36 ordered routes. A `scan` record reports complete routes, unavailable quotes and profitable candidates. Zero candidates is a valid result.

Paper mode starts with a virtual WETH-equivalent balance and books at most one fill per height. It reserves both trade capital and the gas budget, then credits the conservative net profit. The balance and cumulative gas budget survive restarts in `state/paper.json`. Set `STATE_DIR` to a new directory for a fresh run. The ledger models immediate inclusion and a fill at the calculated floor. It does not model competition, charge for failed bids, or reverse earlier entries after a later chain reorganization.

## How a route qualifies

1. Quote the configured WETH amount in the intermediate token's native units. Apply the first leg's slippage margin.
2. Quote that minimum intermediate amount back to WETH on another venue. Apply the second leg's slippage margin to get the final floor.
3. Subtract the starting WETH and the full gas budget. Rank routes meeting `MIN_NET_WETH` by their remaining profit.

The gas budget is `GAS_LIMIT × maxFeePerGas`. The EIP-1559 fee cap is the smaller of `2 × base fee + priority fee` and `MAX_FEE_GWEI`. The bot skips a block if the base fee plus the configured tip exceeds the ceiling. Accounting treats one WETH as one ETH for gas valuation.

| Setting | Default | Meaning |
| --- | --- | --- |
| `TRADE_WETH` | `0.1` | Fixed WETH input per round trip |
| `TOKENS` | `USDC,DAI` | Intermediate tokens |
| `V3_FEES` | `500,3000` | Uniswap V3 fee tiers in millionths |
| `SLIPPAGE_BPS` | `10` | Slippage allowance per leg in basis points |
| `MIN_NET_WETH` | `0.0002` | Minimum profit after both slippage margins and gas |
| `GAS_LIMIT` | `600000` | Trade gas limit and modeled gas budget in units |
| `MAX_FEE_GWEI` / `PRIORITY_FEE_GWEI` | `40` / `1` | Fee ceiling and tip in gwei |
| `DEADLINE_SECONDS` | `48` | Swap expiry measured from the quote block's timestamp |
| `PAPER_START_WETH` | `1` | Opening balance for a new paper ledger |
| `POLL_MS` | `4000` | Interval between head checks |

## Simulate and execute

1. Run `npm run compile` to generate the executor ABI and bytecode from the pinned Solidity compiler. Use a dedicated owner wallet with ETH for transaction fees. Supply its signing key in `PRIVATE_KEY` only for deployment and live trading.
2. Run `npm run bot -- deploy --broadcast`. This spends mainnet ETH. Copy the address from the `deployed` record to `EXECUTOR_ADDRESS` in your environment. Repeating the command with the same wallet and state directory verifies and returns the recorded deployment.
3. Transfer canonical Ethereum WETH to the executor address, enough to cover `TRADE_WETH`. The executor trades its own ERC-20 balance. Keep gas ETH in the owner wallet.
4. Run `npm run bot -- simulate --once` to scan one mainnet block. For a qualifying route the bot calls the funded executor as its owner via `eth_call` and estimates gas. Simulation requires no signing key. Omit `--once` to continue watching.
5. Run `npm run bot -- live --broadcast --once` to authorize up to one signed trade on the current scan. Omit `--once` for continuous trading. A head change, an unprofitable quote or a preflight revert skips the trade.

Live mode verifies the executor bytecode and owner, checks WETH inventory and wallet gas funds, and signs a chain-ID-1 transaction. The contract spends only the intermediate tokens received in that trade, checks the final WETH balance increase and reverts both swaps if the floor fails. The owner still pays gas for a mined revert. A successful `settled` record reports gross WETH profit and net ETH-equivalent profit using the actual receipt fee. Public RPC submission exposes the trade to competing searchers. Paper P&L can differ materially from live returns.

Profits accrue as WETH in the executor. To withdraw, call `withdraw(address token, uint256 amount)` on the executor from its owner wallet using the compiled ABI. The contract sends the amount in token base units to the owner. For example, with Foundry installed, `RPC_URL` and `EXECUTOR_ADDRESS` exported, this owner-signed command withdraws 0.1 WETH. [Foundry cast send](https://www.getfoundry.sh/reference/cast/send)

```sh
cast send --interactive --rpc-url "$RPC_URL" "$EXECUTOR_ADDRESS" \
  'withdraw(address,uint256)' 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2 100000000000000000
```

### State and interrupted submissions

Use one state directory for each owner wallet across restarts. The bot stores the signed transaction hash and nonce locally before submitting. If a submission times out, check the hash in the wallet journal and restart with the same directory. A mined receipt reconciles the journal. Receipts and settlement logs reflect one confirmation and can be affected by a later reorganization.

An unresolved transaction blocks further signing. Inspect its hash, receipt and wallet nonce through an independent RPC or explorer. A process killed between journaling and broadcast may have recorded a transaction the network never saw. Keep the original journal while investigating. For manual recovery, first stop the bot, resolve the exact nonce on-chain and verify the outcome, then archive the journal and restore the known deployment address before resuming. After an unclean shutdown, remove a stale `.lock` file only after checking that its recorded PID is no longer running. Keep runtime state, keys and RPC credentials out of Git.

## Test against forked mainnet state

Supply a fork-capable RPC endpoint to compare the quote from each adapter with USDC actually received from the corresponding deployed router. The transactions execute on a local Anvil fork. Set `MAINNET_FORK_BLOCK` to pin a historical block when the endpoint serves archive state.

```sh
MAINNET_FORK_URL="https://YOUR_ETHEREUM_RPC" npm test
```

## Ethereum deployments

The addresses are in [the market adapter](src/market/venues.ts) and [the executor](contracts/ArbitrageExecutor.sol). The three V2-style venues call `getAmountsOut` for quotes and `swapExactTokensForTokens` for execution. V3 pairs QuoterV2 with the original SwapRouter's deadline-bearing `exactInputSingle` interface.

| Venue | Swap router | Deployment reference |
| --- | --- | --- |
| Uniswap V2 | `0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D` | [Uniswap V2 deployments](https://developers.uniswap.org/docs/protocols/v2/deployments) |
| SushiSwap V2 | `0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F` | [SushiSwap deployment artifact](https://github.com/sushiswap/v2-core/blob/master/deployments/ethereum/UniswapV2Router02.json) |
| Uniswap V3 | `0xE592427A0AEce92De3Edee1F18E0157C05861564` | [Uniswap V3 Ethereum deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-ethereum-deployments) |
| ShibaSwap V1 | `0x03f7724180AA6b939894B5Ca4314783B0b36b329` | [ShibaSwap V1 Ethereum deployments](https://docs.shib.io/shibaswap/shibaswap-v1/deployed-address) |
