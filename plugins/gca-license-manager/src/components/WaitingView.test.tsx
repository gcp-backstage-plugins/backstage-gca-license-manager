import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { GcaApiError, gcaLicenseManagerApiRef } from '../api';
import { adminApi, waitingEntry, waitingPage } from './adminTestData';
import { WaitingView } from './WaitingView';

type Api = ReturnType<typeof adminApi>;

const render = (api: Api, shadowMode = false, closeEmail = true) =>
  renderInTestApp(
    <TestApiProvider apis={[[gcaLicenseManagerApiRef, api]]}>
      <WaitingView shadowMode={shadowMode} closeEmail={closeEmail} />
    </TestApiProvider>,
  );

const REMOVE = 'Remove john.doe@example.com';
const dialog = () => screen.getByRole('alertdialog');
const openRemove = async () => {
  fireEvent.click(await screen.findByRole('button', { name: REMOVE }));
  return within(dialog()).getByLabelText(/Reason for the removal/);
};
const confirm = () =>
  fireEvent.click(
    within(dialog()).getByRole('button', { name: 'Remove from the list' }),
  );

// Issue #98, spec §5.2.
describe('the waiting list view', () => {
  it('shows who waits, why, and both positions', async () => {
    await render(
      adminApi({
        listWaiting: jest.fn(async () =>
          waitingPage([
            waitingEntry({
              waitingFor: 'not-in-catalog',
              servingPosition: null,
              priorityClass: 'rollover',
              position: 4,
            }),
          ]),
        ),
      }),
    );
    const item = await screen.findByRole('listitem');
    for (const text of [
      'Number 4',
      'Passed over for now',
      'Not found in the catalog',
      'Lost a seat at a subscription change',
      '2030-03-02',
    ])
      expect(item).toHaveTextContent(text);
  });

  it('says that nobody is waiting', async () => {
    await render(
      adminApi({ listWaiting: jest.fn(async () => waitingPage([])) }),
    );
    expect(await screen.findByText('Nobody is waiting')).toBeInTheDocument();
  });

  it('takes a reason before it removes, then reads the list again', async () => {
    const api = adminApi();
    await render(api);
    const field = await openRemove();
    confirm();
    expect(within(dialog()).getByRole('alert')).toHaveTextContent(
      'Write the reason.',
    );
    expect(api.removeWaiting).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: ' Left the team ' } });
    confirm();
    confirm();
    expect(
      await screen.findByRole('status', { name: 'Outcome of the action' }),
    ).toHaveTextContent('Removed from the waiting list.');
    expect(api.removeWaiting).toHaveBeenCalledTimes(1);
    expect(api.removeWaiting).toHaveBeenCalledWith(3, {
      reason: 'Left the team',
    });
    expect(api.listWaiting).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('says when nobody knows whether it was done, and hides the old list meanwhile', async () => {
    const listWaiting = jest
      .fn()
      .mockResolvedValueOnce(waitingPage([waitingEntry()]))
      .mockReturnValue(new Promise(() => {}));
    await render(
      adminApi({
        listWaiting,
        removeWaiting: jest.fn(async () => {
          throw new GcaApiError('HTTP_502', 'Bad Gateway', 502);
        }),
        getWaiting: jest.fn(() => new Promise<never>(() => {})),
      }),
    );
    fireEvent.change(await openRemove(), { target: { value: 'x' } });
    confirm();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'It is being read again.',
    );
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      'We do not know whether it was done (HTTP_502).',
    );
    expect(alert).toHaveTextContent('It is being read again.');
    expect(screen.queryByRole('listitem')).toBeNull();
    expect(screen.getByText('Loading the waiting list…')).toBeInTheDocument();
  });

  it('tells a refusal with its words, and keeps the dialog when Google cannot answer', async () => {
    const removeWaiting = jest
      .fn()
      .mockRejectedValueOnce(
        new GcaApiError('UPSTREAM_UNAVAILABLE', 'Google cannot say', 503),
      )
      .mockRejectedValue(new GcaApiError('CONFLICT', 'already served', 409));
    const api = adminApi({ removeWaiting });
    await render(api);
    fireEvent.change(await openRemove(), { target: { value: 'x' } });
    confirm();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'Google cannot say (UPSTREAM_UNAVAILABLE)',
    );
    confirm();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Nothing was changed (CONFLICT): already served',
    );
    expect(api.listWaiting).toHaveBeenCalledTimes(2);
  });

  it('promises no e-mail in shadow mode', async () => {
    await render(adminApi(), true);
    await openRemove();
    expect(dialog()).toHaveTextContent('in shadow mode no e-mail is sent');
  });

  it('promises no e-mail when the adopter switched it off', async () => {
    await render(adminApi(), false, false);
    await openRemove();
    expect(dialog()).toHaveTextContent('no e-mail is sent');
    expect(dialog()).not.toHaveTextContent('and in an e-mail');
  });

  it('says that a license Google already gave is recorded instead', async () => {
    await render(adminApi());
    await openRemove();
    expect(dialog()).toHaveTextContent('recorded instead');
  });

  it('sends one removal for two presses made before anything is redrawn', async () => {
    const api = adminApi({
      removeWaiting: jest.fn(() => new Promise<never>(() => {})),
    });
    await render(api);
    fireEvent.change(await openRemove(), { target: { value: 'x' } });
    const button = within(dialog()).getByRole('button', {
      name: 'Remove from the list',
    });
    act(() => {
      button.click();
      button.click();
    });
    expect(api.removeWaiting).toHaveBeenCalledTimes(1);
  });

  it('goes back a page once the last one is emptied', async () => {
    const listWaiting = jest.fn(async ({ offset }: { offset: number }) => ({
      items: offset === 0 ? [waitingEntry()] : [],
      total: offset === 0 ? 21 : 20,
      limit: 20,
      offset,
    }));
    await render(adminApi({ listWaiting }));
    fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(listWaiting).toHaveBeenCalledTimes(3));
    expect(listWaiting).toHaveBeenLastCalledWith({ limit: 20, offset: 0 });
    expect(await screen.findByRole('listitem')).toBeInTheDocument();
  });
});
