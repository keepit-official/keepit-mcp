export function normalizeArrayResponse<T> (responseNode?: T | T[]): T[] {
    if (responseNode) {
        return Array.isArray(responseNode)
            ? responseNode
            : [responseNode];
    }

    return [];
};

export const getURLSearchParamsString = <T extends object>(params?: T) => {
    if (!params) {
        return '';
    }

    const definedEntries = Object.entries(params)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]): [string, string] => [key, String(value)]);

    if (!definedEntries.length) {
        return '';
    }

    return '?' + new URLSearchParams(definedEntries).toString();
};
