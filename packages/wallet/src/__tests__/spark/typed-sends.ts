import { SparkDeviceSession } from '../../index';

/**
 * For the tests of other rules than the binding to the scanned text (README "Scanned destination"): a send that names
 * a destination and no input the device holds is sent as if the user typed that destination, so its scanned text is
 * the destination itself. The binding and the resume of a send are tested without this (spark-send-binding tests).
 * Patches the class of this test file's module registry only.
 */
export function typedSends(): void {
  const send = SparkDeviceSession.prototype.send;
  SparkDeviceSession.prototype.send = function (this: SparkDeviceSession, request, confirm, options) {
    const typed =
      request.destination !== undefined &&
      request.scanned === undefined &&
      request.lookupId === undefined &&
      request.lnurlInvoice === undefined
        ? { ...request, scanned: request.destination }
        : request;
    return send.call(this, typed, confirm, options);
  };
}
