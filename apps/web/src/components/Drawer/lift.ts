/** What a drawer does with a pull on its header; a lift drives the same from elsewhere. */
export type DrawerPullHandlers = {
  /** Whether a pull may raise the drawer from where it rests now. */
  ready: () => boolean;
  /** The finger moved by `dy` since the last move. */
  move: (dy: number) => void;
  /** Let go, `offset` from where the pull began, at `velocity` (px/s, down positive). */
  end: (offset: number, velocity: number) => void;
  cancel: () => void;
};

/**
 * A pull on the drawer from outside it, as a swipe up from the board raises the backlog
 * (`Board/backlogPull.ts`). The screen makes one and hands it to its drawer slot; the drawer
 * connects its own header pull to it, so the lifted drawer follows the finger and settles at a
 * detent exactly as one pulled by its dock does. Until a drawer connects, it does nothing.
 */
export function createDrawerLift() {
  let handlers: DrawerPullHandlers | null = null;
  return {
    connect(next: DrawerPullHandlers) {
      handlers = next;
      return () => {
        if (handlers === next) handlers = null;
      };
    },
    ready: () => handlers?.ready() ?? false,
    move: (dy: number) => handlers?.move(dy),
    end: (offset: number, velocity: number) => handlers?.end(offset, velocity),
    cancel: () => handlers?.cancel(),
  };
}

export type DrawerLift = ReturnType<typeof createDrawerLift>;
