/**
 * One budget for every Stripe request this app instance makes: schedule list pages,
 * schedule re-reads, and customer lookups. List endpoints share the account's rate
 * and concurrency limits with every other Dashboard user and the account's own
 * integration, so a single session must stay well under them.
 *
 * A request counts as in flight until Stripe answers it, even if the search that sent
 * it was canceled: the SDK cannot abort a request, so Stripe is still serving it.
 */
// One session at these caps is about 8–13 list pages/s (~0.6–1s per 100-row page),
// under the ~25/s endpoint limit. Two sessions loading at once can approach it
// briefly; the scanner then backs off and halves its concurrency.
export const MAX_IN_FLIGHT_REQUESTS = 8;
export const MAX_REQUESTS_PER_SECOND = 15;
// Background index rebuilds are housekeeping nobody waits on: searches keep using
// the current index, load newly created schedules, and re-read displayed matches.
export const BACKGROUND_MAX_IN_FLIGHT_REQUESTS = 1;
export const BACKGROUND_MAX_REQUESTS_PER_SECOND = 2;
const WINDOW_MS = 1000;

/** Thrown when a queued request is dropped because its search no longer needs it. */
export class RequestCanceledError extends Error {
  constructor() {
    super('The request was canceled before it was sent.');
    this.name = 'RequestCanceledError';
  }
}

export const isRequestCanceled = (error: unknown): error is RequestCanceledError =>
  error instanceof RequestCanceledError;

type Waiter = { start: () => void; cancel: () => void; isCanceled: () => boolean };

export const createRequestLimiter = ({
  maxInFlight = MAX_IN_FLIGHT_REQUESTS,
  maxPerSecond = MAX_REQUESTS_PER_SECOND,
  now = () => Date.now(),
  setTimer = (callback: () => void, ms: number) => {
    setTimeout(callback, ms);
  },
}: {
  maxInFlight?: number;
  maxPerSecond?: number;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => void;
} = {}) => {
  if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
    throw new Error('The in-flight request limit must be a positive integer.');
  }
  if (!Number.isInteger(maxPerSecond) || maxPerSecond < 1) {
    throw new Error('The request rate limit must be a positive integer.');
  }
  const waiters: Waiter[] = [];
  // Start times of requests sent within the last second, oldest first.
  const recentStarts: number[] = [];
  let inFlight = 0;
  let timerPending = false;
  let peakInFlight = 0;

  const pump = () => {
    while (waiters.length > 0 && inFlight < maxInFlight) {
      const next = waiters[0];
      if (next.isCanceled()) {
        waiters.shift();
        next.cancel();
        continue;
      }
      const time = now();
      while (recentStarts.length > 0 && recentStarts[0] <= time - WINDOW_MS) {
        recentStarts.shift();
      }
      if (recentStarts.length >= maxPerSecond) {
        if (!timerPending) {
          timerPending = true;
          setTimer(
            () => {
              timerPending = false;
              pump();
            },
            Math.max(1, recentStarts[0] + WINDOW_MS - time)
          );
        }
        return;
      }
      waiters.shift();
      recentStarts.push(time);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      next.start();
    }
  };

  /**
   * Runs `request` once a slot is free. If `isCanceled` reports true before the
   * request is sent, it is dropped and the promise rejects with RequestCanceledError.
   */
  const run = <T>(
    request: () => Promise<T>,
    isCanceled: () => boolean = () => false
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      waiters.push({
        // Starts synchronously when a slot is free.
        start: () => {
          let sent: Promise<T>;
          try {
            sent = request();
          } catch (error) {
            sent = Promise.reject(error);
          }
          void sent.then(resolve, reject).finally(() => {
            inFlight -= 1;
            pump();
          });
        },
        cancel: () => reject(new RequestCanceledError()),
        isCanceled,
      });
      pump();
    });

  return {
    run,
    /** For tests and diagnostics. */
    stats: () => ({ inFlight, queued: waiters.length, peakInFlight }),
  };
};

export type RequestLimiter = ReturnType<typeof createRequestLimiter>;

/** The app-wide limiter. All Stripe calls from the search go through it. */
export const stripeRequestLimiter = createRequestLimiter();

/**
 * A slower lane for background rebuilds. Its requests also pass through
 * `stripeRequestLimiter`, so they never add to the session's overall budget.
 */
export const backgroundRequestLimiter = createRequestLimiter({
  maxInFlight: BACKGROUND_MAX_IN_FLIGHT_REQUESTS,
  maxPerSecond: BACKGROUND_MAX_REQUESTS_PER_SECOND,
});
