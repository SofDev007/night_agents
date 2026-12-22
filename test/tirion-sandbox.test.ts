import { execFileSync } from "node:child_process";
import { test } from "vitest";

test("LocalSandbox loads from sandbox.js without evaluating the Omega entry point", () => {
  // Use a fresh Node module cache so an earlier import cannot hide a root load.
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    const entry = import.meta.resolve('@future-agi/omega-core');
    const sandboxUrl = new URL('./sandbox.js', entry).href;
    const loaded = new Set();
    registerHooks({ load(url, context, next) {
      loaded.add(url);
      return next(url, context);
    } });
    const { localSandbox } = await import('./src/adapters/tirion.ts');
    const sandbox = await localSandbox(process.cwd());
    assert(loaded.has(sandboxUrl));
    assert(!loaded.has(entry));
    assert(sandbox instanceof (await import(sandboxUrl)).LocalSandbox);
  `]);
});
