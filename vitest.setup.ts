// The server and relay log sinks write straight to stdout. Route those writes
// through console, so that vitest shows them only for a failing test
// (silent: 'passed-only'), not for each passing one.
for (const [stream, log] of [
  [process.stdout, console.log],
  [process.stderr, console.error],
] as const) {
  stream.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    log(String(chunk).replace(/\n$/, ''));
    const callback = rest.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  });
}
