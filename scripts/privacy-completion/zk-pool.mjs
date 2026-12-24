#!/usr/bin/env node
import { completionMain } from './check.mjs';
completionMain('zk-pool').catch(error => { console.error(error.message); process.exitCode = 1; });
