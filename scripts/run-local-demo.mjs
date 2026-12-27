#!/usr/bin/env node
// Starts local Anvil, deploys the SIC repo's MockUSDC + SICEscrow with its own
// DeployLocal.s.sol flow, runs src/demo.ts against it, then stops Anvil.
// Everything is created inside this project's .sic/ cache or a provided SIC_SRC_DIR.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const SIC_REPO_URL = "https://github.com/siccfo/sic-escrow.git";
const SIC_COMMIT = process.env.SIC_ESCROW_COMMIT || "748dba11d6abe08a79dd68070b35c719f764ca9f";

// Public Anvil development keys. They are published in the Foundry book, hold
// no value, and are only ever used here against a fresh local Anvil chain.
const ANVIL_DEPLOYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ANVIL_POSTER_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const ANVIL_WORKER_KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a";

function log(message = "") {
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  process.stderr.write(`\n${message}\n`);
  process.exit(1);
}

function bin(name) {
  const dir = process.env.FOUNDRY_BIN;
  if (dir) {
    const candidate = path.join(dir, isWindows ? `${name}.exe` : name);
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

function checkBinary(name) {
  const result = spawnSync(bin(name), ["--version"], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    fail(
      `Foundry '${name}' was not found. Install Foundry (https://book.getfoundry.sh/getting-started/installation) ` +
        `and make sure forge and anvil are on PATH, or set FOUNDRY_BIN to the directory containing them.`,
    );
  }
  return result.stdout.trim().split(/\r?\n/)[0];
}

function runCapture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeout ?? 240_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw new Error(`${command} failed to start: ${result.error.message}`);
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status}\n${output}`);
  }
  return result;
}

function runStreaming(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited with ${code ?? signal}`));
    });
  });
}

function ensureSicRepo() {
  const sicDir = process.env.SIC_SRC_DIR
    ? path.resolve(process.env.SIC_SRC_DIR)
    : path.join(root, ".sic", "sic-escrow");

  if (!existsSync(path.join(sicDir, "foundry.toml"))) {
    log(`Cloning SIC escrow repo into ${sicDir} ...`);
    mkdirSync(path.dirname(sicDir), { recursive: true });
    runCapture("git", ["clone", "--depth", "1", SIC_REPO_URL, sicDir]);
    if (SIC_COMMIT !== "HEAD") {
      try {
        runCapture("git", ["fetch", "--depth", "1", "origin", SIC_COMMIT], { cwd: sicDir });
        runCapture("git", ["checkout", "--detach", SIC_COMMIT], { cwd: sicDir });
      } catch {
        log(`Note: could not check out pinned commit ${SIC_COMMIT}; using the default branch HEAD instead.`);
      }
    }
  } else {
    log(`Using existing SIC escrow source at ${sicDir}`);
  }

  const deps = [
    {
      dir: "lib/forge-std",
      check: "src/Script.sol",
      repo: "https://github.com/foundry-rs/forge-std.git",
      ref: "v1.11.0",
    },
    {
      dir: "lib/openzeppelin-contracts",
      check: "contracts/token/ERC20/ERC20.sol",
      repo: "https://github.com/OpenZeppelin/openzeppelin-contracts.git",
      ref: "v5.3.0",
    },
  ];
  for (const dep of deps) {
    const target = path.join(sicDir, dep.dir);
    if (existsSync(path.join(target, dep.check))) continue;
    log(`Fetching SIC Foundry dependency ${dep.dir} @ ${dep.ref} ...`);
    runCapture("git", ["clone", "--depth", "1", "--branch", dep.ref, dep.repo, target]);
  }
  return sicDir;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 18545;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRpc(rpcUrl, anvil) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (anvil.exitCode !== null) throw new Error(`anvil exited early with code ${anvil.exitCode}`);
    try {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (response.ok) return;
    } catch {
      // Anvil is still starting.
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for Anvil at ${rpcUrl}`);
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

async function main() {
  if (process.argv.includes("--dry-run")) {
    log("Local demo orchestrator preview (dry run):");
    log("  start anvil, deploy MockUSDC + SICEscrow with the SIC repo's DeployLocal.s.sol, then run src/demo.ts");
    log("Run `npm run demo:execute` to actually do it.");
    return;
  }

  const forgeVersion = checkBinary("forge");
  const anvilVersion = checkBinary("anvil");
  log(`Foundry: ${forgeVersion}; ${anvilVersion}`);

  // AgentKit's @CreateAction decorator reads design:paramtypes metadata, which
  // esbuild-based runners such as tsx do not emit. Build with tsc and run the
  // compiled demo so the action provider is always loaded with its metadata.
  const tscCli = path.join(root, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tscCli)) throw new Error("Dependencies are missing. Run `npm install` first.");
  log("Building TypeScript sources with tsc ...");
  runCapture(process.execPath, [tscCli, "-p", "tsconfig.build.json"], { cwd: root });

  const sicDir = ensureSicRepo();
  const port = await freePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  log(`Starting local Anvil on ${rpcUrl} (chain id 31337) ...`);

  const anvil = spawn(
    bin("anvil"),
    ["--host", "127.0.0.1", "--port", String(port), "--chain-id", "31337", "--silent"],
    { stdio: "ignore" },
  );
  anvil.on("error", (error) => {
    process.stderr.write(`anvil failed to start: ${error.message}\n`);
  });

  const stopAnvil = () => {
    if (anvil.exitCode === null) {
      try {
        if (isWindows) {
          spawnSync("taskkill", ["/pid", String(anvil.pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          anvil.kill("SIGTERM");
        }
      } catch {
        // Best effort cleanup.
      }
    }
  };

  try {
    await waitForRpc(rpcUrl, anvil);
    log("Anvil is up. Deploying MockUSDC and SICEscrow via script/DeployLocal.s.sol ...");

    const deployEnv = {
      ...process.env,
      PRIVATE_KEY: ANVIL_DEPLOYER_KEY,
      FOUNDRY_DISABLE_NIGHTLY_WARNING: "1",
    };
    const deploy = runCapture(
      bin("forge"),
      ["script", "script/DeployLocal.s.sol:DeployLocal", "--rpc-url", rpcUrl, "--broadcast", "--non-interactive"],
      { cwd: sicDir, env: deployEnv },
    );
    const deployOutput = `${deploy.stdout ?? ""}\n${deploy.stderr ?? ""}`;
    const clean = stripAnsi(deployOutput);
    const usdc = clean.match(/\b(?:MockUSDC|USDC)\s+(0x[0-9a-fA-F]{40})/)?.[1];
    const escrow = clean.match(/\b(?:SICEscrow|ESCROW)\s+(0x[0-9a-fA-F]{40})/)?.[1];
    if (!usdc || !escrow) {
      throw new Error(`Could not parse USDC and ESCROW addresses from forge output:\n${clean}`);
    }
    log(`  MockUSDC  ${usdc}`);
    log(`  SICEscrow ${escrow}`);

    const demoEnv = {
      ...process.env,
      SIC_RPC_URL: rpcUrl,
      SIC_ESCROW_ADDRESS: escrow,
      SIC_USDC_ADDRESS: usdc,
      SIC_POSTER_PRIVATE_KEY: ANVIL_POSTER_KEY,
      SIC_WORKER_PRIVATE_KEY: ANVIL_WORKER_KEY,
      SIC_AGENTKIT_ALLOW_WRITES: "true",
      SIC_AGENTKIT_MAX_TASK_USDC: process.env.SIC_DEMO_AMOUNT_USDC || "5",
      SIC_DEMO_AMOUNT_USDC: process.env.SIC_DEMO_AMOUNT_USDC || "5",
      SIC_DEMO_EXECUTE: "true",
    };
    // The local demo must never consider Base mainnet enabled, even if the
    // caller's shell had SIC_MAINNET=true set for another run.
    delete demoEnv.SIC_MAINNET;

    const demoJs = path.join(root, "dist", "demo.js");
    if (!existsSync(demoJs)) throw new Error("Build output is missing. Run `npm run build` first.");

    log("");
    await runStreaming(process.execPath, [demoJs, "--execute"], {
      cwd: root,
      env: demoEnv,
    });
  } finally {
    stopAnvil();
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});
