/** A user-facing error from a service (shown as a flash message, HTTP 400/409). */
export class ServiceError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}
