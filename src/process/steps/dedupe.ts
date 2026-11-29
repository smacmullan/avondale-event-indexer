import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { token_set_ratio } from 'fuzzball';
import type { EventRecord } from '../../definitions.ts';
import type { ProcessStep } from '../processStep.ts';

/** Scoring and merge controls for dedupe(). Current values are in DEFAULT_DEDUPE_CONFIG. */
export type DedupeConfig = {
    /** Scores at or above this are removed automatically. Non-identical start times are capped below this threshold. */
    autoRemoveThreshold: number;
    /** Lowest score considered a possible match. Scores below this are ignored; review-band matches need a reviewer to be removed. */
    reviewThreshold: number;
    /** Contribution of the event-name similarity to the field-based score. The two weights should sum to 1. */
    nameWeight: number;
    /** Contribution of the organizer-name similarity to the field-based score. The two weights should sum to 1. */
    locationWeight: number;
    /** Minimum name similarity required for the field-based score to count. */
    nameFloor: number;
    /** Minimum organizer-name similarity required for the field-based score to count. */
    locationFloor: number;
    /** Minimum raw similarity of the combined name and organizer strings before the pooled score is used. */
    pooledMin: number;
    /** Multiplier applied to the pooled score after it clears pooledMin. */
    pooledFactor: number;
    /** Maximum difference between start times for two events to be compared, in minutes. */
    timeWindowMinutes: number;
    /** Points subtracted from the score per hour of start-time difference. */
    timePenaltyPerHour: number;
    /** Top-level fields never copied from the dropped event. Organizer is still merged specially, preserving its name. */
    mergeExcludeFields: readonly string[];
};

export const DEFAULT_DEDUPE_CONFIG: Readonly<DedupeConfig> = {
    autoRemoveThreshold: 85,
    reviewThreshold: 50,
    nameWeight: 0.6,
    locationWeight: 0.4,
    nameFloor: 55,
    locationFloor: 50,
    pooledMin: 90,
    pooledFactor: 0.9,
    timeWindowMinutes: 120,
    timePenaltyPerHour: 5,
    mergeExcludeFields: ['name', 'startDate', 'organizer', 'source'],
};

export type DedupeReviewMatch = {
    score: number;
    nameScore: number;
    locationScore: number;
    pooledScore: number;
    via: 'pooled' | 'fields';
    member: EventRecord;
};

export type DedupeReviewCallback = (
    existing: EventRecord,
    candidate: EventRecord,
    match: DedupeReviewMatch,
) => boolean | Promise<boolean>;

export type DedupeOptions = {
    /** Ask before removing matches in the review band. Defaults to false. */
    review?: boolean | DedupeReviewCallback;
    /** Overrides for the matching and merging defaults. */
    config?: Partial<DedupeConfig>;
};

type PreparedEvent = {
    event: EventRecord;
    original: EventRecord;
    start: number | null;
    name: string;
    location: string;
    pooled: string;
    notes: string[];
};

type TextScore = {
    score: number;
    nameScore: number;
    locationScore: number;
    pooledScore: number;
    via: 'pooled' | 'fields';
};

type Match = TextScore & {
    existing: PreparedEvent;
    member: PreparedEvent;
};

type Removal = {
    dropped: EventRecord;
    kept: EventRecord;
    score: number;
    how: 'auto' | 'confirmed';
};

type DedupeResult = {
    events: EventRecord[];
    removed: Removal[];
    changed: { before: EventRecord; after: EventRecord; notes: string[] }[];
};

/** Lowercase, strip accents and punctuation, collapse whitespace. */
function normalize(text: unknown): string {
    return String(text ?? '')
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/['\u2019\u2018`\u00b4]/g, '')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Epoch ms, or null if missing/invalid. Handles "-0500" style offsets. */
function parseStart(value: string | undefined): number | null {
    if (!value)
        return null;
    const fixed = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const time = new Date(fixed).getTime();
    return Number.isNaN(time) ? null : time;
}

function prepare(event: EventRecord, original: EventRecord): PreparedEvent {
    const name = normalize(event.name);
    const location = normalize(event.organizer?.name);
    return {
        event,
        original,
        start: parseStart(event.startDate),
        name,
        location,
        pooled: `${name} ${location}`.trim(),
        notes: [],
    };
}

function scoreText(a: PreparedEvent, b: PreparedEvent, cfg: DedupeConfig): TextScore {
    const options = { full_process: false };
    const nameScore = token_set_ratio(a.name, b.name, options);
    const locationScore = token_set_ratio(a.location, b.location, options);
    const fieldsClear = nameScore >= cfg.nameFloor && locationScore >= cfg.locationFloor;
    const fieldScore = fieldsClear
        ? cfg.nameWeight * nameScore + cfg.locationWeight * locationScore
        : 0;
    const pooledRaw = token_set_ratio(a.pooled, b.pooled, options);
    const pooledScore = pooledRaw >= cfg.pooledMin ? pooledRaw * cfg.pooledFactor : 0;

    return {
        score: Math.max(fieldScore, pooledScore),
        nameScore,
        locationScore,
        pooledScore,
        via: pooledScore > fieldScore ? 'pooled' : 'fields',
    };
}

function adjustForTime(score: number, a: PreparedEvent, b: PreparedEvent, cfg: DedupeConfig): number {
    if (score <= 0 || a.start === b.start)
        return score;
    const hours = Math.abs(a.start! - b.start!) / 3_600_000;
    return Math.min(score - hours * cfg.timePenaltyPerHour, cfg.autoRemoveThreshold - 0.1);
}

function rankOf(event: EventRecord): number {
    const rank = Number(event.source?.dedupeRank);
    return Number.isFinite(rank) ? rank : 0;
}

function chooseEventToKeep(existing: EventRecord, candidate: EventRecord): EventRecord {
    return rankOf(candidate) < rankOf(existing) ? candidate : existing;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBlank(value: unknown): boolean {
    return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

/** Recursively fill blanks in target from source without overwriting present values. */
function fillGaps(
    target: object,
    source: object,
    notes: string[],
    path: string,
    exclude: readonly string[] = [],
): void {
    for (const [key, value] of Object.entries(source)) {
        if (exclude.includes(key) || isBlank(value))
            continue;

        const targetValue = Reflect.get(target, key);
        if (isBlank(targetValue)) {
            Reflect.set(target, key, structuredClone(value));
            notes.push(`copied ${path}${key}`);
        } else if (isPlainObject(targetValue) && isPlainObject(value)) {
            fillGaps(targetValue, value, notes, `${path}${key}.`);
        }
    }
}

function mergeInto(keeper: EventRecord, dropped: EventRecord, notes: string[], exclude: readonly string[]): void {
    fillGaps(keeper, dropped, notes, '', exclude);

    // Keep the keeper's organizer name for matching, but fill any other missing organizer data.
    if (isPlainObject(dropped.organizer)) {
        if (!isPlainObject(keeper.organizer))
            Reflect.set(keeper, 'organizer', {});
        fillGaps(keeper.organizer!, dropped.organizer, notes, 'organizer.', ['name']);
    }
}

class KeptEvents {
    private readonly inOrder: PreparedEvent[] = [];
    private readonly byTimeBucket = new Map<number, PreparedEvent[]>();
    private readonly mergedInto = new Map<PreparedEvent, PreparedEvent[]>();
    private readonly bucketMs: number;
    private readonly windowMs: number;

    constructor(windowMs: number) {
        this.windowMs = windowMs;
        this.bucketMs = Math.max(windowMs, 1);
    }

    private bucketOf(record: PreparedEvent): number {
        return Math.floor(record.start! / this.bucketMs);
    }

    add(record: PreparedEvent): void {
        this.inOrder.push(record);
        if (record.start === null)
            return;
        const bucket = this.bucketOf(record);
        this.byTimeBucket.set(bucket, [...(this.byTimeBucket.get(bucket) ?? []), record]);
    }

    near(record: PreparedEvent): PreparedEvent[] {
        const bucket = this.bucketOf(record);
        return [bucket - 1, bucket, bucket + 1]
            .flatMap(b => this.byTimeBucket.get(b) ?? [])
            .filter(other => Math.abs(other.start! - record.start!) <= this.windowMs);
    }

    groupOf(kept: PreparedEvent): PreparedEvent[] {
        return [kept, ...(this.mergedInto.get(kept) ?? [])];
    }

    recordMerge(kept: PreparedEvent, dropped: PreparedEvent): void {
        this.mergedInto.set(kept, [...this.groupOf(kept).slice(1), dropped]);
    }

    replace(old: PreparedEvent, replacement: PreparedEvent): void {
        const group = this.groupOf(old).slice(1);
        this.mergedInto.delete(old);
        this.mergedInto.set(replacement, [...group, old]);

        this.inOrder[this.inOrder.indexOf(old)] = replacement;
        const oldBucket = this.byTimeBucket.get(this.bucketOf(old))!;
        oldBucket.splice(oldBucket.indexOf(old), 1);
        const newBucket = this.bucketOf(replacement);
        this.byTimeBucket.set(newBucket, [...(this.byTimeBucket.get(newBucket) ?? []), replacement]);
    }

    get events(): PreparedEvent[] {
        return this.inOrder;
    }
}

function findMatches(record: PreparedEvent, kept: KeptEvents, cfg: DedupeConfig): Match[] {
    return kept.near(record)
        .map(existing => {
            const best = kept.groupOf(existing)
                .map(member => {
                    const text = scoreText(member, record, cfg);
                    return { member, ...text, score: adjustForTime(text.score, member, record, cfg) };
                })
                .reduce((a, b) => b.score > a.score ? b : a);
            return { existing, ...best };
        })
        .filter(match => match.score >= cfg.reviewThreshold)
        .sort((a, b) => b.score - a.score);
}

async function pickMatch(
    matches: Match[],
    candidate: EventRecord,
    cfg: DedupeConfig,
    review?: DedupeReviewCallback,
): Promise<(Match & { how: Removal['how'] }) | undefined> {
    for (const match of matches) {
        if (match.score >= cfg.autoRemoveThreshold)
            return { ...match, how: 'auto' };

        if (review && await review(match.existing.event, candidate, {
            score: match.score,
            nameScore: match.nameScore,
            locationScore: match.locationScore,
            pooledScore: match.pooledScore,
            via: match.via,
            member: match.member.event,
        })) {
            return { ...match, how: 'confirmed' };
        }
    }
}

function validateConfig(config: DedupeConfig): void {
    for (const [name, value] of Object.entries({
        autoRemoveThreshold: config.autoRemoveThreshold,
        reviewThreshold: config.reviewThreshold,
        nameFloor: config.nameFloor,
        locationFloor: config.locationFloor,
        pooledMin: config.pooledMin,
    })) {
        if (!Number.isFinite(value) || value < 0 || value > 100)
            throw new RangeError(`${name} must be a number from 0 to 100`);
    }
    if (config.reviewThreshold > config.autoRemoveThreshold)
        throw new RangeError('reviewThreshold cannot be greater than autoRemoveThreshold');
    if (!Number.isFinite(config.timeWindowMinutes) || config.timeWindowMinutes < 0)
        throw new RangeError('timeWindowMinutes must be a non-negative number');
}

async function dedupeEvents(
    events: EventRecord[],
    cfg: DedupeConfig,
    review?: DedupeReviewCallback,
): Promise<DedupeResult> {
    const kept = new KeptEvents(cfg.timeWindowMinutes * 60_000);
    const removed: Removal[] = [];

    for (const original of events) {
        const record = prepare(structuredClone(original), original);

        if (record.start === null) {
            kept.add(record);
            continue;
        }

        const match = await pickMatch(findMatches(record, kept, cfg), record.event, cfg, review);
        if (!match) {
            kept.add(record);
            continue;
        }

        const existing = match.existing;
        const keeperEvent = chooseEventToKeep(existing.event, record.event);
        const droppedEvent = keeperEvent === existing.event ? record.event : existing.event;
        const mergeNotes: string[] = [];
        mergeInto(keeperEvent, droppedEvent, mergeNotes, cfg.mergeExcludeFields);

        if (keeperEvent === existing.event) {
            existing.notes.push(...mergeNotes);
            kept.recordMerge(existing, record);
        } else {
            record.notes.push(...existing.notes, ...mergeNotes);
            kept.replace(existing, record);
        }

        removed.push({ dropped: structuredClone(droppedEvent), kept: keeperEvent, score: match.score, how: match.how });
    }

    const records = kept.events;
    return {
        events: records.map(record => record.event),
        removed,
        changed: records
            .filter(record => record.notes.length > 0)
            .map(record => ({
                before: record.original,
                after: record.event,
                notes: record.notes,
            })),
    };
}

function describe(event: EventRecord, label: string): string {
    return [
        `  ${label}: ${event.name}`,
        `      start:     ${event.startDate}`,
        `      organizer: ${event.organizer?.name ?? '(none)'}`,
        `      url:       ${event.url ?? '(none)'}`,
    ].join('\n');
}

function makeInteractiveReview(): { review: DedupeReviewCallback; close: () => void } {
    const rl = createInterface({ input: stdin, output: stdout });
    return {
        close: () => rl.close(),
        review: async (existing, candidate, match) => {
            const detail = match.via === 'pooled'
                ? `name+location pooled ${match.pooledScore.toFixed(1)}`
                : `name ${match.nameScore.toFixed(1)}, location ${match.locationScore.toFixed(1)}`;
            console.log(`\n--- Possible duplicate ---\n  score ${match.score.toFixed(1)}  (${detail})`);
            console.log(describe(existing, 'A (existing)'));
            if (match.member !== existing) {
                console.log(`      (closest to an event already merged into A: "${match.member.name}")`);
            }
            console.log(describe(candidate, 'B (candidate)'));

            while (true) {
                const answer = (await rl.question('Treat as duplicates? [y]es / [n]o / [q]uit without saving: '))
                    .trim()
                    .toLowerCase();
                if (answer === 'y' || answer === 'yes')
                    return true;
                if (answer === 'n' || answer === 'no')
                    return false;
                if (answer === 'q' || answer === 'quit')
                    throw new Error('Dedupe review was quit; processed events were not saved.');
            }
        },
    };
}

/** Removes high-confidence duplicates and optionally prompts for review-band matches. */
export function dedupe(options: DedupeOptions = {}): ProcessStep {
    const cfg: DedupeConfig = { ...DEFAULT_DEDUPE_CONFIG, ...options.config };
    validateConfig(cfg);

    return {
        name: 'dedupe',
        async run(events, ctx) {
            const interactive = options.review === true ? makeInteractiveReview() : undefined;
            if (interactive && !stdin.isTTY) {
                interactive.close();
                throw new Error('Dedupe review requires an interactive terminal.');
            }

            try {
                const review = typeof options.review === 'function' ? options.review : interactive?.review;
                const result = await dedupeEvents(events, cfg, review);

                for (const removal of result.removed) {
                    const method = removal.how === 'auto' ? 'automatic duplicate of' : 'confirmed duplicate of';
                    const keptOrganizer = removal.kept.organizer?.name;
                    ctx.remove(
                        removal.dropped,
                        `${method} "${removal.kept.name}"${keptOrganizer ? ` (${keptOrganizer})` : ''} (score ${removal.score.toFixed(1)})`,
                        { organizer: removal.dropped.organizer?.name },
                    );
                }
                for (const change of result.changed) {
                    ctx.change(change.before, change.after, `filled missing details: ${change.notes.join(', ')}`);
                }
                return result.events;
            } finally {
                interactive?.close();
            }
        },
    };
}
