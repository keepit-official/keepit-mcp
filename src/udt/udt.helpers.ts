import type { TUDTRange } from './udt.ranges.js';
import { UDT_RANGE } from './udt.ranges.js';

type UDTEnum = Record<string, number | string>;

export function isUdtInRange(
    udt: number,
    range: TUDTRange
): boolean {
    const [lo, hi] = UDT_RANGE[range];
    return udt >= lo && udt <= hi;
};

export function isUdtOneOf(
    udt: number,
    udts: readonly number[]
): boolean {
    return udts.includes(udt);
};

export function getUdtEnumValues(e: UDTEnum): readonly number[] {
    return Object.values(e).filter(
        (v): v is number => typeof v === 'number'
    );
}
