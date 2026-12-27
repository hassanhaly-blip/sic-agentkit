import {
  ActionProvider,
  CreateAction,
  type Network,
  type WalletProvider,
} from "@coinbase/agentkit";
import {
  asAddress,
  createSicClient,
  createSicReader,
  formatUnitsExact,
  type EscrowConfig,
  type SicClient,
  type SicReader,
  type TaskView,
} from "sic-escrow-mcp";
import { keccak256, toBytes, type Address, type Hex } from "viem";
import { z } from "zod";

const DEFAULT_MAX_TASK_USDC = "5";
const DEFAULT_DEADLINE_SECONDS = 86_400;

export type SicActionProviderOptions = {
  /** JSON-RPC endpoint for the chain hosting the SIC escrow. */
  rpcUrl: string;
  /** SICEscrow contract address. */
  escrowAddress: string;
  /** USDC (or MockUSDC on local Anvil) token address used by the escrow. */
  usdcAddress: string;
  /** Signer key for write actions. Ignored unless allowWrites is true. */
  privateKey?: string;
  /** Write actions stay dry-run unless this is explicitly true. */
  allowWrites?: boolean;
  /** Per-action spend limit in USDC. Defaults to "5". */
  maxTaskUsdc?: string;
};

const UINT_RE = /^\d+$/;
const DECIMAL_RE = /^\d+(\.\d+)?$/;
const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const TASK_ID_RE = /^[1-9]\d*$/;
const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

export function envFlag(value: string | undefined): boolean {
  if (!value) return false;
  return ["true", "1", "yes"].includes(value.trim().toLowerCase());
}

function json(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
}

function parseDecimalUnits(value: string, decimals: number, label: string): bigint {
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new Error(`${label} must be a positive decimal string such as "1" or "0.5".`);
  }
  const [whole, fraction = ""] = trimmed.split(".");
  if (fraction.length > decimals) {
    throw new Error(`${label} has more than ${decimals} decimal places.`);
  }
  const units = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
  if (units <= 0n) throw new Error(`${label} must be greater than zero.`);
  return units;
}

function explainError(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { shortMessage?: string }).shortMessage;
    return cause && !error.message.includes(cause) ? `${error.message} (${cause})` : error.message;
  }
  return String(error);
}

function payloadHash(value: string): Hex {
  const trimmed = value.trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed as Hex;
  return keccak256(toBytes(value));
}

// ---------------------------------------------------------------------------
// Zod schemas shared by the action decorators and LangChain tool conversion.
// ---------------------------------------------------------------------------

const usdcAmountSchema = z
  .string()
  .trim()
  .regex(DECIMAL_RE, 'Amount must be a positive decimal USDC string such as "1" or "0.5".')
  .describe("Task amount in USDC as a decimal string, for example \"5\" or \"0.5\".");

const taskIdSchema = z
  .string()
  .trim()
  .regex(TASK_ID_RE, "Task id must be a positive base-10 integer string.")
  .describe("SIC task id as a positive integer string, for example \"1\".");

const deadlineSecondsSchema = z
  .number()
  .int()
  .min(60)
  .max(2_592_000)
  .optional()
  .describe("Seconds from now until the task deadline. Optional: defaults to 86400 (1 day), max 30 days.");

const workerSchema = z
  .string()
  .trim()
  .regex(ADDRESS_RE, "Worker must be a 20-byte hex address.")
  .optional()
  .describe("Optional worker wallet address. When supplied the task is posted already assigned (postAndAssign); otherwise it is open for any worker to claim.");

export const SicConfigSchema = z.object({});

export const SicQuoteSchema = z.object({
  amountUsdc: usdcAmountSchema,
});

export const SicPostTaskSchema = z.object({
  amountUsdc: usdcAmountSchema,
  spec: z.string().trim().min(1).max(100_000).describe("Task specification. Its keccak256 hash is stored on-chain."),
  inSeconds: deadlineSecondsSchema,
  worker: workerSchema,
});

export const SicReadTaskSchema = z.object({
  taskId: taskIdSchema,
});

export const SicListTasksSchema = z.object({});

export const SicClaimTaskSchema = z.object({
  taskId: taskIdSchema,
});

export const SicSubmitResultSchema = z.object({
  taskId: taskIdSchema,
  result: z.string().min(1).max(100_000).describe("Final result text. Its keccak256 hash is stored on-chain."),
});

export const SicAcceptTaskSchema = z.object({
  taskId: taskIdSchema,
});

export const SicRefundTaskSchema = z.object({
  taskId: taskIdSchema,
});

export const SicCancelTaskSchema = z.object({
  taskId: taskIdSchema,
});

export const SicFinalizeTaskSchema = z.object({
  taskId: taskIdSchema,
});

type TaskWriteOptions = {
  taskId: string;
  wouldCall: string;
  payload?: Record<string, unknown>;
  write: (client: SicClient, taskId: bigint) => Promise<{ hash: Hex }>;
};

/**
 * Coinbase AgentKit action provider for SIC task escrow.
 *
 * Write actions are dry-run by default. Setting SIC_AGENTKIT_ALLOW_WRITES=true
 * (or allowWrites: true) is required to broadcast. Base mainnet (chain id 8453)
 * is rejected by the underlying SIC SDK unless SIC_MAINNET=true is set as well.
 * Private keys are never included in action output or dry-run previews.
 */
export class SicActionProvider extends ActionProvider<WalletProvider> {
  private readonly reader: SicReader;
  private readonly client: SicClient | null;
  private readonly allowWrites: boolean;
  private readonly maxTaskAmount: bigint;
  private readonly decimals: number;
  private readonly symbol: string;
  private readonly chainId: number;
  private readonly secretValues: string[];

  private constructor(init: {
    reader: SicReader;
    client: SicClient | null;
    allowWrites: boolean;
    maxTaskAmount: bigint;
    decimals: number;
    symbol: string;
    chainId: number;
    secretValues: string[];
  }) {
    super("sic-escrow", []);
    this.reader = init.reader;
    this.client = init.client;
    this.allowWrites = init.allowWrites;
    this.maxTaskAmount = init.maxTaskAmount;
    this.decimals = init.decimals;
    this.symbol = init.symbol;
    this.chainId = init.chainId;
    this.secretValues = init.secretValues;
  }

  supportsNetwork = (network: Network): boolean => network.protocolFamily === "evm";

  /** Build a provider from explicit options. Reads on-chain configuration at startup. */
  static async create(options: SicActionProviderOptions): Promise<SicActionProvider> {
    const rpcUrl = options.rpcUrl?.trim();
    if (!rpcUrl) throw new Error("SIC_RPC_URL is required.");
    if (!options.escrowAddress || !ADDRESS_RE.test(options.escrowAddress.trim())) {
      throw new Error("SIC_ESCROW_ADDRESS must be a 20-byte hex address.");
    }
    if (!options.usdcAddress || !ADDRESS_RE.test(options.usdcAddress.trim())) {
      throw new Error("SIC_USDC_ADDRESS must be a 20-byte hex address.");
    }

    const escrow = asAddress(options.escrowAddress.trim(), "SIC_ESCROW_ADDRESS");
    const usdc = asAddress(options.usdcAddress.trim(), "SIC_USDC_ADDRESS");
    const allowWrites = options.allowWrites === true;
    const privateKey = options.privateKey?.trim();
    if (allowWrites && !privateKey) {
      throw new Error("Writes are enabled but SIC_PRIVATE_KEY is not set.");
    }
    if (allowWrites && !PRIVATE_KEY_RE.test(privateKey ?? "")) {
      throw new Error("SIC_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string.");
    }

    // createSicReader/createSicClient call assertSupportedChain: Base mainnet
    // (8453) is refused unless SIC_MAINNET=true is set in the environment.
    const reader = await createSicReader({ rpcUrl, escrow, usdc });
    let client: SicClient | null = null;
    if (allowWrites) {
      client = await createSicClient({ rpcUrl, escrow, usdc, privateKey: privateKey! });
    }

    const [config, decimals, symbol] = await Promise.all([
      reader.readConfig(),
      reader.decimals(),
      reader.symbol(),
    ]);
    const maxTaskAmount = parseDecimalUnits(
      options.maxTaskUsdc?.trim() || DEFAULT_MAX_TASK_USDC,
      decimals,
      "SIC_AGENTKIT_MAX_TASK_USDC",
    );

    const secrets = [
      allowWrites ? privateKey : undefined,
      process.env.SIC_PRIVATE_KEY,
      process.env.PRIVATE_KEY,
    ].filter((value): value is string => Boolean(value && value.length >= 32));

    return new SicActionProvider({
      reader,
      client,
      allowWrites,
      maxTaskAmount,
      decimals,
      symbol,
      chainId: config.chainId,
      secretValues: secrets,
    });
  }

  // -------------------------------------------------------------------------
  // Read-only helpers exposed for host applications and tests.
  // -------------------------------------------------------------------------

  getReader(): SicReader {
    return this.reader;
  }

  getSignerAddress(): Address | null {
    return this.client?.account ?? null;
  }

  getChainId(): number {
    return this.chainId;
  }

  getDecimals(): number {
    return this.decimals;
  }

  getSymbol(): string {
    return this.symbol;
  }

  getMaxTaskAmount(): bigint {
    return this.maxTaskAmount;
  }

  isWritesEnabled(): boolean {
    return this.allowWrites;
  }

  // -------------------------------------------------------------------------
  // AgentKit actions
  // -------------------------------------------------------------------------

  @CreateAction({
    name: "sic_config",
    description:
      "Read SIC escrow configuration: chain id, contract and USDC addresses, fee bps, caps, review window, paused state and signer address. Read-only; never returns a private key.",
    schema: SicConfigSchema,
  })
  async getConfig(_args: z.infer<typeof SicConfigSchema>): Promise<string> {
    return this.guarded(async () => {
      const config = await this.reader.readConfig();
      const signer = this.getSignerAddress();
      return {
        dryRun: true,
        writesEnabled: this.allowWrites,
        signer,
        signerBalanceUsdc: signer
          ? formatUnitsExact(await this.reader.balanceOf(signer), this.decimals)
          : null,
        ...this.describeConfig(config),
      };
    });
  }

  @CreateAction({
    name: "sic_quote",
    description:
      "Quote the SIC protocol fee and worker net payout for a USDC task amount before posting. Read-only; never sends a transaction.",
    schema: SicQuoteSchema,
  })
  async quote(args: z.infer<typeof SicQuoteSchema>): Promise<string> {
    return this.guarded(async () => {
      const amount = this.parseAmount(args.amountUsdc);
      const config = await this.reader.readConfig();
      const { fee, workerNet } = await this.reader.quoteFee(amount);
      return {
        dryRun: true,
        symbol: this.symbol,
        amountBaseUnits: amount.toString(),
        amountUsdc: formatUnitsExact(amount, this.decimals),
        feeBps: config.feeBps,
        feeBaseUnits: fee.toString(),
        feeUsdc: formatUnitsExact(fee, this.decimals),
        workerNetBaseUnits: workerNet.toString(),
        workerNetUsdc: formatUnitsExact(workerNet, this.decimals),
        withinSpendLimit: amount <= this.maxTaskAmount,
        maxTaskUsdc: formatUnitsExact(this.maxTaskAmount, this.decimals),
        withinTaskCap: amount <= config.maxTaskAmount,
        taskCapUsdc: formatUnitsExact(config.maxTaskAmount, this.decimals),
      };
    });
  }

  @CreateAction({
    name: "sic_post_task",
    description:
      "Post a USDC task to SIC escrow. Without worker the task is OPEN for any worker to claim; with worker it is posted already ASSIGNED via postAndAssign. Subject to the provider spend limit (SIC_AGENTKIT_MAX_TASK_USDC, default 5 USDC) and contract caps. Dry-run by default; requires SIC_AGENTKIT_ALLOW_WRITES=true to broadcast. Requires SIC_PRIVATE_KEY for writes.",
    schema: SicPostTaskSchema,
  })
  async postTask(args: z.infer<typeof SicPostTaskSchema>): Promise<string> {
    return this.guarded(async () => {
      const amount = this.parseAmount(args.amountUsdc);
      const config = await this.reader.readConfig();
      const spec = args.spec.trim();
      if (!spec) throw new Error("spec must not be empty.");
      if (amount > this.maxTaskAmount) {
        throw new Error(
          `Amount ${formatUnitsExact(amount, this.decimals)} USDC exceeds this provider's spend limit of ${formatUnitsExact(this.maxTaskAmount, this.decimals)} USDC (SIC_AGENTKIT_MAX_TASK_USDC).`,
        );
      }
      if (amount > config.maxTaskAmount) {
        throw new Error(
          `Amount exceeds the contract per-task cap of ${formatUnitsExact(config.maxTaskAmount, this.decimals)} USDC.`,
        );
      }
      if (config.newTasksPaused) throw new Error("SIC new tasks are paused.");
      if (config.totalEscrowed + amount > config.maxTotalEscrowed) {
        throw new Error("Amount would exceed the contract total-escrowed cap.");
      }

      const inSeconds = args.inSeconds ?? DEFAULT_DEADLINE_SECONDS;
      const deadline = BigInt(Math.floor(Date.now() / 1000) + inSeconds);
      const { fee, workerNet } = await this.reader.quoteFee(amount);

      let worker: Address | undefined;
      if (args.worker) {
        worker = asAddress(args.worker.trim(), "worker");
        if (this.client && worker.toLowerCase() === this.client.account.toLowerCase()) {
          throw new Error("The worker must be a different address from the poster.");
        }
      }

      const detail = {
        call: worker ? "postAndAssign" : "postTask",
        amountBaseUnits: amount.toString(),
        amountUsdc: formatUnitsExact(amount, this.decimals),
        feeBaseUnits: fee.toString(),
        feeUsdc: formatUnitsExact(fee, this.decimals),
        workerNetBaseUnits: workerNet.toString(),
        workerNetUsdc: formatUnitsExact(workerNet, this.decimals),
        specHash: payloadHash(spec),
        deadlineUnixSeconds: deadline.toString(),
        inSeconds,
        worker: worker ?? null,
      };

      if (!this.allowWrites) {
        return {
          dryRun: true,
          writesEnabled: false,
          signer: this.getSignerAddress(),
          ...detail,
          note: "Dry run only. No transaction was sent and no approval was made. Set SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY to broadcast.",
        };
      }

      const client = this.requireClient();
      const balance = await client.balanceOf(client.account);
      if (balance < amount) {
        throw new Error(
          `Signer ${client.account} has ${formatUnitsExact(balance, this.decimals)} USDC but needs ${formatUnitsExact(amount, this.decimals)} USDC.`,
        );
      }
      const posted = worker
        ? await client.postAndAssign(amount, deadline, spec, worker)
        : await client.postTask(amount, deadline, spec);
      const task = await client.readTask(posted.taskId);
      return {
        dryRun: false,
        writesEnabled: true,
        signer: client.account,
        ...detail,
        taskId: task.id.toString(),
        status: task.statusName,
        txHash: posted.hash,
        task: this.mapTask(task),
      };
    });
  }

  @CreateAction({
    name: "sic_read_task",
    description:
      "Read one SIC task by id: poster, worker, amount in base units and USDC, status, deadline, hashes and timestamps. Read-only.",
    schema: SicReadTaskSchema,
  })
  async readTask(args: z.infer<typeof SicReadTaskSchema>): Promise<string> {
    return this.guarded(async () => {
      const taskId = this.parseTaskId(args.taskId);
      const task = await this.reader.readTask(taskId);
      return { dryRun: true, task: this.mapTask(task) };
    });
  }

  @CreateAction({
    name: "sic_list_tasks",
    description:
      "List all SIC escrow tasks known to the escrow contract with id, status, poster, worker, amount and deadline. Read-only.",
    schema: SicListTasksSchema,
  })
  async listTasks(_args: z.infer<typeof SicListTasksSchema>): Promise<string> {
    return this.guarded(async () => {
      const tasks = await this.reader.listTasks();
      return { dryRun: true, count: tasks.length, tasks: tasks.map((task) => this.mapTask(task)) };
    });
  }

  @CreateAction({
    name: "sic_claim_task",
    description:
      "Claim an OPEN SIC task as the signer, transitioning it to ASSIGNED. Dry-run by default; requires SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY to broadcast.",
    schema: SicClaimTaskSchema,
  })
  async claimTask(args: z.infer<typeof SicClaimTaskSchema>): Promise<string> {
    return this.guarded(() =>
      this.runTaskWrite({
        taskId: args.taskId,
        wouldCall: "claimTask",
        write: (client, taskId) => client.claimTask(taskId),
      }),
    );
  }

  @CreateAction({
    name: "sic_submit_result",
    description:
      "Submit the final result text for an ASSIGNED task as the signer, transitioning it to SUBMITTED. Only the keccak256 hash of the result is stored on-chain. Dry-run by default; requires SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY to broadcast.",
    schema: SicSubmitResultSchema,
  })
  async submitResult(args: z.infer<typeof SicSubmitResultSchema>): Promise<string> {
    return this.guarded(async () => {
      const result = args.result;
      if (!result.trim()) throw new Error("result must not be empty.");
      const resultHash = payloadHash(result);
      if (/^0x0{64}$/.test(resultHash)) throw new Error("result hash must not be zero.");
      return this.runTaskWrite({
        taskId: args.taskId,
        wouldCall: "submitResult",
        payload: { resultHash, resultLength: result.length },
        write: (client, taskId) => client.submitResult(taskId, result),
      });
    });
  }

  @CreateAction({
    name: "sic_accept_task",
    description:
      "Accept a SUBMITTED task as the poster, releasing USDC to the worker minus the protocol fee and transitioning it to ACCEPTED. Dry-run by default; requires SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY to broadcast.",
    schema: SicAcceptTaskSchema,
  })
  async acceptTask(args: z.infer<typeof SicAcceptTaskSchema>): Promise<string> {
    return this.guarded(() =>
      this.runTaskWrite({
        taskId: args.taskId,
        wouldCall: "acceptTask",
        write: (client, taskId) => client.acceptTask(taskId),
      }),
    );
  }

  @CreateAction({
    name: "sic_refund_task",
    description:
      "Refund an unaccepted SIC task to its poster where the contract allows it. Dry-run by default; requires SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY to broadcast.",
    schema: SicRefundTaskSchema,
  })
  async refundTask(args: z.infer<typeof SicRefundTaskSchema>): Promise<string> {
    return this.guarded(() =>
      this.runTaskWrite({
        taskId: args.taskId,
        wouldCall: "refundTask",
        write: (client, taskId) => client.refundTask(taskId),
      }),
    );
  }

  @CreateAction({
    name: "sic_cancel_task",
    description:
      "Cancel an OPEN task as its poster, returning the escrowed USDC. Dry-run by default; requires SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY to broadcast.",
    schema: SicCancelTaskSchema,
  })
  async cancelTask(args: z.infer<typeof SicCancelTaskSchema>): Promise<string> {
    return this.guarded(() =>
      this.runTaskWrite({
        taskId: args.taskId,
        wouldCall: "cancelTask",
        write: (client, taskId) => client.cancelTask(taskId),
      }),
    );
  }

  @CreateAction({
    name: "sic_finalize_task",
    description:
      "Finalize a SUBMITTED task after the review window has elapsed without a dispute; anyone may call, paying the worker minus fee. Dry-run by default; requires SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY to broadcast.",
    schema: SicFinalizeTaskSchema,
  })
  async finalizeTask(args: z.infer<typeof SicFinalizeTaskSchema>): Promise<string> {
    return this.guarded(() =>
      this.runTaskWrite({
        taskId: args.taskId,
        wouldCall: "finalizeTask",
        write: (client, taskId) => client.finalizeTask(taskId),
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async guarded(run: () => Promise<Record<string, unknown>>): Promise<string> {
    try {
      return json({ ok: true, ...(await run()) });
    } catch (error) {
      return json({ ok: false, error: this.redact(explainError(error)) });
    }
  }

  private requireClient(): SicClient {
    if (!this.allowWrites || !this.client) {
      throw new Error(
        "Writes are not enabled. Set SIC_AGENTKIT_ALLOW_WRITES=true and provide SIC_PRIVATE_KEY to broadcast.",
      );
    }
    return this.client;
  }

  private redact(message: string): string {
    let output = message;
    for (const secret of this.secretValues) {
      output = output.split(secret).join("[REDACTED]");
      const bare = secret.replace(/^0x/i, "");
      if (bare.length >= 32) output = output.split(bare).join("[REDACTED]");
    }
    return output.replace(/0x[0-9a-fA-F]{64}/g, "[REDACTED]");
  }

  private parseAmount(value: string): bigint {
    return parseDecimalUnits(value, this.decimals, "amountUsdc");
  }

  private parseTaskId(value: string): bigint {
    const trimmed = value.trim();
    if (!TASK_ID_RE.test(trimmed)) {
      throw new Error("taskId must be a positive base-10 integer string.");
    }
    return BigInt(trimmed);
  }

  private describeConfig(config: EscrowConfig): Record<string, unknown> {
    return {
      chainId: config.chainId,
      escrow: config.escrow,
      usdc: config.usdc,
      feeRecipient: config.feeRecipient,
      arbiter: config.arbiter,
      feeBps: config.feeBps,
      maxFeeBps: config.maxFeeBps,
      reviewWindowSeconds: config.reviewWindow.toString(),
      newTasksPaused: config.newTasksPaused,
      nextTaskId: config.nextTaskId.toString(),
      totalEscrowedBaseUnits: config.totalEscrowed.toString(),
      totalEscrowedUsdc: formatUnitsExact(config.totalEscrowed, this.decimals),
      maxTaskAmountBaseUnits: config.maxTaskAmount.toString(),
      maxTaskAmountUsdc: formatUnitsExact(config.maxTaskAmount, this.decimals),
      maxTotalEscrowedBaseUnits: config.maxTotalEscrowed.toString(),
      maxTotalEscrowedUsdc: formatUnitsExact(config.maxTotalEscrowed, this.decimals),
      version: config.version,
      mainnetEnabled: config.mainnetEnabled,
      symbol: this.symbol,
      decimals: this.decimals,
      auditStatus: "AI-reviewed only; not independently audited",
    };
  }

  private mapTask(task: TaskView): Record<string, unknown> {
    return {
      taskId: task.id.toString(),
      status: task.statusName,
      statusCode: task.status,
      poster: task.poster,
      worker: task.worker,
      amountBaseUnits: task.amount.toString(),
      amountUsdc: formatUnitsExact(task.amount, this.decimals),
      feeBpsSnapshot: task.feeBpsSnapshot,
      deadlineUnixSeconds: task.deadline.toString(),
      postedAtUnixSeconds: task.postedAt.toString(),
      submittedAtUnixSeconds: task.submittedAt.toString(),
      specHash: task.specHash,
      resultHash: task.resultHash,
      disputeReasonHash: task.disputeReasonHash,
    };
  }

  private async runTaskWrite(options: TaskWriteOptions): Promise<Record<string, unknown>> {
    const taskId = this.parseTaskId(options.taskId);
    const before = await this.reader.readTask(taskId);
    const base = {
      taskId: taskId.toString(),
      currentStatus: before.statusName,
      signer: this.getSignerAddress(),
      ...(options.payload ?? {}),
    };

    if (!this.allowWrites) {
      return {
        dryRun: true,
        writesEnabled: false,
        wouldCall: options.wouldCall,
        ...base,
        note: "Dry run only. No transaction was sent. Set SIC_AGENTKIT_ALLOW_WRITES=true and SIC_PRIVATE_KEY to broadcast.",
      };
    }

    const client = this.requireClient();
    const tx = await options.write(client, taskId);
    const after = await client.readTask(taskId);
    return {
      dryRun: false,
      writesEnabled: true,
      wouldCall: options.wouldCall,
      taskId: taskId.toString(),
      previousStatus: before.statusName,
      status: after.statusName,
      signer: client.account,
      ...(options.payload ?? {}),
      txHash: tx.hash,
      task: this.mapTask(after),
    };
  }
}

/** Create a SIC AgentKit action provider from explicit options. */
export async function createSicActionProvider(
  options: SicActionProviderOptions,
): Promise<SicActionProvider> {
  return SicActionProvider.create(options);
}

/**
 * Create a SIC AgentKit action provider from environment variables:
 * SIC_RPC_URL, SIC_ESCROW_ADDRESS, SIC_USDC_ADDRESS, optional SIC_PRIVATE_KEY,
 * SIC_AGENTKIT_ALLOW_WRITES (default false), SIC_AGENTKIT_MAX_TASK_USDC (default 5).
 * Base mainnet additionally requires SIC_MAINNET=true (enforced by sic-escrow-mcp).
 */
export async function sicActionProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<SicActionProvider> {
  const rpcUrl = env.SIC_RPC_URL?.trim();
  const escrowAddress = env.SIC_ESCROW_ADDRESS?.trim();
  const usdcAddress = env.SIC_USDC_ADDRESS?.trim();
  if (!rpcUrl || !escrowAddress || !usdcAddress) {
    throw new Error(
      "Set SIC_RPC_URL, SIC_ESCROW_ADDRESS and SIC_USDC_ADDRESS before creating the SIC action provider.",
    );
  }
  return createSicActionProvider({
    rpcUrl,
    escrowAddress,
    usdcAddress,
    privateKey: env.SIC_PRIVATE_KEY,
    allowWrites: envFlag(env.SIC_AGENTKIT_ALLOW_WRITES),
    maxTaskUsdc: env.SIC_AGENTKIT_MAX_TASK_USDC?.trim() || DEFAULT_MAX_TASK_USDC,
  });
}
