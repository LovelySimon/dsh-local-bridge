/** An error with a stable machine-readable code and a matching HTTP status. */
export class BridgeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
  }
}
