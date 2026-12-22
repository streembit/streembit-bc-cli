/**
 * The commands that need no prompt, against a fake read mirror and a fake Accountable Node. Every read must
 * reach the mirror, the contract metadata of fetchContract included; the node receives signed transactions
 * and the faucet request only. Anything else the node receives fails the test.
 * The contract addresses by name are cells of the mirror, read through its cell route.
 * The network is devnet: NETWORK is set as a user sets it, and registered with the SDK as the CLI does at its start.
 *
 * The rule of these tests: if a test failed, the fix would be in the CLI's code: arguments, prompts, what is printed, which
 * request goes to the mirror and which to the node. The encryption of the wallet file, the signatures and the rules of
 * accounts and addresses are the SDK's and are tested there. The wallet file is written once with light key derivation
 * settings and opened through the CLI's own path.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server, IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streembit-cli-commands-'));
process.env.WALLET_DATA_DIR = tempDir;
process.env.NETWORK = 'devnet';
delete process.env.CHAIN_ID;

import { configureApi, configureReadApi } from 'streembit-bc-sdk/api';
import { configureNetwork, createWalletFile, deriveFromSeed, seedFromMnemonic, createUserAddress, createContractAddress, createKeyPair, encodePublicKey, encodeSecret, validateAddress, walletSchemeOf, buildTransferTx, signTransaction, computeTxId } from 'streembit-bc-sdk';
import { NSkey, CHAIN_ID, CHAIN_VERSION } from 'streembit-bc-types';
import { AssetId } from 'streembit-bc-types';
import type { Transaction, NetworkName, DetachedSignatures } from 'streembit-bc-types';
import { HDWallet } from '../src/wallet';
import { PassThrough } from 'node:stream';
import { splitArgs, registerCommand, startRepl, askShell } from '../src/cli/shell';
import { promptConfirm, promptPassword, promptPasswordWithRequirements } from '../src/cli/input';
import { parseArgs } from '../src/cli/args';
import { printedErrors } from '../src/cli/output';
import chalk from 'chalk';
import { walletCreateCmd, walletRestoreCmd, walletMnemonicCmd, walletImportCmd, walletPassphraseChangeCmd, walletAddressesCmd, walletNewAddressCmd, walletAddAccountCmd, walletDiscoverCmd, faucetCmd, addressBalanceCmd, getBlockCountCmd, getChainInfoCmd, walletTransactionsCmd, listTransactionsCmd, sendToAddressCmd, walletBalanceCmd, getBestBlockHashCmd, getBlockchainInfoCmd, getBalanceCmd, getNewAddressCmd, validateAddressCmd, getWalletInfoCmd, setLabelCmd, getTransactionCmd, getPublicKeyCmd, getSignatureCmd, getTransactionSignaturesCmd, getContractCmd, getNodeCmd, getValidatorCmd, getRewardAddressCmd, getGovernanceCmd, getMintRulesCmd, mintInfoCmd, contractCallSendCmd, backupWalletCmd, getAddressCmd, walletCommands } from '../src/commands/wallet';

// The printed lines are compared as text: the colour of an error line is turned off, so that the tests give the same result at a terminal, where it is on
chalk.level = 0;

// The network of the tests, registered before the first contract address is made: a contract address holds the chain id of the registered network
configureNetwork('devnet');
/** The scheme of a new wallet, as the SDK gives it: the one scheme the protocol version signs with */
const WALLET_SCHEME = walletSchemeOf();

/** The BIP-39 test phrase of 24 words */
const MNEMONIC = `${'abandon '.repeat(23)}art`;
const PASSWORD = 'Wallet-File#2026';
/** The address of an account and address index of the wallet, derived by the SDK with the scheme of a new wallet */
const addressOf = (accountIndex: number, addressIndex: number): string => deriveFromSeed(seedFromMnemonic(MNEMONIC), WALLET_SCHEME, accountIndex, addressIndex).address;
const ADDRESS0 = addressOf(0, 0);
// The keys below are in no wallet
const OTHER_KEY = createKeyPair(WALLET_SCHEME);
const OTHER = createUserAddress(OTHER_KEY);
const CONTRACT = createContractAddress('dist/node/smart-contracts/demo.js', createKeyPair(WALLET_SCHEME));
// A key that is in no wallet, as the registered key of a node, with its address; the mirror gives the address a balance.
// A person handles it as two strings: the public key string (P...) and the secret string (S...)
const NODE_KEY = createKeyPair(WALLET_SCHEME);
const NODE_KEY_ADDRESS = createUserAddress(NODE_KEY);
const NODE_PUBLIC = encodePublicKey(NODE_KEY);
const NODE_SECRET = encodeSecret(NODE_KEY);
// The cells of the fake mirror: a contract registered by name, and a name cell that holds no contract address
const CONTRACT_NAME = 'validator_v1';
const BROKEN_NAME = 'broken_v1';
const TXID = 'a'.repeat(64);
const SUBMITTED_TXID = 'c'.repeat(64);

let server: Server;
let node: Server;
let nodeRequests: string[] = [];
// What the fake node accepted: the transaction of each submission and, at the same index, the public keys and signatures sent beside it
let submitted: Array<Record<string, unknown>> = [];
let submittedDetached: DetachedSignatures[] = [];
// The chain id the fake mirror reports, the requests it received, and how the fake node answers the faucet route with the bodies it received there
let mirrorChainId: number = CHAIN_ID.DEVNET_1;
let mirrorRequests: string[] = [];
// A transfer in a block of the fake mirror, signed by NODE_KEY as signTransaction signs: its id, the transaction with its compact signature, the address and the signature hash
// that signature names, and the public key and the signature entries sent beside it. Made once, before the tests
let chainTx: { txid: string; transaction: Transaction; detached: DetachedSignatures; signatureHash: string };
// The fake mirror answers the three signature reads with content that is not what was asked: another key, other entries, another amount
let mirrorTampers = false;
// Accounts a test adds to the fake mirror, by address; address 0 of the wallet and the node key hold 2 SBRIT at sequence 1, every other address is unseen
const mirrorAccounts = new Map<string, { balance: string; sequence: number }>();
type FaucetAnswer = 'included' | 'pending' | 'mainnet' | 'validator' | 'funded' | 'empty' | 'rejected';
let faucetAnswer: FaucetAnswer = 'included';
let faucetBodies: string[] = [];
const FAUCET_TXID = 'd'.repeat(64);
// The wallet history of the fake mirror: the page each cursor answers ('first' without one), the bodies of the
// queries it received, and whether it answers with an error
type HistoryPage = { transactions: Array<Record<string, unknown>>; next: string | null };
type HistoryQuery = { addresses: string[]; limit: number; before?: string };
let historyPages: Record<string, HistoryPage> = {};
let historyQueries: HistoryQuery[] = [];
let historyFails = false;
let lines: string[] = [];
let errors: string[] = [];
const originalLog = console.log;
const originalError = console.error;

function handle(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url || '';
    mirrorRequests.push(`${req.method} ${url}`);
    const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    // The history of a whole wallet: a read sent as a POST, answered a page at a time by the cursor in before
    if (req.method === 'POST' && url === '/api/v1/transactions/query') {
        let text = '';
        req.on('data', chunk => { text += chunk; });
        req.on('end', () => {
            const query = JSON.parse(text) as HistoryQuery;
            historyQueries.push(query);
            if (historyFails) return reply(500, { error: 'ERR_INTERNAL', message: 'The mirror database is not available' });
            const page = historyPages[query.before ?? 'first'];
            if (!page) return reply(400, { error: 'ERR_INVALID_PARAMS', message: `Unknown cursor ${query.before}` });
            reply(200, { ...page, height: 42 });
        });
        return;
    }
    // The list read of the mirror: one entry per address asked, in the order asked, an unseen address as balance 0 and sequence 0
    if (req.method === 'POST' && url === '/api/v1/accounts/query') {
        let text = '';
        req.on('data', chunk => { text += chunk; });
        req.on('end', () => {
            const asked = (JSON.parse(text) as { addresses: string[] }).addresses;
            reply(200, { accounts: asked.map(address => ({ address, ...(mirrorAccounts.get(address) ?? (address === ADDRESS0 || address === NODE_KEY_ADDRESS ? { balance: '2', sequence: 1 } : { balance: '0', sequence: 0 })) })), height: 42 });
        });
        return;
    }
    if (url === '/api/v1/mint') return reply(200, mintAnswer);
    if (url === '/api/v1/status') return reply(200, { chainId: mirrorChainId, version: CHAIN_VERSION.V1, network: 'devnet', height: 42, tip: 'ab'.repeat(32) });
    // The mirror's three signature reads: the public key of an address, the signature entries of a signature hash, and a transaction with its signers
    if (url === `/api/v1/accounts/${NODE_KEY_ADDRESS}/publickey`) return reply(200, { address: NODE_KEY_ADDRESS, publicKey: mirrorTampers ? { keysource: 'key', publickey: OTHER_KEY.publickey, scheme: OTHER_KEY.scheme } : chainTx.detached.publicKeys[NODE_KEY_ADDRESS], blockCount: 3 });
    if (url.startsWith('/api/v1/accounts/') && url.endsWith('/publickey')) return reply(404, { error: 'ERR_KEY_NOT_FOUND', message: 'Public key not found', details: { height: 42 } });
    if (url === `/api/v1/signatures/${chainTx.signatureHash}`) return reply(200, { hash: chainTx.signatureHash, signature: mirrorTampers ? [...chainTx.detached.signatures[chainTx.signatureHash]].reverse() : chainTx.detached.signatures[chainTx.signatureHash], blockCount: 9 });
    if (url.startsWith('/api/v1/signatures/')) return reply(404, { error: 'ERR_KEY_NOT_FOUND', message: 'Signatures not found', details: { height: 42 } });
    if (url === `/api/v1/transactions/${chainTx.txid}/signatures`) return reply(200, { txid: chainTx.txid, blockCount: 9, position: 2, transaction: mirrorTampers ? { ...chainTx.transaction, amount: '900' } : chainTx.transaction, signers: [{ address: NODE_KEY_ADDRESS, publicKey: chainTx.detached.publicKeys[NODE_KEY_ADDRESS], signatureHash: chainTx.signatureHash, signature: chainTx.detached.signatures[chainTx.signatureHash] }] });
    const added = url.startsWith('/api/v1/accounts/') ? mirrorAccounts.get(decodeURIComponent(url.slice('/api/v1/accounts/'.length))) : undefined;
    if (added) return reply(200, { address: decodeURIComponent(url.slice('/api/v1/accounts/'.length)), ...added });
    if (url === `/api/v1/accounts/${ADDRESS0}`) return reply(200, { address: ADDRESS0, balance: '2', sequence: 1 });
    if (url === `/api/v1/accounts/${NODE_KEY_ADDRESS}`) return reply(200, { address: NODE_KEY_ADDRESS, balance: '2', sequence: 1 });
    // The mirror's cell route: the text of the cell, or 404 with the height while the mirror does not have the cell
    if (url === `/api/v1/cell?key=${encodeURIComponent(NSkey.contractByName(CONTRACT_NAME))}`) return reply(200, { key: NSkey.contractByName(CONTRACT_NAME), value: CONTRACT, height: 42 });
    if (url === `/api/v1/cell?key=${encodeURIComponent(NSkey.contractByName(BROKEN_NAME))}`) return reply(200, { key: NSkey.contractByName(BROKEN_NAME), value: 'not an address', height: 42 });
    if (url.startsWith('/api/v1/cell?key=') && ruleCells.has(decodeURIComponent(url.slice('/api/v1/cell?key='.length)))) {
        const key = decodeURIComponent(url.slice('/api/v1/cell?key='.length));
        return reply(200, { key, value: ruleCells.get(key), height: 42 });
    }
    if (url.startsWith('/api/v1/cell?key=')) return reply(404, { error: 'ERR_KEY_NOT_FOUND', message: 'Cell not found', details: { height: 42 } });
    if (url === `/api/v1/transactions/${TXID}`) return reply(200, { txid: TXID, type: 'transfer', from: OTHER, to: ADDRESS0, amount: '2', asset: 'SBRIT', timestamp: 1760700000123, blockCount: 7, position: 0, fee: { amount: '0.01', asset: 'SBRIT' } });
    // A mint: a transaction that paid no fee, so its record has none
    if (url === `/api/v1/transactions/${'c'.repeat(64)}`) return reply(200, { txid: 'c'.repeat(64), type: 'mint', from: OTHER, to: ADDRESS0, amount: '5', asset: 'SBRIT', timestamp: 1760700000123, blockCount: 1, position: 0 });
    if (url === `/api/v1/contracts/${CONTRACT}`) return reply(200, { cid: CONTRACT, codeHash: '1'.repeat(64), sandboxHash: '2'.repeat(64), location: 'file_system' });
    if (url.startsWith('/api/v1/transactions/')) return reply(404, { error: 'ERR_KEY_NOT_FOUND', message: 'Transaction not found', details: { txid: url.slice('/api/v1/transactions/'.length), height: 42 } });
    if (url.startsWith('/api/v1/accounts/')) return reply(200, { address: decodeURIComponent(url.slice('/api/v1/accounts/'.length)), balance: '0', sequence: 0 });
    reply(404, { error: 'ERR_KEY_NOT_FOUND', message: 'not found' });
}

/** The fake node: it accepts a transaction with sequence 3 only, so every submission also takes the retry with the sequence the node names */
function handleNode(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url || '';
    nodeRequests.push(`${req.method} ${url}`);
    const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
        if (req.method === 'POST' && url === '/api/v1/transactions') {
            // The body is the submission: the transaction with the public keys and signatures of its signers beside it. A transaction sent alone is refused, as the node refuses it
            const submission = JSON.parse(text) as { transaction?: Record<string, unknown>; detached?: DetachedSignatures };
            const tx = submission.transaction;
            if (!tx || !submission.detached) return reply(400, { error: 'ERR_INVALID_TRANSACTION', message: 'Request body must carry the transaction object', details: { field: 'transaction' } });
            if (tx.sequence !== 3) return reply(400, { error: 'ERR_INVALID_SEQUENCE', message: `Transaction carries sequence ${tx.sequence}, the chain expects 3`, details: { field: 'sequence', expected: 3 } });
            submitted.push(tx);
            submittedDetached.push(submission.detached);
            return reply(200, { txid: SUBMITTED_TXID, status: 'included' });
        }
        if (req.method === 'POST' && url === '/api/v1/faucet') {
            // The answers of the Accountable Node's faucet route (handleFaucet in the blockchain repository)
            faucetBodies.push(text);
            const address = (JSON.parse(text) as { address?: string }).address;
            if (faucetAnswer === 'pending') return reply(202, { txid: FAUCET_TXID, status: 'pending', amount: '0.5' });
            if (faucetAnswer === 'mainnet') return reply(403, { error: 'ERR_FORBIDDEN', message: 'The faucet is not available on mainnet', details: { network: 'mainnet' } });
            if (faucetAnswer === 'validator') return reply(403, { error: 'ERR_FORBIDDEN', message: 'The faucet is served by the Accountable Node only', details: { field: 'node' } });
            if (faucetAnswer === 'funded') return reply(400, { error: 'ERR_INVALID_TRANSACTION', message: `Address ${address} already holds 0.5 SBRIT or more`, details: { field: 'address', limit: '0.5' } });
            if (faucetAnswer === 'empty') return reply(400, { error: 'ERR_INSUFFICIENT_BALANCE', message: 'The faucet holds less than 0.51 SBRIT; try again later', details: { field: 'faucet', required: '0.51' } });
            if (faucetAnswer === 'rejected') return reply(400, { error: 'ERR_INVALID_TRANSACTION', message: 'Faucet transfer rejected', details: { txid: FAUCET_TXID } });
            return reply(200, { txid: FAUCET_TXID, status: 'included', amount: '0.5' });
        }
        reply(404, { error: 'ERR_KEY_NOT_FOUND', message: 'not found' });
    });
}

function port(of: Server): number {
    const address = of.address();
    if (!address || typeof address === 'string') throw new Error('server has no port');
    return address.port;
}

function output(): string {
    return lines.join('\n');
}

// What the mirror answers on its mint route
let mintAnswer: Record<string, unknown> = {};
// The governance and mint rules cells, the participants' records and their reward addresses the fake mirror holds, by key; a test sets what its case needs
const ruleCells = new Map<string, unknown>();

describe('Wallet commands', () => {
    before(async () => {
        server = createServer(handle);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        node = createServer(handleNode);
        await new Promise<void>(resolve => node.listen(0, '127.0.0.1', resolve));
        configureReadApi(`http://127.0.0.1:${port(server)}`);
        configureApi(`http://127.0.0.1:${port(node)}`);
        // The wallet file of the tests: written once with light key derivation settings, which the file carries, and opened as the CLI opens any wallet file
        fs.writeFileSync(path.join(tempDir, 'wallet.json'), JSON.stringify(await createWalletFile(MNEMONIC, PASSWORD, { network: 'devnet', scheme: WALLET_SCHEME, metadata: {}, kdfParams: { N: 16, r: 1, p: 1, dkLen: 32 } })));
        await HDWallet.initialize(PASSWORD);
        const signed = await signTransaction(buildTransferTx({ from: NODE_KEY_ADDRESS, to: OTHER, amount: '1.5', asset: AssetId.SBRIT, sequence: 1 }), [NODE_KEY]);
        chainTx = { txid: computeTxId(signed.transaction), transaction: signed.transaction, detached: signed.detached, signatureHash: signed.transaction.signature[0].signature[0] };
        console.log = (message?: unknown) => { lines.push(String(message)); };
        console.error = (message?: unknown) => { errors.push(String(message)); };
    });

    after(async () => {
        console.log = originalLog;
        console.error = originalError;
        await new Promise<void>(resolve => server.close(() => resolve()));
        await new Promise<void>(resolve => node.close(() => resolve()));
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function reset(): void {
        lines = [];
        errors = [];
        nodeRequests = [];
        submitted = [];
        submittedDetached = [];
        mirrorRequests = [];
        faucetBodies = [];
        historyQueries = [];
    }

    /**
     * Run the faucet command once, with the network the CLI is registered for and the answer the node gives.
     * @returns The number of errors the command printed: a one-shot run exits with code 1 when it is above zero, with 0 otherwise
     */
    async function runFaucet(args: string[], network: NetworkName = 'devnet', answer: FaucetAnswer = 'included'): Promise<number> {
        reset();
        configureNetwork(network);
        faucetAnswer = answer;
        const before = printedErrors();
        try {
            await faucetCmd.handler(args);
        } finally {
            configureNetwork('devnet');
            faucetAnswer = 'included';
        }
        return printedErrors() - before;
    }

    it('splits and parses arguments like the node CLI, including --flag=value', () => {
        assert.deepEqual(splitArgs(`sendtoaddress ${ADDRESS0} ${OTHER} SBRIT "1.5"`), ['sendtoaddress', ADDRESS0, OTHER, 'SBRIT', '1.5']);
        const parsed = parseArgs(['0', '--count=5', '--label', 'rent', '--flag']);
        assert.deepEqual(parsed.positional, ['0']);
        assert.deepEqual([...parsed.options], [['count', '5'], ['label', 'rent'], ['flag', 'true']]);
    });

    it('an answer typed at a prompt inside the shell goes to the prompt alone, not to the shell as a command', async () => {
        reset();
        const typed = new PassThrough();
        const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
        const realExit = process.exit;
        let exitCode: unknown = 'not called';
        let exited: () => void = () => undefined;
        const shellClosed = new Promise<void>(resolve => { exited = resolve; });
        Object.defineProperty(process, 'stdin', { value: typed, configurable: true });
        // The shell exits the process when its input ends; the test records the exit instead of taking it
        process.exit = ((code?: number) => { exitCode = code; exited(); }) as typeof process.exit;
        try {
            // The command tells the test when its question is asked and when it is answered, so the test waits on events, not on time
            let asked: () => void = () => undefined;
            let answered: (answer: boolean) => void = () => undefined;
            const questionAsked = new Promise<void>(resolve => { asked = resolve; });
            const questionAnswered = new Promise<boolean>(resolve => { answered = resolve; });
            let runs = 0;
            registerCommand({ name: 'ask-test', summary: 'asks a confirmation', handler: async () => { runs++; const answer = promptConfirm('Sign and send?'); asked(); answered(await answer); } });
            await startRepl('test> ');
            typed.write('ask-test\n');
            await questionAsked;
            typed.write('y\n');
            assert.equal(await questionAnswered, true);
            assert.deepEqual(errors, []);

            // The shell is still running: a second question goes through it as well
            const second = askShell('still running? ');
            assert.notEqual(second, null);
            typed.write('ok\n');
            assert.equal(await second, 'ok');
            assert.deepEqual(errors, []);

            // The answers are not in the shell's history: the up arrow brings back the command, which runs a second time
            typed.write('\u001b[A');
            typed.write('\n');
            for (let waited = 0; runs < 2 && errors.length === 0 && waited < 2000; waited += 5) {
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            assert.deepEqual(errors, []);
            assert.equal(runs, 2);
            typed.write('n\n');
        } finally {
            // Close the shell the way a person does, by ending its input, so that nothing of it is left for the tests that follow
            typed.end();
            await shellClosed;
            process.exit = realExit;
            if (realStdin) Object.defineProperty(process, 'stdin', realStdin);
        }
        assert.equal(exitCode, 0);
        assert.equal(askShell('closed?'), null);
        assert.match(output(), /Goodbye!/);
    });

    it('the hidden password prompt takes a pasted password in full, any alphabet, and handles backspace and keys inside a chunk', async () => {
        const typed = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (mode: boolean) => void };
        typed.isTTY = true;
        typed.isRaw = false;
        typed.setRawMode = () => undefined;
        const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
        const realWrite = process.stdout.write;
        Object.defineProperty(process, 'stdin', { value: typed, configurable: true });
        // What the prompt writes is recorded and still written: standard output also carries the test runner's own report, which must not be swallowed
        let echoed = '';
        process.stdout.write = ((...args: Parameters<typeof process.stdout.write>) => {
            if (typeof args[0] === 'string') echoed += args[0];
            return realWrite.apply(process.stdout, args);
        }) as typeof process.stdout.write;
        const ask = async (chunks: Array<string | Buffer>): Promise<string> => {
            const answer = promptPassword('Password: ');
            for (const chunk of chunks) typed.write(chunk);
            return answer;
        };
        try {
            assert.equal(await ask(['Wallet-File#2026\r\n']), 'Wallet-File#2026');
            // The password itself is never written: the prompt, one star per character and the line end
            assert.equal(echoed, `Password: ${'*'.repeat(16)}\n`);
            assert.equal(await ask(['W', 'a', 'l', '\r']), 'Wal');
            assert.equal(await ask(['Jelszó-Árvíz#2026\r']), 'Jelszó-Árvíz#2026');
            const split = Buffer.from('é', 'utf8');
            assert.equal(await ask([split.subarray(0, 1), split.subarray(1), '\r']), 'é');
            assert.equal(await ask(['abé', '\u007f', '\u007fc\r']), 'ac');
            assert.equal(await ask(['ab', '\u001b[A', '\tc\u001b[3~d\r']), 'abcd');
            // An escape sequence split across chunks at every boundary leaves nothing of itself in the password
            assert.equal(await ask(['ab', '\u001b', '[A', 'c\r']), 'abc');
            assert.equal(await ask(['ab\u001b[', 'Ac\r']), 'abc');
            assert.equal(await ask(['ab\u001b[1', ';5', 'Cc\r']), 'abc');
            assert.equal(await ask(['ab\u001b', 'O', 'Pc\r']), 'abc');
            assert.equal(await ask(['ab\u001b[15', '~c[A]\r']), 'abc[A]');
            // The Esc key alone: what is typed after the sequence time has passed is password again
            const slow = promptPassword('Password: ');
            typed.write('ab\u001b');
            await new Promise(resolve => setTimeout(resolve, 600));
            typed.write('[Ac\r');
            assert.equal(await slow, 'ab[Ac');
        } finally {
            process.stdout.write = realWrite;
            if (realStdin) Object.defineProperty(process, 'stdin', realStdin);
        }
    });

    /**
     * Run an action with a terminal in place of standard input. What the action writes to standard output is recorded and still
     * written. A line is typed only after the prompt it answers was written, so no key is typed before its prompt listens.
     * With screen, standard output counts as a terminal too for the length of the action, as wallet-create asks for.
     */
    async function atTerminal<T>(action: (type: (prompt: string, line: string) => Promise<void>, shown: () => string) => Promise<T>, screen: boolean = false): Promise<T> {
        const typed = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (mode: boolean) => void };
        typed.isTTY = true;
        typed.isRaw = false;
        typed.setRawMode = () => undefined;
        const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
        const realWrite = process.stdout.write;
        const realScreen = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
        Object.defineProperty(process, 'stdin', { value: typed, configurable: true });
        if (screen) Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true });
        let written = '';
        let answeredUpTo = 0;
        process.stdout.write = ((...args: Parameters<typeof process.stdout.write>) => {
            if (typeof args[0] === 'string') written += args[0];
            return realWrite.apply(process.stdout, args);
        }) as typeof process.stdout.write;
        const type = async (prompt: string, line: string): Promise<void> => {
            let at = written.indexOf(prompt, answeredUpTo);
            for (let waited = 0; at < 0 && waited < 3000; waited += 5) {
                await new Promise(resolve => setTimeout(resolve, 5));
                at = written.indexOf(prompt, answeredUpTo);
            }
            assert.ok(at >= 0, `the prompt "${prompt}" was not shown`);
            answeredUpTo = at + prompt.length;
            typed.write(`${line}\r`);
        };
        try {
            return await action(type, () => written);
        } finally {
            process.stdout.write = realWrite;
            if (screen) {
                if (realScreen) Object.defineProperty(process.stdout, 'isTTY', realScreen); else delete (process.stdout as { isTTY?: boolean }).isTTY;
            }
            if (realStdin) Object.defineProperty(process, 'stdin', realStdin);
        }
    }

    it('the new-password prompt asks again after a password the rule refuses and after a confirmation that differs, and returns the confirmed password', async () => {
        reset();
        const password = await atTerminal(async type => {
            const answer = promptPasswordWithRequirements('Confirm new password: ');
            // Refused by the password rule: its message is printed and the password is asked again
            await type('Enter password: ', 'weak');
            await type('Enter password: ', 'Good-Password#2026');
            // The confirmation differs: the whole entry is asked again
            await type('Confirm new password: ', 'Other-Password#2026');
            await type('Enter password: ', 'Good-Password#2026');
            await type('Confirm new password: ', 'Good-Password#2026');
            return answer;
        });
        assert.equal(password, 'Good-Password#2026');
        assert.equal(errors.length, 2);
        assert.notEqual(errors[0], 'Error: Passwords do not match');
        assert.equal(errors[1], 'Error: Passwords do not match');
        assert.ok(lines.includes('\nPassword requirements:'));
        assert.equal([...lines, ...errors].join('\n').includes('Good-Password#2026'), false);
    });

    it('the commands that take a typed secret are refused without a terminal, and walletpassphrasechange names a missing wallet file before it asks anything', async () => {
        const before = fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8');
        for (const [command, args, message] of [
            [walletCreateCmd, [], 'wallet-create needs a terminal: the recovery phrase is shown and the password is typed there.'],
            [walletRestoreCmd, [], 'wallet-restore needs a terminal: the recovery phrase and the password are typed there.'],
            [walletMnemonicCmd, [], 'wallet-mnemonic needs a terminal: the recovery phrase is shown there and the password is typed.'],
            [walletImportCmd, [path.join(tempDir, 'backup.json')], 'wallet-import needs a terminal: the password of the backup is typed there.'],
            [walletPassphraseChangeCmd, [], 'walletpassphrasechange needs a terminal: the current and the new password are typed there.']
        ] as Array<[typeof walletCreateCmd, string[], string]>) {
            reset();
            const errorsBefore = printedErrors();
            await command.handler(args);
            assert.deepEqual(errors, [`Error: ${message}`]);
            assert.equal(printedErrors() - errorsBefore, 1);
            assert.equal(output(), '');
            assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        }
        assert.equal(fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8'), before);

        // At a terminal, in a data directory with no wallet file: the command says so and asks for no password
        const emptyDir = fs.mkdtempSync(path.join(tempDir, 'empty-'));
        process.env.WALLET_DATA_DIR = emptyDir;
        try {
            reset();
            await atTerminal(async () => walletPassphraseChangeCmd.handler([]));
            assert.deepEqual(errors, ['Error: No wallet found. Use wallet-create or wallet-restore first.']);
        } finally {
            process.env.WALLET_DATA_DIR = tempDir;
        }
    });

    it('wallet-create does not show the recovery phrase where the output is not a screen, and leaves the wallet as it is when the replace question is not answered yes', async () => {
        const walletText = (): string => fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8');
        const before = walletText();

        // A terminal to type on, the output going to a file or a pipe
        reset();
        await atTerminal(async () => walletCreateCmd.handler([]));
        assert.deepEqual(errors, ['Error: wallet-create shows the recovery phrase on the terminal only: its output cannot go to a file or a pipe.']);
        assert.equal(output(), '');

        // A wallet file exists: anything but yes cancels, nothing is asked after it, and the open session stays
        reset();
        const written = await atTerminal(async (type, shown) => {
            const run = walletCreateCmd.handler([]);
            await type('Type yes to continue: ', 'no');
            await run;
            return shown();
        }, true);
        assert.deepEqual([lines, errors], [['Wallet creation cancelled'], []]);
        assert.equal(written.includes('Enter password'), false);
        assert.equal(walletText(), before);
        assert.equal(HDWallet.isAuthenticated(), true);
    });

    it('wallet-restore leaves the wallet as it is when the replace question is not answered yes, and stops at a phrase that is not a recovery phrase before it asks for a password', async () => {
        const walletText = (): string => fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8');
        const before = walletText();

        reset();
        await atTerminal(async type => {
            const run = walletRestoreCmd.handler([]);
            await type('Type yes to continue: ', 'n');
            await run;
        });
        assert.deepEqual([lines, errors], [['Wallet restoration cancelled'], []]);
        assert.equal(walletText(), before);

        reset();
        const written = await atTerminal(async (type, shown) => {
            const run = walletRestoreCmd.handler([]);
            await type('Type yes to continue: ', 'yes');
            await type('Enter your mnemonic phrase: ', 'invalid mnemonic phrase');
            await run;
            return shown();
        });
        assert.deepEqual(errors, ['Error: Invalid mnemonic phrase: it must be 24 words of the English BIP-39 word list, in order']);
        assert.equal(output(), '');
        assert.equal(written.includes('Enter password'), false);
        assert.equal(walletText(), before);
        assert.equal(HDWallet.isAuthenticated(), true);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
    });

    it('getblockcount and getchaininfo read the status', async () => {
        reset();
        await getBlockCountCmd.handler([]);
        assert.equal(output(), '42');
        reset();
        await getChainInfoCmd.handler([]);
        assert.match(output(), /Network:\s+devnet/);
        assert.match(output(), new RegExp(`Chain ID:\\s+${CHAIN_ID.DEVNET_1}\n`));
    });

    it('mintinfo prints the minted total and the two mint times of the mirror as date-times, with no slot and no milliseconds, with one request, and takes no argument', async () => {
        reset();
        mintAnswer = { totalMinted: '1400', maxSupply: '10000000', lastSlot: 7, lastMintTime: '2026-11-27T12:21:26.900Z', nextMintTime: '2026-11-27T12:23:26.000Z', intervalMilliSeconds: 120000, height: 42 };
        await mintInfoCmd.handler([]);
        assert.deepEqual(JSON.parse(output()), { totalminted: '1400', maxsupply: '10000000', lastminttime: '2026-11-27T12:21:26.900Z', nextminttime: '2026-11-27T12:23:26.000Z', intervalms: 120000, height: 42 });
        assert.deepEqual(mirrorRequests, ['GET /api/v1/mint']);
        assert.deepEqual(errors, []);
        // Before the first mint and before the mint rules: nothing to show for the times
        reset();
        mintAnswer = { totalMinted: '0', maxSupply: '10000000', lastMintTime: null, nextMintTime: null, intervalMilliSeconds: null, height: 3 };
        await mintInfoCmd.handler([]);
        assert.deepEqual(JSON.parse(output()), { totalminted: '0', maxsupply: '10000000', lastminttime: null, nextminttime: null, intervalms: null, height: 3 });
        reset();
        await mintInfoCmd.handler(['now']);
        assert.deepEqual(errors, ['Error: Usage: mintinfo']);
        assert.deepEqual(mirrorRequests, []);
    });

    it('getgovernance prints the governance rules of the mirror with one request, reports rules that are not there, and takes no argument', async () => {
        reset();
        const rules = { validator: { minimumDepositSBRIT: '1000' }, accountableNode: { jurisdictionWhitelist: ['US', 'UK'] }, publishedAt: 1797896442917 };
        ruleCells.set(NSkey.governanceRules(), rules);
        await getGovernanceCmd.handler([]);
        assert.deepEqual(JSON.parse(output()), rules);
        assert.deepEqual(mirrorRequests, [`GET /api/v1/cell?key=${encodeURIComponent(NSkey.governanceRules())}`]);
        assert.deepEqual(errors, []);
        reset();
        ruleCells.clear();
        await getGovernanceCmd.handler([]);
        assert.deepEqual([lines, errors], [[], ['Error: The governance rules were not found']]);
        reset();
        await getGovernanceCmd.handler(['now']);
        assert.deepEqual(errors, ['Error: Usage: getgovernance']);
        assert.deepEqual(mirrorRequests, []);
    });

    it('getmintrules prints the rules of the version the chain names as current, or of the version given, and refuses a version that is not a number', async () => {
        const first = { amountPerInterval: '100', intervalMilliSeconds: 3600000, accountableNodeShare: 10, validatorShare: 5, policyVersion: 1 };
        const second = { ...first, amountPerInterval: '50', policyVersion: 2 };
        const cellRequest = (key: string): string => `GET /api/v1/cell?key=${encodeURIComponent(key)}`;
        ruleCells.set(NSkey.governanceCurrentMintRules(), '2');
        ruleCells.set(NSkey.governanceMintRules(1), first);
        ruleCells.set(NSkey.governanceMintRules(2), second);
        reset();
        await getMintRulesCmd.handler([]);
        assert.deepEqual(JSON.parse(output()), second);
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.governanceCurrentMintRules()), cellRequest(NSkey.governanceMintRules(2))]);
        assert.deepEqual(errors, []);
        // A version given is read directly: the current version is not asked
        reset();
        await getMintRulesCmd.handler(['1']);
        assert.deepEqual(JSON.parse(output()), first);
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.governanceMintRules(1))]);
        reset();
        await getMintRulesCmd.handler(['3']);
        assert.deepEqual([lines, errors], [[], ['Error: Mint rules version 3 not found']]);
        for (const bad of [['0'], ['one'], ['1.5'], ['1', '2']]) {
            reset();
            await getMintRulesCmd.handler(bad);
            assert.deepEqual(errors, ['Error: Usage: getmintrules [version]']);
            assert.deepEqual(mirrorRequests, []);
        }
        // Before the mint rules are published the chain names no current version
        ruleCells.clear();
        reset();
        await getMintRulesCmd.handler([]);
        assert.deepEqual([lines, errors], [[], ['Error: The chain has no mint rules yet']]);
        // A current cell that holds no version number is reported, and no rules are asked for
        ruleCells.set(NSkey.governanceCurrentMintRules(), 'latest');
        reset();
        await getMintRulesCmd.handler([]);
        assert.deepEqual(errors, [`Error: getmintrules failed: The cell ${NSkey.governanceCurrentMintRules()} does not hold a version number`]);
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.governanceCurrentMintRules())]);
        ruleCells.clear();
    });

    it('getrewardaddress prints the reward address of the one participant named, with one request, and reports an id that has none', async () => {
        const cellRequest = (key: string): string => `GET /api/v1/cell?key=${encodeURIComponent(key)}`;
        ruleCells.set(NSkey.mintRewardAddress('node1'), ADDRESS0);
        ruleCells.set(NSkey.mintRewardAddress('validator1'), OTHER);
        // The address alone, read with the one request that names the id
        reset();
        await getRewardAddressCmd.handler(['validator1']);
        assert.deepEqual([lines, errors], [[OTHER], []]);
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.mintRewardAddress('validator1'))]);
        reset();
        await getRewardAddressCmd.handler(['node1']);
        assert.deepEqual([lines, errors], [[ADDRESS0], []]);
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.mintRewardAddress('node1'))]);
        // An id the mirror has no reward address for: a participant that is not approved yet, or no participant at all
        reset();
        await getRewardAddressCmd.handler(['pending1']);
        assert.deepEqual([lines, errors], [[], ['Error: No mint reward address for pending1: it is not the id of an active Accountable Node or of a validator']]);
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.mintRewardAddress('pending1'))]);
        // The id is required, and only one is taken: nothing is asked of the mirror
        for (const bad of [[], ['node1', 'validator1']]) {
            reset();
            await getRewardAddressCmd.handler(bad);
            assert.deepEqual(errors, ['Error: Usage: getrewardaddress <nodeId|validatorId>']);
            assert.deepEqual(mirrorRequests, []);
        }
        // A reward address cell that holds no address is reported, and nothing is printed
        ruleCells.set(NSkey.mintRewardAddress('validator2'), 'not an address');
        reset();
        await getRewardAddressCmd.handler(['validator2']);
        assert.deepEqual([lines, errors], [[], [`Error: getrewardaddress failed: The cell ${NSkey.mintRewardAddress('validator2')} does not hold an address`]]);
        ruleCells.clear();
    });

    it('getnode and getvalidator print the record with the mint reward address, and without it for a participant that has none', async () => {
        const cellRequest = (key: string): string => `GET /api/v1/cell?key=${encodeURIComponent(key)}`;
        const nodeRecord = { nodeId: 'node1', status: 'ACTIVE', deposit: { depositFrom: OTHER } };
        const validatorRecord = { vid: 'validator1', status: 'ACTIVE' };
        ruleCells.set(NSkey.accountableNodeData('node1'), nodeRecord);
        ruleCells.set(NSkey.validatorData('validator1'), validatorRecord);
        ruleCells.set(NSkey.validatorData('pending1'), { vid: 'pending1', status: 'PENDING' });
        // The address the validator registered from is not what is shown: the reward address is
        ruleCells.set(NSkey.validatorDeposit('validator1'), OTHER);
        ruleCells.set(NSkey.mintRewardAddress('node1'), ADDRESS0);
        ruleCells.set(NSkey.mintRewardAddress('validator1'), ADDRESS0);
        reset();
        await getNodeCmd.handler(['node1']);
        assert.deepEqual(JSON.parse(output()), { ...nodeRecord, rewardaddress: ADDRESS0 });
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.accountableNodeData('node1')), cellRequest(NSkey.mintRewardAddress('node1'))]);
        assert.deepEqual(errors, []);
        reset();
        await getValidatorCmd.handler(['validator1']);
        assert.deepEqual(JSON.parse(output()), { ...validatorRecord, rewardaddress: ADDRESS0 });
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.validatorData('validator1')), cellRequest(NSkey.mintRewardAddress('validator1'))]);
        assert.deepEqual(errors, []);
        reset();
        await getValidatorCmd.handler(['pending1']);
        assert.deepEqual(JSON.parse(output()), { vid: 'pending1', status: 'PENDING' });
        assert.deepEqual(errors, []);
        // A participant the chain has no record of: the reward address is not asked for
        reset();
        await getNodeCmd.handler(['nobody']);
        assert.deepEqual([lines, errors], [[], ['Error: Accountable Node nobody not found']]);
        assert.deepEqual(mirrorRequests, [cellRequest(NSkey.accountableNodeData('nobody'))]);
        ruleCells.clear();
    });

    it('addressbalance answers any address and refuses a bad one', async () => {
        reset();
        await addressBalanceCmd.handler([ADDRESS0]);
        assert.match(output(), /Balance \(SBRIT\): 2/);
        assert.match(output(), /Sequence: 1/);
        reset();
        await addressBalanceCmd.handler(['nope']);
        assert.match(errors.join('\n'), /Invalid Streembit address format/);
        reset();
        await addressBalanceCmd.handler([]);
        assert.match(errors.join('\n'), /Usage: addressbalance/);
    });

    it('wallet-balance and wallet-transactions take an address of the wallet, never an account number or an address index', async () => {
        reset();
        await walletBalanceCmd.handler([]);
        assert.match(output(), /Account 0:\s+2 SBRIT/);
        assert.match(output(), /Total:\s+2 SBRIT/);
        assert.deepEqual(errors, []);
        reset();
        await walletBalanceCmd.handler([ADDRESS0]);
        assert.match(output(), new RegExp(`Address:\\s+${ADDRESS0}`));
        assert.match(output(), /Balance:\s+2 SBRIT/);
        assert.match(output(), /Sequence: 1/);
        // One address is read with the wallet history too, asked for that address alone: the row holds the fee the address paid
        const savedPages = historyPages;
        historyPages = { first: { transactions: [
            { txid: 'b'.repeat(64), type: 'transfer', from: ADDRESS0, to: OTHER, amount: '0.5', asset: 'SBRIT', timestamp: 1760700001000, blockCount: 8, position: 0, fee: { amount: '0.01', asset: 'SBRIT' }, balanceChanges: [{ address: ADDRESS0, role: 'sent', change: '-0.51' }] },
            { txid: 'a'.repeat(64), type: 'transfer', from: OTHER, to: ADDRESS0, amount: '2', asset: 'SBRIT', timestamp: 1760700000000, blockCount: 7, position: 0, fee: { amount: '0.01', asset: 'SBRIT' }, balanceChanges: [{ address: ADDRESS0, role: 'received', change: '2' }] }
        ], next: null } };
        try {
            reset();
            await walletTransactionsCmd.handler([ADDRESS0]);
            assert.deepEqual(errors, []);
            assert.match(output(), new RegExp(`Transactions of ${ADDRESS0}`));
            const rows = lines.filter(line => /^\d{4}-\d\d-\d\d /.test(line));
            assert.equal(rows.length, 2);
            assert.match(rows[0], new RegExp(`\\s0\\s+send\\s+${ADDRESS0}\\s+-0\\.50000000\\s+-0\\.01000000\\s+${'b'.repeat(64)}$`));
            assert.match(rows[1], new RegExp(`\\s0\\s+receive\\s+${ADDRESS0}\\s+2\\.00000000\\s+${'a'.repeat(64)}$`));
            assert.equal(rows[1].includes('-0.01'), false);
            assert.deepEqual(historyQueries, [{ addresses: [ADDRESS0], limit: 20 }]);
            assert.deepEqual(mirrorRequests, ['POST /api/v1/transactions/query']);
        } finally {
            historyPages = savedPages;
        }

        // What was an account number and an address index is refused before any request, and so is an address of another wallet
        for (const [command, args, message] of [
            [walletBalanceCmd, ['0', '0'], /Usage: wallet-balance \[address\]/],
            [walletBalanceCmd, ['0'], /Invalid address: 0/],
            [walletBalanceCmd, [OTHER], /is not in this wallet/],
            [walletTransactionsCmd, ['0', '0'], /Usage: wallet-transactions \[address\] \[--count <n>\]/],
            [walletTransactionsCmd, ['0'], /Invalid address: 0/],
            [walletTransactionsCmd, [OTHER], /is not in this wallet/],
            [walletTransactionsCmd, ['--count', '0'], /--count must be a positive integer/],
            [walletTransactionsCmd, [ADDRESS0, '--count', '1.5'], /--count must be a positive integer/]
        ] as Array<[typeof walletBalanceCmd, string[], RegExp]>) {
            reset();
            await command.handler(args);
            assert.match(errors.join('\n'), message);
            assert.equal(output(), '');
            assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        }
    });

    it('sendtoaddress stops on bad arguments, the wrong asset, an unknown sender and a short balance before any prompt', async () => {
        reset();
        await sendToAddressCmd.handler(['x', OTHER, 'SBRIT', '1']);
        assert.match(errors.join('\n'), /Invalid from address/);
        reset();
        await sendToAddressCmd.handler([ADDRESS0, OTHER, 'GOLD', '1']);
        assert.match(errors.join('\n'), /Asset must be SBRIT/);
        reset();
        await sendToAddressCmd.handler([ADDRESS0, OTHER, 'SBRIT', 'abc']);
        assert.match(errors.join('\n'), /Amount must be/);
        reset();
        await sendToAddressCmd.handler([OTHER, ADDRESS0, 'SBRIT', '1']);
        assert.match(errors.join('\n'), /not in this wallet/);
        reset();
        await sendToAddressCmd.handler([ADDRESS0, OTHER, 'SBRIT', '5']);
        assert.match(errors.join('\n'), /below the amount plus fee of 5.01 SBRIT/);
        reset();
        await sendToAddressCmd.handler([OTHER]);
        assert.match(errors.join('\n'), /Usage: sendtoaddress/);
        reset();
        await sendToAddressCmd.handler([ADDRESS0, OTHER, 'SBRIT', '1', '--from', ADDRESS0]);
        assert.match(errors.join('\n'), /--from cannot be used/);
        reset();
        await sendToAddressCmd.handler([OTHER, '1']);
        assert.match(errors.join('\n'), /No terminal to confirm the transaction on/);
        assert.deepEqual(nodeRequests, []);
    });

    it('the Bitcoin CLI chain commands print a bare value or JSON read from the mirror', async () => {
        reset();
        await getBestBlockHashCmd.handler([]);
        assert.equal(output(), 'ab'.repeat(32));
        reset();
        await getBlockchainInfoCmd.handler([]);
        assert.deepEqual(JSON.parse(output()), { chain: 'devnet', blocks: 42, bestblockhash: 'ab'.repeat(32), chainid: CHAIN_ID.DEVNET_1, version: CHAIN_VERSION.V1 });
        reset();
        await validateAddressCmd.handler([ADDRESS0]);
        assert.deepEqual(JSON.parse(output()), { isvalid: true, address: ADDRESS0, iscontract: false });
        reset();
        await validateAddressCmd.handler([CONTRACT]);
        assert.deepEqual(JSON.parse(output()), { isvalid: true, address: CONTRACT, iscontract: true });
        reset();
        await validateAddressCmd.handler(['nope']);
        assert.deepEqual(JSON.parse(output()), { isvalid: false });
        assert.deepEqual(nodeRequests, []);
    });

    it('gettransaction prints the transaction of the mirror and reports an unknown or malformed id', async () => {
        reset();
        await getTransactionCmd.handler([TXID.toUpperCase()]);
        assert.deepEqual(JSON.parse(output()), { txid: TXID, amount: '2.00000000', fee: '-0.01000000', asset: 'SBRIT', blockheight: 7, time: 1760700000, type: 'transfer', from: OTHER, to: ADDRESS0 });
        // A transaction that paid no fee has no fee field
        reset();
        await getTransactionCmd.handler(['c'.repeat(64)]);
        assert.deepEqual(JSON.parse(output()), { txid: 'c'.repeat(64), amount: '5.00000000', asset: 'SBRIT', blockheight: 1, time: 1760700000, type: 'mint', from: OTHER, to: ADDRESS0 });
        reset();
        await getTransactionCmd.handler(['b'.repeat(64)]);
        assert.match(errors.join('\n'), /was not found on the read mirror/);
        reset();
        await getTransactionCmd.handler(['xyz']);
        assert.match(errors.join('\n'), /64 hexadecimal characters/);
        reset();
        await getTransactionCmd.handler([]);
        assert.match(errors.join('\n'), /Usage: gettransaction/);
        assert.deepEqual(nodeRequests, []);
    });

    it('getpublickey, getsignature and gettransactionsignatures print what the mirror has for an address, a signature hash and a transaction id, each with one request', async () => {
        const publicKey = encodePublicKey(NODE_KEY);
        const entries = chainTx.detached.signatures[chainTx.signatureHash];
        reset();
        await getPublicKeyCmd.handler([NODE_KEY_ADDRESS]);
        assert.deepEqual(JSON.parse(output()), { address: NODE_KEY_ADDRESS, publickey: publicKey, scheme: WALLET_SCHEME, blockheight: 3 });
        assert.deepEqual(mirrorRequests, [`GET /api/v1/accounts/${NODE_KEY_ADDRESS}/publickey`]);
        // A hash and a transaction id typed in upper case are asked in lower case, as the mirror keeps them
        reset();
        await getSignatureCmd.handler([chainTx.signatureHash.toUpperCase()]);
        assert.deepEqual(JSON.parse(output()), { hash: chainTx.signatureHash, signature: entries, blockheight: 9 });
        assert.deepEqual(mirrorRequests, [`GET /api/v1/signatures/${chainTx.signatureHash}`]);
        reset();
        await getTransactionSignaturesCmd.handler([chainTx.txid.toUpperCase()]);
        assert.deepEqual(JSON.parse(output()), { txid: chainTx.txid, blockheight: 9, position: 2, transaction: JSON.parse(JSON.stringify(chainTx.transaction)), signers: [{ address: NODE_KEY_ADDRESS, publickey: publicKey, scheme: WALLET_SCHEME, signaturehash: chainTx.signatureHash, signature: entries }] });
        assert.deepEqual(mirrorRequests, [`GET /api/v1/transactions/${chainTx.txid}/signatures`]);
        assert.deepEqual([errors, nodeRequests], [[], []]);
    });

    it('getpublickey, getsignature and gettransactionsignatures report what the mirror does not have as not found, and stop on a malformed argument before any request', async () => {
        reset();
        await getPublicKeyCmd.handler([OTHER]);
        await getSignatureCmd.handler(['b'.repeat(64)]);
        await getTransactionSignaturesCmd.handler(['b'.repeat(64)]);
        assert.equal(errors.length, 3);
        for (const error of errors) assert.match(error, /was not found on the read mirror/);
        assert.equal(mirrorRequests.length, 3);
        assert.deepEqual(lines, []);
        reset();
        await getPublicKeyCmd.handler(['not-an-address']);
        await getSignatureCmd.handler(['xyz']);
        await getTransactionSignaturesCmd.handler(['a'.repeat(63)]);
        assert.match(errors[0], /Invalid Streembit address format/);
        assert.match(errors[1], /The signature hash must be 64 hexadecimal characters/);
        assert.match(errors[2], /The transaction id must be 64 hexadecimal characters/);
        await getPublicKeyCmd.handler([]);
        await getSignatureCmd.handler([chainTx.signatureHash, 'more']);
        await getTransactionSignaturesCmd.handler([]);
        assert.deepEqual(errors.slice(3).map(error => chalk.reset(error).replace(/^.*Usage: /, 'Usage: ')), ['Usage: getpublickey <address>', 'Usage: getsignature <signature hash>', 'Usage: gettransactionsignatures <txid>']);
        assert.deepEqual([lines, mirrorRequests, nodeRequests], [[], [], []]);
    });

    it('getpublickey, getsignature and gettransactionsignatures print nothing of an answer the SDK refuses: a key of another address, entries of another hash, a transaction of another id', async () => {
        reset();
        mirrorTampers = true;
        try {
            await getPublicKeyCmd.handler([NODE_KEY_ADDRESS]);
            await getSignatureCmd.handler([chainTx.signatureHash]);
            await getTransactionSignaturesCmd.handler([chainTx.txid]);
        } finally {
            mirrorTampers = false;
        }
        assert.match(errors[0], /getpublickey failed: .*does not give the address/);
        assert.match(errors[1], /getsignature failed: .*do not give the signature hash/);
        assert.match(errors[2], /gettransactionsignatures failed: .*whose id is/);
        assert.equal(errors.length, 3);
        assert.deepEqual(lines, []);
    });

    it('the Bitcoin CLI wallet commands answer from the wallet file and the mirror', async () => {
        reset();
        await getBalanceCmd.handler([]);
        assert.equal(output(), '2.00000000');
        reset();
        await getNewAddressCmd.handler(['rent']);
        const fresh = output();
        assert.equal(validateAddress(fresh), true);
        reset();
        await setLabelCmd.handler([fresh, 'cold storage']);
        assert.deepEqual(errors, []);
        assert.equal((await HDWallet.getInstance().listKnownAddresses()).find(known => known.address === fresh)?.label, 'cold storage');
        reset();
        await setLabelCmd.handler([OTHER, 'x']);
        assert.equal(errors.length, 1);
        reset();
        await getWalletInfoCmd.handler([]);
        const info = JSON.parse(output());
        assert.equal(info.network, 'devnet');
        assert.equal(info.walletversion, 1);
        assert.equal(typeof info.addresscount, 'number');
        reset();
        const backup = path.join(tempDir, 'backup.json');
        await backupWalletCmd.handler([backup]);
        assert.match(errors.join('\n'), /^Wallet backup written to /);
        assert.equal(fs.existsSync(backup), true);
        reset();
        await backupWalletCmd.handler([backup]);
        assert.match(errors.join('\n'), /already exists/);
        assert.deepEqual(nodeRequests, []);
    });

    it('sendtoaddress --yes signs, retries with the sequence the node names and prints the bare transaction id', async () => {
        reset();
        await sendToAddressCmd.handler([OTHER, '1', '--yes']);
        assert.equal(output(), SUBMITTED_TXID);
        assert.match(errors.join('\n'), /sent again with sequence 3/);
        assert.deepEqual(nodeRequests, ['POST /api/v1/transactions', 'POST /api/v1/transactions']);
        assert.equal(submitted.length, 1);
        assert.equal(submitted[0].type, 'transfer');
        assert.equal(submitted[0].from, ADDRESS0);
        assert.equal(submitted[0].to, OTHER);
        assert.equal(submitted[0].amount, '1');
        assert.equal(submitted[0].sequence, 3);
        // Built for the chain and the protocol version of the registered network
        assert.deepEqual([submitted[0].chainId, submitted[0].version], [CHAIN_ID.DEVNET_1, CHAIN_VERSION.V1]);
        // Signed with the wallet's key of the sender address: the signature names the address, and the key sent beside the transaction is the wallet's
        const signed = submitted[0] as unknown as Transaction;
        assert.deepEqual(signed.signature.map(sig => [sig.keysource, sig.publickey, sig.signaturesource]), [['location', [ADDRESS0], 'hash']]);
        assert.deepEqual(Object.keys(submittedDetached[0].publicKeys), [ADDRESS0]);
        assert.deepEqual(submittedDetached[0].publicKeys[ADDRESS0].publickey, HDWallet.getInstance().getAccount(0, 0).publickey);
        assert.deepEqual(Object.keys(submittedDetached[0].signatures), signed.signature[0].signature);
        assert.equal(HDWallet.getInstance().getAccount(0, 0).scheme, WALLET_SCHEME);
        reset();
        await sendToAddressCmd.handler([ADDRESS0, OTHER, 'SBRIT', '0.5', '--yes']);
        assert.equal(output(), SUBMITTED_TXID);
        assert.equal(submitted[0].amount, '0.5');
        // The review names the registered network and chain
        reset();
        await sendToAddressCmd.handler([OTHER, '1']);
        assert.ok(lines.includes(`Network:  devnet, chain ${CHAIN_ID.DEVNET_1}`));
        assert.equal(submitted.length, 0);
    });

    it('a transfer and a contract call ask the mirror for its status before they send: with a mirror of another chain nothing reaches the node', async () => {
        mirrorChainId = CHAIN_ID.DEVNET_2;
        try {
            for (const [command, args, failed] of [
                [sendToAddressCmd, [OTHER, '1', '--yes'], 'Failed to send: '],
                [contractCallSendCmd, ['--contract', CONTRACT, '--method', 'register', '--data', '{}', '--yes'], 'Failed to call the contract: ']
            ] as Array<[typeof sendToAddressCmd, string[], string]>) {
                reset();
                await command.handler(args);
                assert.equal(errors.length, 1);
                assert.ok(errors[0].startsWith(`Error: ${failed}`) && errors[0].includes(`chain id ${CHAIN_ID.DEVNET_2}`), errors[0]);
                assert.equal(output(), '');
                assert.ok(mirrorRequests.includes('GET /api/v1/status'));
                assert.deepEqual(nodeRequests, []);
            }
        } finally {
            mirrorChainId = CHAIN_ID.DEVNET_1;
        }
    });

    it('faucet prints the grant as JSON on devnet and on testnet and sends the node one request with the address, and the mirror none', async () => {
        for (const network of ['devnet', 'testnet'] as NetworkName[]) {
            assert.equal(await runFaucet([OTHER], network), 0);
            assert.deepEqual(JSON.parse(output()), { txid: FAUCET_TXID, address: OTHER, amount: '0.5', asset: 'SBRIT', status: 'included' });
            assert.deepEqual(errors, []);
            assert.deepEqual(mirrorRequests, []);
            assert.deepEqual(nodeRequests, ['POST /api/v1/faucet']);
            assert.deepEqual(faucetBodies.map(body => JSON.parse(body)), [{ address: OTHER }]);
        }
    });

    it('faucet without an address opens the wallet and asks for account 0, address 0', async () => {
        assert.equal(await runFaucet([]), 0);
        assert.deepEqual(JSON.parse(output()), { txid: FAUCET_TXID, address: ADDRESS0, amount: '0.5', asset: 'SBRIT', status: 'included' });
        assert.deepEqual(nodeRequests, ['POST /api/v1/faucet']);
        assert.deepEqual(faucetBodies.map(body => JSON.parse(body)), [{ address: ADDRESS0 }]);
    });

    it('faucet prints a pending grant the same way, with a note on standard error and no error', async () => {
        assert.equal(await runFaucet([OTHER], 'devnet', 'pending'), 0);
        assert.deepEqual(JSON.parse(output()), { txid: FAUCET_TXID, address: OTHER, amount: '0.5', asset: 'SBRIT', status: 'pending' });
        assert.equal(errors.length, 1);
        assert.match(errors[0], new RegExp(`^The grant was accepted and the node is still processing it: gettransaction ${FAUCET_TXID} `));
    });

    it('faucet on mainnet is refused by the SDK and nothing reaches the node', async () => {
        assert.equal(await runFaucet([OTHER], 'mainnet'), 1);
        assert.equal(output(), '');
        assert.match(errors.join('\n'), /faucet failed: The faucet is not available on mainnet: it is served on devnet and testnet only\. No request was sent to the Accountable Node\./);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
    });

    it('faucet reports each refusal of the node in plain words', async () => {
        assert.equal(await runFaucet([OTHER], 'testnet', 'mainnet'), 1);
        assert.match(errors.join('\n'), /faucet failed: The faucet is not available on mainnet\. The node at http:\/\/127\.0\.0\.1:\d+ refused the request and paid nothing\./);
        assert.deepEqual(nodeRequests, ['POST /api/v1/faucet']);
        assert.equal(output(), '');

        assert.equal(await runFaucet([OTHER], 'devnet', 'validator'), 1);
        assert.match(errors.join('\n'), /faucet failed: The faucet is served by the Accountable Node only\. The node at http:\/\/127\.0\.0\.1:\d+ refused the request and paid nothing\./);
        assert.equal(output(), '');

        assert.equal(await runFaucet([OTHER], 'devnet', 'funded'), 1);
        assert.match(errors.join('\n'), new RegExp(`faucet failed: Address ${OTHER} already holds 0\\.5 SBRIT or more: .*Nothing was paid\\.`));
        assert.equal(output(), '');

        assert.equal(await runFaucet([OTHER], 'devnet', 'empty'), 1);
        assert.match(errors.join('\n'), /faucet failed: The faucet is empty: .*Try again later\./);
        assert.equal(output(), '');

        assert.equal(await runFaucet([OTHER], 'devnet', 'rejected'), 1);
        assert.match(errors.join('\n'), /faucet failed: Faucet transfer rejected \[ERR_INVALID_TRANSACTION\]/);
        assert.equal(output(), '');
    });

    it('faucet reports a node that does not answer, with its address', async () => {
        // An address nothing listens on: a server that was started for its port and closed again
        const closed = createServer();
        await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
        const closedUrl = `http://127.0.0.1:${port(closed)}`;
        await new Promise<void>(resolve => closed.close(() => resolve()));
        configureApi(closedUrl);
        try {
            assert.equal(await runFaucet([OTHER]), 1);
        } finally {
            configureApi(`http://127.0.0.1:${port(node)}`);
        }
        assert.ok(errors.join('\n').includes(`faucet failed: The node API at ${closedUrl} did not answer`));
        assert.equal(output(), '');
        assert.deepEqual(nodeRequests, []);
    });

    it('faucet refuses an invalid address, a contract address and a second argument before any request', async () => {
        assert.equal(await runFaucet(['nope']), 1);
        assert.match(errors.join('\n'), /Invalid address: nope\. The faucet pays a user address\./);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);

        assert.equal(await runFaucet([CONTRACT]), 1);
        assert.ok(errors.join('\n').includes(`Invalid address: ${CONTRACT}. The faucet pays a user address.`));
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);

        assert.equal(await runFaucet([OTHER, ADDRESS0]), 1);
        assert.match(errors.join('\n'), /Usage: faucet \[address\]/);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        assert.equal(output(), '');
    });

    it('getcontract and contract-call-send read the contract with the SDK and submit the signed call', async () => {
        reset();
        await getContractCmd.handler([CONTRACT]);
        assert.deepEqual(JSON.parse(output()), { cid: CONTRACT, codehash: '1'.repeat(64), sandboxhash: '2'.repeat(64), location: 'file_system' });
        reset();
        await getContractCmd.handler([ADDRESS0]);
        assert.match(errors.join('\n'), /Invalid contract address/);
        reset();
        // A contract call takes no amount: an --amount that is given is not read, as any option a command does not have, and the call carries amount 0
        await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'register', '--data', '{"name":"alice"}', '--amount', '1.5', '--yes']);
        assert.equal(output(), SUBMITTED_TXID);
        assert.deepEqual(nodeRequests, ['POST /api/v1/transactions', 'POST /api/v1/transactions']);
        assert.equal(submitted[0].type, 'contract_call');
        assert.equal(submitted[0].to, CONTRACT);
        assert.equal(submitted[0].method, 'register');
        assert.equal(submitted[0].amount, '0');
        assert.equal(submitted[0].asset, 'SBRIT');
        assert.equal(submitted[0].data, Buffer.from('{"name":"alice"}', 'utf8').toString('hex'));
        assert.equal(submitted[0].sequence, 3);
        reset();
        const dataFile = path.join(tempDir, 'call-data.json');
        fs.writeFileSync(dataFile, JSON.stringify({ name: 'from-file' }));
        await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'register', '--data', dataFile, '--yes']);
        assert.equal(submitted[0].data, Buffer.from('{"name":"from-file"}', 'utf8').toString('hex'));
        assert.equal(submitted[0].amount, '0');
        reset();
        await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'ping', '--yes']);
        assert.equal(submitted[0].data, '');
        reset();
        await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'ping', '--data', '[1,2]', '--yes']);
        assert.match(errors.join('\n'), /--data must be a JSON object/);
        reset();
        await contractCallSendCmd.handler(['--contract', CONTRACT, '--yes']);
        assert.match(errors.join('\n'), /Usage: contract-call-send/);
        reset();
        // The sender pays the fee alone: a balance below it is refused before anything is signed
        mirrorAccounts.set(ADDRESS0, { balance: '0.00999999', sequence: 1 });
        try {
            await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'ping', '--yes']);
        } finally {
            mirrorAccounts.delete(ADDRESS0);
        }
        assert.equal(errors[0], 'Error: Balance 0.00999999 SBRIT is below the fee of 0.01 SBRIT');
        assert.equal(submitted.length, 0);
        reset();
        await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'ping']);
        assert.match(errors.join('\n'), /No terminal to confirm the contract call on/);
        assert.equal(submitted.length, 0);
    });

    it('getaddress prints the address of a public key string and refuses anything else, with no request', async () => {
        assert.equal(walletCommands.includes(getAddressCmd), true);
        reset();
        await getAddressCmd.handler([NODE_PUBLIC]);
        assert.equal(output(), NODE_KEY_ADDRESS);
        assert.deepEqual(errors, []);
        // A hex key of the earlier format, a cut, a changed or a lower-cased string, an address: none is a public key string
        for (const bad of [`02${'a'.repeat(64)}`, NODE_PUBLIC.slice(0, -1), `${NODE_PUBLIC.slice(0, -1)}${NODE_PUBLIC.endsWith('A') ? 'B' : 'A'}`, NODE_PUBLIC.toLowerCase(), NODE_KEY_ADDRESS]) {
            reset();
            await getAddressCmd.handler([bad]);
            assert.match(errors.join('\n'), /getaddress failed: Not a public key string/);
            assert.equal(output(), '');
        }
        // A secret string given by mistake is refused, and nothing of it is printed
        reset();
        await getAddressCmd.handler([NODE_SECRET]);
        assert.match(errors.join('\n'), /getaddress failed: Not a public key string/);
        assert.equal([...lines, ...errors].join('\n').includes(NODE_SECRET), false);
        reset();
        await getAddressCmd.handler([]);
        assert.match(errors.join('\n'), /Usage: getaddress <public key>/);
        reset();
        await getAddressCmd.handler([NODE_PUBLIC, NODE_PUBLIC]);
        assert.match(errors.join('\n'), /Usage: getaddress <public key>/);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
    });

    it('getcontract takes the name of a contract: the address is read from the name cell of the mirror, then the metadata', async () => {
        reset();
        await getContractCmd.handler([CONTRACT_NAME]);
        assert.deepEqual(JSON.parse(output()), { cid: CONTRACT, codehash: '1'.repeat(64), sandboxhash: '2'.repeat(64), location: 'file_system' });
        assert.deepEqual(errors, []);
        assert.deepEqual(mirrorRequests, [`GET /api/v1/cell?key=${encodeURIComponent(NSkey.contractByName(CONTRACT_NAME))}`, `GET /api/v1/contracts/${CONTRACT}`]);
        // An address is not looked up by name
        reset();
        await getContractCmd.handler([CONTRACT]);
        assert.deepEqual(mirrorRequests, [`GET /api/v1/contracts/${CONTRACT}`]);
        reset();
        await getContractCmd.handler(['nothing_v1']);
        assert.match(errors.join('\n'), /Contract nothing_v1 not found: it is not a contract address, and no contract is registered under that name/);
        assert.equal(output(), '');
        reset();
        await getContractCmd.handler([BROKEN_NAME]);
        assert.match(errors.join('\n'), /getcontract failed: The cell contract\/name\/broken_v1 does not hold a contract address/);
        assert.equal(output(), '');
        reset();
        await getContractCmd.handler([]);
        assert.match(errors.join('\n'), /Usage: getcontract <contract_address\|contract_name>/);
        assert.deepEqual(nodeRequests, []);
    });

    it('contract-call-send --private-key signs with the given key from its address', async () => {
        // validator_v1 takes signing_pubkey as the public key string; --data is passed to the call unchanged
        const call = ['--contract', CONTRACT, '--method', 'register', '--data', JSON.stringify({ validatorId: 'validator3', signing_pubkey: NODE_PUBLIC })];
        reset();
        await contractCallSendCmd.handler([...call, '--private-key', NODE_SECRET, '--yes']);
        assert.equal(output(), SUBMITTED_TXID);
        assert.match(errors.join('\n'), /sent again with sequence 3/);
        assert.deepEqual(nodeRequests, ['POST /api/v1/transactions', 'POST /api/v1/transactions']);
        assert.equal(submitted.length, 1);
        assert.equal(submitted[0].type, 'contract_call');
        assert.equal(submitted[0].from, NODE_KEY_ADDRESS);
        assert.equal(submitted[0].to, CONTRACT);
        assert.equal(submitted[0].method, 'register');
        assert.equal(submitted[0].sequence, 3);
        // Signed with the given key, not with one of the wallet: the signature names the address of the key, and the key is sent beside the transaction
        const signed = submitted[0] as unknown as Transaction;
        assert.deepEqual(signed.signature.map(sig => [sig.keysource, sig.publickey, sig.signaturesource]), [['location', [NODE_KEY_ADDRESS], 'hash']]);
        assert.deepEqual(Object.keys(submittedDetached[0].publicKeys), [NODE_KEY_ADDRESS]);
        assert.deepEqual(submittedDetached[0].publicKeys[NODE_KEY_ADDRESS].publickey, NODE_KEY.publickey);
        // The status, the sender's account and the contract are read from the mirror, as without the option
        assert.deepEqual(mirrorRequests, ['GET /api/v1/status', `GET /api/v1/accounts/${NODE_KEY_ADDRESS}`, `GET /api/v1/contracts/${CONTRACT}`]);

        // --from that names the address of the key is accepted
        reset();
        await contractCallSendCmd.handler([...call, '--from', NODE_KEY_ADDRESS, '--private-key', NODE_SECRET, '--yes']);
        assert.equal(output(), SUBMITTED_TXID);
        assert.equal(submitted[0].from, NODE_KEY_ADDRESS);

        // The review names the derived address and the signing key, and never the key
        reset();
        await contractCallSendCmd.handler([...call, '--private-key', NODE_SECRET]);
        assert.ok(lines.includes(`From:     ${NODE_KEY_ADDRESS}`));
        assert.ok(lines.includes('Signing key: --private-key'));
        assert.match(errors.join('\n'), /No terminal to confirm the contract call on/);
        assert.equal([...lines, ...errors].join('\n').includes(NODE_SECRET), false);
        assert.equal([...lines, ...errors].join('\n').includes(NODE_KEY.keysecret), false);
        assert.equal(submitted.length, 0);
    });

    it('contract-call-send --private-key stops on another --from and on a malformed key before any request, and never prints the key', async () => {
        const call = ['--contract', CONTRACT, '--method', 'register'];
        reset();
        await contractCallSendCmd.handler([...call, '--from', ADDRESS0, '--private-key', NODE_SECRET, '--yes']);
        assert.ok(errors.join('\n').includes(`--from ${ADDRESS0} is not the address of the --private-key, which is ${NODE_KEY_ADDRESS}`));
        assert.equal([...lines, ...errors].join('\n').includes(NODE_SECRET), false);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);

        // Cut or changed, lower-cased, the bare keysecret without its scheme, the public key string, a hex key of the earlier format: none is a secret string
        const malformed = [
            NODE_SECRET.slice(0, -1),
            `${NODE_SECRET.slice(0, -1)}${NODE_SECRET.endsWith('A') ? 'B' : 'A'}`,
            NODE_SECRET.toLowerCase(),
            NODE_KEY.keysecret,
            NODE_PUBLIC,
            'ab'.repeat(32)
        ];
        for (const key of malformed) {
            reset();
            await contractCallSendCmd.handler([...call, '--private-key', key, '--yes']);
            assert.equal(errors.length, 1);
            assert.match(errors[0], /--private-key must be the secret string of a private key, which begins with S/);
            assert.equal([...lines, ...errors].join('\n').includes(key), false);
            assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        }

        // The option without a value
        reset();
        await contractCallSendCmd.handler([...call, '--yes', '--private-key']);
        assert.match(errors.join('\n'), /--private-key must be the secret string of a private key, which begins with S/);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        assert.equal(output(), '');
    });

    it('listtransactions prints the history of the whole wallet as JSON: one entry per balance change, the fee split out, oldest first', async () => {
        // A labelled address of the wallet beside address 0, and every tracked address the history is asked for
        const wallet = HDWallet.getInstance();
        const payroll = (await wallet.getNextAddress('payroll')).address;
        const tracked = (await wallet.listKnownAddresses()).map(known => known.address);
        assert.ok(tracked.includes(ADDRESS0) && tracked.includes(payroll));

        const fee = { amount: '0.01', asset: 'SBRIT' };
        const record = (txid: string, blockCount: number, position: number, fields: Record<string, unknown>): Record<string, unknown> =>
            ({ txid: txid.repeat(64), asset: 'SBRIT', timestamp: 1760700000000 + blockCount * 1000 + 500, blockCount, position, ...fields });
        // Newest first, as the mirror answers: three pages of the history, the last one without a next cursor
        const t5 = record('5', 9, 0, { type: 'contract_call', from: ADDRESS0, to: CONTRACT, amount: '0', method: 'register', fee, balanceChanges: [{ address: ADDRESS0, role: 'sent', change: '-0.01' }] });
        const t4 = record('4', 8, 1, { type: 'transfer', from: ADDRESS0, to: payroll, amount: '1', fee, balanceChanges: [{ address: ADDRESS0, role: 'sent', change: '-1.01' }, { address: payroll, role: 'received', change: '1' }] });
        const t3 = record('3', 7, 0, { type: 'contract_call', from: OTHER, to: CONTRACT, amount: '0', method: 'payout', fee, balanceChanges: [{ address: payroll, role: 'contract', change: '2.5' }] });
        const t2 = record('2', 5, 2, { type: 'transfer', from: ADDRESS0, to: OTHER, amount: '0.5', fee, balanceChanges: [{ address: ADDRESS0, role: 'sent', change: '-0.51' }] });
        const t1 = record('1', 3, 0, { type: 'transfer', from: OTHER, to: ADDRESS0, amount: '3', fee, balanceChanges: [{ address: ADDRESS0, role: 'received', change: '3' }] });
        historyPages = { first: { transactions: [t5, t4], next: 'c2' }, c2: { transactions: [t3, t2], next: 'c3' }, c3: { transactions: [t1], next: null } };

        // The entries as the Bitcoin CLI writes them: a send names the destination and carries the fee apart, a receive names the wallet address
        const common = (txid: string, blockheight: number, blockindex: number, type: string) => ({ blockheight, blockindex, time: 1760700000 + blockheight, txid: txid.repeat(64), type });
        const e1 = { address: ADDRESS0, category: 'receive', amount: '3.00000000', ...common('1', 3, 0, 'transfer') };
        const e2 = { address: OTHER, category: 'send', amount: '-0.50000000', fee: '-0.01000000', ...common('2', 5, 2, 'transfer') };
        // A contract's payment to a wallet address is a receive, with the method of the call
        const e3 = { address: payroll, category: 'receive', amount: '2.50000000', label: 'payroll', ...common('3', 7, 0, 'contract_call'), method: 'payout' };
        // A transfer between two addresses of the wallet is a send and a receive, in the mirror's order
        const e4send = { address: payroll, category: 'send', amount: '-1.00000000', label: 'payroll', fee: '-0.01000000', ...common('4', 8, 1, 'transfer') };
        const e4receive = { address: payroll, category: 'receive', amount: '1.00000000', label: 'payroll', ...common('4', 8, 1, 'transfer') };
        // A call that moves no SBRIT is a send of zero for its sender, who paid the fee
        const e5 = { address: CONTRACT, category: 'send', amount: '0.00000000', fee: '-0.01000000', ...common('5', 9, 0, 'contract_call'), method: 'register' };

        const run = async (args: string[]): Promise<unknown> => {
            reset();
            await listTransactionsCmd.handler(args);
            assert.deepEqual(errors, []);
            assert.deepEqual(nodeRequests, []);
            return JSON.parse(output());
        };

        // Without arguments: the newest ten of every address, here all six, oldest first; every page is read with the cursor of the one before
        assert.deepEqual(await run([]), [e1, e2, e3, e4send, e4receive, e5]);
        assert.deepEqual(historyQueries, [{ addresses: tracked, limit: 100 }, { addresses: tracked, limit: 100, before: 'c2' }, { addresses: tracked, limit: 100, before: 'c3' }]);
        assert.deepEqual(mirrorRequests, ['POST /api/v1/transactions/query', 'POST /api/v1/transactions/query', 'POST /api/v1/transactions/query']);

        // count and skip choose the newest entries; no more pages are read than they need
        assert.deepEqual(await run(['*', '2']), [e4receive, e5]);
        assert.equal(historyQueries.length, 1);
        assert.deepEqual(await run(['*', '2', '1']), [e4send, e4receive]);
        assert.equal(historyQueries.length, 1);
        assert.deepEqual(await run(['*', '3', '3']), [e1, e2, e3]);
        assert.equal(historyQueries.length, 3);
        assert.deepEqual(await run(['*', '10', '6']), []);

        // A label keeps the entries of its addresses
        assert.deepEqual(await run(['payroll']), [e3, e4send, e4receive]);
        assert.deepEqual(await run(['nobody']), []);

        // Arguments that are refused before any request
        for (const [args, message] of [
            [['*', '1', '0', 'x'], /Usage: listtransactions \[label\] \[count\] \[skip\]/],
            [['*', '0'], /count must be a positive integer/],
            [['*', 'ten'], /count must be a positive integer/],
            [['*', '1', '-1'], /skip must be zero or a positive integer/],
            [['*', '1', '1.5'], /skip must be zero or a positive integer/]
        ] as Array<[string[], RegExp]>) {
            reset();
            await listTransactionsCmd.handler(args);
            assert.match(errors.join('\n'), message);
            assert.equal(output(), '');
            assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        }

        // An error answer of the mirror is reported with its message and code
        historyFails = true;
        try {
            reset();
            await listTransactionsCmd.handler([]);
            assert.match(errors.join('\n'), /listtransactions failed: The mirror database is not available \[ERR_INTERNAL\]/);
            assert.equal(output(), '');
            assert.deepEqual(nodeRequests, []);
        } finally {
            historyFails = false;
        }
    });

    it('no command takes an account number or an address index: wallet-show is gone and wallet-add-account is there', () => {
        const names = walletCommands.map(command => command.name);
        assert.equal(names.includes('wallet-show'), false);
        assert.equal(walletCommands.includes(walletAddAccountCmd), true);
        assert.deepEqual(walletCommands.filter(command => /account_index|address_index|max_addresses/.test(command.usage ?? '')).map(command => command.name), []);
        assert.deepEqual([walletNewAddressCmd.usage, walletAddAccountCmd.usage, walletBalanceCmd.usage, walletTransactionsCmd.usage, walletDiscoverCmd.usage, walletAddressesCmd.usage, getNewAddressCmd.usage],
            ['wallet-new-address [--label <label>]', 'wallet-add-account', 'wallet-balance [address]', 'wallet-transactions [address] [--count <n>]', 'wallet-discover', 'wallet-addresses', 'getnewaddress [label]']);
    });

    it('wallet-new-address and wallet-add-account print the new address and account, take no account number, and print a refusal by a rule as refused with exit code 1', async () => {
        const fileText = (): string => fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8');
        const tracked = async (): Promise<Array<[number, number]>> => (await HDWallet.getInstance().listKnownAddresses()).map(known => [known.accountIndex, known.addressIndex] as [number, number]);
        // The addresses the tests before made: 0, the one labelled at getnewaddress and the one of listtransactions, all in account 0
        assert.deepEqual(await tracked(), [[0, 0], [0, 1], [0, 2]]);

        // An account number is not taken: nothing is read and nothing is made
        let before = fileText();
        for (const [command, args, message] of [
            [walletNewAddressCmd, ['1'], /Usage: wallet-new-address \[--label <label>\]/],
            [walletNewAddressCmd, ['0', '--label', 'x'], /Usage: wallet-new-address \[--label <label>\]/],
            [walletAddAccountCmd, ['1'], /Usage: wallet-add-account/]
        ] as Array<[typeof walletNewAddressCmd, string[], RegExp]>) {
            reset();
            await command.handler(args);
            assert.match(errors.join('\n'), message);
            assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        }
        assert.equal(fileText(), before);

        // The next address of the latest account, here account 0, with its label
        reset();
        await walletNewAddressCmd.handler(['--label', 'shop']);
        assert.deepEqual(errors, []);
        assert.ok(lines.includes(`Address:  ${addressOf(0, 3)}`));
        assert.ok(lines.includes('Index:    3'));
        assert.ok(lines.includes('Account:  0'));
        assert.ok(lines.includes('Label:    shop'));

        // Account 0 holds SBRIT: the next account is opened, and from then on new addresses are made in it
        reset();
        await walletAddAccountCmd.handler([]);
        assert.deepEqual(errors, []);
        assert.ok(lines.includes('\nAccount 1 opened'));
        assert.ok(lines.includes(`Address:  ${addressOf(1, 0)}`));
        assert.deepEqual(nodeRequests, []);
        assert.deepEqual(mirrorRequests, ['POST /api/v1/accounts/query']);
        reset();
        await getNewAddressCmd.handler([]);
        assert.equal(output(), addressOf(1, 1));

        // Account 1 was not paid: a further account is refused by the rule, with exit code 1, and nothing is changed
        before = fileText();
        reset();
        const errorsBefore = printedErrors();
        await walletAddAccountCmd.handler([]);
        assert.equal(errors.length, 1);
        assert.equal(errors[0], 'Error: wallet-add-account refused: Account 1, the latest account, has not received a payment yet. A new account can be added after it has. No account was added.');
        assert.equal(printedErrors() - errorsBefore, 1);
        assert.equal(output(), '');
        assert.equal(fileText(), before);

    });

    it('wallet-balance totals the wallet and each account, and wallet-addresses lists every address with account, balance and label', async () => {
        // A payment to an address of account 1 that the wallet file may not track yet: set here, so that this test does not depend on another one having set it
        mirrorAccounts.set(addressOf(1, 5), { balance: '1.25', sequence: 0 });
        // Each balance command is one request to the mirror: the balances come from its one discovery
        reset();
        await walletBalanceCmd.handler([]);
        assert.deepEqual(errors, []);
        assert.match(output(), /Account 0:\s+2 SBRIT/);
        assert.match(output(), /Account 1:\s+1\.25 SBRIT/);
        assert.match(output(), /Total:\s+3\.25 SBRIT/);
        assert.deepEqual(mirrorRequests, ['POST /api/v1/accounts/query']);
        reset();
        await getBalanceCmd.handler([]);
        assert.equal(output(), '3.25000000');
        assert.deepEqual(mirrorRequests, ['POST /api/v1/accounts/query']);
        reset();
        await walletBalanceCmd.handler([addressOf(1, 5)]);
        assert.match(output(), new RegExp(`Address:\\s+${addressOf(1, 5)}`));
        assert.match(output(), /Balance:\s+1\.25 SBRIT/);
        assert.match(output(), /Sequence: 0/);
        assert.deepEqual(mirrorRequests, ['POST /api/v1/accounts/query']);
        // An address that is not of this wallet is refused without a request
        reset();
        await walletBalanceCmd.handler([OTHER]);
        assert.match(errors.join('\n'), /is not in this wallet/);
        assert.deepEqual(mirrorRequests, []);

        reset();
        await walletAddressesCmd.handler([]);
        assert.deepEqual(errors, []);
        assert.deepEqual(mirrorRequests, ['POST /api/v1/accounts/query']);
        const rows = lines.filter(line => /^\s+\d+\s+\d+\s+SB/.test(line)).map(line => line.trim().split(/\s{2,}/));
        // Account 0 with its four addresses, account 1 with its six: the two that were made and those up to the paid one
        assert.equal(rows.length, 4 + 6);
        assert.deepEqual(rows[0], ['0', '0', ADDRESS0, '2', '-']);
        assert.deepEqual(rows[1], ['0', '1', addressOf(0, 1), '0', 'cold storage']);
        assert.deepEqual(rows[3], ['0', '3', addressOf(0, 3), '0', 'shop']);
        assert.deepEqual(rows[4], ['1', '0', addressOf(1, 0), '0', '-']);
        assert.deepEqual(rows[9], ['1', '5', addressOf(1, 5), '1.25', '-']);
        assert.deepEqual(nodeRequests, []);
    });

    it('wallet-transactions without an address lists the whole wallet, a row per balance change with its account', async () => {
        // A payment to an address of account 1 that the wallet file may not track yet: set here, so that this test does not depend on another one having set it
        mirrorAccounts.set(addressOf(1, 5), { balance: '1.25', sequence: 0 });
        const fee = { amount: '0.01', asset: 'SBRIT' };
        const t5 = { txid: '5'.repeat(64), type: 'contract_call', from: ADDRESS0, to: CONTRACT, amount: '0', method: 'register', asset: 'SBRIT', timestamp: 1760700009500, blockCount: 9, position: 0, fee, balanceChanges: [{ address: ADDRESS0, role: 'sent', change: '-0.01' }] };
        const t4 = { txid: '4'.repeat(64), type: 'transfer', from: ADDRESS0, to: addressOf(1, 5), amount: '1', asset: 'SBRIT', timestamp: 1760700008500, blockCount: 8, position: 1, fee, balanceChanges: [{ address: ADDRESS0, role: 'sent', change: '-1.01' }, { address: addressOf(1, 5), role: 'received', change: '1' }] };
        const t1 = { txid: '1'.repeat(64), type: 'transfer', from: OTHER, to: ADDRESS0, amount: '3', asset: 'SBRIT', timestamp: 1760700003500, blockCount: 3, position: 0, fee, balanceChanges: [{ address: ADDRESS0, role: 'received', change: '3' }] };
        const savedPages = historyPages;
        historyPages = { first: { transactions: [t5, t4], next: 'p2' }, p2: { transactions: [t1], next: null } };
        const tracked = (await HDWallet.getInstance().listKnownAddresses()).map(known => known.address);
        try {
            // Newest first; every address of every account is asked for, a page at a time
            reset();
            await walletTransactionsCmd.handler([]);
            assert.deepEqual(errors, []);
            const rows = lines.filter(line => /^\d{4}-\d\d-\d\d /.test(line));
            assert.equal(rows.length, 4);
            // The fee stands beside the amount on the row of the address that paid it, and on no other row
            assert.match(rows[0], new RegExp(`^2025-10-17 11:20:09\\s+0\\s+call register\\s+${ADDRESS0}\\s+0\\.00000000\\s+-0\\.01000000\\s+${'5'.repeat(64)}$`));
            assert.match(rows[1], new RegExp(`\\s0\\s+send\\s+${ADDRESS0}\\s+-1\\.00000000\\s+-0\\.01000000\\s+${'4'.repeat(64)}$`));
            assert.equal(rows[2].includes('-0.01') || rows[3].includes('-0.01'), false);
            assert.match(rows[2], new RegExp(`\\s1\\s+receive\\s+${addressOf(1, 5)}\\s+1\\.00000000\\s+${'4'.repeat(64)}$`));
            assert.match(rows[3], new RegExp(`\\s0\\s+receive\\s+${ADDRESS0}\\s+3\\.00000000\\s+${'1'.repeat(64)}$`));
            assert.deepEqual(historyQueries, [{ addresses: tracked, limit: 20 }, { addresses: tracked, limit: 18, before: 'p2' }]);
            assert.deepEqual(mirrorRequests, ['POST /api/v1/transactions/query', 'POST /api/v1/transactions/query']);
            assert.deepEqual(nodeRequests, []);

            // --count is a number of transactions: one page with that limit, and the rows of that transaction
            reset();
            await walletTransactionsCmd.handler(['--count', '1']);
            assert.equal(lines.filter(line => /^\d{4}-\d\d-\d\d /.test(line)).length, 1);
            assert.deepEqual(historyQueries, [{ addresses: tracked, limit: 1 }]);

            // No transaction at all, and an error answer of the mirror
            historyPages = { first: { transactions: [], next: null } };
            reset();
            await walletTransactionsCmd.handler([]);
            assert.equal(output(), 'No transactions for the addresses of this wallet');
            historyFails = true;
            reset();
            await walletTransactionsCmd.handler([]);
            assert.match(errors.join('\n'), /Failed to list transactions: The mirror database is not available \[ERR_INTERNAL\]/);
            assert.equal(output(), '');
        } finally {
            historyFails = false;
            historyPages = savedPages;
        }
    });

    it('a command that opens the wallet runs the discovery once in a session, a balance command reads the chain with one discovery each time, and wallet-discover runs it again', async () => {
        // A payment to an address of account 1 that the wallet file may not track yet: set here, so that this test does not depend on another one having set it
        mirrorAccounts.set(addressOf(1, 5), { balance: '1.25', sequence: 0 });
        const configuredPassword = process.env.WALLET_PASSWORD;
        process.env.WALLET_PASSWORD = PASSWORD;
        const wallet = HDWallet.getInstance();
        const before = fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8');
        // A payment to an address the wallet file does not track yet: address 10 of account 0, which tracks 0 to 3
        mirrorAccounts.set(addressOf(0, 10), { balance: '4', sequence: 0 });
        try {
            // The session is open and the command is not a balance command: no discovery, the payment is not recorded
            assert.equal(wallet, HDWallet.getInstance());
            reset();
            await walletTransactionsCmd.handler([]);
            assert.equal(mirrorRequests.includes('POST /api/v1/accounts/query'), false);
            assert.equal(fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8'), before);

            // A contract call signed with --private-key does not open the wallet, though its password is configured
            HDWallet.clearSession();
            reset();
            await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'register', '--data', JSON.stringify({ validatorId: 'validator3', signing_pubkey: NODE_PUBLIC }), '--private-key', NODE_SECRET, '--yes']);
            assert.equal(output(), SUBMITTED_TXID);
            assert.equal(HDWallet.isAuthenticated(), false);

            // The command opens the wallet: the discovery runs and stores what it found; the next command of the session runs none
            reset();
            await walletTransactionsCmd.handler([]);
            assert.equal(mirrorRequests.includes('POST /api/v1/accounts/query'), true);
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8')).metadata.lastUsedAddress, { 0: 10, 1: 5 });
            reset();
            await walletTransactionsCmd.handler([]);
            assert.equal(mirrorRequests.includes('POST /api/v1/accounts/query'), false);

            // A balance command that opens the wallet is one request in all: its discovery is the one of the opening, and the balance holds the payment
            HDWallet.clearSession();
            reset();
            await getBalanceCmd.handler([]);
            assert.deepEqual(errors, []);
            assert.equal(output(), '7.25000000');
            assert.deepEqual(mirrorRequests, ['POST /api/v1/accounts/query']);
            assert.deepEqual(nodeRequests, []);
            const stored = JSON.parse(fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8')).metadata.lastUsedAddress;
            assert.deepEqual(stored, { 0: 10, 1: 5 });
            const known = await HDWallet.getInstance().listKnownAddresses();
            assert.equal(known.length, 11 + 6);
            // The labels are kept
            assert.equal(known.find(entry => entry.address === addressOf(0, 3))?.label, 'shop');

            // With the session open a balance command is one request too
            reset();
            await getBalanceCmd.handler([]);
            assert.equal(output(), '7.25000000');
            assert.deepEqual(mirrorRequests, ['POST /api/v1/accounts/query']);

            // wallet-discover takes no argument and shows the used addresses of every account
            reset();
            await walletDiscoverCmd.handler(['20']);
            assert.match(errors.join('\n'), /Usage: wallet-discover/);
            assert.deepEqual(mirrorRequests, []);
            reset();
            await walletDiscoverCmd.handler([]);
            assert.deepEqual(errors, []);
            assert.ok(lines.includes(`Account 0 [0] ${ADDRESS0}  2 SBRIT  sequence 1`));
            assert.ok(lines.includes(`Account 0 [10] ${addressOf(0, 10)}  4 SBRIT  sequence 0`));
            assert.ok(lines.includes(`Account 1 [5] ${addressOf(1, 5)}  1.25 SBRIT  sequence 0`));
            assert.ok(lines.includes('3 used address(es) in 2 account(s)'));
        } finally {
            if (configuredPassword === undefined) delete process.env.WALLET_PASSWORD; else process.env.WALLET_PASSWORD = configuredPassword;
        }
    });

    it('while the mirror does not answer the wallet is still opened and listed, with a note; a command that needs a read fails, it is not refused', async () => {
        // A payment to an address of account 1 that the wallet file may not track yet: set here, so that this test does not depend on another one having set it
        mirrorAccounts.set(addressOf(1, 5), { balance: '1.25', sequence: 0 });
        // An address nothing listens on: a server that was started for its port and closed again
        const closed = createServer();
        await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
        const closedUrl = `http://127.0.0.1:${port(closed)}`;
        await new Promise<void>(resolve => closed.close(() => resolve()));
        const configuredPassword = process.env.WALLET_PASSWORD;
        process.env.WALLET_PASSWORD = PASSWORD;
        configureReadApi(closedUrl);
        HDWallet.clearSession();
        try {
            // The balances, which come from the discovery, are noted as not shown on standard error; the addresses are listed and no error is counted
            reset();
            let errorsBefore = printedErrors();
            await walletAddressesCmd.handler([]);
            assert.equal(errors.length, 1);
            assert.ok(errors[0].startsWith(`The balances are not shown: The read API at ${closedUrl} did not answer`));
            assert.equal(printedErrors() - errorsBefore, 0);
            const rows = lines.filter(line => /^\s+\d+\s+\d+\s+SB/.test(line)).map(line => line.trim().split(/\s{2,}/));
            assert.equal(rows.length, 11 + 6);
            assert.deepEqual(rows[0], ['0', '0', ADDRESS0, '-', '-']);
            assert.equal(HDWallet.isAuthenticated(), true);

            // A command that opens the wallet notes the discovery it could not make and goes on with the tracked addresses
            HDWallet.clearSession();
            reset();
            await setLabelCmd.handler([ADDRESS0, 'offline']);
            assert.equal(errors.length, 1);
            assert.ok(errors[0].startsWith(`The address discovery was not made: The read API at ${closedUrl} did not answer`));
            assert.ok(errors[0].endsWith('The wallet shows the addresses it tracks already.'));

            // A new account needs a read of the mirror: the command fails, and says failed
            reset();
            errorsBefore = printedErrors();
            await walletAddAccountCmd.handler([]);
            assert.equal(errors.length, 1);
            assert.ok(errors[0].startsWith(`Error: wallet-add-account failed: The read API at ${closedUrl} did not answer`));
            assert.equal(errors[0].includes('refused'), false);
            assert.equal(printedErrors() - errorsBefore, 1);
            assert.equal(output(), '');

            // The manual discovery is an error when it cannot be made, and so is a balance
            reset();
            await walletDiscoverCmd.handler([]);
            assert.ok(errors.join('\n').startsWith(`Error: Failed to discover addresses: The read API at ${closedUrl} did not answer`));
            reset();
            await walletBalanceCmd.handler([]);
            assert.ok(errors.join('\n').startsWith(`Error: Failed to check balance: The read API at ${closedUrl} did not answer`));
            assert.equal(output(), '');
            assert.deepEqual(nodeRequests, []);
        } finally {
            configureReadApi(`http://127.0.0.1:${port(server)}`);
            if (configuredPassword === undefined) delete process.env.WALLET_PASSWORD; else process.env.WALLET_PASSWORD = configuredPassword;
        }
    });

    it('wallet-restore takes the typed phrase and password, asking again after a password the rule refuses and after a confirmation that differs, writes the wallet file of the network and finds the used addresses; the file opens with the password', async () => {
        const walletPath = path.join(tempDir, 'wallet.json');
        const configuredPassword = process.env.WALLET_PASSWORD;
        reset();
        await atTerminal(async type => {
            const run = walletRestoreCmd.handler([]);
            await type('Type yes to continue: ', 'yes');
            await type('Enter your mnemonic phrase: ', MNEMONIC);
            await type('Enter password for wallet: ', 'weak');
            await type('Enter password for wallet: ', PASSWORD);
            await type('Confirm password: ', 'Other-Password#2026');
            await type('Enter password for wallet: ', PASSWORD);
            await type('Confirm password: ', PASSWORD);
            await run;
        });
        assert.equal(errors.length, 2, errors.join(' | '));
        assert.notEqual(errors[0], 'Error: Passwords do not match');
        assert.equal(errors[1], 'Error: Passwords do not match');
        assert.ok(lines.includes('Restoring wallet for devnet...'));
        assert.ok(lines.includes('Wallet restored successfully!'));
        assert.ok(lines.includes(`Your first address: ${ADDRESS0}`));
        assert.equal([...lines, ...errors].join('\n').includes(PASSWORD), false);

        // The file of the data directory is the new one, for the network of the CLI, and the replaced file is kept beside it
        const kept = lines.find(line => line.startsWith('The previous wallet file was kept as '));
        assert.ok(kept !== undefined && fs.existsSync(kept.slice('The previous wallet file was kept as '.length)), String(kept));
        const stored = JSON.parse(fs.readFileSync(walletPath, 'utf-8'));
        assert.deepEqual([stored.network, stored.scheme], ['devnet', WALLET_SCHEME]);

        // The used addresses are looked for on the mirror, never on the node, and what was found is stored and shown
        assert.ok(mirrorRequests.length > 0 && mirrorRequests.every(request => request === 'POST /api/v1/accounts/query'), mirrorRequests.join(', '));
        assert.deepEqual(nodeRequests, []);
        assert.ok(lines.includes(`Account 0 [0] ${ADDRESS0}  2 SBRIT  sequence 1`));
        assert.equal(stored.metadata.lastUsedAddress['0'], 10);

        // The file opens with the password that was typed
        HDWallet.clearSession();
        process.env.WALLET_PASSWORD = PASSWORD;
        try {
            reset();
            await getNewAddressCmd.handler([]);
            assert.deepEqual(errors, []);
            assert.equal(validateAddress(output()), true);
            assert.equal(HDWallet.getInstance().getAccount(0, 0).address, ADDRESS0);
        } finally {
            if (configuredPassword === undefined) delete process.env.WALLET_PASSWORD; else process.env.WALLET_PASSWORD = configuredPassword;
        }
    });
});
