import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { fireEvent, screen, within } from '@testing-library/react';
import { gcaLicenseManagerApiRef } from '../api';
import { adminApi, delayedEntry, delayedPage } from './adminTestData';
import { DelayedView } from './DelayedView';

type Api = ReturnType<typeof adminApi>;

const render = (api: Api, shadowMode = false, closeEmail = true) =>
  renderInTestApp(
    <TestApiProvider apis={[[gcaLicenseManagerApiRef, api]]}>
      <DelayedView shadowMode={shadowMode} closeEmail={closeEmail} />
    </TestApiProvider>,
  );

const RETRY = 'Retry now john.doe@example.com';
const ABANDON = 'Abandon john.doe@example.com';
const dialog = () => screen.getByRole('alertdialog');

// Issue #99, spec §5.3.
describe('the delayed requests view', () => {
  it('shows the step, the attempts, the error and why it waits', async () => {
    await render(
      adminApi({
        listDelayed: jest.fn(async () =>
          delayedPage([delayedEntry({ waitingFor: 'google-refused' })]),
        ),
      }),
    );
    const item = await screen.findByRole('listitem');
    for (const text of [
      'License assignment',
      '2 of 30',
      'timed out',
      'Google refused the license manager',
      '2030-03-02',
    ])
      expect(item).toHaveTextContent(text);
  });

  it('offers no action on an abandoned one, and says who closed it', async () => {
    await render(
      adminApi({
        listDelayed: jest.fn(async () =>
          delayedPage([
            delayedEntry({
              state: 'ABANDONED',
              waitingFor: null,
              requestStatus: 'ABANDONED',
              resolvedAt: '2030-03-04T09:00:00.000Z',
              closedBy: 'alice@example.com',
              closeReason: 'Left the team',
            }),
          ]),
        ),
      }),
    );
    const item = await screen.findByRole('listitem');
    expect(item).toHaveTextContent('Abandoned');
    expect(item).toHaveTextContent('alice@example.com');
    expect(item).toHaveTextContent('Left the team');
    expect(within(item).queryByRole('button')).toBeNull();
  });

  it('retries one now after a confirmation, and says what it gave', async () => {
    const api = adminApi();
    await render(api);
    fireEvent.click(await screen.findByRole('button', { name: RETRY }));
    expect(dialog()).toHaveTextContent('counts as an attempt');
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Retry the request' }),
    );
    expect(
      await screen.findByRole('status', { name: 'Outcome of the action' }),
    ).toHaveTextContent('The license is assigned.');
    expect(api.retryDelayed).toHaveBeenCalledWith(5);
    expect(api.listDelayed).toHaveBeenCalledTimes(2);
  });

  it('abandons with a reason', async () => {
    const api = adminApi();
    await render(api);
    fireEvent.click(await screen.findByRole('button', { name: ABANDON }));
    fireEvent.change(within(dialog()).getByLabelText(/Reason for abandoning/), {
      target: { value: 'Asked by mistake' },
    });
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Abandon the request' }),
    );
    expect(
      await screen.findByRole('status', { name: 'Outcome of the action' }),
    ).toHaveTextContent('The delayed request is closed.');
    expect(api.abandonDelayed).toHaveBeenCalledWith(5, {
      reason: 'Asked by mistake',
    });
  });

  it('offers no retry in shadow mode', async () => {
    await render(adminApi(), true);
    expect(
      await screen.findByRole('button', { name: ABANDON }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: RETRY })).toBeNull();
  });

  it.each([
    [28, false],
    [29, true],
  ])('says at %d attempts of 30 whether this is the last', async (n, last) => {
    await render(
      adminApi({
        listDelayed: jest.fn(async () =>
          delayedPage([delayedEntry({ attempts: n })]),
        ),
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: RETRY }));
    expect(dialog().textContent?.includes('This is the last attempt')).toBe(
      last,
    );
  });

  it('promises no e-mail when the adopter switched it off', async () => {
    await render(adminApi(), false, false);
    fireEvent.click(await screen.findByRole('button', { name: ABANDON }));
    expect(dialog()).toHaveTextContent('no e-mail is sent');
    expect(dialog()).not.toHaveTextContent('and in an e-mail');
  });
});
