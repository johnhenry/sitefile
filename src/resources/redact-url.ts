// No `node:` import: Git URL parsing (`./git-uri.ts`) uses it in the build core.
/** A URL rendered without any userinfo, safe for error messages. */
export function redactUrl(url: URL | string): string {
  try {
    const u = new URL(String(url));
    u.username = '';
    u.password = '';
    return u.href;
  } catch {
    return '<invalid url>';
  }
}
