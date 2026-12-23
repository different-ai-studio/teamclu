import { constants } from 'node:fs';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

const LOCK = 'publisher.lock';
const bindingFile = 'publisher.environment';
export class UnknownAdminWrite extends Error {
  constructor() { super('Kong Admin write outcome unknown; publication fence retained'); }
}

/** Persistent local fence. The supervisor must never remove its marker on start. */
export class LocalPublicationFence {
  private uncertain = false;

  private constructor(
    private readonly directory: FileHandle,
    private readonly statePath: string,
  ) {}

  static async acquire(statePath: string, environmentId: string, instance: string): Promise<LocalPublicationFence> {
    let directory: FileHandle | undefined;
    try {
      directory = await open(statePath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const stat = await directory.stat();
      if (stat.uid !== process.geteuid?.() || (stat.mode & 0o777) !== 0o700) throw Error();

      // O_EXCL serializes contenders. After this point, any startup failure retains the marker.
      const owner = await open(join(statePath, LOCK), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await owner.writeFile(JSON.stringify({ environmentId, instance, pid: process.pid }) + '\n');
        await owner.sync();
        await directory.sync();
      } finally { await owner.close(); }

      const path = join(statePath, bindingFile);
      const binding = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        const bindingStat = await binding.stat();
        const expected = environmentId + '\n';
        if (!bindingStat.isFile() || bindingStat.uid !== stat.uid || (bindingStat.mode & 0o777) !== 0o600 ||
            (bindingStat.size !== 0 && bindingStat.size !== expected.length)) throw Error();
        if (bindingStat.size === 0) {
          await binding.writeFile(expected);
          await binding.sync();
          await directory.sync();
        } else if (await binding.readFile('utf8') !== expected) throw Error();
      } finally { await binding.close(); }
      return new LocalPublicationFence(directory, statePath);
    } catch {
      await directory?.close().catch(() => {});
      throw Error('Stage 1 publication fence unavailable; inspect state before recovery');
    }
  }

  requireCertain(): void {
    if (this.uncertain) throw new UnknownAdminWrite();
  }

  markUncertain(): never {
    this.uncertain = true;
    throw new UnknownAdminWrite();
  }

  async release(): Promise<void> {
    try {
      if (!this.uncertain) {
        await unlink(join(this.statePath, LOCK));
        await this.directory.sync();
      }
    } catch {
      throw Error('Stage 1 publication fence release unavailable; inspect state before recovery');
    } finally { await this.directory.close(); }
  }
}
