import { PageBlueprint } from '@backstage/frontend-plugin-api';
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { Route, Routes } from 'react-router-dom';
import { gcaLicenseManagerApiRef } from './api';
import { adminApi } from './components/adminTestData';

// Issue #90: the page each frontend system registers is the one that holds the administration view.
jest.mock('@backstage/frontend-plugin-api', () => {
  const actual = jest.requireActual('@backstage/frontend-plugin-api');
  return {
    ...actual,
    PageBlueprint: { make: jest.fn(o => actual.PageBlueprint.make(o)) },
  };
});

async function expectAdministration(element: ReactElement) {
  await renderInTestApp(
    <TestApiProvider apis={[[gcaLicenseManagerApiRef, adminApi()]]}>
      <Routes>
        <Route path="/gca-licenses" element={element} />
      </Routes>
    </TestApiProvider>,
    { routeEntries: ['/gca-licenses?view=admin'] },
  );
  expect(
    await screen.findByRole('rowheader', { name: 'eng1' }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole('heading', { name: 'Administration' }),
  ).toBeInTheDocument();
}

describe('the registered pages', () => {
  it('new frontend system: the page extension loads the plugin page', async () => {
    const { GCA_LICENSE_MANAGER_PATH } = require('./plugin');
    const { params } = jest.mocked(PageBlueprint.make).mock.calls[0][0] as any;
    expect(params.path).toBe(GCA_LICENSE_MANAGER_PATH);
    await expectAdministration(await params.loader());
  });

  it('legacy export: the routed page is the same', async () => {
    const { GcaLicenseManagerPage } = require('./plugin');
    await expectAdministration(<GcaLicenseManagerPage />);
  });
});
