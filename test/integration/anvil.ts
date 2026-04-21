import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { JsonRpcProvider } from 'ethers';

// Start the native binary directly so shutdown targets the node process itself.
function anvilPath(): string {
  const require = createRequire(import.meta.url);
  const binary = process.platform === 'win32' ? 'anvil.exe' : 'anvil';
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  try {
    return require.resolve(`@foundry-rs/anvil-${process.platform}-${arch}/bin/${binary}`);
  } catch {
    // The npm package's postinstall fetches a local copy if optional deps are omitted.
    return require.resolve(`@foundry-rs/anvil/${binary}`);
  }
}

export async function startAnvil(fork?: { url: string; block?: number }, chainId = 31337) {
  const args = ['--host', '127.0.0.1', '--port', '0', '--chain-id', String(chainId), '--accounts', '2'];
  if (fork) args.push('--fork-url', fork.url);
  if (fork?.block !== undefined) args.push('--fork-block-number', String(fork.block));
  const child = spawn(anvilPath(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let diagnostics = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    // An upstream RPC error can contain a private provider URL.
    diagnostics = (diagnostics + (fork ? chunk.replaceAll(fork.url, '[RPC]') : chunk)).slice(-1600);
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  try {
    let startup = '';
    for await (const data of child.stdout.iterator({ destroyOnReturn: false })) {
      startup = (startup + data.toString('utf8')).slice(-4096);
      const address = /Listening on 127\.0\.0\.1:(\d+)/.exec(startup);
      if (!address) continue;
      clearTimeout(timer);
      child.stdout.resume();
      const provider = new JsonRpcProvider(`http://127.0.0.1:${address[1]}`, chainId, {
        staticNetwork: true, cacheTimeout: -1, pollingInterval: 30, batchMaxCount: 1,
      });
      return {
        provider,
        async close() {
          provider.destroy();
          child.kill('SIGKILL');
          await exit;
        },
      };
    }
    await exit;
    throw new Error(`Anvil exited during startup. ${diagnostics}`);
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
