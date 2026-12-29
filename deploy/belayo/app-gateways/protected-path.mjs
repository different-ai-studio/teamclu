import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, dirname } from 'node:path';
const fail = () => { throw Error('Unprotected installation path'); };
const stickySystemDirectories = new Set(['/tmp','/private/tmp','/var/tmp','/private/var/tmp']);
// Ownership is mandatory even for sticky directories: their owner can replace entries.
export function isTrustedAncestor(path, stat, invokingUid) {
  if (!stat.isDirectory() || ![0, invokingUid].includes(stat.uid)) return false;
  if (!(stat.mode & 0o022)) return true;
  return stat.uid === 0 && (stat.mode & 0o7777) === 0o1777 && stickySystemDirectories.has(path);
}
export function protectedPath(path, directory = false) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\r\n\0]/.test(path) || realpathSync(path) !== path) fail();
  const st = lstatSync(path);
  if (directory ? !st.isDirectory() : !st.isFile()) fail();
  if ((st.mode & (directory ? 0o027 : 0o037)) !== 0 || ![0, process.getuid?.()].includes(st.uid)) fail();
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    if (!isTrustedAncestor(parent,lstatSync(parent),process.getuid?.())) fail();
    if (parent === dirname(parent)) break; // Include the filesystem root.
  }
  return path;
}
