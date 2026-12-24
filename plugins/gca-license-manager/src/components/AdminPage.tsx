/**
 * The administration (issue #90): the frame of every admin view. It offers the views whose permission the user holds
 * and refuses the others in words; each route of the backend checks its permission whatever is shown here.
 */
import { Alert, Box, Container, Flex, Text } from '@backstage/ui';
import type { AdminCapabilities } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { ShadowModeBadge } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { AdminSection, allowedSections } from './adminSections';
import { ErrorText, READABLE_ERRORS } from './format';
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
    body = (
      <Text as="p" aria-busy="true">
        Loading the administration…
      </Text>
    );
  } else if (allowed.length === 0) {
    body = (
      <Flex direction="column" align="start" gap="3">
        <Alert
          role="alert"
          status="warning"
          icon
          title="You do not have permission to administer licenses. If you need it, ask a license administrator."
        />
        <ViewLink search="" current={false}>
          Back to My license
        </ViewLink>
      </Flex>
    );
  } else {
    body = (
      <>
        <Box as="nav" aria-label="Administration views">
          <Flex gap="2" style={{ flexWrap: 'wrap' }}>
            {allowed.map(s => (
              <ViewLink
                key={s.id}
                level="view"
                search={`?view=admin&section=${s.id}`}
                current={s.id === shown?.id}
              >
                {s.label}
              </ViewLink>
            ))}
          </Flex>
        </Box>
        {shown ? (
          shown.render(capabilities)
        ) : (
          <Alert
            role="alert"
            status="warning"
            icon
            title="You do not have permission to open this view."
          />
        )}
      </>
    );
  }

  return (
    <main>
      <Container pt="4" pb="6" style={READABLE_ERRORS}>
        <Flex direction="column" gap="4">
          <Flex
            align="center"
            justify="between"
            gap="3"
            style={{ flexWrap: 'wrap' }}
          >
            <Text as="h1" variant="title-medium" weight="bold">
              Administration
            </Text>
            {capabilities ? (
              <ShadowModeBadge shadowMode={capabilities.shadowMode} />
            ) : null}
          </Flex>
          {body}
        </Flex>
      </Container>
    </main>
  );
}
