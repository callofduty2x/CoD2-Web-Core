import type * as THREE from 'three';
import { AnimatedModel, type ModelAttachment } from './animated.js';
import type { AssetManager } from './assets.js';
import type { ModelMaterials } from './models.js';
import { ReadPriority } from '@cod2-web/vfs';

/** A model of a `ModelLibrary`: loaded (null when it is missing) or not yet (`model` undefined). */
interface LibraryEntry {
    body: string;
    attachments: readonly ModelAttachment[];
    model: AnimatedModel | null | undefined;
    /** A frame waits for it (`get`): its files do not wait behind the rest of the game's (`ReadPriority.Low`). */
    wanted: boolean;
}

/** The most models whose programs compile at once (`ModelLibrary.run`). */
const PREPARING = 4;

function entryKey(body: string, attachments: readonly ModelAttachment[]): string {
    return `${body}|${attachments.map((a) => `${a.model}@${a.tag ?? ''}`).join(',')}`;
}

/**
 * Not the game's: the models of the entities of a world, each made once and kept: the game has what it registered at
 * hand when an entity needs it (`CG_RegisterGraphics`, `CG_LoadClientInfo`), here files load and materials are made by
 * promises that end between frames. A model is made away from the frames, one a task, with its geometries and its
 * materials' programs (`prepare`); from then on `get` has it at once and `AnimatedModel.instance` makes an entity's in
 * the frame that needs it, in one synchronous pass, whole. The kept models hold their geometries: the last entity of a
 * model going does not free them for the next one to build again. What `get` asks for is made at once, what `load`
 * asks for once `makeAhead` says so: the first view waits only for what it draws.
 */
export class ModelLibrary {
    private readonly entries = new Map<string, LibraryEntry>();
    /** The models to make, the next one first. */
    private readonly queue: LibraryEntry[] = [];
    /** What `load` asked for before `makeAhead`. */
    private readonly ahead: LibraryEntry[] = [];
    private aheadStarted = false;
    /** The models being made: the one built now, the ones whose programs compile (`prepare`). */
    private readonly making = new Set<LibraryEntry>();
    private running = false;
    private disposed = false;

    /**
     * @param assets what a frame waits for loads through it, the rest through its `ReadPriority.Low` view
     * @param materials the world's
     * @param prepare what a model waits for before it counts as made (its programs compiled), on its `object`
     */
    constructor(private readonly assets: AssetManager, readonly materials: ModelMaterials, private readonly prepare: ((object: THREE.Object3D) => Promise<void>) | null) {}

    /** Models are still being made. */
    get pending(): boolean {
        return this.running || this.queue.length + this.ahead.length > 0;
    }

    /** Asks for a model that will be needed, made after what is asked for already. */
    load(body: string, attachments: readonly ModelAttachment[] = []): void {
        const key = entryKey(body, attachments);
        if (!this.entries.has(key)) {
            (this.aheadStarted ? this.queue : this.ahead).push(this.add(key, body, attachments));
            this.start();
        }
    }

    /** What `load` asked for is made from now on, what it asks for later at once. */
    makeAhead(): void {
        this.aheadStarted = true;
        this.queue.push(...this.ahead.splice(0));
        this.start();
    }

    /** The model of parts when it is made (null: it is missing); undefined while it is, ahead of the others (the frame waits for it). */
    get(body: string, attachments: readonly ModelAttachment[] = []): AnimatedModel | null | undefined {
        const key = entryKey(body, attachments);
        const entry = this.entries.get(key) ?? this.add(key, body, attachments);
        if (entry.model === undefined && !this.making.has(entry)) {
            entry.wanted = true;
            for (const list of [this.queue, this.ahead]) {
                const i = list.indexOf(entry);
                if (i >= 0) {
                    list.splice(i, 1);
                }
            }
            this.queue.unshift(entry);
            this.start();
        }
        return entry.model;
    }

    /** Frees the models, those being made too once made. */
    dispose(): void {
        this.disposed = true;
        this.queue.length = this.ahead.length = 0;
        for (const entry of this.entries.values()) {
            entry.model?.dispose();
        }
        this.entries.clear();
    }

    private add(key: string, body: string, attachments: readonly ModelAttachment[]): LibraryEntry {
        const entry: LibraryEntry = { body, attachments, model: undefined, wanted: false };
        this.entries.set(key, entry);
        return entry;
    }

    private start(): void {
        if (!this.running && this.queue.length) {
            this.running = true;
            void this.run();
        }
    }

    /**
     * Makes the models of the queue, one a task: the frames go on between them. A model's programs compile (`prepare`:
     * the browser's parallel compile) while the next ones are built, `PREPARING` at most at once; each counts as made
     * once they are compiled.
     */
    private async run(): Promise<void> {
        const preparing: Promise<void>[] = [];
        for (;;) {
            const entry = this.queue.shift();
            if (!entry) {
                // The last ones compile; what was asked for meanwhile is made after them
                const first = preparing.shift();
                if (!first) {
                    break;
                }
                await first;
                continue;
            }
            this.making.add(entry);
            let model: AnimatedModel | null = null;
            try {
                model = await AnimatedModel.create(entry.wanted ? this.assets : this.assets.at(ReadPriority.Low), entry.body, [...entry.attachments], { materials: this.materials });
            } catch (e) {
                console.warn(e);
            }
            if (this.disposed) {
                model?.dispose();
                break;
            }
            const made = model;
            // The programs of every LOD (`prepare` compiles those of what is visible as it is called)
            const shown = made?.showEveryLod();
            const prepared = made && this.prepare ? this.prepare(made.object).catch((e: unknown) => console.warn(e)) : Promise.resolve();
            shown?.();
            preparing.push(prepared.then(() => {
                if (this.disposed) {
                    made?.dispose();
                    return;
                }
                entry.model = made;
                this.making.delete(entry);
            }));
            if (preparing.length >= PREPARING) {
                await preparing.shift();
            }
            await new Promise((resolve) => setTimeout(resolve));
        }
        this.running = false;
    }
}
