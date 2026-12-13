import { createApp } from '../../src/app.ts';
import type { App } from '../../src/app.ts';
import type { WebAssets } from '../../src/env.ts';
import { FakeS3 } from './fakeS3.ts';
import { makeDeps } from './deps.ts';
import type { DbKind, TestDeps } from './deps.ts';

export interface Harness {
  deps: TestDeps;
  app: App;
  s3: FakeS3;
  request(method: string, path: string, init?: { json?: unknown; headers?: Record<string, string>; token?: string }): Promise<Response>;
}

/** The full app (createApp) over a test database with a FakeS3 behind deps.fetch; origin is http://test.local. */
export function createHarness(options: { kind?: DbKind; web?: WebAssets | null } = {}): Harness {
  const deps = makeDeps({ kind: options.kind ?? 'd1', web: options.web ?? null });
  const s3 = new FakeS3();
  deps.setFetch(r => s3.handle(r));
  const app = createApp(deps);
  return {
    deps, app, s3,
    request(method, path, init = {}) {
      const headers: Record<string, string> = { ...init.headers };
      if (init.token !== undefined) headers.authorization = `Bearer ${init.token}`;
      const request: RequestInit = { method, headers };
      if (init.json !== undefined) {
        request.body = JSON.stringify(init.json);
        headers['content-type'] = 'application/json';
      }
      return app.fetch(new Request('http://test.local' + path, request));
    },
  };
}
