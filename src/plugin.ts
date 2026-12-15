import streamDeck, { DeviceDidConnectEvent, DidReceiveGlobalSettingsEvent, DidReceiveSettingsEvent } from "@elgato/streamdeck";
import { ApiClient } from "./api/client";
import { ToggleProjectAction } from "./actions/toggle-project";
import { ActionSettings, GlobalSettings, normalizeBaseUrl } from "./settings";
import { Project, TimeEntry, Membership, Tag } from "./api/types";

// --- Setup ---
streamDeck.logger.setLevel("debug");

// --- Plugin-wide State Management ---
let apiClient: ApiClient | undefined;
let activeTimeEntry: TimeEntry | undefined;
let pollingInterval: NodeJS.Timeout | undefined;
let isPolling = false; // The lock to prevent overlapping polls.
let pollAgain = false; // A poll was requested while one was running (e.g. right after a key press).
let globalSettings: GlobalSettings = {}; // Latest global settings (also non-credential ones like the stop popup).

// Caches
const MEMBERSHIP_TTL_MS = 60_000;
const PROJECTS_TTL_MS = 60_000;
const TAGS_TTL_MS = 60_000;

let membershipsCache: { data: Membership[]; timestamp: number } | undefined;
let membershipsInFlight: Promise<Membership[]> | undefined;
const projectsCache = new Map<string, { data: Project[]; timestamp: number; inFlight?: Promise<Project[]> }>();
const tagsCache = new Map<string, { data: Tag[]; timestamp: number; inFlight?: Promise<Tag[]> }>();

// --- Action Registration ---
const toggleAction = new ToggleProjectAction();
streamDeck.actions.registerAction(toggleAction);

// Advance the elapsed time on running keys every second (no API calls; the 5 s poll refreshes the data).
let isTicking = false;
setInterval(async () => {
    if (isTicking) return;
    isTicking = true;
    try {
        await toggleAction.tickRunningTitles();
    } catch (error) {
        streamDeck.logger.warn("Failed to update the running time:", error);
    } finally {
        isTicking = false;
    }
}, 1000);

// --- Core Logic Functions ---

async function pollActiveTimer(): Promise<void> {
    if (!apiClient) return;
    if (isPolling) {
        // The running poll may have read the state before the key press; poll again once it is done,
        // otherwise its stale "nothing running" result would be the last word.
        pollAgain = true;
        return;
    }

    isPolling = true; // Set the lock.
    try {
        try {
            activeTimeEntry = await apiClient.findActiveTimeEntry();
        } catch (error) {
            // Keep the last known state on a temporary failure instead of flipping all buttons to "stopped".
            streamDeck.logger.warn("Failed to poll the active time entry:", error);
        }
        await toggleAction.updateAllButtonStates(activeTimeEntry);
    } catch (error) {
        streamDeck.logger.error("Failed to update the buttons:", error);
    } finally {
        isPolling = false; // Always release the lock, otherwise polling stops for good after one error.
        if (pollAgain) {
            pollAgain = false;
            void pollActiveTimer();
        }
    }
}

// --- Caching helpers ---
async function ensureMemberships(force = false): Promise<Membership[]> {
    if (!apiClient) return [];

    const now = Date.now();
    if (!force && membershipsCache && now - membershipsCache.timestamp < MEMBERSHIP_TTL_MS) {
        return membershipsCache.data;
    }
    if (membershipsInFlight) {
        return membershipsInFlight;
    }
    membershipsInFlight = (async () => {
        try {
            const res = await apiClient!.getMemberships();
            const data = res.data || [];
            membershipsCache = { data, timestamp: Date.now() };
            toggleAction.setMemberships(data);
            return data;
        } catch (err) {
            const msg = String(err);
            if (msg.includes("401") || msg.includes("403")) {
                membershipsCache = undefined;
            }
            streamDeck.logger.error("Failed to fetch memberships:", err);
            return [];
        } finally {
            membershipsInFlight = undefined;
        }
    })();
    return membershipsInFlight;
}

async function ensureProjectsForOrg(orgId: string, force = false): Promise<Project[]> {
    if (!apiClient) return [];
    const entry = projectsCache.get(orgId);
    const now = Date.now();
    if (!force && entry && now - entry.timestamp < PROJECTS_TTL_MS) {
        return entry.data;
    }
    if (entry?.inFlight) {
        return entry.inFlight;
    }
    const inFlight = (async () => {
        try {
            const res = await apiClient!.getActiveProjects(orgId);
            const data = res.data || [];
            projectsCache.set(orgId, { data, timestamp: Date.now() });
            return data;
        } catch (err) {
            const msg = String(err);
            if (msg.includes("401") || msg.includes("403")) {
                projectsCache.delete(orgId);
            }
            streamDeck.logger.error(`Failed to fetch projects for org ${orgId}:`, err);
            return [];
        } finally {
            const current = projectsCache.get(orgId);
            if (current) {
                delete current.inFlight;
            }
        }
    })();
    projectsCache.set(orgId, { data: entry?.data || [], timestamp: entry?.timestamp || 0, inFlight });
    return inFlight;
}

async function ensureTagsForOrg(orgId: string, force = false): Promise<Tag[]> {
    if (!apiClient) return [];
    const entry = tagsCache.get(orgId);
    const now = Date.now();
    if (!force && entry && now - entry.timestamp < TAGS_TTL_MS) {
        return entry.data;
    }
    if (entry?.inFlight) {
        return entry.inFlight;
    }
    const inFlight = (async () => {
        try {
            const res = await apiClient!.getTags(orgId);
            const data = res.data || [];
            tagsCache.set(orgId, { data, timestamp: Date.now() });
            return data;
        } catch (err) {
            const msg = String(err);
            if (msg.includes("401") || msg.includes("403")) {
                tagsCache.delete(orgId);
            }
            // Keep prior list if available
            const prior = tagsCache.get(orgId)?.data || [];
            streamDeck.logger.error(`Failed to fetch tags for org ${orgId}:`, err);
            // Surface a non-blocking PI error
            try {
                streamDeck.ui.sendToPropertyInspector({ event: 'tagsFetchError', message: 'Failed to fetch tags. Showing cached list if available.' });
            } catch {}
            return prior;
        } finally {
            const current = tagsCache.get(orgId);
            if (current) {
                delete current.inFlight;
            }
        }
    })();
    tagsCache.set(orgId, { data: entry?.data || [], timestamp: entry?.timestamp || 0, inFlight });
    return inFlight;
}

function getMemberIdForOrg(orgId: string): string | undefined {
    const memberships = membershipsCache?.data || [];
    return memberships.find(m => m.organization.id === orgId)?.id;
}

async function initializeApiClient(settings: GlobalSettings): Promise<void> {
    if (pollingInterval) {
        clearInterval(pollingInterval);
        pollingInterval = undefined;
    }

    const normalizedBaseUrl = normalizeBaseUrl(settings.solidtimeBaseUrl);
    if (normalizedBaseUrl && settings.accessToken) {
        streamDeck.logger.info("Valid global settings found, initializing API client.");
        apiClient = new ApiClient({
            baseUrl: normalizedBaseUrl,
            accessToken: settings.accessToken,
        });
        
        // Set the API client and provide context hooks
        toggleAction.setApiClient(apiClient);
        toggleAction.setContext({
            triggerPoll: pollActiveTimer,
            triggerRefresh: async () => {
                // Force refresh memberships and clear projects cache
                await ensureMemberships(true);
                projectsCache.clear();
                tagsCache.clear();
            },
            getActiveTimeEntry: () => activeTimeEntry,
            getProjectsForOrg: async (orgId: string, opts?: { refresh?: boolean }) => {
                return ensureProjectsForOrg(orgId, Boolean(opts?.refresh));
            },
            getMemberIdForOrg: (orgId: string) => getMemberIdForOrg(orgId),
            getTagsForOrg: async (orgId: string, opts?: { refresh?: boolean }) => {
                return ensureTagsForOrg(orgId, Boolean(opts?.refresh));
            },
            getGlobalSettings: () => globalSettings,
        });

        // Prime memberships cache
        await ensureMemberships(true);
        pollingInterval = setInterval(pollActiveTimer, 5000);
    } else {
        if (!settings.solidtimeBaseUrl) {
            streamDeck.logger.warn("Global settings missing base URL, API client not initialized.");
        } else if (!normalizeBaseUrl(settings.solidtimeBaseUrl)) {
            streamDeck.logger.warn("Solidtime URL is not a valid http(s) address. API client not initialized.");
        } else if (!settings.accessToken) {
            streamDeck.logger.warn("Global settings missing access token, API client not initialized.");
        }
        apiClient = undefined;
        activeTimeEntry = undefined;
        await toggleAction.updateAllButtonStates(undefined);
    }
}

// --- Event Listeners ---

streamDeck.settings.onDidReceiveGlobalSettings(async (ev: DidReceiveGlobalSettingsEvent<GlobalSettings>) => {
    streamDeck.logger.info("Global settings were updated by the UI.");
    const newSettings = ev.settings;
    globalSettings = newSettings;
    const normalizedBaseUrl = normalizeBaseUrl(newSettings.solidtimeBaseUrl);

    // Check if credentials have changed, requiring a full re-initialization.
    const credentialsChanged = !apiClient || (
        // Comparing current vs new to decide re-init
        (apiClient as any)['options'].baseUrl !== normalizedBaseUrl ||
        (apiClient as any)['options'].accessToken !== newSettings.accessToken
    );

    if (credentialsChanged) {
        await initializeApiClient(newSettings);
    }
});

streamDeck.devices.onDeviceDidConnect(async (ev: DeviceDidConnectEvent) => {
    streamDeck.logger.info(`Device ${ev.device.name} connected.`);
    streamDeck.logger.info("Checking for existing global settings...");
    const settings = await streamDeck.settings.getGlobalSettings<GlobalSettings>();
    globalSettings = settings;
    await initializeApiClient(settings);
});

// --- Plugin Entry Point ---
streamDeck.connect();

