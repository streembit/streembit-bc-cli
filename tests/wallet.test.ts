/**
 * The HD wallet of the CLI: keys, file, accounts and addresses from the SDK, balances from a fake read mirror. The node address
 * points at a closed port, so a read that went to the Accountable Node would fail the test. WALLET_DATA_DIR points at a temporary directory for the whole file.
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

import { configureApi, configureReadApi, WalletRuleError } from 'streembit-bc-sdk/api';
import { createUserAddress, deriveFromSeed, seedFromMnemonic, DEFAULT_WALLET_SCHEME, ADDRESS_GAP_LIMIT } from 'streembit-bc-sdk';
import { spawn } from 'node:child_process';
import { HDWallet } from '../src/wallet';
import { withFileLock, writeJsonToFile, readJsonFromFile } from '../src/files';
import { WalletPath, Network, setNetwork } from '../src/config';

/** The BIP-39 test phrase of 24 words; the SDK refuses one of 12 */
const MNEMONIC = `${'abandon '.repeat(23)}art`;
const MNEMONIC_12_WORDS = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PASSWORD = 'Wallet-File#2026';
/** The address of an account and address index of the test phrase, derived by the SDK with the scheme of a new wallet */
const addressOf = (accountIndex: number, addressIndex: number): string => deriveFromSeed(seedFromMnemonic(MNEMONIC), DEFAULT_WALLET_SCHEME, accountIndex, addressIndex).address;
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
        setNetwork('devnet');
    });

    after(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('derives the same addresses as the SDK with the scheme of a new wallet and refuses an invalid phrase', async () => {
        const wallet = await HDWallet.createNew(PASSWORD, MNEMONIC);
        const account = wallet.getAccount(0, 0);
        assert.equal(DEFAULT_WALLET_SCHEME, 'ed25519');
        assert.equal(account.address, ADDRESS0);
        assert.equal(account.address, createUserAddress(account));
        assert.equal(account.scheme, DEFAULT_WALLET_SCHEME);
        assert.equal(account.address.length, 52);
        assert.equal('path' in account, false);
        await assert.rejects(HDWallet.createNew(PASSWORD, 'invalid mnemonic phrase'), /Invalid mnemonic phrase/);
        await assert.rejects(HDWallet.createNew(PASSWORD, MNEMONIC_12_WORDS), /Invalid mnemonic phrase/);
        HDWallet.clearSession();
    });

    it('creates, saves, reloads and tracks addresses in the data directory, with the scheme in the file', async () => {
        assert.equal(await HDWallet.exists(), false);
        const created = await HDWallet.createNew(PASSWORD, MNEMONIC);
        await created.saveToFile(PASSWORD);
        assert.equal(await HDWallet.exists(), true);
        assert.ok(fs.existsSync(WalletPath()));
        assert.equal(walletFile().scheme, DEFAULT_WALLET_SCHEME);

        HDWallet.clearSession();
        assert.equal(HDWallet.isAuthenticated(), false);
        const loaded = await HDWallet.initialize(PASSWORD);
        assert.equal(loaded.getMnemonic(), MNEMONIC);
        assert.equal(HDWallet.isAuthenticated(), true);
        assert.equal(loaded.getAccount(0, 0).scheme, DEFAULT_WALLET_SCHEME);

        // index 0 is the wallet's own address, tracked from the start: the first next address is index 1 of account 0, the only account
        const first = await loaded.getNextAddress('savings');
        assert.deepEqual(first, { address: ADDRESS1, index: 1, accountIndex: 0, label: 'savings' });
        const next = await loaded.getNextAddress();
        assert.deepEqual(next, { address: addressOf(0, 2), index: 2, accountIndex: 0 });
        const known = await loaded.listKnownAddresses();
        assert.deepEqual(known.map(k => [k.accountIndex, k.addressIndex, k.label]), [[0, 0, undefined], [0, 1, 'savings'], [0, 2, undefined]]);

        // The key pair of an address is found by the address; an address of an account that is not opened is not in the wallet
        const found = await loaded.getAccountByAddress(ADDRESS1);
        assert.deepEqual([found?.accountIndex, found?.addressIndex, found?.scheme, found?.address], [0, 1, DEFAULT_WALLET_SCHEME, ADDRESS1]);
        assert.equal(await loaded.getAccountByAddress(addressOf(5, 0)), null);

        // A label is a note on an address: it changes no tracked address
        await loaded.setAddressLabel(ADDRESS0, 'main');
        assert.deepEqual(walletFile().metadata.lastUsedAddress, { 0: 2 });
        await loaded.setAddressLabel(ADDRESS0);
        assert.deepEqual((await loaded.listKnownAddresses()).map(k => k.label), [undefined, 'savings', undefined]);
    });

    it('refuses a wrong password on reload', async () => {
        HDWallet.clearSession();
        await assert.rejects(HDWallet.initialize('Wrong-Password#2026'), /Decryption failed/);
        await HDWallet.initialize(PASSWORD);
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

    it('opens the next account only after the latest one was paid, makes new addresses in it, and stops at the gap limit', async () => {
        const wallet = HDWallet.getInstance();
        const refusedWith = (reason: string, accountIndex: number) => (error: unknown): boolean => error instanceof WalletRuleError && error.reason === reason && error.accountIndex === accountIndex;

        // Account 0 has a used address: account 1 is opened, and its first address is tracked
        const opened = await wallet.addAccount();
        assert.deepEqual([opened.accountIndex, opened.addressIndex, opened.address], [1, 0, addressOf(1, 0)]);
        assert.deepEqual(walletFile().metadata.lastUsedAddress, { 0: 2, 1: 0 });

        // Account 1 has no used address: no further account, and the file is not changed
        const before = fs.readFileSync(WalletPath(), 'utf-8');
        await assert.rejects(wallet.addAccount(), refusedWith('account-not-used', 1));
        assert.equal(fs.readFileSync(WalletPath(), 'utf-8'), before);

        // New addresses are made in the latest account, account 1, up to the gap limit of addresses that wait for a payment
        for (let index = 1; index < ADDRESS_GAP_LIMIT; index++) {
            assert.deepEqual(await wallet.getNextAddress(), { address: addressOf(1, index), index, accountIndex: 1 });
        }
        const full = fs.readFileSync(WalletPath(), 'utf-8');
        await assert.rejects(wallet.getNextAddress('one too many'), refusedWith('address-gap', 1));
        assert.equal(fs.readFileSync(WalletPath(), 'utf-8'), full);
        assert.deepEqual(walletFile().metadata.lastUsedAddress, { 0: 2, 1: ADDRESS_GAP_LIMIT - 1 });

        // After a payment to the last of them the next address is made, and the next account can be opened
        mirrorAccounts.set(addressOf(1, ADDRESS_GAP_LIMIT - 1), { balance: '1.5', sequence: 0 });
        assert.deepEqual(await wallet.getNextAddress('after payment'), { address: addressOf(1, ADDRESS_GAP_LIMIT), index: ADDRESS_GAP_LIMIT, accountIndex: 1, label: 'after payment' });
        assert.equal((await wallet.aggregateBalances()).totals.get('SBRIT'), '14');
        assert.notEqual(await wallet.getAccountByAddress(addressOf(1, ADDRESS_GAP_LIMIT)), null);
    });

    it('reports the file, backs it up without overwriting and installs a backup only with its password', async () => {
        const info = await HDWallet.fileInfo();
        assert.equal(info.path, WalletPath());
        assert.equal(info.version, 1);
        assert.equal(info.addressCount, (await HDWallet.getInstance().listKnownAddresses()).length);

        const backup = path.join(tempDir, 'backup.json');
        assert.equal(await HDWallet.backupTo(backup), backup);
        assert.deepEqual(JSON.parse(fs.readFileSync(backup, 'utf-8')), JSON.parse(fs.readFileSync(WalletPath(), 'utf-8')));
        await assert.rejects(HDWallet.backupTo(backup), /already exists/);

        await assert.rejects(HDWallet.installBackup(backup, 'Wrong-Password#2026'));
        assert.equal(HDWallet.isAuthenticated(), true);
        await HDWallet.installBackup(backup, PASSWORD);
        assert.equal(HDWallet.isAuthenticated(), false);
        const wallet = await HDWallet.initialize(PASSWORD);
        assert.equal(wallet.getAccount(0, 0).address, ADDRESS0);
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

    it('gives processes that ask for a new address at the same time different addresses of the latest account', async () => {
        const wallet = HDWallet.getInstance();
        const known = await wallet.listKnownAddresses();
        const latest = Math.max(...known.map(entry => entry.accountIndex));
        const first = Math.max(...known.filter(entry => entry.accountIndex === latest).map(entry => entry.addressIndex)) + 1;
        assert.equal(latest, 1);
        const mirror = server.address();
        if (!mirror || typeof mirror === 'string') throw new Error('server has no port');

        const PROCESSES = 6;
        const runs = await Promise.all(Array.from({ length: PROCESSES }, (_unused, n) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
            const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', 'getnewaddress', `deposit-${n}`], { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WALLET_DATA_DIR: tempDir, WALLET_PASSWORD: PASSWORD, READ_URL: `http://127.0.0.1:${mirror.port}`, FORCE_COLOR: '0' } });
            let out = '';
            let err = '';
            child.stdout.on('data', chunk => { out += chunk; });
            child.stderr.on('data', chunk => { err += chunk; });
            child.on('close', code => resolve({ code, out: out.trim(), err: err.trim() }));
        })));

        for (const run of runs) {
            assert.equal(run.code, 0, run.err);
        }
        const expected = Array.from({ length: PROCESSES }, (_unused, n) => addressOf(latest, first + n));
        assert.deepEqual(runs.map(run => run.out).sort(), [...expected].sort());

        // Every address is recorded with the label of the process that got it, and no lock is left
        const after = await wallet.listKnownAddresses();
        const labels = runs.map(run => after.find(entry => entry.address === run.out)?.label).sort();
        assert.deepEqual(labels, Array.from({ length: PROCESSES }, (_unused, n) => `deposit-${n}`));
        assert.equal(fs.existsSync(`${WalletPath()}.lock`), false);
    });

    it('writes the network it learned from the mirror into a wallet file it saves', async () => {
        setNetwork('testnet');
        assert.equal(Network(), 'testnet');
        assert.throws(() => setNetwork('moonnet'), /Unknown network/);
        const other = path.join(tempDir, 'other', 'wallet.json');
        try {
            await HDWallet.getInstance().saveToFile(PASSWORD, other);
            const saved = JSON.parse(fs.readFileSync(other, 'utf-8'));
            assert.equal(saved.network, 'testnet');
            assert.equal(saved.kdf, 'scrypt');
            assert.equal(saved.scheme, DEFAULT_WALLET_SCHEME);
        } finally {
            setNetwork('devnet');
            // The session goes back to the wallet file of the data directory
            HDWallet.clearSession();
            await HDWallet.initialize(PASSWORD);
        }
        assert.equal(walletFile().network, 'devnet');
    });

    it('changes the password and exports the phrase only with the right one', async () => {
        // The wallet logs the refused passwords and every phrase export to standard error: the lines are collected here and checked, not printed among the test results
        const logged: string[] = [];
        const originalError = console.error;
        console.error = (message?: unknown) => { logged.push(String(message)); };
        try {
            await HDWallet.changePassword(PASSWORD, 'Second-Password#2026');
            await assert.rejects(HDWallet.changePassword(PASSWORD, 'Third-Password#2026'), /Invalid current password/);
            HDWallet.clearSession();
            const wallet = await HDWallet.initialize('Second-Password#2026');
            assert.deepEqual(await wallet.exportMnemonic('Second-Password#2026'), MNEMONIC.split(' '));
            await assert.rejects(wallet.exportMnemonic(PASSWORD), /Invalid password/);
        } finally {
            console.error = originalError;
        }
        assert.deepEqual(logged.map(entry => entry.split(' {')[0]), [
            '[error] Failed to decrypt wallet with current password',
            '[warn] Exporting mnemonic phrase - handle with extreme care',
            '[warn] Exporting mnemonic phrase - handle with extreme care',
            '[error] Failed to export mnemonic'
        ]);
    });

    it('a wallet restored from its phrase alone finds every account and every used address again', async () => {
        // The wallet file is gone with its tracked addresses and labels: the phrase is all there is
        fs.rmSync(WalletPath());
        HDWallet.clearSession();
        const restored = await HDWallet.createNew(PASSWORD, MNEMONIC);
        await restored.saveToFile(PASSWORD);
        assert.deepEqual((await restored.listKnownAddresses()).map(k => [k.accountIndex, k.addressIndex]), [[0, 0]]);

        const used = await restored.discover();
        assert.deepEqual(used.map(u => [u.accountIndex, u.addressIndex, u.balance, u.sequence]), [[0, 0, '12.5', 3], [0, 1, '0', 2], [1, ADDRESS_GAP_LIMIT - 1, '1.5', 0]]);
        assert.deepEqual(walletFile().metadata.lastUsedAddress, { 0: 1, 1: ADDRESS_GAP_LIMIT - 1 });
        assert.equal((await restored.aggregateBalances()).totals.get('SBRIT'), '14');
        assert.equal((await restored.getAccountByAddress(addressOf(1, ADDRESS_GAP_LIMIT - 1)))?.accountIndex, 1);
    });

    it('refuses a wallet file that names no signature scheme', async () => {
        const data = JSON.parse(fs.readFileSync(WalletPath(), 'utf-8'));
        delete data.scheme;
        fs.writeFileSync(WalletPath(), JSON.stringify(data));
        HDWallet.clearSession();
        await assert.rejects(HDWallet.initialize(PASSWORD), /signature scheme/);
        assert.equal(HDWallet.isAuthenticated(), false);
    });
});
