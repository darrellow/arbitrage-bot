import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import solc from "solc";

const source = "contracts/ArbitrageExecutor.sol";
const input = {
  language: "Solidity",
  sources: { [source]: { content: readFileSync(source, "utf8") } },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: "cancun",
    outputSelection: { "*": { ArbitrageExecutor: ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"] } },
  },
};
const output = JSON.parse(solc.compile(JSON.stringify(input)));
for (const issue of output.errors ?? []) console.error(issue.formattedMessage);
if (output.errors?.some(issue => issue.severity === "error")) process.exit(1);
const result = output.contracts[source].ArbitrageExecutor;
mkdirSync("artifacts", { recursive: true });
writeFileSync("artifacts/ArbitrageExecutor.json", JSON.stringify({
  abi: result.abi,
  bytecode: "0x" + result.evm.bytecode.object,
  runtime: "0x" + result.evm.deployedBytecode.object,
  immutables: Object.values(result.evm.deployedBytecode.immutableReferences).flat(),
}, null, 2) + "\n");
console.log("Compiled ArbitrageExecutor with solc " + solc.version());
