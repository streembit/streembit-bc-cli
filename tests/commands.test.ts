/**
 * The commands that need no prompt, against a fake read mirror and a fake Accountable Node. Every read must
 * reach the mirror, the contract metadata of fetchContract included; the node receives signed transactions
 * and the faucet request only. Anything else the node receives fails the test.
 * The contract addresses by name are cells of the mirror, read through its cell route.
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

import { configureApi, configureReadApi } from 'streembit-bc-sdk/api';
import { deriveFromSeed, seedFromMnemonic, createUserAddress, createContractAddress, createKeyPair, encodePublicKey, encodeSecret, validateAddress, validateTransactionSignatures, validateTransactionAddressOwnership, DEFAULT_WALLET_SCHEME, ADDRESS_GAP_LIMIT } from 'streembit-bc-sdk';
import { NSkey, SCHEME_SECP256K1 } from 'streembit-bc-types';
import type { Transaction } from 'streembit-bc-types';
import { HDWallet } from '../src/wallet';
import { setNetwork } from '../src/config';
import { PassThrough } from 'node:stream';
import { splitArgs, registerCommand, startRepl, askShell } from '../src/cli/shell';
import { promptConfirm, promptPassword } from '../src/cli/input';
import { parseArgs } from '../src/cli/args';
import { printedErrors } from '../src/cli/output';
import { walletAddressesCmd, walletNewAddressCmd, walletAddAccountCmd, walletDiscoverCmd, faucetCmd, addressBalanceCmd, getBlockCountCmd, getChainInfoCmd, walletTransactionsCmd, listTransactionsCmd, sendToAddressCmd, walletBalanceCmd, getBestBlockHashCmd, getBlockchainInfoCmd, getBalanceCmd, getNewAddressCmd, validateAddressCmd, getWalletInfoCmd, setLabelCmd, getTransactionCmd, getContractCmd, contractCallSendCmd, backupWalletCmd, getAddressCmd, walletCommands } from '../src/commands/wallet';

/** The BIP-39 test phrase of 24 words */
const MNEMONIC = `${'abandon '.repeat(23)}art`;
const PASSWORD = 'Wallet-File#2026';
/** The address of an account and address index of the wallet, derived by the SDK with the scheme of a new wallet */
const addressOf = (accountIndex: number, addressIndex: number): string => deriveFromSeed(seedFromMnemonic(MNEMONIC), DEFAULT_WALLET_SCHEME, accountIndex, addressIndex).address;
const ADDRESS0 = addressOf(0, 0);
// The keys below are in no wallet: they have their own scheme, another one than the wallet's
const OTHER = createUserAddress(createKeyPair(SCHEME_SECP256K1));
const CONTRACT = createContractAddress('dist/node/smart-contracts/demo.js', createKeyPair(SCHEME_SECP256K1), 1337);
// A key that is in no wallet, as the registered key of a node, with its address; the mirror gives the address a balance.
// A person handles it as two strings: the public key string (P...) and the secret string (S...)
const NODE_KEY = createKeyPair(SCHEME_SECP256K1);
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
let submitted: Array<Record<string, unknown>> = [];
// The network the fake mirror reports, the requests it received, and how the fake node answers the faucet route with the bodies it received there
let mirrorNetwork = 'devnet';
let mirrorRequests: string[] = [];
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
    if (url === '/api/v1/status') return reply(200, { chainId: 1337, version: 1, network: mirrorNetwork, height: 42, tip: 'ab'.repeat(32) });
    const added = url.startsWith('/api/v1/accounts/') ? mirrorAccounts.get(decodeURIComponent(url.slice('/api/v1/accounts/'.length))) : undefined;
    if (added) return reply(200, { address: decodeURIComponent(url.slice('/api/v1/accounts/'.length)), ...added });
    if (url === `/api/v1/accounts/${ADDRESS0}`) return reply(200, { address: ADDRESS0, balance: '2', sequence: 1 });
    if (url === `/api/v1/accounts/${NODE_KEY_ADDRESS}`) return reply(200, { address: NODE_KEY_ADDRESS, balance: '2', sequence: 1 });
    // The mirror's cell route: the text of the cell, or 404 with the height while the mirror does not have the cell
    if (url === `/api/v1/cell?key=${encodeURIComponent(NSkey.contractByName(CONTRACT_NAME))}`) return reply(200, { key: NSkey.contractByName(CONTRACT_NAME), value: CONTRACT, height: 42 });
    if (url === `/api/v1/cell?key=${encodeURIComponent(NSkey.contractByName(BROKEN_NAME))}`) return reply(200, { key: NSkey.contractByName(BROKEN_NAME), value: 'not an address', height: 42 });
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
            const tx = JSON.parse(text) as Record<string, unknown>;
            if (tx.sequence !== 3) return reply(400, { error: 'ERR_INVALID_SEQUENCE', message: `Transaction carries sequence ${tx.sequence}, the chain expects 3`, details: { field: 'sequence', expected: 3 } });
            submitted.push(tx);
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

describe('Wallet commands', () => {
    before(async () => {
        server = createServer(handle);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        node = createServer(handleNode);
        await new Promise<void>(resolve => node.listen(0, '127.0.0.1', resolve));
        configureReadApi(`http://127.0.0.1:${port(server)}`);
        configureApi(`http://127.0.0.1:${port(node)}`);
        setNetwork('devnet');
        const wallet = await HDWallet.createNew(PASSWORD, MNEMONIC);
        await wallet.saveToFile(PASSWORD);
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
        mirrorRequests = [];
        faucetBodies = [];
        historyQueries = [];
    }

    /**
     * Run the faucet command once, with the network the mirror reports and the answer the node gives.
     * @returns The number of errors the command printed: a one-shot run exits with code 1 when it is above zero, with 0 otherwise
     */
    async function runFaucet(args: string[], network: string = 'devnet', answer: FaucetAnswer = 'included'): Promise<number> {
        reset();
        mirrorNetwork = network;
        faucetAnswer = answer;
        const before = printedErrors();
        try {
            await faucetCmd.handler(args);
        } finally {
            mirrorNetwork = 'devnet';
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

    it('getblockcount and getchaininfo read the status', async () => {
        reset();
        await getBlockCountCmd.handler([]);
        assert.equal(output(), '42');
        reset();
        await getChainInfoCmd.handler([]);
        assert.match(output(), /Network:\s+devnet/);
        assert.match(output(), /Chain ID:\s+1337/);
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
        assert.deepEqual(JSON.parse(output()), { chain: 'devnet', blocks: 42, bestblockhash: 'ab'.repeat(32), chainid: 1337, version: 1 });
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
        // Signed with the wallet's key of its scheme: the signature verifies, as the node checks it, and its key owns the sender address
        const signed = submitted[0] as unknown as Transaction;
        assert.deepEqual(validateTransactionSignatures(signed), { valid: true });
        assert.equal(validateTransactionAddressOwnership(signed), true);
        assert.deepEqual(signed.signature.map(sig => sig.publickey), [HDWallet.getInstance().getAccount(0, 0).publickey]);
        assert.equal(HDWallet.getInstance().getAccount(0, 0).scheme, DEFAULT_WALLET_SCHEME);
        reset();
        await sendToAddressCmd.handler([ADDRESS0, OTHER, 'SBRIT', '0.5', '--yes']);
        assert.equal(output(), SUBMITTED_TXID);
        assert.equal(submitted[0].amount, '0.5');
    });

    it('faucet prints the grant as JSON on devnet and on testnet and sends the node one request with the address', async () => {
        for (const network of ['devnet', 'testnet']) {
            assert.equal(await runFaucet([OTHER], network), 0);
            assert.deepEqual(JSON.parse(output()), { txid: FAUCET_TXID, address: OTHER, amount: '0.5', asset: 'SBRIT', status: 'included' });
            assert.deepEqual(errors, []);
            assert.deepEqual(mirrorRequests, ['GET /api/v1/status']);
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
        assert.deepEqual(nodeRequests, []);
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
        await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'register', '--data', '{"name":"alice"}', '--amount', '1.5', '--yes']);
        assert.equal(output(), SUBMITTED_TXID);
        assert.deepEqual(nodeRequests, ['POST /api/v1/transactions', 'POST /api/v1/transactions']);
        assert.equal(submitted[0].type, 'contract_call');
        assert.equal(submitted[0].to, CONTRACT);
        assert.equal(submitted[0].method, 'register');
        assert.equal(submitted[0].amount, '1.5');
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
        await contractCallSendCmd.handler(['--contract', CONTRACT, '--method', 'ping', '--amount', '5', '--yes']);
        assert.match(errors.join('\n'), /below the amount plus fee of 5.01 SBRIT/);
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

    it('contract-call-send --private-key signs with the given key from its address and does not open the wallet', async () => {
        // validator_v1 takes signing_pubkey as the public key string; --data is passed to the call unchanged
        const call = ['--contract', CONTRACT, '--method', 'register', '--data', JSON.stringify({ validatorId: 'validator3', signing_pubkey: NODE_PUBLIC })];
        // The wallet session is closed and no password is configured: with no terminal, a command that opens the wallet fails
        const configuredPassword = process.env.WALLET_PASSWORD;
        delete process.env.WALLET_PASSWORD;
        HDWallet.clearSession();
        try {
            reset();
            await contractCallSendCmd.handler([...call, '--yes']);
            assert.match(errors.join('\n'), /No terminal to type the wallet password on/);
            assert.equal(submitted.length, 0);

            reset();
            await contractCallSendCmd.handler([...call, '--private-key', NODE_SECRET, '--yes']);
            assert.equal(output(), SUBMITTED_TXID);
            assert.match(errors.join('\n'), /sent again with sequence 3/);
            assert.equal(HDWallet.isAuthenticated(), false);
            assert.deepEqual(nodeRequests, ['POST /api/v1/transactions', 'POST /api/v1/transactions']);
            assert.equal(submitted.length, 1);
            assert.equal(submitted[0].type, 'contract_call');
            assert.equal(submitted[0].from, NODE_KEY_ADDRESS);
            assert.equal(submitted[0].to, CONTRACT);
            assert.equal(submitted[0].method, 'register');
            assert.equal(submitted[0].sequence, 3);
            // Signed with the key: the signature verifies, as the node checks it, and its key owns the sender address
            const signed = submitted[0] as unknown as Transaction;
            assert.deepEqual(validateTransactionSignatures(signed), { valid: true });
            assert.equal(validateTransactionAddressOwnership(signed), true);
            assert.deepEqual(signed.signature.map(sig => sig.publickey), [NODE_KEY.publickey]);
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
            assert.equal(HDWallet.isAuthenticated(), false);
        } finally {
            if (configuredPassword !== undefined) process.env.WALLET_PASSWORD = configuredPassword;
            await HDWallet.initialize(PASSWORD);
        }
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

    it('wallet-new-address and wallet-add-account follow the rules of the SDK, and a refusal is told apart from a failed read', async () => {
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
        let errorsBefore = printedErrors();
        await walletAddAccountCmd.handler([]);
        assert.equal(errors.length, 1);
        assert.equal(errors[0], 'Error: wallet-add-account refused: Account 1, the latest account, has not received a payment yet. A new account can be added after it has. No account was added.');
        assert.equal(printedErrors() - errorsBefore, 1);
        assert.equal(output(), '');
        assert.equal(fileText(), before);

        // New addresses up to the gap limit of addresses that wait for a payment; the one after is refused by both commands
        for (let index = 2; index < ADDRESS_GAP_LIMIT; index++) {
            reset();
            await getNewAddressCmd.handler([]);
            assert.equal(output(), addressOf(1, index));
        }
        before = fileText();
        const refusal = `refused: Account 1 already has ${ADDRESS_GAP_LIMIT} addresses that wait for a payment. A new address can be made after one of them has been paid. No address was made.`;
        reset();
        errorsBefore = printedErrors();
        await getNewAddressCmd.handler(['late']);
        assert.deepEqual(errors, [`Error: getnewaddress ${refusal}`]);
        assert.equal(output(), '');
        reset();
        await walletNewAddressCmd.handler(['--label', 'late']);
        assert.deepEqual(errors, [`Error: wallet-new-address ${refusal}`]);
        assert.equal(printedErrors() - errorsBefore, 2);
        assert.equal(fileText(), before);
        assert.deepEqual(nodeRequests, []);

        // After a payment to one of them the next address is made
        mirrorAccounts.set(addressOf(1, 5), { balance: '1.25', sequence: 0 });
        reset();
        await getNewAddressCmd.handler([]);
        assert.deepEqual(errors, []);
        assert.equal(output(), addressOf(1, ADDRESS_GAP_LIMIT));
    });

    it('wallet-balance totals the wallet and each account, and wallet-addresses lists every address with account, balance and label', async () => {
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
        // Account 0 with its four addresses, account 1 with its 21
        assert.equal(rows.length, 4 + ADDRESS_GAP_LIMIT + 1);
        assert.deepEqual(rows[0], ['0', '0', ADDRESS0, '2', '-']);
        assert.deepEqual(rows[1], ['0', '1', addressOf(0, 1), '0', 'cold storage']);
        assert.deepEqual(rows[3], ['0', '3', addressOf(0, 3), '0', 'shop']);
        assert.deepEqual(rows[4], ['1', '0', addressOf(1, 0), '0', '-']);
        assert.deepEqual(rows[9], ['1', '5', addressOf(1, 5), '1.25', '-']);
        assert.deepEqual(nodeRequests, []);
    });

    it('wallet-transactions without an address lists the whole wallet, a row per balance change with its account', async () => {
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

            // The command opens the wallet: the discovery runs and stores what it found; the next command of the session runs none
            HDWallet.clearSession();
            reset();
            await walletTransactionsCmd.handler([]);
            // Two list reads here: the first answer shows the payment at address 10, beyond what the request held for the gap limit after it
            assert.equal(mirrorRequests.filter(request => request === 'POST /api/v1/accounts/query').length, 2);
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tempDir, 'wallet.json'), 'utf-8')).metadata.lastUsedAddress, { 0: 10, 1: ADDRESS_GAP_LIMIT });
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
            assert.deepEqual(stored, { 0: 10, 1: ADDRESS_GAP_LIMIT });
            const known = await HDWallet.getInstance().listKnownAddresses();
            assert.equal(known.length, 11 + ADDRESS_GAP_LIMIT + 1);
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
            assert.equal(rows.length, 11 + ADDRESS_GAP_LIMIT + 1);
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
});
