import { createElement, ReactElement, ReactNode, Ref, version } from 'react';
import { Control, FieldError } from 'react-hook-form';

type FieldElementProps = Partial<ControlProps> & { children?: ReactNode };

// React 18 keeps a ref on the element; React 19 passes it as a prop, which the props spread below copies, and warns
// when `element.ref` is read.
const refIsProp = Number(version.split('.')[0]) >= 19;

export interface ControlProps {
  control?: Control<any>;
  name: string;
  label?: string;
  rules?: any;
  error?: FieldError;
  disabled?: boolean;
}

interface Props {
  children: ReactNode;
  control: Control<any>;
  rules?: any;
  errors: any;
  translate?: (val: string) => string;
  disabled?: boolean;
  onSubmit?: () => void;
  hasFormElement?: boolean;
}

// TODO: auto focus on next input field?
const Form = ({
  children,
  control,
  rules,
  errors,
  translate,
  disabled = false,
  onSubmit,
  hasFormElement = true,
}: Props) => {
  const enrichElements = (elements: ReactNode): ReactElement[] | undefined => {
    if (!elements) return undefined;

    return (Array.isArray(elements) ? [...elements] : [elements]).map((element, i) =>
      enrichElement(element as ReactElement<FieldElementProps>, i),
    );
  };

  const enrichElement = (element: ReactElement<FieldElementProps>, index: number): ReactElement => {
    if (!element?.props) return element;

    let props: Record<string, unknown> = {
      ...element.props,
      // Every element keeps its ref, on React 18 as on React 19 (until now React 18 dropped it on unnamed elements).
      ...(refIsProp ? {} : { ref: (element as ReactElement & { ref?: Ref<unknown> }).ref }),
      children: enrichElements(element.props.children),
      key: index,
    };

    if (element.props.name) {
      const error = element.props.name.split('.').reduce((prev: any, curr: string) => prev?.[curr], errors);

      props = {
        ...props,
        control: control,
        rules: rules ? rules[element.props.name] : undefined,
        error: error && translate ? { ...error, message: translate(error.message) } : error,
        disabled: element.props.disabled || disabled,
        onSubmit: onSubmit,
      };
    }

    return createElement(element.type, props);
  };

  return hasFormElement ? <form className="w-full">{enrichElements(children)}</form> : <>{enrichElements(children)}</>;
};

export default Form;
