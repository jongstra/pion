// Preload for the test scripts in package.json. Not a test file itself.
//
// Points the home folder of every test file at a path that does not exist.
// A test then never reads the developer's own files: their grants, their
// policy file, their credential folders. Without it the result depends on
// the machine, and the suite cannot run inside Pion, where those folders are
// closed.
//
// No test writes into this home: it cannot. A test that needs files in a
// home folder makes its own (test/home-fixture.mjs) and points HOME at it.
// To run one file: node --import ./test/isolate-home.mjs --test test/<name>.test.mjs
process.env.HOME = '/pion-test-home-that-does-not-exist';
