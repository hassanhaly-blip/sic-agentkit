import test from "node:test";
import assert from "node:assert/strict";
import {
  createSicActionProvider,
  envFlag,
  SicPostTaskSchema,
  SicQuoteSchema,
  SicSubmitResultSchema,
} from "../dist/index.js";
import { assertSupportedChain } from "sic-escrow-mcp";

const ESCROW = "0x6a156bb17046cb941b79ac7691b242163f98a472";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

test("envFlag only treats true/1/yes as enabled", () => {
  for (const value of ["true", "TRUE", "1", "yes", " Yes "]) {
    assert.equal(envFlag(value), true, `${value} should enable`);
  }
  for (const value of [undefined, "", "false", "0", "no", "on", "enabled", "2"]) {
    assert.equal(envFlag(value), false, `${String(value)} should not enable`);
  }
});

test("provider options are validated before any RPC call", async () => {
  await assert.rejects(
    () =>
      createSicActionProvider({
        rpcUrl: "",
        escrowAddress: ESCROW,
        usdcAddress: USDC,
      }),
    /SIC_RPC_URL is required/,
  );
  await assert.rejects(
    () =>
      createSicActionProvider({
        rpcUrl: "http://127.0.0.1:8545",
        escrowAddress: "not-an-address",
        usdcAddress: USDC,
      }),
    /SIC_ESCROW_ADDRESS must be a 20-byte hex address/,
  );
  await assert.rejects(
    () =>
      createSicActionProvider({
        rpcUrl: "http://127.0.0.1:8545",
        escrowAddress: ESCROW,
        usdcAddress: "0x1234",
      }),
    /SIC_USDC_ADDRESS must be a 20-byte hex address/,
  );
});

test("writes require an explicit flag and a well-formed key", async () => {
  await assert.rejects(
    () =>
      createSicActionProvider({
        rpcUrl: "http://127.0.0.1:8545",
        escrowAddress: ESCROW,
        usdcAddress: USDC,
        allowWrites: true,
      }),
    /SIC_PRIVATE_KEY is not set/,
  );
  await assert.rejects(
    () =>
      createSicActionProvider({
        rpcUrl: "http://127.0.0.1:8545",
        escrowAddress: ESCROW,
        usdcAddress: USDC,
        allowWrites: true,
        privateKey: "0x1234",
      }),
    /SIC_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string/,
  );
});

test("action schemas reject malformed LLM arguments", () => {
  assert.equal(SicQuoteSchema.safeParse({ amountUsdc: "5" }).success, true);
  assert.equal(SicQuoteSchema.safeParse({ amountUsdc: "0.5" }).success, true);
  assert.equal(SicQuoteSchema.safeParse({ amountUsdc: "5,000" }).success, false);
  assert.equal(SicQuoteSchema.safeParse({ amountUsdc: "-1" }).success, false);
  assert.equal(SicQuoteSchema.safeParse({ amountUsdc: "1e6" }).success, false);
  assert.equal(SicQuoteSchema.safeParse({}).success, false);

  assert.equal(
    SicPostTaskSchema.safeParse({ amountUsdc: "1", spec: "write a haiku" }).success,
    true,
  );
  assert.equal(SicPostTaskSchema.safeParse({ amountUsdc: "1", spec: "" }).success, false);
  assert.equal(
    SicPostTaskSchema.safeParse({ amountUsdc: "1", spec: "x", inSeconds: 30 }).success,
    false,
  );
  assert.equal(
    SicPostTaskSchema.safeParse({ amountUsdc: "1", spec: "x", worker: "0x1234" }).success,
    false,
  );
  assert.equal(SicSubmitResultSchema.safeParse({ taskId: "1", result: "" }).success, false);
  assert.equal(SicSubmitResultSchema.safeParse({ taskId: "0", result: "x" }).success, false);
  assert.equal(SicSubmitResultSchema.safeParse({ taskId: "1", result: "x" }).success, true);
});

test("the SIC SDK refuses Base mainnet unless SIC_MAINNET=true", () => {
  const previous = process.env.SIC_MAINNET;
  try {
    delete process.env.SIC_MAINNET;
    assert.throws(
      () => assertSupportedChain(8453),
      /Chain 8453 is Base mainnet.*SIC_MAINNET=true/,
    );
    process.env.SIC_MAINNET = "false";
    assert.throws(() => assertSupportedChain(8453), /SIC_MAINNET=true/);
    process.env.SIC_MAINNET = "true";
    const base = assertSupportedChain(8453);
    assert.equal(base.id, 8453);
  } finally {
    if (previous === undefined) delete process.env.SIC_MAINNET;
    else process.env.SIC_MAINNET = previous;
  }
});
