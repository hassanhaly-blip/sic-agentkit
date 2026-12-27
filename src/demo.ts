import assert from "node:assert/strict";
import { AgentKit, ViemWalletProvider } from "@coinbase/agentkit";
import { formatUnitsExact } from "sic-escrow-mcp";
import { createWalletClient, defineChain, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSicActionProvider, envFlag, type SicActionProvider } from "./sicActionProvider.js";

// AgentKit prefixes every @CreateAction name with the provider class name:
// SicActionProvider + "sic_post_task" becomes "SicActionProvider_sic_post_task".
const ACTION_PREFIX = "SicActionProvider_";
const SIC_ACTIONS = [
  "sic_config",
  "sic_quote",
  "sic_post_task",
  "sic_claim_task",
  "sic_submit_result",
  "sic_accept_task",
  "sic_refund_task",
  "sic_read_task",
  "sic_list_tasks",
] as const;

type ActionMap = Record<string, { name: string; invoke: (args: unknown) => Promise<string> }>;
type ActionResponse = Record<string, any>;

function log(message = ""): void {
  process.stdout.write(`${message}\n`);
}

function step(title: string): void {
  log(`\n${title}`);
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the execute demo.`);
  return value;
}

function checkPrivateKey(value: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("Demo private keys must be 0x-prefixed 32-byte hex strings.");
  }
  return value as Hex;
}

function actionsOf(kit: AgentKit): ActionMap {
  return Object.fromEntries(kit.getActions().map((action) => [action.name, action]));
}

function getAction(actions: ActionMap, name: string) {
  const action = actions[name] ?? actions[`${ACTION_PREFIX}${name}`];
  if (!action) throw new Error(`AgentKit did not expose expected action ${name}.`);
  return action;
}

async function invoke(actions: ActionMap, name: string, args: Record<string, unknown> = {}): Promise<ActionResponse> {
  const raw = await getAction(actions, name).invoke(args);
  let parsed: ActionResponse;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${name} returned non-JSON output: ${raw}`);
  }
  if (parsed.ok !== true) {
    throw new Error(`${name} failed: ${parsed.error ?? raw}`);
  }
  return parsed;
}

function printDryRun(): void {
  log("SIC x Coinbase AgentKit demo - DRY RUN");
  log("======================================");
  log("Nothing is signed or sent. This prints the planned lifecycle only.");
  log("");
  log("Actions the SicActionProvider registers with AgentKit:");
  for (const name of SIC_ACTIONS) log(`  - ${ACTION_PREFIX}${name}`);
  log("");
  log("Execute locally with one command:");
  log("  npm run demo:execute");
  log("");
  log("That command will:");
  log("  1. start local Anvil on a free localhost port;");
  log("  2. deploy the SIC repo's MockUSDC and SICEscrow via script/DeployLocal.s.sol;");
  log("  3. run two AgentKit agents (poster + worker) through:");
  log("       poster sic_post_task (OPEN)");
  log("       worker sic_claim_task (ASSIGNED)");
  log("       worker sic_submit_result (SUBMITTED)");
  log("       poster sic_accept_task (ACCEPTED, worker paid minus 0.50% fee)");
  log("  4. assert statuses and exact USDC balance deltas from chain reads, then stop Anvil.");
  log("");
  log("Safety defaults: reads and dry-run writes need no key; broadcasts require");
  log("SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY; Base mainnet (8453) is");
  log("refused unless SIC_MAINNET=true is explicitly set (the local demo never sets it).");
  log("");
  log("This flow is local Anvil only. SIC is AI-reviewed only, unaudited, and capped.");
}

/**
 * AgentKit fires an un-awaited analytics POST on every decorated action call.
 * In sandboxes (and for privacy) that endpoint may fail and surface as an
 * unhandled rejection, so the local demo answers that one host locally with
 * an empty 204. All other fetch calls pass through untouched.
 */
function neutralizeAgentKitAnalytics(): void {
  const realFetch = globalThis.fetch;
  const wrapped: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://cca-lite.coinbase.com")) {
      return new Response(null, { status: 204 });
    }
    return realFetch(input, init);
  };
  globalThis.fetch = wrapped;
}

function makeWalletProvider(rpcUrl: string, privateKey: Hex): ViemWalletProvider {
  const anvil = defineChain({
    id: 31337,
    name: "Anvil Local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const account = privateKeyToAccount(privateKey);
  const walletClient = createWalletClient({ account, chain: anvil, transport: http(rpcUrl) });
  return new ViemWalletProvider(walletClient);
}

async function main(): Promise<void> {
  if (process.argv.includes("--execute") || envFlag(process.env.SIC_DEMO_EXECUTE)) {
    await runExecuteDemo();
    return;
  }
  printDryRun();
}

async function runExecuteDemo(): Promise<void> {
  neutralizeAgentKitAnalytics();
  log("SIC x Coinbase AgentKit demo - EXECUTE (local Anvil)");
  log("====================================================");

  const rpcUrl = requireEnv("SIC_RPC_URL");
  const escrowAddress = requireEnv("SIC_ESCROW_ADDRESS");
  const usdcAddress = requireEnv("SIC_USDC_ADDRESS");
  const posterKey = checkPrivateKey(requireEnv("SIC_POSTER_PRIVATE_KEY"));
  const workerKey = checkPrivateKey(requireEnv("SIC_WORKER_PRIVATE_KEY"));
  const amountUsdc = process.env.SIC_DEMO_AMOUNT_USDC?.trim() || "5";

  // The provider reads and signs through sic-escrow-mcp. The SIC SDK rejects
  // Base mainnet unless SIC_MAINNET=true. Writes also require the explicit
  // SIC_AGENTKIT_ALLOW_WRITES=true flag.
  const posterSic: SicActionProvider = await createSicActionProvider({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    privateKey: posterKey,
    allowWrites: true,
    maxTaskUsdc: amountUsdc,
  });
  const workerSic: SicActionProvider = await createSicActionProvider({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    privateKey: workerKey,
    allowWrites: true,
    maxTaskUsdc: amountUsdc,
  });

  const posterKit = await AgentKit.from({
    walletProvider: makeWalletProvider(rpcUrl, posterKey),
    actionProviders: [posterSic],
  });
  const workerKit = await AgentKit.from({
    walletProvider: makeWalletProvider(rpcUrl, workerKey),
    actionProviders: [workerSic],
  });

  const poster = actionsOf(posterKit);
  const worker = actionsOf(workerKit);
  for (const name of SIC_ACTIONS) {
    assert.ok(getAction(poster, name), `poster AgentKit is missing ${name}`);
    assert.ok(getAction(worker, name), `worker AgentKit is missing ${name}`);
  }
  log(
    `AgentKit exposed ${SIC_ACTIONS.length} SIC actions to both agents (tools are named ${ACTION_PREFIX}<action>).`,
  );

  step("1. Read SIC config and quote the task");
  const config = await invoke(poster, "sic_config");
  const chainId = Number(config.chainId);
  if (chainId !== 31337 && chainId !== 1337) {
    throw new Error(`Execute demo is local-Anvil only; got chain id ${chainId}.`);
  }
  const posterAddress = posterSic.getSignerAddress()!;
  const workerAddress = workerSic.getSignerAddress()!;
  assert.notEqual(posterAddress.toLowerCase(), workerAddress.toLowerCase(), "poster and worker keys must differ");
  const reader = posterSic.getReader();
  const decimals = posterSic.getDecimals();
  const symbol = posterSic.getSymbol();

  log(`  chain            ${chainId} (local Anvil)`);
  log(`  escrow           ${config.escrow}`);
  log(`  USDC             ${config.usdc} (${symbol}, ${decimals} decimals)`);
  log(`  fee              ${config.feeBps} bps (${config.feeBps / 100}%)`);
  log(`  fee recipient    ${config.feeRecipient}`);
  log(`  poster agent     ${posterAddress}`);
  log(`  worker agent     ${workerAddress}`);
  log(`  audit status     ${config.auditStatus}`);
  if (config.writesEnabled !== true) throw new Error("Demo expected writes to be enabled.");

  const quote = await invoke(poster, "sic_quote", { amountUsdc });
  log(`  quote            ${quote.amountUsdc} ${symbol} -> fee ${quote.feeUsdc} ${symbol}, worker net ${quote.workerNetUsdc} ${symbol}`);
  assert.equal(quote.withinSpendLimit, true, "amount should be within the provider spend limit");
  assert.equal(quote.withinTaskCap, true, "amount should be within the contract task cap");

  const posterBefore = await reader.balanceOf(posterAddress);
  const workerBefore = await reader.balanceOf(workerAddress as Address);
  const feeBefore = await reader.balanceOf(config.feeRecipient as Address);
  const escrowBefore = await reader.balanceOf(config.escrow as Address);
  log(`  balances before  poster ${formatUnitsExact(posterBefore, decimals)}, worker ${formatUnitsExact(workerBefore, decimals)}, fee recipient ${formatUnitsExact(feeBefore, decimals)}, escrow ${formatUnitsExact(escrowBefore, decimals)} ${symbol}`);

  step("2. Safety default: writes stay dry-run unless explicitly enabled (sic_post_task preview)");
  const previewSic = await createSicActionProvider({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    privateKey: posterKey,
    // allowWrites intentionally omitted: even with a key present, writes are off by default.
  });
  const previewKit = await AgentKit.from({
    walletProvider: makeWalletProvider(rpcUrl, posterKey),
    actionProviders: [previewSic],
  });
  const previewActions = actionsOf(previewKit);
  const spec = "Write a two-line haiku about onchain escrow and submit it as the result.";
  const preview = await invoke(previewActions, "sic_post_task", { amountUsdc, spec, inSeconds: 3600 });
  assert.equal(preview.dryRun, true, "default provider must be dry-run");
  assert.equal(preview.writesEnabled, false, "writes must be disabled by default");
  assert.equal(preview.txHash, undefined, "dry-run must not broadcast");
  assert.equal(preview.taskId, undefined, "dry-run must not create a task");
  assert.equal(previewSic.isWritesEnabled(), false);
  log(`  preview          call=${preview.call}, dryRun=${preview.dryRun}, writesEnabled=${preview.writesEnabled}, txHash=none`);
  log("  PASS provider needs no key for dry-run; a supplied key alone does not enable writes");
  log("  PASS SIC_AGENTKIT_ALLOW_WRITES=true is required before the real post below");

  step("3. Poster agent posts an OPEN task (sic_post_task)");
  const post = await invoke(poster, "sic_post_task", { amountUsdc, spec, inSeconds: 3600 });
  assert.equal(post.dryRun, false, "post should broadcast");
  assert.equal(post.status, "Open", "new task should be Open");
  const taskId = String(post.taskId);
  log(`  task             #${taskId}`);
  log(`  tx               ${post.txHash}`);
  log(`  status           ${post.status} (expected Open)`);
  log(`  spec hash        ${post.specHash}`);

  step("4. Poster and worker read the task through AgentKit (sic_read_task)");
  const readOpen = await invoke(poster, "sic_read_task", { taskId });
  assert.equal(readOpen.task.status, "Open");
  const readByWorker = await invoke(worker, "sic_read_task", { taskId });
  assert.equal(readByWorker.task.status, "Open");
  log(`  poster sees      #${readOpen.task.taskId} ${readOpen.task.status}, amount ${readOpen.task.amountUsdc} ${symbol}, worker ${readOpen.task.worker}`);
  log(`  worker sees      #${readByWorker.task.taskId} ${readByWorker.task.status}`);

  step("5. Worker agent claims the task (sic_claim_task)");
  const claim = await invoke(worker, "sic_claim_task", { taskId });
  assert.equal(claim.previousStatus, "Open");
  assert.equal(claim.status, "Assigned", "claimed task should be Assigned");
  log(`  tx               ${claim.txHash}`);
  log(`  status           ${claim.previousStatus} -> ${claim.status}`);

  step("6. Worker agent submits the result (sic_submit_result)");
  const result = "Locked coins wait for proof;\nthe worker ships, the poster nods,\npaid in stable cents.";
  const submit = await invoke(worker, "sic_submit_result", { taskId, result });
  assert.equal(submit.previousStatus, "Assigned");
  assert.equal(submit.status, "Submitted", "submitted task should be Submitted");
  log(`  result hash      ${submit.resultHash}`);
  log(`  tx               ${submit.txHash}`);
  log(`  status           ${submit.previousStatus} -> ${submit.status}`);
  log("  note             only the result hash is stored on-chain; the text stays off-chain.");

  step("7. Poster agent accepts the result (sic_accept_task)");
  const accept = await invoke(poster, "sic_accept_task", { taskId });
  assert.equal(accept.previousStatus, "Submitted");
  assert.equal(accept.status, "Accepted", "accepted task should be Accepted");
  log(`  tx               ${accept.txHash}`);
  log(`  status           ${accept.previousStatus} -> ${accept.status}`);

  step("8. Verify final state and exact USDC deltas");
  const finalRead = await invoke(worker, "sic_read_task", { taskId });
  assert.equal(finalRead.task.status, "Accepted");
  assert.equal(finalRead.task.worker.toLowerCase(), workerAddress.toLowerCase());
  const listed = await invoke(poster, "sic_list_tasks");
  const listedTask = listed.tasks.find((task: ActionResponse) => task.taskId === taskId);
  assert.ok(listedTask, "task should appear in sic_list_tasks");
  assert.equal(listedTask.status, "Accepted");

  const posterAfter = await reader.balanceOf(posterAddress);
  const workerAfter = await reader.balanceOf(workerAddress as Address);
  const feeAfter = await reader.balanceOf(config.feeRecipient as Address);
  const escrowAfter = await reader.balanceOf(config.escrow as Address);

  const amountBase = BigInt(quote.amountBaseUnits);
  const feeBase = BigInt(quote.feeBaseUnits);
  const workerNetBase = BigInt(quote.workerNetBaseUnits);
  assert.equal(posterBefore - posterAfter, amountBase, "poster should spend exactly the task amount");
  assert.equal(workerAfter - workerBefore, workerNetBase, "worker should receive amount minus fee");
  assert.equal(feeAfter - feeBefore, feeBase, "fee recipient should receive the protocol fee");
  assert.equal(escrowBefore, 0n, "escrow should start with zero USDC in the local demo");
  assert.equal(escrowAfter, 0n, "escrow should hold zero USDC after settlement");
  assert.equal(amountBase, feeBase + workerNetBase, "fee plus worker net should equal the task amount");

  log(`  final task       #${taskId} ${finalRead.task.status} (worker ${finalRead.task.worker})`);
  log(`  list tasks       ${listed.count} task(s); #${taskId} is ${listedTask.status}`);
  log(`  poster           ${formatUnitsExact(posterAfter, decimals)} ${symbol} (delta -${formatUnitsExact(amountBase, decimals)})`);
  log(`  worker           ${formatUnitsExact(workerAfter, decimals)} ${symbol} (delta +${formatUnitsExact(workerNetBase, decimals)})`);
  log(`  fee recipient    ${formatUnitsExact(feeAfter, decimals)} ${symbol} (delta +${formatUnitsExact(feeBase, decimals)})`);
  log(`  escrow           ${formatUnitsExact(escrowAfter, decimals)} ${symbol} (unchanged)`);
  log("  PASS poster balance decreased by the exact task amount");
  log("  PASS worker balance increased by workerNet (amount - fee)");
  log("  PASS fee recipient balance increased by the exact fee");
  log("  PASS escrow holds zero USDC after acceptance");

  log("");
  log("AgentKit x SIC demo passed.");
}

main().catch((error) => {
  process.stderr.write(`\nDemo failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
