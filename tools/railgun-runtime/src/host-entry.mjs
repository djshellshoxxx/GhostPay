import { startHost } from './host.mjs';

startHost({ window, fetch: fetch.bind(window), Worker, URL });
