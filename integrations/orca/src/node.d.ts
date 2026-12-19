// The few Node APIs the worker uses. Orca's generated types (`.orca/types`) do not include the Node
// typings, and the plugin must not depend on anything outside this folder, so they are declared here.
declare module 'node:child_process' {
  export type ExecFileError = Error & { code?: string | number; killed?: boolean; signal?: string | null }
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; killSignal?: string; signal?: AbortSignal; maxBuffer?: number; encoding: 'utf8'; env?: Record<string, string | undefined> },
    callback: (error: ExecFileError | null, stdout: string, stderr: string) => void,
  ): unknown
  export function spawn(
    file: string,
    args: readonly string[],
    options: { stdio: 'ignore'; detached: boolean },
  ): {
    pid?: number
    kill(signal?: string): boolean
    unref(): void
    on(event: 'error', listener: (error: Error) => void): unknown
    on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
  }
}

declare module 'node:crypto' {
  export function createHash(algorithm: 'sha256'): { update(data: string): { digest(encoding: 'hex'): string } }
}

declare const process: { execPath: string; platform: string; env: Record<string, string | undefined> }
