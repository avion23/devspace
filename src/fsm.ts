export type TransitionTable<S extends string, E extends string> = {
  readonly [State in S]: Readonly<Partial<Record<E, S>>>;
};

export class InvalidTransitionError<
  S extends string = string,
  E extends string = string,
> extends Error {
  readonly state: S;
  readonly event: E;
  readonly machine?: string;

  constructor(state: S, event: E, machine?: string) {
    const prefix = machine ? `[${machine}] ` : "";
    super(`${prefix}Invalid transition: cannot apply "${event}" from state "${state}"`);
    this.name = "InvalidTransitionError";
    this.state = state;
    this.event = event;
    this.machine = machine;
  }
}

export function canTransition<S extends string, E extends string>(
  table: TransitionTable<S, E>,
  state: S,
  event: E,
): boolean {
  return Object.prototype.hasOwnProperty.call(table[state], event) && table[state][event] !== undefined;
}

export function transition<S extends string, E extends string>(
  table: TransitionTable<S, E>,
  state: S,
  event: E,
  machine?: string,
): S {
  const next = Object.prototype.hasOwnProperty.call(table[state], event) ? table[state][event] : undefined;

  if (next === undefined) {
    throw new InvalidTransitionError(state, event, machine);
  }

  return next;
}

/**
 * Read-only introspection surface of one machine: its state, how many transitions led there,
 * and the event behind the latest one. A snapshot is frozen and never mutated; the owning module
 * replaces it on each transition, so a reader holding one sees a consistent value without a lock.
 */
export interface FsmSnapshot<S extends string, E extends string> {
  readonly state: S;
  /** Monotonic count of transitions applied since `fsmStart`. */
  readonly transitions: number;
  /** Event that caused the latest transition; `undefined` before the first one. */
  readonly lastEvent: E | undefined;
}

/** Snapshot of a machine that has not transitioned yet. */
export function fsmStart<S extends string, E extends string>(state: S): FsmSnapshot<S, E> {
  return Object.freeze({ state, transitions: 0, lastEvent: undefined });
}

/**
 * Pure, deterministic step: reads no clock, RNG or I/O. Returns the next snapshot, or throws
 * `InvalidTransitionError` when the table does not list `event` for the current state (fail closed).
 */
export function fsmStep<S extends string, E extends string>(
  table: TransitionTable<S, E>,
  snapshot: FsmSnapshot<S, E>,
  event: E,
  machine?: string,
): FsmSnapshot<S, E> {
  return Object.freeze({
    state: transition(table, snapshot.state, event, machine),
    transitions: snapshot.transitions + 1,
    lastEvent: event,
  });
}

/**
 * Pure step for events a machine may legitimately receive late (a second cancel, an exit after a
 * failure): an event the table does not list is ignored explicitly by returning the same snapshot.
 */
export function fsmStepOrStay<S extends string, E extends string>(
  table: TransitionTable<S, E>,
  snapshot: FsmSnapshot<S, E>,
  event: E,
): FsmSnapshot<S, E> {
  return canTransition(table, snapshot.state, event) ? fsmStep(table, snapshot, event) : snapshot;
}

/** Replays an event log from `initial`, ignoring unlisted events, and returns every snapshot in order. */
export function fsmReplay<S extends string, E extends string>(
  table: TransitionTable<S, E>,
  initial: S,
  events: readonly E[],
): FsmSnapshot<S, E>[] {
  let current = fsmStart<S, E>(initial);
  const trace = [current];

  for (const event of events) {
    current = fsmStepOrStay(table, current, event);
    trace.push(current);
  }

  return trace;
}
