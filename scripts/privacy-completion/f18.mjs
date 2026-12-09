#!/usr/bin/env node
import { completionMain } from './check.mjs';
completionMain('f18').catch(error => { console.error(error.message); process.exitCode = 1; });
