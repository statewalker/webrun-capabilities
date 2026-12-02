/**
 * An absolute, normalised guest path: `.` and empty segments dropped, `..` resolved, never above
 * `/`. A relative `path` is resolved against `base`.
 */
export function normalisePath(path: string, base = "/"): string {
  const parts: string[] = [];
  const all = path.startsWith("/") ? path : `${base}/${path}`;
  for (const segment of all.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return `/${parts.join("/")}`;
}

/** Whether `path` is `ancestor` or below it (both normalised). */
export function isWithin(path: string, ancestor: string): boolean {
  return ancestor === "/" || path === ancestor || path.startsWith(`${ancestor}/`);
}

/** `path` relative to `ancestor`, as an absolute path (`/` for the ancestor itself). */
export function relativeTo(path: string, ancestor: string): string {
  if (ancestor === "/") return path;
  return path === ancestor ? "/" : path.slice(ancestor.length);
}

/** `inner` (an absolute path) placed under `root`. */
export function joinPath(root: string, inner: string): string {
  if (root === "/") return inner;
  return inner === "/" ? root : `${root}${inner}`;
}

export function parentOf(path: string): string {
  const at = path.lastIndexOf("/");
  return at <= 0 ? "/" : path.slice(0, at);
}

export function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
