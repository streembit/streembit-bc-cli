/**
 * The HD wallet of the CLI: keys, file, accounts and addresses from the SDK, balances from a fake read mirror. The node address
 * points at a closed port, so a read that went to the Accountable Node would fail the test. WALLET_DATA_DIR points at a temporary directory for the whole file.
 * The network is devnet: --network is given as a user gives it, and registered with the SDK as the CLI does at its start.
 *
 * The rule of these tests: if a test failed, the fix would be in the CLI's code. The encryption of the wallet file, the
 * derivation, the signatures and the rules of accounts and addresses are the SDK's and are tested there. The tests work on
 * a wallet file that is written once with light key derivation settings and opened through the CLI's own path. A wallet
 * file as the CLI writes it is made once in the whole suite, by wallet-restore in the tests of the commands.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server, IncomingMessage, ServerResponse } from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'streembit-cli-wallet-'));
process.env.WALLET_DATA_DIR = tempDir;
process.argv.push('--network', 'devnet');
delete process.env.CHAIN_ID;

import { configureApi, configureReadApi, WalletRuleError } from 'streembit-bc-sdk/api';
import { configureNetwork, createWalletFile, deriveFromSeed, seedFromMnemonic, walletSchemeOf } from 'streembit-bc-sdk';
import { CHAIN_ID } from 'streembit-bc-types';
import { spawn } from 'node:child_process';
import { HDWallet } from '../src/wallet';
import { withFileLock, writeJsonToFile, readJsonFromFile } from '../src/files';
import { WalletPath, DataDir, Network, ChainId, CommandLine, ReadUrl, NodeUrl } from '../src/config';

/** The BIP-39 test phrase of 24 words */
const MNEMONIC = `${'abandon '.repeat(23)}art`;
const PASSWORD = 'Wallet-File#2026';
/** The scheme of a new wallet, as the SDK gives it */
const WALLET_SCHEME = walletSchemeOf();
/** The address of an account and address index of the test phrase, derived by the SDK with the scheme of a new wallet */
const addressOf = (accountIndex: number, addressIndex: number): string => deriveFromSeed(seedFromMnemonic(MNEMONIC), WALLET_SCHEME, accountIndex, addressIndex).address;
const ADDRESS0 = addressOf(0, 0);
const ADDRESS1 = addressOf(0, 1);

let server: Server;

/** The accounts of the fake mirror: address 0 holds 12.5 at sequence 3, address 1 spent everything (0 at sequence 2); a test adds others; the rest are unseen */
const mirrorAccounts = new Map<string, { balance: string; sequence: number }>([
    [ADDRESS0, { balance: '12.5', sequence: 3 }],
    [ADDRESS1, { balance: '0', sequence: 2 }]
]);

/** The list reads the fake mirror received: the number of addresses each one asked about */
let accountQueries: number[] = [];

function handle(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url || '';
    const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    // The list read of the mirror: one entry per address asked, in the order asked, an unseen address as balance 0 and sequence 0
    if (req.method === 'POST' && url === '/api/v1/accounts/query') {
        let text = '';
        req.on('data', chunk => { text += chunk; });
        req.on('end', () => {
            const asked = (JSON.parse(text) as { addresses: string[] }).addresses;
            accountQueries.push(asked.length);
            reply(200, { accounts: asked.map(address => ({ address, ...(mirrorAccounts.get(address) ?? { balance: '0', sequence: 0 }) })), height: 42 });
        });
        return;
    }
    const match = url.match(/^\/api\/v1\/accounts\/([^/?]+)$/);
    if (match) {
        const address = decodeURIComponent(match[1]);
        return reply(200, { address, ...(mirrorAccounts.get(address) ?? { balance: '0', sequence: 0 }) });
    }
    reply(404, { error: 'ERR_KEY_NOT_FOUND', message: 'not found' });
}

/** The wallet file as it is on the disk */
function walletFile(): { scheme: string; network: string; kdf: string; metadata: { lastUsedAddress?: Record<string, number>; addressLabels?: Record<string, string> } } {
    return JSON.parse(fs.readFileSync(WalletPath(), 'utf-8'));
}

describe('HDWallet (CLI)', () => {
    before(async () => {
        server = createServer(handle);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('server has no port');
        configureReadApi(`http://127.0.0.1:${address.port}`);
        configureApi('http://127.0.0.1:1');
        configureNetwork('devnet');
        // The wallet file of the tests: written once with light key derivation settings, which the file carries, and opened as the CLI opens any wallet file
        await writeJsonToFile(WalletPath(), await createWalletFile(MNEMONIC, PASSWORD, { network: 'devnet', scheme: WALLET_SCHEME, metadata: {}, kdfParams: { N: 16, r: 1, p: 1, dkLen: 32 } }));
        await HDWallet.initialize(PASSWORD);
    });

    after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('hands out the next address with its label, lists what the file tracks, finds the key of an address and keeps a label as a note', async () => {
        const loaded = HDWallet.getInstance();
        assert.equal(HDWallet.isAuthenticated(), true);
        // index 0 is the wallet's own address, tracked from the start: the first next address is index 1 of account 0, the only account
        const first = await loaded.getNextAddress('savings');
        assert.deepEqual(first, { address: ADDRESS1, index: 1, accountIndex: 0, label: 'savings' });
        const next = await loaded.getNextAddress();
        assert.deepEqual(next, { address: addressOf(0, 2), index: 2, accountIndex: 0 });
        const known = await loaded.listKnownAddresses();
        assert.deepEqual(known.map(k => [k.accountIndex, k.addressIndex, k.label]), [[0, 0, undefined], [0, 1, 'savings'], [0, 2, undefined]]);

        // The key pair of an address is found by the address; an address of an account that is not opened is not in the wallet
        const found = await loaded.getAccountByAddress(ADDRESS1);
        assert.deepEqual([found?.accountIndex, found?.addressIndex, found?.scheme, found?.address], [0, 1, WALLET_SCHEME, ADDRESS1]);
        assert.equal(await loaded.getAccountByAddress(addressOf(5, 0)), null);

        // A label is a note on an address: it changes no tracked address
        await loaded.setAddressLabel(ADDRESS0, 'main');
        assert.deepEqual(walletFile().metadata.lastUsedAddress, { 0: 2 });
        await loaded.setAddressLabel(ADDRESS0);
        assert.deepEqual((await loaded.listKnownAddresses()).map(k => k.label), [undefined, 'savings', undefined]);
    });

    it('aggregates the tracked addresses and discovers the used ones with their account', async () => {
        const wallet = HDWallet.getInstance();
        // The balances come from one discovery, which is one list read of the mirror: no address is read a second time
        accountQueries = [];
        const aggregate = await wallet.aggregateBalances();
        assert.equal(accountQueries.length, 1);
        assert.equal(aggregate.totals.get('SBRIT'), '12.5');
        assert.deepEqual(aggregate.addresses.map(entry => [entry.accountIndex, entry.addressIndex, entry.balances.get('SBRIT'), entry.sequence]), [[0, 0, '12.5', 3], [0, 1, '0', 2], [0, 2, '0', 0]]);

        // An address is used when it holds SBRIT or has sent a transaction; a discovery that finds nothing new leaves the file as it is
        const before = fs.readFileSync(WalletPath(), 'utf-8');
        const used = await wallet.discover();
        assert.deepEqual(used.map(u => [u.accountIndex, u.addressIndex, u.address, u.balance, u.sequence]), [[0, 0, ADDRESS0, '12.5', 3], [0, 1, ADDRESS1, '0', 2]]);
        assert.equal(fs.readFileSync(WalletPath(), 'utf-8'), before);
    });

    it('stores what the SDK hands out and finds: a new account, a new address in the latest account, a discovered address; a refusal changes nothing', async () => {
        const wallet = HDWallet.getInstance();

        // Account 0 has a used address: account 1 is opened, and its first address is tracked in the file
        const opened = await wallet.addAccount();
        assert.deepEqual([opened.accountIndex, opened.addressIndex, opened.address], [1, 0, addressOf(1, 0)]);
        assert.deepEqual(walletFile().metadata.lastUsedAddress, { 0: 2, 1: 0 });

        // A refusal by a rule of the SDK reaches the caller as it came, and the file is not changed
        const before = fs.readFileSync(WalletPath(), 'utf-8');
        await assert.rejects(wallet.addAccount(), (error: unknown) => error instanceof WalletRuleError && error.reason === 'account-not-used' && error.accountIndex === 1);
        assert.equal(fs.readFileSync(WalletPath(), 'utf-8'), before);

        // A new address is made in the latest account, with its label, in one write
        assert.deepEqual(await wallet.getNextAddress('shop'), { address: addressOf(1, 1), index: 1, accountIndex: 1, label: 'shop' });
        assert.deepEqual(walletFile().metadata.lastUsedAddress, { 0: 2, 1: 1 });
        assert.equal(walletFile().metadata.addressLabels?.[addressOf(1, 1)], 'shop');

        // A payment to an address the file does not track yet: the discovery finds it, and it is tracked from then on with the labels kept
        mirrorAccounts.set(addressOf(0, 5), { balance: '1.5', sequence: 0 });
        const used = await wallet.discover();
        assert.deepEqual(used.map(u => [u.accountIndex, u.addressIndex, u.balance]), [[0, 0, '12.5'], [0, 1, '0'], [0, 5, '1.5']]);
        assert.deepEqual(walletFile().metadata.lastUsedAddress, { 0: 5, 1: 1 });
        assert.equal(walletFile().metadata.addressLabels?.[addressOf(1, 1)], 'shop');
        assert.equal((await wallet.aggregateBalances()).totals.get('SBRIT'), '14');
        assert.equal((await wallet.getAccountByAddress(addressOf(0, 5)))?.addressIndex, 5);
    });

    it('reports the file, backs it up without overwriting, and installs a backup in place of the wallet file with a copy of the replaced one kept', async () => {
        const info = await HDWallet.fileInfo();
        assert.equal(info.path, WalletPath());
        assert.equal(info.version, 1);
        assert.equal(info.addressCount, (await HDWallet.getInstance().listKnownAddresses()).length);

        const backup = path.join(tempDir, 'backup.json');
        assert.equal(await HDWallet.backupTo(backup), backup);
        assert.deepEqual(JSON.parse(fs.readFileSync(backup, 'utf-8')), JSON.parse(fs.readFileSync(WalletPath(), 'utf-8')));
        await assert.rejects(HDWallet.backupTo(backup), /already exists/);

        // The wallet file changes after the backup; installing the backup puts it back and keeps the replaced file beside it
        await HDWallet.getInstance().setAddressLabel(ADDRESS0, 'after the backup');
        const replacedContent = fs.readFileSync(WalletPath(), 'utf-8');
        const copy = await HDWallet.installBackup(backup, PASSWORD);
        assert.ok(copy !== null && fs.existsSync(copy), String(copy));
        assert.equal(fs.readFileSync(copy as string, 'utf-8'), replacedContent);
        assert.equal(fs.readFileSync(WalletPath(), 'utf-8'), fs.readFileSync(backup, 'utf-8'));
        HDWallet.clearSession();
        const wallet = await HDWallet.initialize(PASSWORD);
        assert.equal((await wallet.listKnownAddresses()).find(entry => entry.address === ADDRESS0)?.label, undefined);
    });

    it('a password change with a wrong current password is reported as such and leaves the wallet file as it was', async () => {
        const before = fs.readFileSync(WalletPath(), 'utf-8');
        await assert.rejects(HDWallet.changePassword('Wrong-Password#2026', 'Second-Password#2026'), /^Error: Invalid current password$/);
        assert.equal(fs.readFileSync(WalletPath(), 'utf-8'), before);
        assert.equal(fs.existsSync(`${WalletPath()}.lock`), false);
    });

    it('replaces a file in one step: a reader never finds it half-written, and no temporary file is left', async () => {
        const dir = path.join(tempDir, 'atomic');
        const target = path.join(dir, 'data.json');
        const small = { name: 'small', filler: 'a'.repeat(1000) };
        const large = { name: 'large', filler: 'b'.repeat(1024 * 1024) };

        await writeJsonToFile(target, small);
        assert.deepEqual(await readJsonFromFile(target), small);
        assert.deepEqual(fs.readdirSync(dir), ['data.json']);

        // While the file is rewritten again and again, every read parses and is one of the two contents in full
        let writing = true;
        let reads = 0;
        const problems: string[] = [];
        const reader = (async () => {
            while (writing) {
                try {
                    const text = fs.readFileSync(target, 'utf-8');
                    const parsed = JSON.parse(text);
                    if (parsed.filler.length !== (parsed.name === 'small' ? small : large).filler.length) problems.push(`cut content of ${text.length} characters`);
                } catch (error) {
                    problems.push(error instanceof Error ? error.message : String(error));
                }
                reads++;
                await new Promise(resolve => setTimeout(resolve, 1));
            }
        })();
        try {
            for (let round = 0; round < 40; round++) {
                await writeJsonToFile(target, round % 2 === 0 ? large : small);
            }
        } finally {
            // The reader is stopped whatever happens to the writes: left running it would read for ever
            writing = false;
            await reader;
        }
        assert.ok(reads > 20, `only ${reads} reads`);
        assert.deepEqual(problems.slice(0, 3), []);
        assert.deepEqual(fs.readdirSync(dir), ['data.json']);

        // A write that fails leaves the file as it was and no temporary file
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        await assert.rejects(writeJsonToFile(target, circular));
        fs.mkdirSync(path.join(dir, 'folder'));
        await assert.rejects(writeJsonToFile(path.join(dir, 'folder'), small));
        assert.deepEqual(fs.readdirSync(dir).sort(), ['data.json', 'folder']);
        assert.equal((await readJsonFromFile<{ name: string }>(target)).name, 'small');

        // The permissions of an existing file are kept (POSIX; Windows has no such permissions)
        if (process.platform !== 'win32') {
            fs.chmodSync(target, 0o600);
            await writeJsonToFile(target, small);
            assert.equal(fs.statSync(target).mode & 0o777, 0o600);
        }
    });

    it('runs one action at a time under the wallet file lock, frees it after a failure and takes over a lock left by a dead process', async () => {
        const target = path.join(tempDir, 'locked.json');
        const lockPath = `${target}.lock`;

        // Three actions started together never overlap, and the lock file is gone after each
        let running = 0;
        let overlapped = false;
        const order: number[] = [];
        await Promise.all([1, 2, 3].map(id => withFileLock(target, async () => {
            if (++running > 1) overlapped = true;
            assert.equal(fs.existsSync(lockPath), true);
            await new Promise(resolve => setTimeout(resolve, 60));
            order.push(id);
            running--;
        })));
        assert.equal(overlapped, false);
        assert.equal(order.length, 3);
        assert.equal(fs.existsSync(lockPath), false);

        // An action that throws frees the lock, and its error reaches the caller
        await assert.rejects(withFileLock(target, async () => { throw new Error('write failed'); }), /write failed/);
        assert.equal(fs.existsSync(lockPath), false);
        assert.equal(await withFileLock(target, async () => 'next'), 'next');

        // A lock older than the stale age, left by a process that died, is taken over
        fs.writeFileSync(lockPath, 'dead-process');
        const old = new Date(Date.now() - 60000);
        fs.utimesSync(lockPath, old, old);
        assert.equal(await withFileLock(target, async () => 'took over'), 'took over');
        assert.equal(fs.existsSync(lockPath), false);

        // A fresh lock of another process is waited for, not taken: the action runs only after that lock is gone
        fs.writeFileSync(lockPath, 'live-process');
        let ran = false;
        const waiting = withFileLock(target, async () => { ran = true; });
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(ran, false);
        assert.equal(fs.readFileSync(lockPath, 'utf-8'), 'live-process');
        fs.rmSync(lockPath);
        await waiting;
        assert.equal(ran, true);
        assert.equal(fs.existsSync(lockPath), false);
    });

    it('gives two requests for a new address that are made at the same time different addresses, each recorded with its label', async () => {
        const wallet = HDWallet.getInstance();
        const [one, two] = await Promise.all([wallet.getNextAddress('deposit-0'), wallet.getNextAddress('deposit-1')]);
        assert.notEqual(one.address, two.address);
        assert.deepEqual([one.index, two.index].sort((a, b) => a - b), [2, 3]);
        const known = await wallet.listKnownAddresses();
        assert.deepEqual([one, two].map(given => known.find(entry => entry.address === given.address)?.label), ['deposit-0', 'deposit-1']);
        assert.equal(fs.existsSync(`${WalletPath()}.lock`), false);
    });

    it('reads the network from --network and the chain from CHAIN_ID: mainnet and the first chain when they are not given', () => {
        const argv = process.argv;
        try {
            // A user who states nothing is on mainnet, on the first chain of the network
            process.argv = [argv[0], argv[1]];
            assert.equal(Network(), 'mainnet');
            assert.deepEqual(CommandLine(), []);
            assert.equal(ChainId(), undefined);
            process.env.CHAIN_ID = String(CHAIN_ID.DEVNET_2);
            assert.equal(ChainId(), CHAIN_ID.DEVNET_2);
            process.env.CHAIN_ID = 'four';
            assert.throws(() => ChainId(), /CHAIN_ID must be a whole number/);
            delete process.env.CHAIN_ID;

            // The option stands anywhere on the command line, and the command gets its own arguments without it
            process.argv = [argv[0], argv[1], 'getbalance', '--network', 'testnet', '--account', '1'];
            assert.equal(Network(), 'testnet');
            assert.deepEqual(CommandLine(), ['getbalance', '--account', '1']);
            process.argv = [argv[0], argv[1], '--network=devnet', 'help'];
            assert.equal(Network(), 'devnet');
            assert.deepEqual(CommandLine(), ['help']);

            // The option without a name is refused, never read as mainnet
            for (const args of [['help', '--network'], ['--network', '--yes'], ['--network=']]) {
                process.argv = [argv[0], argv[1], ...args];
                assert.throws(() => Network(), /--network needs the name of a network: mainnet, testnet, devnet/);
                assert.throws(() => CommandLine(), /--network needs the name of a network/);
            }

            // NETWORK in the environment names nothing
            process.env.NETWORK = 'testnet';
            process.argv = [argv[0], argv[1]];
            assert.equal(Network(), 'mainnet');
        } finally {
            delete process.env.CHAIN_ID;
            delete process.env.NETWORK;
            process.argv = argv;
        }
        assert.equal(Network(), 'devnet');
    });

    it('keeps the wallet file of mainnet in the wallet folder and of a test network in the folder of its name under it, and in WALLET_DATA_DIR as given on every network', () => {
        const argv = process.argv;
        const mainnetDir = path.join(os.homedir(), '.streembit', 'wallet');
        try {
            delete process.env.WALLET_DATA_DIR;
            process.argv = [argv[0], argv[1]];
            assert.deepEqual([DataDir(), WalletPath()], [mainnetDir, path.join(mainnetDir, 'wallet.json')]);
            process.argv = [argv[0], argv[1], '--network', 'mainnet'];
            assert.equal(DataDir(), mainnetDir);
            for (const network of ['testnet', 'devnet']) {
                process.argv = [argv[0], argv[1], 'getwalletinfo', '--network', network];
                assert.deepEqual([DataDir(), WalletPath()], [path.join(mainnetDir, network), path.join(mainnetDir, network, 'wallet.json')]);
            }
            // The folder the user sets is used as given, whatever the network
            process.env.WALLET_DATA_DIR = tempDir;
            for (const args of [[], ['--network', 'testnet'], ['--network', 'devnet']]) {
                process.argv = [argv[0], argv[1], ...args];
                assert.equal(DataDir(), tempDir);
            }
        } finally {
            process.env.WALLET_DATA_DIR = tempDir;
            process.argv = argv;
        }
        assert.equal(WalletPath(), path.join(tempDir, 'wallet.json'));
    });

    it('takes the two addresses from the registry package for the network and chain, READ_URL and NODE_URL each in its place when set, and has none on a network the registry publishes none for', () => {
        const saved = { READ_URL: process.env.READ_URL, NODE_URL: process.env.NODE_URL };
        try {
            delete process.env.READ_URL;
            delete process.env.NODE_URL;
            configureNetwork('mainnet');
            const published = JSON.parse(fs.readFileSync(require.resolve('streembit-blockchain-registry/client-settings/mainnet.json'), 'utf8')).chains[String(CHAIN_ID.MAINNET)];
            assert.match(published.readUrl, /^https:\/\/[^/]+$/);
            assert.match(published.nodeUrl, /^https:\/\/[^/]+$/);
            assert.deepEqual([ReadUrl(), NodeUrl()], [published.readUrl, published.nodeUrl]);
            // One variable set: that address is the user's, the other stays the published one
            process.env.READ_URL = ' http://127.0.0.1:8090/ ';
            assert.deepEqual([ReadUrl(), NodeUrl()], ['http://127.0.0.1:8090', published.nodeUrl]);
            delete process.env.READ_URL;
            process.env.NODE_URL = 'http://127.0.0.1:8080';
            assert.deepEqual([ReadUrl(), NodeUrl()], [published.readUrl, 'http://127.0.0.1:8080']);

            // devnet has no client settings file: each address is the user's or there is none
            configureNetwork('devnet');
            assert.equal(NodeUrl(), 'http://127.0.0.1:8080');
            assert.throws(() => ReadUrl(), new RegExp(`No addresses are published for devnet, chain ${CHAIN_ID.DEVNET_1}\\. Set READ_URL .* and NODE_URL `));
            delete process.env.NODE_URL;
            assert.throws(() => NodeUrl(), /No addresses are published for devnet/);
        } finally {
            for (const name of ['READ_URL', 'NODE_URL'] as const) {
                if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
            }
            configureNetwork('devnet');
        }
    });

    it('does not start with a --network that is not a network, a CHAIN_ID that is not one of the network, or without addresses on a network that has none published: the command ends with an error and exit code 1', async () => {
        const mirror = server.address();
        if (!mirror || typeof mirror === 'string') throw new Error('server has no port');
        const local = { READ_URL: `http://127.0.0.1:${mirror.port}`, NODE_URL: 'http://127.0.0.1:1' };
        const { READ_URL: _read, NODE_URL: _node, NETWORK: _network, CHAIN_ID: _chain, ...clean } = process.env;
        const start = (args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> => new Promise(resolve => {
            const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...clean, FORCE_COLOR: '0', ...env } });
            let out = '';
            let err = '';
            child.stdout.on('data', chunk => { out += chunk; });
            child.stderr.on('data', chunk => { err += chunk; });
            child.on('close', code => resolve({ code, out: out.trim(), err: err.trim() }));
        });
        const validate = ['validateaddress', ADDRESS0];
        const [unknownNetwork, noName, foreignChain, notNumber, secondChain, optionLast, noAddresses, readOnly, published, ignored] = await Promise.all([
            start(['--network', 'moonnet', ...validate], local),
            start([...validate, '--network'], local),
            start(['--network', 'devnet', ...validate], { ...local, CHAIN_ID: String(CHAIN_ID.MAINNET) }),
            start(['--network', 'devnet', ...validate], { ...local, CHAIN_ID: 'four' }),
            start(['--network', 'devnet', ...validate], { ...local, CHAIN_ID: String(CHAIN_ID.DEVNET_2) }),
            start([...validate, '--network=devnet'], local),
            start(['--network', 'devnet', ...validate], {}),
            start(['--network', 'devnet', ...validate], { READ_URL: local.READ_URL }),
            // mainnet, nothing set: the addresses are the published ones, and help sends no request
            start(['help', 'validateaddress'], {}),
            // NETWORK in the environment is not read: the run is on mainnet with the published addresses
            start(['help', 'validateaddress'], { NETWORK: 'devnet' })
        ]);
        assert.deepEqual([unknownNetwork.code, unknownNetwork.out], [1, '']);
        assert.match(unknownNetwork.err, /Fatal error: Unknown network "moonnet"/);
        assert.deepEqual([noName.code, noName.out], [1, '']);
        assert.match(noName.err, /Fatal error: --network needs the name of a network: mainnet, testnet, devnet/);
        assert.deepEqual([foreignChain.code, foreignChain.out], [1, '']);
        assert.match(foreignChain.err, new RegExp(`Fatal error: Unknown chain id "${CHAIN_ID.MAINNET}" of devnet`));
        assert.deepEqual([notNumber.code, notNumber.out], [1, '']);
        assert.match(notNumber.err, /Fatal error: CHAIN_ID must be a whole number/);
        // The second chain of the network is one of its chains, and the option may follow the command: the command runs
        for (const run of [secondChain, optionLast]) {
            assert.equal(run.code, 0, run.err);
            assert.deepEqual(JSON.parse(run.out), { isvalid: true, address: ADDRESS0, iscontract: false });
        }
        for (const run of [noAddresses, readOnly]) {
            assert.deepEqual([run.code, run.out], [1, '']);
            assert.match(run.err, new RegExp(`Fatal error: No addresses are published for devnet, chain ${CHAIN_ID.DEVNET_1}\\. Set READ_URL .* and NODE_URL `));
        }
        for (const run of [published, ignored]) {
            assert.equal(run.code, 0, run.err);
            assert.match(run.out, /validateaddress/);
        }
    });
});
