/**
 * The administration (issue #90): the frame of every admin view. It offers the views whose permission the user holds
 * and refuses the others in words; each route of the backend checks its permission whatever is shown here.
 */
import type { AdminCapabilities } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { ShadowModeBadge } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { AdminSection, allowedSections } from './adminSections';
import type { ErrorText } from './format';
import { LoadError } from './LoadError';
import { ViewLink } from './ViewLink';

export function AdminPage(props: {
  capabilities: AdminCapabilities | undefined;
  error: ErrorText | undefined;
  onRetry: () => void;
  sections: AdminSection[];
  /** The view asked for in the address, if any. */
  section: string | null;
}) {
  const { capabilities, error, sections, section } = props;
  const allowed = allowedSections(sections, capabilities);
  const shown = section ? allowed.find(s => s.id === section) : allowed[0];

  let body;
  if (error) {
    body = (
      <LoadError
        what="Your administration rights"
        error={error}
        onRetry={props.onRetry}
      />
    );
  } else if (!capabilities) {
    body = <p aria-busy="true">Loading the administration…</p>;
  } else if (allowed.length === 0) {
    body = (
      <>
        <p role="alert">
          You do not have permission to administer licenses. If you need it, ask
          a license administrator.
        </p>
        <ViewLink search="" current={false}>
          Back to My license
        </ViewLink>
      </>
    );
  } else {
    body = (
      <>
        <nav aria-label="Administration views" style={{ marginBottom: 16 }}>
          {allowed.map(s => (
            <ViewLink
              key={s.id}
              search={`?view=admin&section=${s.id}`}
              current={s.id === shown?.id}
            >
              {s.label}
            </ViewLink>
          ))}
        </nav>
        {shown ? (
          shown.render(capabilities)
        ) : (
          <p role="alert">You do not have permission to open this view.</p>
        )}
      </>
    );
  }

  return (
    <main style={{ padding: '0 24px 24px' }}>
      <header>
        <h1>Administration</h1>
        {capabilities ? (
          <div style={{ marginBottom: 16 }}>
            <ShadowModeBadge shadowMode={capabilities.shadowMode} />
          </div>
        ) : null}
      </header>
      {body}
    </main>
  );
}
