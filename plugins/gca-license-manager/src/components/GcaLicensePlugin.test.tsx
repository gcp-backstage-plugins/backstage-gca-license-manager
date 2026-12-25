import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import type { CloseResult } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { GcaApiError, gcaLicenseManagerApiRef } from '../api';
import type { AdminSection } from './adminSections';
import {
  adminApi,
  approval,
  approvalsPage,
  capabilities,
} from './adminTestData';
import { GcaLicensePlugin } from './GcaLicensePlugin';

type Api = ReturnType<typeof adminApi>;

async function render(api: Api, url = '/', sections?: AdminSection[]) {
  await renderInTestApp(
    <TestApiProvider apis={[[gcaLicenseManagerApiRef, api]]}>
      <GcaLicensePlugin sections={sections} />
    </TestApiProvider>,
    { routeEntries: [url] },
  );
}

const administration = () =>
  screen.queryByRole('link', { name: 'Administration' });

const SECTIONS: AdminSection[] = [
  {
    id: 'codes',
    label: 'Codes',
    permission: 'gca.admin.allowlist.manage',
    render: () => <p>codes view</p>,
  },
  {
    id: 'journal',
    label: 'Journal',
    permission: 'gca.admin.audit.read',
    render: () => <p>journal view</p>,
  },
];

// Issue #90: one plugin page; the administration is a second view of it, shown to who may use it.
describe('the Administration entry', () => {
  // Issue #93: the escalated requests are a view of their own, under their permission.
  it('opens the escalated requests to who may decide on them', async () => {
    await render(
      adminApi({
        getCapabilities: jest.fn(async () =>
          capabilities({ permissions: ['gca.admin.approvals.manage'] }),
        ),
      }),
      '/?view=admin&section=requests',
    );
    expect(
      await screen.findByRole('link', { name: /^Escalated requests/ }),
    ).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByRole('listitem')).toHaveTextContent(
      'john.doe@example.com',
    );
    expect(screen.queryByRole('link', { name: 'Approved codes' })).toBeNull();
  });

  // Issue #138: how many wait, next to the name of the view.
  it('counts the waiting requests next to the name of the view', async () => {
    const api = adminApi({
      getCapabilities: jest.fn(async () =>
        capabilities({ permissions: ['gca.admin.approvals.manage'] }),
      ),
      listApprovals: jest.fn(async () =>
        approvalsPage([approval()], { total: 12 }),
      ),
    });
    await render(api, '/?view=admin&section=requests');
    expect(
      await screen.findByRole('link', { name: 'Escalated requests (12)' }),
    ).toBeInTheDocument();
    expect(api.listApprovals).toHaveBeenCalledWith({ limit: 1, offset: 0 });
  });

  it('counts again after a decision, and shows no count it cannot read', async () => {
    let waiting = 2;
    const api = adminApi({
      getCapabilities: jest.fn(async () =>
        capabilities({ permissions: ['gca.admin.approvals.manage'] }),
      ),
      listApprovals: jest.fn(async () => {
        if (waiting < 0) throw new GcaApiError('NETWORK', 'down');
        return approvalsPage([approval()], { total: waiting });
      }),
      rejectRequest: jest.fn(async () => {
        waiting = 1;
        return approval({ status: 'REJECTED' });
      }),
    });
    await render(api, '/?view=admin&section=requests&request=7');
    await screen.findByRole('link', { name: 'Escalated requests (2)' });
    fireEvent.click(await screen.findByRole('button', { name: 'Reject…' }));
    const dialog = screen.getByRole('alertdialog');
    const confirm = within(dialog).getByRole('button', {
      name: 'Reject the request',
    });
    await waitFor(() =>
      expect(confirm).not.toHaveAttribute('data-pending', 'true'),
    );
    fireEvent.change(
      within(dialog).getByLabelText(/Reason for the rejection/),
      {
        target: { value: 'no' },
      },
    );
    fireEvent.click(confirm);
    expect(
      await screen.findByRole('link', { name: 'Escalated requests (1)' }),
    ).toBeInTheDocument();
  });

  it('keeps the plain name when the count cannot be read', async () => {
    await render(
      adminApi({
        getCapabilities: jest.fn(async () =>
          capabilities({ permissions: ['gca.admin.approvals.manage'] }),
        ),
        listApprovals: jest.fn(async () => {
          throw new GcaApiError('NETWORK', 'down');
        }),
      }),
      '/?view=admin&section=requests',
    );
    await screen.findByRole('button', { name: 'Retry' });
    expect(
      screen.getByRole('link', { name: 'Escalated requests' }),
    ).toBeInTheDocument();
  });

  it('hides the escalated requests from who may not read them', async () => {
    const api = adminApi();
    await render(api, '/?view=admin&section=requests');
    expect(
      await screen.findByText('You do not have permission to open this view.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: /^Escalated requests/ }),
    ).toBeNull();
    expect(api.listApprovals).not.toHaveBeenCalled();
  });

  it('is offered to an administrator beside My license', async () => {
    await render(adminApi());
    expect(
      await screen.findByRole('link', { name: 'Administration' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'My license' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(
      screen.getByRole('heading', { name: 'My license' }),
    ).toBeInTheDocument();
  });

  it('is hidden without an administration permission', async () => {
    const api = adminApi({
      getCapabilities: jest.fn(async () => capabilities({ permissions: [] })),
    });
    await render(api);
    await screen.findByRole('heading', { name: 'My license' });
    expect(api.getCapabilities).toHaveBeenCalled();
    expect(administration()).toBeNull();
    expect(screen.queryByRole('link', { name: 'My license' })).toBeNull();
  });

  it('is hidden when the permissions only open views that do not exist yet', async () => {
    await render(
      adminApi({
        getCapabilities: jest.fn(async () =>
          capabilities({ permissions: ['gca.admin.licenses.manage'] }),
        ),
      }),
    );
    await screen.findByRole('heading', { name: 'My license' });
    expect(administration()).toBeNull();
  });

  it('offers the waiting list to who manages it', async () => {
    await render(
      adminApi({
        getCapabilities: jest.fn(async () =>
          capabilities({ permissions: ['gca.admin.queue.manage'] }),
        ),
      }),
      '/?view=admin',
    );
    expect(
      await screen.findByRole('heading', { name: 'Waiting list' }),
    ).toBeInTheDocument();
  });

  it('refuses a direct visit clearly, without calling any administration route', async () => {
    const api = adminApi({
      getCapabilities: jest.fn(async () => capabilities({ permissions: [] })),
    });
    await render(api, '/?view=admin&section=codes');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You do not have permission to administer licenses.',
    );
    expect(
      screen.getByRole('link', { name: 'Back to My license' }),
    ).toBeInTheDocument();
    expect(api.listCodes).not.toHaveBeenCalled();
  });

  it('opens from the link and shows the shadow badge of the capabilities', async () => {
    await render(
      adminApi({
        getCapabilities: jest.fn(async () =>
          capabilities({ shadowMode: true }),
        ),
      }),
    );
    fireEvent.click(
      await screen.findByRole('link', { name: 'Administration' }),
    );
    expect(
      await screen.findByRole('heading', { name: 'Administration' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Shadow mode')).toBeInTheDocument();
    expect(
      await screen.findByRole('rowheader', { name: 'eng1' }),
    ).toBeInTheDocument();
    // The view itself is told too: it says that its list is not simulated.
    expect(
      screen.getByText('Shadow mode is on, but this list is not simulated.'),
    ).toBeInTheDocument();
    expect(administration()).toHaveAttribute('aria-current', 'page');
  });

  it('shows no shadow badge when the plugin is live', async () => {
    await render(adminApi(), '/?view=admin');
    await screen.findByRole('rowheader', { name: 'eng1' });
    expect(screen.queryByText('Shadow mode')).toBeNull();
  });

  it('shows each view by its own permission', async () => {
    await render(
      adminApi({
        getCapabilities: jest.fn(async () =>
          capabilities({ permissions: ['gca.admin.audit.read'] }),
        ),
      }),
      '/?view=admin',
      SECTIONS,
    );
    expect(await screen.findByText('journal view')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Journal' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.queryByRole('link', { name: 'Codes' })).toBeNull();
  });

  it('switches between the views, and refuses one the user may not open', async () => {
    const both = capabilities({
      permissions: ['gca.admin.allowlist.manage', 'gca.admin.audit.read'],
    });
    await render(
      adminApi({ getCapabilities: jest.fn(async () => both) }),
      '/?view=admin',
      SECTIONS,
    );
    expect(await screen.findByText('codes view')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Journal' }));
    expect(await screen.findByText('journal view')).toBeInTheDocument();
  });

  it('refuses a view asked for without its permission', async () => {
    await render(adminApi(), '/?view=admin&section=journal', SECTIONS);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You do not have permission to open this view.',
    );
    expect(screen.queryByText('journal view')).toBeNull();
    expect(screen.getByRole('link', { name: 'Codes' })).toBeInTheDocument();
  });

  it('says it is loading, then shows an error with its code and retries', async () => {
    let fail = true;
    const api = adminApi({
      getCapabilities: jest.fn(async () => {
        if (fail) throw new GcaApiError('NETWORK', 'Failed to fetch');
        return capabilities();
      }),
    });
    await render(api, '/?view=admin');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('NETWORK');
    expect(alert).toHaveTextContent('Failed to fetch');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByRole('rowheader', { name: 'eng1' }),
    ).toBeInTheDocument();
  });

  it('is never a blank page while the permissions are being read', async () => {
    await render(
      adminApi({
        getCapabilities: jest.fn(() => new Promise<never>(() => {})),
      }),
      '/?view=admin',
    );
    expect(screen.getByText('Loading the administration…')).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('says the session expired on a 401, with the code', async () => {
    await render(
      adminApi({
        getCapabilities: jest.fn(async () => {
          throw new GcaApiError('HTTP_401', 'Unauthorized', 401);
        }),
      }),
      '/?view=admin',
    );
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Your session has expired');
    expect(alert).toHaveTextContent('HTTP_401');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  // The back button, or a link, can leave a view while its action runs: the outcome is not lost.
  it.each([
    ['done', 'Removed from the waiting list.'],
    ['unknown', 'We do not know whether it was done (HTTP_502).'],
  ])('tells the outcome of an action left behind (%s)', async (kind, said) => {
    let answer!: () => void;
    const api = adminApi({
      getCapabilities: jest.fn(async () =>
        capabilities({ permissions: ['gca.admin.queue.manage'] }),
      ),
      removeWaiting: jest.fn(
        () =>
          new Promise<CloseResult>((resolve, reject) => {
            answer = () =>
              kind === 'done'
                ? resolve({
                    outcome: 'CLOSED',
                    message: 'Removed from the waiting list.',
                  })
                : reject(new GcaApiError('HTTP_502', 'Bad Gateway', 502));
          }),
      ),
    });
    await render(api, '/?view=admin&section=waiting');
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Remove john.doe@example.com',
      }),
    );
    const dialog = within(screen.getByRole('alertdialog'));
    fireEvent.change(dialog.getByLabelText(/Reason for the removal/), {
      target: { value: 'x' },
    });
    fireEvent.click(
      dialog.getByRole('button', { name: 'Remove from the list' }),
    );
    fireEvent.click(
      screen.getByRole('link', { name: 'My license', hidden: true }),
    );
    await screen.findByRole('heading', { name: 'My license' });
    await act(async () => answer());
    expect(
      await screen.findByText(`Request of john.doe@example.com: ${said}`),
    ).toBeInTheDocument();
  });
});
