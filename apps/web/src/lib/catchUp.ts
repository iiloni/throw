import { createStore } from './store';
import { getSyncStatus, subscribeToSyncStatus } from './syncStatus';

/** Catching up shorter than this is never mentioned, so a fast connection shows nothing. */
export const SHOW_AFTER_MS = 800;
/** Once mentioned it stays at least this long, so it does not flash. */
export const MIN_SHOWN_MS = 800;
/** Time for the last rows to be drawn, and for a stream that starts after the others to ask. */
export const LINGER_MS = 300;
/**
 * After a lost connection a stream can ask again with a request that the server holds until there is
 * a change. It answers at once when it has one already, so one silent for this long has none.
 */
export const SILENCE_MS = 4000;
/** Without any answer to a stream that is behind for this long, it is no longer mentioned. */
export const GIVE_UP_MS = 60_000;

/** What this follows of a collection's stream (`shapeLog.ts`). */
type Log = {
  onCaughtUp: (listener: () => void) => unknown;
  shown: () => Promise<void>;
};

type Stream = {
  log: Log;
  /**
   * `behind`: the server has not said yet that this is all. `arriving`: it has, and the rows are
   * not on screen yet. `unsure`: it was current until the connection was lost.
   */
  state: 'current' | 'behind' | 'arriving' | 'unsure';
  /** The server has its shape, as far as is known: it has asked, and was not left waiting. */
  asks: boolean;
  /** A request is out that the server may hold until there is a change. */
  held: boolean;
  /** Counts its requests, of which only the last one's answer says how far along it is. */
  requests: number;
  /** Counts the times it began to catch up, so that rows of an earlier one do not end this one. */
  turn: number;
  givenUp: boolean;
  silence?: ReturnType<typeof setTimeout>;
};

const signalOf = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  init?.signal ?? (input instanceof Request ? input.signal : undefined);

/**
 * Knows whether what is on screen can still be older than the server's, from what the streams ask.
 * Electric's client asks without `live` until the server has said that a stream has everything, and
 * again when the page returns from the background. After that it asks with `live`, which the server
 * holds until there is a change: those requests, and the changes they bring, do not count.
 *
 * It cannot tell a held request whose connection died unnoticed from one that waits for a change,
 * until the connection is reported lost or Electric calls the request off after 45 seconds.
 */
export function createCatchUp() {
  const streams = new Map<string, Stream>();
  const shown = createStore(false);
  let { offline } = getSyncStatus();
  let shownAt = 0;
  let showing: ReturnType<typeof setTimeout> | undefined;
  let hiding: ReturnType<typeof setTimeout> | undefined;
  let givingUp: ReturnType<typeof setTimeout> | undefined;

  const awaited = ({ state, givenUp }: Stream) => state !== 'current' && !givenUp;

  function update() {
    // Offline has a state of its own, and in the background Electric pauses every stream.
    const paused = offline || document.hidden;
    if (!paused && [...streams.values()].some(awaited)) {
      clearTimeout(hiding);
      hiding = undefined;
      if (!shown.get())
        showing ??= setTimeout(() => {
          showing = undefined;
          shownAt = performance.now();
          shown.set(true);
        }, SHOW_AFTER_MS);
      givingUp ??= setTimeout(() => {
        for (const stream of streams.values()) if (awaited(stream)) stream.givenUp = true;
        update();
      }, GIVE_UP_MS);
      return;
    }
    clearTimeout(showing);
    clearTimeout(givingUp);
    showing = givingUp = undefined;
    if (!shown.get()) return;
    const hide = () => {
      clearTimeout(hiding);
      hiding = undefined;
      shown.set(false);
    };
    if (paused) hide();
    else
      hiding ??= setTimeout(hide, Math.max(LINGER_MS, shownAt + MIN_SHOWN_MS - performance.now()));
  }

  /** The server answered a stream that is behind, so giving up is timed from here. */
  function progressed(stream: Stream, state: Stream['state']) {
    clearTimeout(givingUp);
    givingUp = undefined;
    stream.givenUp = false;
    stream.state = state;
    update();
  }

  const streamOf = (input: Parameters<typeof fetch>[0]) => {
    const url = input instanceof Request ? input.url : input.toString();
    return streams.get(new URL(url, location.href).pathname.split('/').at(-1) ?? '');
  };

  function awaitSilence(stream: Stream) {
    clearTimeout(stream.silence);
    if (stream.state === 'unsure' && stream.held && !offline)
      stream.silence = setTimeout(() => progressed(stream, 'current'), SILENCE_MS);
  }

  /** The server has said that this is all. Once those rows are on screen, the stream is current. */
  function drawing(stream: Stream) {
    if (stream.state !== 'arriving') return;
    const { turn } = stream;
    void stream.log.shown().then(() => {
      if (stream.turn === turn && stream.state === 'arriving') progressed(stream, 'current');
    });
  }

  /** Returns the number of the request. */
  function asked(stream: Stream, live: boolean) {
    stream.asks = true;
    stream.held = live;
    stream.requests += 1;
    if (!live) {
      stream.turn += 1;
      stream.state = 'behind';
    } else if (stream.state === 'behind') {
      // Electric asks this only once it has everything, so it was a part of an ended stream that
      // came in between and said otherwise.
      progressed(stream, 'arriving');
      drawing(stream);
    }
    awaitSilence(stream);
    update();
    return stream.requests;
  }

  function answered(stream: Stream, { status, headers }: Response) {
    stream.held = false;
    clearTimeout(stream.silence);
    // Tried again. And what reaches a stream that is current is somebody's new change.
    if (status === 429 || status >= 500 || stream.state === 'current') return;
    if (status === 204) progressed(stream, 'current');
    else progressed(stream, headers.has('electric-up-to-date') ? 'arriving' : 'behind');
  }

  function failed(stream: Stream, calledOff: boolean) {
    // The server answers a held request within 20 seconds, so one that Electric calls off was dead.
    // It also calls them off when the page is hidden, and then asks without `live` on the return.
    if (stream.held && calledOff && !document.hidden && stream.state === 'current')
      stream.state = 'unsure';
    stream.held = false;
    clearTimeout(stream.silence);
    update();
  }

  subscribeToSyncStatus(() => {
    if (getSyncStatus().offline === offline) return;
    offline = !offline;
    for (const stream of streams.values()) {
      if (offline) {
        stream.givenUp = false;
        if (stream.asks && stream.state === 'current') stream.state = 'unsure';
      }
      awaitSilence(stream);
    }
    update();
  });
  document.addEventListener('visibilitychange', () => {
    for (const stream of streams.values()) stream.givenUp = false;
    update();
  });

  return {
    /**
     * Follows a stream by the name of its shape. An `expected` one is behind from the start. Any
     * other counts from its first request, as an older server may never have its shape.
     */
    watch(shape: string, log: Log, expected: boolean) {
      const stream: Stream = {
        log,
        state: expected ? 'behind' : 'current',
        asks: expected,
        held: false,
        requests: 0,
        turn: 0,
        givenUp: false,
      };
      streams.set(shape, stream);
      log.onCaughtUp(() => drawing(stream));
      update();
    },

    /**
     * Notes what the followed streams ask and are answered, and changes neither. A collection that
     * starts over (`Stream.takeSnapshot` in `shapeLog.ts`) has a new stream, while Electric can still
     * ask for a part that the old one had asked for ahead of time. Those do not count.
     */
    follow(fetchShape: typeof fetch): typeof fetch {
      return async (input, init) => {
        const stream = streamOf(input);
        if (!stream) return fetchShape(input, init);
        const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
        const live = url.searchParams.get('live') === 'true';
        // One stream asks for one thing at a time, and a new one from the start.
        if (stream.held && !live && url.searchParams.get('offset') !== '-1')
          return fetchShape(input, init);
        const request = asked(stream, live);
        try {
          const response = await fetchShape(input, init);
          if (request === stream.requests) answered(stream, response);
          return response;
        } catch (error) {
          if (request === stream.requests) failed(stream, signalOf(input, init)?.aborted ?? false);
          throw error;
        }
      };
    },

    /**
     * The answer to this request has begun to arrive, and `follow` hears of it once all of it is
     * there. On a slow connection that takes a while, which is not the server's silence.
     */
    downloading(input: Parameters<typeof fetch>[0]) {
      const stream = streamOf(input);
      if (stream?.state !== 'unsure') return;
      stream.held = false;
      clearTimeout(stream.silence);
      progressed(stream, 'unsure');
    },

    /** The server does not have this request's shape, so its stream waits for one that does. */
    leaveOut(input: Parameters<typeof fetch>[0]) {
      const stream = streamOf(input);
      if (!stream) return;
      stream.asks = false;
      stream.state = 'current';
      update();
    },

    /** Whether to say so, once it has taken a moment. */
    isShown: shown.get,
    useShown: shown.use,
  };
}

/** This page's streams. `collections.ts` names them and `shapeFetch.ts` sends their requests. */
export const catchUp = createCatchUp();
