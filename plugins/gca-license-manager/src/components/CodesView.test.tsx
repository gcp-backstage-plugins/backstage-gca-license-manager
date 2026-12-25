import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { GcaApiError, gcaLicenseManagerApiRef } from '../api';
import { adminApi, code, codesPage } from './adminTestData';
import { CodesView } from './CodesView';

type Api = ReturnType<typeof adminApi>;

async function render(api: Api, shadowMode = false) {
  await renderInTestApp(
    <TestApiProvider apis={[[gcaLicenseManagerApiRef, api]]}>
      <CodesView codeLabel="Job code" shadowMode={shadowMode} />
    </TestApiProvider>,
  );
}

const codesField = () => screen.getByLabelText('Job code values to add');
const addButton = () => screen.getByRole('button', { name: 'Add' });
const row = (name: string) =>
  screen.getByRole('rowheader', { name }).closest('tr')!;
/** The cell of a code: the header of its row. */
const findCode = (name: string) => screen.findByRole('rowheader', { name });

async function add(value: string, description = '') {
  fireEvent.change(codesField(), { target: { value } });
  fireEvent.change(screen.getByLabelText('Description (optional)'), {
    target: { value: description },
  });
  fireEvent.click(addButton());
}

// Issue #90, spec §5.5.
describe('the authorised codes view', () => {
  it('offers the CSV file of the codes (#96)', async () => {
    const api = adminApi();
    await render(api);
    await findCode('eng1');
    expect(
      await screen.findByRole('button', { name: 'Export CSV' }),
    ).toBeInTheDocument();
    expect(api.codesExportUrl).toHaveBeenCalled();
  });

  it('lists who added each code, when and why, under the configured label', async () => {
    await render(
      adminApi({
        listCodes: jest.fn(async () =>
          codesPage([
            code('eng1', { activeLicenses: 3, waitingRequests: 2 }),
            code('sim1', { addedBy: 'system:simulator', ignored: true }),
          ]),
        ),
      }),
    );
    await findCode('eng1');
    expect(
      screen.getByRole('columnheader', { name: 'Job code' }),
    ).toBeInTheDocument();
    const eng = within(row('eng1'));
    expect(
      eng.getByRole('gridcell', { name: 'Engineering' }),
    ).toBeInTheDocument();
    expect(
      eng.getByRole('gridcell', { name: 'jane.doe@example.com' }),
    ).toBeInTheDocument();
    expect(
      eng.getByRole('gridcell', { name: '2030-02-10' }),
    ).toBeInTheDocument();
    expect(eng.getByRole('gridcell', { name: '3' })).toBeInTheDocument();
    expect(eng.getByRole('gridcell', { name: '2' })).toBeInTheDocument();
    // A code that does not count says so in words, not only by a colour.
    expect(row('sim1')).toHaveTextContent('Not counted');
    expect(row('sim1')).toHaveTextContent('Simulator');
    expect(row('eng1')).not.toHaveTextContent('Not counted');
  });

  it('keeps the export button while a page loads (#149)', async () => {
    let pages = 0;
    await render(
      adminApi({
        listCodes: jest.fn(() => {
          if (pages++ > 0) return new Promise<never>(() => {});
          return Promise.resolve(codesPage([code('eng1')], { total: 60 }));
        }),
      }),
    );
    const button = await screen.findByRole('button', { name: 'Export CSV' });
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(
      await screen.findByText(/Loading the codes|Reading the codes again/),
    ).toBeInTheDocument();
    expect(button).toBeInTheDocument();
  });

  it('says it is loading', async () => {
    await render(
      adminApi({ listCodes: jest.fn(() => new Promise<never>(() => {})) }),
    );
    expect(screen.getByText('Loading the codes…')).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('shows the error code and retries, never a blank page', async () => {
    let fail = true;
    await render(
      adminApi({
        listCodes: jest.fn(async () => {
          if (fail) throw new GcaApiError('INTERNAL_ERROR', 'boom', 500);
          return codesPage([code('eng1')]);
        }),
      }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('INTERNAL_ERROR');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await findCode('eng1')).toBeInTheDocument();
  });

  it('says a permission was refused when the list answers 403', async () => {
    await render(
      adminApi({
        listCodes: jest.fn(async () => {
          throw new GcaApiError('FORBIDDEN', 'required', 403);
        }),
      }),
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('You do not have permission');
    expect(alert).toHaveTextContent('FORBIDDEN');
  });

  it('explains an empty list, and keeps the form to fill it', async () => {
    await render(adminApi({ listCodes: jest.fn(async () => codesPage([])) }));
    expect(await screen.findByText('No code yet')).toBeInTheDocument();
    expect(codesField()).toBeInTheDocument();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it('warns when the live list holds no usable code', async () => {
    await render(
      adminApi({
        listCodes: jest.fn(async () => codesPage([], { noUsableCode: true })),
      }),
    );
    expect(
      await screen.findByText(
        /No code in this list counts: no request is approved automatically\./,
      ),
    ).toBeInTheDocument();
  });

  it('does not warn while a code counts', async () => {
    await render(adminApi());
    await findCode('eng1');
    expect(screen.queryByText(/No code in this list counts/)).toBeNull();
  });

  // Review of PR #114, finding 1: the badge says "not applied", but this list is written even in shadow mode.
  it('says that the list changes for real even in shadow mode', async () => {
    await render(adminApi(), true);
    expect(
      await screen.findByText(
        'Shadow mode is on, but this list is not simulated.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Codes added or removed here are changed for real, at once.',
      ),
    ).toBeInTheDocument();
  });

  it('says nothing about shadow mode when the plugin is live', async () => {
    await render(adminApi());
    await findCode('eng1');
    expect(screen.queryByText(/not simulated/)).toBeNull();
  });

  it('moves the focus to the position in the list after paging, and announces it', async () => {
    const listCodes = jest.fn(async ({ offset }: { offset: number }) =>
      codesPage([code(offset === 0 ? 'a1' : 'z9')], { total: 26, offset }),
    );
    await render(adminApi({ listCodes }));
    await findCode('a1');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    const position = await screen.findByText('Codes 26 to 26 of 26');
    await waitFor(() => expect(position).toHaveFocus());
    expect(position).toHaveAttribute('aria-live', 'polite');
  });

  it('keeps the focus on the page after the list is read again', async () => {
    let fail = true;
    await render(
      adminApi({
        listCodes: jest.fn(async () => {
          if (fail) throw new GcaApiError('INTERNAL_ERROR', 'boom', 500);
          return codesPage([code('eng1')]);
        }),
      }),
    );
    await screen.findByRole('alert');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const position = await screen.findByText('Codes 1 to 1 of 1');
    await waitFor(() => expect(position).toHaveFocus());
  });

  it('says a description is too long in words', async () => {
    await render(
      adminApi({
        addCodes: jest.fn(async () => {
          throw new GcaApiError(
            'INVALID_REQUEST',
            'description: Too big: expected string to have <=200 characters',
            400,
            { field: 'description' },
          );
        }),
      }),
    );
    await findCode('eng1');
    await add('b2', 'x'.repeat(201));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Nothing was added. The description is too long: 200 characters at most (INVALID_REQUEST)',
    );
  });

  // *Remove* is not a Tab stop of an ARIA grid: the page says how to reach it.
  it('says how to reach Remove with the keyboard', async () => {
    await render(adminApi());
    await findCode('eng1');
    expect(
      screen.getByRole('grid', { name: 'Authorized codes' }),
    ).toHaveAccessibleDescription(/arrow keys/);
  });

  it('pages through the list', async () => {
    const listCodes = jest.fn(async ({ offset }: { offset: number }) =>
      codesPage([code(offset === 0 ? 'a1' : 'z9')], { total: 26, offset }),
    );
    await render(adminApi({ listCodes }));
    await findCode('a1');
    expect(listCodes).toHaveBeenLastCalledWith({ limit: 25, offset: 0 });
    expect(screen.getByText('Codes 1 to 1 of 26')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Previous page' }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await findCode('z9');
    expect(listCodes).toHaveBeenLastCalledWith({ limit: 25, offset: 25 });
    expect(screen.getByText('Codes 26 to 26 of 26')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  });

  it('adds several codes and tells what became of each, with the focus on the answer', async () => {
    const addCodes = jest.fn(async () => ({
      added: ['b2', 'c3'],
      existing: ['eng1'],
    }));
    const api = adminApi({ addCodes });
    await render(api);
    await findCode('eng1');
    await add('B2, c3\nENG1', 'Platform');
    await waitFor(() =>
      expect(addCodes).toHaveBeenCalledWith({
        codes: 'B2, c3\nENG1',
        description: 'Platform',
      }),
    );
    const result = await screen.findByRole('status', {
      name: 'Result of the addition',
    });
    expect(
      within(result)
        .getAllByRole('listitem')
        .map(li => li.textContent),
    ).toEqual([
      'b2: added',
      'c3: added',
      'eng1: already in the list, left unchanged',
    ]);
    await waitFor(() => expect(result).toHaveFocus());
    expect(codesField()).toHaveValue('');
    expect(api.listCodes).toHaveBeenCalledTimes(2);
  });

  it('names the invalid codes next to the field, which keeps the input and gets the focus', async () => {
    const api = adminApi({
      addCodes: jest.fn(async () => {
        throw new GcaApiError(
          'INVALID_REQUEST',
          'invalid code(s): x!, y?',
          400,
          {
            field: 'codes',
            invalid: ['x!', 'y?'],
          },
        );
      }),
    });
    await render(api);
    await findCode('eng1');
    await add('ok1 x! y?');
    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent(
      'Nothing was added. These codes are not valid: x!, y? (INVALID_REQUEST)',
    );
    expect(codesField()).toHaveAttribute('aria-invalid', 'true');
    expect(codesField().getAttribute('aria-describedby')).toContain(error.id);
    expect(codesField()).toHaveValue('ok1 x! y?');
    await waitFor(() => expect(codesField()).toHaveFocus());
    expect(api.listCodes).toHaveBeenCalledTimes(1);
  });

  it('shows the other refusals of the field with their message', async () => {
    await render(
      adminApi({
        addCodes: jest.fn(async () => {
          throw new GcaApiError(
            'INVALID_REQUEST',
            'enter at least one code',
            400,
            { field: 'codes' },
          );
        }),
      }),
    );
    await findCode('eng1');
    await add(' ');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'enter at least one code (INVALID_REQUEST)',
    );
  });

  it('shows the code of a failed addition and retries it with the same input', async () => {
    let fail = true;
    const addCodes = jest.fn(async () => {
      if (fail) throw new GcaApiError('NETWORK', 'Failed to fetch');
      return { added: ['b2'], existing: [] };
    });
    await render(adminApi({ addCodes }));
    await findCode('eng1');
    await add('b2');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'We do not know whether the codes were added (NETWORK)',
    );
    expect(codesField()).toHaveValue('b2');
    fail = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByRole('status', { name: 'Result of the addition' }),
    ).toHaveTextContent('b2: added');
    expect(addCodes).toHaveBeenCalledTimes(2);
  });

  it('disables the controls while a call runs', async () => {
    await render(
      adminApi({ addCodes: jest.fn(() => new Promise<never>(() => {})) }),
    );
    await findCode('eng1');
    await add('b2');
    expect(addButton()).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Remove code eng1' }),
    ).toBeDisabled();
  });

  describe('removing a code', () => {
    const listed = () =>
      codesPage([code('eng1', { activeLicenses: 3, waitingRequests: 2 })]);
    const removed = {
      removed: [{ code: 'eng1', activeLicenses: 4, waitingRequests: 2 }],
      notFound: [],
    };
    const open = async (api: Api) => {
      await render(api);
      fireEvent.click(
        await screen.findByRole('button', { name: 'Remove code eng1' }),
      );
      return screen.getByRole('alertdialog', { name: 'Remove the code eng1?' });
    };

    it('asks first: how many are concerned, and that no license is removed', async () => {
      const api = adminApi({ listCodes: jest.fn(async () => listed()) });
      const dialog = await open(api);
      expect(dialog).toHaveTextContent('No license is removed.');
      expect(dialog).toHaveTextContent('3 active licenses');
      expect(dialog).toHaveTextContent('2 waiting requests');
      expect(dialog).toHaveAccessibleDescription(/No license is removed\./);
      await waitFor(() =>
        expect(
          within(dialog).getByRole('button', { name: 'Cancel' }),
        ).toHaveFocus(),
      );
      expect(api.removeCodes).not.toHaveBeenCalled();
    });

    // Review of PR #114, finding 2: a cell of the scrolling table is wider than a narrow screen.
    it('asks in a dialog outside the table, so that it is never cut off', async () => {
      const api = adminApi({ listCodes: jest.fn(async () => listed()) });
      await render(api);
      await findCode('eng1');
      const table = screen.getByRole('grid');
      fireEvent.click(screen.getByRole('button', { name: 'Remove code eng1' }));
      expect(table).not.toContainElement(screen.getByRole('alertdialog'));
    });

    it('reads the counts again when it asks', async () => {
      let licenses = 3;
      const api = adminApi({
        listCodes: jest.fn(async () =>
          codesPage([code('eng1', { activeLicenses: licenses })]),
        ),
      });
      await render(api);
      await findCode('eng1');
      licenses = 5;
      fireEvent.click(screen.getByRole('button', { name: 'Remove code eng1' }));
      await waitFor(() =>
        expect(screen.getByRole('alertdialog')).toHaveTextContent(
          '5 active licenses',
        ),
      );
    });

    it('disables the controls while the removal runs', async () => {
      const api = adminApi({
        removeCodes: jest.fn(() => new Promise<never>(() => {})),
      });
      const dialog = await open(api);
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Remove the code' }),
      );
      await waitFor(() =>
        expect(
          within(dialog).getByRole('button', { name: 'Cancel' }),
        ).toBeDisabled(),
      );
      expect(
        within(dialog).getByRole('button', { name: 'Remove the code' }),
      ).toBeDisabled();
      // Behind the dialog: hidden from assistive technology, and disabled all the same.
      expect(
        screen.getByRole('button', { name: 'Add', hidden: true }),
      ).toBeDisabled();
    });

    it('says which waiting requests are checked again', async () => {
      const dialog = await open(
        adminApi({ listCodes: jest.fn(async () => listed()) }),
      );
      expect(dialog).toHaveTextContent(
        'are served as checked. A live plugin checks again those that no real directory checked and no administrator approved.',
      );
    });

    it('cancels with the button or Escape, and returns the focus', async () => {
      const api = adminApi({ listCodes: jest.fn(async () => listed()) });
      let dialog = await open(api);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      const trigger = screen.getByRole('button', { name: 'Remove code eng1' });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(trigger).toHaveFocus();
      fireEvent.click(trigger);
      dialog = screen.getByRole('alertdialog');
      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(trigger).toHaveFocus();
      expect(api.removeCodes).not.toHaveBeenCalled();
    });

    it('removes on confirmation and reports what the server counted', async () => {
      const removeCodes = jest.fn(async () => removed);
      let first = true;
      const api = adminApi({
        removeCodes,
        listCodes: jest.fn(async () => {
          const res = first ? listed() : codesPage([]);
          first = false;
          return res;
        }),
      });
      const dialog = await open(api);
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Remove the code' }),
      );
      await waitFor(() => expect(removeCodes).toHaveBeenCalledWith(['eng1']));
      const notice = await screen.findByText(
        'Code eng1 removed. No license was removed. Concerned: 4 active licenses and 2 waiting requests.',
      );
      const status = notice.closest('[role="status"]');
      await waitFor(() => expect(status).toHaveFocus());
      expect(await screen.findByText('No code yet')).toBeInTheDocument();
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });

    // Seen in the browser: the answer of an earlier addition took the focus back after a removal.
    it('after an addition, leaves the focus on the answer of the removal, and the next addition drops it', async () => {
      const api = adminApi({
        addCodes: jest.fn(async () => ({ added: ['b2'], existing: [] })),
        removeCodes: jest.fn(async () => removed),
      });
      await render(api);
      await findCode('eng1');
      await add('b2');
      await screen.findByRole('status', { name: 'Result of the addition' });
      fireEvent.click(screen.getByRole('button', { name: 'Remove code eng1' }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove the code' }));
      const notice = await screen.findByText(/Code eng1 removed\./);
      await waitFor(() => expect(addButton()).toBeEnabled());
      expect(notice.closest('[role="status"]')).toHaveFocus();
      await add('c3');
      await waitFor(() =>
        expect(screen.queryByText(/Code eng1 removed\./)).toBeNull(),
      );
    });

    it('says when somebody else had removed it already', async () => {
      const api = adminApi({
        removeCodes: jest.fn(async () => ({
          removed: [],
          notFound: ['eng1'],
        })),
      });
      const dialog = await open(api);
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Remove the code' }),
      );
      expect(
        await screen.findByText('Code eng1 was no longer in the list.'),
      ).toBeInTheDocument();
    });

    it('keeps the confirmation with the error code and a retry when it is refused', async () => {
      let fail = true;
      const removeCodes = jest.fn(async () => {
        if (fail) throw new GcaApiError('FORBIDDEN', 'required', 403);
        return removed;
      });
      const api = adminApi({ removeCodes });
      const dialog = await open(api);
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Remove the code' }),
      );
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'FORBIDDEN',
      );
      fail = false;
      fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
      expect(
        await screen.findByText(/Code eng1 removed\./),
      ).toBeInTheDocument();
    });

    it('goes back a page when the last code of the last page goes', async () => {
      const listCodes = jest.fn(async ({ offset }: { offset: number }) => {
        if (listCodes.mock.calls.length >= 3 && offset === 25)
          return codesPage([], { total: 25, offset });
        return codesPage([code(offset === 0 ? 'a1' : 'eng1')], {
          total: 26,
          offset,
        });
      });
      const api = adminApi({
        listCodes,
        removeCodes: jest.fn(async () => removed),
      });
      await render(api);
      fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
      fireEvent.click(
        await screen.findByRole('button', { name: 'Remove code eng1' }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Remove the code' }));
      expect(await findCode('a1')).toBeInTheDocument();
    });

    it('says it does not know after an answer that says nothing, and reads the list again', async () => {
      let called = false;
      const api = adminApi({
        listCodes: jest.fn(async () => {
          if (called) return codesPage([code('other')]);
          return codesPage([code('eng1')]);
        }),
        removeCodes: jest.fn(async () => {
          called = true;
          throw new GcaApiError('HTTP_503', 'Service Unavailable', 503);
        }),
      });
      const dialog = await open(api);
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Remove the code' }),
      );
      const notice = await screen.findByRole('alert');
      expect(notice).toHaveTextContent(
        'We do not know whether the code eng1 was removed (HTTP_503).',
      );
      expect(await findCode('other')).toBeInTheDocument();
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(notice).toHaveTextContent('what is recorded now');
      await waitFor(() => expect(notice).toHaveFocus());
    });

    it('writes the errors of the dialog in the darker red', async () => {
      const dialog = await open(adminApi());
      expect(dialog.style.getPropertyValue('--bui-fg-danger')).toBe(
        'var(--bui-fg-danger-on-bg)',
      );
    });
  });

  it.each([
    [new GcaApiError('INTERNAL', 'Internal error', 500)],
    [new GcaApiError('HTTP_503', 'Service Unavailable', 503)],
  ])(
    'reads the list again after %s on an addition, and shows none of the old one',
    async failure => {
      let called = false;
      await render(
        adminApi({
          listCodes: jest.fn(() =>
            called
              ? new Promise<never>(() => {})
              : Promise.resolve(codesPage([code('eng1')])),
          ),
          addCodes: jest.fn(async () => {
            called = true;
            throw failure;
          }),
        }),
      );
      await findCode('eng1');
      await add('eng2');
      const notice = await screen.findByRole('alert');
      expect(notice).toHaveTextContent(
        `We do not know whether the codes were added (${failure.code}).`,
      );
      expect(notice).toHaveTextContent('It is being read again');
      expect(screen.getByText('Reading the codes again…')).toBeInTheDocument();
      expect(screen.queryByRole('rowheader', { name: 'eng1' })).toBeNull();
      expect(codesField()).toHaveValue('eng2');
    },
  );
});
