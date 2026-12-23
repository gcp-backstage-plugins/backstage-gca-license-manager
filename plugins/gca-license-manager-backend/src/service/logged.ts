/** An error for the log: its class and code only, since a message may quote addresses. */
export const logged = (e: unknown) => {
  const { name, code } = (e ?? {}) as { name?: string; code?: unknown };
  return `${name ?? 'unknown error'}${code ? ` ${String(code)}` : ''}`;
};
