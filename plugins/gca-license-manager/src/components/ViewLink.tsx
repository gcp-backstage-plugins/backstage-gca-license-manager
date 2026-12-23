import { ButtonLink } from '@backstage/ui';
import { useLocation } from 'react-router-dom';

/**
 * A link to another view of the plugin page. Views are told apart by the query only, so that they work wherever and
 * in whichever frontend system the page is mounted.
 */
export function ViewLink(props: {
  search: string;
  current: boolean;
  /** How the current view stands out; a second level of views is quieter than the first. */
  level?: 'page' | 'view';
  children: string;
}) {
  const { pathname } = useLocation();
  const selected = props.level === 'view' ? 'secondary' : 'primary';
  return (
    <ButtonLink
      href={`${pathname}${props.search}`}
      size="small"
      variant={props.current ? selected : 'tertiary'}
      aria-current={props.current ? 'page' : undefined}
    >
      {props.children}
    </ButtonLink>
  );
}
