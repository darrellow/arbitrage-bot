import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Opportunity } from "./market/index.js";

export function withStateLock<T>(dir: string, name: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name + ".lock");
  try {
    writeFileSync(path, String(process.pid) + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`State is locked at ${path}. Verify the recorded process has stopped before removing its lock.`);
    throw error;
  }
  return Promise.resolve().then(run).finally(() => unlinkSync(path));
}

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function writeJson(path: string, value: unknown) {
  const temp = path + "." + randomUUID();
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  const dir = openSync(dirname(path), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

export type PaperBook = {
  startWei: string;
  balanceWei: string;
  gasBudgetWei: string;
  fills: number;
  lastBlock: number;
};

export function openPaperBook(path: string, startingCapital: bigint): PaperBook {
  const saved = readJson<PaperBook>(path);
  if (!saved) {
    if (existsSync(path)) throw new Error("Invalid paper state");
    return { startWei: String(startingCapital), balanceWei: String(startingCapital), gasBudgetWei: "0", fills: 0, lastBlock: -1 };
  }
  if (![saved.startWei, saved.balanceWei, saved.gasBudgetWei].every(v => typeof v === "string" && /^\d+$/.test(v))
      || !Number.isSafeInteger(saved.fills) || saved.fills < 0 || !Number.isSafeInteger(saved.lastBlock)) throw new Error("Invalid paper state");
  return saved;
}

export function settlePaper(book: PaperBook, block: number, best?: Opportunity) {
  if (block <= book.lastBlock) return { book, filled: false };
  const balance = BigInt(book.balanceWei);
  const filled = Boolean(best && best.blockNumber === block && best.netProfit > 0n && balance >= best.amountIn + best.gasCost);
  const next = {
    ...book, lastBlock: block,
    balanceWei: String(balance + (filled ? best!.netProfit : 0n)),
    gasBudgetWei: String(BigInt(book.gasBudgetWei) + (filled ? best!.gasCost : 0n)),
    fills: book.fills + Number(filled),
  };
  return { book: next, filled };
}
