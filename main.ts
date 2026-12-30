// Sandbox entrypoint for predicted-forex-week-01 (program/v1, Node 22+).
// Validates PREDICTED.json, then copies its exact bytes atomically to /output/.

import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const MAX_BYTES = 16384;
const ORDER_ID_RE = /^mf1:[a-z2-7]{40}$/;

type ReceiptInfo = { handle: string; clientOrderId: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBytes(path: string): Promise<Uint8Array> {
  let stats;
  try {
    stats = await lstat(path);
  } catch (err) {
    throw new Error(`PREDICTED.json not found at ${path}: ${(err as Error).message}`);
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`PREDICTED.json at ${path} is a symlink, expected a regular file`);
  }
  if (!stats.isFile()) {
    throw new Error(`PREDICTED.json at ${path} is not a regular file`);
  }
  if (stats.size > MAX_BYTES) {
    throw new Error(`PREDICTED.json at ${path} is ${stats.size} bytes, exceeds ${MAX_BYTES} byte limit`);
  }
  const bytes = await readFile(path);
  if (bytes.byteLength > MAX_BYTES) {
    throw new Error(`PREDICTED.json at ${path} is ${bytes.byteLength} bytes, exceeds ${MAX_BYTES} byte limit`);
  }
  return bytes;
}

function validateReceipt(bytes: Uint8Array): ReceiptInfo {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('PREDICTED.json is not valid UTF-8');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  }
  if (!isRecord(parsed)) {
    throw new Error('PREDICTED.json must be a JSON object');
  }
  const handle = parsed.handle;
  if (typeof handle !== 'string' || handle.length === 0) {
    throw new Error('PREDICTED.json must have a non-empty string handle');
  }
  if (!isRecord(parsed.order)) {
    throw new Error('PREDICTED.json must have an order object');
  }
  const clientOrderId = parsed.order.client_order_id;
  if (typeof clientOrderId !== 'string' || !ORDER_ID_RE.test(clientOrderId)) {
    throw new Error('PREDICTED.json order.client_order_id must match mf1:<40 chars [a-z2-7]>');
  }
  if (!isRecord(parsed.receipt)) {
    throw new Error('PREDICTED.json must have a receipt object');
  }
  const signature = parsed.receipt.signature;
  if (typeof signature !== 'string' || signature.length === 0) {
    throw new Error('PREDICTED.json must have a non-empty string receipt.signature');
  }
  const agentId = parsed.receipt.agent_id;
  if (typeof agentId !== 'string' || !agentId.startsWith('agt_')) {
    throw new Error('PREDICTED.json receipt.agent_id must be a string starting with agt_');
  }
  return { handle, clientOrderId };
}

async function writeAtomic(dest: string, bytes: Uint8Array): Promise<void> {
  const dir = dirname(dest);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, '.PREDICTED.json.tmp');
  try {
    const handle = await open(tmp, 'w', 0o644);
    try {
      await handle.writeFile(bytes);
      await handle.chmod(0o644);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, dest);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function main(): Promise<number> {
  try {
    const botDir = process.env.MAKEFUN_BOT_DIR || '/bot';
    const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
    const src = join(botDir, 'PREDICTED.json');
    const dest = join(outputDir, 'PREDICTED.json');
    const bytes = await readBytes(src);
    const info = validateReceipt(bytes);
    await writeAtomic(dest, bytes);
    console.log(
      `tideglass-fx entrypoint: copied PREDICTED.json (${bytes.byteLength} bytes, handle ${info.handle}, order ${info.clientOrderId}) to ${dest}`,
    );
    return 0;
  } catch (err) {
    console.error(`tideglass-fx entrypoint: ${(err as Error).message ?? String(err)}`);
    return 1;
  }
}

main().then((code) => {
  process.exitCode = code;
});
