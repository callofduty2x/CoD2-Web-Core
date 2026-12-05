import { HorizontalAlign, TextStyle, VerticalAlign, type MenuPainter } from '@cod2-web/ui';
import { addPageInputListener, exitPointerLock, typingInPage } from '../browser.js';

/**
 * The chat field (`chatField`, `KEYCATCH_MESSAGE`): `chatmodepublic` / `chatmodeteam` (`Con_ChatModePublic_f` /
 * `Con_ChatModeTeam_f`) open it, typing edits it (`Field_KeyDownEvent` / `Field_CharEvent`), Enter sends
 * `say "\x15<text>"` / `say_team` to the server when connected (`Message_Key`), Escape closes it; it is drawn under
 * `cg_hudSayPosition` (`Con_DrawSay`).
 */
export class ChatField {
    active = false;
    team = false;
    private text = '';
    private cursor = 0;

    /** `hasInput`, not the game's: the page's keyboard is this field's (its client is the one focused). */
    constructor(private readonly send: (command: string[]) => void, private readonly connected: () => boolean, hasInput: () => boolean = () => true) {
        addPageInputListener('keydown', hasInput, (e) => this.onKey(e), true);
    }

    /** `Con_ChatModePublic_f` / `Con_ChatModeTeam_f`: the field toggles (`keyCatchers ^= KEYCATCH_MESSAGE`). */
    toggle(team: boolean): void {
        this.team = team;
        this.text = '';
        this.cursor = 0;
        this.active = !this.active;
        if (this.active) {
            exitPointerLock();
        }
    }

    /** Closes the field (`CL_MapLoading` clears the key catchers). */
    close(): void {
        this.active = false;
        this.text = '';
        this.cursor = 0;
    }

    /** `Message_Key`. */
    private onKey(e: KeyboardEvent): void {
        if (!this.active || typingInPage()) {
            return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        switch (e.key) {
            case 'Escape':
                this.close();
                return;
            case 'Enter':
                if (this.text && this.connected()) {
                    this.send([this.team ? 'say_team' : 'say', `\x15${this.text}`]);
                }
                this.close();
                return;
            case 'Backspace':
                if (this.cursor > 0) {
                    this.text = this.text.slice(0, this.cursor - 1) + this.text.slice(this.cursor);
                    this.cursor--;
                }
                return;
            case 'Delete':
                this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + 1);
                return;
            case 'ArrowLeft':
                this.cursor = Math.max(0, this.cursor - 1);
                return;
            case 'ArrowRight':
                this.cursor = Math.min(this.text.length, this.cursor + 1);
                return;
            case 'Home':
                this.cursor = 0;
                return;
            case 'End':
                this.cursor = this.text.length;
                return;
            default:
                // MAX_EDIT_LINE 256 with the \x15 and the quotes of the command
                if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && this.text.length < 150) {
                    this.text = this.text.slice(0, this.cursor) + e.key + this.text.slice(this.cursor);
                    this.cursor++;
                }
        }
    }

    /** `Con_DrawSay`: "Say: <text>" (`EXE_SAY` / `EXE_SAYTEAM`) at `x`, `y` + 24 with the blinking cursor. */
    draw(p: MenuPainter, x: number, y: number, label: string, time: number): void {
        if (!this.active) {
            return;
        }
        const scale = 10 / 48;
        const font = p.font(0, scale);
        const prompt = `${label}: `;
        const row = y + 24 + 10;
        p.drawText(prompt, font, x, row, HorizontalAlign.Left, VerticalAlign.Top, scale, [1, 1, 1, 1], TextStyle.Shadowed);
        const left = x + p.textWidth(prompt, font, scale);
        p.drawText(this.text, font, left, row, HorizontalAlign.Left, VerticalAlign.Top, scale, [1, 1, 1, 1], TextStyle.Shadowed);
        if (Math.floor(time / 250) % 2) {
            const cx = left + p.textWidth(this.text.slice(0, this.cursor), font, scale);
            p.drawText('_', font, cx, row, HorizontalAlign.Left, VerticalAlign.Top, scale, [1, 1, 1, 1], TextStyle.Shadowed);
        }
    }
}
