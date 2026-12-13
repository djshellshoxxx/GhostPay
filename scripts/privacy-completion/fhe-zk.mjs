#!/usr/bin/env node
import { completionMain } from './check.mjs';
completionMain('fhe-zk').catch(error => { console.error(error.message); process.exitCode = 1; });
