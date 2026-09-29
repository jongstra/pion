#!/usr/bin/env node
import { diagnostics, formatDiagnostics } from '../lib/doctor.mjs';
try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--json')) throw new Error('Usage: pion doctor [--json]');
  const report = await diagnostics(process.cwd());
  console.log(args.length ? JSON.stringify(report, null, 2) : formatDiagnostics(report));
  if (report.dependencies.errors.length) process.exitCode = 1;
}
catch (error) { console.error(String(error)); process.exitCode = 1; }
