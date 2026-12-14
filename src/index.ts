#!/usr/bin/env node
/**
 * Streembit CLI, entry point of the streembit-cli command: the wallet, transactions and chain queries.
 *
 * streembit-cli <command> [args] runs one command and exits; without arguments the interactive shell starts.
 *
 * A client only: no node, no database, no identity. The wallet file is kept under WALLET_DATA_DIR (default
 * <home>/.streembit/wallet). Every read goes to the read mirror, READ_URL, which is required: without it the
 * CLI exits at start. The Accountable Node, NODE_URL (default http://127.0.0.1:8080), receives signed
 * transactions and the multisig requests, which it alone keeps. The network is stated by NETWORK (mainnet when not
 * set), with CHAIN_ID for the second chain of a network, and registered with the SDK once at start: the chain id,
 * the protocol version and the signature scheme follow from it, and nothing of them is learned from the mirror.
 * When the mirror does not answer the shell still starts, so a wallet can be opened and shown offline.
 */

import { configureNetwork, configuredNetwork, configuredChainId } from 'streembit-bc-sdk';
import { configureApi, configureReadApi, fetchStatus } from 'streembit-bc-sdk/api';
import { NodeUrl, ReadUrl, DataDir, Network, ChainId } from './config';
import { registerCommand, runCommand, startRepl } from './cli/shell';
import { printLine, printedErrors, EXIT_INTERRUPTED } from './cli/output';
import { helpCommand } from './commands/help';
import { exitCommand } from './commands/exit';
import { walletCommands, describeApiError } from './commands/wallet';
import { multisigCommands } from './commands/multisig';

/** Asks the mirror for its status and returns the line that describes the mirror; a mirror that is unreachable or serves another chain is described, not thrown */
async function readMirrorStatus(): Promise<string> {
    try {
        const status = await fetchStatus();
        return `${ReadUrl()} (${status.network}, chain ${status.chainId}, height ${status.height})`;
    } catch (error) {
        return `${ReadUrl()} (${describeApiError(error)})`;
    }
}

async function main(): Promise<void> {
    // The network of this program, stated once: a name that is not a network, or a chain id that is not the network's, throws and the CLI does not run
    configureNetwork(Network(), ChainId());
    // ReadUrl() throws when READ_URL is not set: the CLI does not run without a read mirror
    configureReadApi(ReadUrl());
    configureApi(NodeUrl());

    registerCommand(helpCommand);
    registerCommand(exitCommand);
    for (const command of [...walletCommands, ...multisigCommands]) {
        registerCommand(command);
    }

    // One-shot mode: streembit-cli <command> [args] runs the command and exits, 0 on success and 1 when it printed an error
    const [command, ...args] = process.argv.slice(2);
    if (command) {
        await runCommand(command === '--help' || command === '-h' ? 'help' : command, args);
        // The exit code is set and the process ends by itself once its output is written. process.exit() would not
        // wait: output to a pipe is written asynchronously on Linux, and a script reading it would get it cut off.
        process.exitCode = printedErrors() > 0 ? 1 : 0;
        return;
    }

    const rule = '='.repeat(70);
    printLine('');
    printLine('Streembit CLI');
    printLine(rule);
    printLine(`Network:        ${configuredNetwork()}, chain ${configuredChainId()}`);
    printLine(`Data directory: ${DataDir()}`);
    printLine(`Read API:       ${await readMirrorStatus()}`);
    printLine(`Node:           ${NodeUrl()} (transaction submission and multisig requests)`);
    printLine(rule);
    printLine("Type 'help' for available commands. Press Ctrl+C or type 'exit' to quit.");
    printLine(rule);

    await startRepl('streembit> ');
}

// An interrupt signal from outside, or Ctrl+C while no prompt has the keyboard: the command that was running is
// abandoned, so the run ends as interrupted, never as a success. Nothing is printed: a script's output stays clean.
process.on('SIGINT', () => {
    process.exit(EXIT_INTERRUPTED);
});

main().catch((error: unknown) => {
    console.error(`Fatal error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
