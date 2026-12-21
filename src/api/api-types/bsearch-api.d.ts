export interface IBSearchParams {
    device: string;
    snaptimeFrom?: string;
    snaptimeTo?: string;
    snaptime?: string;
    pathRoot?: string;
    itemName?: string;
    count?: number;
    categories?: ('folder' | 'video' | 'images' | 'audio' | 'message' | 'document' | 'others')[];
    startIndex?: number;
    resolveIds?: number;
    recursive?: number;
    searchTerms?: string;
    sortTerms?: string;
    /**
     * Makes `searchTerms` match node *names* (the `dname` shown in the browsing tree)
     * instead of indexed content. Combined with a `pathRoot` and no `recursive`, this
     * turns bsearch into a directory lookup — which is how an Entra ID display name is
     * resolved to the GUID-named object node under `/Users`.
     */
    enableNameSearch?: 1;
};

interface IItemVervionsParams extends IBSearchParams {
    pathRoot: string;
    itemName: string;
}

export interface IFilteringParams {
    filterType: 'filterAnd' | 'filterOr';
    AND: string[];
    OR?: string[];
}

export interface ItemVersionsToolResponse extends Record<string, unknown> {
    itemVersions: IBsearchFeed;
    pagination: ToolPaginationResponse;
}

export interface IBsearchResponseMeta {
    _key: string;
    text?: string;
};

export interface IBsearchResponseItem {
    id: string;
    name: string;
    title: string;
    dname?: string;
    category: string;
    meta: IBsearchResponseMeta[];
    updated: string;
    /** Presence-only XML element (`''` when present) — normalized to a boolean by `getBSearch`. */
    deleted?: string | boolean;
    content: {
        _type?: string;
        _url: string;
        _medium?: string;
        _fileSize?: string;
        _error?: string;
    };
}

export interface IBsearchResponseFeed {
    entry?: IBsearchResponseItem | IBsearchResponseItem[];
    itemsPerPage: string;
    startIndex: string;
    totalResults: string;
    metakeys?: {
        key: string | string[];
    };
}

export interface IBsearchMeta {
    dname?: string;
    /**
     * Entra ID directory objects carry their attributes directly in bsearch meta.
     * `userprincipalname` is indexed, so it can be filtered on exactly.
     */
    userprincipalname?: string;
    displayname?: string;
    objectid?: string;
    /** Entra ID groups: the mail address (indexed) and Microsoft365 | Security. */
    mail?: string;
    deducedgrouptype?: string;
    /** Set on a member synced from on-premises AD, which a cloud restore cannot recreate. */
    onpremisessyncenabled?: string;
    author_name?: string;
    editor_name?: string;
    time_created?: string;
    udt?: string;
    mtimes?: string;
    'mime-type'?: string;
    size?: string;
    /**
     * bsearch meta is an open bag of per-connector attribute keys — Entra ID alone stores
     * a few dozen directory attributes here — so callers may index it by a computed key.
     * Mirrors `IRestoreItemMeta`.
     */
    [key: string]: string | undefined;
};

export type IBsearchItem = Omit<IBsearchResponseItem, 'meta' | 'content'> & {
    meta: IBsearchMeta;
    content: {
        _url: string;
    };
};

export type IBsearchFeed = Omit<IBsearchResponseFeed, 'entry' | 'metakeys'> & {
    entry: IBsearchItem[];
};
