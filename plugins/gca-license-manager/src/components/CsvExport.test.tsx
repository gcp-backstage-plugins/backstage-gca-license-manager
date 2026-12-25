import { fetchApiRef } from '@backstage/core-plugin-api';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { gcaLicenseManagerApiRef } from '../api';
import { adminApi } from './adminTestData';
import { CodesView } from './CodesView';
import { CSV_DELIMITER_KEY, CsvExport } from './CsvExport';
import { DelayedView } from './DelayedView';
import { RequestsView } from './RequestsView';
import { WaitingView } from './WaitingView';

const fetch = jest.fn(async (_url: string) => new Response('a'));

async function render(ui: JSX.Element) {
  await renderInTestApp(
    <TestApiProvider
      apis={[
        [gcaLicenseManagerApiRef, adminApi()],
        [fetchApiRef, { fetch: fetch as any }],
      ]}
    >
      {ui}
    </TestApiProvider>,
  );
}

const separator = () => screen.findByRole('button', { name: /CSV separator/ });
const exportButton = () => screen.getByRole('button', { name: 'Export CSV' });

async function choose(name: RegExp) {
  fireEvent.click(await separator());
  fireEvent.click(await screen.findByRole('option', { name }));
}

// Issue #150, spec §5: the separator of the CSV files, one choice for every table.
describe('the CSV export of the administration tables', () => {
  beforeAll(() => {
    URL.createObjectURL = () => 'blob:x';
    URL.revokeObjectURL = () => {};
  });
  beforeEach(() => {
    window.localStorage.clear();
    fetch.mockClear();
  });

  const table = (
    <CsvExport url="http://backend/list.csv?state=PENDING" filename="a.csv" />
  );

  async function fetched() {
    fireEvent.click(exportButton());
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    return fetch.mock.calls[fetch.mock.calls.length - 1][0];
  }

  it('uses the comma until another separator is chosen', async () => {
    await render(table);
    expect(await separator()).toHaveTextContent('Comma');
    expect(await fetched()).toBe('http://backend/list.csv?state=PENDING');
  });

  it('asks for the separator chosen and remembers it in the browser', async () => {
    await render(table);
    await choose(/Semicolon/);
    expect(await fetched()).toBe(
      'http://backend/list.csv?state=PENDING&delimiter=%3B',
    );
    expect(window.localStorage.getItem(CSV_DELIMITER_KEY)).toBe(';');
  });

  it('ignores a stored value that is not a separator', async () => {
    window.localStorage.setItem(CSV_DELIMITER_KEY, '|');
    await render(table);
    expect(await separator()).toHaveTextContent('Comma');
  });

  it.each([
    ['approved codes', <CodesView codeLabel="Code" shadowMode={false} />],
    [
      'escalated requests',
      <RequestsView durations={[]} shadowMode={false} rejectionEmail />,
    ],
    ['waiting list', <WaitingView shadowMode={false} closeEmail />],
    ['delayed requests', <DelayedView shadowMode={false} closeEmail />],
  ])('offers the remembered choice on the %s', async (_, view) => {
    window.localStorage.setItem(CSV_DELIMITER_KEY, ';');
    await render(view);
    expect(await separator()).toHaveTextContent('Semicolon');
    expect(await fetched()).toContain('delimiter=%3B');
  });

  // Last: the page then keeps the choice.
  it('keeps the choice when the browser refuses its storage', async () => {
    // The browser refuses the storage of the choice.
    const { getItem, setItem } = Storage.prototype;
    jest
      .spyOn(Storage.prototype, 'getItem')
      .mockImplementation(function read(this: Storage, key: string) {
        if (key === CSV_DELIMITER_KEY) throw new Error('refused');
        return getItem.call(this, key);
      });
    jest
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function write(
        this: Storage,
        key: string,
        value: string,
      ) {
        if (key === CSV_DELIMITER_KEY) throw new Error('refused');
        setItem.call(this, key, value);
      });
    const api = adminApi();
    await renderInTestApp(
      <TestApiProvider
        apis={[
          [gcaLicenseManagerApiRef, api],
          [fetchApiRef, { fetch: fetch as any }],
        ]}
      >
        <WaitingView shadowMode={false} closeEmail />
      </TestApiProvider>,
    );
    await choose(/Semicolon/);
    // The control is drawn anew once the address of the new filters is known.
    fireEvent.click(await screen.findByRole('button', { name: /Waiting for/ }));
    fireEvent.click(await screen.findByRole('option', { name: /seat/i }));
    await waitFor(() =>
      expect(api.waitingExportUrl).toHaveBeenLastCalledWith({
        waitingFor: 'seat',
      }),
    );
    expect(await separator()).toHaveTextContent('Semicolon');
    jest.restoreAllMocks();
  });
});
