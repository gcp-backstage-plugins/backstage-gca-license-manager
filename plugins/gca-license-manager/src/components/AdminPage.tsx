/**
 * The administration (issue #90): the frame of every admin view. It offers the views whose permission the user holds
 * and refuses the others in words; each route of the backend checks its permission whatever is shown here.
 */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Box, Container, Flex, Text } from '@backstage/ui';
import type { AdminCapabilities } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { ShadowModeBadge } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { useCallback, useEffect, useState } from 'react';
import { gcaLicenseManagerApiRef } from '../api';
import { AdminSection, allowedSections } from './adminSections';
import { ErrorText, READABLE_ERRORS } from './format';
import { LoadError } from './LoadError';
import { useLoad } from './useLoad';
import { ViewLink } from './ViewLink';

/** The link of one view, with its count when it has one that can be read; `counted` asks for it again. */
function SectionLink(props: {
  section: AdminSection;
  current: boolean;
  counted: number;
}) {
  const { section, current, counted } = props;
  const api = useApi(gcaLicenseManagerApiRef);
  const read = useCallback(
    async () => section.count?.(api),
    // Read again when the view says so.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, section.count, counted],
  );
  const { data, error } = useLoad(read);
  // While it is read again the former count stays; a failed read shows none.
  const [count, setCount] = useState<number>();
  useEffect(() => {
    if (data !== undefined || error) setCount(data);
  }, [data, error]);
  return (
    <ViewLink
      level="view"
      search={`?view=admin&section=${section.id}`}
      current={current}
    >
      {count === undefined ? section.label : `${section.label} (${count})`}
    </ViewLink>
  );
}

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
  const [counted, setCounted] = useState(0);
  const recount = useCallback(() => setCounted(n => n + 1), []);

  let body;
  if (!capabilities) {
    body = error ? null : (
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
              <SectionLink
                key={s.id}
                section={s}
                current={s.id === shown?.id}
                counted={counted}
              />
            ))}
          </Flex>
        </Box>
        {shown ? (
          shown.render(capabilities, recount)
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
          {error ? (
            <LoadError
              what="Your administration rights"
              error={error}
              old={!!capabilities}
              onRetry={props.onRetry}
            />
          ) : null}
          {body}
        </Flex>
      </Container>
    </main>
  );
}
