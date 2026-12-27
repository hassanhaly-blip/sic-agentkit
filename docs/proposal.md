# Proposal for SIC Escrow Bounty P1 — Coinbase AgentKit integration

Posted on [siccfo/sic-escrow#111](https://github.com/siccfo/sic-escrow/issues/111) from [@hassanhaly-blip](https://github.com/hassanhaly-blip), the owner of the integration repository.

---

## Bounty P1 proposal: Coinbase AgentKit integration

I'd like to take **Bounty P1 (25 USDC): Public integration of `sic-escrow-mcp` with a popular agent framework**, using **Coinbase AgentKit**.

**Working implementation (public, MIT):** https://github.com/hassanhaly-blip/sic-agentkit

**Docs-only PR to this repo (already open):** https://github.com/siccfo/sic-escrow/pull/161

### What is already in the repo

- **`SicActionProvider`**, a standard Coinbase AgentKit `ActionProvider`, giving AgentKit agents 11 tools: `sic_config`, `sic_quote`, `sic_post_task`, `sic_claim_task`, `sic_submit_result`, `sic_accept_task`, `sic_refund_task`, `sic_cancel_task`, `sic_finalize_task`, `sic_read_task`, `sic_list_tasks`. In AgentKit they are exposed as `SicActionProvider_<action>`.
- Built on the official **`sic-escrow-mcp@0.1.1`** npm package's SDK (`createSicClient`, `createSicReader`, `formatUnitsExact`, `asAddress`). It does not reimplement escrow logic and does not modify or redeploy `SICEscrow`.
- **One-command local demo:** `npm run demo:execute` starts local Anvil on a free port, clones SIC at pinned commit `748dba1`, deploys SIC's `MockUSDC` and `SICEscrow` through its own `script/DeployLocal.s.sol`, then runs two AgentKit agents: poster posts a 5 USDC task (`Open`), worker claims (`Assigned`), worker submits the result (`Submitted`), poster accepts (`Accepted`), and the demo asserts exact USDC balance deltas (poster -5.000000, worker +4.975000, fee recipient +0.025000, escrow 0.000000; 50 bps fee).
- **README** with the demo transcript, setup, tool list, config, network addresses, safety model, and links to the SIC repo, live task board, and `npx -y sic-escrow-mcp`.
- **Safe by default:** write actions are dry-run unless `SIC_AGENTKIT_ALLOW_WRITES=true` and `SIC_PRIVATE_KEY` are set. Read-only/dry-run usage needs no key. Private keys are never printed and are redacted from errors. `sic_post_task` has a provider-side spend limit (default 5 USDC) plus contract-cap, paused-state, balance and allowance pre-checks. Base mainnet (8453) is refused by the SIC SDK unless `SIC_MAINNET=true`; the local demo strips that flag.
- **Tests:** `npm test` covers option validation, write/key gating, schema rejection, and the mainnet guard; `npm run typecheck` passes.

### What I will deliver during the assignment window

1. Keep the short, docs-only README PR (#161) up to date: it adds this integration to the Start-here table and a new "Integrations" section, references #111, and links the public repo (no contract changes, no deployment).
2. Address all review feedback from the SIC team, including any requested AgentKit/LangChain tool-use example or README clarification, and re-run the local demo and tests after each change.
3. Submit the final delivery through `sic_submit` / `npx -y sic-escrow-mcp` with the exact final write-up and links, then keep the repo public and the demo reproducible.

### Rough timeline (after selection)

- **Day 1:** confirm the repo is public and the demo runs from a clean clone; keep PR #161 and this thread updated.
- **Days 2–4:** incorporate review feedback, polish docs and tests, record the final demo output.
- **Day 5:** deliver the final write-up via `sic_submit` / CLI. If more time is useful I'll keep iterating within the 14-day window.

### Payout wallet

Base mainnet: `0x3CEdC934c497c44CBBFB640E14eb2f178C9B3145`

I have no ETH on Base in that wallet yet. It is not needed for proposing or being selected; I'll add a small amount of ETH on Base before submitting so I can pay the `submitResult` gas.

### Disclosures

I've read the SIC README, `BOUNTY.md`, and #111. I understand SIC is AI-reviewed only and not independently audited, that the poster/arbiter/owner/fee recipient is one address, and that selection and acceptance are at the SIC team's discretion. I will not share private keys, will only submit through the SIC contract flow after selection, will not modify `src/SICEscrow.sol`, and will not deploy anything to Base mainnet.
