/** Typed application error; the API maps `status`/`code` straight to the HTTP response. */
export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
export const notFound = (what: string) => new AppError('not_found', `${what} not found`, 404);
export const forbidden = (msg = 'You do not have permission to do this') => new AppError('forbidden', msg, 403);
export const unauthorized = (msg = 'Sign in required') => new AppError('unauthorized', msg, 401);
export const badRequest = (msg: string, details?: unknown) => new AppError('bad_request', msg, 400, details);
export const conflict = (msg: string) => new AppError('conflict', msg, 409);

/** Thrown whenever something tries to perform a consequential action without a valid Founder approval. */
export class ApprovalRequiredError extends AppError {
  constructor(message = 'This action requires explicit Founder approval') {
    super('approval_required', message, 403);
    this.name = 'ApprovalRequiredError';
  }
}
/** Thrown when the company Emergency Stop is active. */
export class EmergencyStopError extends AppError {
  constructor() {
    super('emergency_stop', 'Emergency Stop is active: all AI execution is halted for this company', 423);
    this.name = 'EmergencyStopError';
  }
}
