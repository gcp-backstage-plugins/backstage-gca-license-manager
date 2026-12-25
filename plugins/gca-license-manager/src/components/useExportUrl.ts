import { useEffect, useState } from 'react';

/** The address of the export of the filters shown, never of earlier ones; `undefined` until it is known. */
export function useExportUrl<Q extends object>(
  exportUrl: (query: Q) => Promise<string>,
  query: Q,
): string | undefined {
  const [exported, setExported] = useState<{ of: object; url: string }>();
  useEffect(() => {
    let open = true;
    exportUrl(query).then(
      url => open && setExported({ of: query, url }),
      () => open && setExported(undefined),
    );
    return () => {
      open = false;
    };
  }, [exportUrl, query]);
  return exported?.of === query ? exported.url : undefined;
}
