# React

React logic for DFX.swiss

## Environment variables

Those environment variables can be customized or left undefined. Both of them have a fallback value, which points to the production system of DFX.swiss

- REACT_APP_API_URL: URL to DFX.swiss API
- REACT_APP_REF_URL: URL for users' referral code

## Spark wallet

`useSparkWallet(session, options)` is the state of a Spark and Lightning wallet screen. `session` is the device's
Spark session, any object of the shape `SparkWalletSession` of `@dfx.swiss/core`; `SparkDeviceSession` of
`@dfx.swiss/wallet` is one. The app creates and connects it. This package does not depend on `@dfx.swiss/wallet` and
contains nothing of the Breez SDK (`src/__tests__/spark-wallet-independence.test.ts`).

```tsx
import { useSparkWallet, useWalletApi } from '@dfx.swiss/react';

const wallet = useSparkWallet(session, { sessionToken, blockchain: 'Bitcoin' });

wallet.session; // { status, attempt, stopReason? }
wallet.balance; // { sats, syncedAt, loadedAt, loading, errorCode?, walletStatus, walletErrorCode }
wallet.payments; // { items, hasMore, loadedAt, loading, loadingMore, errorCode? }: the history list
if (wallet.payments.hasMore) void wallet.loadMorePayments(); // the next page, appended

await wallet.receive('bolt11', 1000, 'Coffee'); // wallet.receiving: pending -> ready { paymentRequest } | failed { code }
// In fiat: wallet-api converts it, the device checks amount, price and sats before the invoice is shown
// (receiving.receive.amountSats, .amountFiat, .rate).
await wallet.receive('bolt11', { amount: '10.50', currency: 'chf' }, 'Coffee');

await wallet.checkDestination(scannedText); // wallet.destination: checking -> ready { destination } | failed { code }
if (wallet.destination.status === 'ready' && wallet.destination.destination.family === 'spark') {
  void wallet.send({
    destination: wallet.destination.destination.normalized,
    amountFiat: { amount: '10.50', currency: 'chf' },
  });
}
// wallet.sending: checking -> preparing -> confirming { prepared, passkeyRequired } -> [verifying] -> signing -> following -> done { result } | failed { code }
confirmButton.onclick = () => wallet.confirmSend(); // in the click handler itself; or declineSend(), or renewSend() for a current package
cancelButton.onclick = () => wallet.cancelSend(); // while checking, preparing or confirming, before the first confirmSend(): sending is idle at once
```

- **State:** `session`, `balance` (`syncedAt` is how fresh the sats are at wallet-api, `loadedAt` when this screen read
  them; `walletErrorCode` is wallet-api's `wallet.errorCode`, for example `claim-leaf-limit` or `claim-answer-too-large`
  while an incoming transfer is too large to claim, `sparkStateSizeError`), `payments`, `sends`, `receiving`, `destination`, `sending`. No action throws: a failure is a state with a `code` the
  app translates (a wallet-api code such as `DestinationUnsupported` or `PricesNotSynced`, or a device code such as
  `spark-send-mismatch` with `detail`), plus `userMessage` and `retryable` where wallet-api sends them.
- **History list:** `payments.items` are the payments of `GET wallet/spark/payments`, newest first, each exactly as
  wallet-api answers it (`WalletSparkPayment`): `id`, `direction` (`in` | `out`), `kind` (`lightning` | `spark`),
  `status` (`pending` | `completed` | `failed`), `amountSats`, `feeSats`, `time` (ISO 8601), `invoice`, `address`,
  `description` (each a string or `null`). Every field is always present and nothing is derived here: show them as
  they are. The first page (`paymentsLimit`, default 20, at most 100) is read when the screen starts.
  `loadMorePayments()` reads the next page and appends it while `payments.hasMore` (`payments.loadingMore` while it
  runs); a page that is not full ends the list, and wallet-api pages no further than offset 10000. Every refresh
  reads everything shown so far again: periodically while the session runs, after a send ended (`done` or `failed`)
  and after a receive was paid, so a new payment appears at the top and a `pending` one gets its final status.
  `sending.result.send.paymentId` and `receiving.paymentId` are the `id` of the payment in this list. A read that
  fails keeps the list and names `payments.errorCode`.
- **Send:** while `sending.stage` is `confirming`, show `sending.prepared`: `amountSat`, `feeSat`, `totalSat`, and for an
  amount in fiat `amountFiat` and `rate`. `confirmSend()` lets the device sign exactly these sats. `send` needs no
  `maxTotalSats` (`send({ destination, amountSats })`, or only `destination` for an invoice with its own amount): the
  total is bound by this confirmation, so always show `feeSat` and `totalSat` here; nothing else limits the fee. With
  `maxTotalSats` a total above it fails with `spark-send-mismatch` (`detail` `total`) before `confirming`. The confirmed
  fee is binding: when the package has to be prepared again after `confirmSend()` and costs more, the send ends
  `failed` with `spark-fee-increased` and nothing is signed; start a new payment, which shows the fee that holds now.
  `done` carries
  `result.outcome`: `published`, `failed`, `refused`, `expired`, `unknown` or `pending`. A send that ended without a
  payment names why in `result.send.errorCode`: `leaf-limit` and `answer-too-large` mean it is too large to sign
  (`sparkSendSizeError(result.send)`; the same amount again will not work, a smaller one may). Only `result.mayPayAgain` allows
  a new payment; `unknown` and `pending` must not be paid again, follow them with `followSend(sendId)`.
- **Cancel before the yes:** `cancelSend()` cancels a send while `sending.stage` is `checking`, `preparing` or
  `confirming`, so a screen that starts preparing right after the scan can let the user leave. `sending` is `idle` at
  once and the screen is free for the next payment. The confirm step of the cancelled send is not shown and is never
  answered with a yes, nothing is confirmed or signed, and the session closes the send as `user-declined` as soon as
  wallet-api has prepared it (wallet-api refuses only a prepared send), with its record on the device removed as for a
  declined send (it stays while another send of the same request id goes on with it, and for a send taken up from
  another payment of the same invoice until `sends` is read). The end of the cancelled call never reaches `sending`;
  `sends` is read again then, so the send leaves `sends.open` once it is closed (one that could not be closed stays
  there, decline-only unless it was taken up from another payment). From `confirmSend()` on, and in every other stage,
  `cancelSend()` does nothing: a send that is signed or may be signed is only followed. When a package is renewed after
  the yes and shown again, `sending` is `confirming` once more: `declineSend()` is the way out there.
  `declineSend()` is unchanged: it answers the confirm step `false` and keeps `sending` on the send until the session
  closed it (`failed` with `spark-send-declined`). `resetSend()` still does nothing while a send is on its way.
  - **A new `send` while the cancelled one is still closing** has a state of its own. Only a send of the same payment
    meets the cancelled one, in the session (`@dfx.swiss/wallet`, README "Cancel before the yes"): with the same
    request id (`resumeSend`, `retrySend`) or the same invoice it takes nothing over, but stays `checking` until the
    close of the cancelled send has ended, then posts again and gets the send as wallet-api holds it (with the same
    invoice a send of its own, also when that close ended just before the session read the cancelled send; with the same
    request id it ends `done` with `result.outcome` `refused`, or, when that refusal did not go through, goes on to
    `confirming` with the send still prepared). `cancelSend()` works while it waits. A send to anything else starts at
    once and never waits.
- **Passkey confirmation of a send:** wallet-api's feature `transactionPasskeyConfirmation`, enforced by wallet-api
  and asked by the session (`confirmTransaction` of `SparkDeviceSession` in `@dfx.swiss/wallet`); this package has no
  option and no state of its own for it.
  - **The prompt starts in the click (Safari):** a passkey prompt opens only inside the user's gesture, so between
    the click and the prompt nothing asynchronous may run. Call `confirmSend()` synchronously in the click handler:
    it has started the prompt when it returns. The session fetches the challenge of a send before `confirming` is
    shown (`sending.passkeyRequired` says whether the click opens a prompt).
  - **A send:** while wallet-api asks for the passkey, a send shows the stage `verifying` (the passkey prompt) between
    `confirming` and `signing`, and every renewed package is confirmed again. A prompt that gives no assertion ends
    `failed` with `passkey-declined`; nothing is signed, and `retrySend()` starts the same payment again.
    `transaction-confirmation-restart` means wallet-api asks for the passkey and the send was closed without it (the
    feature was switched on meanwhile): nothing was sent, and `retrySend()` starts the payment again as a new intent,
    which asks the passkey first.
- **Codes of a send that ended `failed`, next to those above:** `spark-send-rate-limited` (wallet-api answered 429:
  the account used its requests of this minute; `retryable` is true, `userMessage` is wallet-api's sentence, and
  `retrySend()` sends the same intent again later); `spark-send-gone` (`followSend(sendId)` for a send wallet-api no
  longer stores: it removes a send 30 days after it became final; nothing is open, a published payment is in
  `payments`); `spark-send-not-open` (`resumeSend(sendId)` for a send that is not in `sends.open`).
  `openSendId` is set only for `spark-send-open` and `SparkInvoiceSendOpen`, the two errors that name a send on its
  way.
- **Paying a checked destination:** `sendDestination(entered?)` pays `destination.destination` with the amount its
  answer fixes (`amountSource`, owner decision of 2026-12-11): `invoice` sends no amount (the invoice fixes it; a
  differing `uriAmountSats` is only shown), `uri` sends the amount of the BIP-21 URI for an invoice without an amount
  or a Spark address (the user sees it in `confirming`), and without an amount in the answer it sends what the user
  entered (`{ amountSats }` or `{ amountFiat }`). `sparkSendRequestOfDestination(destination, entered)` is the same
  rule as a function. A destination the Spark wallet does not pay ends `failed` with `spark-destination-not-payable`.
- **Open sends, no storage in the app:** `sends` is `{ open, recent, loadedAt, loading, errorCode? }`, the list
  wallet-api keeps (`GET wallet/spark/sends`), read when the screen starts, whenever the session starts to run and
  with every refresh. `open` are the sends that are not final, `recent` those that ended in the last 24 hours. After
  a reload the app goes on from this list alone: `resumeSend(sendId)` follows a send the device signed (`signed`,
  `publishing`, `unknown`; it is never signed or paid again) and takes an unsigned one (`requested`, `prepared`) up
  with the request of its row, through `confirming` again; `declineOpenSend(sendId)` closes a prepared one as
  declined. `sparkSendResume(send)` says which of these a row allows (`follow`, `takeUp`, `declineOnly`, `final`).
  `resumeSend` fails with `spark-send-not-open` or, for an unsigned send without a request id,
  `spark-send-not-resumable`.
- **A receive that is paid:** while `receiving` is `ready`, a BOLT11 receive is followed: `receiving.paid` is `false`
  and turns `true` with `paidAt` and `paymentId` once wallet-api has stored the payment; balance, payments and sends
  are read again then. `receiving.invoiceExpiresAt` is when the invoice runs out and `receiving.expired` turns true
  once it did unpaid. Following stops with `resetReceive()`, a new `receive()` and the unmount, and pauses while the
  page is hidden or offline. For a Spark address `paid` is `null` (see `payments`). `followErrorCode` names a read
  that failed for good.
- **Balance in fiat:** `balance.fiat` is wallet-api's `{ chf, eur, usd, priceTime, stale }` passed through (decimal
  strings with two places, `null` for a currency without a current price), or `null`. Nothing is converted here.
- **Same payment, never twice:** `retrySend()` repeats a failed send with the request id of the failed attempt. Keep
  `sending.clientRequestId` and `sending.sendId` if the payment must survive a reload: `send({ ...request,
clientRequestId })` takes the same send up again, `followSend(sendId)` follows a signed one.
- **Stop reasons:** `session.stopReason` is `disabled`, `locked`, `identity-mismatch`, `address-missing`,
  `family-disabled`, `unauthorized`, or one of the identity proof: `account-missing` (the session was given no
  `accountId`), `identity-challenge-invalid`, `identity-proof-required`, `identity-proof-invalid`, `identity-in-use`
  (another account holds a live session on this Spark identity).
- **Unmount:** the hook stops following the session and refreshing, declines a send that still waits for the user, and
  cancels a send the user has not said yes to (as `cancelSend()`: the session closes it once it is prepared). A send
  after the yes is left to the session, which follows it. It never disconnects the session.
- **Shared state:** `SparkWalletContextProvider` (props: `session` and the options) calls the hook once;
  `useSparkWalletContext()` reads it below. `SparkWalletStore` is the same state without React.
- **wallet-api calls:** `useWalletApi(sessionToken)` has `checkDestination(request)` (`POST wallet/destination`, switch
  `destinationCheck` of `getConfig().features`) and `renewSparkSend(id)`. The payments of an OpenCryptoPay link (switch
  `openCryptoPay`) are `createOpenCryptoPayPayment`, `getOpenCryptoPayPayment`, `renewOpenCryptoPayPayment`,
  `selectOpenCryptoPayMethod`, `prepareOpenCryptoPayPayment`, `submitOpenCryptoPayPayment`,
  `prepareOpenCryptoPayRecovery` and `submitOpenCryptoPayRecovery`. After a reload `unfinishedOpenCryptoPayIds(account)`
  names the payments still being sent, oldest first, for `getOpenCryptoPayPayment`.
- **EVM networks:** while `families.evm` and the network are on in `getConfig()`, `useWalletApi(sessionToken)` reads
  them with `getEvmAccount(network)`, `getEvmTransactions(network, query)` and `getEvmFees(network)`. A payment is
  `prepareEvmSend`, then `getEvmPayment` until it is no longer `estimating`, the device's check and signature
  (`@dfx.swiss/wallet`), then `submitEvmSend`. `cancelEvmSend` releases a prepared payment; `prepareEvmSpeedUp` and
  `prepareEvmCancel` make a new version of a sent one.
