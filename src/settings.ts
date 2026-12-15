// src/settings.ts

export type GlobalSettings = {
    solidtimeBaseUrl?: string;
    accessToken?: string;
    askStopReason?: boolean; // show a popup asking for the reason when a timer is stopped (default: true)
    stopReasons?: string; // predefined reasons for the popup, one per line
};

// We will add Action-specific settings here later.
export type ActionSettings = {
    organizationId?: string;
    projectId?: string;
    billable?: boolean;
    showElapsedTime?: boolean;
    titleOverride?: string;
    tagIds?: string[]; // selected tag IDs (multi-select)
    description?: string; // optional description for time entry
    runningColor?: string; // key background while the timer is running ("#rrggbb")
};

/**
 * Accepts the solidtime address in the forms people actually paste ("https://host", "https://host/api",
 * "https://host/api/v1", with or without trailing slash) and returns it ending in "/api".
 * The client appends "/v1/..." itself.
 */
export function normalizeBaseUrl(url?: string): string | undefined {
    if (!url) return undefined;
    let trimmed = url.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return undefined;
    trimmed = trimmed.replace(/\/api\/v1$/i, '/api');
    return /\/api$/i.test(trimmed) ? trimmed : `${trimmed}/api`;
}
