/**
 * The outcome of an action whose view was left before the answer (back button of the browser, or a link): it is told
 * above the page the user went to, until they go somewhere else.
 */
import { Alert, Box } from '@backstage/ui';
import {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useLocation } from 'react-router-dom';

export interface LeftOutcome {
  kind: 'success' | 'info' | 'danger';
  title: string;
  description?: string;
}

const Tell = createContext<(outcome: LeftOutcome) => void>(() => {});

export const useTellLeftOutcome = () => useContext(Tell);

export function LeftOutcomes(props: { children: ReactNode }) {
  const { search } = useLocation();
  const here = useRef(search);
  here.current = search;
  const [told, setTold] = useState<LeftOutcome & { at: string }>();
  const tell = useCallback(
    (outcome: LeftOutcome) => setTold({ ...outcome, at: here.current }),
    [],
  );
  useEffect(() => {
    setTold(current => (current?.at === search ? current : undefined));
  }, [search]);
  return (
    <Tell.Provider value={tell}>
      {told ? (
        <Box px="5" pt="4">
          <Alert
            role={told.kind === 'danger' ? 'alert' : 'status'}
            status={told.kind}
            icon
            title={told.title}
            description={told.description}
          />
        </Box>
      ) : null}
      {props.children}
    </Tell.Provider>
  );
}
