import { Text } from '@backstage/ui';
import type { ReactNode } from 'react';

export const WRAPPED = {
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
} as const;

export type Fact = [label: string, value: ReactNode];

/** Labelled values, one column on a narrow screen. */
export function Facts(props: { rows: Fact[] }) {
  return (
    <dl
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(min(16rem, 100%), 1fr))',
        gap: 'var(--bui-space-3)',
        margin: 0,
      }}
    >
      {props.rows.map(([label, value]) => (
        <div key={label}>
          <dt>
            <Text variant="body-small" color="secondary">
              {label}
            </Text>
          </dt>
          <dd style={{ margin: 0, ...WRAPPED }}>
            <Text>{value}</Text>
          </dd>
        </div>
      ))}
    </dl>
  );
}
