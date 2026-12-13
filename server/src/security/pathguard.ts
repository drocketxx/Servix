import { normalize, resolve, sep } from 'node:path';

/**
 * Guard against path traversal when serving static files.
 * Ensures the resolved path stays within the root directory.
 */
export function safeJoin(root: string, requestPath: string): string | null {
  const rootResolved = resolve(root);
  // Strip both separators: on Windows a leading "/" (or "\") would otherwise
  // resolve against the current drive and escape the configured root.
  const relative = normalize(requestPath).replace(/^[/\\]+/, '');
  const target = resolve(rootResolved, relative);

  // A drive root already ends with a separator ("D:\"), so only append `sep`
  // when the root does not end with one.
  const prefix = rootResolved.endsWith(sep) ? rootResolved : rootResolved + sep;
  if (target !== rootResolved && !target.startsWith(prefix)) {
    return null; // path traversal attempt
  }
  return target;
}
