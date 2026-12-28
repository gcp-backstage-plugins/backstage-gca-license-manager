/**
 * The codes approved automatically (spec §5.5, issue #90): the list with who added each one, adding several at once
 * and removing one after a confirmation that says who is concerned and that no license is removed.
 */
import { useApi } from '@backstage/core-plugin-api';
import {
  Alert,
  Box,
  Button,
  Card,
  CardBody,
  Cell,
  Column,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Flex,
  Row,
  TableBody,
  TableHeader,
  TableRoot,
  Text,
  TextAreaField,
  TextField,
} from '@backstage/ui';
import {
  AddCodesResult,
  AllowedCode,
  CODE_DESCRIPTION_MAX,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  EmptyState,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { gcaLicenseManagerApiRef } from '../api';
import { FieldAlert } from './FieldAlert';
import {
  changedNothing,
  day,
  errorText,
  ErrorText,
  plural,
  readAgain,
  ReadState,
} from './format';
import { LoadError } from './LoadError';
import { useAlertDialog } from './useAlertDialog';
import { CsvExport } from './CsvExport';
import { useExportUrl } from './useExportUrl';
import { useLoad } from './useLoad';

export const CODES_PAGE_SIZE = 25;

/** The export of the codes takes no filter. */
const NO_FILTER = {};

const SIMULATOR = 'system:simulator';

/** A code or a description of one long word wraps instead of pushing *Remove* off the screen. */
const WRAPPED = { overflowWrap: 'anywhere' } as const;
const CODE = { ...WRAPPED, minWidth: '6rem', maxWidth: '14rem' };
const DESCRIPTION = { ...WRAPPED, minWidth: '10rem', maxWidth: '24rem' };

const concerned = (licenses: number, requests: number) =>
  `${plural(licenses, 'active license')} and ${plural(
    requests,
    'waiting request',
  )}`;

function addError(error: ErrorText, description: string): string {
  const invalid = error.details?.invalid;
  if (Array.isArray(invalid))
    return `Nothing was added. These codes are not valid: ${invalid.join(
      ', ',
    )} (${error.code})`;
  // The server's words for this one are those of its validator.
  if (
    error.details?.field === 'description' &&
    description.length > CODE_DESCRIPTION_MAX
  )
    return `Nothing was added. The description is too long: ${CODE_DESCRIPTION_MAX} characters at most (${error.code})`;
  return `${error.message} (${error.code})`;
}

/** Paste several codes; the answer says what became of each, or names those that are not valid. */
function AddCodes(props: {
  codeLabel: string;
  /** A call of the view runs: every control waits for it. */
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onStart: () => void;
  /** The list is to be read again: codes were added, or nothing says whether they were. */
  onAdded: () => void;
  /** Where the read of the list stands. */
  list: ReadState;
}) {
  const { busy, setBusy } = props;
  const api = useApi(gcaLicenseManagerApiRef);
  const [codes, setCodes] = useState('');
  const [description, setDescription] = useState('');
  const [result, setResult] = useState<AddCodesResult>();
  const [error, setError] = useState<ErrorText>();
  const field = error?.details?.field;
  const codesRef = useRef<HTMLDivElement>(null);
  const descriptionRef = useRef<HTMLDivElement>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  // Once the controls are enabled again: the answer, or the field to correct, takes the focus. Only once: the
  // controls are also disabled and enabled by the calls of the rest of the view.
  const answered = useRef(false);
  useEffect(() => {
    if (busy || !answered.current) return;
    answered.current = false;
    if (field === 'codes') codesRef.current?.querySelector('textarea')?.focus();
    else if (field === 'description')
      descriptionRef.current?.querySelector('input')?.focus();
    else answerRef.current?.focus();
  }, [busy, field, result, error]);

  const submit = async () => {
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    props.onStart();
    try {
      setResult(await api.addCodes({ codes, description }));
      setCodes('');
      setDescription('');
      props.onAdded();
    } catch (e) {
      const failure = errorText(e);
      setError(failure);
      if (!changedNothing(failure)) props.onAdded();
    } finally {
      answered.current = true;
      setBusy(false);
    }
  };

  const failedElsewhere = error && field !== 'codes' && field !== 'description';
  return (
    <Flex direction="column" gap="3">
      <Card>
        <CardBody>
          <form
            aria-label="Add codes"
            onSubmit={e => {
              e.preventDefault();
              submit();
            }}
          >
            <Flex direction="column" gap="3" style={{ maxWidth: 560 }}>
              <TextAreaField
                ref={codesRef}
                label={`${props.codeLabel} values to add`}
                description="Paste one or several, separated by spaces, commas, semicolons or new lines."
                rows={3}
                value={codes}
                onChange={setCodes}
                isDisabled={busy}
                isInvalid={field === 'codes'}
                validationBehavior="aria"
                aria-describedby={
                  field === 'codes' ? 'gca-codes-error' : undefined
                }
              />
              {field === 'codes' ? (
                <FieldAlert id="gca-codes-error">
                  {addError(error!, description)}
                </FieldAlert>
              ) : null}
              <TextField
                ref={descriptionRef}
                label="Description (optional)"
                value={description}
                onChange={setDescription}
                isDisabled={busy}
                isInvalid={field === 'description'}
                validationBehavior="aria"
                aria-describedby={
                  field === 'description' ? 'gca-description-error' : undefined
                }
              />
              {field === 'description' ? (
                <FieldAlert id="gca-description-error">
                  {addError(error!, description)}
                </FieldAlert>
              ) : null}
              <Flex>
                <Button type="submit" isDisabled={busy}>
                  Add
                </Button>
              </Flex>
            </Flex>
          </form>
        </CardBody>
      </Card>
      {failedElsewhere ? (
        <Alert
          role="alert"
          status="danger"
          icon
          tabIndex={-1}
          ref={answerRef}
          title={
            changedNothing(error)
              ? `The codes were not added (${error.code}): ${error.message}`
              : `We do not know whether the codes were added (${error.code}).`
          }
          description={
            changedNothing(error) ? undefined : readAgain(props.list)
          }
          customActions={
            <Button
              size="small"
              variant="secondary"
              isDisabled={busy}
              onPress={submit}
            >
              Retry
            </Button>
          }
        />
      ) : null}
      {result ? (
        <Alert
          role="status"
          status="success"
          aria-label="Result of the addition"
          tabIndex={-1}
          ref={answerRef}
          // Many codes scroll here, not the list off the page.
          style={{ maxHeight: '12rem', overflowY: 'auto' }}
          description={
            <Box as="ul" m="0" pl="4">
              {result.added.map(c => (
                <li key={c}>{c}: added</li>
              ))}
              {result.existing.map(c => (
                <li key={c}>{c}: already in the list, left unchanged</li>
              ))}
            </Box>
          }
        />
      ) : null}
    </Flex>
  );
}

/** Asked before a removal: who the code concerns, and what removing it does and does not do. */
function ConfirmRemoval(props: {
  item: AllowedCode;
  /** The page of the list the code is on. */
  offset: number;
  busy: boolean;
  error: ErrorText | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { busy, error, offset } = props;
  const api = useApi(gcaLicenseManagerApiRef);
  // The list may have been read long ago: the counts are read again. A failed read leaves those of the list.
  const [item, setItem] = useState(props.item);
  useEffect(() => {
    let open = true;
    api.listCodes({ limit: CODES_PAGE_SIZE, offset }).then(
      page => {
        const now = page.items.find(c => c.code === props.item.code);
        if (open && now) setItem(now);
      },
      () => {},
    );
    return () => {
      open = false;
    };
  }, [api, offset, props.item.code]);

  const body = useAlertDialog('gca-remove-text');
  const failure = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!busy && error) failure.current?.focus();
  }, [busy, error]);
  return (
    <Dialog
      isOpen
      onOpenChange={open => {
        if (!open && !busy) props.onCancel();
      }}
      isDismissable={false}
      isKeyboardDismissDisabled={busy}
      width={520}
    >
      <DialogHeader>
        <span style={{ overflowWrap: 'anywhere' }}>
          Remove the code {item.code}?
        </span>
      </DialogHeader>
      <DialogBody ref={body}>
        <Flex direction="column" gap="3">
          <div id="gca-remove-text">
            <Text as="p">
              <strong>No license is removed.</strong> This code now concerns{' '}
              {concerned(item.activeLicenses, item.waitingRequests)}.
            </Text>
            <Box as="ul" mb="0" pl="4">
              <li>
                <Text>
                  New requests with this code are no longer approved
                  automatically.
                </Text>
              </li>
              <li>
                <Text>
                  License holders are marked as not eligible at their next
                  directory check, except licenses reserved by an administrator.
                </Text>
              </li>
              <li>
                <Text>
                  Waiting requests keep their place. They, and requests already
                  validated but not submitted, are served as checked. A live
                  plugin checks again those that no real directory checked and
                  no administrator approved.
                </Text>
              </li>
            </Box>
          </div>
          {error ? (
            <Alert
              role="alert"
              status="danger"
              icon
              tabIndex={-1}
              ref={failure}
              title={`The code was not removed (${error.code}): ${error.message}`}
            />
          ) : null}
        </Flex>
      </DialogBody>
      <DialogFooter>
        {/* The least destructive action takes the focus (WAI-ARIA alert dialog pattern). */}
        <Button
          variant="secondary"
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          isDisabled={busy}
          onPress={props.onCancel}
        >
          Cancel
        </Button>
        <Button destructive isDisabled={busy} onPress={props.onConfirm}>
          {error ? 'Retry' : 'Remove the code'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function CodesView(props: { codeLabel: string; shadowMode: boolean }) {
  const api = useApi(gcaLicenseManagerApiRef);
  const [offset, setOffset] = useState(0);
  const read = useCallback(
    () => api.listCodes({ limit: CODES_PAGE_SIZE, offset }),
    [api, offset],
  );
  const { data, error, stale, reload } = useLoad(read);
  const exportUrl = useCallback(() => api.codesExportUrl(), [api]);
  const csvUrl = useExportUrl(exportUrl, NO_FILTER);
  let listState: ReadState = 'read';
  if (stale || (!data && !error)) listState = 'reading';
  else if (error) listState = 'failed';
  const [confirming, setConfirming] = useState<AllowedCode>();
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState<ErrorText>();
  const [notice, setNotice] = useState<string>();
  /** A removal whose answer says nothing: the code and the error code. */
  const [unknown, setUnknown] = useState<{ name: string; code: string }>();
  const unknownRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (unknown) unknownRef.current?.focus();
  }, [unknown]);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const cancelled = useRef(false);
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);
  useEffect(() => {
    if (confirming || !cancelled.current) return;
    cancelled.current = false;
    trigger.current?.focus();
  }, [confirming]);
  // Paging or reading again disables or removes the button pressed: the position in the list takes the focus.
  const position = useRef<HTMLParagraphElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current || !data?.items.length) return;
    moved.current = false;
    position.current?.focus();
  }, [data]);
  // The last codes of the last page are gone: show the page before.
  useEffect(() => {
    if (data && data.offset > 0 && data.items.length === 0)
      setOffset(Math.max(0, data.offset - CODES_PAGE_SIZE));
  }, [data]);

  const close = () => {
    cancelled.current = true;
    setConfirming(undefined);
    setRemoveError(undefined);
  };

  const page = (to: number) => {
    moved.current = true;
    setOffset(to);
  };

  const remove = async (name: string) => {
    setBusy(true);
    setRemoveError(undefined);
    setNotice(undefined);
    setUnknown(undefined);
    try {
      const { removed } = await api.removeCodes([name]);
      const gone = removed.find(r => r.code === name);
      setConfirming(undefined);
      setNotice(
        gone
          ? `Code ${name} removed. No license was removed. Concerned: ${concerned(
              gone.activeLicenses,
              gone.waitingRequests,
            )}.`
          : `Code ${name} was no longer in the list.`,
      );
      await reload();
    } catch (e) {
      const failure = errorText(e);
      if (changedNothing(failure)) setRemoveError(failure);
      else {
        setConfirming(undefined);
        setUnknown({ name, code: failure.code });
        await reload();
      }
    } finally {
      setBusy(false);
    }
  };

  // What a failed read leaves is shown, told as read earlier, and nothing is removed from it.
  const codes = !stale || error ? data : undefined;
  let list;
  if (!codes) {
    list = error ? null : (
      <Text as="p" aria-busy="true">
        {data ? 'Reading the codes again…' : 'Loading the codes…'}
      </Text>
    );
  } else if (codes.total === 0) {
    list = (
      <EmptyState
        title="No code yet"
        description="Add codes above: until then, no request is approved automatically."
      />
    );
  } else {
    list = (
      <Flex direction="column" gap="2">
        <Text as="p" id="gca-codes-keys" variant="body-small" color="secondary">
          With the keyboard: Tab into the table, then use the arrow keys to
          reach Remove.
        </Text>
        <Box style={{ overflowX: 'auto' }}>
          <TableRoot
            aria-label="Authorized codes"
            aria-describedby="gca-codes-keys"
            style={{ tableLayout: 'auto' }}
          >
            <TableHeader>
              {[
                props.codeLabel,
                'Description',
                'Added by',
                'Added on',
                'Active licenses',
                'Waiting requests',
                'Actions',
              ].map((h, i) => (
                <Column key={h} id={h} isRowHeader={i === 0}>
                  {h}
                </Column>
              ))}
            </TableHeader>
            <TableBody>
              {codes.items.map(item => (
                <Row key={item.code} id={item.code}>
                  <Cell>
                    <Box style={CODE}>
                      <Text weight="bold">{item.code}</Text>
                    </Box>
                  </Cell>
                  <Cell>
                    <Box style={DESCRIPTION}>
                      <Text>{item.description}</Text>
                      {item.ignored ? (
                        <Flex direction="column" align="start" gap="1">
                          <StatusChip status="amber" label="Not counted" />
                          <Text variant="body-small" color="secondary">
                            added by the simulator: add it again to make it
                            count
                          </Text>
                        </Flex>
                      ) : null}
                    </Box>
                  </Cell>
                  <Cell>
                    <Text>
                      {item.addedBy === SIMULATOR ? 'Simulator' : item.addedBy}
                    </Text>
                  </Cell>
                  <Cell>
                    <Text style={{ whiteSpace: 'nowrap' }}>
                      {day(item.addedAt)}
                    </Text>
                  </Cell>
                  <Cell>
                    <Text>{item.activeLicenses}</Text>
                  </Cell>
                  <Cell>
                    <Text>{item.waitingRequests}</Text>
                  </Cell>
                  <Cell>
                    <Button
                      size="small"
                      variant="secondary"
                      aria-label={`Remove code ${item.code}`}
                      isDisabled={busy || !!error}
                      onPress={e => {
                        trigger.current = e.target as HTMLButtonElement;
                        setNotice(undefined);
                        setRemoveError(undefined);
                        setUnknown(undefined);
                        setConfirming(item);
                      }}
                    >
                      Remove
                    </Button>
                  </Cell>
                </Row>
              ))}
            </TableBody>
          </TableRoot>
        </Box>
        <Flex
          align="center"
          justify="between"
          gap="3"
          style={{ flexWrap: 'wrap' }}
        >
          <Text
            as="p"
            color="secondary"
            ref={position}
            tabIndex={-1}
            aria-live="polite"
          >
            {`Codes ${codes.offset + 1} to ${
              codes.offset + codes.items.length
            } of ${codes.total}`}
          </Text>
          <Flex gap="2">
            <Button
              size="small"
              variant="secondary"
              isDisabled={busy || codes.offset === 0}
              onPress={() => page(Math.max(0, codes.offset - CODES_PAGE_SIZE))}
            >
              Previous page
            </Button>
            <Button
              size="small"
              variant="secondary"
              isDisabled={
                busy || codes.offset + codes.items.length >= codes.total
              }
              onPress={() => page(codes.offset + CODES_PAGE_SIZE)}
            >
              Next page
            </Button>
          </Flex>
        </Flex>
      </Flex>
    );
  }

  return (
    <section aria-labelledby="gca-codes-title">
      <Flex direction="column" gap="4">
        <Flex direction="column" gap="1">
          <Text
            as="h2"
            id="gca-codes-title"
            variant="title-x-small"
            weight="bold"
          >
            Codes approved automatically
          </Text>
          <Text as="p" color="secondary">
            A request from an active account whose {props.codeLabel} is in this
            list can be approved without an administrator.
          </Text>
        </Flex>
        {props.shadowMode ? (
          <Alert
            role="note"
            status="info"
            icon
            title="Shadow mode is on, but this list is not simulated."
            description="Codes added or removed here are changed for real, at once."
          />
        ) : null}
        {data?.noUsableCode ? (
          <Alert
            role="note"
            status="warning"
            icon
            title="No code in this list counts: no request is approved automatically."
            description="Add at least one code."
          />
        ) : null}
        <AddCodes
          codeLabel={props.codeLabel}
          busy={busy}
          setBusy={setBusy}
          list={listState}
          onStart={() => {
            setUnknown(undefined);
            setNotice(undefined);
            setConfirming(undefined);
          }}
          onAdded={reload}
        />
        {notice ? (
          <Alert
            role="status"
            status="success"
            icon
            tabIndex={-1}
            ref={noticeRef}
            title={notice}
          />
        ) : null}
        {unknown ? (
          <Alert
            role="alert"
            status="danger"
            icon
            tabIndex={-1}
            ref={unknownRef}
            title={`We do not know whether the code ${unknown.name} was removed (${unknown.code}).`}
            description={readAgain(listState)}
          />
        ) : null}
        {/* Above the list, so that it stays, with what it says of a failure, while a page loads. */}
        <Flex
          align="end"
          justify="between"
          gap="3"
          style={{ flexWrap: 'wrap' }}
        >
          <Text as="p" variant="body-large" weight="bold">
            Authorized codes
          </Text>
          {csvUrl ? (
            <CsvExport url={csvUrl} filename="gca-approved-codes.csv" />
          ) : null}
        </Flex>
        {error ? (
          <LoadError
            what="The codes"
            error={error}
            old={!!codes}
            retrying={stale}
            takeFocus={moved.current}
            onRetry={() => {
              moved.current = true;
              reload();
            }}
          />
        ) : null}
        {list}
      </Flex>
      {confirming ? (
        <ConfirmRemoval
          item={confirming}
          offset={offset}
          busy={busy}
          error={removeError}
          onConfirm={() => remove(confirming.code)}
          onCancel={close}
        />
      ) : null}
    </section>
  );
}
