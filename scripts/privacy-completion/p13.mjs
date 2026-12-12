#!/usr/bin/env node
import { completionMain } from './check.mjs';
completionMain('p13').catch(error => { console.error(error.message); process.exitCode = 1; });
