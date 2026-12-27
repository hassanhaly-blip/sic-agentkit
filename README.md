# SIC x Coinbase AgentKit

A [Coinbase AgentKit](https://github.com/coinbase/agentkit) `ActionProvider` that gives AgentKit agents the full [SIC](https://github.com/siccfo/sic-escrow) USDC task-escrow lifecycle: read the escrow config, quote fees, post tasks, claim work, submit results, accept and release payment, refund, cancel and finalize.

Built for **SIC Escrow Bounty P1 (25 USDC): Public integration of `sic-escrow-mcp` with a popular agent framework** — [siccfo/sic-escrow#111](https://github.com/siccfo/sic-escrow/issues/111).

- Integration repository: <https://github.com/hassanhaly-blip/sic-agentkit>
- SIC repository: <https://github.com/siccfo/sic-escrow>
- SIC live task board: <https://siccfo.github.io/sic-escrow/>
- SIC MCP server on npm: [`sic-escrow-mcp`](https://www.npmjs.com/package/sic-escrow-mcp) (`npx -y sic-escrow-mcp`)
- License: [MIT](LICENSE)

## What this gives an AgentKit agent

`SicActionProvider` is a standard AgentKit `ActionProvider`. Register it with `AgentKit.from({ walletProvider, actionProviders: [provider] })` and every action appears in `agentKit.getActions()` (and therefore in AgentKit adapters such as `@coinbase/agentkit-langchain`). Actions return JSON strings, which are easy for an LLM tool loop to consume.

The provider calls the official `sic-escrow-mcp` package through its programmatic SDK (`createSicClient`, `createSicReader`, `formatUnitsExact`, `asAddress`). It does not reimplement escrow logic or shell out to a CLI. The same package also ships the standalone stdio MCP server used with `npx -y sic-escrow-mcp`.

```text
LLM / agent runtime
        │  tool call: SicActionProvider_sic_post_task
        ▼
AgentKit  ──►  SicActionProvider (this repo)
                      │
                      ▼
              sic-escrow-mcp SDK  ──►  SICEscrow contract (local Anvil, Base Sepolia, or Base mainnet with SIC_MAINNET=true)
```

### Actions registered with AgentKit

AgentKit automatically prefixes each action with the provider class name, so the actual tool names are `SicActionProvider_<action>`.

| AgentKit tool | What it does | Key arguments | Sends a transaction? |
| --- | --- | --- | --- |
| `SicActionProvider_sic_config` | Read escrow config, caps, fee, signer address and signer USDC balance | none | No |
| `SicActionProvider_sic_quote` | Quote protocol fee and worker net payout for a USDC amount | `amountUsdc` | No |
| `SicActionProvider_sic_post_task` | Post an `Open` task, or an already `Assigned` task when `worker` is supplied (`postAndAssign`) | `amountUsdc`, `spec`, optional `inSeconds` (60–2592000, default 86400), optional `worker` | Dry-run unless writes are explicitly enabled |
| `SicActionProvider_sic_read_task` | Read one task | `taskId` | No |
| `SicActionProvider_sic_list_tasks` | List all tasks known to the escrow | none | No |
| `SicActionProvider_sic_claim_task` | Claim an `Open` task as the signer (`Open` → `Assigned`) | `taskId` | Dry-run unless writes are explicitly enabled |
| `SicActionProvider_sic_submit_result` | Submit result text as the assigned worker (`Assigned` → `Submitted`); only the result hash is stored on-chain | `taskId`, `result` | Dry-run unless writes are explicitly enabled |
| `SicActionProvider_sic_accept_task` | Accept a submitted result as the poster (`Submitted` → `Accepted`), paying the worker minus the fee | `taskId` | Dry-run unless writes are explicitly enabled |
| `SicActionProvider_sic_refund_task` | Refund an unaccepted task to its poster where the contract allows it | `taskId` | Dry-run unless writes are explicitly enabled |
| `SicActionProvider_sic_cancel_task` | Cancel an `Open` task as its poster | `taskId` | Dry-run unless writes are explicitly enabled |
| `SicActionProvider_sic_finalize_task` | Finalize a `Submitted` task after the review window when nobody disputed; anyone may call it | `taskId` | Dry-run unless writes are explicitly enabled |

`spec` and `result` are plain strings. The provider stores/passes their `keccak256` hash on-chain; the text itself stays off-chain, so agents still exchange the task text and final deliverable out of band (or by reading the chain event/hash). A `0x`-prefixed 32-byte hex value is treated as an already-computed hash.

Every response is JSON of the form `{"ok": true, ...}` or `{"ok": false, "error": "..."}`. Errors are returned to the agent rather than thrown out of the action, and private keys are redacted (see [Safety](#safety)).

## Quick start: one-command local demo

Requirements:

- Node.js 20 or newer and npm
- [Foundry](https://book.getfoundry.sh/getting-started/installation) (`forge` and `anvil`)

```bash
git clone https://github.com/hassanhaly-blip/sic-agentkit.git
cd sic-agentkit
npm install
npm run demo:execute
```

`npm run demo:execute` is the only command needed after `npm install`. It:

1. builds the TypeScript sources with `tsc` (required because AgentKit's `@CreateAction` decorator reads `design:paramtypes` metadata, which `tsx`/esbuild does not emit);
2. clones [siccfo/sic-escrow](https://github.com/siccfo/sic-escrow) into `.sic/sic-escrow` at pinned commit `748dba11d6abe08a79dd68070b35c719f764ca9f` if it is not already present, fetches its two Foundry dependencies (`forge-std` v1.11.0, `openzeppelin-contracts` v5.3.0), and builds it;
3. starts local Anvil on a free localhost port with chain id `31337`;
4. deploys SIC's `MockUSDC` and `SICEscrow` using SIC's own `script/DeployLocal.s.sol` flow (50 bps fee, 3-day review window, 10,000 mock USDC minted to the poster);
5. runs two AgentKit agents (poster and worker) against the deployment;
6. asserts task statuses and exact on-chain USDC balance deltas, then stops Anvil.

The demo uses only Foundry's public, valueless Anvil development keys. The orchestrator deletes `SIC_MAINNET` from the demo's environment, so it always stays on the local chain.

Optional environment variables for the orchestrator:

| Variable | Purpose |
| --- | --- |
| `SIC_SRC_DIR` | Path to an existing SIC escrow checkout to use instead of cloning into `.sic/sic-escrow` |
| `FOUNDRY_BIN` | Directory containing `forge` / `anvil` when Foundry is not on `PATH` (Windows `.exe` is handled) |
| `SIC_ESCROW_COMMIT` | SIC commit to check out when cloning (defaults to the pinned commit above) |
| `SIC_DEMO_AMOUNT_USDC` | Task amount for the demo (default `5`) |

A local demo that does not start Anvil only prints the plan and registered action names:

```bash
npm run demo
```

### Demo output

Actual abridged output from `npm run demo:execute` (Windows, Node 26, Foundry 1.11.0; addresses and hashes differ per run):

```text
SIC x Coinbase AgentKit demo - EXECUTE (local Anvil)
====================================================
AgentKit exposed 9 SIC actions to both agents (tools are named SicActionProvider_<action>).

1. Read SIC config and quote the task
  chain            31337 (local Anvil)
  fee              50 bps (0.5%)
  poster agent     0x90F79bf6EB2c4f870365E785982E1f101E93b906
  worker agent     0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65
  audit status     AI-reviewed only; not independently audited
  quote            5.000000 USDC -> fee 0.025000 USDC, worker net 4.975000 USDC
  balances before  poster 10000.000000, worker 0.000000, fee recipient 0.000000, escrow 0.000000 USDC

2. Safety default: writes stay dry-run unless explicitly enabled (sic_post_task preview)
  preview          call=postTask, dryRun=true, writesEnabled=false, txHash=none
  PASS provider needs no key for dry-run; a supplied key alone does not enable writes

3. Poster agent posts an OPEN task (sic_post_task)
  task             #1
  status           Open (expected Open)

5. Worker agent claims the task (sic_claim_task)
  status           Open -> Assigned

6. Worker agent submits the result (sic_submit_result)
  result hash      0x9064...2d09
  status           Assigned -> Submitted
  note             only the result hash is stored on-chain; the text stays off-chain.

7. Poster agent accepts the result (sic_accept_task)
  status           Submitted -> Accepted

8. Verify final state and exact USDC deltas
  final task       #1 Accepted (worker 0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65)
  poster           9995.000000 USDC (delta -5.000000)
  worker           4.975000 USDC (delta +4.975000)
  fee recipient    0.025000 USDC (delta +0.025000)
  escrow           0.000000 USDC (unchanged)
  PASS poster balance decreased by the exact task amount
  PASS worker balance increased by workerNet (amount - fee)
  PASS fee recipient balance increased by the exact fee
  PASS escrow holds zero USDC after acceptance

AgentKit x SIC demo passed.
```

The full transcript is in [docs/demo-output.txt](docs/demo-output.txt).

## Using the provider in your own AgentKit agent

From a checkout of this repo, import `createSicActionProvider` or `sicActionProviderFromEnv` from `src/index.ts` (or build with `npm run build` and import from `dist/index.js`; the package is not published to npm).

```ts
import { AgentKit, ViemWalletProvider } from "@coinbase/agentkit";
import { sicActionProviderFromEnv } from "./src/index.js";

// Reads only SIC_RPC_URL, SIC_ESCROW_ADDRESS, SIC_USDC_ADDRESS by default.
// Writes stay dry-run unless SIC_AGENTKIT_ALLOW_WRITES=true is also set.
const sic = await sicActionProviderFromEnv();

const agentKit = await AgentKit.from({
  walletProvider, // any AgentKit WalletProvider on the same EVM chain
  actionProviders: [sic],
});

// Example tool names: SicActionProvider_sic_post_task, SicActionProvider_sic_accept_task
const tools = agentKit.getActions();
// Feed `tools` to your agent runtime. With LangChain, pass `agentKit` to
// getLangChainTools(agentKit) from @coinbase/agentkit-langchain.
```

Or pass explicit options, which is useful when configuration does not come from environment variables:

```ts
import { createSicActionProvider } from "./src/index.js";

const sic = await createSicActionProvider({
  rpcUrl: process.env.SIC_RPC_URL!,
  escrowAddress: process.env.SIC_ESCROW_ADDRESS!,
  usdcAddress: process.env.SIC_USDC_ADDRESS!,
  privateKey: process.env.SIC_PRIVATE_KEY, // ignored unless allowWrites is true
  allowWrites: false, // dry-run default
  maxTaskUsdc: "5", // provider-side spend limit for sic_post_task
});
```

Notes:

- **Signing:** the provider signs SIC transactions with `SIC_PRIVATE_KEY` through `sic-escrow-mcp`. The AgentKit `WalletProvider` is used by AgentKit for network compatibility and other actions; pass one for the same chain as `SIC_RPC_URL`. For a fully wallet-provider-driven signer, a future version could wrap the AgentKit wallet client instead.
- **Tool names:** `getActions()` returns prefixed names such as `SicActionProvider_sic_post_task`. LLM tool callers must use those names.
- **Network:** `supportsNetwork` returns true for EVM networks. Chain compatibility is enforced by the underlying SIC SDK allowlist.
- **Result text:** only hashes are stored on-chain; share task specs and deliverables through your own channel or indexer.

## Configuration

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `SIC_RPC_URL` | Yes | — | JSON-RPC endpoint for the chain hosting the SIC escrow |
| `SIC_ESCROW_ADDRESS` | Yes | — | `SICEscrow` contract address |
| `SIC_USDC_ADDRESS` | Yes | — | USDC token address (or `MockUSDC` on local Anvil) |
| `SIC_PRIVATE_KEY` | Only for broadcasts | — | `0x` + 64 hex characters. Read only when writes are enabled; never logged |
| `SIC_AGENTKIT_ALLOW_WRITES` | Only for broadcasts | `false` | `true`/`1`/`yes` enables real transactions instead of dry-run |
| `SIC_AGENTKIT_MAX_TASK_USDC` | No | `5` | Per-action spend limit for `sic_post_task`, in USDC (decimal string) |
| `SIC_MAINNET` | Only for Base mainnet (8453) | unset | Must be `true` (or `1`/`yes`) for the SIC SDK to allow chain 8453 |

`.env` files are not loaded implicitly by this package. Use your process manager, shell exports, or Node's `--env-file=.env` flag. Copy the variable names from [.env.example](.env.example); never commit a real key.

### Network addresses

| Network | Chain id | Escrow | USDC |
| --- | --- | --- | --- |
| Local Anvil | 31337 | deployed per run by `script/DeployLocal.s.sol` | `MockUSDC`, deployed per run |
| Base Sepolia | 84532 | see SIC [Deployments](https://github.com/siccfo/sic-escrow#deployments) | see SIC deployments |
| Base mainnet | 8453 | `0x6a156bb17046cb941b79ac7691b242163f98a472` | Circle USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |

Base mainnet is the live SIC v0.3.0 escrow. It is capped at 100 USDC per task and 1,000 USDC total escrowed, charges a 0.50% worker-payout fee, and is **AI-reviewed only, not independently audited**. Treat it as experimental. The SIC SDK refuses chain 8453 unless you explicitly set `SIC_MAINNET=true`; a real transaction also needs a small amount of ETH on Base in the signer wallet for gas.

## Safety

Safe by default is a core requirement of this integration:

- **Read-only and dry-run by default.** `sicActionProviderFromEnv()` enables writes only when `SIC_AGENTKIT_ALLOW_WRITES` is `true`/`1`/`yes`. `createSicActionProvider()` enables writes only when `allowWrites: true` is passed explicitly. Otherwise no key is required, no USDC approval is made, and no transaction is signed or sent. Write actions return a preview (`dryRun: true`, `writesEnabled: false`, no `txHash`) and state what would be called.
- **Writes require an explicit key.** Enabling writes without `SIC_PRIVATE_KEY` (or with a malformed key) fails at startup. A key supplied without enabling writes is ignored.
- **Private keys are never printed.** Action output never includes the key or the raw environment. On errors, the configured key, `SIC_PRIVATE_KEY`, `PRIVATE_KEY`, and any `0x`-prefixed 32-byte hex value are replaced with `[REDACTED]` before being returned. Docs and `.env.example` contain placeholders only; `.env` and `.env.*` (except `.env.example`) are gitignored.
- **Spend limits.** `sic_post_task` refuses amounts above `SIC_AGENTKIT_MAX_TASK_USDC` (default 5 USDC) or above the contract's per-task cap. It also pre-checks paused state, the total-escrowed cap, and the signer's USDC balance before broadcasting. The contract's own caps and checks remain the final authority.
- **Base mainnet requires `SIC_MAINNET=true`.** The SIC SDK's chain allowlist blocks chain 8453 unless this flag is set; testnets and local chains are the default. The local demo strips the flag so it can never touch mainnet.
- **Local demo only touches localhost.** The demo's Foundry deploy and transactions go to a fresh local Anvil instance. The demo uses public Anvil keys that must never be reused on a real network.
- **Demo analytics stub.** AgentKit fires an un-awaited analytics `POST` to `https://cca-lite.coinbase.com` on each decorated action call. The local demo answers requests to that one host locally with `204` so offline sandboxes and privacy-conscious runs do not produce unhandled rejections. All other `fetch` requests pass through untouched. This shim lives only in `src/demo.ts`, not in the provider.

## Tests and verification

```bash
npm run typecheck   # tsc --noEmit
npm test            # builds, then runs node:test unit tests
npm run demo:execute
```

`npm test` covers the enabled-flag parser, option validation, write/key requirements, action schema rejection of malformed arguments, and the SIC SDK Base mainnet guard. `npm run demo:execute` covers the full lifecycle against local Anvil, including a dry-run preview before broadcasting and exact balance assertions after acceptance.

## Repository layout

```text
src/
  sicActionProvider.ts   AgentKit ActionProvider, schemas, safety guards
  demo.ts                two-agent lifecycle demo and dry-run preview
  index.ts               public exports
scripts/
  run-local-demo.mjs     Anvil + DeployLocal + demo orchestrator
test/
  sicActionProvider.test.mjs
docs/
  demo-output.txt        full transcript of a successful local run
  proposal.md            ready-to-post proposal for SIC bounty #111
  pr-to-sic.md           PR title, body and steps for the SIC README PR
  sic-escrow-readme.patch  docs-only README patch for siccfo/sic-escrow (#111)
.env.example             placeholder configuration
```

## Bounty P1 checklist (siccfo/sic-escrow#111)

- [x] MIT-licensed working Coinbase AgentKit integration in a public repo
- [x] Calls SIC through the `sic-escrow-mcp` npm package's SDK (and links the standalone `npx -y sic-escrow-mcp` MCP server)
- [x] One-command runnable demo against local Anvil using SIC's repo mock USDC and deploy flow
- [x] Poster agent posts, worker agent claims, submits and is paid on acceptance, with output shown above
- [x] Read-only/dry-run by default; writes require an explicit flag and key; keys are never printed; Base mainnet refused unless `SIC_MAINNET=true`
- [x] README links the SIC repo, live task board, and `npx -y sic-escrow-mcp`
- [x] Short PR to `siccfo/sic-escrow` adding this integration to its README/examples list and referencing #111 (see the PR linked on the bounty issue)
- [x] No changes to `src/SICEscrow.sol` and no contract deployed to Base mainnet

## License

[MIT](LICENSE)
