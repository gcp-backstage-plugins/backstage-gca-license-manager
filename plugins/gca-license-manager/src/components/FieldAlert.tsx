import { Text } from '@backstage/ui';

/** The refusal of a field, under it and named by its `aria-describedby`. */
export function FieldAlert(props: { id: string; children: string }) {
  return (
    <Text
      as="p"
      id={props.id}
      role="alert"
      variant="body-small"
      color="danger"
      weight="bold"
    >
      {props.children}
    </Text>
  );
}
