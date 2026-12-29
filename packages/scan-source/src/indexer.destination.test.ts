import { expect, it } from 'vitest';
import { createIndexerSource } from './indexer.js';
import { fakeIndexer, fakeSecond } from './testutil.js';

it.each(['https://foo.i2p/', 'https://i2p./', 'https://foo.I2P..:443/api', 'http://foo%2ei2p/'])(
  'refuses an unsupported indexer before issuing a request (%s)', (baseUrl) => {
    expect(() => createIndexerSource({ chainId: 31337, baseUrl, transport: fakeIndexer(), secondSource: fakeSecond() }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  },
);
