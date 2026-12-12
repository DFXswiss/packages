import { Control } from 'react-hook-form';

/**
 * A value update of a form, as react-hook-form reports it to `watch(callback)`: the field it concerns (none for
 * `reset`) and the event type, which only the events of a field itself carry (its `onChange` and `onBlur`), never
 * `setValue`, `reset` or `resetField`.
 */
export interface FormValueUpdate {
  name?: string;
  type?: string;
}

type Payload = FormValueUpdate & { values?: unknown };

interface Subject {
  subscribe(observer: { next: (payload: Payload) => void }): { unsubscribe(): void };
}

interface ControlInternals {
  _subjects?: { watch?: unknown; values?: unknown; state?: unknown };
  _subscribe?: unknown;
}

type Stop = () => void;

const noop: Stop = () => undefined;

function isSubject(subject: unknown): subject is Subject {
  return typeof (subject as Subject | undefined)?.subscribe === 'function';
}

// Subscribes and returns the unsubscribe; a subject or an unsubscribe that throws costs only this subscription. Only
// object payloads reach next, and an error of next stays inside this subscriber, so the form's own update goes on.
function listen(subject: Subject, next: (payload: Payload) => void): Stop {
  const guarded = (payload: unknown) => {
    if (typeof payload !== 'object' || payload === null) return;
    try {
      next(payload as Payload);
    } catch {
      // an update this subscriber cannot read clears no text; the form value itself is unaffected
    }
  };
  try {
    const subscription = subject.subscribe({ next: guarded });
    return () => {
      try {
        subscription.unsubscribe();
      } catch {
        // a failed unsubscribe leaves only this subscriber with the form; nothing else depends on it
      }
    };
  } catch {
    return noop;
  }
}

// Calls onUpdate for every value update of the form of the control. react-hook-form offers no public subscription on
// a Control (watch(callback) and subscribe belong to useForm and do not reach a field), so this reads the subjects that
// watch(callback) itself uses: 7.40.0 to 7.43.2 have `_subjects.watch` and 7.43.3 to 7.54.x `_subjects.values`, which
// carry only value updates; from 7.55.0 `_subjects.state` carries every update of the form, and a value update is one
// with `values`, which newer versions add only while a subscriber of the values of that field is registered
// (`_subscribe`). A control of any other shape gets no subscription: the field keeps working, and a value set from
// outside that differs from the current one replaces the text the field shows (the component compares the values
// itself); only a set to the value the field has goes unseen.
export function subscribeToValueUpdates(
  control: Control<any>,
  name: string,
  onUpdate: (update: FormValueUpdate) => void,
): Stop {
  const internals = control as unknown as ControlInternals | undefined;
  const subjects = internals?._subjects;

  const valueSubject = [subjects?.values, subjects?.watch].find(isSubject);
  if (valueSubject) return listen(valueSubject, onUpdate);

  const state = subjects?.state;
  if (!isSubject(state)) return noop;

  let stopValues: Stop = noop;
  if (typeof internals?._subscribe === 'function') {
    try {
      const stop = internals._subscribe({ name, exact: true, formState: { values: true }, callback: noop });
      if (typeof stop === 'function') stopValues = stop;
    } catch {
      // without the values subscriber newer versions report fewer value updates; the field keeps working
    }
  }
  const stopState = listen(state, (payload) => 'values' in payload && onUpdate(payload));
  return () => {
    stopState();
    try {
      stopValues();
    } catch {
      // as for the unsubscribe of a subject
    }
  };
}
