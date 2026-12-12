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

interface Subject {
  subscribe(observer: { next: (payload: FormValueUpdate & { values?: unknown }) => void }): { unsubscribe(): void };
}

interface ControlInternals {
  _subjects: { watch?: Subject; values?: Subject; state?: Subject };
  _subscribe?: (props: {
    name: string;
    exact: boolean;
    formState: { values: boolean };
    callback: () => void;
  }) => () => void;
}

// Calls onUpdate for every value update of the form of the control. react-hook-form offers no public subscription on
// a Control (watch(callback) and subscribe belong to useForm and do not reach a field), so this reads the subjects that
// watch(callback) itself uses: 7.40 to 7.44 have `_subjects.watch` and 7.45 to 7.54 `_subjects.values`, which carry
// only value updates; from 7.55 `_subjects.state` carries every update of the form, and a value update is one with
// `values`, which newer versions add only while a subscriber of the values of that field is registered.
export function subscribeToValueUpdates(
  control: Control<any>,
  name: string,
  onUpdate: (update: FormValueUpdate) => void,
): () => void {
  const internals = control as unknown as ControlInternals;
  const valueSubject = internals._subjects.values ?? internals._subjects.watch;
  if (valueSubject) {
    const subscription = valueSubject.subscribe({ next: onUpdate });
    return () => subscription.unsubscribe();
  }

  const stopValues = internals._subscribe?.({
    name,
    exact: true,
    formState: { values: true },
    callback: () => undefined,
  });
  const subscription = (internals._subjects.state as Subject).subscribe({
    next: (payload) => 'values' in payload && onUpdate(payload),
  });
  return () => {
    subscription.unsubscribe();
    stopValues?.();
  };
}
