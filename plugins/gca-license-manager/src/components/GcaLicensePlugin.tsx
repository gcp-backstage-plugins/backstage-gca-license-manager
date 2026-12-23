/**
 * The page of the plugin in both frontend systems: *My license* for everybody, and the administration
 * (`?view=admin`) for those who hold a permission of one of its views. The entry is not shown to the others, and a
 * direct visit tells them why.
 */
import { useApi } from '@backstage/core-plugin-api';
import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { gcaLicenseManagerApiRef } from '../api';
import { AdminPage } from './AdminPage';
import { ADMIN_SECTIONS, AdminSection, allowedSections } from './adminSections';
import { MyLicensePage } from './MyLicensePage';
import { useLoad } from './useLoad';
import { ViewLink } from './ViewLink';

export function GcaLicensePlugin(props: { sections?: AdminSection[] }) {
  const sections = props.sections ?? ADMIN_SECTIONS;
  const api = useApi(gcaLicenseManagerApiRef);
  const [params] = useSearchParams();
  const admin = params.get('view') === 'admin';
  const read = useCallback(() => api.getCapabilities(), [api]);
  const { data, error, reload } = useLoad(read);
  return (
    <>
      {allowedSections(sections, data).length > 0 ? (
        <nav aria-label="License pages" style={{ padding: '16px 24px 0' }}>
          <ViewLink search="" current={!admin}>
            My license
          </ViewLink>
          <ViewLink search="?view=admin" current={admin}>
            Administration
          </ViewLink>
        </nav>
      ) : null}
      {admin ? (
        <AdminPage
          capabilities={data}
          error={error}
          onRetry={reload}
          sections={sections}
          section={params.get('section')}
        />
      ) : (
        <MyLicensePage />
      )}
    </>
  );
}
