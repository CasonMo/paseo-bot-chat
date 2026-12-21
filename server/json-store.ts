import { atomicWrite, readRegularText } from "./files";

/** Serialize the complete read/modify/replace cycle. A failed write leaves
 * both the last readable file and the next queued operation intact. */
export function jsonStore<T>(path: () => string, limit: number, parse: (value: unknown) => T, empty: () => T, label: string) {
  let pending = Promise.resolve();
  async function read(): Promise<T> {
    const text = await readRegularText(path(), limit);
    try {
      return text === null ? empty() : parse(JSON.parse(text));
    } catch (cause) {
      throw new Error("Couldn't read " + label + ". The existing file was kept intact.", { cause });
    }
  }

  function update<R>(change: (current: T) => { next?: T; result: R }): Promise<R> {
    const operation = pending.then(async () => {
      const { next, result } = change(await read());
      if (next !== undefined) {
        const text = JSON.stringify(next);
        if (Buffer.byteLength(text, "utf8") > limit) {
          throw new Error("Not enough space for " + label + ". Remove older items and try again.");
        }
        await atomicWrite(path(), text);
      }
      return result;
    });
    pending = operation.then(() => {}, () => {});
    return operation;
  }
  return { read, update };
}
