import { onTableAnswer } from './compatibility';

/**
 * How long a request may go unanswered if the server was away since it left, and otherwise. The check
 * before it can take ten seconds of that. The second is well past the minute after which most proxies
 * answer for a slow server themselves, so one that is only slow is not asked again.
 */
const AFTER_AWAY_MS = 40_000;
const OTHERWISE_MS = 120_000;
/** On top of that, the time to send it: 8 KB a second, as on a phone with hardly any signal. */
const BYTES_PER_MS = 8;
/** How long an answer that is on its way too has to arrive once the server answers something else. */
const LAST_CALL_MS = 5000;
/**
 * How many times the limit doubles. The shortest is then over five minutes, after which the server
 * itself ends a request that is still arriving. More would only have the others wait.
 */
const MAX_DOUBLINGS = 3;

/** The request got no answer. It may have reached the server, and may still do so. */
export class UnansweredError extends Error {}

/** Starts the clock of a request with a body of this many bytes, and gives what calls it off. */
export type SignalFor = (size: number) => AbortSignal;

/** How often the request that was given up last has been. */
let last = { id: '', times: 0 };

/**
 * Sends the request `id`, the same for each try of it, and gives it up if the server leaves it unanswered while it
 * answers others: it would hold up every change behind it. Only one that asks for its signal can be
 * given up. While nothing else is answered it is left alone, since another try would get no further.
 * It then has twice as long, up to eight times, so that one that is slow gets through. Null when there
 * is nothing to send.
 */
export function unlessUnanswered<T>(
  id: string,
  wasAway: () => boolean,
  giveUp: (abort: () => void) => void,
  send: (signalFor: SignalFor) => Promise<T> | null,
): Promise<T> | null {
  const controller = new AbortController();
  let stop = () => {};
  const signalFor: SignalFor = (size) => {
    const leftAt = performance.now();
    const times = last.id === id ? last.times : 0;
    let lastCall: ReturnType<typeof setTimeout> | undefined;
    const stopListening = onTableAnswer(() => {
      const limit = (wasAway() ? AFTER_AWAY_MS : OTHERWISE_MS) + size / BYTES_PER_MS;
      if (
        lastCall !== undefined ||
        performance.now() - leftAt < limit * 2 ** Math.min(times, MAX_DOUBLINGS)
      )
        return;
      lastCall = setTimeout(() => {
        // Asked again after the next answer if it is not to be given up now.
        lastCall = undefined;
        giveUp(() => {
          last = { id, times: times + 1 };
          controller.abort();
        });
      }, LAST_CALL_MS);
    });
    stop = () => {
      stopListening();
      clearTimeout(lastCall);
    };
    return controller.signal;
  };
  const sending = send(signalFor);
  if (!sending) return null;
  return sending
    .catch((error: unknown) => {
      throw controller.signal.aborted ? new UnansweredError() : error;
    })
    .finally(() => stop());
}
