import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { InterfaceAbi } from 'ethers';
import solc from 'solc';

interface Artifact {
  abi: InterfaceAbi;
  evm: { bytecode: { object: string }; deployedBytecode: { object: string } };
}

export function compileFixtures() {
  const sources = Object.fromEntries([
    ['contracts/ArbitrageExecutor.sol', '../../contracts/ArbitrageExecutor.sol'],
    ['test/integration/contracts/VenueFixtures.sol', './contracts/VenueFixtures.sol'],
  ].map(([name, path]) => [name, { content: readFileSync(new URL(path!, import.meta.url), 'utf8') }]));
  const compiled = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity', sources,
    settings: {
      optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
    },
  })));
  const errors = compiled.errors?.filter((e: { severity: string }) => e.severity === 'error') ?? [];
  assert.deepEqual(errors, [], 'Solidity compilation failed: ' + JSON.stringify(errors));
  const artifacts: Record<string, Record<string, Artifact>> = compiled.contracts;
  return {
    token: artifacts['test/integration/contracts/VenueFixtures.sol']!.FixtureToken!,
    router: artifacts['test/integration/contracts/VenueFixtures.sol']!.FixtureVenue!,
    executor: artifacts['contracts/ArbitrageExecutor.sol']!.ArbitrageExecutor!,
  };
}
