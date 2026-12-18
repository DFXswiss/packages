# Mutation runs of the Spark renewal rule

`tools/mutate.mjs` checks that the tests of `@dfx.swiss/wallet` and `@dfx.swiss/core` hold each rule of the leaf
renewal (README of the wallet, section "Renewal rule"): it applies one plausible wrong variant of a rule at a time,
runs the Spark tests, and reports whether a test fails.

`tools/mutations-b.json` lists the variants (B01 to B68), each with the rule it breaks:

- `spark-renewal.ts`: the leaf and parent checks, the kind for the timelocks, the sequences and transactions each kind
  builds, the expected hashes (B01 to B37);
- `spark-refund-tx.ts`: the initial and zero sequences, the timelock reading, the node transactions and the fee (B38 to
  B46);
- `spark-sign-context.ts` of core: the strict reading of the renew context (B47 to B56);
- `spark-device-session.ts`: which requests are renewals, the own key, the hash match, the memory of signed hashes and
  its bound (B57 to B68).

`tools/mutations-r.json` lists the variants of the bounded repeat of a renewal (R01 to R08): an unbounded repeat, the
bound off by one, a count taken after the signer answers, a count that never grows or is kept for a short memory
only, a bound read from the first hash of a request only, and a repeat of jobs signed before without rebuilding them.
B63, B64 and B66 name the same rules as before in the code of the repeat.

`tools/mutations-d.json` lists the variants of the twin rule of a leaf's direct transaction (D01 to D16; README of the
wallet, "The sign context"): an outpoint checked without the value or the value without the outpoint, the txid
without the vout and the reverse, a direct transaction that spends the node transaction itself, the fee off by one
either way, taken also at or below 955 sats or not at all, a value of at most instead of exactly the twin's, the check
only in some of send, swap and claim or in none, and a renewal that skips it, or skips it for a decrement.

`tools/mutations-p.json` lists the variants of the bound of the preimages of a receive (P01 to P10; README of the
wallet, "Receiving"): an unbounded receive, the bound off by one either way or a large one, a count that never grows,
one taken after the signer answers or only for an answer with a payment hash, one that a refused request uses up, one
that every request of the receive job uses up, and one count for all receives instead of one per receive.

`tools/mutations-z.json` lists the variants of the renewal in a send before its confirmation and of the zero renewal's
live vectors (Z01 to Z10; README of the wallet, "Renewal rule"): a renewal held to the user's confirmation again, a
flag that makes any method or an unmarked `signFrost` a renewal, a session that never marks one, a renewal in a send
the device does not know or in a receive, and a zero renewal with a direct refund, with refunds on the leaf's old node
transaction, at the leaf's own refund step, or with node transactions at the initial timelock.

`tools/mutations-h.json` lists the variants of the held leaf rule (H01 to H12; README of the wallet, "Held leaf rule"):
a leaf signed away that never leaves the set, every leaf removed with it, a leaf removed by its node id or by its key
id only, the old rule that kept it as given away, the package's leaves removed before the signer signs, right after it
signed, or when wallet-api refused the posted package, never in a send or never for a leaf swap, removed before the swap's signer is
called, and a held leaf whose claim is not compared.

`tools/mutations-t.json` lists the variants of what a transfer binds (T01 to T14; README of the wallet, "Sending" and
"FROST rule"): a fee to a Spark address checked for Lightning instead, a fee of one sat or any fee allowed, the fee
rule only before a leaf swap or only for the package, or named after the maximum; and for the leaves of a transfer, a
node id that is never compared with the id its key is derived from, compared with the id of the new leaf or the key
id with itself, one bound leaf taken as enough, two missing ids taken as the same id, the check only in a leaf swap or
only in the package of a send, and a swap refused for it only after it used up the confirmation.

`tools/mutations-l.json` lists the variants of scan to pay (L01 to L93; README of the wallet, "Scan to pay"): the
first of two hashes or expiry fields taken, the description field read as its hash, another default expiry, an
expiry in the wrong unit; an invoice read for mainnet instead of the session's network, its amount, whole sats and sats
not compared with the offer, any description hash or the hash of the description text taken, the payment hash not
compared, the quote's expiry ignored or the later expiry taken, an expiry that ends now taken, the offer of any lookup
taken, the offer's description shown instead of the metadata's, two `text/plain` entries taken; the send of another
lookup, destination or stored invoice taken; for the direct check (owner decision D1) a host of another environment,
http, another port, user info, a local host outside `loc` or another scheme in `loc`, a dev host on the production
list, the link of the offer instead of the scanned one, the request on another origin than the scanned one, any
invoice of the answer, a failed request taken as passed, no quote, and the check required for every kind or for none;
and in the session the send not checked before the user is asked and before the signature, not checked while it waits
for its swap, no expiry check after the direct check or before the signature, a destination sent with the lookup, a
destination or an amount next to the lookup taken, nothing shown, an OpenCryptoPay link taken without the app's `get`,
the direct check skipped when `get` is given, the session's environment ignored, and the direct check asked before the
user's yes. For the scanned server (owner decision D2, L49 to L64): required for OpenCryptoPay only, every lookup
checked as an OpenCryptoPay link, a callback on another origin, an answer that is no pay request, no amount, any
invoice of the DFX pay request, a server that cannot be asked taken as an empty answer, a local name, http, another
port, a number as the top label, user info, a lookup of a third-party server asked by the device, the Lightning
address read on another path, a Lightning address in a BIP-21 URI not read, and an `lnurlp` URI read as http. For the
reversed flow of D2 (L65 to L93), where the device fetches the invoice itself: the scanned host not checked, metadata
without one `text/plain` entry, a minimum or maximum that is no whole number, zero sats or a minimum rounded down, a
range of one sat refused, an LNURL-pay shown as an address, an amount out of range asked, a callback on another
origin, the amount in sats, the fetched invoice not checked; in the check of a handed invoice a server it does not ask,
another host, another amount, other metadata, the network read from the invoice, an invoice that ran out or without a
payment hash; a prepared send of another invoice or of a lookup; and in the session no expiry at the handing, the
prepared send not compared, no expiry before the signature, a lookup or an amount next to the invoice, the invoice not
shown as a scanned link, and another environment.

`tools/mutations-s.json` lists the variants of the scanned destination (S01 to S38; README of the wallet, "Scanned
destination"): in the signer the scanned text not read, an LNURL or a Lightning address paid as a plain destination,
another destination, another amount than the URI's, a fiat amount for a URI with one, another amount for an invoice
with its own, the Lightning value of a URI not taken; in the binding of wallet-api's answer another Spark address,
invoice, kind, family, invoice amount, amount source, URI amount, pay request, Lightning address, resolver, amount of
a Spark address or LNURL, Bitcoin address, Bitcoin amount or family, an address for a URI without one, Lightning for a
URI whose Lightning value is unreadable, the URI's amount not bound; in the reader a required or doubled parameter, an
amount below a sat or in the wrong unit, an address of another network, an LNURL of a host the device does not ask,
the DFX API read as a third-party server, an unreadable amount ignored, an unreadable address read as Lightning; and
in the LNURL reader a withdraw read as a pay request, any link, a link's Lightning value as any text, another scheme
and an `lnurlp` URI as http. Two more variants run by hand, because they live in core and react: the scanned text not
put into the request (`sparkSendRequestOfDestination`, killed by `wallet-api-spark-sends-receive.test.ts`) and not
passed by `sendDestination` of the store (killed by `spark-wallet.open-sends-receive.test.ts`).

`tools/mutations-u.json` lists the variants of the binding of every send to an input the device holds (U01 to U14;
README of the wallet, "Scanned destination", resume): a send without anything the device holds run as it is, the
row's destination and amount over the device's record, a send without a record run as the row, a send without a record
listed as one to take up, the record of a final, declined or listed final send kept, an unlisted record dropped at once
or an old record of a listed open send dropped, one namespace for every wallet, nothing stored when a send starts, a
followed or sent send not settled, and an amount of wallet-api sent for a code without one (R2).

`tools/mutations-a.json` lists the variants of the fix round A1 to A3 of the security review (A01 to A36; README of the
wallet, "Scanned destination" and "Scan to pay"): no mark before the signature or the mark only after it, a signed
send taken up again (in this page load or after a reload), the mark not stored, a signed send offered in the list or
without its device marker, a signed record dropped after a day, no maximum of a week or another one, records or their
index left at the sign-out, the record of a final or aged send still binding, and the confirmation of a scanned link
showing the host, merchant or fiat of wallet-api's offer, a payee and fiat amount of any server or environment, or a
text the DFX pattern does not match. Expected: `killed 36 / 36`.

`tools/mutations-f.json` lists the variants of an invoice asked for in fiat (F01 to F07; README of the wallet,
"Receiving"): wallet-api's sats taken without the fiat check, the check made against wallet-api's fiat amount instead
of the entered one, the invoice's amount not compared with the converted sats, an amount in fiat taken for the Spark
address or together with one in sats, a malformed one sent to wallet-api, and the mismatch named `amount` instead of
`fiat`. Expected: `killed 7 / 7`.

## Run

From the root of the repository, after `npm ci`:

```bash
node tools/mutate.mjs tools/mutations-b.json
node tools/mutate.mjs tools/mutations-r.json
node tools/mutate.mjs tools/mutations-d.json
node tools/mutate.mjs tools/mutations-p.json
node tools/mutate.mjs tools/mutations-z.json
node tools/mutate.mjs tools/mutations-h.json
node tools/mutate.mjs tools/mutations-t.json
node tools/mutate.mjs tools/mutations-l.json
node tools/mutate.mjs tools/mutations-s.json
node tools/mutate.mjs tools/mutations-u.json
node tools/mutate.mjs tools/mutations-a.json
node tools/mutate.mjs tools/mutations-k.json
node tools/mutate.mjs tools/mutations-c.json
```

`tools/mutations-k.json` (K01 to K06) checks the combination of the register rule of the job `address`
(DFXswiss/packages#372) with this line, where `signMessage` is
also the claim signature rule: the register of the job `address` meets the register check and not the claim rule,
LNURL messages and DFX login texts stay refused on every call that signs caller-chosen bytes, the session hands the
policy the row of the job, a register is signed only for the device's own name, the job `address` signs no FROST job,
and a DFX login text is refused in the claim jobs as well.

Options: `--out <file>` writes the results as JSON, `--tree <dir>` runs in another checkout, and ids after the file run
only those mutations (`node tools/mutate.mjs tools/mutations-b.json B03 B61`). The runner first checks that the
unchanged tests pass, restores every file it changed, and takes about 15 minutes on four cores.

Expected: `killed 68 / 68`, `killed 8 / 8`, `killed 16 / 16`, `killed 10 / 10`, `killed 10 / 10`, `killed 12 / 12`, `killed 14 / 14`, `killed 64 / 64` and `killed 6 / 6`,
exit code 0. A mutation whose text is no longer found exactly once is reported `invalid`
and must be rewritten for the changed code; a `survived` mutation needs a test that fails on it.

`tools/mutations-c.json` (C01 to C19) checks the passkey confirmation of a Spark send (wallet-api feature
`transactionPasskeyConfirmation`, README "Passkey confirmation of a Spark send"): a package signed without the
confirmation at wallet-api, the assertion left out of it, a 403 `TransactionConfirmationRequired` read as any refusal,
a renewed package with the same sats not shown again while the passkey is asked, the fee or the swap left out of the
digest, a challenge of another send or not bound to the shown send taken, a yes without `approve()` taken, the prompt
opened without the check of the user activation, an assertion of another passkey taken, and the feature switched off
read as a failure; the rule that a package that left the device is the only one of its `send()` (C13, C14, C19: a
refusal of the posted signature ends the send with an error, a 403 tells the app to start the payment anew, a 413
closes the send); and the e-mail confirmation
of a Spark send (C15 to C18: a begin of kind `passkey` taken, the password not checked on the device, a challenge
confirmed twice, the `keyParameters` not checked). Expected: `killed 19 / 19`.
