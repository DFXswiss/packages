import { createRef, useEffect, useState } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { FieldError, FormProvider, useForm, UseFormReturn } from 'react-hook-form';
import StyledSearchDropdown, { DEFAULT_UNMATCHED_MESSAGE } from '../stories/form/StyledSearchDropdown';
import { AssetIconVariant } from '../stories/DfxAssetIcon';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Country {
  symbol: string;
  name: string;
  foreignName: string;
}

const COUNTRIES: Country[] = [
  { symbol: 'CH', name: 'Switzerland', foreignName: 'Schweiz' },
  { symbol: 'DE', name: 'Germany', foreignName: 'Deutschland' },
  { symbol: 'AT', name: 'Austria', foreignName: 'Österreich' },
];

const names = (c: Country) => [c.name, c.foreignName, c.symbol].map((n) => n.toLowerCase());
const labelFunc = (c: Country) => c.name;
const filterFunc = (c: Country, s?: string) => !s || names(c).some((n) => n.includes(s.toLowerCase()));
const matchFunc = (c: Country, s?: string) => !!s && names(c).includes(s.trim().toLowerCase());

type HarnessProps = Partial<Parameters<typeof StyledSearchDropdown<Country>>[0]> & {
  onValue?: (value: Country | undefined) => void;
  defaultValue?: Country;
  externalError?: FieldError;
  onSubmit?: (value: Country | null | undefined) => void;
  onForm?: (form: UseFormReturn<Record<string, unknown>>) => void;
};

function Harness({ onValue, defaultValue, externalError, onSubmit, onForm, ...props }: HarnessProps) {
  // loosely typed form values: under strict types a typed form's control does not match the Control<any> of ControlProps
  const form = useForm<Record<string, unknown>>({ mode: 'onTouched', defaultValues: { country: defaultValue } });
  const {
    control,
    watch,
    handleSubmit,
    formState: { errors },
  } = form;
  onForm?.(form);
  const country = watch('country') as Country | undefined;

  useEffect(() => {
    onValue?.(country);
  }, [country, onValue]);

  return (
    <form onSubmit={handleSubmit((data) => onSubmit?.(data.country as Country | null | undefined))}>
      <StyledSearchDropdown<Country>
        control={control}
        name="country"
        label="Country"
        rules={{ required: { value: true, message: 'Mandatory field' } }}
        error={externalError ?? (errors.country as FieldError | undefined)}
        items={COUNTRIES}
        labelFunc={labelFunc}
        filterFunc={filterFunc}
        matchFunc={matchFunc}
        {...props}
      />
      <button type="button" id="outside">
        outside
      </button>
    </form>
  );
}

let container: HTMLDivElement;
let root: Root;
// where the helpers look for the rendered elements: the container, or a shadow root
let scope: ParentNode;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  scope = container;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(props: HarnessProps = {}) {
  const values: (Country | undefined)[] = [];
  act(() => root.render(<Harness onValue={(v) => values.push(v)} {...props} />));
  return { values, last: () => values[values.length - 1] };
}

const input = () => scope.querySelector('input') as HTMLInputElement;
const errorText = () => scope.querySelector('p.text-dfxRed-100')?.textContent;
const listButtons = () => Array.from(scope.querySelectorAll('div.absolute.bg-white button')) as HTMLButtonElement[];

// sets the value the way a browser does (bypassing React's value tracker) and fires the given native event
function fill(value: string, eventType: 'input' | 'change' = 'input') {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input(), value);
    input().dispatchEvent(new Event(eventType, { bubbles: true }));
  });
}

function focus() {
  act(() => input().focus());
}

function blur() {
  act(() => input().blur());
}

async function flush() {
  // react-hook-form validates asynchronously
  await act(async () => {
    await Promise.resolve();
  });
}

// what a browser does on Enter in a text field of a form: keydown on the input, then the form's implicit submission
async function pressEnterAndSubmit() {
  act(() => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await act(async () => {
    (scope.querySelector('form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('StyledSearchDropdown', () => {
  describe('value set without focus (browser autofill)', () => {
    it('selects the item of a native change event', async () => {
      const { last } = render();
      expect(document.activeElement).not.toBe(input());

      fill('Schweiz', 'change');
      await flush();

      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Switzerland');
      expect(input().getAttribute('aria-invalid')).toBe('false');
      expect(errorText()).toBeUndefined();
    });

    it('selects the item of a native input event, also by its code', async () => {
      const { last } = render();

      fill(' at ');
      await flush();

      expect(last()).toEqual(COUNTRIES[2]);
      expect(input().value).toBe('Austria');
    });

    it('marks text without a match as error and leaves the value empty', async () => {
      const { last } = render({ defaultValue: COUNTRIES[1] });

      fill('Atlantis', 'change');
      await flush();

      expect(last()).toBeNull();
      expect(input().value).toBe('Atlantis');
      expect(input().getAttribute('aria-invalid')).toBe('true');
      expect(input().className).toContain('border-dfxRed-100');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
      const describedBy = input().getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy as string)?.textContent).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });

    it('shows the given message for text without a match', async () => {
      render({ unmatchedMessage: 'Please select a country from the list' });

      fill('Atlantis');
      await flush();

      expect(errorText()).toBe('Please select a country from the list');
    });

    it('treats an ambiguous text as no match', async () => {
      const { last } = render({ matchFunc: () => true });

      fill('anything');
      await flush();

      expect(last()).toBeNull();
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });

    it('clears the value of an emptied field without an error', async () => {
      const { last } = render({ defaultValue: COUNTRIES[0] });

      fill('  ');
      await flush();

      expect(last()).toBeNull();
      expect(input().value).toBe('');
      // the emptied field is touched, so the required rule shows its own message
      expect(errorText()).toBe('Mandatory field');
    });

    it('drops the text when there is no matchFunc', async () => {
      const { last } = render({ matchFunc: undefined, defaultValue: COUNTRIES[1] });

      fill('Schweiz');
      await flush();

      expect(last()).toEqual(COUNTRIES[1]);
      expect(input().value).toBe('Germany');
    });
  });

  describe('typing with focus', () => {
    it('selects a unique match while typing and shows its label after leaving the field', async () => {
      const { last } = render();
      focus();
      expect(listButtons()).toHaveLength(3);

      fill('deutschland');
      expect(last()).toEqual(COUNTRIES[1]);
      expect(input().value).toBe('deutschland');

      blur();
      await flush();
      expect(last()).toEqual(COUNTRIES[1]);
      expect(input().value).toBe('Germany');
      expect(listButtons()).toHaveLength(0);
    });

    it('marks unmatched text as error after leaving the field, also with a selected item', async () => {
      const { last } = render({ defaultValue: COUNTRIES[0] });
      focus();

      // the value follows the text while typing: no unique match, no value (the mark waits for the blur)
      fill('Schwei');
      expect(last()).toBeNull();
      expect(errorText()).not.toBe(DEFAULT_UNMATCHED_MESSAGE);

      blur();
      await flush();
      expect(last()).toBeNull();
      expect(input().value).toBe('Schwei');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);

      // typing removes the mark; leaving the field settles the text
      focus();
      fill('Schweiz');
      expect(errorText()).not.toBe(DEFAULT_UNMATCHED_MESSAGE);
      blur();
      await flush();
      expect(last()).toEqual(COUNTRIES[0]);
      expect(errorText()).toBeUndefined();
    });

    it('keeps the value when the field is left without typing', async () => {
      const { last } = render({ defaultValue: COUNTRIES[2] });
      focus();
      blur();
      await flush();

      expect(last()).toEqual(COUNTRIES[2]);
      expect(input().value).toBe('Austria');
    });

    it('submits no stale value on Enter with unmatched text while the input has the focus', async () => {
      const submitted: (Country | null | undefined)[] = [];
      const { last } = render({ defaultValue: COUNTRIES[0], onSubmit: (v) => submitted.push(v) });
      focus();
      fill('Atlantis');
      expect(last()).toBeNull();

      await pressEnterAndSubmit();

      expect(submitted).toEqual([]);
      expect(document.activeElement).toBe(input());
      expect(input().value).toBe('Atlantis');
      expect(input().getAttribute('aria-invalid')).toBe('true');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });

    it('submits the unique match on Enter and shows its label', async () => {
      const submitted: (Country | null | undefined)[] = [];
      render({ defaultValue: COUNTRIES[0], onSubmit: (v) => submitted.push(v) });
      focus();
      fill('deutschland');

      await pressEnterAndSubmit();

      expect(submitted).toEqual([COUNTRIES[1]]);
      expect(input().value).toBe('Germany');
      expect(listButtons()).toHaveLength(0);
      expect(errorText()).toBeUndefined();
    });

    it('ignores other keys and Enter without matchFunc', async () => {
      const submitted: (Country | null | undefined)[] = [];
      const { last } = render({ matchFunc: undefined, defaultValue: COUNTRIES[0], onSubmit: (v) => submitted.push(v) });
      focus();
      fill('Deu');
      act(() => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      });
      expect(listButtons().map((b) => b.textContent)).toEqual(['Germany']);

      await pressEnterAndSubmit();

      // without matchFunc typing never changes the value; Enter keeps the filter text and the open list
      expect(submitted).toEqual([COUNTRIES[0]]);
      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Deu');
      expect(listButtons().map((b) => b.textContent)).toEqual(['Germany']);
    });

    it('settles unmatched text on a click outside while the input keeps the focus', async () => {
      const { last } = render({ defaultValue: COUNTRIES[0] });
      focus();
      fill('a');

      // e.g. a tap outside on iOS Safari: mousedown outside without a blur of the input
      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      await flush();

      expect(document.activeElement).toBe(input());
      expect(listButtons()).toHaveLength(0);
      expect(last()).toBeNull();
      expect(input().value).toBe('a');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });

    it('drops the filter text without matchFunc on a click outside while the input keeps the focus', async () => {
      const { last } = render({ matchFunc: undefined, defaultValue: COUNTRIES[0] });
      focus();
      // a filter text that does not match the selected Switzerland
      fill('Deu');
      expect(listButtons().map((b) => b.textContent)).toEqual(['Germany']);

      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      await flush();

      // the closed field shows the form value again, not the filter text
      expect(document.activeElement).toBe(input());
      expect(listButtons()).toHaveLength(0);
      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Switzerland');
    });

    it('drops typed text without matchFunc when the field is left', async () => {
      const { last } = render({ matchFunc: undefined });
      focus();
      fill('Schw');
      expect(listButtons().map((b) => b.textContent)).toEqual(['Switzerland']);

      blur();
      await flush();
      expect(last()).toBeUndefined();
      expect(input().value).toBe('');
    });

    it('selects an item of the list while its mousedown keeps the focus in the input', async () => {
      const { last } = render();
      focus();
      fill('Schw');

      const list = container.querySelector('div.absolute.bg-white') as HTMLDivElement;
      const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      act(() => {
        listButtons()[0].dispatchEvent(mouseDown);
      });
      expect(mouseDown.defaultPrevented).toBe(true);
      expect(list.isConnected).toBe(true);

      act(() => listButtons()[0].click());
      await flush();

      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Switzerland');
      expect(listButtons()).toHaveLength(0);
    });

    it('does not settle the text while the focus moves into the list', async () => {
      const { last } = render();
      focus();
      fill('Schw');

      act(() => {
        input().dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: listButtons()[0] }));
      });
      await flush();

      expect(listButtons()).toHaveLength(1);
      expect(input().value).toBe('Schw');
      // the field counts as touched, so only the required rule speaks, not the unmatched text; the value followed
      // the text while typing (no unique match: null)
      expect(errorText()).toBe('Mandatory field');
      expect(last()).toBeNull();
    });

    it('closes the list on a click outside and settles the text', async () => {
      const { last } = render();
      focus();
      fill('Atlantis');
      fill('a');
      expect(listButtons().length).toBeGreaterThan(0);

      const outside = container.querySelector('#outside') as HTMLButtonElement;
      act(() => {
        outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        outside.focus();
      });
      await flush();

      expect(listButtons()).toHaveLength(0);
      expect(last()).toBeNull();
      expect(input().value).toBe('a');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });
  });

  describe('value set from outside', () => {
    async function leaveUnmatched(onForm: (form: UseFormReturn<Record<string, unknown>>) => void) {
      const result = render({ defaultValue: COUNTRIES[0], onForm });
      focus();
      fill('XYZ');
      blur();
      await flush();
      expect(input().value).toBe('XYZ');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
      return result;
    }

    it('replaces unmatched text and its error on setValue', async () => {
      let form: UseFormReturn<Record<string, unknown>> | undefined;
      const { last } = await leaveUnmatched((f) => (form = f));

      await act(async () => {
        form?.setValue('country', COUNTRIES[2], { shouldValidate: true });
      });

      expect(last()).toEqual(COUNTRIES[2]);
      expect(errorText()).toBeUndefined();
      expect(input().value).toBe('Austria');
      expect(input().getAttribute('aria-invalid')).toBe('false');
      expect(errorText()).not.toBe(DEFAULT_UNMATCHED_MESSAGE);
    });

    it('replaces unmatched text and its error on reset', async () => {
      let form: UseFormReturn<Record<string, unknown>> | undefined;
      const { last } = await leaveUnmatched((f) => (form = f));

      await act(async () => {
        form?.reset({ country: COUNTRIES[1] });
      });

      expect(last()).toEqual(COUNTRIES[1]);
      expect(input().value).toBe('Germany');
      expect(input().getAttribute('aria-invalid')).toBe('false');
      expect(errorText()).toBeUndefined();
    });

    // setValue keeps the errors of the form (the required rule of the empty field); reset and resetField clear them
    it.each([
      ['setValue', (form: UseFormReturn<Record<string, unknown>>) => form.setValue('country', null), 'Mandatory field'],
      ['reset', (form: UseFormReturn<Record<string, unknown>>) => form.reset({ country: null }), undefined],
      [
        'resetField',
        (form: UseFormReturn<Record<string, unknown>>) => form.resetField('country', { defaultValue: null }),
        undefined,
      ],
    ])('clears unmatched text and its mark on %s to null, the value it has', async (_, set, formError) => {
      let form: UseFormReturn<Record<string, unknown>> | undefined;
      const { last } = await leaveUnmatched((f) => (form = f));
      expect(last()).toBeNull();

      await act(async () => {
        set(form as UseFormReturn<Record<string, unknown>>);
      });

      expect(last()).toBeNull();
      expect(input().value).toBe('');
      expect(input().className).not.toContain('border-dfxRed-100');
      expect(errorText()).toBe(formError);
      expect(input().getAttribute('aria-invalid')).toBe(String(!!formError));
    });

    it('keeps unmatched text and its error when another field is set', async () => {
      let form: UseFormReturn<Record<string, unknown>> | undefined;
      await leaveUnmatched((f) => (form = f));

      await act(async () => {
        form?.setValue('other', 'x');
      });

      expect(input().value).toBe('XYZ');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });

    it('clears unmatched text of a nested field when its parent is set', async () => {
      let form: UseFormReturn<Record<string, unknown>> | undefined;
      render({ name: 'address.country', onForm: (f) => (form = f) });
      focus();
      fill('XYZ');
      blur();
      await flush();
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);

      await act(async () => {
        form?.setValue('address', { country: null });
      });

      expect(input().value).toBe('');
      expect(errorText()).toBeUndefined();
    });

    it('keeps the typed text while typing: its own changes are no outside set', async () => {
      const { last } = render({ defaultValue: COUNTRIES[0] });
      focus();

      fill('Schwei');
      await flush();
      expect(last()).toBeNull();
      expect(input().value).toBe('Schwei');

      fill('Deutschland');
      await flush();
      expect(last()).toEqual(COUNTRIES[1]);
      expect(input().value).toBe('Deutschland');

      fill('Deutschlan');
      await flush();
      expect(last()).toBeNull();
      expect(input().value).toBe('Deutschlan');
    });

    // A react-hook-form whose internals the component does not know: subscribeToValueUpdates finds no `_subjects` on
    // the control, while the Controller (which reads them itself in older versions) gets the real ones.
    it('keeps the field working with a control whose internals it does not know', async () => {
      let form: UseFormReturn<Record<string, unknown>> | undefined;
      function UnknownShapeHarness() {
        const methods = useForm<Record<string, unknown>>({ defaultValues: { country: COUNTRIES[2] } });
        form = methods;
        const [control] = useState(
          () =>
            new Proxy(methods.control, {
              get: (target, key, receiver) =>
                key === '_subjects' && new Error().stack?.includes('subscribeToValueUpdates')
                  ? undefined
                  : Reflect.get(target, key, receiver),
            }),
        );
        return (
          <StyledSearchDropdown<Country>
            control={control}
            name="country"
            items={COUNTRIES}
            labelFunc={labelFunc}
            filterFunc={filterFunc}
            matchFunc={matchFunc}
          />
        );
      }
      act(() => root.render(<UnknownShapeHarness />));
      expect(input().value).toBe('Austria');

      // typing keeps its text through its own value changes; choosing and the unmatched mark work as with every
      // other control
      focus();
      fill('Schweiz');
      await flush();
      expect(form?.getValues('country')).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Schweiz');
      fill('Schwei');
      await flush();
      expect(form?.getValues('country')).toBeNull();
      expect(input().value).toBe('Schwei');
      fill('Deu');
      await flush();
      expect(input().value).toBe('Deu');
      act(() => listButtons()[0].click());
      await flush();
      expect(form?.getValues('country')).toEqual(COUNTRIES[1]);
      expect(input().value).toBe('Germany');
      focus();
      fill('XYZ');
      blur();
      await flush();
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);

      // without the value updates only a set to the value the field has (null) keeps the text
      await act(async () => {
        form?.setValue('country', null);
      });
      expect(input().value).toBe('XYZ');

      // a set to another value replaces the text and its mark, found by comparing the values
      await act(async () => {
        form?.setValue('country', COUNTRIES[2]);
      });
      expect(form?.getValues('country')).toEqual(COUNTRIES[2]);
      expect(input().value).toBe('Austria');
      expect(input().getAttribute('aria-invalid')).toBe('false');
      expect(errorText()).toBeUndefined();

      focus();
      fill('XYZ');
      blur();
      await flush();
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
      await act(async () => {
        form?.reset({ country: COUNTRIES[1] });
      });
      expect(input().value).toBe('Germany');
      expect(errorText()).toBeUndefined();
    });

    it('uses the control of a FormProvider when no control is passed', async () => {
      let form: UseFormReturn<Record<string, unknown>> | undefined;
      function ProviderHarness() {
        const methods = useForm<Record<string, unknown>>({ defaultValues: { country: COUNTRIES[0] } });
        form = methods;
        return (
          <FormProvider {...methods}>
            <StyledSearchDropdown<Country>
              name="country"
              items={COUNTRIES}
              labelFunc={labelFunc}
              filterFunc={filterFunc}
              matchFunc={matchFunc}
            />
          </FormProvider>
        );
      }
      act(() => root.render(<ProviderHarness />));
      focus();
      fill('XYZ');
      blur();
      await flush();
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);

      await act(async () => {
        form?.setValue('country', null);
      });

      expect(input().value).toBe('');
      expect(errorText()).toBeUndefined();
    });

    it('replaces typed text while the input has the focus', async () => {
      let form: UseFormReturn<Record<string, unknown>> | undefined;
      render({ matchFunc: undefined, onForm: (f) => (form = f) });
      focus();
      fill('Deu');

      await act(async () => {
        form?.setValue('country', COUNTRIES[0]);
      });

      expect(input().value).toBe('Switzerland');
    });
  });

  describe('after an item was chosen', () => {
    // choosing leaves the input (an on-screen keyboard closes); the blur must not settle the replaced text
    it.each([
      ['with matchFunc', matchFunc],
      ['without matchFunc', undefined],
    ])('leaves the input and keeps the chosen item %s', async (_, match) => {
      const { last } = render({ matchFunc: match, defaultValue: COUNTRIES[2] });
      focus();
      fill('Schw');
      act(() => listButtons()[0].click());
      await flush();

      expect(document.activeElement).not.toBe(input());
      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Switzerland');
      expect(input().getAttribute('aria-invalid')).toBe('false');
      expect(errorText()).toBeUndefined();
      expect(listButtons()).toHaveLength(0);
    });

    it('opens the list again on a click into the field and on typing', async () => {
      const { last } = render();
      focus();
      fill('Schw');
      act(() => listButtons()[0].click());
      await flush();
      expect(last()).toEqual(COUNTRIES[0]);

      act(() => input().click());
      expect(document.activeElement).toBe(input());
      expect(listButtons()).toHaveLength(3);

      act(() => listButtons()[1].click());
      await flush();
      expect(last()).toEqual(COUNTRIES[1]);
      expect(listButtons()).toHaveLength(0);

      focus();
      fill('Öster');
      await flush();
      expect(listButtons().map((b) => b.textContent)).toEqual(['Austria']);
    });

    it('opens the list again on a click into the field that kept the focus (after Enter)', async () => {
      render();
      focus();
      fill('deutschland');
      act(() => {
        input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(listButtons()).toHaveLength(0);
      expect(document.activeElement).toBe(input());

      act(() => input().click());
      expect(listButtons()).toHaveLength(3);
    });
  });

  describe('keyboard (Tab) through the list', () => {
    // jsdom has no Tab navigation: focus() moves the focus and fires blur/focusout with relatedTarget, as Tab does
    it('keeps the list open while the focus moves between input and items', async () => {
      const { last } = render();
      focus();
      fill('a');
      const count = listButtons().length;
      expect(count).toBeGreaterThan(1);

      act(() => listButtons()[0].focus());
      act(() => listButtons()[1].focus());
      act(() => input().focus());
      await flush();

      expect(listButtons()).toHaveLength(count);
      expect(input().value).toBe('a');
      // not settled: no unmatched mark, the value followed the text while typing
      expect(errorText()).not.toBe(DEFAULT_UNMATCHED_MESSAGE);
      expect(last()).toBeNull();
    });

    it('settles unmatched text when the focus leaves the list', async () => {
      const { last } = render({ defaultValue: COUNTRIES[1] });
      focus();
      fill('a');
      act(() => listButtons()[0].focus());

      const outside = container.querySelector('#outside') as HTMLButtonElement;
      act(() => outside.focus());
      await flush();

      expect(listButtons()).toHaveLength(0);
      expect(last()).toBeNull();
      expect(input().value).toBe('a');
      expect(input().getAttribute('aria-invalid')).toBe('true');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });

    it('selects a unique match when the focus leaves the list', async () => {
      const { last } = render();
      focus();
      fill('deutschland');
      act(() => listButtons()[0].focus());
      act(() => (document.activeElement as HTMLElement).blur());
      await flush();

      expect(listButtons()).toHaveLength(0);
      expect(last()).toEqual(COUNTRIES[1]);
      expect(input().value).toBe('Germany');
      expect(errorText()).toBeUndefined();
    });

    it('chooses the focused item with Enter (click)', async () => {
      const { last } = render();
      focus();
      fill('a');
      act(() => listButtons()[0].focus());
      act(() => (document.activeElement as HTMLButtonElement).click());
      await flush();

      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Switzerland');
      expect(errorText()).toBeUndefined();
    });

    it('settles the latest text on a click outside while an item has the focus', async () => {
      const { last } = render();
      focus();
      fill('x');
      fill('a');
      act(() => listButtons()[0].focus());

      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      await flush();

      expect(listButtons()).toHaveLength(0);
      expect(last()).toBeNull();
      expect(input().value).toBe('a');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });
  });

  describe('list opened with the arrow', () => {
    it('toggles the list and closes it on a click outside', async () => {
      render();
      const arrow = container.querySelector('div.absolute.right-\\[17px\\]') as HTMLDivElement;

      act(() => arrow.click());
      expect(listButtons()).toHaveLength(3);

      // a mousedown inside the list or on the input keeps it open
      act(() => {
        listButtons()[0].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        input().dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      expect(listButtons()).toHaveLength(3);

      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      expect(listButtons()).toHaveLength(0);

      // a mousedown while closed changes nothing
      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      act(() => arrow.click());
      act(() => arrow.click());
      expect(listButtons()).toHaveLength(0);
    });

    it('listens on the given root element', () => {
      const rootRef = createRef<HTMLElement>();
      const host = document.createElement('section');
      document.body.appendChild(host);
      (rootRef as { current: HTMLElement | null }).current = host;
      render({ rootRef });

      const arrow = container.querySelector('div.absolute.right-\\[17px\\]') as HTMLDivElement;
      act(() => arrow.click());
      act(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      expect(listButtons()).toHaveLength(3);

      act(() => {
        host.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      expect(listButtons()).toHaveLength(0);
      host.remove();
    });
  });

  describe('rendering', () => {
    it('shows the error of the form', () => {
      render({ externalError: { type: 'custom', message: 'Server says no' } });
      expect(errorText()).toBe('Server says no');
      expect(input().getAttribute('aria-invalid')).toBe('true');
      expect(container.querySelector('p.text-dfxRed-100')?.id).toBe(input().getAttribute('aria-describedby'));
    });

    it('links no error text without an error', () => {
      render();
      expect(input().hasAttribute('aria-describedby')).toBe(false);
    });

    it('renders icon, description, price and balance of the selected item and the list', () => {
      render({
        defaultValue: COUNTRIES[0],
        full: true,
        smallLabel: true,
        placeholder: 'Choose',
        autocomplete: 'country-name',
        descriptionFunc: (c) => `desc ${c.symbol}`,
        priceFunc: (c) => `price ${c.symbol}`,
        balanceFunc: (c) => `balance ${c.symbol}`,
        assetIconFunc: () => AssetIconVariant.BTC,
      });

      expect(input().name).toBe('country-name');
      expect(input().placeholder).toBe('Choose');
      expect(container.textContent).toContain('desc CH');
      expect(container.textContent).toContain('price CH');
      expect(container.textContent).toContain('balance CH');
      expect(container.querySelector('label')?.className).toContain('text-sm');

      // clicking the field focuses the input and opens the list with every item
      act(() => (input().parentElement?.parentElement?.parentElement?.parentElement as HTMLDivElement).click());
      expect(document.activeElement).toBe(input());
      expect(listButtons()).toHaveLength(3);
      expect(listButtons()[1].textContent).toContain('desc DE');
      expect(listButtons()[1].textContent).toContain('balance DE');
    });

    it('hides the balance when closed and pads plain list items', () => {
      render({ defaultValue: COUNTRIES[0], balanceFunc: (c) => `balance ${c.symbol}`, hideBalanceWhenClosed: true });
      expect(container.textContent).not.toContain('balance CH');

      focus();
      expect(listButtons()[0].querySelector('span')?.className).toContain('py-[0.25rem]');
    });

    it('is disabled with a single item unless forced', () => {
      render({ items: [COUNTRIES[0]] });
      expect(input().disabled).toBe(true);
      expect(container.querySelector('div.absolute.right-\\[17px\\]')).toBeNull();

      act(() => root.render(<Harness items={[COUNTRIES[0]]} forceEnable />));
      expect(input().disabled).toBe(false);

      act(() => root.render(<Harness disabled />));
      expect(input().disabled).toBe(true);
      expect(input().className).toContain('bg-dfxGray-400/50');

      // a click on the disabled field opens nothing
      act(() => (input().parentElement?.parentElement?.parentElement?.parentElement as HTMLDivElement).click());
      expect(listButtons()).toHaveLength(0);
    });

    it('renders without a label', () => {
      render({ label: undefined });
      expect(container.querySelector('label')).toBeNull();
    });
  });

  // a consumer renders its widget in a closed shadow root: there document.activeElement is the host, not the input
  describe('inside a closed shadow root', () => {
    let host: HTMLDivElement;

    beforeEach(() => {
      act(() => root.unmount());
      host = document.createElement('div');
      container.appendChild(host);
      const shadow = host.attachShadow({ mode: 'closed' });
      const mount = document.createElement('div');
      shadow.appendChild(mount);
      root = createRoot(mount);
      scope = shadow;
    });

    it('filters while typing without matchFunc and keeps the value', async () => {
      const { last } = render({ matchFunc: undefined, defaultValue: COUNTRIES[0] });
      focus();
      expect(document.activeElement).toBe(host);

      fill('Ger');
      await flush();

      expect(input().value).toBe('Ger');
      expect(listButtons().map((b) => b.textContent)).toEqual(['Germany']);
      expect(last()).toEqual(COUNTRIES[0]);
      expect(errorText()).toBeUndefined();
    });

    it('follows the text while typing with matchFunc, without error or touching the field', async () => {
      const { last } = render();
      focus();

      fill('Ger');
      await flush();

      expect(input().value).toBe('Ger');
      expect(listButtons().map((b) => b.textContent)).toEqual(['Germany']);
      expect(last()).toBeNull();
      expect(input().getAttribute('aria-invalid')).toBe('false');
      // a touched field would show the required rule's message for the empty value
      expect(errorText()).toBeUndefined();
    });

    it.each([
      ['with matchFunc', matchFunc],
      ['without matchFunc', undefined],
    ])('leaves the input after a choice and keeps the item %s', async (_, match) => {
      const { last } = render({ matchFunc: match });
      focus();
      fill('Schw');
      act(() => listButtons()[0].click());
      await flush();

      expect(input().getRootNode()).not.toBe(document);
      expect((input().getRootNode() as ShadowRoot).activeElement).toBeNull();
      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Switzerland');
      expect(errorText()).toBeUndefined();
    });

    it('opens the list again on a click into the field and on typing after an item was chosen', async () => {
      const { last } = render();
      focus();
      fill('Schw');
      act(() => listButtons()[0].click());
      await flush();
      expect(last()).toEqual(COUNTRIES[0]);
      expect(listButtons()).toHaveLength(0);

      act(() => input().click());
      expect(listButtons()).toHaveLength(3);
      fill('Öst');
      await flush();
      expect(listButtons().map((b) => b.textContent)).toEqual(['Austria']);
      expect(input().value).toBe('Öst');
    });

    it('selects the item of an autofill without focus', async () => {
      const { last } = render();

      fill('Schweiz', 'change');
      await flush();

      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Switzerland');
    });

    it('settles the text on blur', async () => {
      const { last } = render();
      focus();
      fill('deutschland');
      blur();
      await flush();
      expect(last()).toEqual(COUNTRIES[1]);
      expect(input().value).toBe('Germany');

      focus();
      fill('Atl');
      blur();
      await flush();
      expect(last()).toBeNull();
      expect(input().value).toBe('Atl');
      expect(errorText()).toBe(DEFAULT_UNMATCHED_MESSAGE);
    });

    it('drops the filter text without matchFunc on blur', async () => {
      const { last } = render({ matchFunc: undefined, defaultValue: COUNTRIES[0] });
      focus();
      fill('Ger');
      blur();
      await flush();

      expect(last()).toEqual(COUNTRIES[0]);
      expect(input().value).toBe('Switzerland');
    });
  });
});
