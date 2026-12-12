import { Attribution } from 'ox/erc8021';
import type { Hex } from 'viem';

/** Base Builder Code (base.dev) credited on every contract write the app sends. Override with NEXT_PUBLIC_BASE_BUILDER_CODE. */
export const BASE_BUILDER_CODE = process.env.NEXT_PUBLIC_BASE_BUILDER_CODE || 'bc_zlcp94in';

/** ERC-8021 attribution suffix appended to calldata. Contracts ignore trailing calldata bytes when ABI-decoding. */
export const BUILDER_DATA_SUFFIX: Hex = Attribution.toDataSuffix({ codes: [BASE_BUILDER_CODE] });
