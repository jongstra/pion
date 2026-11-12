// Preload for `npm run test:as-linux`. Not a test file itself.
//
// Reports the platform as Linux, so every platform-dependent decision in Pion
// and in the tests takes its Linux branch on a Mac. The script also sets the
// temp folder to /tmp, where Linux has it and where commands may write. A
// test that only holds on macOS then fails here, before the pipeline runs it.
//
// It cannot show how the real Linux sandbox behaves: that takes the pipeline.
Object.defineProperty(process, 'platform', { value: 'linux' });
