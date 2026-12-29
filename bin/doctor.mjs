#!/usr/bin/env node
import { blockedReport, diagnostics, formatDiagnostics } from '../lib/doctor.mjs';
import { InvalidPolicyError } from '../lib/settings.mjs';
const args = process.argv.slice(2);
try {
  if (args.length && (args.length !== 1 || args[0] !== '--json')) throw new Error('Usage: pion doctor [--json]');
  const report = await diagnostics(process.cwd());
  console.log(args.length ? JSON.stringify(report, null, 2) : formatDiagnostics(report));
  if (report.dependencies.errors.length) process.exitCode = 1;
} catch (error) {
  if (error instanceof InvalidPolicyError) {
    if (args[0] === '--json') console.log(blockedReport(error.startupMessage));
    else console.error(error.startupMessage);
  } else console.error(String(error));
  process.exitCode = 1;
}
