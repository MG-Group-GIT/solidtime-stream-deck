import type { JsonValue } from "@elgato/utils";
import { action, SendToPluginEvent, WillAppearEvent, WillDisappearEvent, SingletonAction, streamDeck, KeyDownEvent, KeyUpEvent, DidReceiveSettingsEvent, KeyAction } from "@elgato/streamdeck";
import { ApiClient } from "../api/client";
import { Project, TimeEntry, Membership, Tag, TimeEntryStopRequest } from "../api/types";
import { ActionSettings, GlobalSettings, resolveStopMode } from "../settings";
import { formatKeyTime, normalizeColor, runningKeyImage } from "../key-image";
import { parseReasons, promptStopReason } from "../stop-reason-dialog";

// IMPORTANT: These state indices must match the order of the "States" array
// in `de.moa.solidtime-deck.sdPlugin/manifest.json`.
// 0 = Not Running, 1 = Running
const STOPPED_STATE = 0;
const RUNNING_STATE = 1;

// Define the shape of the context object passed from the main plugin file.
type PluginContext = {
    triggerPoll: () => void;
    triggerRefresh: () => Promise<void>;
    getActiveTimeEntry: () => TimeEntry | undefined;
    getProjectsForOrg: (orgId: string, opts?: { refresh?: boolean }) => Promise<Project[]>;
    getMemberIdForOrg: (orgId: string) => string | undefined;
    getTagsForOrg: (orgId: string, opts?: { refresh?: boolean }) => Promise<Tag[]>;
    getGlobalSettings: () => GlobalSettings;
};

/**
 * Formats a duration in seconds into a human-readable string (e.g., "1d 2h 5m" or "55s").
 * - Shows only seconds for the first minute for immediate feedback.
 * - Omits seconds after the first minute for a cleaner display.
 * @param totalSeconds The total seconds to format.
 * @returns The formatted time string.
 */
function formatElapsedTime(totalSeconds: number): string {
    if (totalSeconds < 0) totalSeconds = 0;

    if (totalSeconds < 60) {
        return `${Math.floor(totalSeconds)}s`;
    }

    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);

    const parts: string[] = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0) parts.push(`${minutes}m`);

    if (parts.length === 0) {
        return `${Math.floor(totalSeconds / 60)}m`;
    }

    return parts.join(' ');
}

/**
 * Normalizes a tagIds setting value (array, single string or missing) to string[].
 */
function normalizeTagIds(v: unknown): string[] | undefined {
    if (Array.isArray(v)) return v.filter(Boolean).map(String);
    if (v == null) return undefined;
    // handle single value
    if (typeof v === 'string') return v ? [v] : [];
    return undefined;
}


@action({ UUID: "de.moa.solidtime-deck.toggle-project" })
export class ToggleProjectAction extends SingletonAction<ActionSettings> {
    // Properties to hold the shared API client and data from the main plugin.
    private apiClient?: ApiClient;
    private memberships: Membership[] = [];
    private triggerPoll?: () => void;
    private triggerRefresh?: () => Promise<void>;
    private getActiveTimeEntry?: () => TimeEntry | undefined;
    private getProjectsForOrg?: (orgId: string, opts?: { refresh?: boolean }) => Promise<Project[]>;
    private getMemberIdForOrg?: (orgId: string) => string | undefined;
    private getTagsForOrg?: (orgId: string, opts?: { refresh?: boolean }) => Promise<Tag[]>;
    private getGlobalSettings?: () => GlobalSettings;

    // A cache to store the last title set for each button, preventing unnecessary updates and flickering.
    private lastTitles: Map<string, string> = new Map();
    private lastSettingsByActionId: Map<string, ActionSettings> = new Map();
    // Last look sent per button ("stopped" or the running color), so the image is only re-sent on changes.
    private lastLooks: Map<string, string> = new Map();
    // While the stop popup is open, further key presses are ignored so only one popup exists at a time.
    private isPromptOpen = false;

    // --- Public Methods for Plugin Control ---

    public setApiClient(apiClient: ApiClient): void {
        this.apiClient = apiClient;
    }

    public setMemberships(memberships: Membership[]): void {
        this.memberships = memberships;
    }

    public setContext(context: PluginContext): void {
        this.triggerPoll = context.triggerPoll;
        this.triggerRefresh = context.triggerRefresh;
        this.getActiveTimeEntry = context.getActiveTimeEntry;
        this.getProjectsForOrg = context.getProjectsForOrg;
        this.getMemberIdForOrg = context.getMemberIdForOrg;
        this.getTagsForOrg = context.getTagsForOrg;
        this.getGlobalSettings = context.getGlobalSettings;
    }

    // --- Title and State Update Logic ---

    /**
     * Calculates and sets the title for a given action based on its settings and the current running timer.
     */
    private async updateTitle(action: KeyAction<ActionSettings>, settings: ActionSettings, activeEntry: TimeEntry | undefined): Promise<void> {
        const { projectId, organizationId, showElapsedTime = true, titleOverride } = settings;

        if (!projectId) {
            this.conditionallySetTitle(action, '');
            return;
        }

        const isRunning = activeEntry && activeEntry.project_id === projectId;

        let baseTitle = titleOverride || '';
        if (!baseTitle) {
            let projectName = '';
            if (organizationId && this.getProjectsForOrg) {
                try {
                    const projects = await this.getProjectsForOrg(organizationId);
                    const project = projects.find(p => p.id === projectId);
                    projectName = project ? project.name : '';
                } catch {
                    projectName = '';
                }
            }
            baseTitle = projectName;
        }

        let finalTitle = baseTitle;
        if (isRunning && showElapsedTime) {
            const startTime = new Date(activeEntry.start);
            const now = this.apiClient ? this.apiClient.serverNow() : new Date();
            const elapsedSeconds = (now.getTime() - startTime.getTime()) / 1000;
            const elapsedTimeString = formatKeyTime(elapsedSeconds);
            finalTitle = baseTitle ? `${baseTitle}\n${elapsedTimeString}` : elapsedTimeString;
        }
        
        this.conditionallySetTitle(action, finalTitle);
    }

    /**
     * A helper method that only calls `action.setTitle()` if the new title is different from the cached one, preventing flickering.
     */
    private conditionallySetTitle(action: KeyAction<ActionSettings>, newTitle: string): void {
        const lastTitle = this.lastTitles.get(action.id);
        
        if (lastTitle !== newTitle) {
            action.setTitle(newTitle);
            this.lastTitles.set(action.id, newTitle);
        }
    }

    /**
     * Shows the key as running (filled with the chosen color) or stopped (manifest image).
     * The color image is sent right after switching to the running state and again on every color change,
     * instead of once in advance for a hidden state (which left the running key on the manifest green).
     */
    private async applyKeyLook(action: KeyAction<ActionSettings>, settings: ActionSettings, running: boolean): Promise<void> {
        const look = running ? normalizeColor(settings.runningColor) : "stopped";
        if (this.lastLooks.get(action.id) === look) {
            // Image unchanged, but re-assert the state: Stream Deck may have switched it on its own.
            await action.setState(running ? RUNNING_STATE : STOPPED_STATE);
            return;
        }
        this.lastLooks.set(action.id, look);
        if (running) {
            await action.setState(RUNNING_STATE);
            await action.setImage(runningKeyImage(look), { state: RUNNING_STATE });
        } else {
            await action.setImage(undefined, { state: RUNNING_STATE }); // back to the manifest image
            await action.setState(STOPPED_STATE);
        }
    }

    /**
     * Called every second: advances the elapsed time on running keys from the cached active entry,
     * without any API request (the 5 s poll keeps the entry itself up to date).
     */
    public async tickRunningTitles(): Promise<void> {
        const activeEntry = this.getActiveTimeEntry ? this.getActiveTimeEntry() : undefined;
        if (!activeEntry?.project_id) return;
        for (const action of this.actions) {
            if (!action.isKey()) continue;
            const settings = this.lastSettingsByActionId.get(action.id);
            if (!settings || settings.projectId !== activeEntry.project_id || settings.showElapsedTime === false) continue;
            await this.updateTitle(action, settings, activeEntry);
        }
    }

    /**
     * The main refresh function called by the polling timer. It iterates through all visible buttons
     * and updates their state and title to match the latest data from the API.
     */
    public async updateAllButtonStates(activeEntry: TimeEntry | undefined): Promise<void> {
        // Iterate sequentially using `for...of` with `await` to prevent race conditions.
        for (const action of this.actions) {
            if (!action.isKey()) continue;

            const settings = await action.getSettings();

            if (!settings.projectId) {
                await this.applyKeyLook(action, settings, false);
                this.conditionallySetTitle(action, '');
                continue;
            }

            const isRunning = !!activeEntry && activeEntry.project_id === settings.projectId;
            await this.applyKeyLook(action, settings, isRunning);

            await this.updateTitle(action, settings, activeEntry);
        }
    }
    
    // --- Stream Deck Lifecycle and Event Handlers ---

    /**
     * Called by the SDK automatically when a user changes a setting for a button in the UI.
     * This allows for instant visual feedback without waiting for the next poll.
     */
    override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<ActionSettings>): Promise<void> {
        if (!ev.action.isKey()) return;

        const newSettings = ev.payload.settings || {};
        const activeEntryForTitle = this.getActiveTimeEntry ? this.getActiveTimeEntry() : undefined;

        // This event also fires in response to our own getSettings() calls (e.g. every poll), not only
        // when the PI changes something. If we have no previous snapshot for this button (plugin just
        // started), there is nothing to diff against: just remember the settings. Treating the empty
        // snapshot as "organization changed" used to wipe the button's saved tags after every restart.
        const prev = this.lastSettingsByActionId.get(ev.action.id);
        if (!prev) {
            this.lastSettingsByActionId.set(ev.action.id, { ...newSettings, tagIds: normalizeTagIds(newSettings.tagIds) || [] });
            await this.updateTitle(ev.action, newSettings, activeEntryForTitle);
            return;
        }

        const prevTagIds = normalizeTagIds((prev as any).tagIds) || [];
        const newTagIds = normalizeTagIds((newSettings as any).tagIds) || [];
        const prevDescription = typeof (prev as any).description === 'string' ? (prev as any).description : '';
        const newDescription = typeof (newSettings as any).description === 'string' ? (newSettings as any).description : '';

        // If organization changed (including first set or clear), clear tagIds to avoid cross-org tags lingering
        const prevOrg = (prev.organizationId ?? '');
        const newOrg = (newSettings.organizationId ?? '');
        const orgChanged = prevOrg !== newOrg;
        if (orgChanged){
            streamDeck.logger.info(`Organization changed from '${prevOrg}' to '${newOrg}' (clearing ${newTagIds.length} tag(s))`);
            if (newTagIds.length > 0) {
                try {
                    await ev.action.setSettings({ ...newSettings, tagIds: [] });
                } catch {}
            }
            try {
                // Notify the specific PI for this action context
                streamDeck.ui.sendToPropertyInspector({
                    event: "organizationChanged",
                    organizationId: newOrg || ""
                });
              } catch (err) {
                streamDeck.logger.error("Failed to send organizationChanged to PI", err);
              }
            // Push the new organization's projects and tags to the PI. The datasource selects pick up
            // these messages directly. Doing it here (the settings are saved by now) avoids the race where
            // the PI asked for projects before the new organization was stored and got an empty list.
            await this.pushListsForOrg(newOrg);
        }

        // If tags changed and the corresponding entry is running for same org+project, patch tags
        const tagsChanged = JSON.stringify(prevTagIds.slice().sort()) !== JSON.stringify(newTagIds.slice().sort());
        const descriptionChanged = prevDescription !== newDescription;
        if ((tagsChanged || descriptionChanged) && this.apiClient) {
            const activeEntry = this.getActiveTimeEntry ? this.getActiveTimeEntry() : undefined;
            if (
                activeEntry &&
                newSettings.projectId &&
                newSettings.organizationId &&
                activeEntry.project_id === newSettings.projectId &&
                activeEntry.organization_id === newSettings.organizationId
            ) {
                try {
                    // Prepare changes without logging sensitive payload
                    const changes: any = {};
                    if (tagsChanged) changes.tags = newTagIds;
                    if (descriptionChanged) changes.description = (newDescription.trim() === '' ? null : newDescription);
                    if (Object.keys(changes).length > 0) {
                        await this.apiClient.patchTimeEntries(newSettings.organizationId, [activeEntry.id], changes);
                    }
                } catch (err) {
                    streamDeck.logger.error('Failed to patch tags for active entry.');
                    // Non-blocking PI error message
                    streamDeck.ui.sendToPropertyInspector({
                        event: 'tagsPatchError',
                        message: 'Failed to update tags on the running entry.'
                    });
                }
            }
        }

        // Cache latest settings for next diff and update title
        // On an org change the tags were just cleared above, so cache what was actually saved.
        this.lastSettingsByActionId.set(ev.action.id, { ...newSettings, tagIds: orgChanged ? [] : newTagIds });
        // A new color must show right away if this button's timer is running.
        const runningNow = !!activeEntryForTitle && !!newSettings.projectId && activeEntryForTitle.project_id === newSettings.projectId;
        await this.applyKeyLook(ev.action, newSettings, runningNow);
        await this.updateTitle(ev.action, newSettings, activeEntryForTitle);
    }
    
    /**
     * The core logic that runs when a user presses a key.
     */
    override async onKeyDown(ev: KeyDownEvent<ActionSettings>): Promise<void> {
        if (!this.apiClient) {
            streamDeck.logger.warn("Key pressed before plugin was configured.");
            ev.action.showAlert();
            return;
        }
        if (this.isPromptOpen) {
            streamDeck.logger.info("Key pressed while the stop popup is open; ignoring.");
            return;
        }

        const { projectId, organizationId, billable = true } = ev.payload.settings;
        if (!projectId) {
            streamDeck.logger.info("Key pressed on a button with no project assigned.");
            return;
        }
        if (!organizationId) {
            streamDeck.logger.warn("No organization selected for this button.");
            ev.action.showAlert();
            return;
        }

        const memberId = this.getMemberIdForOrg ? this.getMemberIdForOrg(organizationId) : undefined;
        if (!memberId) {
            streamDeck.logger.error(`No membership found for org ${organizationId}.`);
            ev.action.showAlert();
            return;
        }

        try {
            // Only "404 = nothing running" counts as no entry. Any other failure aborts, otherwise an outage
            // would start a second timer instead of stopping the running one.
            const activeEntry = await this.apiClient.findActiveTimeEntry();

            const isThisProjectRunning = activeEntry?.project_id === projectId;
            // Captured at key press, so time spent in the stop popup is not tracked.
            // Uses the server clock: the computer running Stream Deck may be off (VMs often are).
            const nowWithoutMilliseconds = this.apiClient.serverNowIso();

            if (isThisProjectRunning) {
                // Stop in the org where the active entry is running (could be different)
                await this.stopEntry(activeEntry!, nowWithoutMilliseconds, ev.payload.settings);
            } else {
                if (activeEntry) {
                    // Solidtime allows only one running entry per user, so switching stops the old one.
                    // If the popup for the old entry is cancelled, keep it running and don't start the new one.
                    const stopped = await this.stopEntry(activeEntry, nowWithoutMilliseconds, ev.payload.settings);
                    if (!stopped) return;
                }

                await this.apiClient.startTimeEntry(organizationId, {
                    member_id: memberId,
                    project_id: projectId,
                    start: nowWithoutMilliseconds,
                    billable: billable,
                    // include selected tag IDs on start; avoid logging sensitive details elsewhere
                    tags: Array.isArray(ev.payload.settings.tagIds) ? ev.payload.settings.tagIds : [],
                    // include description if provided
                    ...(typeof ev.payload.settings.description === 'string' && ev.payload.settings.description.trim() !== ''
                        ? { description: ev.payload.settings.description }
                        : {})
                });
            }
        } catch (error) {
            streamDeck.logger.error('Failed to toggle timer:', error);
            ev.action.showAlert();
        } finally {
            // Trigger an immediate poll to sync all buttons with the new true state.
            this.triggerPoll?.();
        }
    }

    /**
     * Stream Deck toggles a two-state key by itself on key release. Put back the state that matches the
     * timer right away (the poll after the key press sets the new state once the API answered).
     */
    override async onKeyUp(ev: KeyUpEvent<ActionSettings>): Promise<void> {
        if (!ev.action.isKey()) return;
        const settings = ev.payload.settings || {};
        const active = this.getActiveTimeEntry ? this.getActiveTimeEntry() : undefined;
        this.lastLooks.delete(ev.action.id);
        await this.applyKeyLook(ev.action, settings, !!active && !!settings.projectId && active.project_id === settings.projectId);
    }

    /**
     * Stops a time entry. Depending on the button's "Beim Stoppen" setting, a popup asks for the reason,
     * a fixed text is saved, or the description is left as is.
     * @param pressedSettings Settings of the pressed key; used when no button for the entry's project is known.
     * @returns `false` if the user cancelled the popup (the entry keeps running), otherwise `true`.
     */
    private async stopEntry(entry: TimeEntry, end: string, pressedSettings: ActionSettings): Promise<boolean> {
        const request: TimeEntryStopRequest = { end };
        const globalSettings = this.getGlobalSettings ? this.getGlobalSettings() : {};
        // When switching projects, the entry being stopped belongs to another button: use that button's choice.
        const ownerSettings = [...this.lastSettingsByActionId.values()].find(
            s => s.projectId === entry.project_id && s.organizationId === entry.organization_id
        ) ?? pressedSettings;
        const mode = resolveStopMode(ownerSettings, globalSettings);

        if (mode === "text") {
            const text = (ownerSettings.stopText ?? '').trim();
            if (text !== '') request.description = text;
        } else if (mode === "popup") {
            this.isPromptOpen = true;
            try {
                let projectName = '';
                if (entry.project_id && this.getProjectsForOrg) {
                    try {
                        const projects = await this.getProjectsForOrg(entry.organization_id);
                        projectName = projects.find(p => p.id === entry.project_id)?.name ?? '';
                    } catch {}
                }
                const elapsed = formatElapsedTime((Date.parse(end) - Date.parse(entry.start)) / 1000);

                const reason = await promptStopReason({
                    title: 'Solidtime – Zeiterfassung beenden',
                    message: `${projectName || 'Projekt'} (${elapsed})\nMit welchem Grund soll der Eintrag gespeichert werden?`,
                    reasons: parseReasons(globalSettings.stopReasons),
                    initial: entry.description ?? '',
                }, { executionPolicyBypass: globalSettings.popupExecutionPolicyBypass === true });
                if (reason === null) {
                    streamDeck.logger.info("Stop popup cancelled; timer keeps running.");
                    return false;
                }
                request.description = reason.trim() === '' ? null : reason.trim();
            } catch (error) {
                // Never block stopping the timer just because the popup could not be shown.
                streamDeck.logger.error('Failed to show stop reason popup, stopping without reason:', error);
            } finally {
                this.isPromptOpen = false;
            }
        }

        await this.apiClient!.stopTimeEntry(entry.organization_id, entry.id, request);
        return true;
    }

    /**
     * Sends the project and tag lists of an organization to the property inspector.
     */
    private async pushListsForOrg(orgId: string): Promise<void> {
        try {
            const projects = orgId && this.getProjectsForOrg ? await this.getProjectsForOrg(orgId, { refresh: true }) : [];
            streamDeck.ui.sendToPropertyInspector({
                event: "getProjects",
                items: projects.map(project => ({ label: project.name, value: project.id })),
            });
            const tags = orgId && this.getTagsForOrg ? await this.getTagsForOrg(orgId) : [];
            streamDeck.ui.sendToPropertyInspector({
                event: "getTags",
                items: tags.map((tag: Tag) => ({ label: tag.name, value: tag.id })),
            });
        } catch (err) {
            streamDeck.logger.error("Failed to push project/tag lists to PI", err);
        }
    }

    override onWillAppear(ev: WillAppearEvent<ActionSettings>): void {
        if (!ev.action.isKey()) return;
        // Seed the diff baseline with the persisted settings so later events compare against reality.
        const settings = ev.payload.settings || {};
        this.lastSettingsByActionId.set(ev.action.id, { ...settings, tagIds: normalizeTagIds(settings.tagIds) || [] });
        this.lastLooks.delete(ev.action.id);
        const active = this.getActiveTimeEntry ? this.getActiveTimeEntry() : undefined;
        void this.applyKeyLook(ev.action, settings, !!active && !!settings.projectId && active.project_id === settings.projectId);
    }

    /**
     * Cleans up the title cache when a button disappears to prevent memory leaks.
     */
    override onWillDisappear(ev: WillDisappearEvent<ActionSettings>): void {
        this.lastTitles.delete(ev.action.id);
        this.lastLooks.delete(ev.action.id);
    }

    /**
     * Listens for messages from the Property Inspector UI, primarily to handle the project list datasource request.
     */
    override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, ActionSettings>): Promise<void> {
        if (!(ev.payload instanceof Object) || !("event" in ev.payload)) {
            return;
        }

        // Handle the request for the organization list
        if (ev.payload.event === "getOrganizations") {
            streamDeck.logger.info("UI is requesting the list of organizations."); // Your requested log.

            // If this is a refresh, or nothing was loaded yet (e.g. the first fetch failed), re-fetch the data.
            const isRefresh = "isRefresh" in ev.payload && ev.payload.isRefresh === true;
            if (this.triggerRefresh && (isRefresh || this.memberships.length === 0)) {
                streamDeck.logger.info("Refresh triggered for organizations. Fetching new data...");
                await this.triggerRefresh();
            }

            const organizationItems = this.memberships.map(m => ({
                label: m.organization.name,
                value: m.organization.id
            }));
            streamDeck.ui.sendToPropertyInspector({
                event: "getOrganizations",
                items: organizationItems
            });
            return;
        }

        // Handle the request for the project list
        if (ev.payload.event === "getProjects") {
            const settings = await ev.action.getSettings();
            const orgId = settings?.organizationId;
            const isRefresh = "isRefresh" in ev.payload && (ev.payload as any).isRefresh === true;

            if (!orgId || !this.getProjectsForOrg) {
                streamDeck.ui.sendToPropertyInspector({ event: "getProjects", items: [] });
                return;
            }

            if (this.triggerRefresh && isRefresh) {
                // Forcing org projects refresh only
                await this.getProjectsForOrg(orgId, { refresh: true });
            }

            const projects = await this.getProjectsForOrg(orgId);
            const projectItems = projects.map(project => ({ label: project.name, value: project.id }));
            streamDeck.ui.sendToPropertyInspector({ event: "getProjects", items: projectItems });
        }

        // Handle the request for the tags list
        if (ev.payload.event === "getTags") {
            const settings = await ev.action.getSettings();
            const orgId = settings?.organizationId;
            const isRefresh = "isRefresh" in ev.payload && (ev.payload as any).isRefresh === true;

            if (!orgId || !this.getTagsForOrg) {
                streamDeck.ui.sendToPropertyInspector({ event: "getTags", items: [] });
                return;
            }

            if (isRefresh) {
                await this.getTagsForOrg(orgId, { refresh: true });
            }

            const tags = await this.getTagsForOrg(orgId);
            const tagItems = tags.map((tag: Tag) => ({ label: tag.name, value: tag.id }));
            streamDeck.ui.sendToPropertyInspector({ event: "getTags", items: tagItems });
        }
    }
}
