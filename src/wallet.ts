// Streembit HD Wallet, client edition
//
// An HD wallet (a BIP-39 phrase of 24 words) whose keys, addresses, file format and metadata rules come
// from streembit-bc-sdk. This class adds what is specific to the CLI: the wallet file under the data
// directory, the singleton session, and balances read from the read mirror's public API through the
// SDK's client. It is the node's wallet/Wallet.ts with the node's storage replaced by the mirror's API.
//
// A key pair belongs to a signature scheme. A wallet has one scheme, the scheme field of its wallet file, and
// derives every key with it: the SDK's walletSchemeOf(network), the scheme of the CLI's network, for a new wallet and
// for one restored from its phrase. The CLI states no scheme of its own; how the scheme derives a secret from the seed is the SDK's rule.
//
// Accounts and addresses are made in sequence by the SDK: discoverAddresses finds the used addresses,
// nextWalletAddress hands out the next address of the latest opened account, addWalletAccount opens the next
// account, findWalletAccount gives the key pair of an address. Nothing of that is implemented here: this class
// stores the metadata those functions return in the wallet file.
//

import {
    generateMnemonic, validateMnemonic, normalizeMnemonic, seedFromMnemonic, deriveFromSeed, findWalletAccount,
    createWalletFile, openWalletFile, changeWalletPassword, validatePassword, walletSchemeOf,
    trackedAccounts, knownAddressIndexes, withAddressLabel, addressLabel
} from 'streembit-bc-sdk';
import type { WalletData, WalletMetadata, DerivedAccount, WalletAccount, WalletAddress } from 'streembit-bc-sdk';
import { discoverAddresses, nextWalletAddress, addWalletAccount } from 'streembit-bc-sdk/api';
import type { DiscoveredAddress } from 'streembit-bc-sdk/api';
import { AssetId } from 'streembit-bc-types';
import type { SignatureScheme } from 'streembit-bc-types';
import Decimal from 'decimal.js';
import { Network, WalletPath } from './config';
import { logger } from './log';
import { writeJsonToFile, readJsonFromFile, fileExists, ensureDir, withFileLock, keepReplacedCopy } from './files';
import * as path from 'node:path';

/** How long a change of the wallet file that needs a read of the chain is tried again while another streembit-cli process keeps changing the file in between */
const CHAIN_CHANGE_WAIT_MS = 30000;

export class HDWallet {
    // Singleton instance
    private static instance: HDWallet | null = null;
    private static currentPassword: string | null = null;

    private readonly mnemonic: string;
    private readonly seed: Uint8Array;
    // The signature scheme of the wallet's keys: the scheme field of the wallet file, the SDK's scheme of the CLI's network for a wallet that has no file yet
    private readonly scheme: SignatureScheme;
    private walletPath?: string;  // Store the wallet file path
    private walletMetadata?: WalletMetadata;  // Cache metadata

    // Make constructor private to enforce singleton pattern
    private constructor(scheme: SignatureScheme, mnemonic?: string, passphrase: string = '') {
        this.scheme = scheme;
        if (mnemonic) {
            if (!validateMnemonic(mnemonic)) {
                throw new Error('Invalid mnemonic phrase');
            }
            // the canonical form, as the wallet file stores it
            this.mnemonic = normalizeMnemonic(mnemonic);
        } else {
            this.mnemonic = generateMnemonic(); // 24 words
        }

        this.seed = seedFromMnemonic(this.mnemonic, passphrase); // 64 bytes
    }

    /**
     * Initialize wallet singleton (load from file)
     * @param password Password to decrypt the wallet
     * @param filepath Optional custom filepath (defaults to the data directory's wallet.json)
     * @param passphrase Optional BIP39 passphrase for seed generation
     * @returns HDWallet singleton instance
     */
    static async initialize(
        password: string,
        filepath?: string,
        passphrase: string = ''
    ): Promise<HDWallet> {
        // If already initialized, return existing instance
        if (HDWallet.instance && HDWallet.currentPassword) {
            logger.debug('Wallet already initialized, returning existing instance');
            return HDWallet.instance;
        }

        logger.debug('Initializing wallet singleton');

        // Load wallet from file
        const wallet = await HDWallet.loadFromFileInternal(password, filepath, passphrase);

        // Store instance and password
        HDWallet.instance = wallet;
        HDWallet.currentPassword = password;

        logger.debug('Wallet singleton initialized successfully');
        return wallet;
    }

    /**
     * Create a new wallet singleton
     * Used for wallet-create command
     * @param password Password to encrypt the wallet
     * @param mnemonic Optional mnemonic (if not provided, generates new one)
     * @param passphrase Optional BIP39 passphrase
     * @returns HDWallet singleton instance
     */
    static async createNew(
        password: string,
        mnemonic?: string,
        passphrase: string = ''
    ): Promise<HDWallet> {
        logger.debug('Creating new wallet singleton');

        const validation = validatePassword(password);
        if (!validation.isValid) {
            throw new Error(validation.error);
        }

        // Create new wallet instance: a new wallet, and one restored from its phrase, has the scheme the SDK gives for the CLI's network
        const wallet = new HDWallet(walletSchemeOf(Network()), mnemonic, passphrase);

        // Store instance and password
        HDWallet.instance = wallet;
        HDWallet.currentPassword = password;

        logger.info('New wallet singleton created successfully');
        return wallet;
    }

    /**
     * Get the current wallet singleton instance
     * @throws Error if wallet is not initialized
     * @returns HDWallet instance
     */
    static getInstance(): HDWallet {
        if (!HDWallet.instance) {
            throw new Error('Wallet not initialized. Call HDWallet.initialize() or HDWallet.createNew() first.');
        }
        return HDWallet.instance;
    }

    /**
     * Check if wallet is authenticated (instance exists with password)
     * @returns True if wallet is initialized and authenticated
     */
    static isAuthenticated(): boolean {
        return HDWallet.instance !== null && HDWallet.currentPassword !== null && HDWallet.currentPassword.length > 0;
    }

    /**
     * Clear the wallet singleton session
     * Removes instance and password from memory
     */
    static clearSession(): void {
        logger.info('Clearing wallet session');
        HDWallet.instance = null;
        HDWallet.currentPassword = null;
    }

    getMnemonic(): string {
        return this.mnemonic;
    }

    /**
     * The key pair of an account and address index, with its address: { keysecret, keysource, publickey, scheme, address }.
     * The key pair is what signs; its public key is printed with the SDK's encodePublicKey
     */
    getAccount(accountIndex: number = 0, addressIndex: number = 0): DerivedAccount {
        try {
            return deriveFromSeed(this.seed, this.scheme, accountIndex, addressIndex);
        } catch (error) {
            logger.error('Failed to derive account', { accountIndex, addressIndex, error });
            throw error;
        }
    }

    /**
     * List all known addresses tracked in wallet metadata
     * @returns Array of derived addresses with indices and optional labels
     */
    async listKnownAddresses(): Promise<Array<{
        accountIndex: number;
        addressIndex: number;
        address: string;
        label?: string;
    }>> {
        const metadata = await this.loadMetadata();

        const addresses: Array<{
            accountIndex: number;
            addressIndex: number;
            address: string;
            label?: string;
        }> = [];

        for (const { accountIndex, addressIndex } of knownAddressIndexes(metadata)) {
            const account = this.getAccount(accountIndex, addressIndex);
            addresses.push({
                accountIndex,
                addressIndex,
                address: account.address,
                label: addressLabel(metadata, account.address)
            });
        }

        return addresses;
    }

    /**
     * The balances of all tracked addresses, from one address discovery: discover() finds the used addresses with
     * their balance and sequence and stores what it found, and a tracked address that is not among them is unused,
     * balance 0 and sequence 0. No address is read a second time
     * @returns Totals per asset and per-address breakdown
     */
    async aggregateBalances(): Promise<{
        totals: Map<string, string>;
        addresses: Array<{
            accountIndex: number;
            addressIndex: number;
            address: string;
            label?: string;
            balances: Map<string, string>;
            sequence: number;
        }>;
    }> {
        const used = new Map((await this.discover()).map(entry => [entry.address, entry]));
        const knownAddresses = await this.listKnownAddresses();
        let total = new Decimal(0);
        const addressSummaries: Array<{
            accountIndex: number;
            addressIndex: number;
            address: string;
            label?: string;
            balances: Map<string, string>;
            sequence: number;
        }> = [];

        for (const entry of knownAddresses) {
            const balance = used.get(entry.address)?.balance ?? '0';
            addressSummaries.push({
                ...entry,
                balances: new Map([[AssetId.SBRIT, balance]]),
                sequence: used.get(entry.address)?.sequence ?? 0
            });
            total = total.plus(balance);
        }

        return {
            totals: new Map([[AssetId.SBRIT, total.toString()]]),
            addresses: addressSummaries
        };
    }

    /**
     * Find the used addresses of the wallet on the read mirror with the SDK's discoverAddresses: every account in
     * its order until one has no used address, each account until the gap limit of unused addresses in a row.
     * The metadata the SDK returns is stored in the wallet file, so a used address is tracked from then on
     * @returns The used addresses, each with its account index, address index, balance and sequence
     */
    async discover(): Promise<DiscoveredAddress[]> {
        logger.debug('Starting address discovery');
        const addresses = await this.changeMetadataFromChain(async metadata => {
            const found = await discoverAddresses(this.seed, this.scheme, metadata);
            return { metadata: found.metadata, value: found.addresses };
        });
        logger.debug('Address discovery completed', { found: addresses.length });
        return addresses;
    }

    /**
     * Open the next account of the wallet, the one after the latest, with the SDK's addWalletAccount, and record it
     * in the wallet file. The SDK refuses it with a WalletRuleError while the latest account has no used address
     * @returns The first address of the new account, with its account and address index
     */
    async addAccount(): Promise<WalletAddress> {
        const address = await this.changeMetadataFromChain(async metadata => {
            const added = await addWalletAccount(this.seed, this.scheme, metadata);
            return { metadata: added.metadata, value: added.address };
        });
        logger.info('New account opened', { accountIndex: address.accountIndex, address: address.address });
        return address;
    }

    /**
     * Get default wallet file path
     * @returns Path to wallet.json in the data directory
     */
    private static getDefaultWalletPath(): string {
        return WalletPath();
    }

    /**
     * Save wallet to encrypted file
     * @param password Password to encrypt the wallet
     * @param filepath Optional custom filepath (defaults to the data directory's wallet.json)
     * @returns The path of the copy kept of a wallet file this one replaced, or null when there was none
     */
    async saveToFile(password: string, filepath?: string): Promise<string | null> {
        try {
            const walletPath = filepath || HDWallet.getDefaultWalletPath();
            const walletDir = path.dirname(walletPath);

            logger.debug('Saving wallet to file', { path: walletPath });

            // Ensure wallet directory exists
            await ensureDir(walletDir);

            // The SDK validates the password and the phrase and seals the file
            const walletData = await createWalletFile(this.mnemonic, password, { network: Network(), scheme: this.scheme, metadata: {} });

            // Write to file, under the wallet file lock: not in the middle of another process's change to the file it
            // replaces. A wallet file that is already there holds another recovery phrase: it is never lost to a
            // new wallet, a copy of it is kept beside the new file
            const replaced = await withFileLock(walletPath, async () => {
                const copy = await keepReplacedCopy(walletPath);
                await writeJsonToFile(walletPath, walletData);
                return copy;
            });

            // Store the path for future operations
            this.walletPath = walletPath;

            logger.info('Wallet saved successfully', { path: walletPath, replaced });
            return replaced;
        } catch (error) {
            logger.debug('Failed to save wallet', { error });
            throw error;
        }
    }

    /**
     * Internal method to load wallet from encrypted file (does not set singleton)
     * @param password Password to decrypt the wallet
     * @param filepath Optional custom filepath (defaults to the data directory's wallet.json)
     * @param passphrase Optional BIP39 passphrase for seed generation
     * @returns HDWallet instance
     */
    private static async loadFromFileInternal(
        password: string,
        filepath?: string,
        passphrase: string = ''
    ): Promise<HDWallet> {
        const walletPath = filepath || HDWallet.getDefaultWalletPath();

        logger.debug('Loading wallet from file', { path: walletPath });

        // Read wallet file; the SDK checks the password policy, the version, the scheme and the key derivation
        const walletData: WalletData = await readJsonFromFile(walletPath);
        const mnemonic = await openWalletFile(walletData, password);

        // Create wallet instance with the scheme the file records: a file without one was refused above
        const wallet = new HDWallet(walletData.scheme, mnemonic, passphrase);

        // Set the wallet path for future operations
        wallet.setWalletPath(walletPath);

        logger.info('Wallet loaded successfully', { network: walletData.network, createdAt: walletData.createdAt });

        return wallet;
    }

    /**
     * Change the password used to encrypt the wallet file
     * @param currentPassword Existing password
     * @param newPassword New password
     * @param filepath Optional custom filepath
     */
    static async changePassword(
        currentPassword: string,
        newPassword: string,
        filepath?: string
    ): Promise<void> {
        const walletPath = filepath || HDWallet.getDefaultWalletPath();

        // Read, re-encrypt and write under the wallet file lock: an address or a label another process records meanwhile is not lost
        await withFileLock(walletPath, async () => {
            const walletData: WalletData = await readJsonFromFile(walletPath);

            let updated: WalletData;
            try {
                updated = await changeWalletPassword(walletData, currentPassword, newPassword);
            } catch (error) {
                if (error instanceof Error && error.message.includes('Decryption failed')) {
                    logger.error('Failed to decrypt wallet with current password', { error });
                    throw new Error('Invalid current password');
                }
                throw error;
            }

            await writeJsonToFile(walletPath, updated);
        });

        logger.info('Wallet password changed successfully', { path: walletPath });
    }

    /**
     * Check if wallet file exists
     * @param filepath Optional custom filepath
     * @returns True if wallet file exists
     */
    static async exists(filepath?: string): Promise<boolean> {
        try {
            const walletPath = filepath || HDWallet.getDefaultWalletPath();
            return await fileExists(walletPath);
        } catch {
            return false;
        }
    }

    /**
     * What the wallet file says about itself, read without the password
     * @param filepath Optional custom filepath
     * @returns Path, file version, network, creation time and the number of tracked addresses
     */
    static async fileInfo(filepath?: string): Promise<{ path: string; version: number; network: string; createdAt: string; addressCount: number }> {
        const walletPath = filepath || HDWallet.getDefaultWalletPath();
        const walletData: WalletData = await readJsonFromFile(walletPath);
        return { path: walletPath, version: walletData.version, network: walletData.network, createdAt: walletData.createdAt, addressCount: knownAddressIndexes(walletData.metadata).length };
    }

    /**
     * Copy the wallet file, as it is, to a backup file: still encrypted under the wallet's password, with its
     * labels and tracked addresses. An existing destination is never overwritten
     * @param destination Path of the backup file
     * @param filepath Optional custom wallet filepath
     * @returns The absolute path written
     */
    static async backupTo(destination: string, filepath?: string): Promise<string> {
        const walletPath = filepath || HDWallet.getDefaultWalletPath();
        const target = path.resolve(process.cwd(), destination);
        if (await fileExists(target)) {
            throw new Error(`${target} already exists; a backup never overwrites a file`);
        }
        const walletData: WalletData = await readJsonFromFile(walletPath);
        await writeJsonToFile(target, walletData);
        logger.info('Wallet backup written', { path: target });
        return target;
    }

    /**
     * Install a backup file as the wallet file, after checking that it opens with its password. The file keeps
     * its password, labels and tracked addresses; the open session is closed
     * @param source Path of the backup file
     * @param password Password of the backup
     * @param filepath Optional custom wallet filepath
     * @returns The path of the copy kept of the wallet file the backup replaced, or null when there was none
     */
    static async installBackup(source: string, password: string, filepath?: string): Promise<string | null> {
        const walletPath = filepath || HDWallet.getDefaultWalletPath();
        const walletData: WalletData = await readJsonFromFile(path.resolve(process.cwd(), source));
        await openWalletFile(walletData, password);
        const replaced = await withFileLock(walletPath, async () => {
            const copy = await keepReplacedCopy(walletPath);
            await writeJsonToFile(walletPath, walletData);
            return copy;
        });
        HDWallet.clearSession();
        logger.info('Wallet backup installed', { path: walletPath, replaced });
        return replaced;
    }

    /**
     * Export mnemonic phrase (requires password verification)
     * This is a security-sensitive operation that returns the wallet's seed phrase
     * @param password Password to verify wallet ownership
     * @param filepath Optional custom filepath (defaults to loaded wallet path)
     * @returns Array of mnemonic words
     */
    async exportMnemonic(password: string, filepath?: string): Promise<string[]> {
        try {
            const walletPath = filepath || this.walletPath || HDWallet.getDefaultWalletPath();

            logger.warn('Exporting mnemonic phrase - handle with extreme care', { path: walletPath });

            // Read and decrypt wallet to verify password
            const walletData: WalletData = await readJsonFromFile(walletPath);
            const mnemonic = await openWalletFile(walletData, password);

            // Verify the decrypted mnemonic matches this wallet's mnemonic
            if (mnemonic !== this.mnemonic) {
                throw new Error('Password verification failed');
            }

            // Return mnemonic as array of words
            return this.mnemonic.split(' ');
        } catch (error) {
            logger.error('Failed to export mnemonic', { error });
            if (error instanceof Error && error.message.includes('Decryption failed')) {
                throw new Error('Invalid password');
            }
            throw error;
        }
    }

    /**
     * Load metadata from wallet file
     * @param filepath Optional custom filepath
     * @returns Wallet metadata
     */
    private async loadMetadata(filepath?: string): Promise<WalletMetadata> {
        try {
            const walletPath = filepath || this.walletPath || HDWallet.getDefaultWalletPath();
            const walletData: WalletData = await readJsonFromFile(walletPath);
            this.walletMetadata = walletData.metadata || {};
            return this.walletMetadata;
        } catch (error) {
            logger.error('Failed to load metadata', { error });
            // Return empty metadata if file doesn't exist or error
            return {};
        }
    }

    /**
     * Change the metadata in the wallet file while preserving the encrypted data. The file is read, changed and
     * written back under the wallet file lock, so that another streembit-cli process cannot change it in between:
     * the change is always applied to what the file holds now, never to a copy read earlier. A file that cannot
     * be read is an error here, never empty metadata, because the result is written back
     * @param change Returns the new metadata from the metadata the file holds
     * @param filepath Optional custom filepath
     */
    private async changeMetadata(change: (metadata: WalletMetadata) => WalletMetadata, filepath?: string): Promise<void> {
        const walletPath = filepath || this.walletPath || HDWallet.getDefaultWalletPath();
        try {
            await withFileLock(walletPath, async () => {
                const walletData: WalletData = await readJsonFromFile(walletPath);
                const metadata = change(walletData.metadata || {});
                walletData.metadata = metadata;
                await writeJsonToFile(walletPath, walletData);
                this.walletMetadata = metadata;
            });
            logger.debug('Metadata updated successfully', { path: walletPath });
        } catch (error) {
            logger.error('Failed to update metadata', { error });
            throw error;
        }
    }

    /**
     * Change the metadata in the wallet file with a function of the SDK that reads the chain: the discovery, the
     * next address and the next account. Such a read takes too long to hold the wallet file lock, which another
     * process takes over once it is older than its stale age. So the file is read, the SDK function runs without
     * the lock, and the metadata it returns is written under the lock only when the file is still what was read.
     * When another streembit-cli process changed the file in between, the step is made again from what the file
     * holds now: two processes that ask for a new address at the same time get two different addresses.
     * An error of the function, a WalletRuleError or an ApiError, is thrown as it came, and nothing is written
     * @param compute Returns the metadata to store and the value to answer, from the metadata the file holds
     * @param filepath Optional custom filepath
     * @returns The value compute answered
     */
    private async changeMetadataFromChain<T>(compute: (metadata: WalletMetadata) => Promise<{ metadata: WalletMetadata; value: T }>, filepath?: string): Promise<T> {
        const walletPath = filepath || this.walletPath || HDWallet.getDefaultWalletPath();
        const deadline = Date.now() + CHAIN_CHANGE_WAIT_MS;
        for (;;) {
            const read = JSON.stringify(await readJsonFromFile<WalletData>(walletPath));
            const metadata: WalletMetadata = (JSON.parse(read) as WalletData).metadata || {};
            const computed = await compute(metadata);
            if (JSON.stringify(computed.metadata) === JSON.stringify(metadata)) {
                // Nothing to store: a discovery that found no address beyond the tracked ones
                return computed.value;
            }
            const stored = await withFileLock(walletPath, async () => {
                const walletData: WalletData = await readJsonFromFile(walletPath);
                if (JSON.stringify(walletData) !== read) {
                    return false;
                }
                walletData.metadata = computed.metadata;
                await writeJsonToFile(walletPath, walletData);
                this.walletMetadata = computed.metadata;
                return true;
            });
            if (stored) {
                logger.debug('Metadata updated from the chain', { path: walletPath });
                return computed.value;
            }
            if (Date.now() > deadline) {
                throw new Error(`The wallet file ${walletPath} was changed by another streembit-cli process each time for ${CHAIN_CHANGE_WAIT_MS / 1000} seconds: nothing was changed here, try again`);
            }
        }
    }

    /**
     * Set or clear a label for a specific address. A label is a note on an address: it hands out no address
     * @param address Wallet address
     * @param label Optional label (omit or empty to remove)
     */
    async setAddressLabel(address: string, label?: string): Promise<void> {
        await this.changeMetadata(metadata => withAddressLabel(metadata, address, label));
    }

    /**
     * Get the next address of the wallet: the next address of the latest opened account, handed out by the SDK's
     * nextWalletAddress and recorded in the wallet file. Nobody names the account. The SDK refuses it with a
     * WalletRuleError when the gap limit of unused addresses already lies after the account's last used address
     * @param label Optional label for the address
     * @returns Object containing the new address, its index, and its account
     */
    async getNextAddress(label?: string): Promise<{
        address: string;
        index: number;
        accountIndex: number;
        label?: string;
    }> {
        logger.debug('Getting next address of the latest account', { hasLabel: !!label });

        // The address and its label are recorded in one write, from what the file holds at that moment
        const next = await this.changeMetadataFromChain(async metadata => {
            const opened = trackedAccounts(metadata);
            const handedOut = await nextWalletAddress(this.seed, this.scheme, metadata, opened[opened.length - 1]);
            return { metadata: label ? withAddressLabel(handedOut.metadata, handedOut.address.address, label) : handedOut.metadata, value: handedOut.address };
        });

        logger.info('New address generated', { accountIndex: next.accountIndex, addressIndex: next.addressIndex, address: next.address, label });

        const result: {
            address: string;
            index: number;
            accountIndex: number;
            label?: string;
        } = {
            address: next.address,
            index: next.addressIndex,
            accountIndex: next.accountIndex
        };

        if (label) {
            result.label = label;
        }

        return result;
    }

    /**
     * The key pair of an address of the wallet, found by the SDK's findWalletAccount over the accounts the wallet
     * file tracks, each up to its last tracked index plus the gap limit
     * @param targetAddress The address to search for
     * @returns The key pair of the address with its account and address index, or null if not found
     */
    async getAccountByAddress(targetAddress: string): Promise<WalletAccount | null> {
        const metadata = await this.loadMetadata();
        return findWalletAccount(this.seed, this.scheme, metadata, targetAddress);
    }

    /**
     * Set the wallet file path (used after loading from file)
     * @param filepath The wallet file path
     */
    private setWalletPath(filepath: string): void {
        this.walletPath = filepath;
    }
}
