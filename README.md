# streembit-bc-cli

## What this package is for

Streembit is a blockchain with the native asset SBRIT. This package is its command line wallet: a program you run in a terminal to create a wallet, receive and send SBRIT, call smart contracts and look up balances, transactions and chain information. It is meant for people who work in a terminal and for services, such as an exchange or a payment system, that drive a wallet from scripts. Its commands follow the Bitcoin command line client where an equivalent exists, so an existing Bitcoin integration can be adapted with little change.

It is a client only. It runs no node and stores no chain data: it reads from a read mirror and sends signed transactions to the Accountable Node. The keys are created and kept on your machine in an encrypted wallet file, and transactions are signed there; a key or recovery phrase is never sent anywhere.

Use it if you want a Streembit wallet without a graphical interface, need to script payments, or operate an Accountable Node or a validator and take part in multisig requests. If you are building your own wallet or application, use `streembit-bc-sdk`, the library this program is built on.

## Overview

The Streembit CLI, the `streembit-cli` command: create or restore an HD wallet, receive and send SBRIT, call
contracts, and read balances, history, transactions and chain information. Every read goes to a read mirror's
public HTTP API; the Accountable Node receives signed transactions, the multisig requests, which it alone
keeps, and on a test network the faucet request. Command names follow the
Bitcoin CLI where one exists, so an exchange integrates it the way it integrates `bitcoin-cli`. A client only:
no node, no database, no node identity. The keys never leave the machine.

- Wallet core and node API client: the `streembit-bc-sdk` package, which the node, the web wallet and the
  desktop wallet use as well. Addresses, the wallet file (`wallet.json`, scrypt and AES-256-GCM), the signing
  preimage, txids and signatures are produced by that one implementation; nothing is re-implemented here.
  Protocol constants come from `streembit-bc-types`.
- The wallet file opens in the web wallet and in the node's CLI, and theirs opens here, because all three use
  the SDK's format.

## Installation

Node 26 or later. Two ways to get the `streembit-cli` command.

**Install with npm.** npm puts the `streembit-cli` command on the PATH:

```bash
npm install -g streembit-bc-cli
streembit-cli
```

**Clone and build.** For development, or to run from a checkout:

```bash
git clone https://github.com/streembit/streembit-bc-cli.git
cd streembit-bc-cli
npm install
npm run build
node dist/index.js
```

`npm start` runs the same `node dist/index.js`. To have the `streembit-cli` command from the checkout as
well, run `npm link` once in the directory; `npm unlink -g streembit-bc-cli` removes it again.

## Configuration

A user on mainnet configures nothing: `streembit-cli` runs for `mainnet` and takes the address of the read
mirror and of the Accountable Node from the `streembit-blockchain-registry` package, the published configuration
of the network, which is installed with the CLI.

| Option             | Default   | Purpose                                                        |
|--------------------|-----------|----------------------------------------------------------------|
| `--network <name>` | `mainnet` | The network the CLI runs for: `mainnet`, `testnet` or `devnet` |

| Variable          | Default                         | Purpose                                                         |
|-------------------|---------------------------------|-----------------------------------------------------------------|
| `READ_URL`        | the registry's read mirror      | A read mirror's public API: every read goes there                |
| `NODE_URL`        | the registry's Accountable Node | The Accountable Node's public API: transaction submission, multisig requests and the faucet request |
| `CHAIN_ID`        | unset                           | For developers only, see below                                   |
| `WALLET_PASSWORD` | unset                           | The wallet password, for running without a prompt                |
| `WALLET_DATA_DIR` | the folder of the network       | Where `wallet.json` is kept, see below                           |
| `STREEMBIT_DEBUG` | unset                           | `1` prints the wallet's debug log to stderr                      |

**The network.** `--network` names it, in the shell and in a one-shot command alike, and can stand anywhere on
the command line; without it the CLI runs for `mainnet`. The network is the one thing the CLI states about the
chain: a transaction is built for it, a new wallet file records it, and a mirror that serves another chain is
refused when its status is read. With a name that is not one of the three networks the CLI does not start: every
command ends with an error and exit code 1.

**The addresses.** The registry publishes the two addresses of a network in its client settings, and the CLI
uses the ones of its network. `READ_URL` and `NODE_URL`, when set, are used instead, each on its own: this is
how to use another read mirror, or a node and mirror of your own. Today the registry publishes addresses for
`mainnet` only. On a network without published addresses, `testnet` and `devnet` today, both variables must be
set: until they are, every command, `help` and `validateaddress` included, ends with an error and exit code 1.
A published address that changes reaches the CLI with a new version of the CLI. When the mirror does not answer,
the shell still starts, so a wallet can be created, opened and its addresses shown offline; the chain commands
then report the connection error.

**The wallet file.** Each network has its own wallet file, so the wallet of a test network is never the mainnet
wallet: `<home>/.streembit/wallet/wallet.json` on `mainnet`, `<home>/.streembit/wallet/testnet/wallet.json` on
`testnet` and `<home>/.streembit/wallet/devnet/wallet.json` on `devnet`. The shell shows the folder at start as
`Data directory`. `WALLET_DATA_DIR`, when set, is used exactly as given on every network: the wallet file is
`wallet.json` in that folder, whatever the network.

**The chain id.** The chain follows from the network, so there is nothing to set on `mainnet` or `testnet`.
`CHAIN_ID` is a developer's setting: a development network can have a second chain, and `CHAIN_ID` names it.
The CLI does not start with a `CHAIN_ID` that is not one of the network's.

```bash
streembit-cli                                                                                    # mainnet
streembit-cli getblockcount                                                                      # mainnet, one command
READ_URL=https://mirror.example.org streembit-cli                                                # mainnet, another read mirror
READ_URL=http://127.0.0.1:8090 NODE_URL=http://127.0.0.1:8080 streembit-cli --network devnet     # a local devnet
READ_URL=http://127.0.0.1:8090 NODE_URL=http://127.0.0.1:8080 streembit-cli --network devnet getblockcount
```

## One-shot and scripted use

Without arguments `streembit-cli` opens the interactive shell. With a command it runs that command and exits:

```bash
streembit-cli getblockcount
streembit-cli sendtoaddress SRecipientAddress 1.5 --yes     # WALLET_PASSWORD is set in the environment
```

Set `WALLET_PASSWORD` where the service's environment is configured (a systemd unit's environment file, a
container secret), not on the command line: a password typed there is kept in the shell history and shown in
the process list.

- Results go to stdout, errors and notes to stderr. The exit code is 0 on success, 1 when the command failed,
  and 130 when it was interrupted (Ctrl+C or an interrupt signal) while running or waiting for an answer.
- The wallet password is typed at the prompt, or taken from `WALLET_PASSWORD` when it is set. There is no
  password option on the command line.
- `sendtoaddress` and `contract-call-send` show a review and ask for confirmation; `--yes` skips both and
  prints the transaction id alone.
- `multisig-request` and `multisig-sign` ask for confirmation as well; `--yes` skips it, and
  `multisig-request --yes` prints the request id alone.
- `wallet-create`, `wallet-restore`, `wallet-mnemonic`, `wallet-import` and `walletpassphrasechange` need a
  terminal: the phrase and a new password are never taken from the environment.

## Commands

Command names follow the Bitcoin CLI where one exists, and the node's CLI otherwise, so the same command
means the same thing in both.

**Bitcoin CLI commands.** They print a bare value or JSON, as `bitcoin-cli` does.

| Command | What it does |
|---|---|
| `getblockcount` | the chain height |
| `getbestblockhash` | the hash of the tip block |
| `getblockchaininfo` | `chain`, `blocks`, `bestblockhash`, `chainid`, `version` |
| `getbalance` | the total SBRIT of the wallet's tracked addresses |
| `getnewaddress [label]` | the next address of the wallet, in its latest account; see Accounts, addresses and discovery below |
| `validateaddress <address>` | `isvalid`, `address`, `iscontract`; opens no wallet and contacts no server |
| `getaddress <public key>` | the address of a public key, given as its public key string, which begins with `P` and carries its scheme; opens no wallet and contacts no server |
| `getwalletinfo` | what the wallet file says about itself; no password needed |
| `setlabel <address> <label>` | label a wallet address; an empty label removes it |
| `sendtoaddress <to> <amount> [SBRIT] [--from <address>] [--yes]` | send from account 0, address 0, or from `--from` |
| `sendtoaddress <from> <to> SBRIT <amount> [--yes]` | the node CLI's form of the same |
| `listtransactions [label] [count] [skip]` | the wallet's history as a JSON array, oldest first: the newest `count` entries (default 10) after skipping the newest `skip`; `label` keeps the entries of the addresses with that label, `*` means all |
| `gettransaction <txid>` | `txid`, `amount`, `fee` (negative, absent when none was paid), `asset`, `blockheight`, `time`, `type`, `from`, `to`; a transaction the mirror has is final |
| `getpublickey <address>` | `address`, `publickey` (the public key string, as `getaddress` takes it), `scheme`, `blockheight` (the block that carried the key first): the key a signer's address stands for; opens no wallet |
| `getsignature <signature hash>` | `hash`, `signature` (the entries, in the order of their scheme), `blockheight`: the signature a signature hash of a transaction or a block header stands for; opens no wallet |
| `gettransactionsignatures <txid>` | `txid`, `blockheight`, `position`, `transaction` (as the chain holds it: each signature names the signer's address and the signature hash) and `signers`, one per signature, each with `address`, `publickey`, `scheme`, `signaturehash`, `signature`; the SDK verified every signature before it is printed; opens no wallet |
| `walletpassphrasechange` | change the wallet file's password, at the prompts |
| `backupwallet <file>` | copy the wallet file; never overwrites |

**Streembit wallet commands.**

| Command | What it does |
|---|---|
| `wallet-create` | a new wallet: recovery phrase of 24 words shown once, password per the policy, file sealed into the data directory |
| `wallet-restore` | the same from an existing phrase of 24 words; a phrase of 12 words is refused. The used addresses of every account are then found on the mirror and shown; no second command is needed |
| `wallet-addresses` | every handed-out address of every opened account, with its account, balance and label |
| `wallet-new-address [--label <l>]` | the next address of the wallet, in its latest account |
| `wallet-add-account` | open the next account and print its first address |
| `wallet-discover` | find the used addresses of the wallet again and show them; a manual refresh, not a required step |
| `wallet-balance [address]` | without an argument the total of the wallet and of each account; with a wallet address, its balance and sequence |
| `addressbalance <address>` | balance and sequence of any address |
| `faucet [address]` | test SBRIT from the Accountable Node of a test network, for the address or for account 0, address 0 of the wallet; see Faucet below |
| `wallet-transactions [address] [--count <n>]` | the newest transactions as a table: of the whole wallet, or of one wallet address |
| `wallet-mnemonic` | show the recovery phrase; the password is always typed |
| `wallet-export <file>` | the same as `backupwallet` |
| `wallet-import <backup file>` | install a backup as the wallet; it keeps the backup's password |
| `getchaininfo` | the chain, the read mirror and the node the wallet is connected to |
| `getnode [nodeId]` | the record of an Accountable Node as JSON: `nodeId`, `status`, `publicKeys`, `deposit` and the rest; without an id, the ids of the active Accountable Nodes |
| `getvalidator [validatorId]` | the record of a validator as JSON: `vid`, `status`, `publicKeys`, `deposit`, `joinedAt`, and `rewardaddress`, the owner of the deposit; without an id, the ids of the active validators |
| `getrewardaddress <nodeId\|validatorId>` | the address the mint reward of that Accountable Node or validator is paid to, printed alone; it can be passed to `addressbalance` |
| `getgovernance` | the governance rules of the chain as JSON: the requirements of an Accountable Node and of a validator, with `publishedBy` and `publishedAt` |
| `getmintrules [version]` | the mint rules as JSON: `amountPerInterval`, `intervalMilliSeconds`, `accountableNodeShare`, `validatorShare` and the rest; without a version, the rules in force, and with one, the rules of that version |
| `mintinfo` | the SBRIT minted so far and the mint times as JSON: `totalminted`, `maxsupply`, `lastminttime`, `nextminttime`, `intervalms` and `height`. Each time is a date-time in UTC; `nextminttime` is the scheduled end of the mint slot that is running, and `intervalms` is the length of a slot in milliseconds |
| `help`, `exit` | the shell |

**Contract commands.**

| Command | What it does |
|---|---|
| `getcontract <contract_address\|contract_name>` | `cid`, `codehash`, `sandboxhash`, `location` of the contract's active version; `cid` is the contract's address. The contract is given by its address or by its name, for example `validator_v1`, `accountable_node_v1` or `governance_v1` |
| `contract-call-send --contract <address> --method <name> [--from <address>] [--private-key <secret>] [--data <json\|file>] [--yes]` | review, confirm, sign and submit a contract call, from a wallet address or signed with a private key; see Signing a contract call with a node key below. A contract call takes no amount: a contract moves value through the parameters in `--data`, and the sender pays the fee |

`getnode` and `getvalidator` read the records from the mirror's cell route, `/api/v1/cell`, and need a mirror
that serves the cells under `acnode/` and `validator/`. `getcontract <contract_name>` reads the contract's
address from the same route and needs a mirror that serves the cells under `contract/name/`. `getgovernance`
and `getmintrules` read the rules from the same route and need a mirror that serves the cells under
`governance/`. `mintinfo` reads the mirror's mint route, `/api/v1/mint`.

The reward address is the address the mint pays a participant at: the address it registered from, until it sets
another with the contract method `setRewardAddress`. `getrewardaddress` reads it from the same cell route, with one
request that names the id, and needs a mirror that serves the key `mint/reward_address/<id>`: on a mirror that does
not, the command ends with the mirror's refusal. A participant that is registered but not approved yet has no
reward address: the command ends with an error for its id.

The contract metadata is read from the mirror, as every read: `getcontract` and `contract-call-send` need a
mirror that serves `/api/v1/contracts/:cid`. `contract-call-send --contract` takes an address only: for a
contract known by its name, pass the `cid` that `getcontract <contract_name>` printed.

**Multisig commands.** A contract call that needs several signatures is parked at the Accountable Node, which
collects the signatures and submits the transaction when the threshold is reached.

| Command | What it does |
|---|---|
| `multisig-request --contract <address> --method <name> --data <json\|file> [--yes]` | review, confirm, sign as the sender and park the call; prints the request id |
| `multisig-pending [--status pending\|submitted\|expired\|stale]` | the requests in which the key is an authorised signer, in short form |
| `multisig-show --id <id>` | one request in full: the decoded parameters, and each signer with whether and when it signed |
| `multisig-sign --id <id> [--yes]` | show the request, confirm, sign it and upload the signature; prints the submission outcome when the threshold is reached |
| `multisig-tx-submit --id <id>` | retry the submission when the automatic one after the last signature failed |
| `multisig-watch [--stop]` | poll every 30 seconds and print new requests, new signatures and status changes |

- The key of `multisig-request`, `multisig-pending`, `multisig-sign` and `multisig-watch` is a wallet address,
  `--from <address>` or account 0, address 0 when left out, or `--key-env <NAME>`: an environment variable
  that holds the secret string of a private key, which begins with `S`. `--key-env` is for a key that is in no wallet, such as the
  second registered key of an Accountable Node; it needs no wallet and no password. Set the variable where
  the environment is configured, not on the command line.
- The requests are kept by the Accountable Node alone, not on the chain, so these commands read and write
  them at `NODE_URL`. The sequence and the contract metadata of a new request are read from the mirror.
- The node parks a request only with its sender's signature, so `multisig-request` signs at once. A sender
  has one open request, and it expires one hour after it was built.
- A key change of an Accountable Node (`addKey`, `removeKey`) is sent with `multisig-request` from a registered key that the node does not use, not from the node's identity key; the first `addKey`, when the identity key is the only registered key, is the one exception.
- When the last signature arrives the node submits the transaction. `stale` means the sender's sequence
  moved in the meantime: request again. `failed` means the submission failed: retry with
  `multisig-tx-submit`.
- `multisig-sign` refuses a request whose transaction does not hash to the id it was asked for.
- `multisig-watch` runs in the background in the shell until `multisig-watch --stop`; run as a single
  command it runs until Ctrl+C.
- A transaction carries at most 3 signatures in Phase 1.

`listtransactions` reads the history of all tracked addresses of the wallet together, and needs a mirror
that serves `POST /api/v1/transactions/query`. An entry is one balance change of one wallet address, as the
chain recorded it, so a payment a contract made to an address is listed as well as a transfer, and a transfer
between two addresses of the wallet is two entries, a `send` and a `receive`. The fields of an entry:

| Field | Content |
|---|---|
| `address` | `receive`: the wallet address that received; `send`: the destination |
| `category` | by the sign of the amount: `send` when negative, `receive` when positive; a zero amount is a `send` for the sender of the transaction |
| `amount` | SBRIT with 8 decimals, as a string; negative for a `send`, without the fee |
| `label` | the label of `address`, when it is a wallet address that has one |
| `fee` | on the sender's entry: the fee the transaction paid, negative |
| `blockheight`, `blockindex` | the height of the block and the position of the transaction in it |
| `time` | the transaction's time, in seconds |
| `txid` | the transaction id |
| `type` | the transaction type, for example `transfer`, `mint` or `contract_call` |
| `method` | on a contract call: the method called |

There is no `confirmations` field: a block is final when written, and a transaction the mirror has is final.

When the mirror is a block behind and the node refuses a transaction's sequence, the transaction is signed
again with the sequence the node names and submitted once more.

The password policy is the SDK's: twelve characters with a lower-case letter, an upper-case letter, a digit
and a special character. The password is never stored; the 24 words are the wallet, the password guards
the file on this machine.

Keys are written as key strings. A key belongs to a signature scheme. A wallet has one scheme, recorded in its
wallet file in the field `scheme`, and derives every key with it: the scheme the SDK gives for the network of
the CLI, `ed25519+ml-dsa-65` on every network today, for a wallet created or restored here. The CLI states no
scheme of its own, so the same phrase gives the same addresses in every client built on the SDK. A key that is
in no wallet, given with `--private-key` or `--key-env`, has the scheme its secret string carries. A
transaction is signed only with a scheme the protocol version of the network accepts: the SDK refuses any other,
a wallet file of another scheme included. Where a key is typed or printed it is one string that carries its scheme and a
checksum: a public key string begins with `P`, the secret string of a private key begins with `S`, and a string
that is cut off or changed is refused. An address has 52 characters and begins with `SB`, a contract's with `CB`.
A wallet file or a key of an earlier version, a wallet file without a scheme, a phrase of 12 words or a key in
hex, is not read: create or restore the wallet again.

## Accounts, addresses and discovery

No command takes an account number or an address index. The wallet makes its accounts and addresses in sequence,
and where a command takes an address of the wallet it is the address itself, copied from `wallet-addresses`.
The rules are the SDK's, the same in every client, so that a wallet restored from its 24 words alone finds every
used address again.

- **Discovery.** Whenever the wallet is opened, the used addresses are looked up on the mirror and recorded in the
  wallet file: on every single command that opens the wallet, and once in the shell, when its first command
  opens it. An address is used when it holds SBRIT or has sent a transaction. The accounts are searched in their
  order until one has no used address, each account until 20 unused addresses in a row. So a restored wallet shows
  every used address and the right balance without a further command. `wallet-discover` runs it again by hand.
  When the mirror does not answer, a note is printed on stderr and the command goes on with the addresses the
  wallet file tracks already.
- **A new address.** `wallet-new-address` and `getnewaddress` make the next address of the latest account. They are
  refused while 20 addresses of that account wait for a payment: a new one can be made after one of them has been
  paid.
- **A new account.** `wallet-add-account` opens the next account, the one after the latest, and prints its first
  address. It is refused while the latest account has not received a payment. Once account 1 is opened, new
  addresses are made in account 1; the addresses of account 0 keep working, and its funds stay in the balance and
  can be sent.
- **A refusal and a failure.** A refusal by one of these rules is printed as `<command> refused: ...` with what
  lifts it, and nothing was changed. A read the mirror did not answer is printed as `<command> failed: ...`.
- **The sender.** `sendtoaddress`, `contract-call-send`, the multisig commands and `faucet` use account 0,
  address 0 unless an address of the wallet is given with `--from`.
- A restore gives every account that holds or held funds, every used address and the balance. It does not give
  the labels, which are in the wallet file only: keep a backup made with `backupwallet`.

On Linux and macOS a new wallet file, and a backup of it, is created readable by its owner only (permissions
600), in a data directory created 700. A file that already exists keeps its permissions: a wallet created by
an earlier version is tightened with `chmod 600 wallet.json`.

## Faucet

A new address on a test network holds no SBRIT, so it cannot pay the fee of its first transaction, for example
a validator's registration. `faucet` asks the Accountable Node for test SBRIT: the node pays 0.5 SBRIT from
its own address. It exists on `devnet` and `testnet` only.

```bash
streembit-cli faucet                    # to account 0, address 0 of the wallet; asks the wallet password
streembit-cli faucet SYourAddress       # to any user address; opens no wallet
```

The answer is JSON on stdout, the same in the shell and as a single command:

```json
{
  "txid": "…",
  "address": "SYourAddress",
  "amount": "0.5",
  "asset": "SBRIT",
  "status": "included"
}
```

- `status` is `included` when the transfer is in a block, which is final: there are no confirmations to wait
  for. It is `pending` when the node was still processing the transfer when it answered; the command then
  prints a note on stderr and does not wait. `gettransaction <txid>` shows the transfer once it is in a block.
- The amount is the node's decision; there is no amount option. The request is not signed, and nothing is
  confirmed at a prompt, because nothing of the wallet is spent.
- The network is the one stated with `--network`. On any other network than `devnet` and `testnet` nothing is
  sent to the node. The faucet request is the only request of this command: it goes to `NODE_URL`.
- A refusal is an error on stderr with exit code 1, and nothing was paid:

| Refusal | Meaning |
|---|---|
| `The faucet is not available on <network> ...` | the network of the CLI, or the node, is a network without a faucet |
| `The faucet is served by the Accountable Node only ...` | `NODE_URL` is a validator, not the Accountable Node |
| `Address ... already holds 0.5 SBRIT or more ...` | the faucet pays only an address that holds less than the grant |
| `The faucet is empty ...` | the node's own address cannot pay now; try again later |
| `The node API at <url> did not answer ...` | the node at `NODE_URL` is not reachable |
| `Invalid address ...` | not a Streembit user address; refused before any request |

## Signing a contract call with a node key

Three contract methods must be sent by a node's own registered key, which is in no wallet file:

| Method | The sender must be |
|---|---|
| `register` of `validator_v1` | the key given as `signing_pubkey` |
| `register` of `accountable_node_v1` | one of the keys given in `publicKeys` |
| `approve` of `validator_v1` | the key of the ACTIVE Accountable Node |

`contract-call-send --private-key <secret>` signs the call with the given private key, written as its secret string, which begins with `S`. The
sender is the address of that key. The wallet file is not opened and no password is asked. When `--from` is
given as well it must be that address, otherwise the command stops. The review shows the address and the line
`Signing key: --private-key`. Everything else is as without the option: the balance, the sequence and the
contract are read from the mirror, the fee is checked, and `--yes` skips the review and the confirmation. The
key is never printed.

Supply the key from a shell variable that is read without echo, so that it is not kept in the shell history:

```bash
IFS= read -rs -p 'Private key: ' KEY
printf '\n'
streembit-cli contract-call-send ... --private-key "$KEY"
unset KEY
```

A validator's registration and approval, from the node's public key to the active validator:

```bash
streembit-cli getaddress <public key string>      # the address of the node key
streembit-cli faucet <address>                    # on a test network: SBRIT for the fee
streembit-cli getcontract validator_v1            # cid is the validator contract's address
streembit-cli contract-call-send --contract <validator contract address> --method register --private-key "$VALIDATOR_KEY" --data '{"validatorId":"validator3","signing_pubkey":"<public key string>"}'
streembit-cli contract-call-send --contract <validator contract address> --method approve --private-key "$NODE_KEY" --data '{"validator_id":"validator3"}'
streembit-cli getvalidator validator3
```

The two calls are signed with different keys, each read into its own variable as shown above: `register` with
the validator's key, here `VALIDATOR_KEY`, by the applicant, and `approve` with the Accountable Node's key, here
`NODE_KEY`, by the operator of the Accountable Node. An Accountable Node's application is sent the same way,
with `register` to the address `getcontract accountable_node_v1` prints.

These contracts take every key in `--data` as its public key string, the one that begins with `P`:
`signing_pubkey` of a validator's `register`, each entry of `publicKeys` of an Accountable Node's `register`,
and `publicKey` of `addKey` and `removeKey`.

## Known issues

- `listtransactions <label>` reads the whole history of the wallet from the mirror and filters it afterwards,
  so a label with few entries is slow on a wallet with a long history. The answer is correct. A faster filter
  is a feature for a later version.

## Development

```bash
npm install
npm run dev          # tsx src/index.ts
npm test             # node:test against a fake mirror and node
npm run build        # tsc to dist/
```

`npm run dev -- --network devnet` runs the checkout for another network.

`streembit-bc-sdk`, `streembit-bc-types` and `streembit-blockchain-registry` are pinned in `package.json` to
exact npm versions, the ones this version of the CLI was built and tested against. To take a new version of one
of them, for example a registry version with a changed address: change the version in `package.json`, run
`npm install`, type-check and test.

## Licence

MIT. See [LICENSE](LICENSE).

## Layout

```
src/index.ts             entry point: configuration, command registration, one-shot mode, the shell
src/config.ts            --network, the addresses from the registry or READ_URL and NODE_URL, CHAIN_ID, WALLET_DATA_DIR
src/wallet.ts            the HD wallet: keys and file from the SDK, balances from the read mirror
src/files.ts             wallet file read and write
src/log.ts               the logger (silent unless STREEMBIT_DEBUG=1)
src/cli/shell.ts         command registry and REPL
src/cli/input.ts         prompts: text, hidden password, confirmation
src/cli/args.ts          argument parsing
src/cli/output.ts        printing
src/commands/wallet.ts   the wallet, chain and contract commands
src/commands/multisig.ts the multisig commands
src/commands/help.ts     help
src/commands/exit.ts     exit
tests/                   wallet and command tests against a fake mirror and node
```
