/**
 * A select whose required choice is really checked. The `Select` of `@backstage/ui` 0.20.0 only prints "(Required)"
 * for `isRequired`; this one gives the check to the form validation, which works as for a required text field: the
 * form is not sent, the message shows under the field and the first field in error takes the focus, which reads it.
 */
import { Select } from '@backstage/ui';
import type { CSSProperties } from 'react';

export const CHOICE_MISSING = 'Choose an answer.';

export function ChoiceField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ id: string; label: string }>;
  /** The value must then be one of `options`, the empty one excluded. */
  isRequired?: boolean;
  style?: CSSProperties;
}) {
  const { onChange, options } = props;
  return (
    <Select
      {...props}
      onChange={key => onChange(String(key))}
      validate={
        props.isRequired
          ? key =>
              options.some(o => o.id !== '' && o.id === key) || CHOICE_MISSING
          : undefined
      }
    />
  );
}
