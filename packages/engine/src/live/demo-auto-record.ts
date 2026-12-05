import { DvarFlags, type Dvar } from '@cod2-web/game';
import type { ClientInstance } from '../client/client-instance.js';

/** What `DemoAutoRecord` does with the client's demo recording (`LiveSession`'s `record` / `stoprecord`). */
export interface DemoAutoRecordHost {
    /** A demo is being recorded by the client. */
    recording(c: ClientInstance): boolean;
    /** `record <name>`. */
    record(c: ClientInstance, name: string): void;
    /** `CL_StopRecord_f` itself (not the console's `stoprecord`, which is refused while the name is set). */
    stopRecord(c: ClientInstance): void;
    /** A demo of that name exists (`demos/<name>.dm_1` of the game folder, or one recorded this session). */
    exists(name: string): boolean;
    /** A demo is playing on the client (its server commands set the dvar too). */
    playingDemo(c: ClientInstance): boolean;
    print(c: ClientInstance, text: string): void;
}

/** The characters of a demo's name that are not a file's (CoD2x's `invalidChars`), each made `_`. */
const INVALID_NAME = /[\\/:*?"<>|]/g;

/**
 * Not the game's: CoD2x's automatic demo recording (CoD2x `demo.cpp:demo_frame`, `cmd_StopRecord`,
 * `cmd_StopRecord_onDisconnect`), a CoD2x client's (`cl_cod2x`). The server (its mod) sets the client's
 * `cl_demoAutoRecordName` (string, write protected: `setclientcvar`): at the next frame a demo being recorded stops, and
 * with a name a demo starts of that name (the characters `\ / : * ? " < > |` made `_`, `_1`, `_2` ... added while one of
 * that name exists), the dvar then the name used. While it is set the console's `stoprecord` is refused; leaving the
 * server clears it (the demo stops and is saved as any other). Set by a demo's commands while it plays, it is cleared
 * (ignored). No upload (CoD2x's `cl_demoAutoRecordUploadUrl`): the demo is the browser's, saved as a download.
 */
export class DemoAutoRecord {
    /** The clients whose name changed since their last frame. */
    private readonly pending = new WeakSet<ClientInstance>();
    /** The dvar is being set here (no change to act on). */
    private setting = false;

    constructor(private readonly host: DemoAutoRecordHost) {}

    /** `cl_demoAutoRecordName` of a client (CoD2x `demo_init`: "", write protected). */
    client(c: ClientInstance): void {
        const dvar = c.dvars.registerString('cl_demoAutoRecordName', '', DvarFlags.ChangeableReset | DvarFlags.NoWrite);
        c.dvars.onChange((d) => {
            if (d !== dvar || this.setting) {
                return;
            }
            if (this.host.playingDemo(c)) {
                // demo_frame: ignored while a demo plays
                if (dvar.string) {
                    this.set(c, dvar, '');
                }
                return;
            }
            this.pending.add(c);
        });
    }

    private dvar(c: ClientInstance): Dvar | undefined {
        return c.dvars.find('cl_demoAutoRecordName');
    }

    private set(c: ClientInstance, dvar: Dvar, value: string): void {
        this.setting = true;
        try {
            c.dvars.set(dvar.name, value, { force: true });
        } finally {
            this.setting = false;
        }
    }

    /** `demo_frame` of a client in a game: a new name stops the demo being recorded and starts one of the name. */
    frame(c: ClientInstance): void {
        if (!this.pending.has(c)) {
            return;
        }
        this.pending.delete(c);
        const dvar = this.dvar(c);
        if (!dvar || !c.cod2x.on) {
            return;
        }
        if (this.host.recording(c)) {
            this.host.stopRecord(c);
        }
        const name = dvar.string.replace(INVALID_NAME, '_');
        if (!name) {
            return;
        }
        let unique = name;
        for (let suffix = 1; this.host.exists(unique); suffix++) {
            unique = `${name}_${suffix}`;
        }
        this.set(c, dvar, unique);
        this.host.record(c, unique);
    }

    /** `cmd_StopRecord`: the console's `stoprecord` is refused while the name is set (true: refused). */
    stopRefused(c: ClientInstance): boolean {
        if (c.cod2x.on && this.dvar(c)?.string) {
            this.host.print(c, 'Auto demo recording is enabled, ignoring stoprecord command.');
            return true;
        }
        return false;
    }

    /** `cmd_StopRecord_onDisconnect` / `demo_frame`: the client left its server (its demo already stopped): the name goes. */
    disconnected(c: ClientInstance): void {
        const dvar = this.dvar(c);
        this.pending.delete(c);
        if (dvar?.string) {
            if (c.cod2x.on) {
                this.host.print(c, 'Client disconnected, clearing demo auto-record and upload URL dvars.');
            }
            this.set(c, dvar, '');
        }
    }
}
