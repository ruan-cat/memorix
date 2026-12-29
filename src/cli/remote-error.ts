/** Stable remote CLI failures. Only locally classified errors go into JSON. */
export class RemoteCliError extends Error {
  constructor(readonly code: 'unsupported' | 'forbidden' | 'unavailable' | 'invalid_response', message: string) {
    super(message);
  }
}
