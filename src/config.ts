/**
 * Configuration of the wallet CLI: the network from the command line, the two addresses from the registry package
 * or the environment, and two more values from the environment.
 *
 *   --network <name> the network the CLI runs for: mainnet, testnet or devnet; mainnet when the option is left out.
 *                    It is the one thing the CLI states about the chain: it is registered with the SDK once at start
 *                    (configureNetwork), which works out the chain id, the protocol version and the signature
 *                    scheme from it, and it is written into a new wallet file. Nothing of it is learned from the
 *                    mirror
 *   READ_URL         a read mirror's public API: every read (status, balance, sequence, history, transaction,
 *                    contract) goes there, so that no read reaches the node
 *   NODE_URL         the Accountable Node's public API (rest.publicPort); it receives signed transactions, the
 *                    multisig requests and the faucet request
 *   CHAIN_ID         optional, the chain of the network when it is not the first one: a network can have a
 *                    second chain for developers and testers. The SDK refuses one that is not the network's
 *   WALLET_DATA_DIR  where wallet.json lives. When it is not set the folder follows from the network:
 *                    <home>/.streembit/wallet for mainnet, and the folder of the network's name under it for
 *                    testnet and devnet, so the wallet of a test network is never the mainnet wallet. A folder
 *                    the user sets is used as given, on every network
 *
 * The two addresses are published per network and chain in the streembit-blockchain-registry package, the central
 * configuration of the network (client-settings/<network>.json), and the CLI takes them from the installed package:
 * a user sets none. READ_URL and NODE_URL, when set, are used instead of the published address, each on its own. On
 * a network or chain the registry publishes no addresses for, both must be set, and the CLI refuses to start without.
 *
 * No node config file, no identity: the wallet is a client of the API and nothing else.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { configuredNetwork, configuredChainId } from 'streembit-bc-sdk';
import { NETWORKS } from 'streembit-bc-types';
import type { NetworkName } from 'streembit-bc-types';

// The network of a user who states none
const DEFAULT_NETWORK: NetworkName = 'mainnet';

// The option that names the network, anywhere on the command line: --network <name> or --network=<name>
const NETWORK_OPTION = '--network';

// The package that publishes the addresses of each network, and the folder of its client settings files
const REGISTRY_PACKAGE = 'streembit-blockchain-registry';
const CLIENT_SETTINGS_FOLDER = 'client-settings';

/** The addresses the registry publishes for one chain of a network */
interface ClientSettings {
    nodeUrl: string;
    readUrl: string;
}

/** The command line of the process, split into the network the --network option names, when it is given, and every other argument in its order */
function commandLine(): { network: string | undefined; rest: string[] } {
    const args = process.argv.slice(2);
    const rest: string[] = [];
    let network: string | undefined;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === NETWORK_OPTION || args[i].startsWith(`${NETWORK_OPTION}=`)) {
            const value = args[i] === NETWORK_OPTION ? args[++i] : args[i].slice(NETWORK_OPTION.length + 1);
            if (value === undefined || value.trim() === '' || value.startsWith('--')) {
                throw new Error(`${NETWORK_OPTION} needs the name of a network: ${NETWORKS.join(', ')}`);
            }
            network = value.trim();
        } else {
            rest.push(args[i]);
        }
    }
    return { network, rest };
}

/** The arguments of the command line without the --network option: the command and its own arguments, or none for the interactive shell */
export function CommandLine(): string[] {
    return commandLine().rest;
}

/** The network the CLI runs for: the one --network names, mainnet when the option is left out. A name that is not a network is refused by the SDK when the network is registered at start, and by createWalletFile */
export function Network(): NetworkName {
    return (commandLine().network || DEFAULT_NETWORK) as NetworkName;
}

/** The chain of the network, CHAIN_ID, or undefined when it is not set: the SDK then takes the first chain of the network. The SDK refuses a chain id that is not one of the network's */
export function ChainId(): number | undefined {
    const configured = (process.env.CHAIN_ID || '').trim();
    if (!configured) {
        return undefined;
    }
    if (!/^\d+$/.test(configured)) {
        throw new Error(`CHAIN_ID must be a whole number, the id of a chain of the network: ${configured}`);
    }
    return Number(configured);
}

/** An address of the registry as the CLI uses it: an http or https URL without a trailing slash; null for anything else */
function publishedUrl(value: unknown): string | null {
    if (typeof value !== 'string') {
        return null;
    }
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? value.trim().replace(/\/+$/, '') : null;
    } catch {
        return null;
    }
}

/**
 * The addresses the installed registry package publishes for the network and the chain the CLI registered with the
 * SDK at start, or null when it publishes none: no client settings file for the network, or no entry for the chain.
 * A file that names another network, or an entry without the two addresses, is an error: a wrong address is never used.
 */
function clientSettings(): ClientSettings | null {
    const network = configuredNetwork();
    let filePath: string;
    try {
        filePath = require.resolve(`${REGISTRY_PACKAGE}/${CLIENT_SETTINGS_FOLDER}/${network}.json`);
    } catch {
        return null;
    }
    const file = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { network?: unknown; chains?: Record<string, { nodeUrl?: unknown; readUrl?: unknown } | undefined> };
    if (file?.network !== network) {
        throw new Error(`The client settings file ${network}.json of the ${REGISTRY_PACKAGE} package names the network "${String(file?.network)}"`);
    }
    const entry = file.chains?.[String(configuredChainId())];
    if (!entry) {
        return null;
    }
    const nodeUrl = publishedUrl(entry.nodeUrl);
    const readUrl = publishedUrl(entry.readUrl);
    if (!nodeUrl || !readUrl) {
        throw new Error(`The client settings of ${network}, chain ${configuredChainId()}, in the ${REGISTRY_PACKAGE} package must hold nodeUrl and readUrl, each an http or https address`);
    }
    return { nodeUrl, readUrl };
}

/** What the user is told when an address is neither set nor published: the network has no published addresses, and both variables are needed */
function noAddressMessage(): string {
    return `No addresses are published for ${configuredNetwork() || Network()}${configuredChainId() ? `, chain ${configuredChainId()}` : ''}. Set READ_URL to the public API of a read mirror and NODE_URL to the public API of the Accountable Node.`;
}

/** An address the user set in the environment, without a trailing slash; an empty string when the variable is not set */
function environmentUrl(name: 'READ_URL' | 'NODE_URL'): string {
    return (process.env[name] || '').trim().replace(/\/+$/, '');
}

/** The Accountable Node's address: NODE_URL when it is set, otherwise the address the registry publishes for the network and chain. The CLI does not run without one */
export function NodeUrl(): string {
    const configured = environmentUrl('NODE_URL');
    if (configured) {
        return configured;
    }
    const published = clientSettings();
    if (!published) {
        throw new Error(noAddressMessage());
    }
    return published.nodeUrl;
}

/** The read mirror's address: READ_URL when it is set, otherwise the address the registry publishes for the network and chain. The CLI does not run without one: every read goes to the mirror, never to the Accountable Node */
export function ReadUrl(): string {
    const configured = environmentUrl('READ_URL');
    if (configured) {
        return configured;
    }
    const published = clientSettings();
    if (!published) {
        throw new Error(noAddressMessage());
    }
    return published.readUrl;
}

/**
 * The folder of the wallet file. WALLET_DATA_DIR when it is set, exactly as given, on every network: it is the
 * user's own choice. Otherwise <home>/.streembit/wallet for mainnet, and the folder named after the network under
 * it for every other network: a test network has its own wallet file, with its own recovery phrase, and the
 * backups and copies of it beside it.
 */
export function DataDir(): string {
    const configured = process.env.WALLET_DATA_DIR;
    if (configured) {
        return path.resolve(process.cwd(), configured);
    }
    const mainnetDir = path.join(os.homedir(), '.streembit', 'wallet');
    const network = Network();
    return network === DEFAULT_NETWORK ? mainnetDir : path.join(mainnetDir, network);
}

/** Path of the wallet file inside the data directory */
export function WalletPath(): string {
    return path.join(DataDir(), 'wallet.json');
}
