import assert from 'node:assert/strict';
import test from 'node:test';
import { Contract, ContractFactory, isError, parseEther, parseUnits } from 'ethers';
import type { ContractTransactionResponse } from 'ethers';
import { compileFixtures } from './integration/compile.js';
import { MAINNET } from '../src/market/index.js';
import { startAnvil } from './integration/anvil.js';

async function mined(tx: Promise<ContractTransactionResponse>) {
  const receipt = await (await tx).wait();
  assert.ok(receipt);
  return receipt;
}

// A supplied gas limit bypasses gas estimation so the failure is actually mined.
async function reverts(tx: Promise<ContractTransactionResponse>) {
  await assert.rejects(() => mined(tx), (error) =>
    isError(error, 'CALL_EXCEPTION') && error.receipt?.status === 0);
}

const amount = parseEther('1');
const intermediate = parseUnits('2000', 6);
const profit = parseEther('0.05');
const heldUsdc = parseUnits('17', 6);
const gas = { gasLimit: 700_000n };
const fee = (venue: number) => venue === 2 ? 500 : 0;

// Each router is installed at the address the production executor will call.
// Transactions run the unmodified executor bytecode and settle real ERC-20 balances.
test('funded executor on an isolated EVM', async (t) => {
  const artifacts = compileFixtures();
  const { provider, close } = await startAnvil();
  t.after(close);
  const owner = await provider.getSigner(0);
  const stranger = await provider.getSigner(1);
  const weth = new Contract(MAINNET.WETH, artifacts.token.abi, owner);
  const usdc = new Contract(MAINNET.USDC, artifacts.token.abi, owner);
  for (const token of [weth, usdc]) {
    await provider.send('anvil_setCode', [await token.getAddress(), '0x' + artifacts.token.evm.deployedBytecode.object]);
  }
  const deployed = await new ContractFactory(artifacts.executor.abi, artifacts.executor.evm.bytecode.object, owner).deploy();
  await deployed.waitForDeployment();
  const address = await deployed.getAddress();
  const executor = new Contract(address, artifacts.executor.abi, owner);
  const venues = [MAINNET.UNISWAP_V2, MAINNET.SUSHISWAP_V2, MAINNET.UNISWAP_V3, MAINNET.SHIBASWAP_V1];
  for (const venue of venues) {
    await provider.send('anvil_setCode', [venue, '0x' + artifacts.router.evm.deployedBytecode.object]);
    const router = new Contract(venue, artifacts.router.abi, owner);
    await mined(router.setRate(MAINNET.WETH, intermediate, amount));
    await mined(router.setRate(MAINNET.USDC, amount + profit, intermediate));
    await mined(weth.mint(venue, amount * 10n));
    await mined(usdc.mint(venue, intermediate * 10n));
  }
  await mined(weth.mint(address, amount));
  await mined(usdc.mint(address, heldUsdc));
  const block = await provider.getBlock('latest');
  assert.ok(block);
  const deadline = block.timestamp + 3600;
  const route = (buy: number, sell: number, minOut = intermediate, minProfit = profit, expiry = deadline) =>
    [MAINNET.USDC, buy, fee(buy), sell, fee(sell), amount, minOut, minProfit, expiry];

  for (const [buy, sell] of [[0, 1], [1, 2], [2, 3], [3, 0]] as const) {
    await t.test(`venue ${buy} to ${sell} clears approvals and retains exactly the quoted profit`, async () => {
      const before = await weth.balanceOf(address);
      const receipt = await mined(executor.execute(...route(buy, sell)));
      assert.equal(await weth.balanceOf(address), before + profit);
      assert.equal(await usdc.balanceOf(address), heldUsdc);
      assert.equal(await weth.allowance(address, venues[buy]), 0n);
      assert.equal(await usdc.allowance(address, venues[sell]), 0n);
      const trade = receipt.logs.map((log) => executor.interface.parseLog(log)).find((log) => log?.name === 'Executed');
      assert.ok(trade);
      assert.equal(trade.args.profit, profit);
      assert.equal(trade.args.intermediate, intermediate);
    });
  }

  await t.test('both leg limits revert all transfers, approvals and venue balance changes', async () => {
    const balances = async () => Promise.all([address, venues[0], venues[1]].flatMap((wallet) => [
      weth.balanceOf(wallet), usdc.balanceOf(wallet),
    ]));
    const before = await balances();
    await reverts(executor.execute(...route(0, 1, intermediate + 1n), gas));
    await reverts(executor.execute(...route(0, 1, intermediate, profit + 1n), gas));
    assert.deepEqual(await balances(), before);
    assert.equal(await weth.allowance(address, venues[0]), 0n);
    assert.equal(await usdc.allowance(address, venues[1]), 0n);
  });

  await t.test('owner, route and expiry checks protect executor inventory', async () => {
    const outsider = new Contract(address, artifacts.executor.abi, stranger);
    const before = await weth.balanceOf(address);
    await reverts(outsider.execute(...route(0, 1), gas));
    await reverts(outsider.withdraw(MAINNET.WETH, amount, gas));
    await reverts(executor.execute(...route(1, 1), gas));
    await reverts(executor.execute(...route(0, 1, intermediate, profit, block.timestamp - 1), gas));
    assert.equal(await weth.balanceOf(address), before);
    const ownerAddress = await owner.getAddress();
    const previousOwnerBalance = await weth.balanceOf(ownerAddress);
    await mined(executor.withdraw(MAINNET.WETH, amount));
    assert.equal(await weth.balanceOf(ownerAddress), previousOwnerBalance + amount);
    assert.equal(await weth.balanceOf(address), before - amount);
  });
});

test('mainnet fork quotes match real router settlement', { skip: !process.env.MAINNET_FORK_URL }, async (t) => {
  const { exerciseMainnetVenues } = await import('./integration/mainnet-fork.js');
  await exerciseMainnetVenues(t, process.env.MAINNET_FORK_URL!);
});
