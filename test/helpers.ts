import { run, type Io } from "../src/main.js";

export interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

export async function capture(argv: string[], io: Partial<Io> = {}): Promise<Captured> {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    env: {},
    ghToken: () => undefined,
    retryDelayMs: 0,
    ...io,
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
  });
  return { code, stdout, stderr };
}

export interface FakeCall {
  url: string;
  authorization: string | null;
}

/** A fetch that answers every request with the given status, body and headers. */
export function fakeFetch(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  calls: FakeCall[] = [],
): typeof globalThis.fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, authorization: request.headers.get("authorization") });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  };
}
