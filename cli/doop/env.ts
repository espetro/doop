/** The environment map a command reads or spawns a child with (`process.env`'s shape).
 *  A local alias rather than NodeJS.ProcessEnv so the CLI's types are self-contained. */
export interface Env {
  [key: string]: string | undefined
}
