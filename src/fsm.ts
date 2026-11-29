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
