/**
 * Test helpers shared with other workspace packages' tests. Source-only:
 * resolved through the `@sb-agent-sandboxes/source` condition and never
 * built or published.
 */
export { type FakeIdentity, type FakeSts, startFakeSts } from "./fake-sts.js";
export { InProcessProvider } from "./in-process-provider.js";
