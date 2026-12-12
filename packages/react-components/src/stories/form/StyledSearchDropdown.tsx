import { FocusEvent, RefObject, useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import StyledVerticalStack from '../layout-helpers/StyledVerticalStack';
import { ControlProps } from './Form';
import DfxIcon, { IconSize, IconVariant } from '../DfxIcon';
import { Utils } from '../../utils';
import DfxAssetIcon, { AssetIconVariant } from '../DfxAssetIcon';

export const DEFAULT_UNMATCHED_MESSAGE = 'Please select an entry from the list';

// ids that link the error text to the input; not useId, because Storybook renders with React 17
let nextErrorId = 0;

// Reports each new form value after the render. The value is only known inside the Controller's render function,
// where no hook may run, and the control may come from a Form without a FormProvider, so useWatch cannot read it.
function ValueWatch<V>({ value, onValue }: { value: V; onValue: (value: V) => void }) {
  useEffect(() => {
    onValue(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return null;
}

interface StyledSearchDropdownProps<T> extends ControlProps {
  placeholder?: string;
  full?: boolean;
  smallLabel?: boolean;
  items: T[];
  labelFunc: (item: T) => string;
  balanceFunc?: (item: T) => string;
  descriptionFunc?: (item: T) => string;
  filterFunc: (item: T, search?: string) => boolean;
  matchFunc?: (item: T, search?: string) => boolean;
  priceFunc?: (item: T) => string;
  assetIconFunc?: (item: T) => AssetIconVariant;
  rootRef?: RefObject<HTMLElement | null>;
  forceEnable?: boolean;
  hideBalanceWhenClosed?: boolean;
  autocomplete?: string;
  /** Shown when the field keeps text that matches no item (only with `matchFunc`). */
  unmatchedMessage?: string;
}

function StyledSearchDropdown<T>({
  control,
  name,
  label,
  rules,
  disabled = false,
  error,
  placeholder,
  full = false,
  smallLabel = false,
  items,
  labelFunc,
  balanceFunc,
  descriptionFunc,
  filterFunc,
  matchFunc,
  priceFunc,
  assetIconFunc,
  rootRef,
  forceEnable,
  hideBalanceWhenClosed,
  autocomplete,
  unmatchedMessage = DEFAULT_UNMATCHED_MESSAGE,
  ...props
}: StyledSearchDropdownProps<T>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  // settles the text of the latest render; the mousedown listener outlives renders that change the text
  const settleLatest = useRef<(() => void) | undefined>(undefined);
  // the last value this component passed to the form; any other value was set from outside (setValue, reset)
  const emitted = useRef<T | null | undefined>(undefined);
  // set while an item click blurs the input, so that blur does not settle the text the item replaces
  const choosing = useRef(false);

  const [errorId] = useState(() => `dfx-search-dropdown-error-${++nextErrorId}`);
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState<string | undefined>();
  // text that matched no item when the field was left (or autofilled); the form value is then empty
  const [unmatched, setUnmatched] = useState(false);

  const visibleItems = items.filter((i) => filterFunc(i, search));

  const textColor = 'text-dfxBlue-800';
  const hasError = !!error || unmatched;
  const textOrErrorColor = hasError ? 'text-dfxRed-100' : textColor;

  let inputClasses = `text-base font-normal pl-4 pr-[2.5rem] py-2 w-full placeholder:text-dfxGray-600 border ${
    unmatched ? 'border-dfxRed-100' : 'border-dfxGray-500'
  } outline-2 outline-dfxBlue-400 ${textOrErrorColor}`;
  isOpen && visibleItems.length ? (inputClasses += ' rounded-x rounded-t') : (inputClasses += ' rounded');

  const isDisabled = disabled || (items.length <= 1 && !forceEnable);

  !isDisabled && (inputClasses += ' cursor-pointer');

  useEffect(() => {
    const element = rootRef?.current ?? document;
    element.addEventListener('mousedown', closeDropdown);
    return () => element.removeEventListener('mousedown', closeDropdown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootRef, isOpen]);

  function closeDropdown(e: Event) {
    if (
      isOpen &&
      Utils.isNode(e.target) &&
      !dropdownRef.current?.contains(e.target) &&
      !inputRef.current?.contains(e.target)
    ) {
      setIsOpen(false);
      // a closed list never keeps unsettled text, also while the input keeps the focus (a tap outside on iOS may close
      // the list without a blur): with matchFunc the text is settled, without it the filter text is dropped
      settleLatest.current?.();
    }
  }

  // Inside a shadow root, document.activeElement is the shadow host, never the input: ask the input's own root.
  function inputHasFocus(): boolean {
    const input = inputRef.current;
    return !!input && (input.getRootNode() as Document | ShadowRoot).activeElement === input;
  }

  function isInList(node: EventTarget | null): boolean {
    return Utils.isNode(node) && !!dropdownRef.current?.contains(node);
  }

  function findMatch(text: string): T | undefined {
    const matches = items.filter((i) => matchFunc?.(i, text));
    return matches.length === 1 ? matches[0] : undefined;
  }

  // Decides what the typed (or autofilled) text means once the user is no longer typing in the field:
  // a unique match selects the item, text without a unique match empties the value and stays marked as error.
  // The empty value is null, not undefined: react-hook-form shows the default value again for undefined.
  function settle(text: string | undefined, onChange: (value: T | null) => void) {
    if (text === undefined) return;

    if (!matchFunc) {
      setSearch(undefined);
      return;
    }

    if (!text.trim()) {
      onChange(null);
      setUnmatched(false);
      setSearch(undefined);
      return;
    }

    const match = findMatch(text);
    if (match !== undefined) {
      onChange(match);
      setUnmatched(false);
      setSearch(undefined);
    } else {
      onChange(null);
      setUnmatched(true);
      setSearch(text);
    }
  }

  // a value set from outside replaces whatever the field still shows (typed or unmatched text)
  // compared by label: the form may hand back a copy of the item this component passed to it
  function onFormValue(value: T | null | undefined) {
    const own = emitted.current;
    if (value === own || (value != null && own != null && labelFunc(value) === labelFunc(own))) return;
    emitted.current = value;
    setSearch(undefined);
    setUnmatched(false);
  }

  return (
    <Controller
      control={control}
      render={({ field: { onChange: setFormValue, onBlur, value } }) => {
        const onChange = (newValue: T | null) => {
          emitted.current = newValue;
          setFormValue(newValue);
        };
        const isFocused = inputHasFocus() && isOpen;
        const largeInput = isFocused || !value;

        const backgroundColor = isDisabled || (isOpen && !isFocused) ? ' bg-dfxGray-400/50' : ' bg-white';
        inputClasses += backgroundColor;

        const shownError = unmatched ? unmatchedMessage : error?.message;
        settleLatest.current = () => settle(search, onChange);

        return (
          <div className={`relative ${full ? 'w-full' : ''}`}>
            <ValueWatch value={value} onValue={onFormValue} />
            <StyledVerticalStack gap={1} full={full}>
              {label && (
                <label
                  className={
                    `text-start ${smallLabel ? 'text-sm' : 'text-base'} font-semibold pl-3 pl- ` + [textColor].join(' ')
                  }
                >
                  {label}
                </label>
              )}
              <div className={`relative h-[58px] ${isDisabled ? '' : 'cursor-pointer'}`}>
                {!isDisabled && (
                  <div
                    className="absolute right-[17px] flex justify-center items-center h-full"
                    onClick={() => setIsOpen((o) => !o)}
                  >
                    <DfxIcon icon={isOpen ? IconVariant.EXPAND_LESS : IconVariant.EXPAND_MORE} size={IconSize.LG} />
                  </div>
                )}

                <div
                  className={`flex flex-row gap-2 items-center w-full h-full ${largeInput ? '' : inputClasses}`}
                  onClick={() => {
                    if (isDisabled) return;
                    inputRef.current?.focus();
                    // the input may have kept the focus (e.g. after choosing an item), so onFocus does not fire
                    setIsOpen(true);
                  }}
                >
                  {!largeInput && assetIconFunc && (
                    <div>
                      <DfxAssetIcon asset={assetIconFunc(value)} />
                    </div>
                  )}
                  <div className="flex flex-row justify-between items-center w-full h-full">
                    <div className="flex-1 flex flex-col gap-1 justify-between text-left h-full">
                      <span className={`${textOrErrorColor} leading-none font-semibold flex justify-between h-full`}>
                        <input
                          ref={inputRef}
                          className={largeInput ? inputClasses : `w-full`}
                          style={{ backgroundColor: largeInput ? '' : 'transparent' }}
                          type="text"
                          name={autocomplete ?? name}
                          aria-invalid={hasError}
                          aria-describedby={shownError ? errorId : undefined}
                          onFocus={() => setIsOpen(true)}
                          onBlur={(e: FocusEvent<HTMLInputElement>) => {
                            onBlur();
                            // an item is being chosen, or the focus moves into the list (Tab): the list settles when it
                            // loses the focus
                            if (choosing.current || isInList(e.relatedTarget)) return;
                            setIsOpen(false);
                            settle(search, onChange);
                          }}
                          onChange={(e) => {
                            const val = e.target.value;
                            setSearch(val);
                            setUnmatched(false);

                            if (!inputHasFocus()) {
                              // set without focus, e.g. by the browser's autofill: no blur follows, settle now
                              settle(val, onChange);
                              onBlur();
                              return;
                            }

                            // typing opens the list again, e.g. after an item was chosen and the input kept the focus
                            setIsOpen(true);
                            // with matchFunc the value follows the text: a unique match or empty (null), never the
                            // item chosen before, so a submit while the input has the focus never sends stale data
                            if (matchFunc) onChange(findMatch(val) ?? null);
                          }}
                          onKeyDown={(e) => {
                            // Enter submits the form while the input has the focus: settle (and mark) the text first
                            if (e.key !== 'Enter' || !matchFunc) return;
                            setIsOpen(false);
                            settle(search, onChange);
                          }}
                          placeholder={placeholder}
                          value={search ?? (value ? labelFunc(value) : '')}
                          disabled={isDisabled}
                          {...props}
                        />
                      </span>
                      {!largeInput && descriptionFunc && (
                        <span className="text-dfxGray-800 text-xs h-min leading-none flex justify-between">
                          {descriptionFunc(value)}
                          {priceFunc && <p>{priceFunc(value)}</p>}
                        </span>
                      )}
                    </div>
                    {!largeInput && balanceFunc && !hideBalanceWhenClosed && (
                      <div className="font-semibold">{balanceFunc(value)}</div>
                    )}
                  </div>
                </div>
              </div>
            </StyledVerticalStack>

            {isOpen && visibleItems.length > 0 && (
              <div
                ref={dropdownRef}
                className="absolute bg-white rounded-b border-x border-b border-dfxGray-500 w-full z-10 overflow-y-auto max-h-[15rem]"
                // keep the focus in the input, so choosing an item does not blur it first
                onMouseDown={(e) => e.preventDefault()}
                // the items stay in the tab order (keyboard users choose with Tab and Enter); leaving the list with
                // Tab for anything but the input or another item closes it and settles the text like a blur
                onBlur={(e: FocusEvent<HTMLDivElement>) => {
                  if (e.relatedTarget === inputRef.current || isInList(e.relatedTarget)) return;
                  setIsOpen(false);
                  settle(search, onChange);
                }}
              >
                {visibleItems.map((item, index) => (
                  <button
                    key={index}
                    type="button"
                    onClick={() => {
                      // leave the input, so an on-screen keyboard closes as it did when the tapped item took the
                      // focus; the chosen item replaces the text, so this blur settles nothing
                      choosing.current = true;
                      inputRef.current?.blur();
                      choosing.current = false;
                      onChange(item);
                      setUnmatched(false);
                      setSearch(undefined);
                      setIsOpen(false);
                    }}
                    className="flex flex-col gap-2 justify-between text-left w-full hover:bg-dfxGray-400/50 px-3.5 py-2.5"
                  >
                    <div className="flex flex-row gap-2 items-center w-full">
                      {assetIconFunc && (
                        <div>
                          <DfxAssetIcon asset={assetIconFunc(item)} />
                        </div>
                      )}
                      <div className="flex flex-row justify-between items-center w-full h-full text-dfxBlue-800">
                        <div className="flex flex-col gap-1 justify-between text-left w-full">
                          <span
                            className={`leading-none font-semibold flex justify-between ${
                              !descriptionFunc && !assetIconFunc ? 'py-[0.25rem]' : ''
                            }`}
                          >
                            {labelFunc(item)}
                          </span>
                          {descriptionFunc && (
                            <span className="text-dfxGray-800 text-xs h-min leading-none flex justify-between">
                              {descriptionFunc(item)}
                              {priceFunc && <p>{priceFunc(item)}</p>}
                            </span>
                          )}
                        </div>
                        {balanceFunc && <div className="font-semibold">{balanceFunc(item)}</div>}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}

            {shownError && (
              <p id={errorId} className="text-start text-sm text-dfxRed-100 pl-3">
                {shownError}
              </p>
            )}
          </div>
        );
      }}
      name={name}
      rules={rules}
    />
  );
}

export default StyledSearchDropdown;
