export const UDT_RANGE = {
    // ----- Microsoft 365 -----
    O365Root: [1_000, 9_999],
    O365: [1_000, 999_999],
    MSG: [10_000, 99_999],
    EWS: [100_000, 199_999],
    SP: [200_000, 299_999],
    SPLegacyImpl: [200_100, 200_999],
    MSGSP: [300_000, 399_999],
    MSGTermStore: [319_000, 319_999],
    TeamsPrivateChats: [400_000, 499_999],

    // ----- Google Workspace -----
    GS: [3_000_000, 3_999_999],
    GDrive: [3_200_000, 3_299_999],
    GMail: [3_300_000, 3_399_999],
    GCalendar: [3_400_000, 3_499_999],
    GTasks: [3_500_000, 3_599_999],
    GSites: [3_600_000, 3_699_999],
    GTeamDrives: [3_700_000, 3_799_999],

    // ----- Salesforce -----
    SF: [4_000_000, 4_999_999],

    // ----- Dynamics 365 -----
    D365: [5_000_000, 5_999_999],

    // ----- Azure AD / Entra ID -----
    AD: [6_000_000, 6_999_999],
    ADAuditLogs: [6_700_000, 6_799_999],

    // ----- Power BI -----
    PBI: [7_000_000, 7_999_999],

    // ----- Zendesk -----
    ZD: [8_000_000, 8_999_999],
    
    // ----- Azure DevOps -----
    ADO: [9_000_000, 9_999_999],

    // ----- DSL files -----
    DSL: [3_000_000_000, 4_294_967_295]
} as const satisfies TUDTRangeItem;

export type TUDTRangeItem = Record<string, readonly [number, number]>;
export type TUDTRange = keyof typeof UDT_RANGE;
