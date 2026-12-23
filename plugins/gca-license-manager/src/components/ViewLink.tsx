import { Link } from 'react-router-dom';

/**
 * A link to another view of the plugin page. Views are told apart by the query only, so that they work wherever and
 * in whichever frontend system the page is mounted.
 */
export function ViewLink(props: {
  search: string;
  current: boolean;
  children: string;
}) {
  return (
    <Link
      to={{ search: props.search }}
      aria-current={props.current ? 'page' : undefined}
      style={{
        color: 'inherit',
        marginRight: 16,
        paddingBottom: 2,
        textDecoration: props.current ? 'none' : 'underline',
        fontWeight: props.current ? 700 : 400,
        borderBottom: props.current ? '3px solid currentColor' : 'none',
      }}
    >
      {props.children}
    </Link>
  );
}
