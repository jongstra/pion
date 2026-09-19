#!/usr/bin/env node
import { diagnostics } from '../lib/doctor.mjs';
try { console.log(JSON.stringify(diagnostics(process.cwd()), null, 2)); }
catch (error) { console.error(String(error)); process.exitCode = 1; }
