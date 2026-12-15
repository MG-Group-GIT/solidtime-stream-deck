import {
    Membership,
    Paginated,
    Project,
    Tag,
    Response as ApiResponse,
    TimeEntry,
    TimeEntryStartRequest,
    TimeEntryStopRequest,
} from "./types";

/**
 * Error thrown for non-2xx API responses; `status` lets callers tell "not found" apart from real failures.
 */
export class ApiError extends Error {
    constructor(public readonly status: number, message: string) {
        super(message);
        this.name = 'ApiError';
    }
}

/** Upper bound for followed pages, so a misbehaving server cannot cause an endless loop. */
const MAX_PAGES = 50;

/** A hanging request would otherwise block polling (and the PI lists) forever. */
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Defines the options required to initialize the ApiClient.
 */
type ApiClientOptions = {
    baseUrl: string;
    accessToken: string;
};

/**
 * A client for making authenticated requests to the Solidtime API.
 * This class abstracts the raw fetch calls into dedicated, typed methods.
 */
export class ApiClient {
    private options: ApiClientOptions;
    // Difference between the server clock and this computer's clock, learned from the HTTP "Date" header.
    private clockOffsetMs = 0;

    constructor(options: ApiClientOptions) {
        if (!options.baseUrl || !options.accessToken) {
            throw new Error('ApiClient requires a baseUrl and accessToken.');
        }
        this.options = options;
    }

    /**
     * Creates the standard headers required for every API request.
     */
    private getHeaders(): Headers {
        const headers = new Headers();
        headers.append('Authorization', `Bearer ${this.options.accessToken}`);
        headers.append('Content-Type', 'application/json');
        headers.append('Accept', 'application/json');
        return headers;
    }
    
    /**
     * A generic method to perform a GET request.
     */
    private async get<T>(path: string): Promise<T> {
        const url = `${this.options.baseUrl}${path}`;
        const response = await fetch(url, {
            method: 'GET',
            headers: this.getHeaders(),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        return this.handleResponse<T>(response);
    }

    /**
     * A generic method to perform a POST request.
     */
    private async post<T>(path: string, body: unknown): Promise<T> {
        const url = `${this.options.baseUrl}${path}`;
        const response = await fetch(url, {
            method: 'POST',
            headers: this.getHeaders(),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            body: JSON.stringify(body),
        });
        return this.handleResponse<T>(response);
    }

    /**
     * A generic method to perform a PUT request.
     */
    private async put<T>(path: string, body: unknown): Promise<T> {
        const url = `${this.options.baseUrl}${path}`;
        const response = await fetch(url, {
            method: 'PUT',
            headers: this.getHeaders(),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            body: JSON.stringify(body),
        });
        return this.handleResponse<T>(response);
    }

    /**
     * A generic method to perform a PATCH request.
     */
    private async patch<T>(path: string, body: unknown): Promise<T> {
        const url = `${this.options.baseUrl}${path}`;
        const response = await fetch(url, {
            method: 'PATCH',
            headers: this.getHeaders(),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            body: JSON.stringify(body),
        });
        return this.handleResponse<T>(response);
    }

    /**
     * Handles the response from the fetch call, checking for errors.
     */
    private async handleResponse<T>(response: globalThis.Response): Promise<T> {
        this.learnClockOffset(response.headers.get('date'));
        if (!response.ok) {
            const errorBody = await response.text();
            throw new ApiError(response.status, `API Error: ${response.status} ${response.statusText} - ${errorBody}`);
        }
        
        // Handle 204 No Content responses
        if (response.status === 204) {
            return {} as T;
        }

        return response.json() as Promise<T>;
    }

    /**
     * Remembers how far this computer's clock is off from the server. Start and end times are sent by the
     * client, so a skewed clock (e.g. a VM) made timers start "in the future" and show far too little time.
     * The header only has second precision, so offsets below 2 s are ignored to avoid jitter.
     */
    private learnClockOffset(dateHeader: string | null): void {
        if (!dateHeader) return;
        const serverMs = Date.parse(dateHeader);
        if (Number.isNaN(serverMs)) return;
        const offset = serverMs + 500 - Date.now(); // +500: the header is truncated to the full second
        this.clockOffsetMs = Math.abs(offset) >= 2000 ? offset : 0;
    }

    /** Current time according to the server clock (falls back to the local clock until a response arrived). */
    public serverNow(): Date {
        return new Date(Date.now() + this.clockOffsetMs);
    }

    /** Current server time in the format solidtime expects ("YYYY-MM-DDTHH:MM:SSZ"). */
    public serverNowIso(): string {
        return this.serverNow().toISOString().split('.')[0] + 'Z';
    }

    /**
     * Fetches every page of a paginated list endpoint. Solidtime returns only 15 items per page by default,
     * so reading just the first page silently drops projects and tags.
     */
    private async getAllPages<T>(path: string): Promise<{ data: T[] }> {
        const separator = path.includes('?') ? '&' : '?';
        const data: T[] = [];
        for (let page = 1; page <= MAX_PAGES; page++) {
            const res = await this.get<Paginated<T>>(`${path}${separator}page=${page}`);
            data.push(...(res.data || []));
            if (!res.meta || page >= res.meta.last_page) break;
        }
        return { data };
    }

    // =================================================================
    //  Dedicated Endpoint Methods
    // =================================================================

    /**
     * Fetches the memberships for the current user.
     * Corresponds to: GET /v1/users/me/memberships
     */
    public getMemberships(): Promise<ApiResponse<Membership[]>> {
        return this.get('/v1/users/me/memberships');
    }

    /**
     * Fetches all non-archived projects for a given organization.
     * Corresponds to: GET /v1/organizations/{org}/projects?archived=false
     * @param organizationId The ID of the organization.
     */
    public getActiveProjects(organizationId: string): Promise<{ data: Project[] }> {
        return this.getAllPages<Project>(`/v1/organizations/${organizationId}/projects?archived=false`);
    }

    /**
     * Fetches the currently active time entry for the user.
     * Corresponds to: GET /v1/users/me/time-entries/active
     */
    public getActiveTimeEntry(): Promise<ApiResponse<TimeEntry>> {
        return this.get('/v1/users/me/time-entries/active');
    }

    /**
     * Like getActiveTimeEntry, but resolves to `undefined` when no timer is running (solidtime answers 404).
     * Any other failure (network, 401, 500) is thrown, so callers never mistake an outage for "nothing running".
     */
    public async findActiveTimeEntry(): Promise<TimeEntry | undefined> {
        try {
            return (await this.getActiveTimeEntry()).data;
        } catch (err) {
            if (err instanceof ApiError && err.status === 404) return undefined;
            throw err;
        }
    }

    /**
     * Creates a new time entry (starts a timer).
     * Corresponds to: POST /v1/organizations/{org}/time-entries
     * @param organizationId The ID of the organization.
     * @param data The details for the new time entry.
     */
    public startTimeEntry(organizationId: string, data: TimeEntryStartRequest): Promise<ApiResponse<TimeEntry>> {
        return this.post(`/v1/organizations/${organizationId}/time-entries`, data);
    }

    /**
     * Updates a time entry, typically to stop it.
     * Corresponds to: PUT /v1/organizations/{org}/time-entries/{id}
     * @param organizationId The ID of the organization.
     * @param timeEntryId The ID of the time entry to update.
     * @param data The update payload (e.g., the end time).
     */
    public stopTimeEntry(organizationId: string, timeEntryId: string, data: TimeEntryStopRequest): Promise<ApiResponse<TimeEntry>> {
        return this.put(`/v1/organizations/${organizationId}/time-entries/${timeEntryId}`, data);
    }

    /**
     * Lists tags for an organization.
     * GET /v1/organizations/{organization}/tags
     */
    public getTags(organizationId: string): Promise<{ data: Tag[] }> {
        return this.getAllPages<Tag>(`/v1/organizations/${organizationId}/tags`);
    }

    /**
     * Patches one or more time entries for an organization.
     * PATCH /v1/organizations/{organization}/time-entries
     * Note: Do not log tag IDs or sensitive payload details.
     */
    public patchTimeEntries(
        organizationId: string,
        ids: string[],
        changes: Partial<{ tags: string[]; description: string | null }>
    ): Promise<ApiResponse<TimeEntry[]>> {
        return this.patch(`/v1/organizations/${organizationId}/time-entries`, { ids, changes });
    }
}
