declare module "cloudflare:workers" {
  export class WorkerEntrypoint {
    protected env: unknown;
  }
}
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
