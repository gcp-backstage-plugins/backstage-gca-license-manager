/**
 * The codes approved automatically (spec §5.5, issue #90): the list with who added each one, adding several at once
 * and removing one after a confirmation that says who is concerned and that no license is removed.
 */
import { useApi } from '@backstage/core-plugin-api';
import type {
  AddCodesResult,
  AllowedCode,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  EmptyState,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import {
  CSSProperties,
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { gcaLicenseManagerApiRef } from '../api';
import { day, errorText, ErrorText, plural } from './format';
import { LoadError } from './LoadError';
import { useLoad } from './useLoad';

export const CODES_PAGE_SIZE = 25;

const SIMULATOR = 'system:simulator';

const CELL: CSSProperties = {
  textAlign: 'left',
  padding: '6px 12px 6px 0',
  borderBottom: '1px solid rgba(128, 128, 128, 0.4)',
  verticalAlign: 'top',
};
const BOX: CSSProperties = {
  border: '2px solid currentColor',
  borderRadius: 8,
  padding: '4px 16px 12px',
  margin: '12px 0',
};
const FIELD: CSSProperties = {
  display: 'block',
  width: '100%',
  maxWidth: 480,
  margin: '4px 0',
  font: 'inherit',
};
const PLAIN: CSSProperties = {
  border: 0,
  margin: 0,
  padding: 0,
  minWidth: 0,
};

const concerned = (licenses: number, requests: number) =>
  `${plural(licenses, 'active license')} and ${plural(
    requests,
    'waiting request',
  )}`;

function addError(error: ErrorText): string {
  const invalid = error.details?.invalid;
  return Array.isArray(invalid)
    ? `Nothing was added. These codes are not valid: ${invalid.join(', ')} (${
        error.code
      })`
    : `${error.message} (${error.code})`;
}

/** Paste several codes; the answer says what became of each, or names those that are not valid. */
function AddCodes(props: {
  codeLabel: string;
  /** A call of the view runs: every control waits for it. */
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onStart: () => void;
  onAdded: () => void;
}) {
  const { busy, setBusy } = props;
  const api = useApi(gcaLicenseManagerApiRef);
  const [codes, setCodes] = useState('');
  const [description, setDescription] = useState('');
  const [result, setResult] = useState<AddCodesResult>();
  const [error, setError] = useState<ErrorText>();
  const field = error?.details?.field;
  const codesRef = useRef<HTMLTextAreaElement>(null);
  const descriptionRef = useRef<HTMLInputElement>(null);
  const answerRef = useRef<HTMLDivElement>(null);
  // Once the controls are enabled again: the answer, or the field to correct, takes the focus. Only once: the
  // controls are also disabled and enabled by the calls of the rest of the view.
  const answered = useRef(false);
  useEffect(() => {
    if (busy || !answered.current) return;
    answered.current = false;
    if (field === 'codes') codesRef.current?.focus();
    else if (field === 'description') descriptionRef.current?.focus();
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
      setError(errorText(e));
    } finally {
      answered.current = true;
      setBusy(false);
    }
  };

  const failedElsewhere = error && field !== 'codes' && field !== 'description';
  return (
    <form
      aria-label="Add codes"
      onSubmit={e => {
        e.preventDefault();
        submit();
      }}
    >
      <fieldset disabled={busy} style={PLAIN}>
        <label htmlFor="gca-codes">{props.codeLabel} values to add</label>
        <div id="gca-codes-hint">
          Paste one or several, separated by spaces, commas, semicolons or new
          lines.
        </div>
        <textarea
          id="gca-codes"
          ref={codesRef}
          rows={3}
          style={FIELD}
          value={codes}
          aria-invalid={field === 'codes'}
          aria-describedby={`gca-codes-hint${
            field === 'codes' ? ' gca-codes-error' : ''
          }`}
          onChange={e => setCodes(e.target.value)}
        />
        {field === 'codes' ? (
          <p id="gca-codes-error" role="alert">
            <strong>{addError(error!)}</strong>
          </p>
        ) : null}
        <label htmlFor="gca-code-description">Description (optional)</label>
        <input
          id="gca-code-description"
          ref={descriptionRef}
          type="text"
          style={FIELD}
          value={description}
          aria-invalid={field === 'description'}
          aria-describedby={
            field === 'description' ? 'gca-description-error' : undefined
          }
          onChange={e => setDescription(e.target.value)}
        />
        {field === 'description' ? (
          <p id="gca-description-error" role="alert">
            <strong>{addError(error!)}</strong>
          </p>
        ) : null}
        <button type="submit">Add</button>
      </fieldset>
      {failedElsewhere ? (
        <div role="alert" tabIndex={-1} ref={answerRef}>
          <p>
            The codes were not added ({error.code}): {error.message}
          </p>
          <button type="button" disabled={busy} onClick={submit}>
            Retry
          </button>
        </div>
      ) : null}
      {result ? (
        <div
          role="status"
          aria-label="Result of the addition"
          tabIndex={-1}
          ref={answerRef}
        >
          <ul>
            {result.added.map(c => (
              <li key={c}>{c}: added</li>
            ))}
            {result.existing.map(c => (
              <li key={c}>{c}: already in the list, left unchanged</li>
            ))}
          </ul>
        </div>
      ) : null}
    </form>
  );
}

/** Asked before a removal: who the code concerns, and what removing it does and does not do. */
function ConfirmRemoval(props: {
  item: AllowedCode;
  busy: boolean;
  error: ErrorText | undefined;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { item, busy, error } = props;
  const cancel = useRef<HTMLButtonElement>(null);
  const failure = useRef<HTMLParagraphElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  useEffect(() => {
    if (!busy && error) failure.current?.focus();
  }, [busy, error]);
  return (
    // Escape closes a dialog (WAI-ARIA dialog pattern); the rule counts alertdialog as non-interactive.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="alertdialog"
      aria-labelledby="gca-remove-title"
      aria-describedby="gca-remove-text"
      style={BOX}
      onKeyDown={e => {
        if (e.key === 'Escape' && !busy) props.onCancel();
      }}
    >
      <h3 id="gca-remove-title">Remove the code {item.code}?</h3>
      <div id="gca-remove-text">
        <p>
          <strong>No license is removed.</strong> This code now concerns{' '}
          {concerned(item.activeLicenses, item.waitingRequests)}.
        </p>
        <ul>
          <li>
            New requests with this code are no longer approved automatically.
          </li>
          <li>
            License holders are marked as not eligible at their next directory
            check, except licenses reserved by an administrator.
          </li>
          <li>
            Waiting requests keep their place. They, and requests already
            validated but not submitted, are served as checked.
          </li>
        </ul>
      </div>
      {error ? (
        <p role="alert" tabIndex={-1} ref={failure}>
          The code was not removed ({error.code}): {error.message}
        </p>
      ) : null}
      <button type="button" ref={cancel} onClick={props.onCancel}>
        Cancel
      </button>{' '}
      <button type="button" onClick={props.onConfirm}>
        {error ? 'Retry' : 'Remove the code'}
      </button>
    </div>
  );
}

export function CodesView(props: { codeLabel: string }) {
  const api = useApi(gcaLicenseManagerApiRef);
  const [offset, setOffset] = useState(0);
  const read = useCallback(
    () => api.listCodes({ limit: CODES_PAGE_SIZE, offset }),
    [api, offset],
  );
  const { data, error, reload } = useLoad(read);
  const [confirming, setConfirming] = useState<AllowedCode>();
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState<ErrorText>();
  const [notice, setNotice] = useState<string>();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);
  // The last codes of the last page are gone: show the page before.
  useEffect(() => {
    if (data && data.offset > 0 && data.items.length === 0)
      setOffset(Math.max(0, data.offset - CODES_PAGE_SIZE));
  }, [data]);

  const close = () => {
    setConfirming(undefined);
    setRemoveError(undefined);
    trigger.current?.focus();
  };

  const remove = async (name: string) => {
    setBusy(true);
    setRemoveError(undefined);
    setNotice(undefined);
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
      setRemoveError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  let list;
  if (error) {
    list = <LoadError what="The codes" error={error} onRetry={reload} />;
  } else if (!data) {
    list = <p aria-busy="true">Loading the codes…</p>;
  } else if (data.total === 0) {
    list = (
      <EmptyState
        title="No code yet"
        description="Add codes above: until then, no request is approved automatically."
      />
    );
  } else {
    list = (
      <>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%' }}>
            <caption style={{ textAlign: 'left' }}>Authorized codes</caption>
            <thead>
              <tr>
                {[
                  props.codeLabel,
                  'Description',
                  'Added by',
                  'Added on',
                  'Active licenses',
                  'Waiting requests',
                  'Actions',
                ].map(h => (
                  <th key={h} scope="col" style={CELL}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.items.map(item => (
                <Fragment key={item.code}>
                  <tr>
                    <td style={CELL}>{item.code}</td>
                    <td style={CELL}>
                      {item.description}
                      {item.ignored ? (
                        <div>
                          <StatusChip status="amber" label="Not counted" />{' '}
                          added by the simulator: add it again to make it count
                        </div>
                      ) : null}
                    </td>
                    <td style={CELL}>
                      {item.addedBy === SIMULATOR ? 'Simulator' : item.addedBy}
                    </td>
                    <td style={{ ...CELL, whiteSpace: 'nowrap' }}>
                      {day(item.addedAt)}
                    </td>
                    <td style={CELL}>{item.activeLicenses}</td>
                    <td style={CELL}>{item.waitingRequests}</td>
                    <td style={CELL}>
                      <button
                        type="button"
                        aria-label={`Remove code ${item.code}`}
                        disabled={busy}
                        onClick={e => {
                          trigger.current = e.currentTarget;
                          setNotice(undefined);
                          setRemoveError(undefined);
                          setConfirming(item);
                        }}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                  {confirming?.code === item.code ? (
                    <tr>
                      <td colSpan={7}>
                        <fieldset disabled={busy} style={PLAIN}>
                          <ConfirmRemoval
                            item={confirming}
                            busy={busy}
                            error={removeError}
                            onConfirm={() => remove(item.code)}
                            onCancel={close}
                          />
                        </fieldset>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          Codes {data.offset + 1} to {data.offset + data.items.length} of{' '}
          {data.total}
        </p>
        <button
          type="button"
          disabled={busy || data.offset === 0}
          onClick={() => {
            setConfirming(undefined);
            setOffset(Math.max(0, data.offset - CODES_PAGE_SIZE));
          }}
        >
          Previous page
        </button>{' '}
        <button
          type="button"
          disabled={busy || data.offset + data.items.length >= data.total}
          onClick={() => {
            setConfirming(undefined);
            setOffset(data.offset + CODES_PAGE_SIZE);
          }}
        >
          Next page
        </button>
      </>
    );
  }

  return (
    <section aria-labelledby="gca-codes-title">
      <h2 id="gca-codes-title">Codes approved automatically</h2>
      <p>
        A request from an active account whose {props.codeLabel} is in this list
        can be approved without an administrator.
      </p>
      {data?.noUsableCode ? (
        <p role="note" style={BOX}>
          <strong>
            No code in this list counts: no request is approved automatically.
          </strong>{' '}
          Add at least one code.
        </p>
      ) : null}
      <AddCodes
        codeLabel={props.codeLabel}
        busy={busy}
        setBusy={setBusy}
        onStart={() => {
          setNotice(undefined);
          setConfirming(undefined);
        }}
        onAdded={reload}
      />
      {notice ? (
        <p role="status" tabIndex={-1} ref={noticeRef}>
          {notice}
        </p>
      ) : null}
      {list}
    </section>
  );
}
