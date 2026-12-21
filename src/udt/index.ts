/**
 * UDT (unique data type) enums and range helpers, copied from KeepitWebApp
 * (`app/src/udt/`), which remains the source of truth. Two mechanical changes only:
 * relative imports carry the `.js` extension (`module: nodenext`), and this repo's
 * `eslint --fix` reformatted whitespace/commas. Every enum name=value pair is
 * identical to the webapp's (verified 2026-08-26, 1114 entries).
 *
 * Re-copy the whole folder when the webapp adds UDTs (then re-add `.js` extensions and
 * run `npx eslint --fix src/udt`) — do not hand-edit individual entries here, or the
 * restore allow/deny rules drift between the two products.
 */
import {
    UDTO365,
    UDTGS,
    UDTSF,
    UDTD365,
    UDTAD,
    UDTPBI,
    UDTZD,
    UDTADO,
    UDTDSLBambooHR,
    UDTDSLBambooHRLimited,
    UDTDSLConfluence,
    UDTDSLDocusign,
    UDTDSLGithub,
    UDTDSLForma,
    UDTDSLJira,
    UDTDSLMiro,
    UDTDSLMiroLimited,
    UDTDSLMonday,
    UDTDSLOkta
} from './udt.js';
import { UDT_RANGE, type TUDTRangeItem, type TUDTRange } from './udt.ranges.js';
import { isUdtInRange, isUdtOneOf, getUdtEnumValues } from './udt.helpers.js';

export {
    UDTO365,
    UDTGS,
    UDTSF,
    UDTD365,
    UDTAD,
    UDTPBI,
    UDTZD,
    UDTADO,
    UDTDSLBambooHR,
    UDTDSLBambooHRLimited,
    UDTDSLConfluence,
    UDTDSLDocusign,
    UDTDSLGithub,
    UDTDSLForma,
    UDTDSLJira,
    UDTDSLMiro,
    UDTDSLMiroLimited,
    UDTDSLMonday,
    UDTDSLOkta,
    UDT_RANGE,
    TUDTRangeItem,
    TUDTRange,
    isUdtInRange,
    isUdtOneOf,
    getUdtEnumValues
};
