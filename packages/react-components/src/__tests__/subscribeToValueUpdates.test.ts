import { Control } from 'react-hook-form';
import { FormValueUpdate, subscribeToValueUpdates } from '../stories/form/subscribeToValueUpdates';

type Payload = FormValueUpdate & { values?: unknown };

// a subject as react-hook-form creates it: subscribe returns an object with unsubscribe
function subject() {
  const observers = new Set<{ next: (payload: Payload) => void }>();
  return {
    observers,
    subscribe: (observer: { next: (payload: Payload) => void }) => {
      observers.add(observer);
      return { unsubscribe: () => observers.delete(observer) };
    },
    next: (payload: Payload) => observers.forEach((o) => o.next(payload)),
  };
}

const asControl = (internals: object) => internals as unknown as Control<any>;

// The component tests run on the react-hook-form of the lock file; these check the shapes of the other versions.
describe('subscribeToValueUpdates', () => {
  it.each([
    ['7.40 to 7.44 (_subjects.watch)', 'watch'],
    ['7.45 to 7.54 (_subjects.values)', 'values'],
  ])('passes every update of %s on', (_, key) => {
    const values = subject();
    const updates: FormValueUpdate[] = [];
    const stop = subscribeToValueUpdates(asControl({ _subjects: { [key]: values } }), 'country', (u) =>
      updates.push(u),
    );

    values.next({ name: 'country', type: 'change' });
    values.next({ name: 'country' });
    values.next({});
    expect(updates).toEqual([{ name: 'country', type: 'change' }, { name: 'country' }, {}]);

    stop();
    expect(values.observers.size).toBe(0);
  });

  it('passes on only the value updates of 7.55 and later (_subjects.state with values)', () => {
    const state = subject();
    const stopValues = jest.fn();
    const _subscribe = jest.fn(() => stopValues);
    const updates: FormValueUpdate[] = [];
    const stop = subscribeToValueUpdates(asControl({ _subjects: { state }, _subscribe }), 'country', (u) =>
      updates.push(u),
    );

    // registers a subscriber of the field's values, so that the form adds them to its value updates
    expect(_subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'country', exact: true, formState: { values: true } }),
    );
    const [[{ callback }]] = _subscribe.mock.calls as unknown as [[{ callback: () => void }]];
    expect(callback()).toBeUndefined();

    state.next({ name: 'country' });
    state.next({ name: 'country', values: {} });
    state.next({ values: {} });
    expect(updates).toEqual([{ name: 'country', values: {} }, { values: {} }]);

    stop();
    expect(state.observers.size).toBe(0);
    expect(stopValues).toHaveBeenCalled();
  });

  it('works without _subscribe on a state subject', () => {
    const state = subject();
    const updates: FormValueUpdate[] = [];
    const stop = subscribeToValueUpdates(asControl({ _subjects: { state } }), 'country', (u) => updates.push(u));

    state.next({ name: 'country', values: {} });
    expect(updates).toHaveLength(1);
    expect(stop).not.toThrow();
  });
});
