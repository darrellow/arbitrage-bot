import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { Contract, parseEther } from 'ethers';
import { MAINNET, VENUE_NAMES, createQuoteSource } from '../../src/market/index.js';
import type { VenueId } from '../../src/market/index.js';
import { startAnvil } from './anvil.js';

// The only signer lives on Anvil. The upstream endpoint supplies fork state.
export async function exerciseMainnetVenues(t: TestContext, url: string) {
  const block = process.env.MAINNET_FORK_BLOCK ? Number(process.env.MAINNET_FORK_BLOCK) : undefined;
  if (block !== undefined) assert.ok(Number.isSafeInteger(block) && block > 0, 'Invalid MAINNET_FORK_BLOCK');
  const { provider, close } = await startAnvil({ url, block });
  t.after(close);
  t.diagnostic(`Mainnet fork block ${await provider.getBlockNumber()}`);
  const signer = await provider.getSigner(0);
  const recipient = await signer.getAddress();
  const weth = new Contract(MAINNET.WETH, [
    'function deposit() payable',
    'function approve(address spender, uint256 value) returns (bool)',
  ], signer);
  const usdc = new Contract(MAINNET.USDC, ['function balanceOf(address) view returns (uint256)'], signer);
  const quote = createQuoteSource(provider);
  const amount = parseEther('0.001');
  await (await weth.deposit({ value: amount * 4n })).wait();
  const routers = [MAINNET.UNISWAP_V2, MAINNET.SUSHISWAP_V2, MAINNET.UNISWAP_V3, MAINNET.SHIBASWAP_V1] as const;
  for (const venue of [0, 1, 2, 3] as const satisfies readonly VenueId[]) {
    await t.test(VENUE_NAMES[venue], async () => {
      await (await weth.approve(routers[venue], amount)).wait();
      const head = await provider.getBlock('latest');
      assert.ok(head);
      const fee = venue === 2 ? 500 : 0;
      const expected = await quote({ venue, fee }, MAINNET.WETH, MAINNET.USDC, amount, head.number);
      assert.ok(expected > 0n);
      const before = await usdc.balanceOf(recipient);
      const deadline = head.timestamp + 3600;
      if (venue === 2) {
        const router = new Contract(routers[venue], [
          'function exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160)) payable returns (uint256)',
        ], signer);
        await (await router.exactInputSingle([MAINNET.WETH, MAINNET.USDC, fee, recipient, deadline, amount, expected, 0])).wait();
      } else {
        const router = new Contract(routers[venue], [
          'function swapExactTokensForTokens(uint256,uint256,address[],address,uint256) returns (uint256[])',
        ], signer);
        await (await router.swapExactTokensForTokens(amount, expected, [MAINNET.WETH, MAINNET.USDC], recipient, deadline)).wait();
      }
      assert.equal(await usdc.balanceOf(recipient), before + expected);
    });
  }
}
