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

const asControl = (internals: unknown) => internals as Control<any>;

function throwing(): never {
  throw new Error('internal change');
}

// The component tests run on the react-hook-form of the lock file; these check the shapes of the other versions.
describe('subscribeToValueUpdates', () => {
  it.each([
    ['7.40.0 to 7.43.2 (_subjects.watch)', 'watch'],
    ['7.43.3 to 7.54.x (_subjects.values)', 'values'],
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

  it('passes on only the value updates from 7.55.0 (_subjects.state with values)', () => {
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

  it.each([
    ['values', 'values', {}],
    ['state', 'state', { values: {} }],
  ])('passes on no payload of %s that is no object, and keeps an error of onUpdate inside', (_, key, extra) => {
    const s = subject();
    const onUpdate = jest.fn((u: FormValueUpdate) => {
      if (u.name === 'bad') throw new Error('cannot read');
    });
    subscribeToValueUpdates(asControl({ _subjects: { [key]: s } }), 'country', onUpdate);

    for (const payload of [null, undefined, 'x', 1]) {
      expect(() => s.next(payload as unknown as Payload)).not.toThrow();
    }
    expect(onUpdate).not.toHaveBeenCalled();

    expect(() => s.next({ name: 'bad', ...extra })).not.toThrow();
    s.next({ name: 'country', ...extra });
    expect(onUpdate).toHaveBeenCalledTimes(2);
  });

  describe('a control of an unknown shape gets no subscription and throws nothing', () => {
    it.each([
      ['no control', undefined],
      ['no _subjects', {}],
      ['empty _subjects', { _subjects: {} }],
      ['subjects without subscribe', { _subjects: { values: {}, watch: { subscribe: 'x' }, state: null } }],
    ])('%s', (_, internals) => {
      const onUpdate = jest.fn();
      let stop: () => void = () => undefined;
      expect(() => (stop = subscribeToValueUpdates(asControl(internals), 'country', onUpdate))).not.toThrow();
      expect(stop).not.toThrow();
      expect(onUpdate).not.toHaveBeenCalled();
    });

    it('uses the watch subject when the values subject has no subscribe', () => {
      const watch = subject();
      const onUpdate = jest.fn();
      subscribeToValueUpdates(asControl({ _subjects: { values: {}, watch } }), 'country', onUpdate);

      watch.next({ name: 'country' });
      expect(onUpdate).toHaveBeenCalledWith({ name: 'country' });
    });

    it.each([
      ['values', 'values'],
      ['state', 'state'],
    ])('a subscribe of %s that throws', (_, key) => {
      const stop = subscribeToValueUpdates(
        asControl({ _subjects: { [key]: { subscribe: throwing } } }),
        'c',
        jest.fn(),
      );
      expect(stop).not.toThrow();
    });

    it.each([
      ['values', 'values'],
      ['state', 'state'],
    ])('an unsubscribe of %s that throws', (_, key) => {
      const subscribe = () => ({ unsubscribe: throwing });
      const stop = subscribeToValueUpdates(asControl({ _subjects: { [key]: { subscribe } } }), 'c', jest.fn());
      expect(stop).not.toThrow();
    });

    it.each([
      ['is no function', 'x'],
      ['throws', throwing],
      ['returns no function', () => 'x'],
      ['returns a stop that throws', () => throwing],
    ])('a _subscribe that %s', (_, _subscribe) => {
      const state = subject();
      const onUpdate = jest.fn();
      const stop = subscribeToValueUpdates(asControl({ _subjects: { state }, _subscribe }), 'country', onUpdate);

      state.next({ name: 'country', values: {} });
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(stop).not.toThrow();
      expect(state.observers.size).toBe(0);
    });
  });
});
