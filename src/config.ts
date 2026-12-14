/**
 * Configuration of the wallet CLI: five values, read from the environment with defaults.
 *
 *   NODE_URL         the Accountable Node's public API (rest.publicPort), default http://127.0.0.1:8080;
 *                    it receives signed transactions, the multisig requests and the faucet request
 *   READ_URL         required, a read mirror's public API: every read (status, balance, sequence, history,
 *                    transaction, contract) goes there; the CLI refuses to start without it, so that no read
 *                    reaches the node
 *   NETWORK          the network the CLI runs for: mainnet, testnet or devnet; mainnet when not set. It is the
 *                    one thing the CLI states about the chain: it is registered with the SDK once at start
 *                    (configureNetwork), which works out the chain id, the protocol version and the signature
 *                    scheme from it, and it is written into a new wallet file. Nothing of it is learned from
 *                    the mirror
 *   CHAIN_ID         optional, the chain of the network when it is not the first one: a network can have a
 *                    second chain for developers and testers. The SDK refuses one that is not the network's
 *   WALLET_DATA_DIR  where wallet.json lives, default <home>/.streembit/wallet
 *
 * No node config file, no identity: the wallet is a client of the API and nothing else.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import type { NetworkName } from 'streembit-bc-types';

const DEFAULT_NODE_URL = 'http://127.0.0.1:8080';

// The network of a user who states none
const DEFAULT_NETWORK: NetworkName = 'mainnet';

export function NodeUrl(): string {
    return (process.env.NODE_URL || DEFAULT_NODE_URL).replace(/\/+$/, '');
}

/** The read mirror's address. The CLI does not run without one: every read goes to the mirror, never to the Accountable Node */
export function ReadUrl(): string {
    const configured = (process.env.READ_URL || '').trim().replace(/\/+$/, '');
    if (!configured) {
        throw new Error('READ_URL is not set. Set it to the public API of a read mirror: the CLI reads the chain from the mirror and never from the Accountable Node.');
    }
    return configured;
}

export function DataDir(): string {
    const configured = process.env.WALLET_DATA_DIR;
    if (configured) {
        return path.resolve(process.cwd(), configured);
    }
    return path.join(os.homedir(), '.streembit', 'wallet');
}

/** Path of the wallet file inside the data directory */
export function WalletPath(): string {
    return path.join(DataDir(), 'wallet.json');
}

/** The network the CLI runs for: NETWORK, mainnet when it is not set. A name that is not a network is refused by the SDK when the network is registered at start, and by createWalletFile */
export function Network(): NetworkName {
    const configured = (process.env.NETWORK || '').trim();
    return (configured || DEFAULT_NETWORK) as NetworkName;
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
