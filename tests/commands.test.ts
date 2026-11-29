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
import { deriveFromSeed, seedFromMnemonic, createUserAddress, createContractAddress, generateKeyPair, validateAddress } from 'streembit-bc-sdk';
import { NSkey } from 'streembit-bc-types';
import { HDWallet } from '../src/wallet';
import { setNetwork } from '../src/config';
import { PassThrough } from 'node:stream';
import { splitArgs, registerCommand, clearCommands, startRepl, askShell } from '../src/cli/shell';
import { promptConfirm, promptPassword } from '../src/cli/input';
import { parseArgs } from '../src/cli/args';
import { printedErrors } from '../src/cli/output';
import { faucetCmd, addressBalanceCmd, getBlockCountCmd, getChainInfoCmd, walletTransactionsCmd, sendToAddressCmd, walletBalanceCmd, formatTransactionRow, getBestBlockHashCmd, getBlockchainInfoCmd, getBalanceCmd, getNewAddressCmd, validateAddressCmd, getWalletInfoCmd, setLabelCmd, getTransactionCmd, getContractCmd, contractCallSendCmd, backupWalletCmd, getAddressCmd, walletCommands } from '../src/commands/wallet';

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PASSWORD = 'Wallet-File#2026';
const ADDRESS0 = deriveFromSeed(seedFromMnemonic(MNEMONIC), 0, 0).address;
const OTHER = createUserAddress(generateKeyPair().publicKey);
const CONTRACT = createContractAddress('dist/node/smart-contracts/demo.js', generateKeyPair().publicKey, 1337);
// A key that is in no wallet, as the registered key of a node, with its address; the mirror gives the address a balance
const NODE_KEY = generateKeyPair();
const NODE_KEY_ADDRESS = createUserAddress(NODE_KEY.publicKey);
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
type FaucetAnswer = 'included' | 'pending' | 'mainnet' | 'validator' | 'funded' | 'empty' | 'rejected';
let faucetAnswer: FaucetAnswer = 'included';
let faucetBodies: string[] = [];
const FAUCET_TXID = 'd'.repeat(64);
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
    if (url === '/api/v1/status') return reply(200, { chainId: 1337, version: 1, network: mirrorNetwork, height: 42, tip: 'ab'.repeat(32) });
    if (url === `/api/v1/accounts/${ADDRESS0}`) return reply(200, { address: ADDRESS0, balance: '2', sequence: 1 });
    if (url === `/api/v1/accounts/${NODE_KEY_ADDRESS}`) return reply(200, { address: NODE_KEY_ADDRESS, balance: '2', sequence: 1 });
    // The mirror's cell route: the text of the cell, or 404 with the height while the mirror does not have the cell
    if (url === `/api/v1/cell?key=${encodeURIComponent(NSkey.contractByName(CONTRACT_NAME))}`) return reply(200, { key: NSkey.contractByName(CONTRACT_NAME), value: CONTRACT, height: 42 });
    if (url === `/api/v1/cell?key=${encodeURIComponent(NSkey.contractByName(BROKEN_NAME))}`) return reply(200, { key: NSkey.contractByName(BROKEN_NAME), value: 'not an address', height: 42 });
    if (url.startsWith('/api/v1/cell?key=')) return reply(404, { error: 'ERR_KEY_NOT_FOUND', message: 'Cell not found', details: { height: 42 } });
    if (url === `/api/v1/accounts/${ADDRESS0}/transactions?limit=20`) {
        return reply(200, { transactions: [{ txid: 'a'.repeat(64), type: 'transfer', from: OTHER, to: ADDRESS0, amount: '2', asset: 'SBRIT', timestamp: 1760700000000, blockCount: 7 }] });
    }
    if (url === `/api/v1/transactions/${TXID}`) return reply(200, { txid: TXID, type: 'transfer', from: OTHER, to: ADDRESS0, amount: '2', asset: 'SBRIT', timestamp: 1760700000123, blockCount: 7, position: 0 });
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
            clearCommands();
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

    it('wallet-balance and wallet-transactions use the unlocked wallet', async () => {
        reset();
        await walletBalanceCmd.handler([]);
        assert.match(output(), new RegExp(`Address:\\s+${ADDRESS0}`));
        assert.match(output(), /Balance:\s+2 SBRIT/);
        reset();
        await walletTransactionsCmd.handler([]);
        assert.match(output(), /received/);
        assert.match(output(), new RegExp(OTHER));
        assert.match(output(), new RegExp('a'.repeat(64)));
        reset();
        await walletTransactionsCmd.handler(['0', '0', '--count', '0']);
        assert.match(errors.join('\n'), /--count must be a positive integer/);
    });

    it('formats a history row with the direction seen from the wallet address', () => {
        const row = formatTransactionRow({ txid: 'f'.repeat(64), type: 'transfer', from: ADDRESS0, to: OTHER, amount: '1', timestamp: 1760700000000 }, ADDRESS0);
        assert.match(row, /sent/);
        assert.match(row, new RegExp(OTHER));
        const call = formatTransactionRow({ txid: 'f'.repeat(64), type: 'contract_call', from: ADDRESS0, to: OTHER, amount: '0', timestamp: 0, method: 'register' }, ADDRESS0);
        assert.match(call, /call register/);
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
        assert.deepEqual(JSON.parse(output()), { txid: TXID, amount: '2.00000000', asset: 'SBRIT', blockheight: 7, time: 1760700000, type: 'transfer', from: OTHER, to: ADDRESS0 });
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

    it('getaddress prints the address of a compressed public key and refuses anything else, with no request', async () => {
        assert.equal(walletCommands.includes(getAddressCmd), true);
        reset();
        await getAddressCmd.handler([NODE_KEY.publicKey]);
        assert.equal(output(), NODE_KEY_ADDRESS);
        assert.deepEqual(errors, []);
        reset();
        await getAddressCmd.handler([NODE_KEY.publicKey.toUpperCase()]);
        assert.equal(output(), NODE_KEY_ADDRESS);
        for (const bad of [`04${'a'.repeat(64)}`, NODE_KEY.publicKey.slice(2), `${NODE_KEY.publicKey}00`, `zz${NODE_KEY.publicKey.slice(2)}`, NODE_KEY_ADDRESS]) {
            reset();
            await getAddressCmd.handler([bad]);
            assert.match(errors.join('\n'), /The public key must be a compressed public key: 66 hex characters that start with 02 or 03/);
            assert.equal(output(), '');
        }
        reset();
        await getAddressCmd.handler([]);
        assert.match(errors.join('\n'), /Usage: getaddress <public key>/);
        reset();
        await getAddressCmd.handler([NODE_KEY.publicKey, NODE_KEY.publicKey]);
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
        const call = ['--contract', CONTRACT, '--method', 'register', '--data', `{"validatorId":"validator3","signing_pubkey":"${NODE_KEY.publicKey}"}`];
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
            await contractCallSendCmd.handler([...call, '--private-key', NODE_KEY.privateKey, '--yes']);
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
            assert.ok(JSON.stringify(submitted[0].signature).includes(NODE_KEY.publicKey));
            // The status, the sender's account and the contract are read from the mirror, as without the option
            assert.deepEqual(mirrorRequests, ['GET /api/v1/status', `GET /api/v1/accounts/${NODE_KEY_ADDRESS}`, `GET /api/v1/contracts/${CONTRACT}`]);

            // --from that names the address of the key is accepted; the key is taken in upper case as well
            reset();
            await contractCallSendCmd.handler([...call, '--from', NODE_KEY_ADDRESS, '--private-key', NODE_KEY.privateKey.toUpperCase(), '--yes']);
            assert.equal(output(), SUBMITTED_TXID);
            assert.equal(submitted[0].from, NODE_KEY_ADDRESS);

            // The review names the derived address and the signing key, and never the key
            reset();
            await contractCallSendCmd.handler([...call, '--private-key', NODE_KEY.privateKey]);
            assert.ok(lines.includes(`From:     ${NODE_KEY_ADDRESS}`));
            assert.ok(lines.includes('Signing key: --private-key'));
            assert.match(errors.join('\n'), /No terminal to confirm the contract call on/);
            assert.equal([...lines, ...errors].join('\n').includes(NODE_KEY.privateKey), false);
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
        await contractCallSendCmd.handler([...call, '--from', ADDRESS0, '--private-key', NODE_KEY.privateKey, '--yes']);
        assert.ok(errors.join('\n').includes(`--from ${ADDRESS0} is not the address of the --private-key, which is ${NODE_KEY_ADDRESS}`));
        assert.equal([...lines, ...errors].join('\n').includes(NODE_KEY.privateKey), false);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);

        // Too short, too long, not hex: not 64 hex characters. Zero and a number above the order of the curve: 64 hex characters that are no key
        const malformed: Array<[string, RegExp]> = [
            [NODE_KEY.privateKey.slice(1), /--private-key must be a private key of 64 hex characters/],
            [`${NODE_KEY.privateKey}ab`, /--private-key must be a private key of 64 hex characters/],
            [`zz${NODE_KEY.privateKey.slice(2)}`, /--private-key must be a private key of 64 hex characters/],
            ['0'.repeat(64), /--private-key is not a valid private key/],
            ['f'.repeat(64), /--private-key is not a valid private key/]
        ];
        for (const [key, message] of malformed) {
            reset();
            await contractCallSendCmd.handler([...call, '--private-key', key, '--yes']);
            assert.equal(errors.length, 1);
            assert.match(errors[0], message);
            assert.equal([...lines, ...errors].join('\n').includes(key), false);
            assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        }

        // The option without a value
        reset();
        await contractCallSendCmd.handler([...call, '--yes', '--private-key']);
        assert.match(errors.join('\n'), /--private-key must be a private key of 64 hex characters/);
        assert.deepEqual([mirrorRequests, nodeRequests], [[], []]);
        assert.equal(output(), '');
    });
});
