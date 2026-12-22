/**
 * Wallet commands
 *
 * The wallet file and the keys are local; everything about the chain is read from the read mirror's
 * public HTTP API through the SDK's client (READ_URL). Sending builds and signs the transfer here with
 * the SDK and submits it to the Accountable Node (NODE_URL); it attests the transfer and puts it in the mempool.
 * The node receives one more request from here, the faucet request of a test network. Command names follow the
 * Bitcoin CLI where one exists.
 *
 * No command takes an account number or an address index. Accounts and addresses are made in sequence by the SDK:
 * a new address is the next one of the latest opened account, wallet-add-account opens the next account, and the
 * user points at an address by the address itself. The used addresses are found by the SDK's discovery, which
 * runs by itself whenever the wallet is opened.
 */

import { CommandDef } from '../cli/shell';
import { HDWallet } from '../wallet';
import { validatePassword, validateMnemonic, validateAddress, isContractAddress, validateAmount, buildTransferTx, buildContractCallTx, signTransaction, keyPairOf, decodeSecret, decodePublicKey, createUserAddress, encodePublicKey, configuredNetwork, configuredChainId, addAmounts, negateAmount, formatAmount, balanceCovers, balanceShortfallText, feeShortfallText, isHashId, PASSWORD_REQUIREMENTS } from 'streembit-bc-sdk';
import type { TransferParams, ContractCallParams } from 'streembit-bc-sdk';
import { apiBaseUrl, readApiBaseUrl, fetchStatus, fetchAccount, fetchWalletTransactions, fetchTransaction, fetchPublicKey, fetchSignature, fetchTransactionSignatures, fetchContract, fetchCell, fetchMintInfo, submitWithSequenceRetry, requestFaucet, walletHistoryEntries, describeApiError, describeWalletRule, ApiError, WalletRuleError } from 'streembit-bc-sdk/api';
import type { WalletTransactionRecord, DiscoveredAddress } from 'streembit-bc-sdk/api';
import { AssetId, SBRIT_FEE_AMOUNT, NSkey, ErrorCode } from 'streembit-bc-types';
import type { Transaction, TxSignParam, TransactionSubmission } from 'streembit-bc-types';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from '../cli/args';
import { hasTerminal, hasScreen, promptText, promptPassword, promptPasswordWithRequirements, promptConfirm } from '../cli/input';
import { printLine, printNote, printError, toErrorMessage } from '../cli/output';

/**
 * The wallet password: WALLET_PASSWORD when it is set, so that a script or a service runs without a prompt,
 * otherwise typed at the terminal. A wrong WALLET_PASSWORD fails the command; it never falls back to the prompt.
 */
async function walletPassword(): Promise<string> {
    const configured = process.env.WALLET_PASSWORD;
    if (configured) {
        return configured;
    }
    if (!hasTerminal()) {
        throw new Error('No terminal to type the wallet password on. Set WALLET_PASSWORD to run without one.');
    }
    return promptPassword('Enter wallet password: ');
}

/**
 * What a command could not do with an account or an address of the wallet, as the user should read it. A refusal
 * by a rule of the wallet (the SDK's WalletRuleError) is said in the plain words of the SDK's describeWalletRule,
 * with what lifts it; nothing was changed. Anything else is a read that failed, or another error, and is shown as
 * the SDK's describeApiError gives it.
 */
function describeWalletError(error: unknown): string {
    if (error instanceof WalletRuleError) {
        return `refused: ${describeWalletRule(error)}`;
    }
    return `failed: ${describeApiError(error)}`;
}

/** Unlock the wallet kept in the data directory, with the password from WALLET_PASSWORD or the prompt when the session is not open; no discovery is run. */
async function unlockWallet(): Promise<HDWallet | null> {
    if (!await HDWallet.exists()) {
        printError('No wallet found. Use wallet-create or wallet-restore first.');
        return null;
    }
    if (!HDWallet.isAuthenticated()) {
        await HDWallet.initialize(await walletPassword());
    }
    return HDWallet.getInstance();
}

/**
 * Run the address discovery of the wallet, which stores what it found in the wallet file. A discovery that could
 * not be made, because the mirror did not answer, is noted beside the answer and is not an error: the command goes
 * on with the addresses the wallet file tracks already, so a wallet is still opened and shown offline.
 * @returns The used addresses, or null after the note
 */
async function discoverWallet(wallet: HDWallet): Promise<DiscoveredAddress[] | null> {
    try {
        return await wallet.discover();
    } catch (error) {
        printNote(`The address discovery was not made: ${describeApiError(error)}. The wallet shows the addresses it tracks already.`);
        return null;
    }
}

/**
 * Open the wallet for a command: unlock it and, when this opens the session, run the address discovery, so that
 * an address paid since the wallet was last opened is tracked without a manual step. In the shell the session
 * stays open, so the discovery runs once; wallet-discover runs it again.
 */
export async function openWallet(): Promise<HDWallet | null> {
    const opens = !HDWallet.isAuthenticated();
    const wallet = await unlockWallet();
    if (wallet && opens) {
        await discoverWallet(wallet);
    }
    return wallet;
}

/** Print what a discovery found: the used addresses with their account, balance and sequence */
function printDiscovered(found: DiscoveredAddress[]): void {
    if (found.length === 0) {
        printLine('No used address of this wallet was found on the read mirror');
        return;
    }
    printLine('\nUsed addresses:');
    printLine('='.repeat(100));
    for (const entry of found) {
        printLine(`Account ${entry.accountIndex} [${entry.addressIndex}] ${entry.address}  ${entry.balance} ${AssetId.SBRIT}  sequence ${entry.sequence}`);
    }
    printLine('='.repeat(100));
    printLine(`${found.length} used address(es) in ${new Set(found.map(entry => entry.accountIndex)).size} account(s)`);
}

/**
 * Before a command puts another wallet in the place of the existing one: the word yes is typed in full, a single
 * key is not enough for a file that holds a recovery phrase. The existing file is not lost either way, a copy
 * of it is kept beside the new one.
 * @returns True when there is no wallet file yet or the replacement was confirmed
 */
async function confirmReplaceWallet(): Promise<boolean> {
    if (!await HDWallet.exists()) {
        return true;
    }
    const answer = await promptText('A wallet already exists. It will be replaced; a copy of the existing file is kept beside it. Type yes to continue: ');
    return answer.trim().toLowerCase() === 'yes';
}

/** Tell where the copy of the replaced wallet file is */
function printReplacedCopy(replaced: string | null): void {
    if (replaced) {
        printLine(`The previous wallet file was kept as ${replaced}`);
    }
}

/**
 * Create new wallet
 */
export const walletCreateCmd: CommandDef = {
    name: 'wallet-create',
    summary: 'Create a new HD wallet',
    usage: 'wallet-create',
    handler: async () => {
        try {
            if (!hasTerminal()) {
                printError('wallet-create needs a terminal: the recovery phrase is shown and the password is typed there.');
                return;
            }
            if (!hasScreen()) {
                printError('wallet-create shows the recovery phrase on the terminal only: its output cannot go to a file or a pipe.');
                return;
            }
            if (!await confirmReplaceWallet()) {
                printLine('Wallet creation cancelled');
                return;
            }
            HDWallet.clearSession();

            const password = await promptPasswordWithRequirements();

            printLine(`Creating new wallet for ${configuredNetwork()}...`);
            const wallet = await HDWallet.createNew(password);
            printReplacedCopy(await wallet.saveToFile(password));

            printLine('\n' + '='.repeat(60));
            printLine('IMPORTANT: Write down these words in order!');
            printLine('This is your wallet recovery phrase.');
            printLine('Keep it secret and safe!');
            printLine('='.repeat(60));
            printLine('\nMnemonic phrase:');
            printLine(wallet.getMnemonic());
            printLine('\n' + '='.repeat(60));

            const account = wallet.getAccount(0, 0);
            printLine('\nWallet created successfully!');
            printLine(`Your first address: ${account.address}`);

        } catch (error) {
            printError(`Failed to create wallet: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * Restore wallet from mnemonic
 */
export const walletRestoreCmd: CommandDef = {
    name: 'wallet-restore',
    summary: 'Restore wallet from mnemonic phrase',
    usage: 'wallet-restore',
    handler: async () => {
        try {
            if (!hasTerminal()) {
                printError('wallet-restore needs a terminal: the recovery phrase and the password are typed there.');
                return;
            }
            if (!await confirmReplaceWallet()) {
                printLine('Wallet restoration cancelled');
                return;
            }

            const mnemonic = await promptText('Enter your mnemonic phrase: ');
            if (!validateMnemonic(mnemonic)) {
                printError('Invalid mnemonic phrase: it must be 24 words of the English BIP-39 word list, in order');
                return;
            }

            printLine('\nPassword requirements:');
            for (const requirement of PASSWORD_REQUIREMENTS) {
                printLine(`  - ${requirement}`);
            }
            printLine('');

            let password: string = '';
            let passwordValid = false;

            while (!passwordValid) {
                password = await promptPassword('Enter password for wallet: ');
                const validation = validatePassword(password);

                if (!validation.isValid) {
                    printError(validation.error || 'Invalid password');
                    printLine('Please try again.\n');
                    continue;
                }

                const confirmPassword = await promptPassword('Confirm password: ');
                if (password !== confirmPassword) {
                    printError('Passwords do not match');
                    printLine('Please try again.\n');
                    continue;
                }

                passwordValid = true;
            }

            HDWallet.clearSession();

            printLine(`Restoring wallet for ${configuredNetwork()}...`);
            const wallet = await HDWallet.createNew(password, mnemonic);
            printReplacedCopy(await wallet.saveToFile(password));

            const account = wallet.getAccount(0, 0);
            printLine('Wallet restored successfully!');
            printLine(`Your first address: ${account.address}`);

            // The phrase is all a restore has: the used addresses of every account are found on the mirror at once, no second command is needed
            printLine('Looking for the used addresses of the wallet...');
            const found = await discoverWallet(wallet);
            if (found) {
                printDiscovered(found);
            }

        } catch (error) {
            printError(`Failed to restore wallet: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * wallet-balance: without an argument the total SBRIT of the wallet and the total of each opened account, the sums
 * over the handed-out addresses; with an address of the wallet, the balance and the sequence of that address.
 * Read from the mirror. An address is given as the address itself, copied from wallet-addresses.
 */
export const walletBalanceCmd: CommandDef = {
    name: 'wallet-balance',
    summary: 'The balance of the wallet and of each account, or of one wallet address',
    usage: 'wallet-balance [address]',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length > 1) {
                printError('Usage: wallet-balance [address]');
                return;
            }
            if (positional.length === 1 && !validateAddress(positional[0])) {
                printError(`Invalid address: ${positional[0]}`);
                return;
            }

            // The balances come from the one discovery aggregateBalances runs, so the wallet is unlocked without the discovery of openWallet
            const wallet = await unlockWallet();
            if (!wallet) return;

            if (positional.length === 1 && !await wallet.getAccountByAddress(positional[0])) {
                printError(`Address ${positional[0]} is not in this wallet. Use wallet-addresses to list the wallet addresses, or addressbalance for any address.`);
                return;
            }

            const aggregate = await wallet.aggregateBalances();
            if (positional.length === 1) {
                const entry = aggregate.addresses.find(item => item.address === positional[0]);
                if (!entry) {
                    printError(`Address ${positional[0]} is not in this wallet. Use wallet-addresses to list the wallet addresses, or addressbalance for any address.`);
                    return;
                }
                printLine(`\nAddress:  ${entry.address}`);
                printLine(`Balance:  ${entry.balances.get(AssetId.SBRIT) ?? '0'} ${AssetId.SBRIT}`);
                printLine(`Sequence: ${entry.sequence}`);
                return;
            }

            const accounts = new Map<number, string>();
            for (const entry of aggregate.addresses) {
                accounts.set(entry.accountIndex, addAmounts(accounts.get(entry.accountIndex) ?? '0', entry.balances.get(AssetId.SBRIT) ?? '0'));
            }
            printLine('');
            for (const [accountIndex, balance] of accounts) {
                printLine(`${`Account ${accountIndex}:`.padEnd(12)} ${balance} ${AssetId.SBRIT}`);
            }
            printLine(`${'Total:'.padEnd(12)} ${aggregate.totals.get(AssetId.SBRIT) ?? '0'} ${AssetId.SBRIT}`);

        } catch (error) {
            printError(`Failed to check balance: ${describeApiError(error)}`);
        }
    }
};

/**
 * wallet-addresses: every handed-out address of every opened account, with its account, its balance and its
 * label. An address is copied from this list where a command takes one. The balances are read from the mirror;
 * while it does not answer the addresses are listed without them, so the list is there offline too.
 */
export const walletAddressesCmd: CommandDef = {
    name: 'wallet-addresses',
    summary: 'List the addresses of the wallet with their account, balance and label',
    usage: 'wallet-addresses',
    handler: async () => {
        try {
            // The balances come from the one discovery aggregateBalances runs, so the wallet is unlocked without the discovery of openWallet
            const wallet = await unlockWallet();
            if (!wallet) return;

            const balances = new Map<string, string>();
            try {
                for (const entry of (await wallet.aggregateBalances()).addresses) {
                    balances.set(entry.address, entry.balances.get(AssetId.SBRIT) ?? '0');
                }
            } catch (error) {
                printNote(`The balances are not shown: ${describeApiError(error)}`);
            }
            const addresses = await wallet.listKnownAddresses();

            printLine('\nWallet addresses:');
            printLine('='.repeat(104));
            printLine(`Acct  Idx  ${'Address'.padEnd(52)}  ${'Balance'.padStart(18)}  Label`);
            printLine('-'.repeat(104));

            for (const entry of addresses) {
                const labelText = entry.label ?? '-';
                printLine(`${entry.accountIndex.toString().padStart(4)}  ${entry.addressIndex.toString().padStart(3)}  ${entry.address.padEnd(52)}  ${(balances.get(entry.address) ?? '-').padStart(18)}  ${labelText}`);
            }

            printLine('='.repeat(104));
        } catch (error) {
            printError(`Failed to list addresses: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * wallet-new-address: the next address of the latest opened account, with an optional label. The account is not
 * named: once a later account is opened, new addresses are made in it. The SDK refuses a new address while the
 * gap limit of addresses that wait for a payment is reached.
 */
export const walletNewAddressCmd: CommandDef = {
    name: 'wallet-new-address',
    summary: 'Make the next address of the wallet, in its latest account',
    usage: 'wallet-new-address [--label <label>]',
    handler: async (args: string[]) => {
        try {
            const { positional, options } = parseArgs(args);
            if (positional.length > 0) {
                printError('Usage: wallet-new-address [--label <label>]  (no account number is given: the address is made in the latest account)');
                return;
            }
            const label = options.has('label') && options.get('label') !== 'true' ? options.get('label') : undefined;

            const wallet = await openWallet();
            if (!wallet) return;

            printLine('Generating new address...');
            const result = await wallet.getNextAddress(label);

            printLine('\n' + '='.repeat(60));
            printLine('New address generated successfully!');
            printLine('='.repeat(60));
            printLine(`Address:  ${result.address}`);
            printLine(`Index:    ${result.index}`);
            printLine(`Account:  ${result.accountIndex}`);
            if (result.label) {
                printLine(`Label:    ${result.label}`);
            }
            printLine('='.repeat(60));

        } catch (error) {
            printError(`wallet-new-address ${describeWalletError(error)}`);
        }
    }
};

/**
 * wallet-add-account: open the next account of the wallet, the one after the latest, and print its first address.
 * It takes no argument: nobody names an account number. The SDK refuses it while the latest account has not
 * received a payment, so a wallet restored from its phrase finds every account again.
 */
export const walletAddAccountCmd: CommandDef = {
    name: 'wallet-add-account',
    summary: 'Open the next account of the wallet',
    usage: 'wallet-add-account',
    handler: async (args: string[]) => {
        try {
            if (args.length > 0) {
                printError('Usage: wallet-add-account  (no account number is given: the next account is opened)');
                return;
            }

            const wallet = await openWallet();
            if (!wallet) return;

            const first = await wallet.addAccount();
            printLine(`\nAccount ${first.accountIndex} opened`);
            printLine(`Address:  ${first.address}`);
            printLine('New addresses of the wallet are made in this account from now on.');

        } catch (error) {
            printError(`wallet-add-account ${describeWalletError(error)}`);
        }
    }
};

/**
 * Sign the transaction with the sender's key pair and return the submission the node receives, as the SDK's
 * signTransaction gives it: the transaction, whose signature names the signer's address and the hash of the
 * signature, with the public key and the signature themselves beside it.
 * Sending it, and sending it a second time with the sequence the node names when the mirror was behind, is the SDK's
 * submitWithSequenceRetry: it calls this for each sequence it submits.
 */
async function signedSubmission(tx: Transaction, signer: TxSignParam): Promise<TransactionSubmission> {
    return signTransaction(tx, [signer]);
}

/**
 * Send SBRIT from a wallet address, in two forms told apart by the number of arguments:
 *   sendtoaddress <to> <amount> [SBRIT] [--from <address>]   the Bitcoin CLI's form, as the specification writes it;
 *                                                            the sender is account 0, address 0 unless --from names another
 *   sendtoaddress <from> <to> <asset> <amount>               the node CLI's form
 * The sender must be an address of this wallet; its key pair is derived for the signature. The balance and the sequence are read from the mirror; the node receives the
 * signed transaction only. The chain id and the protocol version of the transfer are those of the network the CLI registered with the SDK at start, never the mirror's. A mirror that is a block behind gives a sequence the node refuses with the one it
 * expects: the transfer is then signed again with that sequence and submitted once more.
 * With --yes there is no review and no confirmation and the answer is the transaction id alone, as the
 * Bitcoin CLI prints it; without it the review is shown and confirmed at the terminal.
 */
const SEND_USAGE = 'sendtoaddress <to> <amount> [SBRIT] [--from <address>] [--yes]  or  sendtoaddress <from> <to> <asset> <amount> [--yes]';

export const sendToAddressCmd: CommandDef = {
    name: 'sendtoaddress',
    summary: 'Send money to an address.',
    usage: SEND_USAGE,
    handler: async (args: string[]) => {
        try {
            // --yes sends without the confirmation, for a script; taken out first so that it never takes the next argument as its value
            const yes = args.includes('--yes');
            const { positional, options } = parseArgs(args.filter(arg => arg !== '--yes'));
            if (positional.length < 2) {
                printError(`Usage: ${SEND_USAGE}`);
                return;
            }
            const fourArguments = positional.length >= 4;
            if (fourArguments && options.has('from')) {
                printError('--from cannot be used with the form that already names the sender: sendtoaddress <from> <to> <asset> <amount>');
                return;
            }
            // The sender of the short form is resolved after the wallet is open, when --from does not name it
            let from = fourArguments ? positional[0] : options.get('from');
            const to = fourArguments ? positional[1] : positional[0];
            const asset = (fourArguments ? positional[2] : positional[2] ?? AssetId.SBRIT).toUpperCase();
            const amount = fourArguments ? positional[3] : positional[1];

            if (from !== undefined && !validateAddress(from)) {
                printError(`Invalid from address: ${from}`);
                return;
            }
            if (!validateAddress(to)) {
                printError(`Invalid to address: ${to}`);
                return;
            }
            if (asset !== AssetId.SBRIT) {
                printError(`Asset must be ${AssetId.SBRIT}`);
                return;
            }
            if (!validateAmount(amount)) {
                printError('Amount must be a positive number with up to 8 decimal places');
                return;
            }

            const wallet = await openWallet();
            if (!wallet) return;

            if (from === undefined) {
                from = wallet.getAccount(0, 0).address;
            }
            const sender = await wallet.getAccountByAddress(from);
            if (!sender) {
                printError(`Address ${from} is not in this wallet. Use wallet-addresses to list the wallet addresses.`);
                return;
            }

            // From the read mirror: the Accountable Node answers no lookups, it receives the signed transaction only.
            // The status is read as the check that the mirror serves the registered chain: the SDK refuses a mirror of another one
            await fetchStatus();
            const info = await fetchAccount(from);
            if (!balanceCovers(info.balance, amount)) {
                printError(balanceShortfallText(info.balance, amount));
                return;
            }

            if (!yes) {
                printLine('\nTransaction review:');
                printLine('='.repeat(60));
                printLine(`From:     ${from}`);
                printLine(`To:       ${to}`);
                printLine(`Amount:   ${amount} ${AssetId.SBRIT}`);
                printLine(`Fee:      ${SBRIT_FEE_AMOUNT} ${AssetId.SBRIT}`);
                printLine(`Sequence: ${info.sequence + 1}`);
                printLine(`Network:  ${configuredNetwork()}, chain ${configuredChainId()}`);
                printLine('='.repeat(60));
                if (!hasTerminal()) {
                    printError('No terminal to confirm the transaction on. Add --yes to send without the confirmation.');
                    return;
                }
                if (!await promptConfirm('Sign and send this transaction?')) {
                    printLine('Transaction cancelled');
                    return;
                }
            }

            const transfer: TransferParams = { from, to, amount, asset: AssetId.SBRIT, sequence: info.sequence + 1 };
            const result = await submitWithSequenceRetry(transfer.sequence, sequence => signedSubmission(buildTransferTx({ ...transfer, sequence }), sender));
            if (result.resubmitted) {
                printNote(`The read mirror was behind the node: sent again with sequence ${result.sequence}`);
            }
            if (yes) {
                // The Bitcoin CLI's answer: the transaction id alone; a transaction the node is still processing is noted beside it
                if (result.status === 'pending') {
                    printNote('Transaction accepted, still being processed by the node');
                }
                printLine(result.txid);
                return;
            }
            printLine(`\nTransaction ${result.status === 'pending' ? 'accepted, still being processed by the node' : 'included in a block'}`);
            printLine(`Transaction ID: ${result.txid}`);

        } catch (error) {
            printError(`Failed to send: ${describeApiError(error)}`);
        }
    }
};

/** One entry of listtransactions, with the Bitcoin CLI's field names: one thing a transaction did to one address of the wallet */
interface WalletTransactionEntry {
    address: string;
    category: 'send' | 'receive';
    amount: string;
    label?: string;
    fee?: string;
    blockheight: number;
    blockindex: number;
    time: number;
    txid: string;
    type: string;
    method?: string;
}

/**
 * The entries of one transaction of the wallet's history: one per balance change the mirror reports for a wallet
 * address, as the SDK's walletHistoryEntries gives them: the amount without the fee, the fee the address paid, the
 * category and the address to show, the destination of a send and the wallet address of a receive. Here they get
 * the Bitcoin CLI's field names, the label, the amounts with eight decimals and the fee as a negative amount.
 * @param record One transaction of the mirror's answer, with its balance changes
 * @param labels The labels of the wallet's addresses, by address
 */
function walletTransactionEntries(record: WalletTransactionRecord, labels: Map<string, string>): WalletTransactionEntry[] {
    return walletHistoryEntries(record).map(entry => {
        return {
            address: entry.otherParty,
            category: entry.category,
            amount: formatAmount(entry.amount),
            label: labels.get(entry.otherParty),
            fee: entry.fee ? formatAmount(negateAmount(entry.fee)) : undefined,
            blockheight: record.blockCount,
            blockindex: record.position,
            time: Math.floor(record.timestamp / 1000),
            txid: record.txid,
            type: record.type,
            method: record.method
        };
    });
}

/** A whole number argument of listtransactions, or null when the text is not one */
function wholeNumber(text: string): number | null {
    return /^\d+$/.test(text) ? Number(text) : null;
}

/** Number of transactions asked from the mirror per request: the route's maximum */
const HISTORY_PAGE_SIZE = 100;

/**
 * listtransactions: the history of the whole wallet in the Bitcoin CLI's form. The newest count entries after
 * skipping the newest skip, printed oldest first; an entry is one balance change of one wallet address, so a
 * transfer between two addresses of the wallet is a send and a receive
 */
export const listTransactionsCmd: CommandDef = {
    name: 'listtransactions',
    summary: 'The transactions of the wallet as JSON',
    usage: 'listtransactions [label] [count] [skip]',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length > 3) {
                printError('Usage: listtransactions [label] [count] [skip]');
                return;
            }
            const label = positional[0] === undefined || positional[0] === '*' ? null : positional[0];
            const count = positional[1] === undefined ? 10 : wholeNumber(positional[1]);
            const skip = positional[2] === undefined ? 0 : wholeNumber(positional[2]);
            if (count === null || count < 1) {
                printError('count must be a positive integer');
                return;
            }
            if (skip === null) {
                printError('skip must be zero or a positive integer');
                return;
            }

            const wallet = await openWallet();
            if (!wallet) return;

            const known = await wallet.listKnownAddresses();
            const addresses = known.map(entry => entry.address);
            const labels = new Map<string, string>();
            for (const entry of known) {
                if (entry.label) labels.set(entry.address, entry.label);
            }

            // Newest first, a page at a time, until enough entries are read or the history ends
            const newestFirst: WalletTransactionEntry[] = [];
            let before: string | undefined;
            do {
                const page = await fetchWalletTransactions(addresses, HISTORY_PAGE_SIZE, before);
                for (const record of page.transactions) {
                    // reversed here, so that the entries of one transaction keep the mirror's order once the list is turned oldest first
                    const entries = walletTransactionEntries(record, labels).reverse();
                    newestFirst.push(...(label === null ? entries : entries.filter(entry => entry.label === label)));
                }
                before = page.transactions.length > 0 && page.next ? page.next : undefined;
            } while (before !== undefined && newestFirst.length < skip + count);

            printLine(JSON.stringify(newestFirst.slice(skip, skip + count).reverse(), null, 2));
        } catch (error) {
            printError(`listtransactions failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * The rows of one transaction in the table of wallet-transactions: one row per balance change of a wallet address,
 * with the account of that address. The category, the amount without the fee and the fee are those of
 * listtransactions (walletTransactionEntries), which answers one entry per balance change in the same order. The
 * fee stands in its own column on the row of the address that paid it, so that the amounts and the fees of the
 * rows of an address add up to its balance.
 * @param record One transaction of the mirror's answer, with its balance changes
 * @param accounts The account index of each wallet address, by address
 */
function walletTransactionRows(record: WalletTransactionRecord, accounts: Map<string, number>): string[] {
    const time = new Date(record.timestamp).toISOString().replace('T', ' ').slice(0, 19);
    return walletTransactionEntries(record, new Map()).map((entry, index) => {
        const own = record.balanceChanges[index].address;
        const what = record.method ? `call ${record.method}` : entry.category;
        return `${time.padEnd(19)}  ${String(accounts.get(own) ?? '-').padStart(4)}  ${what.padEnd(14)} ${own.padEnd(52)} ${entry.amount.padStart(16)}  ${(entry.fee ?? '').padStart(11)}  ${record.txid}`;
    });
}

const WALLET_TRANSACTIONS_USAGE = 'wallet-transactions [address] [--count <n>]';

/**
 * wallet-transactions: the most recent transactions as a table, newest first. Without an argument those of the
 * whole wallet, every handed-out address of every opened account; with an address of the wallet, those of that
 * address. Both are read with the wallet history of the mirror, which carries the fee and what a transaction did to
 * each address, and both are the same table: one row per balance change of a wallet address, with its account, the
 * amount and the fee the address paid. An address is given as the address itself, copied from wallet-addresses.
 */
export const walletTransactionsCmd: CommandDef = {
    name: 'wallet-transactions',
    summary: 'List the most recent transactions of the wallet, or of one wallet address',
    usage: WALLET_TRANSACTIONS_USAGE,
    handler: async (args: string[]) => {
        try {
            const { positional, options } = parseArgs(args);
            if (positional.length > 1) {
                printError(`Usage: ${WALLET_TRANSACTIONS_USAGE}`);
                return;
            }
            const count = options.has('count') ? wholeNumber(options.get('count') as string) : 20;
            if (count === null || count < 1) {
                printError('--count must be a positive integer');
                return;
            }
            if (positional.length === 1 && !validateAddress(positional[0])) {
                printError(`Invalid address: ${positional[0]}`);
                return;
            }

            const wallet = await openWallet();
            if (!wallet) return;

            const one = positional.length === 1 ? positional[0] : null;
            if (one && !await wallet.getAccountByAddress(one)) {
                printError(`Address ${one} is not in this wallet. Use wallet-addresses to list the wallet addresses.`);
                return;
            }

            // The newest count transactions of the one address, or of all addresses of the wallet, a page at a time
            const known = await wallet.listKnownAddresses();
            const accounts = new Map<string, number>();
            for (const entry of known) {
                accounts.set(entry.address, entry.accountIndex);
            }
            const addresses = one ? [one] : known.map(entry => entry.address);
            const records: WalletTransactionRecord[] = [];
            let before: string | undefined;
            do {
                const page = await fetchWalletTransactions(addresses, Math.min(HISTORY_PAGE_SIZE, count - records.length), before);
                records.push(...page.transactions);
                before = page.transactions.length > 0 && page.next ? page.next : undefined;
            } while (before !== undefined && records.length < count);
            if (records.length === 0) {
                printLine(one ? `No transactions for ${one}` : 'No transactions for the addresses of this wallet');
                return;
            }

            printLine(one ? `\nTransactions of ${one}, newest first:` : '\nTransactions of the wallet, newest first:');
            printLine('='.repeat(193));
            printLine(`${'Time (UTC)'.padEnd(19)}  Acct  ${'What'.padEnd(14)} ${'Wallet address'.padEnd(52)} ${'Amount'.padStart(16)}  ${'Fee'.padStart(11)}  Transaction ID`);
            printLine('-'.repeat(193));
            for (const record of records.slice(0, count)) {
                for (const row of walletTransactionRows(record, accounts)) {
                    printLine(row);
                }
            }
            printLine('='.repeat(193));

        } catch (error) {
            printError(`Failed to list transactions: ${describeApiError(error)}`);
        }
    }
};

/**
 * Chain information from the read mirror this wallet talks to
 */
export const getChainInfoCmd: CommandDef = {
    name: 'getchaininfo',
    summary: 'Show the chain, the read mirror and the node this wallet is connected to',
    usage: 'getchaininfo',
    handler: async () => {
        try {
            const status = await fetchStatus();
            printLine('\n=== Chain Information ===');
            printLine(`Read URL:     ${readApiBaseUrl()}`);
            printLine(`Node URL:     ${apiBaseUrl()} (transaction submission and multisig requests)`);
            printLine(`Network:      ${status.network}`);
            printLine(`Chain ID:     ${status.chainId}`);
            printLine(`Version:      ${status.version}`);
            printLine(`Block count:  ${status.height}`);
            printLine('');
            printLine('To use another read mirror or node, set READ_URL or NODE_URL before starting the CLI.');
        } catch (error) {
            printError(`getchaininfo failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * Balance and sequence of any address through the read mirror
 */
export const addressBalanceCmd: CommandDef = {
    name: 'addressbalance',
    summary: 'Display address balance',
    usage: 'addressbalance <address>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length === 0) {
                printError('Usage: addressbalance <address>');
                return;
            }
            const address = positional[0];
            if (!validateAddress(address)) {
                printError('Invalid Streembit address format.');
                return;
            }

            const info = await fetchAccount(address);
            printLine(`Address: ${info.address}`);
            printLine(`Balance (${AssetId.SBRIT}): ${info.balance}`);
            printLine(`Sequence: ${info.sequence}`);
        } catch (error) {
            printError(`addressbalance failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * A refusal of the faucet as the user should read it. The node's refusals are told apart by their status, code
 * and details: 403 is a node that serves no faucet (another network, or a validator), a 400 that names the limit
 * is an address that holds the grant already, and an insufficient balance is the node's own address. Everything
 * else is shown as it came, the SDK's own refusal on another network and a node that did not answer included.
 * @param error What requestFaucet threw
 * @param address The address the grant was asked for
 */
function describeFaucetError(error: unknown, address: string): string {
    if (error instanceof ApiError) {
        const details = typeof error.details === 'object' && error.details !== null ? error.details as Record<string, unknown> : {};
        if (error.status === 403) {
            return `${error.message}. The node at ${apiBaseUrl()} refused the request and paid nothing.`;
        }
        if (error.status === 400 && typeof details.limit === 'string') {
            return `Address ${address} already holds ${details.limit} ${AssetId.SBRIT} or more: the faucet pays only an address that holds less. Nothing was paid.`;
        }
        if (error.code === ErrorCode.ERR_INSUFFICIENT_BALANCE) {
            return 'The faucet is empty: the address of the node cannot pay the grant now. Try again later.';
        }
    }
    return describeApiError(error);
}

/**
 * faucet: test SBRIT for an address, paid by the Accountable Node of a test network from its own address, so that
 * a new participant can pay the fee of a first transaction. The address is the argument, any user address, or
 * account 0, address 0 of the wallet when left out. Nothing is signed or spent here, so there is no confirmation.
 * The network check is the SDK's: requestFaucet takes the network the CLI registered at start and sends nothing to
 * the node outside devnet and testnet. The node decides the amount. The answer is JSON; a grant the node is still
 * processing is printed the same way, with a note beside it.
 */
export const faucetCmd: CommandDef = {
    name: 'faucet',
    summary: 'Get test SBRIT from the faucet of a test network',
    usage: 'faucet [address]',
    handler: async (args: string[]) => {
        let address = '';
        try {
            const { positional } = parseArgs(args);
            if (positional.length > 1) {
                printError('Usage: faucet [address]');
                return;
            }
            if (positional.length === 1) {
                if (!validateAddress(positional[0]) || isContractAddress(positional[0])) {
                    printError(`Invalid address: ${positional[0]}. The faucet pays a user address.`);
                    return;
                }
                address = positional[0];
            } else {
                const wallet = await openWallet();
                if (!wallet) return;
                address = wallet.getAccount(0, 0).address;
            }

            const grant = await requestFaucet(address);
            if (grant.status === 'pending') {
                printNote(`The grant was accepted and the node is still processing it: gettransaction ${grant.txid} shows it once it is in a block`);
            }
            printLine(JSON.stringify({ txid: grant.txid, address, amount: grant.amount, asset: AssetId.SBRIT, status: grant.status }, null, 2));
        } catch (error) {
            printError(`faucet failed: ${describeFaucetError(error, address)}`);
        }
    }
};

/**
 * The chain height of the read mirror this wallet talks to
 */
export const getBlockCountCmd: CommandDef = {
    name: 'getblockcount',
    summary: 'Get the total number of blocks in the blockchain',
    usage: 'getblockcount',
    handler: async () => {
        try {
            const status = await fetchStatus();
            printLine(String(status.height));
        } catch (error) {
            printError(`getblockcount failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * wallet-discover: run the address discovery now and show the used addresses of every account. The discovery is
 * the SDK's and runs by itself whenever the wallet is opened, so this is a manual refresh, for a shell that has
 * been open for a while; it is not a required step. Here a discovery that cannot be made is an error.
 */
export const walletDiscoverCmd: CommandDef = {
    name: 'wallet-discover',
    summary: 'Find the used addresses of the wallet again and show them',
    usage: 'wallet-discover',
    handler: async (args: string[]) => {
        try {
            if (args.length > 0) {
                printError('Usage: wallet-discover  (it takes no argument: every account is searched)');
                return;
            }

            // Unlocked without the discovery of openWallet: it is made here once, and its failure is reported
            const wallet = await unlockWallet();
            if (!wallet) return;

            printDiscovered(await wallet.discover());
        } catch (error) {
            printError(`Failed to discover addresses: ${describeApiError(error)}`);
        }
    }
};

/**
 * Show the recovery phrase. At a terminal only, and the password is always typed: WALLET_PASSWORD is not
 * used, so that a script on a machine that has it set cannot print the words
 */
export const walletMnemonicCmd: CommandDef = {
    name: 'wallet-mnemonic',
    summary: 'Show the recovery phrase of the wallet',
    usage: 'wallet-mnemonic',
    handler: async () => {
        try {
            if (!hasTerminal()) {
                printError('wallet-mnemonic needs a terminal: the recovery phrase is shown there and the password is typed.');
                return;
            }
            if (!hasScreen()) {
                printError('wallet-mnemonic shows the recovery phrase on the terminal only: its output cannot go to a file or a pipe.');
                return;
            }
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }

            printLine('\n' + '='.repeat(70));
            printLine('WARNING: this displays the recovery phrase of the wallet.');
            printLine('Anyone with these words can restore the wallet and spend its funds.');
            printLine('Make sure no one sees the screen; never share the words or type them into a website.');
            printLine('='.repeat(70) + '\n');
            const confirmation = await promptText('Type "I UNDERSTAND" to continue: ');
            if (confirmation !== 'I UNDERSTAND') {
                printLine('Cancelled');
                return;
            }

            const password = await promptPassword('Enter wallet password: ');
            HDWallet.clearSession();
            const wallet = await HDWallet.initialize(password);
            const words = await wallet.exportMnemonic(password);

            printLine('\n' + '='.repeat(70));
            printLine(`Recovery phrase (${words.length} words), in order:\n`);
            for (let i = 0; i < words.length; i += 6) {
                printLine(words.slice(i, i + 6).map((word, offset) => `${(i + offset + 1).toString().padStart(2)}. ${word.padEnd(10)}`).join('  '));
            }
            printLine('\n' + '='.repeat(70));
        } catch (error) {
            printError(`Failed to show the recovery phrase: ${toErrorMessage(error)}`);
        }
    }
};

/** Copy the wallet file to a backup file; the handler of backupwallet and wallet-export */
async function backupWallet(command: string, args: string[]): Promise<void> {
    try {
        const { positional } = parseArgs(args);
        if (positional.length === 0) {
            printError(`Usage: ${command} <destination file>`);
            return;
        }
        if (!await HDWallet.exists()) {
            printError('No wallet found. Use wallet-create or wallet-restore first.');
            return;
        }
        const written = await HDWallet.backupTo(positional[0]);
        printNote(`Wallet backup written to ${written}; it is encrypted with the wallet password`);
    } catch (error) {
        printError(`${command} failed: ${toErrorMessage(error)}`);
    }
}

/**
 * backupwallet, the Bitcoin CLI's verb: copy the wallet file, still encrypted, with its labels and tracked addresses
 */
export const backupWalletCmd: CommandDef = {
    name: 'backupwallet',
    summary: 'Copy the wallet file to a backup file',
    usage: 'backupwallet <destination file>',
    handler: (args: string[]) => backupWallet('backupwallet', args)
};

/**
 * wallet-export: the same as backupwallet
 */
export const walletExportCmd: CommandDef = {
    name: 'wallet-export',
    summary: 'Copy the wallet file to a backup file (the same as backupwallet)',
    usage: 'wallet-export <destination file>',
    handler: (args: string[]) => backupWallet('wallet-export', args)
};

/**
 * Install a backup file as the wallet. At a terminal only: the backup's password is typed to check that the
 * file opens, and replacing an existing wallet is confirmed. The wallet keeps the backup's password
 */
export const walletImportCmd: CommandDef = {
    name: 'wallet-import',
    summary: 'Install a wallet backup file as the wallet',
    usage: 'wallet-import <backup file>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length === 0) {
                printError('Usage: wallet-import <backup file>');
                return;
            }
            if (!hasTerminal()) {
                printError('wallet-import needs a terminal: the password of the backup is typed there.');
                return;
            }
            if (!await confirmReplaceWallet()) {
                printLine('Wallet import cancelled');
                return;
            }

            const password = await promptPassword('Enter the password of the backup: ');
            printReplacedCopy(await HDWallet.installBackup(positional[0], password));
            const wallet = await HDWallet.initialize(password);
            printLine('Wallet imported successfully!');
            printLine(`Your first address: ${wallet.getAccount(0, 0).address}`);

            // The backup may be older than the wallet's last payment: the used addresses are found on the mirror at once
            printLine('Looking for the used addresses of the wallet...');
            const found = await discoverWallet(wallet);
            if (found) {
                printDiscovered(found);
            }
        } catch (error) {
            printError(`Failed to import the wallet: ${toErrorMessage(error)}`);
        }
    }
};

// ---- Bitcoin CLI verbs ----
// These take the Bitcoin CLI's arguments and print what it prints: a bare value, or JSON for a structured answer,
// so that an exchange's scripts read them as they read bitcoin-cli. The wallet-* and getchaininfo commands above
// stay beside them with the output for a person.

/**
 * getbalance: the wallet's total SBRIT, the sum over the tracked addresses, from the one address discovery of aggregateBalances
 */
export const getBalanceCmd: CommandDef = {
    name: 'getbalance',
    summary: 'The total SBRIT balance of the wallet',
    usage: 'getbalance',
    handler: async () => {
        try {
            const wallet = await unlockWallet();
            if (!wallet) return;

            const aggregate = await wallet.aggregateBalances();
            // Eight decimals, as the Bitcoin CLI prints amounts
            printLine(formatAmount(aggregate.totals.get(AssetId.SBRIT) ?? '0'));
        } catch (error) {
            printError(`getbalance failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * getnewaddress: the next address of the wallet, in its latest opened account, with an optional label; the answer
 * is the address alone. The same address wallet-new-address makes, refused by the same rule of the SDK.
 */
export const getNewAddressCmd: CommandDef = {
    name: 'getnewaddress',
    summary: 'A new address of the wallet for receiving payments',
    usage: 'getnewaddress [label]',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            const label = positional.join(' ') || undefined;

            const wallet = await openWallet();
            if (!wallet) return;

            const result = await wallet.getNextAddress(label);
            printLine(result.address);
        } catch (error) {
            printError(`getnewaddress ${describeWalletError(error)}`);
        }
    }
};

/**
 * The address of the contract registered under a name, for example validator_v1: the text of the cell
 * NSkey.contractByName(name), read from the mirror; null while the mirror has no contract under the name.
 * A cell that holds anything else than a contract address is an error.
 */
async function contractAddressByName(name: string): Promise<string | null> {
    const key = NSkey.contractByName(name);
    const cell = await fetchCell(key);
    if (!cell) return null;
    if (typeof cell.value !== 'string' || !validateAddress(cell.value) || !isContractAddress(cell.value)) {
        throw new Error(`The cell ${key} does not hold a contract address`);
    }
    return cell.value;
}

/**
 * getcontract: the metadata of a contract's active version, as the SDK's fetchContract delivers it; cid is the
 * contract's address. The contract is named by its address or by the name it is registered under, such as
 * validator_v1, accountable_node_v1 or governance_v1: a name is resolved to the address through the mirror.
 */
export const getContractCmd: CommandDef = {
    name: 'getcontract',
    summary: 'The address and the metadata of a contract as JSON, by its address or its name',
    usage: 'getcontract <contract_address|contract_name>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 1) {
                printError('Usage: getcontract <contract_address|contract_name>');
                return;
            }
            let cid = positional[0];
            if (validateAddress(cid)) {
                if (!isContractAddress(cid)) {
                    printError(`Invalid contract address: ${cid}`);
                    return;
                }
            } else {
                // Not an address: the name of a contract
                const address = await contractAddressByName(cid);
                if (!address) {
                    printError(`Contract ${cid} not found: it is not a contract address, and no contract is registered under that name`);
                    return;
                }
                cid = address;
            }
            const meta = await fetchContract(cid);
            printLine(JSON.stringify({ cid: meta.cid, codehash: meta.codeHash, sandboxhash: meta.sandboxHash, location: meta.location }, null, 2));
        } catch (error) {
            printError(`getcontract failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * The record of a cell of the chain state, read from the mirror by its key: null while the mirror does not have
 * the cell. A cell that holds no record is an error.
 */
async function cellRecord(key: string): Promise<Record<string, unknown> | null> {
    const cell = await fetchCell(key);
    if (!cell) return null;
    if (typeof cell.value !== 'object' || cell.value === null || Array.isArray(cell.value)) {
        throw new Error(`The cell ${key} does not hold a record`);
    }
    return cell.value as Record<string, unknown>;
}

/** The ids a list cell of the chain state holds, read from the mirror by its key; none while the mirror does not have the cell */
async function cellIds(key: string): Promise<string[]> {
    const cell = await fetchCell(key);
    if (!cell) return [];
    if (!Array.isArray(cell.value) || !cell.value.every(id => typeof id === 'string')) {
        throw new Error(`The cell ${key} does not hold a list of ids`);
    }
    return cell.value as string[];
}

/**
 * The mint reward address of an Accountable Node or of a validator, by its node id or validator id: the text of the
 * cell NSkey.mintRewardAddress(id), read from the mirror. It is the address the mint pays: the address the
 * participant registered from until it sets another with setRewardAddress. Null while the mirror has none for the id:
 * the mirror answers the ids of the active Accountable Nodes list and of the validator list, so a participant that
 * is not approved yet has none. A cell that holds anything else than an address is an error.
 */
async function rewardAddressOf(id: string): Promise<string | null> {
    const key = NSkey.mintRewardAddress(id);
    const cell = await fetchCell(key);
    if (!cell) return null;
    if (typeof cell.value !== 'string' || !validateAddress(cell.value)) {
        throw new Error(`The cell ${key} does not hold an address`);
    }
    return cell.value;
}

/**
 * getnode: the record of an Accountable Node as the chain holds it, with its status, its registered public keys
 * and its deposit, and rewardaddress, the address its mint reward is paid to; without an id, the ids of the ACTIVE
 * Accountable Nodes. Read from the mirror.
 */
export const getNodeCmd: CommandDef = {
    name: 'getnode',
    summary: 'The record of an Accountable Node with its reward address, or the ids of the active ones',
    usage: 'getnode [nodeId]',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length > 1) {
                printError('Usage: getnode [nodeId]');
                return;
            }
            if (positional.length === 0) {
                printLine(JSON.stringify(await cellIds(NSkey.accountableNodeList()), null, 2));
                return;
            }
            const record = await cellRecord(NSkey.accountableNodeData(positional[0]));
            if (!record) {
                printError(`Accountable Node ${positional[0]} not found`);
                return;
            }
            printLine(JSON.stringify({ ...record, rewardaddress: await rewardAddressOf(positional[0]) ?? undefined }, null, 2));
        } catch (error) {
            printError(`getnode failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * getvalidator: the record of a validator as the chain holds it, with its status, its registered public keys and
 * its deposit, and rewardaddress, the address its mint reward is paid to; without an id, the ids of the ACTIVE
 * validators. Read from the mirror.
 */
export const getValidatorCmd: CommandDef = {
    name: 'getvalidator',
    summary: 'The record of a validator with its reward address, or the ids of the active ones',
    usage: 'getvalidator [validatorId]',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length > 1) {
                printError('Usage: getvalidator [validatorId]');
                return;
            }
            if (positional.length === 0) {
                printLine(JSON.stringify(await cellIds(NSkey.validatorList()), null, 2));
                return;
            }
            const record = await cellRecord(NSkey.validatorData(positional[0]));
            if (!record) {
                printError(`Validator ${positional[0]} not found`);
                return;
            }
            printLine(JSON.stringify({ ...record, rewardaddress: await rewardAddressOf(positional[0]) ?? undefined }, null, 2));
        } catch (error) {
            printError(`getvalidator failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * getrewardaddress: the address the mint reward of one participant is paid to. The participant is named by its node
 * id or its validator id, and the answer is its reward address alone, the form addressbalance takes: one read of the
 * mirror, rewardAddressOf. The mirror has an address for the active Accountable Nodes and for the validators of the
 * chain's list; for any other id it has none, and that is reported.
 */
export const getRewardAddressCmd: CommandDef = {
    name: 'getrewardaddress',
    summary: 'The mint reward address of an Accountable Node or of a validator',
    usage: 'getrewardaddress <nodeId|validatorId>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 1) {
                printError('Usage: getrewardaddress <nodeId|validatorId>');
                return;
            }
            const address = await rewardAddressOf(positional[0]);
            if (!address) {
                printError(`No mint reward address for ${positional[0]}: it is not the id of an active Accountable Node or of a validator`);
                return;
            }
            printLine(address);
        } catch (error) {
            printError(`getrewardaddress failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * getgovernance: the governance rules as the chain holds them, the requirements of an Accountable Node and of a
 * validator with who published them and when. Read from the mirror.
 */
export const getGovernanceCmd: CommandDef = {
    name: 'getgovernance',
    summary: 'The governance rules of the chain as JSON',
    usage: 'getgovernance',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 0) {
                printError('Usage: getgovernance');
                return;
            }
            const record = await cellRecord(NSkey.governanceRules());
            if (!record) {
                printError('The governance rules were not found');
                return;
            }
            printLine(JSON.stringify(record, null, 2));
        } catch (error) {
            printError(`getgovernance failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * getmintrules: the mint rules as the chain holds them, the amount scheduled per slot, the length of a slot and the
 * shares of an Accountable Node and of a validator. Without a version, the rules in force: the version the chain
 * names as current. With a version, the rules of that version. Read from the mirror.
 */
export const getMintRulesCmd: CommandDef = {
    name: 'getmintrules',
    summary: 'The mint rules in force, or those of a version, as JSON',
    usage: 'getmintrules [version]',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length > 1 || (positional.length === 1 && !/^[1-9]\d*$/.test(positional[0]))) {
                printError('Usage: getmintrules [version]');
                return;
            }
            let version = positional[0];
            if (version === undefined) {
                const current = await fetchCell(NSkey.governanceCurrentMintRules());
                if (!current) {
                    printError('The chain has no mint rules yet');
                    return;
                }
                version = String(current.value);
                if (!/^[1-9]\d*$/.test(version)) {
                    throw new Error(`The cell ${NSkey.governanceCurrentMintRules()} does not hold a version number`);
                }
            }
            const record = await cellRecord(NSkey.governanceMintRules(Number(version)));
            if (!record) {
                printError(`Mint rules version ${version} not found`);
                return;
            }
            printLine(JSON.stringify(record, null, 2));
        } catch (error) {
            printError(`getmintrules failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * mintinfo: the SBRIT minted so far, the time of the latest mint and of the next one, as the mirror answers them.
 * Each time is a date-time in ISO 8601, UTC. nextminttime is the scheduled end of the mint slot that is running; the
 * mint follows when the Accountable Node submits it. intervalms is the length of a mint slot. Read from the mirror.
 */
export const mintInfoCmd: CommandDef = {
    name: 'mintinfo',
    summary: 'The total SBRIT minted, the latest mint time and the next mint time as JSON',
    usage: 'mintinfo',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 0) {
                printError('Usage: mintinfo');
                return;
            }
            const info = await fetchMintInfo();
            printLine(JSON.stringify({ totalminted: info.totalMinted, maxsupply: info.maxSupply, lastminttime: info.lastMintTime, nextminttime: info.nextMintTime, intervalms: info.intervalMilliSeconds, height: info.height }, null, 2));
        } catch (error) {
            printError(`mintinfo failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * The --data option of a contract call: a JSON object with field names, or a file that holds one.
 * @returns The object, or null after the error is printed
 */
export function readCallData(dataInput: string): Record<string, unknown> | null {
    const dataPath = resolve(process.cwd(), dataInput);
    const text = existsSync(dataPath) && statSync(dataPath).isFile() ? readFileSync(dataPath, 'utf-8') : dataInput;
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        printError(`--data is not valid JSON: ${toErrorMessage(error)}`);
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        printError('--data must be a JSON object with field names');
        return null;
    }
    return parsed as Record<string, unknown>;
}

/**
 * The key pair of a secret string, the one string a person keeps a private key in: it begins with S and carries
 * its scheme. It is the value of --private-key and of the variable --key-env names, read here once with the SDK.
 * @returns The key pair, or null when the text is not a secret string. The caller prints the error; the cause is not printed, so that nothing of a key reaches the output
 */
export function secretKeyPair(text: string): TxSignParam | null {
    try {
        const secret = decodeSecret(text);
        return keyPairOf(secret.keysecret, secret.scheme);
    } catch {
        return null;
    }
}

/**
 * The sender of a contract call signed with --private-key: the key pair of the secret string and its address, both
 * from the SDK. The key is never printed, in an error neither.
 * @returns The key pair and its address, or null after the error is printed
 */
function privateKeySender(privateKey: string): { keyPair: TxSignParam; address: string } | null {
    // An option given without a value is read as 'true', which is refused as any other text that is not a secret string
    const keyPair = secretKeyPair(privateKey);
    if (!keyPair) {
        printError('--private-key must be the secret string of a private key, which begins with S');
        return null;
    }
    return { keyPair, address: createUserAddress(keyPair) };
}

/**
 * Call a contract method from a wallet address: the call is built and signed here with the SDK and submitted to
 * the Accountable Node. The balance, the sequence and the contract's hashes are read from the
 * mirror. A contract call takes no amount and no asset: the SDK writes amount 0 and SBRIT into the transaction, a
 * contract moves value through its parameters, and the sender pays the fee alone. --data is a JSON object or a
 * file that holds one; a method without parameters needs none. The sender is account 0, address 0 unless --from names another wallet address.
 * With --private-key the call is signed with the key of that secret string instead, a key that is in no wallet, such as the registered
 * key of a node: the sender is the key's address, the wallet file is not opened and no password is asked; --from,
 * when given as well, must be that address.
 * The review, the confirmation, --yes and the retry on a refused sequence are those of sendtoaddress.
 */
const CALL_USAGE = 'contract-call-send --contract <address> --method <name> [--from <address>] [--private-key <secret>] [--data <json|file>] [--yes]';

export const contractCallSendCmd: CommandDef = {
    name: 'contract-call-send',
    summary: 'Call a contract method from a wallet address, or signed with a private key',
    usage: CALL_USAGE,
    handler: async (args: string[]) => {
        try {
            const yes = args.includes('--yes');
            const { options } = parseArgs(args.filter(arg => arg !== '--yes'));
            const contract = options.get('contract') ?? options.get('to');
            const method = options.get('method');
            let from = options.get('from');
            const dataInput = options.get('data');
            const privateKey = options.get('private-key');

            // An option given without a value is read as 'true': --method needs the name of the method
            if (!contract || !method || method === 'true') {
                printError(`Usage: ${CALL_USAGE}`);
                return;
            }
            if (!validateAddress(contract) || !isContractAddress(contract)) {
                printError(`Invalid contract address: ${contract}`);
                return;
            }
            if (from !== undefined && !validateAddress(from)) {
                printError(`Invalid from address: ${from}`);
                return;
            }

            let data: Record<string, unknown> | undefined;
            if (dataInput !== undefined) {
                const parsed = readCallData(dataInput);
                if (!parsed) return;
                data = parsed;
            }

            let senderKey: TxSignParam;
            if (privateKey !== undefined) {
                // Signed with the given key: the sender is its address, and the wallet is not opened
                const keySender = privateKeySender(privateKey);
                if (!keySender) return;
                if (from !== undefined && from !== keySender.address) {
                    printError(`--from ${from} is not the address of the --private-key, which is ${keySender.address}`);
                    return;
                }
                from = keySender.address;
                senderKey = keySender.keyPair;
            } else {
                const wallet = await openWallet();
                if (!wallet) return;

                if (from === undefined) {
                    from = wallet.getAccount(0, 0).address;
                }
                const sender = await wallet.getAccountByAddress(from);
                if (!sender) {
                    printError(`Address ${from} is not in this wallet. Use wallet-addresses to list the wallet addresses.`);
                    return;
                }
                senderKey = sender;
            }

            // The status is read as the check that the mirror serves the registered chain: the SDK refuses a mirror of another one
            await fetchStatus();
            const info = await fetchAccount(from);
            const meta = await fetchContract(contract);
            // A contract call moves no amount: the balance has to cover the fee alone
            if (!balanceCovers(info.balance, '0')) {
                printError(feeShortfallText(info.balance));
                return;
            }

            if (!yes) {
                printLine('\nContract call review:');
                printLine('='.repeat(60));
                printLine(`From:     ${from}`);
                if (privateKey !== undefined) {
                    printLine('Signing key: --private-key');
                }
                printLine(`Contract: ${contract}`);
                printLine(`Method:   ${method}`);
                printLine(`Data:     ${data === undefined ? '(none)' : JSON.stringify(data)}`);
                printLine(`Fee:      ${SBRIT_FEE_AMOUNT} ${AssetId.SBRIT}`);
                printLine(`Sequence: ${info.sequence + 1}`);
                printLine(`Network:  ${configuredNetwork()}, chain ${configuredChainId()}`);
                printLine('='.repeat(60));
                if (!hasTerminal()) {
                    printError('No terminal to confirm the contract call on. Add --yes to send without the confirmation.');
                    return;
                }
                if (!await promptConfirm('Sign and send this contract call?')) {
                    printLine('Contract call cancelled');
                    return;
                }
            }

            const call: ContractCallParams = { from, to: contract, method, data, codeHash: meta.codeHash, sandboxHash: meta.sandboxHash, location: meta.location, sequence: info.sequence + 1 };
            const result = await submitWithSequenceRetry(call.sequence, sequence => signedSubmission(buildContractCallTx({ ...call, sequence }), senderKey));
            if (result.resubmitted) {
                printNote(`The read mirror was behind the node: sent again with sequence ${result.sequence}`);
            }
            if (yes) {
                // The transaction id alone, as sendtoaddress answers; a call the node is still processing is noted beside it
                if (result.status === 'pending') {
                    printNote('Contract call accepted, still being processed by the node');
                }
                printLine(result.txid);
                return;
            }
            printLine(`\nContract call ${result.status === 'pending' ? 'accepted, still being processed by the node' : 'included in a block'}`);
            printLine(`Transaction ID: ${result.txid}`);

        } catch (error) {
            printError(`Failed to call the contract: ${describeApiError(error)}`);
        }
    }
};

/**
 * getbestblockhash: the hash of the tip block the read mirror has
 */
export const getBestBlockHashCmd: CommandDef = {
    name: 'getbestblockhash',
    summary: 'The hash of the best (tip) block',
    usage: 'getbestblockhash',
    handler: async () => {
        try {
            const status = await fetchStatus();
            printLine(status.tip);
        } catch (error) {
            printError(`getbestblockhash failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * gettransaction: one transaction by its id, read from the read mirror; a transaction the mirror has is in a block and final.
 * The fee the sender paid on top of the amount is shown beside it as a negative amount, as listtransactions shows it; a
 * transaction that paid none (a mint, a bootstrap transaction) has no fee field
 */
export const getTransactionCmd: CommandDef = {
    name: 'gettransaction',
    summary: 'One transaction by its id as JSON',
    usage: 'gettransaction <txid>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 1) {
                printError('Usage: gettransaction <txid>');
                return;
            }
            const txid = positional[0].toLowerCase();
            if (!isHashId(txid)) {
                printError('The transaction id must be 64 hexadecimal characters');
                return;
            }

            const tx = await fetchTransaction(txid);
            if (!tx) {
                printError(`Transaction ${txid} was not found on the read mirror: it is not in a block yet, or the mirror has not received its block yet`);
                return;
            }
            printLine(JSON.stringify({ txid: tx.txid, amount: formatAmount(tx.amount), fee: tx.fee ? formatAmount(negateAmount(tx.fee.amount)) : undefined, asset: tx.asset, blockheight: tx.blockCount, time: Math.floor(tx.timestamp / 1000), type: tx.type, from: tx.from, to: tx.to, method: tx.method }, null, 2));
        } catch (error) {
            printError(`gettransaction failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * getpublickey: the public key of an address, read from the read mirror, with the block that carried it first. A
 * transaction and a block header name a signer by its address; this is the key the address stands for. The key is
 * printed as its public key string, the form getaddress takes. The SDK's fetchPublicKey refuses an answer whose key
 * does not give the address, so nothing is checked here. No wallet.
 */
export const getPublicKeyCmd: CommandDef = {
    name: 'getpublickey',
    summary: 'The public key of an address as JSON',
    usage: 'getpublickey <address>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 1) {
                printError('Usage: getpublickey <address>');
                return;
            }
            const address = positional[0];
            if (!validateAddress(address)) {
                printError('Invalid Streembit address format.');
                return;
            }

            const record = await fetchPublicKey(address);
            if (!record) {
                printError(`The public key of ${address} was not found on the read mirror: the address has signed nothing that is in a block, or the mirror has not received its block yet`);
                return;
            }
            printLine(JSON.stringify({ address: record.address, publickey: encodePublicKey(record.publicKey), scheme: record.publicKey.scheme, blockheight: record.blockCount }, null, 2));
        } catch (error) {
            printError(`getpublickey failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * getsignature: the signature entries of a signature hash, read from the read mirror, with the block that carried
 * them first. A transaction and a block header name a signature by its hash; these are the entries the hash stands
 * for, in the order of their scheme. The SDK's fetchSignature refuses an answer whose entries do not give the hash,
 * so nothing is checked here. No wallet.
 */
export const getSignatureCmd: CommandDef = {
    name: 'getsignature',
    summary: 'The signature of a signature hash as JSON',
    usage: 'getsignature <signature hash>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 1) {
                printError('Usage: getsignature <signature hash>');
                return;
            }
            const hash = positional[0].toLowerCase();
            if (!isHashId(hash)) {
                printError('The signature hash must be 64 hexadecimal characters');
                return;
            }

            const record = await fetchSignature(hash);
            if (!record) {
                printError(`The signature of the signature hash ${hash} was not found on the read mirror: it is not in a block, or the mirror has not received its block yet`);
                return;
            }
            printLine(JSON.stringify({ hash: record.hash, signature: record.signature, blockheight: record.blockCount }, null, 2));
        } catch (error) {
            printError(`getsignature failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * gettransactionsignatures: one transaction as the chain holds it, with the public key and the signature of each of
 * its signers, read from the read mirror in one request. The SDK's fetchTransactionSignatures answers only a
 * transaction that gives the id asked and whose signatures verify with the keys answered, and refuses any other, so
 * what is printed here is verified and nothing is checked here. No wallet.
 */
export const getTransactionSignaturesCmd: CommandDef = {
    name: 'gettransactionsignatures',
    summary: 'One transaction with the public keys and signatures of its signers as JSON',
    usage: 'gettransactionsignatures <txid>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 1) {
                printError('Usage: gettransactionsignatures <txid>');
                return;
            }
            const txid = positional[0].toLowerCase();
            if (!isHashId(txid)) {
                printError('The transaction id must be 64 hexadecimal characters');
                return;
            }

            const record = await fetchTransactionSignatures(txid);
            if (!record) {
                printError(`Transaction ${txid} was not found on the read mirror: it is not in a block yet, or the mirror has not received its block yet`);
                return;
            }
            const signers = record.signers.map(signer => ({ address: signer.address, publickey: encodePublicKey(signer.publicKey), scheme: signer.publicKey.scheme, signaturehash: signer.signatureHash, signature: signer.signature }));
            printLine(JSON.stringify({ txid: record.txid, blockheight: record.blockCount, position: record.position, transaction: record.transaction, signers }, null, 2));
        } catch (error) {
            printError(`gettransactionsignatures failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * getblockchaininfo: the chain as the read mirror reports it, with the Bitcoin CLI's field names where one exists
 */
export const getBlockchainInfoCmd: CommandDef = {
    name: 'getblockchaininfo',
    summary: 'The state of the chain as JSON',
    usage: 'getblockchaininfo',
    handler: async () => {
        try {
            const status = await fetchStatus();
            printLine(JSON.stringify({ chain: status.network, blocks: status.height, bestblockhash: status.tip, chainid: status.chainId, version: status.version }, null, 2));
        } catch (error) {
            printError(`getblockchaininfo failed: ${describeApiError(error)}`);
        }
    }
};

/**
 * validateaddress: whether a string is a Streembit address, and whether it is a contract's; no wallet and no network
 */
export const validateAddressCmd: CommandDef = {
    name: 'validateaddress',
    summary: 'Check that an address is valid',
    usage: 'validateaddress <address>',
    handler: (args: string[]) => {
        const { positional } = parseArgs(args);
        if (positional.length === 0) {
            printError('Usage: validateaddress <address>');
            return;
        }
        const address = positional[0];
        const answer = validateAddress(address) ? { isvalid: true, address, iscontract: isContractAddress(address) } : { isvalid: false };
        printLine(JSON.stringify(answer, null, 2));
    }
};

/**
 * getaddress: the address of a public key, for example of a node's registered key, which is in no wallet; the
 * address is what faucet and addressbalance take. The key is given as its public key string, which begins with P
 * and carries its scheme; the SDK reads it and refuses a string that is cut off or changed. No wallet and no network.
 */
export const getAddressCmd: CommandDef = {
    name: 'getaddress',
    summary: 'The address of a public key',
    usage: 'getaddress <public key>',
    handler: (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length !== 1) {
                printError('Usage: getaddress <public key>');
                return;
            }
            printLine(createUserAddress(decodePublicKey(positional[0])));
        } catch (error) {
            printError(`getaddress failed: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * getwalletinfo: what the wallet file says about itself; the password is not needed
 */
export const getWalletInfoCmd: CommandDef = {
    name: 'getwalletinfo',
    summary: 'The state of the wallet file as JSON',
    usage: 'getwalletinfo',
    handler: async () => {
        try {
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }
            const info = await HDWallet.fileInfo();
            printLine(JSON.stringify({ walletname: info.path, walletversion: info.version, network: info.network, createdat: info.createdAt, addresscount: info.addressCount }, null, 2));
        } catch (error) {
            printError(`getwalletinfo failed: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * setlabel: set the label of a wallet address; an empty label removes it
 */
export const setLabelCmd: CommandDef = {
    name: 'setlabel',
    summary: 'Set the label of a wallet address',
    usage: 'setlabel <address> <label>',
    handler: async (args: string[]) => {
        try {
            const { positional } = parseArgs(args);
            if (positional.length === 0) {
                printError('Usage: setlabel <address> <label>');
                return;
            }
            const address = positional[0];
            const label = positional.slice(1).join(' ');
            if (!validateAddress(address)) {
                printError(`Invalid address: ${address}`);
                return;
            }

            const wallet = await openWallet();
            if (!wallet) return;

            const found = await wallet.getAccountByAddress(address);
            if (!found) {
                printError(`Address ${address} is not in this wallet. Use wallet-addresses to list the wallet addresses.`);
                return;
            }
            await wallet.setAddressLabel(address, label);
        } catch (error) {
            printError(`setlabel failed: ${toErrorMessage(error)}`);
        }
    }
};

/**
 * walletpassphrasechange: change the password of the wallet file. Unlike the Bitcoin CLI it takes no arguments:
 * a password on the command line is visible in the process list and the shell history, so both are typed at the terminal.
 */
export const walletPassphraseChangeCmd: CommandDef = {
    name: 'walletpassphrasechange',
    summary: 'Change the password of the wallet file',
    usage: 'walletpassphrasechange',
    handler: async () => {
        try {
            if (!hasTerminal()) {
                printError('walletpassphrasechange needs a terminal: the current and the new password are typed there.');
                return;
            }
            if (!await HDWallet.exists()) {
                printError('No wallet found. Use wallet-create or wallet-restore first.');
                return;
            }
            const current = await promptPassword('Enter current password: ');
            const next = await promptPasswordWithRequirements('Confirm new password: ');
            await HDWallet.changePassword(current, next);
            // The open session holds the old password
            HDWallet.clearSession();
            printNote('Wallet password changed');
        } catch (error) {
            printError(`walletpassphrasechange failed: ${toErrorMessage(error)}`);
        }
    }
};

/** Every wallet command, in the order help lists them is alphabetical anyway */
export const walletCommands: CommandDef[] = [
    walletCreateCmd,
    walletRestoreCmd,
    walletBalanceCmd,
    walletAddressesCmd,
    walletNewAddressCmd,
    walletAddAccountCmd,
    sendToAddressCmd,
    listTransactionsCmd,
    walletTransactionsCmd,
    getChainInfoCmd,
    addressBalanceCmd,
    faucetCmd,
    getBlockCountCmd,
    getBalanceCmd,
    getNewAddressCmd,
    getBestBlockHashCmd,
    getTransactionCmd,
    getPublicKeyCmd,
    getSignatureCmd,
    getTransactionSignaturesCmd,
    getContractCmd,
    getNodeCmd,
    getValidatorCmd,
    getRewardAddressCmd,
    getGovernanceCmd,
    getMintRulesCmd,
    mintInfoCmd,
    contractCallSendCmd,
    getBlockchainInfoCmd,
    validateAddressCmd,
    getAddressCmd,
    getWalletInfoCmd,
    setLabelCmd,
    walletPassphraseChangeCmd,
    walletDiscoverCmd,
    walletMnemonicCmd,
    backupWalletCmd,
    walletExportCmd,
    walletImportCmd
];
