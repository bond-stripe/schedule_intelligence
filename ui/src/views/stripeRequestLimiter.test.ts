import {
  createRequestLimiter,
  MAX_IN_FLIGHT_REQUESTS,
  MAX_REQUESTS_PER_SECOND,
  RequestCanceledError,
} from './stripeRequestLimiter';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const deferredRequests = () => {
  const open: Array<() => void> = [];
  const request = () => new Promise<string>((resolve) => open.push(() => resolve('ok')));
  return { open, request };
};

describe('stripe request limiter', () => {
  it('keeps the session budget well under the 25/s account limit', () => {
    expect(MAX_IN_FLIGHT_REQUESTS).toBeLessThanOrEqual(8);
    expect(MAX_REQUESTS_PER_SECOND).toBeLessThanOrEqual(15);
  });

  it('never has more requests in flight than its cap', async () => {
    const limiter = createRequestLimiter({ maxInFlight: 3, maxPerSecond: 100 });
    const { open, request } = deferredRequests();
    const runs = Array.from({ length: 10 }, () => limiter.run(request));
    await flush();
    expect(limiter.stats()).toMatchObject({ inFlight: 3, queued: 7 });
    while (open.length > 0) {
      open.shift()?.();
      await flush();
      expect(limiter.stats().inFlight).toBeLessThanOrEqual(3);
    }
    await expect(Promise.all(runs)).resolves.toHaveLength(10);
    expect(limiter.stats()).toEqual({ inFlight: 0, queued: 0, peakInFlight: 3 });
  });

  it('starts no more than its rate per second, then waits for the window', async () => {
    let time = 0;
    const timers: Array<{ at: number; callback: () => void }> = [];
    const limiter = createRequestLimiter({
      maxInFlight: 100,
      maxPerSecond: 4,
      now: () => time,
      setTimer: (callback, ms) => timers.push({ at: time + ms, callback }),
    });
    const request = jest.fn(async () => 'ok');
    const runs = Array.from({ length: 10 }, () => limiter.run(request));
    await flush();
    expect(request).toHaveBeenCalledTimes(4);

    time = 999;
    await flush();
    expect(request).toHaveBeenCalledTimes(4);

    for (const expected of [8, 10]) {
      const timer = timers.shift();
      if (!timer) throw new Error('Expected a pacing timer.');
      time = timer.at;
      timer.callback();
      await flush();
      expect(request).toHaveBeenCalledTimes(expected);
    }
    await Promise.all(runs);
  });

  it('drops queued requests whose search was canceled without sending them', async () => {
    const limiter = createRequestLimiter({ maxInFlight: 1, maxPerSecond: 100 });
    const { open, request } = deferredRequests();
    let canceled = false;
    const first = limiter.run(request);
    const sent = jest.fn(request);
    const queued = limiter.run(sent, () => canceled);
    canceled = true;
    await flush();
    open.shift()?.();
    await expect(first).resolves.toBe('ok');
    await expect(queued).rejects.toBeInstanceOf(RequestCanceledError);
    expect(sent).not.toHaveBeenCalled();
    expect(limiter.stats()).toMatchObject({ inFlight: 0, queued: 0 });
  });

  it('frees the slot when a request fails', async () => {
    const limiter = createRequestLimiter({ maxInFlight: 1, maxPerSecond: 100 });
    await expect(limiter.run(() => Promise.reject(new Error('boom')))).rejects.toThrow(
      'boom'
    );
    await expect(limiter.run(async () => 'next')).resolves.toBe('next');
  });

  it('rejects invalid limits', () => {
    expect(() => createRequestLimiter({ maxInFlight: 0 })).toThrow();
    expect(() => createRequestLimiter({ maxPerSecond: 1.5 })).toThrow();
  });
});
