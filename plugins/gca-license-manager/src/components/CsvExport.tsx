/**
 * The CSV export of an administration table (issue #150, spec §5): the button and the separator of the file, one
 * choice for every table, remembered in the browser.
 */
import { Flex } from '@backstage/ui';
import { CSV_DELIMITERS } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { CsvExportButton } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { useState } from 'react';
import { ChoiceField } from './ChoiceField';

export const CSV_DELIMITER_KEY = 'gca-license-manager.csv-delimiter';

type Delimiter = (typeof CSV_DELIMITERS)[number];
const LABELS: Record<Delimiter, string> = {
  ',': 'Comma (,)',
  ';': 'Semicolon (;)',
};
const isDelimiter = (value: unknown): value is Delimiter =>
  CSV_DELIMITERS.includes(value as Delimiter);

/** A choice the browser refused to store: kept for as long as the page. */
let unstored: Delimiter | undefined;

function remembered(): Delimiter {
  if (unstored) return unstored;
  try {
    const value = window.localStorage.getItem(CSV_DELIMITER_KEY);
    return isDelimiter(value) ? value : ',';
  } catch {
    return ',';
  }
}

/** The comma is the server's default: only another separator is asked for. */
function withDelimiter(url: string, delimiter: Delimiter): string {
  if (delimiter === ',') return url;
  const out = new URL(url);
  out.searchParams.set('delimiter', delimiter);
  return out.toString();
}

export function CsvExport(props: {
  /** The address of the file, without a separator. */
  url: string;
  filename: string;
}) {
  const [delimiter, setDelimiter] = useState(remembered);
  const choose = (value: string) => {
    if (!isDelimiter(value)) return;
    setDelimiter(value);
    try {
      window.localStorage.setItem(CSV_DELIMITER_KEY, value);
      unstored = undefined;
    } catch {
      unstored = value;
    }
  };
  return (
    <Flex align="end" gap="2" style={{ flexWrap: 'wrap' }}>
      <ChoiceField
        style={{ width: '12rem' }}
        label="CSV separator"
        value={delimiter}
        onChange={choose}
        // The default first.
        options={Object.entries(LABELS).map(([id, label]) => ({ id, label }))}
      />
      <CsvExportButton
        url={withDelimiter(props.url, delimiter)}
        filename={props.filename}
      />
    </Flex>
  );
}
