import { ANNOUNCEMENT_TOPIC, type Hex } from './wire.js';

/** One raw announcer log as returned by `eth_getLogs`, already shape-checked by the RPC reader. */
export interface RawLog {
  readonly address: Hex;
  readonly topics: readonly Hex[];
  readonly data: Hex;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly logIndex: number;
  readonly transactionHash: Hex;
  readonly removed: boolean;
}

/** Decoded public announcement fields (no chain position). */
export interface DecodedAnnouncement {
  readonly schemeId: bigint;
  readonly stealthAddress: Hex;
  readonly caller: Hex;
  readonly ephemeralPublicKey: Hex;
  readonly metadata: Hex;
}

const WORD = 64; // hex chars per 32-byte word
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;

function topicAddress(topic: Hex): Hex | undefined {
  if (!HEX32.test(topic)) return undefined;
  const body = topic.slice(2);
  if (!/^0{24}/.test(body)) return undefined;
  return `0x${body.slice(24).toLowerCase()}`;
}

/** Reads `bytes` at byte offset `offset` of the ABI data body (hex without 0x). Bounds-checked. */
function readBytes(body: string, offset: bigint): string | undefined {
  const start = offset * 2n;
  if (offset < 64n || offset % 32n !== 0n || start + BigInt(WORD) > BigInt(body.length)) return undefined;
  const at = Number(start);
  const len = BigInt(`0x${body.slice(at, at + WORD)}`);
  const dataStart = start + BigInt(WORD);
  if (dataStart + len * 2n > BigInt(body.length)) return undefined;
  return body.slice(Number(dataStart), Number(dataStart + len * 2n)).toLowerCase();
}

/**
 * Decodes an ERC-5564 `Announcement(uint256 indexed, address indexed, address indexed, bytes, bytes)` log.
 * Returns `undefined` only for a log that is not a well-formed announcement (wrong topics, dirty address padding,
 * malformed ABI data); the caller counts those as `omitted`. Every well-formed log is returned whatever its scheme id
 * (any uint256) and key or metadata length: anyone can post such bytes to the announcer, and the reference client
 * classifies them itself (`posted`, or another scheme). Response size is bounded by the page caps, not here.
 *
 * @security Pure function over public data. It does not interpret the view tag or run any matching.
 */
export function decodeAnnouncementLog(log: RawLog): DecodedAnnouncement | undefined {
  if (log.topics.length !== 4 || log.topics[0] !== ANNOUNCEMENT_TOPIC) return undefined;
  const [, schemeTopic, stealthTopic, callerTopic] = log.topics as readonly [Hex, Hex, Hex, Hex];
  const stealthAddress = topicAddress(stealthTopic);
  const caller = topicAddress(callerTopic);
  if (!HEX32.test(schemeTopic) || stealthAddress === undefined || caller === undefined) return undefined;
  if (typeof log.data !== 'string' || !HEX_BYTES.test(log.data)) return undefined;
  const schemeId = BigInt(schemeTopic);
  const body = log.data.slice(2);
  if (body.length < 2 * WORD) return undefined;
  const pk = readBytes(body, BigInt(`0x${body.slice(0, WORD)}`));
  const meta = readBytes(body, BigInt(`0x${body.slice(WORD, 2 * WORD)}`));
  if (pk === undefined || meta === undefined) return undefined;
  return { schemeId, stealthAddress, caller, ephemeralPublicKey: `0x${pk}`, metadata: `0x${meta}` };
}
